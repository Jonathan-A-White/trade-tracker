import type { YnabAccount, YnabCategory } from "@/contracts/types";
import { db } from "@/db/database";
import { YnabRepository } from "@/db/repositories/ynab-repository";
import { createYnabClient } from "./api";
import { CLEANUP_PAGE, SURE_FROM, buildItems, checkNumberOf, groupPage, loadCleanup, offeredCategories, pageAfter, pairsFrom, payeeHistory, suggestForPayee, withHeldNotes } from "./cleanup";
import { accountOf, doubledCharges, fakeYnab, groupOf, type FakeYnabTransaction } from "./fake-ynab";
import type { YnabTransactionWire } from "./types";

const cat = (id: string, name: string, groupName = "Food"): YnabCategory => ({ id, groupId: groupName, groupName, name, hidden: false });
const categories = [cat("c1", "Groceries"), cat("c2", "Eating Out"), cat("c3", "Household", "Home"), cat("c4", "Stuff I Forgot to Budget For", "Surprises")];
const none = new Set<string>();

let n = 0;
const tx = (payee: string, categoryId: string | null, date: string, over: Partial<YnabTransactionWire> = {}): YnabTransactionWire => ({
  id: `t${++n}`,
  account_id: "a1",
  date,
  amount: -10_000,
  payee_name: payee,
  category_id: categoryId,
  approved: true,
  ...over,
});

describe("a payee whose history splits by the charge's size", () => {
  const withUtilities = [...categories, cat("c5", "Utilities", "Bills")];
  const mint = (category: string | null, date: string, dollars: number, over: Partial<YnabTransactionWire> = {}) => tx("Mint Mobile", category, date, { amount: -dollars * 1000, ...over });
  const history = payeeHistory([mint("c5", "2026-05-18", 585), mint("c4", "2026-08-02", 10), mint("c4", "2026-09-02", 10), mint("c4", "2026-10-02", 10)], none);
  const ctx = { categories: withUtilities, history, tally: null, notCounted: none };

  it("suggests the category of past charges of like size, and says so", () => {
    const [big] = buildItems([mint(null, "2026-10-18", 585.28, { approved: false })], ctx);
    expect(big).toMatchObject({ categoryId: "c5", confidence: "likely", why: "Charges this size went to Utilities.", ticked: false });
    const [small] = buildItems([mint(null, "2026-10-19", 10, { approved: false })], ctx);
    expect(small).toMatchObject({ categoryId: "c4", why: "Charges this size went to Stuff I Forgot to Budget For.", ticked: true, confidence: "sure" });
  });

  it("answers per charge: two charges of one payee on one page get their own categories", () => {
    const items = buildItems([mint(null, "2026-10-18", 585.28, { approved: false }), mint(null, "2026-10-19", 10, { approved: false })], ctx);
    expect(items.map((i) => i.categoryId)).toEqual(["c5", "c4"]);
  });

  it("falls back to the payee's usual category for a size between the two", () => {
    const [mid] = buildItems([mint(null, "2026-10-18", 75, { approved: false })], ctx);
    expect(mid!.why).toBe("Its last 3 here all went to Stuff I Forgot to Budget For.");
  });

  it("does not split when the sizes of the categories overlap", () => {
    const overlapping = payeeHistory([mint("c1", "2026-08-01", 90), mint("c1", "2026-08-08", 110), mint("c3", "2026-08-15", 100)], none);
    expect(suggestForPayee("Mint Mobile", overlapping, withUtilities, null, "out", 100)?.why).toBe("2 of 3 here went to Groceries.");
  });

  it("leaves a payee whose history is one category as it was", () => {
    const one = payeeHistory([mint("c1", "2026-08-01", 10), mint("c1", "2026-08-08", 600), mint("c1", "2026-08-15", 12)], none);
    expect(suggestForPayee("Mint Mobile", one, withUtilities, null, "out", 585)).toMatchObject({ categoryId: "c1", confidence: "sure", why: "Its last 3 here all went to Groceries." });
  });
});

