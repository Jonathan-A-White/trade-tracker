import Dexie from "dexie";
import { db } from "@/db/database";
import { YnabRepository } from "@/db/repositories/ynab-repository";
import { YnabOutboxRepository } from "@/db/repositories/ynab-outbox-repository";
import type { YnabTransactionInput } from "@/contracts/types";
import type { OutboxPage, OutboxStatus } from "pwa-kit/outbox";
import { createYnabClient } from "./api";
import { accountOf, doubledCharges, fakeYnab, groupOf, payeeOf, type FakeYnab } from "./fake-ynab";
import { YNAB_BUSY_KEY, busyLine, createYnabWriter, type YnabWriter } from "./writer";

const budget = {
  id: "b1",
  name: "Our Budget",
  categoryGroups: [groupOf("g1", "Food", [["c1", "Groceries"], ["c2", "Household"]])],
  accounts: [accountOf("a1", "Checking"), accountOf("a2", "Chase Amazon", "creditCard")],
  payees: [payeeOf("p1", "Trader Joe's"), payeeOf("tp2", "Transfer : Chase Amazon")],
};

const entry: YnabTransactionInput = {
  accountId: "a1",
  date: "2026-10-30",
  amount: 42.37,
  payeeName: "Trader Joe's",
  categoryId: "c1",
  memo: "Weekly shop",
};

/** A page the test takes offline and online by hand. */
function makePage() {
  const wakes = new Set<() => void>();
  const page: OutboxPage & { online: boolean; set(online: boolean): void } = {
    online: true,
    isOnline: () => page.online,
    isVisible: () => true,
    subscribe: (wake: () => void) => {
      wakes.add(wake);
      return () => wakes.delete(wake);
    },
    set(online: boolean) {
      page.online = online;
      for (const wake of wakes) wake();
    },
  };
  return page;
}

let ynab: FakeYnab;
let page: ReturnType<typeof makePage>;
let writer: YnabWriter;
let stop: () => void;
let statuses: OutboxStatus[];

async function setup(options: { timeoutMs?: number; callTimeoutMs?: number } = {}) {
  ynab = fakeYnab("good", [budget]);
  page = makePage();
  statuses = [];
  await new YnabRepository().saveConnection({ budgetId: "b1", budgetName: "Our Budget" });
  const client = createYnabClient("good", ynab.fetch, { timeoutMs: options.callTimeoutMs });
  writer = createYnabWriter({
    getClient: async () => client,
    page,
    timeoutMs: options.timeoutMs,
    onStatus: (s) => statuses.push(s),
  });
  stop = writer.start();
}

const posts = () => ynab.requests.filter((r) => r.method === "POST");
const lastStatus = () => statuses.at(-1);

beforeEach(async () => {
  // the db singleton outlives the per-test IDBFactory, so start each test empty
  await Promise.all(db.tables.map((table) => table.clear()));
  localStorage.removeItem(YNAB_BUSY_KEY);
});

afterEach(() => {
  stop?.();
  vi.useRealTimers();
});

describe("the YNAB writer: create", () => {
  it("sends an entered transaction in milliunits, outflow negative, with no import_id and the marker in the memo's tail", async () => {
    await setup();
    const localId = await writer.create(entry);
    await writer.settled();

    expect(posts()).toHaveLength(1);
    const sent = (posts()[0]?.body as { transaction: Record<string, unknown> }).transaction;
    expect(sent).toMatchObject({
      account_id: "a1",
      date: "2026-10-30",
      amount: -42370,
      payee_name: "Trader Joe's",
      category_id: "c1",
      memo: `Weekly shop TT:${localId}`,
      cleared: "uncleared",
      approved: true,
    });
    expect(sent).not.toHaveProperty("import_id");
    expect(ynab.transactions).toHaveLength(1);
  });

  it("sends a transfer to a card as the transfer payee, with no category, and YNAB holds it as a transfer to that account (mw-6ww.148.53)", async () => {
    await setup();
    await writer.create({ accountId: "a1", date: "2026-10-30", amount: 684.73, transfer: { accountId: "a2", payeeId: "tp2" } });
    await writer.settled();

    const sent = (posts()[0]?.body as { transaction: Record<string, unknown> }).transaction;
    expect(sent).toMatchObject({ account_id: "a1", amount: -684730, payee_id: "tp2", approved: true });
    expect(sent).not.toHaveProperty("category_id");
    expect(sent).not.toHaveProperty("payee_name");
    expect(ynab.transactions).toHaveLength(1);
    expect(ynab.transactions[0]).toMatchObject({ account_id: "a1", transfer_account_id: "a2" });
  });

  it("sends a split as subtransactions that sum to the amount, with no category on the parent", async () => {
    await setup();
    await writer.create({
      ...entry,
      amount: 42.37,
      categoryId: undefined,
      splits: [
        { categoryId: "c1", amount: 30.1 },
        { categoryId: "c2", amount: 12.27, memo: "soap" },
      ],
    });
    await writer.settled();

    const sent = (posts()[0]?.body as { transaction: Record<string, unknown> & { subtransactions: { amount: number; category_id: string }[] } }).transaction;
    expect(sent.amount).toBe(-42370);
    expect(sent.category_id ?? null).toBeNull();
    expect(sent.subtransactions.map((s) => s.category_id)).toEqual(["c1", "c2"]);
    expect(sent.subtransactions.reduce((sum, s) => sum + s.amount, 0)).toBe(-42370);
    expect(sent.subtransactions.map((s) => s.amount)).toEqual([-30100, -12270]);
  });

  it("keeps the marker whole when the memo is long", async () => {
    await setup();
    const localId = await writer.create({ ...entry, memo: "x".repeat(300) });
    await writer.settled();
    const memo = (posts()[0]?.body as { transaction: { memo: string } }).transaction.memo;
    expect(memo.length).toBeLessThanOrEqual(200);
    expect(memo.endsWith(` TT:${localId}`)).toBe(true);
  });

  it("makes the marker the whole memo when there is none", async () => {
    await setup();
    const localId = await writer.create({ ...entry, memo: undefined });
    await writer.settled();
    expect((posts()[0]?.body as { transaction: { memo: string } }).transaction.memo).toBe(`TT:${localId}`);
  });

  it("refuses for good a split that does not add up to the amount", async () => {
    await setup();
    await writer.create({ ...entry, amount: 10, splits: [{ categoryId: "c1", amount: 4 }, { categoryId: "c2", amount: 3 }] });
    await writer.settled();
    expect(posts()).toHaveLength(0);
    expect(lastStatus()?.state).toBe("failed");
    expect(lastStatus()?.line).toContain("add up");
  });
});

