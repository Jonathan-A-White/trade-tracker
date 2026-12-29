import { Blob as NodeBlob } from "node:buffer";
import { vault } from "bsv-kit/bsv";
import { db } from "@/db/database";
import { FACTORY_FINGERPRINT_CREDENTIAL_KEY, FACTORY_FINGERPRINT_VAULT_KEY } from "@/services/factory-service";
import { waitForDayKept } from "@/test/end-the-day";
import { PER_ADDRESS_KEYS } from "./keys";
import { packPhone, type Pack } from "./pack";
import { restoreFromPack } from "./unpack";

const photo = (bytes: number[]) => new Blob([new Uint8Array(bytes)], { type: "image/jpeg" });

const KEPT: Record<string, string> = {
  "tradetracker-factory-public": "02aabb",
  "tradetracker-ynab-token": '{"iv":"x","ciphertext":"y"}',
  "tradetracker-setting-ynab": "on",
  "tradetracker-family-me": "Sarah",
  "bsv-kit.licence": '{"state":"licensed"}',
};
const PER_ADDRESS: Record<string, string> = {
  [FACTORY_FINGERPRINT_VAULT_KEY]: '{"wrapped":"w"}',
  [FACTORY_FINGERPRINT_CREDENTIAL_KEY]: "Y3JlZA==",
};

const unsubscribe = vi.fn(async () => true);
let subscribed = true;

function stubWorker() {
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      getRegistration: async () => ({
        pushManager: { getSubscription: async () => (subscribed ? { unsubscribe } : null) },
      }),
    },
  });
}

/** A pack made at the old address: two stores, one trip with two lines, one pending lookup with a photo. */
async function packedAtOldAddress(): Promise<Pack> {
  await db.stores.bulkAdd([
    { id: "s1", name: "Trader Joe's", createdAt: 1, updatedAt: 1 },
    { id: "s2", name: "Aldi", createdAt: 1, updatedAt: 1 },
  ] as never);
  await db.trips.add({ id: "t1", storeId: "s1", status: "completed", startedAt: 5, createdAt: 5, updatedAt: 5 } as never);
  await db.tripItems.bulkAdd([
    { id: "l1", tripId: "t1", itemId: "i1" },
    { id: "l2", tripId: "t1", itemId: "i2" },
  ] as never);
  await db.pendingLookups.add({ id: "p1", barcode: "9", tripId: "t1", itemId: "i2", photos: [photo([1, 2])], status: "waiting", createdAt: 7 } as never);
  await db.familyCards.add({ id: "c1", lastFour: "1234", owner: "anyone" } as never);
  for (const [k, v] of Object.entries({ ...KEPT, ...PER_ADDRESS })) localStorage.setItem(k, v);
  const pack = await packPhone({ origin: "http://old.example" });
  return JSON.parse(JSON.stringify(pack)) as Pack;
}

async function emptyPhone() {
  await Promise.all(db.tables.map((t) => t.clear()));
  localStorage.clear();
}