describe("the cleanup's rules", () => {
  it("keeps the sure rule's N at three", () => {
    expect(SURE_FROM).toBe(3);
    expect(CLEANUP_PAGE).toBe(20);
  });

  it("is sure when the payee's last three categorized transactions all used one category", () => {
    const history = payeeHistory(
      [tx("Trader Joe's", "c2", "2026-01-01"), tx("Trader Joe's", "c1", "2026-09-01"), tx("Trader Joe's", "c1", "2026-09-08"), tx("Trader Joe's", "c1", "2026-09-15")],
      none,
    );
    const found = suggestForPayee("Trader Joe's", history, categories, null);
    expect(found).toMatchObject({ categoryId: "c1", confidence: "sure" });
  });

  it("is not sure when one of the last three differs, or fewer than three were categorized", () => {
    const mixed = payeeHistory([tx("Costco", "c1", "2026-09-01"), tx("Costco", "c1", "2026-09-08"), tx("Costco", "c3", "2026-09-15")], none);
    expect(suggestForPayee("Costco", mixed, categories, null)).toMatchObject({ categoryId: "c1", confidence: "likely" });
    const two = payeeHistory([tx("Costco", "c1", "2026-09-01"), tx("Costco", "c1", "2026-09-08")], none);
    expect(suggestForPayee("Costco", two, categories, null)?.confidence).toBe("likely");
    const one = payeeHistory([tx("Costco", "c1", "2026-09-01")], none);
    expect(suggestForPayee("Costco", one, categories, null)).toBeNull();
  });

  it("counts neither unapproved, nor uncategorized, nor split, nor transfer, nor deleted transactions as history", () => {
    const history = payeeHistory(
      [
        tx("Shell", "c2", "2026-09-01"),
        tx("Shell", "c3", "2026-09-02", { approved: false }),
        tx("Shell", null, "2026-09-03"),
        tx("Shell", "unc", "2026-09-04"),
        tx("Shell", "c3", "2026-09-05", { subtransactions: [{ amount: -5_000, category_id: "c3" }, { amount: -5_000, category_id: "c1" }] }),
        tx("Shell", "c3", "2026-09-06", { transfer_account_id: "a2" }),
        tx("Shell", "c3", "2026-09-07", { deleted: true }),
      ],
      new Set(["unc"]),
    );
    expect(history.get("shell")).toEqual([{ date: "2026-09-01", categoryId: "c2", amount: 10 }]);
  });

  it("matches the payee whatever the case and outer spaces", () => {
    const history = payeeHistory([tx("  TRADER JOE'S ", "c1", "2026-09-01"), tx("Trader Joe's", "c1", "2026-09-02"), tx("trader joe's", "c1", "2026-09-03")], none);
    expect(suggestForPayee("Trader Joe's", history, categories, null)?.confidence).toBe("sure");
  });

  it("offers only a category the budget offers", () => {
    const history = payeeHistory([tx("Old", "gone", "2026-09-01"), tx("Old", "gone", "2026-09-02"), tx("Old", "gone", "2026-09-03")], none);
    expect(suggestForPayee("Old", history, categories, null)).toBeNull();
  });

  it("builds items oldest first, a categorized one keeping its own category, and ticks only the sure", () => {
    const rows = [
      tx("Mystery", null, "2026-10-03", { approved: false }),
      tx("Trader Joe's", null, "2026-10-05", { approved: false }),
      tx("Shell", "c2", "2026-10-02", { approved: false, category_name: "Eating Out" }),
      tx("Trader Joe's", null, "2026-10-01", { approved: false }),
    ];
    const history = payeeHistory([tx("Trader Joe's", "c1", "2026-09-01"), tx("Trader Joe's", "c1", "2026-09-02"), tx("Trader Joe's", "c1", "2026-09-03")], none);
    const items = buildItems(rows, { categories, history, tally: null, notCounted: none });
    expect(items.map((i) => [i.payee, i.date])).toEqual([
      ["Trader Joe's", "2026-10-01"],
      ["Shell", "2026-10-02"],
      ["Mystery", "2026-10-03"],
      ["Trader Joe's", "2026-10-05"],
    ]);
    expect(items.map((i) => [i.categoryId, i.confidence, i.ticked])).toEqual([
      ["c1", "sure", true],
      ["c2", "unsure", false],
      ["c4", "unsure", false],
      ["c1", "sure", true],
    ]);
  });

  describe("an unsure guess (his words, 2026-11-11)", () => {
    const ctx = (over: Partial<Parameters<typeof buildItems>[1]> = {}) => ({ categories, history: payeeHistory([], none), tally: null, notCounted: none, ...over });

    it("puts a payee nothing is known of in Stuff I Forgot to Budget For, unticked, and says so", () => {
      const [item] = buildItems([tx("8631 Bus Dirpay", null, "2026-10-03", { approved: false })], ctx());
      expect(item).toMatchObject({ categoryId: "c4", confidence: "unsure", ticked: false });
      expect(item!.why).toContain("Stuff I Forgot to Budget For");
      expect(item!.why).not.toMatch(/everyday/i);
    });

    it("leaves no category chosen only when the budget has no Stuff I Forgot to Budget For", () => {
      const [item] = buildItems([tx("ABC Fundraising", null, "2026-10-03", { approved: false })], ctx({ categories: categories.slice(0, 3) }));
      expect(item).toMatchObject({ categoryId: null, confidence: "unsure", ticked: false });
    });

    it("keeps a sure group sure and ticked", () => {
      const history = payeeHistory([tx("Costco", "c1", "2026-09-01"), tx("Costco", "c1", "2026-09-02"), tx("Costco", "c1", "2026-09-03")], none);
      const [item] = buildItems([tx("Costco", null, "2026-10-03", { approved: false })], ctx({ history }));
      expect(item).toMatchObject({ categoryId: "c1", confidence: "sure", ticked: true });
    });

    it("tells the screen which categories the payee has been seen in, from its YNAB history and tally", () => {
      const history = payeeHistory([tx("Costco", "c1", "2026-09-01"), tx("Costco", "c3", "2026-09-02")], none);
      const tally = { budgetId: "b", since: "2024-01-01", readAt: 0, payees: { Costco: { c2: 1 } } };
      const [item] = buildItems([tx("Costco", null, "2026-10-03", { approved: false })], ctx({ history, tally }));
      expect([...item!.seen].sort()).toEqual(["c1", "c2", "c3"]);
      expect(item!.open).toBe(true);
    });
  });

  it("groups a page by payee, the groups with a sure one first, then by oldest", () => {
    const rows = [
      tx("Mystery", null, "2026-10-01", { approved: false }),
      tx("Shell", null, "2026-10-02", { approved: false }),
      tx("Trader Joe's", null, "2026-10-03", { approved: false }),
      tx("Shell", null, "2026-10-04", { approved: false }),
      tx("Trader Joe's", null, "2026-10-05", { approved: false }),
    ];
    const history = payeeHistory([tx("Trader Joe's", "c1", "2026-09-01"), tx("Trader Joe's", "c1", "2026-09-02"), tx("Trader Joe's", "c1", "2026-09-03")], none);
    const groups = groupPage(buildItems(rows, { categories, history, tally: null, notCounted: none }));
    expect(groups.map((g) => [g.payee, g.items.length, g.total])).toEqual([
      ["Trader Joe's", 2, -20],
      ["Mystery", 1, -10],
      ["Shell", 2, -20],
    ]);
  });

  it("pages twenty at a time, skipping past the ones left unapproved", () => {
    const items = Array.from({ length: 45 }, (_, i) => ({ id: `i${i}` }));
    expect(pageAfter(items, 0).map((i) => i.id)).toHaveLength(20);
    expect(pageAfter(items, 40).map((i) => i.id)).toEqual(["i40", "i41", "i42", "i43", "i44"]);
    expect(pageAfter(items, 45)).toEqual([]);
  });
});