const patchesSent = () => ynab.requests.filter((r) => r.method === "PATCH");
const cleaners: YnabTransactionInput = { accountId: "a1", date: "2026-12-03", amount: 49.98, payeeName: "TEST CLEANERS ANYTOWN USA", categoryId: "c2" };

describe("the YNAB writer: the bank's copy is already in YNAB (mw-mr4xgrw.69)", () => {
  it("sorts the bank's copy instead of creating a second one: its category, approved, and the marker in its memo", async () => {
    await setup();
    const { bank } = doubledCharges();
    ynab.transactions.push(...bank);
    const localId = await writer.create(cleaners);
    await writer.settled();

    expect(posts()).toHaveLength(0);
    expect(ynab.transactions).toHaveLength(2);
    expect(ynab.transactions.find((t) => t.id === "bank-cleaners")).toMatchObject({ category_id: "c2", approved: true, memo: `TT:${localId}`, import_id: expect.any(String) });
    // the other charge of the bank's is left as it was
    expect(ynab.transactions.find((t) => t.id === "bank-taqueria")).toMatchObject({ category_id: null, approved: false });
    expect(await new YnabOutboxRepository().ynabIdOf(localId)).toBe("bank-cleaners");
    expect(lastStatus()?.state).toBe("sent");
  });

  it("finds it when the bank dated it up to three days from the day he entered", async () => {
    await setup();
    ynab.transactions.push({ ...doubledCharges().bank[0]!, date: "2026-12-06" });
    await writer.create(cleaners);
    await writer.settled();
    expect(posts()).toHaveLength(0);
    expect(patchesSent()).toHaveLength(1);

    ynab.transactions.length = 0;
    ynab.transactions.push({ ...doubledCharges().bank[0]!, id: "bank-earlier", date: "2026-11-30" });
    await writer.create({ ...cleaners, date: "2026-12-03" });
    await writer.settled();
    expect(posts()).toHaveLength(0);
    expect(patchesSent()).toHaveLength(2);
  });

  it("keeps the memo the bank's copy has, and puts his own words before the marker", async () => {
    await setup();
    ynab.transactions.push({ ...doubledCharges().bank[0]!, memo: "PAID BY CARD" });
    const localId = await writer.create(cleaners);
    await writer.settled();
    expect(ynab.transactions[0]?.memo).toBe(`PAID BY CARD TT:${localId}`);

    ynab.transactions.length = 0;
    ynab.transactions.push({ ...doubledCharges().bank[0]!, id: "bank-again" });
    const second = await writer.create({ ...cleaners, memo: "Dress shirts" });
    await writer.settled();
    expect(ynab.transactions[0]?.memo).toBe(`Dress shirts TT:${second}`);
  });

  it("creates as before when no bank copy is there (other amount, other account, too far in time, already sorted, or one of Trade Tracker's own)", async () => {
    await setup();
    const [bank] = doubledCharges().bank;
    ynab.transactions.push(
      { ...bank!, id: "other-amount", amount: -49_990 },
      { ...bank!, id: "other-account", account_id: "a2" },
      { ...bank!, id: "too-early", date: "2026-11-29" },
      { ...bank!, id: "too-late", date: "2026-12-07" },
      { ...bank!, id: "sorted", category_id: "c1", category_name: "Groceries", approved: true },
      { ...bank!, id: "ours", memo: "TT:alert-00000000000000ff" },
      { ...bank!, id: "gone", deleted: true },
      { ...bank!, id: "typed-in", import_id: null },
    );
    await writer.create(cleaners);
    await writer.settled();

    expect(posts()).toHaveLength(1);
    expect(patchesSent()).toHaveLength(0);
    expect(ynab.transactions).toHaveLength(9);
    expect(lastStatus()?.state).toBe("sent");
  });

  it("takes a bank copy that is approved but still Uncategorized", async () => {
    await setup();
    const [bank] = doubledCharges().bank;
    ynab.transactions.push({ ...bank!, approved: true });
    await writer.create(cleaners);
    await writer.settled();
    expect(posts()).toHaveLength(0);
    expect(ynab.transactions[0]).toMatchObject({ category_id: "c2", approved: true });
  });

  it("creates nothing and says 'Which one?' when two bank copies fit", async () => {
    await setup();
    const [bank] = doubledCharges().bank;
    ynab.transactions.push(bank!, { ...bank!, id: "bank-twin", date: "2026-12-02" });
    const localId = await writer.create(cleaners);
    await writer.settled();

    expect(posts()).toHaveLength(0);
    expect(patchesSent()).toHaveLength(0);
    expect(ynab.transactions).toHaveLength(2);
    expect(lastStatus()?.state).toBe("failed");
    expect(lastStatus()?.line).toContain("Which one?");
    expect(await new YnabOutboxRepository().getLink(localId)).toBeUndefined();
  });

  it("does not take a bank copy another entry already took: the second of two like charges is created", async () => {
    await setup();
    ynab.transactions.push(doubledCharges().bank[0]!);
    await writer.create(cleaners, { localId: "alert-first" });
    await writer.settled();
    await writer.create(cleaners, { localId: "alert-second" });
    await writer.settled();

    expect(patchesSent()).toHaveLength(1);
    expect(posts()).toHaveLength(1);
    expect(ynab.transactions).toHaveLength(2);
    expect(ynab.transactions.find((t) => t.id === "bank-cleaners")?.memo).toBe("TT:alert-first");
    expect(lastStatus()?.state).toBe("sent");
  });

  it("a retry that finds its own copy by its marker does not take a bank copy that arrived since for it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await setup();
    ynab.loseNextResponse = true;
    await writer.create({ ...cleaners, categoryId: "c2" });
    await writer.settled();
    // the first try posted and landed: its copy carries the marker, and a bank copy arrives after it
    expect(ynab.transactions).toHaveLength(1);
    ynab.transactions.push(doubledCharges().bank[0]!);
    await vi.advanceTimersByTimeAsync(2_000);
    await writer.settled();
    // the retry finds its own marker first and does not take the bank's copy for it
    expect(posts()).toHaveLength(1);
    expect(ynab.transactions.find((t) => t.id === "bank-cleaners")?.approved).toBe(false);
    expect(lastStatus()?.state).toBe("sent");
  });

  it("sends a transfer to a card to the bank's copy as its transfer payee, and a split is refused there, with nothing created", async () => {
    await setup();
    const [bank] = doubledCharges().bank;
    ynab.transactions.push(bank!);
    await writer.create({ accountId: "a1", date: "2026-12-03", amount: 49.98, transfer: { accountId: "a2", payeeId: "tp2" } });
    await writer.settled();
    expect(posts()).toHaveLength(0);
    expect(ynab.transactions[0]).toMatchObject({ payee_id: "tp2", approved: true });

    ynab.transactions.length = 0;
    ynab.transactions.push({ ...bank!, id: "bank-split" });
    await writer.create({ ...cleaners, splits: [{ categoryId: "c1", amount: 20 }, { categoryId: "c2", amount: 29.98 }] });
    await writer.settled();
    expect(posts()).toHaveLength(0);
    expect(lastStatus()?.state).toBe("failed");
    expect(lastStatus()?.line).toContain("split");
    expect(ynab.transactions[0]).toMatchObject({ approved: false });
  });
});