describe("restoreFromPack", () => {
  // fake-indexeddb copies a row with structuredClone, which keeps node's Blob and turns jsdom's into {}
  beforeAll(() => vi.stubGlobal("Blob", NodeBlob));
  afterAll(() => vi.unstubAllGlobals());

  beforeEach(async () => {
    await emptyPhone();
    unsubscribe.mockClear();
    subscribed = true;
    stubWorker();
  });
  afterEach(() => Reflect.deleteProperty(navigator, "serviceWorker"));

  it("names the per-address keys in keys.ts: the fingerprint's wrapped copy and its credential id", () => {
    expect([...PER_ADDRESS_KEYS].sort()).toEqual([FACTORY_FINGERPRINT_CREDENTIAL_KEY, FACTORY_FINGERPRINT_VAULT_KEY].sort());
  });

  it("refuses a file whose app is not trade-tracker, and changes nothing", async () => {
    const pack = await packedAtOldAddress();
    await emptyPhone();
    await db.stores.add({ id: "mine", name: "Mine", createdAt: 1, updatedAt: 1 } as never);
    await expect(restoreFromPack({ ...pack, app: "lampas" })).rejects.toThrow("This file is not a Trade Tracker pack.");
    await expect(restoreFromPack({ hello: 1 })).rejects.toThrow("This file is not a Trade Tracker pack.");
    expect(await db.stores.count()).toBe(1);
  });

  it("refuses a pack whose version is above 1", async () => {
    const pack = await packedAtOldAddress();
    await emptyPhone();
    await expect(restoreFromPack({ ...pack, version: 2 })).rejects.toThrow(/version 2/);
    expect(await db.stores.count()).toBe(0);
  });

  it("refuses a pack made at this address, and changes nothing", async () => {
    const pack = await packedAtOldAddress();
    localStorage.setItem("tradetracker-theme", "dark");
    await expect(restoreFromPack({ ...pack, from: location.origin })).rejects.toThrow("This file was packed at this address");
    expect(await db.stores.count()).toBe(2);
    expect(localStorage.getItem("tradetracker-theme")).toBe("dark");
    expect(unsubscribe).not.toHaveBeenCalled();
  });

  it("replaces the tables and the app's own keys with the pack's, and returns the counts", async () => {
    const pack = await packedAtOldAddress();
    await emptyPhone();
    await db.stores.add({ id: "old", name: "Old", createdAt: 1, updatedAt: 1 } as never);
    localStorage.setItem("tradetracker-theme", "dark");
    localStorage.setItem("tradetracker-setting-family", "on");
    localStorage.setItem("someone-elses-key", "stays");

    const counts = await restoreFromPack(pack);

    expect(counts).toEqual({ stores: 2, items: 0, trips: 1, priceHistory: 0, photos: 1 });
    expect((await db.stores.toArray()).map((s) => s.id).sort()).toEqual(["s1", "s2"]);
    expect(await db.tripItems.count()).toBe(2);
    expect(await db.familyCards.count()).toBe(1);
    const [lookup] = await db.pendingLookups.toArray();
    expect(lookup.photos[0]).toBeInstanceOf(Blob);
    // the pack's keys are written, the phone's own that the pack lacks are gone, a key the app does not own is left
    expect(localStorage.getItem("tradetracker-theme")).toBeNull();
    expect(localStorage.getItem("tradetracker-setting-family")).toBeNull();
    expect(localStorage.getItem("someone-elses-key")).toBe("stays");
    for (const [k, v] of Object.entries(KEPT)) expect(localStorage.getItem(k), k).toBe(v);
  });

  it("drops the fingerprint's keys, which are bound to the old hostname", async () => {
    const pack = await packedAtOldAddress();
    expect(Object.keys(pack.storage)).toEqual(expect.arrayContaining([...PER_ADDRESS_KEYS]));
    await emptyPhone();
    await restoreFromPack(pack);
    for (const key of PER_ADDRESS_KEYS) expect(localStorage.getItem(key), key).toBeNull();
    expect(localStorage.getItem("tradetracker-factory-public")).toBe("02aabb");
  });

  it("ends an unlock kept from before, which was the replaced key's", async () => {
    const pack = await packedAtOldAddress();
    await emptyPhone();
    await vault.createKeySession({}).setKey(new Uint8Array(32).fill(5));
    await waitForDayKept();
    await restoreFromPack(pack);
    expect(await vault.indexedDbSessionStore().get()).toBeNull();
  });

  it("turns this address's push subscription off, so Notify me is offered again", async () => {
    const pack = await packedAtOldAddress();
    await emptyPhone();
    await restoreFromPack(pack);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("still restores when the browser has no push subscription or will not unsubscribe", async () => {
    const pack = await packedAtOldAddress();
    await emptyPhone();
    subscribed = false;
    await restoreFromPack(pack);
    expect(await db.stores.count()).toBe(2);
    await emptyPhone();
    subscribed = true;
    unsubscribe.mockRejectedValueOnce(new Error("no"));
    await restoreFromPack(pack);
    expect(await db.stores.count()).toBe(2);
  });

  it("restores an old text total, leaves out the budget that is no number and counts the one value left out", async () => {
    const pack = await packedAtOldAddress();
    Object.assign(pack.db.tables.trips[0] as object, { actualTotal: "12.50", budget: "abc" });
    const rows = structuredClone(pack.db.tables);
    await emptyPhone();

    const counts = await restoreFromPack(pack);

    expect(counts).toEqual({ stores: 2, items: 0, trips: 1, priceHistory: 0, photos: 1, leftOut: 1 });
    const expected = rows.trips[0] as Record<string, unknown>;
    expected.actualTotal = 12.5;
    delete expected.budget;
    expect(await db.trips.toArray()).toStrictEqual([expected]);
    expect(await db.stores.toArray()).toEqual(rows.stores);
    expect(await db.tripItems.toArray()).toEqual(rows.tripItems);
  });

  it("refuses a pack whose trip row is null, and leaves the tables and the app's keys as they were", async () => {
    const pack = await packedAtOldAddress();
    await emptyPhone();
    await db.stores.add({ id: "mine", name: "Mine", createdAt: 1, updatedAt: 1 });
    localStorage.setItem("tradetracker-theme", "dark");
    const phone = async () => [await Promise.all(db.tables.map((t) => t.toArray())), { ...localStorage }];
    const before = await phone();

    pack.db.tables.trips = [null];
    await expect(restoreFromPack(pack)).rejects.toThrow("trips[0]: must be an object");

    expect(await phone()).toEqual(before);
    expect(unsubscribe).not.toHaveBeenCalled();
  });

  it("shows only the first three of a pack's 100 wrong rows", async () => {
    const pack = await packedAtOldAddress();
    pack.db.tables.trips = Array<null>(100).fill(null);

    await expect(restoreFromPack(pack)).rejects.toThrow(
      "trips[0]: must be an object, trips[1]: must be an object, trips[2]: must be an object, and 97 more",
    );
  });

  it("restores a move file whose rows hold every optional field exactly as packed, leaving nothing out", async () => {
    await db.stores.add({ id: "s", name: "Shop", city: "Hartford", state: "CT", notes: "n", createdAt: 1, updatedAt: 1 });
    await db.items.add({
      id: "a", barcode: "111", name: "Milk", currentPrice: 1, unitType: "per_lb", category: "Dairy", pricedAt: 3, createdAt: 1, updatedAt: 1,
    });
    await db.trips.add({
      id: "t", storeId: "s", status: "active", startedAt: 1, endedAt: 2, scannedSubtotal: 2, actualTotal: 2.1, budget: 40, note: "Weekly",
      receiptPending: { txid: "x", sentAt: 4, request: { store: "Shop", lines: [] } },
      receiptReconcile: {
        changes: [{ tripItemId: "l", name: "Milk", oldPrice: 1, newPrice: 2, oldQuantity: 1, newQuantity: 1, oldWeightLbs: null, newWeightLbs: null }],
        unmatched: [{ text: "BAG", price: 0.1, quantity: 1, weightLbs: null, tripItemId: null, confidence: "low" }],
        added: [], matchedTripItemIds: ["l"], total: null, unreadable: null,
      },
      createdAt: 1, updatedAt: 1,
    });
    await db.tripItems.bulkAdd([
      {
        id: "l", tripId: "t", itemId: "a", price: 2, quantity: 1, weightLbs: 1.5, lineTotal: 3, onSale: true, taxOverride: false,
        bottleDeposit: 0.05, priceFlag: "add", guess: { basis: "Last price you paid." }, addedAt: 1,
      },
      { id: "p", tripId: "t", itemId: "pending:9", price: 0, quantity: 1, lineTotal: 0, onSale: false, pending: true, addedAt: 2 },
    ]);
    await db.priceHistory.add({ id: "h", itemId: "a", storeId: "s", tripItemId: "l", price: 2, recordedAt: 1 });
    const phone = () => Promise.all(db.tables.map((t) => t.toArray()));
    const before = await phone();
    const pack = JSON.parse(JSON.stringify(await packPhone({ origin: "http://old.example" }))) as Pack;
    await emptyPhone();

    expect(await restoreFromPack(pack)).toStrictEqual({ stores: 1, items: 1, trips: 1, priceHistory: 1, photos: 0 });

    expect(await phone()).toStrictEqual(before);
  });
});

// mw-mr4xgrw.277: the move file's other tables are checked too. A row that cannot be read is left out and counted, never refused.
describe("restoreFromPack and the other tables", () => {
  beforeAll(() => vi.stubGlobal("Blob", NodeBlob));
  afterAll(() => vi.unstubAllGlobals());

  beforeEach(async () => {
    await emptyPhone();
    stubWorker();
  });
  afterEach(() => Reflect.deleteProperty(navigator, "serviceWorker"));

  const transaction = {
    accountId: "acct", date: "2026-11-05", amount: 12.5, payeeName: "Aldi",
    splits: [{ categoryId: "cat", amount: 12.5, memo: "half" }], memo: "weekly",
  };

  /** A row for every table but the five of the backup, each holding what the app writes there, the legal nulls too. */
  async function fillOthers() {
    const rows: Record<string, Record<string, unknown>[]> = {
      pendingLookups: [
        {
          id: "p1", barcode: "9", tripId: "t1", itemId: "pending:9", mode: "new-item", photos: [photo([1, 2, 3])], status: "failed",
          gristTxid: "tx", sentAt: 4, resentAt: 5, notBack: true, answer: "{}", error: "no", noPrice: true, createdAt: 7,
        },
      ],
      ynabConnection: [
        { id: "connection", budgetId: "b", budgetName: "Ours", connectedAt: 1, categoriesKnowledge: 2, accountsKnowledge: 3, payeesKnowledge: 4 },
      ],
      ynabCategories: [{ id: "cat", groupId: "g", groupName: "Food", name: "Groceries", hidden: false, balance: -1.5 }],
      ynabAccounts: [{ id: "acct", name: "Checking", type: "checking", onBudget: true, closed: false }],
      ynabPayees: [{ id: "pay", name: "Aldi", transferAccountId: null }],
      ynabOutbox: [
        { clientId: "o1", payload: { kind: "create", localId: "l1", transaction }, stage: "waiting", queuedAt: 9, attempts: 0 },
        { clientId: "o2", payload: { kind: "delete", localId: "l2" }, stage: "failed", queuedAt: 10, attempts: 3, nextAt: 11, reason: "no", sentAt: 12 },
        {
          clientId: "o3",
          payload: { kind: "update", localId: "l3", transaction: { accountId: "a", date: "2026-11-04", amount: 1, transfer: { accountId: "b", payeeId: "p" } } },
          stage: "sent", queuedAt: 13, attempts: 1, sentAt: 14,
        },
      ],
      ynabLinks: [{ localId: "l1", ynabId: "y1", startedAt: 3, bank: true, bankMemo: "" }],
      ynabPayeeRules: [
        { key: "aldi", budgetId: "b", payee: "Aldi", categoryId: "cat", createdAt: 1, approved: 2, alwaysRestores: [{ id: "y", categoryId: null, memo: "m" }] },
      ],
      ynabRuleApprovals: [
        {
          id: "y2", budgetId: "b", ruleKey: "aldi", payee: "Aldi", amount: -1250, date: "2026-11-03", categoryId: "cat",
          previousCategoryId: null, approvedAt: 5, shortBy: 1.25, undone: false,
        },
      ],
      familyCards: [{ id: "c1", lastFour: "1234", owner: "Sarah", accountId: "acct", createdAt: 1 }],
      checkImages: [
        {
          transactionId: "y3", image: photo([255, 0, 7]), addedAt: 2,
          read: { payTo: "Bob", memo: "", category: "Groceries", confidence: "high", why: "clear" },
        },
      ],
    };
    for (const [name, list] of Object.entries(rows)) await db.table(name).bulkPut(list);
    return rows;
  }

  const packNow = async () => JSON.parse(JSON.stringify(await packPhone({ origin: "http://old.example" }))) as Pack;
  const rowsOf = async (name: string) => db.table(name).toArray();
  const bytesOf = async (blob: Blob) => [...new Uint8Array(await blob.arrayBuffer())];
  const othersNow = async () =>
    Object.fromEntries(
      await Promise.all(
        db.tables
          .map((t) => t.name)
          .filter((name) => !["stores", "items", "trips", "tripItems", "priceHistory"].includes(name))
          .map(async (name) => [name, await rowsOf(name)] as const),
      ),
    );

  it("restores a photo, a check image, a date and every legal null exactly, leaving nothing out", async () => {
    const filled = await fillOthers();
    const before = await othersNow();
    expect(Object.keys(before).sort()).toEqual(Object.keys(filled).sort());
    const pack = await packNow();
    await emptyPhone();

    const counts = await restoreFromPack(pack);

    expect(counts.leftOut).toBeUndefined();
    const after = await othersNow();
    expect(after).toStrictEqual(before);
    const [lookup] = await db.pendingLookups.toArray();
    expect(await Promise.all(lookup.photos.map(bytesOf))).toEqual([[1, 2, 3]]);
    const [check] = await db.checkImages.toArray();
    expect(await bytesOf(check.image)).toEqual([255, 0, 7]);
    expect(check.image.type).toBe("image/jpeg");
  });

  /** Restores `pack` onto an empty phone: every other table holds the rows it held before the change, but for `changed`. */
  async function restoresBut(change: (tables: Pack["db"]["tables"]) => void, changed: Record<string, (rows: unknown[]) => unknown[]>) {
    await fillOthers();
    const before = await othersNow();
    const pack = await packNow();
    change(pack.db.tables);
    await emptyPhone();

    const counts = await restoreFromPack(pack);

    const after = await othersNow();
    for (const [name, rows] of Object.entries(before)) {
      expect(after[name], name).toStrictEqual(changed[name] ? changed[name](rows) : rows);
    }
    return counts.leftOut;
  }

  const at = (tables: Pack["db"]["tables"], name: string, i = 0) => tables[name][i] as Record<string, unknown>;

  it("leaves out and counts a family card with a null lastFour", async () => {
    const leftOut = await restoresBut((t) => (at(t, "familyCards").lastFour = null), { familyCards: () => [] });
    expect(leftOut).toBe(1);
  });

  it("leaves out and counts a queued YNAB write with no clientId", async () => {
    const leftOut = await restoresBut((t) => delete at(t, "ynabOutbox").clientId, { ynabOutbox: (rows) => rows.slice(1) });
    expect(leftOut).toBe(1);
  });

  it.each([
    ["an amount that is no number", (p: Record<string, unknown>) => ((p.transaction as Record<string, unknown>).amount = "abc")],
    ["a category that is no text", (p: Record<string, unknown>) => ((p.transaction as Record<string, unknown>).categoryId = {})],
    ["a split part with no amount", (p: Record<string, unknown>) => ((p.transaction as Record<string, unknown>).splits = [{ categoryId: "c" }])],
    ["a split part that is no object", (p: Record<string, unknown>) => ((p.transaction as Record<string, unknown>).splits = [null])],
    ["no transaction", (p: Record<string, unknown>) => delete p.transaction],
    ["an unknown kind", (p: Record<string, unknown>) => (p.kind = "move")],
  ])("never queues half a write: %s leaves the whole write out, counted once", async (_, spoil) => {
    const leftOut = await restoresBut((t) => spoil(at(t, "ynabOutbox").payload as Record<string, unknown>), {
      ynabOutbox: (rows) => rows.slice(1),
    });
    expect(leftOut).toBe(1);
  });

  it("leaves out and counts a queued write with no payload", async () => {
    const leftOut = await restoresBut((t) => delete at(t, "ynabOutbox").payload, { ynabOutbox: (rows) => rows.slice(1) });
    expect(leftOut).toBe(1);
  });

  it("leaves out an optional value that cannot be read, keeping its row, and a photo or image that is none", async () => {
    const leftOut = await restoresBut(
      (t) => {
        at(t, "familyCards").accountId = {};
        at(t, "checkImages").read = { payTo: 3, memo: "", confidence: "certain", why: "" };
        (at(t, "pendingLookups").photos as unknown[]).push({ blob: "not base64!", type: "image/jpeg" });
        at(t, "ynabCategories").balance = "much";
      },
      {
        familyCards: (rows) => rows.map((r) => without(r, "accountId")),
        checkImages: (rows) => rows.map((r) => without(r, "read")),
        ynabCategories: (rows) => rows.map((r) => without(r, "balance")),
      },
    );
    expect(leftOut).toBe(4);
  });

  const without = (row: unknown, field: string) => {
    const copy = { ...(row as Record<string, unknown>) };
    delete copy[field];
    return copy;
  };

  it("leaves out a check image whose image cannot be read, and refuses nothing", async () => {
    const leftOut = await restoresBut((t) => (at(t, "checkImages").image = "gone"), { checkImages: () => [] });
    expect(leftOut).toBe(1);
  });

  // every table of the database has a shape: a row with no key is refused for the backup's five and left out for the rest
  it.each(db.tables.map((t) => t.name))("does not write a row of %s that is not one", async (name) => {
    const pack = await packNow();
    pack.db.tables[name] = [null];
    if (["stores", "items", "trips", "tripItems", "priceHistory"].includes(name)) {
      await expect(restoreFromPack(pack)).rejects.toThrow(`${name}[0]: must be an object`);
      return;
    }
    expect((await restoreFromPack(pack)).leftOut).toBe(1);
    expect(await db.table(name).count()).toBe(0);
    pack.db.tables[name] = [{}];
    expect((await restoreFromPack(pack)).leftOut).toBe(1);
    expect(await db.table(name).count()).toBe(0);
  });
});