describe("checks (his words, 2026-11-12)", () => {
  const ctx = { categories, history: payeeHistory([], none), tally: null, notCounted: none };

  it("knows a check by its payee text: CHECK <number>, as YNAB writes it from the bank", () => {
    expect(checkNumberOf("CHECK 1089 *8368")).toBe("1089");
    expect(checkNumberOf("  check 77")).toBe("77");
    expect(checkNumberOf("Check #1090 *8368")).toBe("1090");
    expect(checkNumberOf("Checkers Drive-In")).toBeNull();
    expect(checkNumberOf("Trader Joe's")).toBeNull();
    expect(checkNumberOf("Check Into Cash")).toBeNull();
  });

  it("sorts checks after every other transaction, even an older one, and each check is its own card", () => {
    const rows = [
      tx("CHECK 1089 *8368", null, "2026-01-22", { approved: false, id: "k1" }),
      tx("CHECK 1090 *8368", null, "2026-01-23", { approved: false, id: "k2" }),
      tx("CHECK 1089 *8368", null, "2026-02-01", { approved: false, id: "k3" }),
      tx("Mystery", null, "2026-10-03", { approved: false }),
      tx("Shell", null, "2026-10-04", { approved: false }),
    ];
    const items = buildItems(rows, ctx);
    expect(items.map((i) => i.payee)).toEqual(["Mystery", "Shell", "CHECK 1089 *8368", "CHECK 1090 *8368", "CHECK 1089 *8368"]);
    expect(items.map((i) => i.check)).toEqual([undefined, undefined, "1089", "1090", "1089"]);
    const groups = groupPage(items);
    expect(groups.map((g) => [g.payee, g.items.length])).toEqual([
      ["Mystery", 1],
      ["Shell", 1],
      ["CHECK 1089 *8368", 1],
      ["CHECK 1090 *8368", 1],
      ["CHECK 1089 *8368", 1],
    ]);
    expect(new Set(groups.map((g) => g.key)).size).toBe(5);
  });

  it("keeps a check with a sure group last too, and never learns a payee from a check's history", () => {
    const history = payeeHistory([tx("CHECK 1089 *8368", "c1", "2026-09-01"), tx("CHECK 1089 *8368", "c1", "2026-09-02"), tx("CHECK 1089 *8368", "c1", "2026-09-03")], none);
    expect(history.size).toBe(0);
    const [check] = buildItems([tx("CHECK 1089 *8368", null, "2026-01-22", { approved: false })], { ...ctx, history });
    expect(check).toMatchObject({ categoryId: "c4", confidence: "unsure", ticked: false, open: false });
  });
});

describe("an inflow (his words, 2026-11-12: 'Inflow should go to Ready to Assign')", () => {
  const groups = [
    groupOf("gi", "Internal Master Category", [["unc", "Uncategorized"], ["rta", "Inflow: Ready to Assign"]]),
    groupOf("g1", "Food", [["c1", "Groceries"]]),
    groupOf("g3", "Surprises", [["c4", "Stuff I Forgot to Budget For"]]),
  ];
  const past = (payee: string, categoryId: string, date: string, amount = 100_000, categoryName = "x") =>
    ({ id: `h${++n}`, account_id: "a1", date, amount, payee_name: payee, category_id: categoryId, category_name: categoryName, approved: true }) as YnabTransactionWire;

  beforeEach(async () => {
    await Promise.all(db.tables.map((t) => t.clear()));
    const repo = new YnabRepository();
    await repo.saveConnection({ budgetId: "b1", budgetName: "Our Budget" });
    await repo.applyCategories(groups, 1);
  });

  const load = async (rows: YnabTransactionWire[]) => {
    const ynab = fakeYnab("good", [{ id: "b1", name: "Our Budget", categoryGroups: groups, accounts: [], payees: [] }]);
    ynab.transactions.push(...rows.map((r) => ({ ...r, id: r.id!, account_id: r.account_id! })));
    return loadCleanup(createYnabClient("good", ynab.fetch), "b1", Date.parse("2026-11-12"));
  };

  it("offers YNAB's Inflow: Ready to Assign (found in its internal group, not by name), and not Uncategorized", async () => {
    const { categories, notCounted } = offeredCategories(await new YnabRepository().listCategories());
    expect(categories.map((c) => c.id)).toContain("rta");
    expect(categories.map((c) => c.id)).not.toContain("unc");
    expect(notCounted.has("unc")).toBe(true);
    expect(notCounted.has("rta")).toBe(false);
  });

  it("suggests an uncategorized $108.93 Chase Rewards inflow into Ready to Assign, unticked, saying so", async () => {
    const { items } = await load([tx("Chase Rewards", null, "2026-03-17", { approved: false, amount: 108_930, id: "cr1" })]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ amount: 108.93, categoryId: "rta", confidence: "unsure", ticked: false, open: false });
    expect(items[0]!.why).toContain("Ready to Assign");
    expect(items[0]!.why).not.toContain("Stuff I Forgot");
  });

  it("is likely Ready to Assign when the payee's earlier inflows went there", async () => {
    const { items } = await load([
      past("Chase Rewards", "rta", "2026-01-10", 254_300, "Inflow: Ready to Assign"),
      past("Chase Rewards", "rta", "2026-02-10", 120_000, "Inflow: Ready to Assign"),
      tx("Chase Rewards", null, "2026-03-17", { approved: false, amount: 108_930, id: "cr1" }),
    ]);
    expect(items[0]).toMatchObject({ categoryId: "rta", confidence: "likely", ticked: false });
  });

  it("is likely Ready to Assign from a single earlier inflow there", async () => {
    const { items } = await load([past("Citi Rewards", "rta", "2026-01-10", 136_400), tx("Citi Rewards", null, "2026-03-17", { approved: false, amount: 196_010, id: "ci1" })]);
    expect(items[0]).toMatchObject({ categoryId: "rta", confidence: "likely" });
  });

  it("never lets the fallback in for an inflow, even when the budget's fallback category exists and the payee is unknown", () => {
    const categoriesWithRta = [...categories, cat("rta", "Inflow: Ready to Assign", "Internal Master Category")];
    const [item] = buildItems([tx("Mystery Refund", null, "2026-03-17", { approved: false, amount: 5_000 })], {
      categories: categoriesWithRta,
      history: payeeHistory([], none),
      tally: null,
      notCounted: new Set(["unc"]),
      inflow: categoriesWithRta[4],
    });
    expect(item!.categoryId).toBe("rta");
    expect(item!.categoryId).not.toBe("c4");
  });

  it("leaves an inflow with no category (not the fallback) when the budget offers no Ready to Assign", () => {
    const [item] = buildItems([tx("Mystery Refund", null, "2026-03-17", { approved: false, amount: 5_000 })], { categories, history: payeeHistory([], none), tally: null, notCounted: none });
    expect(item).toMatchObject({ categoryId: null, confidence: "unsure", ticked: false, open: false });
  });

  it("keeps a refund's own spending history: an inflow from a payee whose earlier inflows all went to Groceries is sure Groceries", async () => {
    const { items } = await load([
      past("Trader Joe's", "c1", "2026-01-10"),
      past("Trader Joe's", "c1", "2026-02-10"),
      past("Trader Joe's", "c1", "2026-03-10"),
      tx("Trader Joe's", null, "2026-03-17", { approved: false, amount: 12_000, id: "tj" }),
    ]);
    expect(items[0]).toMatchObject({ categoryId: "c1", confidence: "sure" });
  });

  it("does not let an inflow's history steer an outflow of the same payee, nor the reverse", async () => {
    const { items } = await load([
      past("Chase Rewards", "rta", "2026-01-10", 254_300),
      past("Chase Rewards", "rta", "2026-01-11", 254_300),
      past("Chase Rewards", "rta", "2026-01-12", 254_300),
      tx("Chase Rewards", null, "2026-03-17", { approved: false, amount: -5_000, id: "out" }),
    ]);
    expect(items[0]!.categoryId).toBe("c4");
  });
});