describe("the YNAB writer: merge a doubled pair (mw-mr4xgrw.69)", () => {
  const pair = { keepId: "bank-cleaners", removeId: "tt-cleaners", categoryId: "c2", memo: "TT:alert-0000000000000001" };

  it("moves the Trade Tracker copy's category and memo onto the bank's and deletes the Trade Tracker copy", async () => {
    await setup();
    const { bank, tracker } = doubledCharges();
    ynab.transactions.push(...bank, ...tracker);
    await writer.mergePairs([pair]);

    expect(ynab.transactions.map((t) => t.id)).toEqual(["bank-cleaners", "bank-taqueria", "tt-taqueria"]);
    expect(ynab.transactions[0]).toMatchObject({ category_id: "c2", memo: "TT:alert-0000000000000001", approved: true });
    expect(patchesSent()).toHaveLength(1);
  });

  it("merges several in one patch, and a link to the deleted copy follows to the bank's", async () => {
    await setup();
    const { bank, tracker } = doubledCharges();
    ynab.transactions.push(...bank, ...tracker);
    await new YnabOutboxRepository().setYnabId("alert-0000000000000001", "tt-cleaners");
    await writer.mergePairs([pair, { keepId: "bank-taqueria", removeId: "tt-taqueria", categoryId: "c1", memo: "TT:alert-0000000000000002" }]);

    expect(ynab.transactions.map((t) => t.id)).toEqual(["bank-cleaners", "bank-taqueria"]);
    expect(patchesSent()).toHaveLength(1);
    expect(await new YnabOutboxRepository().ynabIdOf("alert-0000000000000001")).toBe("bank-cleaners");
  });

  it("sends nothing for an empty list, treats a copy already gone as done, and rejects with the busy line while YNAB's hour is used up", async () => {
    await setup();
    await writer.mergePairs([]);
    expect(ynab.requests).toHaveLength(0);

    ynab.transactions.push(...doubledCharges().bank);
    await writer.mergePairs([pair]);
    expect(ynab.transactions.find((t) => t.id === "bank-cleaners")?.category_id).toBe("c2");

    localStorage.setItem(YNAB_BUSY_KEY, String(Date.now() + 60_000));
    const before = ynab.requests.length;
    await expect(writer.mergePairs([pair])).rejects.toThrow(/YNAB is busy/);
    expect(ynab.requests).toHaveLength(before);
  });

  it("deletes nothing when the patch is refused", async () => {
    await setup();
    const { bank, tracker } = doubledCharges();
    ynab.transactions.push(...bank, ...tracker);
    ynab.failNextBulk = 400;
    await expect(writer.mergePairs([pair])).rejects.toThrow();
    expect(ynab.transactions).toHaveLength(4);
  });

  it("a refused relink says the phone could not save, leaves Trade Tracker's copy, and merging again moves the link and deletes it", async () => {
    await setup();
    const { bank, tracker } = doubledCharges();
    ynab.transactions.push(...bank, ...tracker);
    const links = new YnabOutboxRepository();
    await links.setYnabId("alert-0000000000000001", "tt-cleaners");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const put = vi.spyOn(db.ynabLinks, "put").mockRejectedValueOnce(new Error("QuotaExceededError from the store"));

    await expect(writer.mergePairs([pair])).rejects.toThrow(new Error("The bank's copies were sorted, but this phone could not save. Merge again."));
    expect(ynab.transactions.map((t) => t.id)).toContain("tt-cleaners");

    await writer.mergePairs([pair]);
    expect(ynab.transactions.map((t) => t.id)).not.toContain("tt-cleaners");
    expect(await links.ynabIdOf("alert-0000000000000001")).toBe("bank-cleaners");
    put.mockRestore();
    logged.mockRestore();
  });

  it("a delete that fails after the link has moved says so as before, and merging again deletes the copy", async () => {
    await setup();
    const { bank, tracker } = doubledCharges();
    ynab.transactions.push(...bank, ...tracker);
    const links = new YnabOutboxRepository();
    await links.setYnabId("alert-0000000000000001", "tt-cleaners");
    let failDelete = true;
    const client = createYnabClient("good", async (input, init) => {
      if (failDelete && init?.method === "DELETE") {
        failDelete = false;
        return new Response("{}", { status: 500 });
      }
      return ynab.fetch(input, init);
    });
    const failing = createYnabWriter({ getClient: async () => client, page });

    await expect(failing.mergePairs([pair])).rejects.toThrow(/^The bank's copies were sorted, but a copy Trade Tracker entered could not be deleted \(.+\)\. Merge again\.$/);
    expect(ynab.transactions.map((t) => t.id)).toContain("tt-cleaners");
    expect(await links.ynabIdOf("alert-0000000000000001")).toBe("bank-cleaners");

    await failing.mergePairs([pair]);
    expect(ynab.transactions.map((t) => t.id)).not.toContain("tt-cleaners");
    expect(await links.ynabIdOf("alert-0000000000000001")).toBe("bank-cleaners");
  });
});

describe("the YNAB writer: update and delete", () => {
  it("updates and deletes by the YNAB id the create's answer gave", async () => {
    await setup();
    const localId = await writer.create(entry);
    await writer.settled();
    const ynabId = ynab.transactions[0]!.id;

    await writer.update(localId, { ...entry, amount: 40, memo: "Corrected" });
    await writer.settled();
    const put = ynab.requests.find((r) => r.method === "PUT");
    expect(put?.path).toBe(`/v1/budgets/b1/transactions/${ynabId}`);
    expect((put?.body as { transaction: { amount: number; memo: string } }).transaction).toMatchObject({
      amount: -40000,
      memo: `Corrected TT:${localId}`,
    });
    expect(ynab.transactions[0]?.amount).toBe(-40000);

    await writer.remove(localId);
    await writer.settled();
    expect(ynab.requests.find((r) => r.method === "DELETE")?.path).toBe(`/v1/budgets/b1/transactions/${ynabId}`);
    expect(ynab.transactions).toEqual([]);
    expect(posts()).toHaveLength(1);
  });

  it("queued behind a create that has not gone yet, an update goes after it, to the new id", async () => {
    await setup();
    page.set(false);
    const localId = await writer.create(entry);
    await writer.update(localId, { ...entry, amount: 10 });
    await writer.remove(localId);
    expect(ynab.requests).toEqual([]);

    page.set(true);
    await writer.settled();
    // the first create looks for the bank's copy before it posts
    expect(ynab.requests.map((r) => r.method)).toEqual(["GET", "POST", "PUT", "DELETE"]);
    expect(ynab.transactions).toEqual([]);
  });

  it("treats a delete of a transaction YNAB no longer has as done", async () => {
    await setup();
    const localId = await writer.create(entry);
    await writer.settled();
    ynab.transactions.length = 0;
    await writer.remove(localId);
    await writer.settled();
    expect(lastStatus()?.state).not.toBe("failed");
    expect(await new YnabOutboxRepository().pendingCount()).toBe(0);
  });

  it("an update of an entry that took the bank's copy keeps the copy cleared and keeps the bank's payee (mw-mr4xgrw.71)", async () => {
    await setup();
    ynab.transactions.push(...doubledCharges().bank);
    const localId = await writer.create(cleaners);
    await writer.settled();
    expect(ynab.transactions.find((t) => t.id === "bank-cleaners")?.cleared).toBe("cleared");

    await writer.update(localId, { ...cleaners, categoryId: "c1", memo: "Dress shirts" });
    await writer.settled();

    expect(ynab.requests.filter((r) => r.method === "PUT")).toHaveLength(0);
    expect(ynab.transactions.find((t) => t.id === "bank-cleaners")).toMatchObject({
      cleared: "cleared",
      payee_name: "Test Cleaners Bank",
      category_id: "c1",
      approved: true,
      memo: `Dress shirts TT:${localId}`,
      amount: -49_980,
      import_id: expect.any(String),
    });
    expect(lastStatus()?.state).toBe("sent");

    // and removing it deletes the bank's copy, which is what remove means
    await writer.remove(localId);
    await writer.settled();
    expect(ynab.transactions.find((t) => t.id === "bank-cleaners")).toBeUndefined();
  });

  it("an update with no memo of his own keeps the bank's memo words before the marker (mw-mr4xgrw.73)", async () => {
    await setup();
    ynab.transactions.push({ ...doubledCharges().bank[0]!, memo: "PAID BY CARD" });
    const localId = await writer.create(cleaners);
    await writer.settled();
    expect(ynab.transactions[0]?.memo).toBe(`PAID BY CARD TT:${localId}`);

    await writer.update(localId, { ...cleaners, categoryId: "c1" });
    await writer.settled();
    expect(ynab.transactions[0]?.memo).toBe(`PAID BY CARD TT:${localId}`);

    // his own words replace them, and taking them away again brings the bank's back
    await writer.update(localId, { ...cleaners, memo: "Dress shirts" });
    await writer.settled();
    expect(ynab.transactions[0]?.memo).toBe(`Dress shirts TT:${localId}`);
    await writer.update(localId, { ...cleaners, memo: "  " });
    await writer.settled();
    expect(ynab.transactions[0]?.memo).toBe(`PAID BY CARD TT:${localId}`);
  });

  it("an update of a merged entry with no memo leaves the memo as YNAB holds it", async () => {
    await setup();
    const { bank, tracker } = doubledCharges();
    ynab.transactions.push(...bank, ...tracker);
    const localId = "alert-0000000000000001";
    await new YnabOutboxRepository().setYnabId(localId, "tt-cleaners");
    await writer.mergePairs([{ keepId: "bank-cleaners", removeId: "tt-cleaners", categoryId: "c2", memo: `Kept words TT:${localId}` }]);

    await writer.update(localId, { ...cleaners, categoryId: "c1" });
    await writer.settled();
    expect(ynab.transactions.find((t) => t.id === "bank-cleaners")).toMatchObject({ category_id: "c1", memo: `Kept words TT:${localId}` });
  });

  it("a merged entry's link follows to the bank's copy, so its update leaves that copy cleared too", async () => {
    await setup();
    const { bank, tracker } = doubledCharges();
    ynab.transactions.push(...bank, ...tracker);
    const localId = "alert-0000000000000001";
    await new YnabOutboxRepository().setYnabId(localId, "tt-cleaners");
    await writer.mergePairs([{ keepId: "bank-cleaners", removeId: "tt-cleaners", categoryId: "c2", memo: `TT:${localId}` }]);

    await writer.update(localId, { ...cleaners, memo: "Changed" });
    await writer.settled();
    expect(ynab.requests.filter((r) => r.method === "PUT")).toHaveLength(0);
    expect(ynab.transactions.find((t) => t.id === "bank-cleaners")).toMatchObject({ cleared: "cleared", payee_name: "Test Cleaners Bank", memo: `Changed TT:${localId}` });
  });

  it("refuses for good an update of a transaction that was never created", async () => {
    await setup();
    await writer.update("never-made", entry);
    await writer.settled();
    expect(ynab.requests).toEqual([]);
    expect(lastStatus()?.state).toBe("failed");
    expect(lastStatus()?.line).toContain("never reached YNAB");
  });
});

describe("the YNAB writer: a create whose answer is lost", () => {
  it("is found by its memo marker on retry and not created twice", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await setup();
    ynab.loseNextResponse = true;
    const localId = await writer.create(entry);
    await writer.settled();

    // the transaction landed, but the writer never heard
    expect(ynab.transactions).toHaveLength(1);
    expect(lastStatus()?.state).toBe("waiting");

    await vi.advanceTimersByTimeAsync(2_000);
    await writer.settled();

    expect(ynab.transactions).toHaveLength(1);
    expect(posts()).toHaveLength(1);
    const lookup = ynab.requests.filter((r) => r.method === "GET")[1];
    expect(lookup?.path).toBe("/v1/budgets/b1/transactions?since_date=2026-09-29");
    expect(await new YnabOutboxRepository().ynabIdOf(localId)).toBe(ynab.transactions[0]!.id);
    expect(lastStatus()?.state).toBe("sent");
  });

  it("is not created twice when YNAB took it and the answer's body was cut off (mw-koe9mt7)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await setup();
    let cutOff = false;
    const cutting = createYnabClient("good", async (input, init) => {
      const answer = await ynab.fetch(input, init);
      if (cutOff || init?.method !== "POST") return answer;
      cutOff = true;
      return new Response(new ReadableStream({ start: (body) => body.error(new TypeError("terminated")) }), { status: answer.status });
    });
    stop();
    writer = createYnabWriter({ getClient: async () => cutting, page, onStatus: (s) => statuses.push(s) });
    stop = writer.start();

    const localId = await writer.create(entry);
    await writer.settled();
    expect(ynab.transactions).toHaveLength(1);
    expect(lastStatus()?.state).toBe("waiting");
    expect(lastStatus()?.line).toMatch(/^Will try again: YNAB’s answer did not arrive whole/);

    await vi.advanceTimersByTimeAsync(2_000);
    await writer.settled();

    expect(ynab.transactions).toHaveLength(1);
    expect(posts()).toHaveLength(1);
    expect(await new YnabOutboxRepository().ynabIdOf(localId)).toBe(ynab.transactions[0]!.id);
    expect(lastStatus()?.state).toBe("sent");
  });

  it("is found after a page closed in the middle of the send, too", async () => {
    await setup();
    const repo = new YnabOutboxRepository();
    const localId = "closed-mid-send";
    // what the first page left behind: the create posted (and landed), the answer never seen
    await repo.markStarted(localId);
    ynab.transactions.push({
      id: "landed",
      account_id: "a1",
      date: "2026-10-30",
      amount: -42370,
      memo: `Weekly shop TT:${localId}`,
    });
    await writer.create(entry, { localId });
    await writer.settled();
    expect(posts()).toHaveLength(0);
    expect(ynab.transactions).toHaveLength(1);
    expect(await repo.ynabIdOf(localId)).toBe("landed");
  });

  it("lookFirst: a charge another phone already entered under the same id is found by its marker, not posted again (mw-mr4xgrw.104)", async () => {
    await setup();
    const localId = "alert-1";
    ynab.transactions.push({ id: "theirs", account_id: "a1", date: "2026-10-30", amount: -42370, memo: `TT:${localId}` });
    await writer.create(entry, { localId, lookFirst: true });
    await writer.settled();
    expect(posts()).toHaveLength(0);
    expect(ynab.transactions).toHaveLength(1);
    expect(await new YnabOutboxRepository().ynabIdOf(localId)).toBe("theirs");
  });

  it("a marker on another account is this charge's too: two phones filing one charge to different accounts make one entry (mw-mr4xgrw.128)", async () => {
    await setup();
    const localId = "alert-1";
    // the other phone filed it to the card; this one files the same alert to checking
    ynab.transactions.push({ id: "theirs", account_id: "a2", date: "2026-10-30", amount: -42370, memo: `Their words TT:${localId}` });
    await writer.create(entry, { localId, lookFirst: true });
    await writer.settled();
    expect(posts()).toHaveLength(0);
    expect(ynab.transactions).toHaveLength(1);
    expect(await new YnabOutboxRepository().ynabIdOf(localId)).toBe("theirs");
  });

  it("a marker on another account and amount is still this charge's (mw-mr4xgrw.128)", async () => {
    await setup();
    const localId = "alert-1";
    ynab.transactions.push({ id: "theirs", account_id: "a2", date: "2026-10-30", amount: -45000, memo: `TT:${localId}` });
    await writer.create(entry, { localId, lookFirst: true });
    await writer.settled();
    expect(posts()).toHaveLength(0);
    expect(await new YnabOutboxRepository().ynabIdOf(localId)).toBe("theirs");
  });

  it("a marker on another account: of a transfer's two sides, the one that was entered is taken, not its mirror (mw-mr4xgrw.128)", async () => {
    await setup();
    const localId = "alert-1";
    // the other phone filed it as a transfer from checking to the card: YNAB holds a side in each account, both with the memo
    ynab.transactions.push(
      { id: "mirror", account_id: "a2", date: "2026-10-30", amount: 42370, memo: `TT:${localId}`, transfer_account_id: "a1" },
      { id: "entered", account_id: "a1", date: "2026-10-30", amount: -42370, memo: `TT:${localId}`, transfer_account_id: "a2" },
    );
    await writer.create({ ...entry, accountId: "a2" }, { localId, lookFirst: true });
    await writer.settled();
    expect(posts()).toHaveLength(0);
    expect(await new YnabOutboxRepository().ynabIdOf(localId)).toBe("entered");
  });

  it.each([
    [1, "2026-10-29"],
    [30, "2026-09-30"],
  ])("another phone's entry with this charge's marker dated earlier than this phone's date is adopted, not posted again: marker dated earlier by %i days (mw-mr4xgrw.152)", async (_days, date) => {
    await setup();
    const localId = "alert-1";
    ynab.transactions.push({ id: "theirs", account_id: "a1", date, amount: -42370, memo: `TT:${localId}` });
    await writer.create(entry, { localId, lookFirst: true });
    await writer.settled();
    expect(posts()).toHaveLength(0);
    expect(ynab.transactions).toHaveLength(1);
    expect(await new YnabOutboxRepository().ynabIdOf(localId)).toBe("theirs");
  });

  it("another phone's entry with a marker dated after this phone's date is adopted too (mw-mr4xgrw.152)", async () => {
    await setup();
    const localId = "alert-1";
    ynab.transactions.push({ id: "theirs", account_id: "a1", date: "2026-11-29", amount: -42370, memo: `TT:${localId}` });
    await writer.create(entry, { localId, lookFirst: true });
    await writer.settled();
    expect(posts()).toHaveLength(0);
    expect(await new YnabOutboxRepository().ynabIdOf(localId)).toBe("theirs");
  });

  it("a refused save after the bank copy was sorted: the retry finds that copy, though it is dated before the charge, and posts nothing (mw-mr4xgrw.152)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await setup();
    ynab.transactions.push({ ...doubledCharges().bank[0]!, date: "2026-12-01" });
    const realPut = db.ynabLinks.put.bind(db.ynabLinks);
    let puts = 0;
    // the first put notes the create as started; the second, the link to the bank's copy, is refused
    const put = vi.spyOn(db.ynabLinks, "put").mockImplementation((link) => {
      puts += 1;
      return puts === 2 ? (Promise.reject(new Error("QuotaExceededError from the store")) as ReturnType<typeof realPut>) : realPut(link);
    });
    const localId = await writer.create(cleaners);
    await writer.settled();
    expect(lastStatus()?.state).toBe("waiting");

    await vi.advanceTimersByTimeAsync(2_000);
    await writer.settled();

    expect(posts()).toHaveLength(0);
    expect(ynab.transactions).toHaveLength(1);
    expect(await new YnabOutboxRepository().ynabIdOf(localId)).toBe("bank-cleaners");
    put.mockRestore();
  });

  it("posts when the recheck finds nothing (the first try never landed)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await setup();
    const real = ynab.fetch;
    let failedOnce = false;
    const flaky = createYnabClient("good", async (input, init) => {
      if (!failedOnce && init?.method === "POST") {
        failedOnce = true;
        throw new TypeError("network down");
      }
      return real(input, init);
    });
    stop();
    writer = createYnabWriter({ getClient: async () => flaky, page });
    stop = writer.start();

    await writer.create(entry);
    await writer.settled();
    expect(ynab.transactions).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2_000);
    await writer.settled();
    expect(ynab.transactions).toHaveLength(1);
  });

  it("does not adopt a transaction with the same amount but another marker", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await setup();
    ynab.transactions.push({ id: "other", account_id: "a1", date: "2026-10-30", amount: -42370, memo: "Weekly shop TT:someone-else" });
    ynab.loseNextResponse = true;
    await writer.create(entry);
    await writer.settled();
    await vi.advanceTimersByTimeAsync(2_000);
    await writer.settled();
    expect(ynab.transactions.map((t) => t.id)).toContain("other");
    expect(ynab.transactions).toHaveLength(2);
    expect(posts()).toHaveLength(1);
  });
});

describe("the YNAB writer: the rate limit", () => {
  it("holds the queue on a 429 with the time it will wait until, and goes on when it is over", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 9, 30, 14, 0, 0));
    await setup();
    ynab.rateLimited = { retryAfterSeconds: 600 };
    const localId = await writer.create(entry);
    await writer.update(localId, { ...entry, amount: 10 });
    await writer.settled();

    const until = new Date(2026, 9, 30, 14, 10, 0);
    expect(lastStatus()?.line).toBe(`YNAB is busy, waiting until ${busyLine(until.getTime()).replace("YNAB is busy, waiting until ", "")}`);
    expect(lastStatus()?.line).toMatch(/^YNAB is busy, waiting until /);
    expect(lastStatus()?.state).toBe("waiting");
    expect(ynab.transactions).toEqual([]);

    // while it waits, nothing is asked of YNAB again
    const callsWhileBusy = ynab.requests.length;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await writer.settled();
    expect(ynab.requests.length).toBe(callsWhileBusy);

    // the hour's reset is past: the queue resumes without anyone tapping
    ynab.rateLimited = null;
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000);
    await writer.settled();
    expect(ynab.requests.map((r) => r.method).slice(callsWhileBusy)).toEqual(["GET", "POST", "PUT"]);
    expect(ynab.transactions).toHaveLength(1);
    expect(ynab.transactions[0]?.amount).toBe(-10000);
    expect(localStorage.getItem(YNAB_BUSY_KEY)).toBeNull();
  });

  it("waits an hour when YNAB names no time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 9, 30, 14, 0, 0));
    await setup();
    ynab.rateLimited = {};
    await writer.create(entry);
    await writer.settled();
    expect(Number(localStorage.getItem(YNAB_BUSY_KEY))).toBe(new Date(2026, 9, 30, 15, 0, 0).getTime());
    expect(lastStatus()?.line).toBe(busyLine(new Date(2026, 9, 30, 15, 0, 0).getTime()));
  });

  it("remembers the wait across a restart of the page", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 9, 30, 14, 0, 0));
    await setup();
    ynab.rateLimited = { retryAfterSeconds: 600 };
    await writer.create(entry);
    await writer.settled();
    stop();

    ynab.rateLimited = null;
    const before = ynab.requests.length;
    const again = createYnabWriter({ getClient: async () => createYnabClient("good", ynab.fetch), page });
    stop = again.start();
    await again.settled();
    expect(ynab.requests.length).toBe(before);

    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000);
    await again.settled();
    expect(ynab.transactions).toHaveLength(1);
  });
});