describe("a transfer says what moved (his words, 2026-11-12: 'transfer is right, but needs to be more detailed')", () => {
  const account = (id: string, name: string, type: string, onBudget = true): YnabAccount => ({ id, name, type, onBudget, closed: false });
  const accounts = [
    account("pnc", "PNC Checking", "checking"),
    account("citi", "Citi Double Cash", "creditCard"),
    account("sav", "Ally Savings", "savings"),
    account("cash", "Wallet", "cash"),
    account("mtg", "Home Mortgage", "mortgage"),
    account("inv", "Brokerage", "otherAsset", false),
    account("amex", "Amex Gold", "creditCard"),
  ];
  const ctx = (known: YnabTransactionWire[] = []) => ({ categories, history: payeeHistory([], none), tally: null, notCounted: none, accounts, known });
  // a pair: `mine` is the unapproved side, `theirs` the side in the other account
  const pair = (from: string, to: string, over: Partial<YnabTransactionWire> = {}, otherApproved: boolean | null = true) => {
    const at = ++n;
    const mine = tx(`Transfer : ${accounts.find((a) => a.id === from)!.name}`, null, "2026-02-17", { id: `m${at}`, account_id: to, amount: 6_925_280, approved: false, transfer_account_id: from, transfer_transaction_id: otherApproved === null ? null : `o${at}`, ...over });
    const theirs = tx(`Transfer : ${accounts.find((a) => a.id === to)!.name}`, null, "2026-02-17", { id: `o${at}`, account_id: from, amount: -6_925_280, approved: otherApproved ?? false, transfer_account_id: to, transfer_transaction_id: mine.id });
    return { mine, theirs };
  };
  const build = (mine: YnabTransactionWire, theirs?: YnabTransactionWire) => buildItems([mine], ctx(theirs ? [mine, theirs] : [mine]))[0]!;

  it("says a credit card payment in words: both accounts by their YNAB names, the direction, the kind, the date", () => {
    const { mine, theirs } = pair("pnc", "citi");
    expect(build(mine, theirs).note).toBe("Credit card payment: $6,925.28 from PNC Checking to Citi Double Cash, 2026-02-17");
    // the same transfer seen from the other account's side reads the same way
    expect(build({ ...theirs, approved: false }, mine).note).toBe("Credit card payment: $6,925.28 from PNC Checking to Citi Double Cash, 2026-02-17");
  });

  it("names each kind from the accounts' YNAB types", () => {
    const kinds: [string, string, string][] = [
      ["pnc", "sav", "Savings move"],
      ["sav", "pnc", "Savings move"],
      ["pnc", "cash", "Move between your own bank accounts"],
      ["pnc", "mtg", "Loan payment"],
      ["pnc", "inv", "Tracking account move"],
      ["citi", "amex", "Move between credit cards"],
    ];
    for (const [from, to, kind] of kinds) {
      const { mine, theirs } = pair(from, to);
      const fromName = accounts.find((a) => a.id === from)!.name;
      const toName = accounts.find((a) => a.id === to)!.name;
      expect(build(mine, theirs).note).toBe(`${kind}: $6,925.28 from ${fromName} to ${toName}, 2026-02-17`);
    }
  });

  it("is plain about an account it does not know, and still a transfer", () => {
    const { mine } = pair("pnc", "citi");
    const [item] = buildItems([mine], { ...ctx([mine]), accounts: [] });
    expect(item).toMatchObject({ fixedLabel: "Transfer" });
    expect(item!.note).toBe("Transfer: $6,925.28 from another account to another account, 2026-02-17");
  });

  it("is sure and pre-ticked when YNAB holds the other side and it is approved, and says so", () => {
    const { mine, theirs } = pair("pnc", "citi", {}, true);
    const item = build(mine, theirs);
    expect(item).toMatchObject({ confidence: "sure", ticked: true, categoryId: null, fixedLabel: "Transfer" });
    expect(item.why).toBe("YNAB has the other side in PNC Checking, and it is approved.");
  });

  it("is likely and unticked when the other side is there but not approved yet", () => {
    const { mine, theirs } = pair("pnc", "citi", {}, false);
    const item = build(mine, theirs);
    expect(item).toMatchObject({ confidence: "likely", ticked: false });
    expect(item.why).toBe("YNAB has the other side in PNC Checking, not approved yet.");
  });

  it("is likely and unticked when it is matched but the other side is not among the transactions read", () => {
    const { mine } = pair("pnc", "citi");
    const item = build(mine);
    expect(item).toMatchObject({ confidence: "likely", ticked: false });
    expect(item.why).toBe("YNAB has the other side in PNC Checking.");
  });

  it("is unsure, unticked and says there is no match when YNAB has matched nothing", () => {
    const { mine } = pair("pnc", "citi", {}, null);
    const item = build(mine);
    expect(item).toMatchObject({ confidence: "unsure", ticked: false });
    expect(item.why).toBe("No matching transaction in PNC Checking yet.");
  });

  it("does not take a deleted other side for a match", () => {
    const { mine, theirs } = pair("pnc", "citi");
    const item = build(mine, { ...theirs, deleted: true });
    expect(item.confidence).toBe("likely");
  });
});