describe("the YNAB writer: offline and time limits", () => {
  it("waits for the network offline, and sends when it is back", async () => {
    await setup();
    page.set(false);
    await writer.create(entry);
    await writer.settled();

    expect(ynab.requests).toEqual([]);
    expect(lastStatus()?.state).toBe("waiting");
    expect(lastStatus()?.line).toBe("Waiting for the network");

    page.set(true);
    await writer.settled();
    expect(ynab.transactions).toHaveLength(1);
    expect(lastStatus()?.line).toBe("Sent");
  });

  it("gives up on a call YNAB does not answer, says why, and tries again later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    ynab = fakeYnab("good", [budget]);
    page = makePage();
    statuses = [];
    await new YnabRepository().saveConnection({ budgetId: "b1", budgetName: "Our Budget" });
    const hangs: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    const client = createYnabClient("good", hangs, { timeoutMs: 1_000 });
    writer = createYnabWriter({ getClient: async () => client, page, onStatus: (s) => statuses.push(s) });
    stop = writer.start();

    await writer.create(entry);
    await vi.waitFor(() => expect(lastStatus()?.state).toBe("sending"));
    await vi.advanceTimersByTimeAsync(1_500);
    await writer.settled();
    expect(lastStatus()?.state).toBe("waiting");
    expect(lastStatus()?.line).toMatch(/^Will try again: Could not reach YNAB/);
  });

  it("waits when the key is locked and the token cannot be opened", async () => {
    await setup();
    stop();
    writer = createYnabWriter({ getClient: async () => null, page, onStatus: (s) => statuses.push(s) });
    stop = writer.start();
    await writer.create(entry);
    await writer.settled();
    expect(lastStatus()?.state).toBe("waiting");
    expect(lastStatus()?.line).toContain("key");
  });
});