describe("a split says its parts (the sweep of 2026-11-12)", () => {
  const ctx = { categories, history: payeeHistory([], none), tally: null, notCounted: none, accounts: [] as YnabAccount[] };

  it("lists each part's amount and category", () => {
    const [item] = buildItems(
      [tx("Costco", null, "2026-10-03", { approved: false, amount: -30_000, subtransactions: [{ amount: -20_000, category_id: "c1" }, { amount: -10_000, category_id: "c3", category_name: "Household" }] })],
      ctx,
    );
    expect(item).toMatchObject({ fixedLabel: "Split", confidence: "unsure", ticked: false });
    expect(item!.note).toBe("Split in YNAB into 2 parts: $20.00 Groceries, $10.00 Household.");
  });

  it("says plainly when a part has no category", () => {
    const [item] = buildItems([tx("Costco", null, "2026-10-03", { approved: false, amount: -30_000, subtransactions: [{ amount: -20_000, category_id: "c1" }, { amount: -10_000, category_id: null }] })], ctx);
    expect(item!.note).toBe("Split in YNAB into 2 parts: $20.00 Groceries, $10.00 no category.");
  });
});

describe("already categorized in YNAB, only unapproved (his words, 2026-11-12: 'It looks like this was already categorized')", () => {
  const ctx = (history = payeeHistory([], none)) => ({ categories, history, tally: null, notCounted: none });

  it("says so first, and is pre-ticked when the history agrees (the Anthropic example: 18 of 20)", () => {
    const history = payeeHistory([...Array.from({ length: 18 }, (_, i) => tx("Anthropic", "c4", `2026-01-${String(i + 1).padStart(2, "0")}`)), tx("Anthropic", "c1", "2026-02-20"), tx("Anthropic", "c2", "2026-01-21")], none);
    const rows = [
      tx("Anthropic", "c4", "2026-03-07", { approved: false, amount: -11_540, category_name: "Stuff I Forgot to Budget For" }),
      tx("Anthropic", "c4", "2026-03-07", { approved: false, amount: -11_200, category_name: "Stuff I Forgot to Budget For" }),
    ];
    const items = buildItems(rows, ctx(history));
    expect(items.map((i) => i.note)).toEqual(Array(2).fill("Already in Stuff I Forgot to Budget For in YNAB; only needs approving"));
    expect(items.every((i) => i.ticked && i.categoryId === "c4" && i.confidence === "likely")).toBe(true);
    expect(items[0]!.why).toBe("18 of 20 here went to Stuff I Forgot to Budget For.");
    expect(groupPage(items)).toHaveLength(1);
  });

  it("is pre-ticked when the history is sure", () => {
    const history = payeeHistory([tx("Costco", "c1", "2026-09-01"), tx("Costco", "c1", "2026-09-02"), tx("Costco", "c1", "2026-09-03")], none);
    const [item] = buildItems([tx("Costco", "c1", "2026-10-03", { approved: false, category_name: "Groceries" })], ctx(history));
    expect(item).toMatchObject({ confidence: "sure", ticked: true, note: "Already in Groceries in YNAB; only needs approving" });
  });

  it("says so but stays unticked when the history disagrees or says nothing", () => {
    const history = payeeHistory([tx("Costco", "c1", "2026-09-01"), tx("Costco", "c1", "2026-09-02"), tx("Costco", "c1", "2026-09-03")], none);
    const [differs] = buildItems([tx("Costco", "c2", "2026-10-03", { approved: false, category_name: "Eating Out" })], ctx(history));
    expect(differs).toMatchObject({ confidence: "unsure", ticked: false, categoryId: "c2", note: "Already in Eating Out in YNAB; only needs approving" });
    expect(differs!.why).toBe("Its history here went to Groceries, not Eating Out.");
    const [none1] = buildItems([tx("Mystery", "c2", "2026-10-03", { approved: false, category_name: "Eating Out" })], ctx());
    expect(none1).toMatchObject({ confidence: "unsure", ticked: false, note: "Already in Eating Out in YNAB; only needs approving" });
    expect(none1!.why).toBe("Nothing in its history to check that.");
  });

  it("says so for a category this screen does not offer, and cannot change it", () => {
    const [item] = buildItems([tx("Costco", "hidden1", "2026-10-03", { approved: false, category_name: "Old Stuff" })], ctx());
    expect(item).toMatchObject({ fixedLabel: "Old Stuff", ticked: false, note: "Already in Old Stuff in YNAB; only needs approving" });
  });
});

describe("a charge a payee rule held because its category lacks the money", () => {
  it("says which category is short and by how much, keeping any other note", () => {
    const [plain, already] = buildItems(
      [tx("Costco", null, "2026-10-03", { id: "a", approved: false }), tx("Costco", "c1", "2026-10-04", { id: "b", approved: false, category_name: "Groceries" })],
      { categories, history: new Map(), tally: null, notCounted: none, accounts: [] },
    );
    const [one, two, other] = withHeldNotes([plain!, already!, { ...plain!, id: "z" }], { a: { categoryId: "c1", short: 7.5 }, b: { categoryId: "c1", short: 1234.5 } }, categories);
    expect(one!.note).toBe("Held for you: Groceries is short by $7.50 for this.");
    expect(two!.note).toBe("Held for you: Groceries is short by $1,234.50 for this. Already in Groceries in YNAB; only needs approving");
    expect(other!.note).toBeUndefined();
  });
});