describe("the YNAB writer: approve", () => {
  const seed = () =>
    ynab.transactions.push(
      { id: "u1", account_id: "a1", date: "2026-10-01", amount: -1000, payee_name: "A", approved: false },
      { id: "u2", account_id: "a1", date: "2026-10-02", amount: -2000, payee_name: "B", approved: false },
    );

  it("approves the given transactions with their categories in one PATCH", async () => {
    await setup();
    seed();
    await writer.approve([{ id: "u1", categoryId: "c1" }, { id: "u2" }]);
    const patches = ynab.requests.filter((r) => r.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]?.body).toEqual({ transactions: [{ id: "u1", category_id: "c1", approved: true }, { id: "u2", approved: true }] });
    expect(ynab.transactions.map((t) => t.approved)).toEqual([true, true]);
  });

  it("sends nothing for an empty list", async () => {
    await setup();
    await writer.approve([]);
    expect(ynab.requests.filter((r) => r.method === "PATCH")).toHaveLength(0);
  });

  it("rejects when YNAB refuses, and does not queue it for a later try", async () => {
    await setup();
    seed();
    ynab.failNextBulk = 500;
    await expect(writer.approve([{ id: "u1", categoryId: "c1" }])).rejects.toThrow();
    await writer.settled();
    expect(ynab.requests.filter((r) => r.method === "PATCH")).toHaveLength(1);
    expect(ynab.transactions.map((t) => t.approved)).toEqual([false, false]);
  });

  it("is busy for the wait YNAB named after a 429, and sends nothing while it waits", async () => {
    await setup();
    seed();
    ynab.rateLimited = { retryAfterSeconds: 90 };
    await expect(writer.approve([{ id: "u1" }])).rejects.toThrow(/YNAB is busy, waiting until/);
    expect(Number(localStorage.getItem(YNAB_BUSY_KEY))).toBeGreaterThan(Date.now());
    ynab.rateLimited = null;
    const before = ynab.requests.length;
    await expect(writer.approve([{ id: "u1" }])).rejects.toThrow(/YNAB is busy/);
    expect(ynab.requests.length).toBe(before);
  });

  it("refuses when YNAB is not connected or the key is locked", async () => {
    await setup();
    await db.ynabConnection.clear();
    await expect(writer.approve([{ id: "u1" }])).rejects.toThrow("YNAB is not connected.");
    await new YnabRepository().saveConnection({ budgetId: "b1", budgetName: "Our Budget" });
    stop();
    writer = createYnabWriter({ getClient: async () => null, page });
    await expect(writer.approve([{ id: "u1" }])).rejects.toThrow(/key is locked/);
  });
});