describe("both sides of a transfer are a transfer (his words, 2026-11-12: 'make sure transfers are treated appropriately on both sides')", () => {
  const groups = [
    groupOf("gi", "Internal Master Category", [["unc", "Uncategorized"], ["rta", "Inflow: Ready to Assign"]]),
    groupOf("g1", "Food", [["c1", "Groceries"]]),
    groupOf("g3", "Surprises", [["c4", "Stuff I Forgot to Budget For"]]),
  ];
  // the Governor's example: $6,925.28 from PNC Checking to Citi Double Cash on 2026-02-17, both sides unapproved
  const outflow = { id: "pnc1", account_id: "pnc", date: "2026-02-17", amount: -6_925_280, payee_name: "Transfer : Citi Double Cash", category_id: null, approved: false, transfer_account_id: "citi", transfer_transaction_id: "citi1" };
  const inflow = { id: "citi1", account_id: "citi", date: "2026-02-17", amount: 6_925_280, payee_name: "Transfer : PNC Checking", category_id: null, approved: false, transfer_account_id: "pnc", transfer_transaction_id: "pnc1" };

  beforeEach(async () => {
    await Promise.all(db.tables.map((t) => t.clear()));
    const repo = new YnabRepository();
    await repo.saveConnection({ budgetId: "b1", budgetName: "Our Budget" });
    await repo.applyCategories(groups, 1);
    await repo.applyAccounts([accountOf("pnc", "PNC Checking"), accountOf("citi", "Citi Double Cash", "creditCard"), accountOf("inv", "Brokerage", "otherAsset", false)], 1);
  });

  const load = async (rows: object[]) => {
    const ynab = fakeYnab("good", [{ id: "b1", name: "Our Budget", categoryGroups: groups, accounts: [], payees: [] }]);
    ynab.transactions.push(...(rows as FakeYnabTransaction[]));
    return loadCleanup(createYnabClient("good", ynab.fetch), "b1", Date.parse("2026-11-12"));
  };

  it("lists the credit card payment's outflow and inflow as a fixed Transfer: no category, unticked, never Ready to Assign", async () => {
    const { items } = await load([outflow, inflow]);
    expect(items.map((i) => i.id).sort()).toEqual(["citi1", "pnc1"]);
    for (const item of items) {
      expect(item).toMatchObject({ fixedLabel: "Transfer", categoryId: null, ticked: false, open: false });
      expect(item.note).toBe("Credit card payment: $6,925.28 from PNC Checking to Citi Double Cash, 2026-02-17");
    }
  });

  it("does not ask the AI for either side: neither is open, and the fallback and Ready to Assign are not chosen", async () => {
    const { items, categories } = await load([outflow, inflow]);
    expect(items.every((i) => !i.open && i.categoryId !== "c4" && i.categoryId !== "rta")).toBe(true);
    // the inflow category is on offer for money in, but a transfer's inflow is not offered it
    expect(categories.map((c) => c.id)).toContain("rta");
    expect(items.find((i) => i.id === "citi1")!.seen).toEqual([]);
  });

  it("is a transfer whether or not the other side is read, and whatever the payee text says", async () => {
    const { items } = await load([{ ...inflow, payee_name: "Citi Double Cash", transfer_transaction_id: null }]);
    expect(items[0]).toMatchObject({ fixedLabel: "Transfer", categoryId: null, ticked: false, confidence: "unsure" });
  });

  it("counts neither side toward any payee's earlier charges or inflows", () => {
    const rows = [
      { ...tx("Citi Double Cash", "c1", "2026-01-01"), transfer_account_id: "pnc" },
      { ...tx("Citi Double Cash", "c1", "2026-01-02"), transfer_account_id: "pnc" },
      { ...tx("Citi Double Cash", "c1", "2026-01-03"), transfer_account_id: "pnc" },
      { ...tx("Citi Double Cash", "rta", "2026-01-04", { amount: 50_000 }), transfer_account_id: "pnc" },
      { ...tx("Citi Double Cash", "rta", "2026-01-05", { amount: 50_000 }), transfer_account_id: "pnc" },
    ];
    const history = payeeHistory(rows, none);
    expect(history.size).toBe(0);
    // so an ordinary payee of the same name learns nothing from them
    const [charge, refund] = buildItems(
      [tx("Citi Double Cash", null, "2026-02-01", { id: "x1", approved: false }), tx("Citi Double Cash", null, "2026-02-02", { id: "x2", approved: false, amount: 5_000 })],
      { categories: [...categories, cat("rta", "Inflow: Ready to Assign", "Internal Master Category")], history, tally: null, notCounted: none },
    );
    expect(charge).toMatchObject({ categoryId: "c4", confidence: "unsure", ticked: false });
    expect(refund).toMatchObject({ categoryId: "rta", confidence: "unsure", ticked: false });
  });

  it("keeps YNAB's own category on the budget side of a move to a tracking account, and does not force it to none", async () => {
    // YNAB lets a budget account's side of a move to an off-budget account carry a category
    const toTracking = { ...outflow, id: "tr1", payee_name: "Transfer : Brokerage", category_id: "c1", category_name: "Groceries", transfer_account_id: "inv", transfer_transaction_id: null };
    const { items } = await load([toTracking]);
    expect(items[0]).toMatchObject({ fixedLabel: "Transfer", categoryId: null, ynabCategoryId: "c1", ticked: false });
    expect(items[0]!.note).toBe("Tracking account move: $6,925.28 from PNC Checking to Brokerage, 2026-02-17");
  });
});

describe("a card payment the bank imported that YNAB has not matched as a transfer (mw-6ww.148.54)", () => {
  const account = (id: string, name: string, type: string): YnabAccount => ({ id, name, type, onBudget: true, closed: false });
  const accounts = [account("chk", "PNC Checking", "checking"), account("cc", "Chase Amazon", "creditCard")];
  const payees = [{ id: "p-cc", name: "Transfer : Chase Amazon", transferAccountId: "cc" }];
  const ctx = (past: YnabTransactionWire[] = []) => ({ categories, history: payeeHistory(past, none), tally: null, notCounted: none, accounts, payees });
  // the payee has been categorized before: a history that would otherwise be Sure
  const past = ["2026-01-01", "2026-01-02", "2026-01-03"].map((d) => tx("AUTOPAY", "c1", d, { account_id: "cc" }));

  it("offers no budget category for AUTOPAY on a card account, whatever its history says", () => {
    const row = tx("AUTOPAY", null, "2026-02-01", { account_id: "cc", approved: false, amount: 684_730 });
    const [item] = buildItems([row], ctx(past));
    expect(item).toMatchObject({ categoryId: null, ticked: false, confidence: "unsure" });
    expect(item!.note).toMatch(/payment to Chase Amazon/i);
  });

  it("offers none for an outflow AUTOPAY on the checking account either", () => {
    const row = tx("AUTOPAY", null, "2026-02-01", { account_id: "chk", approved: false, amount: -684_730 });
    const [item] = buildItems([row], ctx(past));
    expect(item).toMatchObject({ categoryId: null, ticked: false });
  });

  it("says the transfer payee is missing when the card has none, never a bare 'Looks like a payment' (mw-6ww.148.73)", () => {
    const row = tx("AUTOPAY", null, "2026-02-01", { account_id: "cc", approved: false, amount: 684_730 });
    const [item] = buildItems([row], { ...ctx(past), payees: [] });
    expect(item).toMatchObject({ categoryId: null, ticked: false, confidence: "unsure" });
    expect(item!.note).toMatch(/Transfer payee missing for Chase Amazon/);
    expect(item!.note).not.toMatch(/Looks like a payment/);
    // and with the payee cached the card is named as the payment's
    const [named] = buildItems([row], ctx(past));
    expect(named!.note).toMatch(/Looks like a payment to Chase Amazon/);
  });

  it("leaves an ordinary payee to its history", () => {
    const row = tx("Shop", null, "2026-02-01", { account_id: "cc", approved: false });
    const hist = ["2026-01-01", "2026-01-02", "2026-01-03"].map((d) => tx("Shop", "c1", d));
    const [item] = buildItems([row], ctx(hist));
    expect(item).toMatchObject({ categoryId: "c1", confidence: "sure", ticked: true });
  });
});