describe("the YNAB writer: restore", () => {
  it("puts approved transactions back unapproved in their old category, in one PATCH", async () => {
    await setup();
    ynab.transactions.push(
      { id: "u1", account_id: "a1", date: "2026-10-01", amount: -1000, payee_name: "A", approved: true, category_id: "c1" },
      { id: "u2", account_id: "a1", date: "2026-10-02", amount: -2000, payee_name: "A", approved: true, category_id: "c1" },
    );
    await writer.restore([{ id: "u1", categoryId: "c2" }, { id: "u2", categoryId: null }]);
    const patches = ynab.requests.filter((r) => r.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]?.body).toEqual({
      transactions: [{ id: "u1", category_id: "c2", approved: false }, { id: "u2", category_id: null, approved: false }],
    });
    expect(ynab.transactions.map((t) => [t.approved, t.category_id])).toEqual([[false, "c2"], [false, null]]);
  });

  it("sends no category for a restore that names none (a split or transfer Approve did not change)", async () => {
    await setup();
    ynab.transactions.push({ id: "u1", account_id: "a1", date: "2026-10-01", amount: -1000, payee_name: "A", approved: true, category_id: "c1" });
    await writer.restore([{ id: "u1" }]);
    expect(ynab.requests.filter((r) => r.method === "PATCH")[0]?.body).toEqual({ transactions: [{ id: "u1", approved: false }] });
  });

  it("puts a memo back when the restore carries one (an empty one clears it), and leaves the memo alone when it does not", async () => {
    await setup();
    ynab.transactions.push(
      { id: "u1", account_id: "a1", date: "2026-10-01", amount: -1000, approved: true, category_id: "c1", memo: "Paid to X" },
      { id: "u2", account_id: "a1", date: "2026-10-02", amount: -2000, approved: true, category_id: "c1", memo: "Paid to Y" },
      { id: "u3", account_id: "a1", date: "2026-10-03", amount: -3000, approved: true, category_id: "c1", memo: "kept" },
    );
    await writer.restore([{ id: "u1", categoryId: null, memo: "bank words" }, { id: "u2", categoryId: null, memo: "" }, { id: "u3", categoryId: null }]);
    expect(ynab.requests.filter((r) => r.method === "PATCH")[0]?.body).toEqual({
      transactions: [
        { id: "u1", category_id: null, memo: "bank words", approved: false },
        { id: "u2", category_id: null, memo: null, approved: false },
        { id: "u3", category_id: null, approved: false },
      ],
    });
    expect(ynab.transactions.map((t) => t.memo)).toEqual(["bank words", null, "kept"]);
  });

  it("sends nothing for an empty list and rejects when YNAB refuses", async () => {
    await setup();
    ynab.transactions.push({ id: "u1", account_id: "a1", date: "2026-10-01", amount: -1000, approved: true, category_id: "c1" });
    await writer.restore([]);
    expect(ynab.requests.filter((r) => r.method === "PATCH")).toHaveLength(0);
    ynab.failNextBulk = 500;
    await expect(writer.restore([{ id: "u1", categoryId: null }])).rejects.toThrow();
    expect(ynab.transactions[0]?.approved).toBe(true);
  });
});