describe("charges that stand twice in YNAB: the bank's import and Trade Tracker's copy (mw-mr4xgrw.69)", () => {
  const { bank, tracker } = doubledCharges();
  const wire = (rows: FakeYnabTransaction[]) => rows as YnabTransactionWire[];

  it("pairs each Trade Tracker copy with the bank's import of the same account and amount, oldest first, with what a merge moves", () => {
    const pairs = pairsFrom(wire([...tracker, ...bank]), categories);
    expect(pairs.map((p) => p.id)).toEqual(["bank-cleaners", "bank-taqueria"]);
    expect(pairs[0]).toMatchObject({
      date: "2026-12-03",
      amount: -49.98,
      payee: "Test Cleaners Bank",
      categoryName: "Eating Out",
      merge: { keepId: "bank-cleaners", removeId: "tt-cleaners", categoryId: "c2", memo: "TT:alert-0000000000000001" },
    });
    expect(pairs[1]?.merge).toMatchObject({ keepId: "bank-taqueria", removeId: "tt-taqueria", categoryId: "c1" });
  });

  it("keeps the bank's memo words in a merge: the bank's words, then his, then the marker (mw-mr4xgrw.74)", () => {
    const merged = (bankMemo: string | null, trackerMemo: string) => pairsFrom(wire([{ ...tracker[0]!, memo: trackerMemo }, { ...bank[0]!, memo: bankMemo }]), categories)[0]?.merge?.memo;
    const marker = "TT:alert-0000000000000001";
    expect(merged("PAID BY CARD", marker)).toBe(`PAID BY CARD ${marker}`);
    expect(merged("PAID BY CARD", `dry cleaning ${marker}`)).toBe(`PAID BY CARD dry cleaning ${marker}`);
    // his words are already the bank's, or the bank's are already his: said once
    expect(merged("dry cleaning", `dry cleaning ${marker}`)).toBe(`dry cleaning ${marker}`);
    // a merge cut short left the marker on the bank's copy: it is not doubled
    expect(merged(`PAID BY CARD ${marker}`, marker)).toBe(`PAID BY CARD ${marker}`);
    // no bank words: his words and the marker as before
    expect(merged(null, `dry cleaning ${marker}`)).toBe(`dry cleaning ${marker}`);
  });

  it("pairs a copy with an import up to three days from its date, not four", () => {
    expect(pairsFrom(wire([tracker[0]!, { ...bank[0]!, date: "2026-12-06" }]), categories)).toHaveLength(1);
    expect(pairsFrom(wire([tracker[0]!, { ...bank[0]!, date: "2026-11-30" }]), categories)).toHaveLength(1);
    expect(pairsFrom(wire([tracker[0]!, { ...bank[0]!, date: "2026-12-07" }]), categories)).toHaveLength(0);
  });

  it("does not pair other amounts or accounts, deleted rows, a copy YNAB already matched (it has an import_id) or an import that carries another marker", () => {
    const other = [
      { ...bank[0]!, id: "x1", amount: -49_990 },
      { ...bank[0]!, id: "x2", account_id: "a9" },
      { ...bank[0]!, id: "x3", deleted: true },
      { ...bank[0]!, id: "x4", memo: "TT:alert-00000000000000ee" },
    ];
    expect(pairsFrom(wire([tracker[0]!, ...other]), categories)).toHaveLength(0);
    expect(pairsFrom(wire([{ ...tracker[0]!, import_id: "YNAB:-49980:2026-12-03:1" }, bank[0]!]), categories)).toHaveLength(0);
  });

  it("leaves out what it cannot tell apart: two imports that fit one copy, or two copies that fit one import", () => {
    expect(pairsFrom(wire([tracker[0]!, bank[0]!, { ...bank[0]!, id: "twin" }]), categories)).toHaveLength(0);
    expect(pairsFrom(wire([tracker[0]!, { ...tracker[0]!, id: "tt-twin", memo: "TT:alert-0000000000000009" }, bank[0]!]), categories)).toHaveLength(0);
  });

  it("finds again a pair a merge cut short: the import already carries the copy's marker", () => {
    const half = { ...bank[0]!, category_id: "c2", memo: "TT:alert-0000000000000001", approved: true };
    expect(pairsFrom(wire([tracker[0]!, half]), categories)).toHaveLength(1);
  });

  it("moves a transfer's payee, and cannot move a split's parts, so it says so and offers no merge", () => {
    const transfer = { ...tracker[0]!, category_id: null, payee_id: "tp2", transfer_account_id: "a2" };
    expect(pairsFrom(wire([transfer, bank[0]!]), categories)[0]?.merge).toMatchObject({ payeeId: "tp2" });
    expect(pairsFrom(wire([transfer, bank[0]!]), categories)[0]?.merge).not.toHaveProperty("categoryId");
    const split = { ...tracker[0]!, category_id: null, subtransactions: [{ amount: -20_000 }, { amount: -29_980 }] };
    expect(pairsFrom(wire([split, bank[0]!]), categories)[0]).toMatchObject({ merge: null, why: expect.stringContaining("split") });
  });

  it("is listed by loadCleanup, and the bank's import is still a card to approve until it is merged", async () => {
    await Promise.all(db.tables.map((t) => t.clear()));
    const repo = new YnabRepository();
    await repo.saveConnection({ budgetId: "b1", budgetName: "Our Budget" });
    const groups = [groupOf("gi", "Internal Master Category", [["unc", "Uncategorized"]]), groupOf("g1", "Food", [["c1", "Groceries"], ["c2", "Eating Out"]])];
    await repo.applyCategories(groups, 1);
    const ynab = fakeYnab("good", [{ id: "b1", name: "Our Budget", categoryGroups: groups, accounts: [accountOf("a1", "Double Cash", "creditCard")], payees: [] }]);
    ynab.transactions.push(...bank, ...tracker);
    const loaded = await loadCleanup(createYnabClient("good", ynab.fetch), "b1", Date.parse("2026-12-05"));
    expect(loaded.pairs.map((p) => p.merge?.removeId)).toEqual(["tt-cleaners", "tt-taqueria"]);
    expect(loaded.items.map((i) => i.id)).toEqual(["bank-cleaners", "bank-taqueria"]);
    expect(ynab.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
  });
});

describe("two unapproved with the same account, payee, amount and date are a possible duplicate hold (mw-mr4xgrw.68)", () => {
  const ctx = { categories, history: new Map(), tally: null, notCounted: none };
  const unapproved = (over: Partial<YnabTransactionWire> = {}) => tx("Danbury Hospital", null, "2026-11-21", { approved: false, amount: -100_000, ...over });
  const marked = (rows: YnabTransactionWire[], more: Partial<typeof ctx & { kept: ReadonlySet<string> }> = {}) => buildItems(rows, { ...ctx, ...more }).map((i) => !!i.duplicate);

  it("marks both of a pair, and nothing else", () => {
    expect(marked([unapproved({ id: "d1" }), unapproved({ id: "d2" })])).toEqual([true, true]);
    expect(marked([unapproved({ id: "d1" })])).toEqual([false]);
  });

  it("does not mark a pair that differs in date, amount, payee or account", () => {
    expect(marked([unapproved({ id: "d1" }), unapproved({ id: "d2", date: "2026-11-22" })])).toEqual([false, false]);
    expect(marked([unapproved({ id: "d1" }), unapproved({ id: "d2", amount: -100_010 })])).toEqual([false, false]);
    expect(marked([unapproved({ id: "d1" }), unapproved({ id: "d2", payee_name: "Danbury Pharmacy" })])).toEqual([false, false]);
    expect(marked([unapproved({ id: "d1" }), unapproved({ id: "d2", account_id: "a2" })])).toEqual([false, false]);
  });

  it("takes the payee's case and outer spaces as one, and ignores an approved or deleted twin", () => {
    expect(marked([unapproved({ id: "d1" }), unapproved({ id: "d2", payee_name: " DANBURY hospital " })])).toEqual([true, true]);
    expect(marked([unapproved({ id: "d1" }), unapproved({ id: "d2", deleted: true })])).toEqual([false]);
    expect(marked([unapproved({ id: "d1" }), unapproved({ id: "d2", approved: true })])).toEqual([false]);
  });

  it("does not mark rows with no payee", () => {
    expect(marked([unapproved({ id: "d1", payee_name: null }), unapproved({ id: "d2", payee_name: null })])).toEqual([false, false]);
  });

  it("clears the mark of one he kept, and leaves its twin's", () => {
    expect(marked([unapproved({ id: "d1" }), unapproved({ id: "d2" })], { kept: new Set(["d1"]) })).toEqual([false, true]);
  });

  it("marks the Nov 21 Danbury pair and not the $0.01 NORWALK HOS DANBURY USA", () => {
    const rows = [
      unapproved({ id: "dh1", payee_name: "DANBURY HOSPITAL" }),
      unapproved({ id: "dh2", payee_name: "DANBURY HOSPITAL" }),
      unapproved({ id: "dh3", payee_name: "NORWALK HOS DANBURY USA", amount: -10 }),
    ];
    const items = buildItems(rows, ctx);
    expect(Object.fromEntries(items.map((i) => [i.id, !!i.duplicate]))).toEqual({ dh1: true, dh2: true, dh3: false });
  });
});