describe("the YNAB writer: drop an unapproved transaction (mw-mr4xgrw.68)", () => {
  const unapproved = { id: "hold-1", account_id: "a1", date: "2026-11-21", amount: -100_000, payee_name: "DANBURY HOSPITAL", approved: false };

  it("deletes the transaction in YNAB by its id, and nothing else", async () => {
    await setup();
    ynab.transactions.push(unapproved, { ...unapproved, id: "hold-2" });
    await writer.drop("hold-1");
    expect(ynab.transactions.map((t) => t.id)).toEqual(["hold-2"]);
    expect(ynab.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
  });

  it("treats one already gone as dropped", async () => {
    await setup();
    await expect(writer.drop("nope")).resolves.toBeUndefined();
  });

  it("rejects with the busy line while YNAB's hour is used up, sending nothing", async () => {
    await setup();
    ynab.transactions.push(unapproved);
    localStorage.setItem(YNAB_BUSY_KEY, String(Date.now() + 60_000));
    const before = ynab.requests.length;
    await expect(writer.drop("hold-1")).rejects.toThrow(/YNAB is busy/);
    expect(ynab.requests).toHaveLength(before);
    expect(ynab.transactions).toHaveLength(1);
  });
});

/** The phone's own failures (mw-mr4xgrw.250): its database, and the code itself. */
const PHONE_FAILURES: [string, () => Error][] = [
  ["a Dexie error", () => new Dexie.DatabaseClosedError("DatabaseClosedError: Database has been closed")],
  ["a DOMException", () => new DOMException("The transaction was aborted.", "AbortError")],
  ["a TypeError", () => new TypeError("Cannot read properties of undefined")],
];
const PHONE = "This phone could not do that.";

describe("the YNAB writer: outbox reason in plain words (mw-mr4xgrw.248)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const reason = async () => (await db.ynabOutbox.toArray())[0]?.reason;

  it.each(PHONE_FAILURES)("keeps %s inside send as words that blame the phone, never its own text", async (_name, failure) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await setup();
    vi.spyOn(YnabOutboxRepository.prototype, "getLink").mockRejectedValue(failure());

    await writer.create(entry);
    await writer.settled();

    expect(await reason()).toBe(PHONE);
    expect(lastStatus()?.line).toBe(`Will try again: ${PHONE}`);
    expect(console.error).toHaveBeenCalled();
    expect(posts()).toHaveLength(0);
  });

  it("keeps a YNAB refusal's reason as YNAB worded it", async () => {
    await setup();
    const client = createYnabClient("revoked", ynab.fetch);
    stop();
    writer = createYnabWriter({ getClient: async () => client, page, onStatus: (s) => statuses.push(s) });
    stop = writer.start();

    await writer.create(entry);
    await writer.settled();

    expect(await reason()).toBe("YNAB did not accept this token.");
  });
});

describe("the YNAB writer: the phone refuses after the merge patch (mw-mr4xgrw.263)", () => {
  const pair = { keepId: "bank-cleaners", removeId: "tt-cleaners", categoryId: "c2", memo: "TT:alert-0000000000000001" };
  const second = { keepId: "bank-taqueria", removeId: "tt-taqueria", categoryId: "c1", memo: "TT:alert-0000000000000002" };
  const deletes = () => ynab.requests.filter((r) => r.method === "DELETE");
  const patches = () => ynab.requests.filter((r) => r.method === "PATCH");

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(PHONE_FAILURES)("says the bank's copies were sorted when %s refuses the read after it, and a second Merge deletes each copy once", async (_name, failure) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await setup();
    const { bank, tracker } = doubledCharges();
    ynab.transactions.push(...bank, ...tracker);
    const real = YnabRepository.prototype.getConnection;
    let reads = 0;
    vi.spyOn(YnabRepository.prototype, "getConnection").mockImplementation(async function (this: YnabRepository) {
      // the first read is the patch's, the second the one before the deletes
      if (++reads === 2) throw failure();
      return real.call(this);
    });

    await expect(writer.mergePairs([pair, second])).rejects.toThrow(new Error("The bank's copies were sorted, but this phone could not go on. Merge again."));
    expect(patches()).toHaveLength(1);
    expect(deletes()).toHaveLength(0);
    expect(console.error).toHaveBeenCalled();

    await writer.mergePairs([pair, second]);
    expect(deletes()).toHaveLength(2);
    expect(ynab.transactions.map((t) => t.id)).toEqual(["bank-cleaners", "bank-taqueria"]);
  });
});

describe("the YNAB writer: Clear All Data while a send is out", () => {
  it("a send that ends after the clear puts no queued write or link back, and the one behind it never goes", async () => {
    await setup();
    let answer: () => void = () => {};
    let posted: () => void = () => {};
    const out = new Promise<void>((resolve) => (posted = resolve));
    const held = new Promise<void>((resolve) => (answer = resolve));
    const real = ynab.fetch;
    const client = createYnabClient("good", async (input, init) => {
      if ((init?.method ?? "GET") === "POST") {
        posted();
        await held;
      }
      return real(input, init);
    });
    stop();
    writer = createYnabWriter({ getClient: async () => client, page });
    stop = writer.start();
    await writer.create(entry);
    await writer.create({ ...entry, amount: 7 });
    await out;

    // the database's half of the clear; YNAB's disconnect comes after it, so the connection is still here
    await new YnabOutboxRepository().clearAll();
    answer();
    await writer.settled();

    expect(await db.ynabOutbox.count()).toBe(0);
    expect(await db.ynabLinks.count()).toBe(0);
    expect(posts()).toHaveLength(1);
  });
});
