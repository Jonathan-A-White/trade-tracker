import { db } from "@/db/database";
import type { Item, PriceHistoryEntry, TripItem } from "@/contracts/types";
import {
  importAllData,
  importItemsData,
  importTripsData,
  validateImportData,
  validateItemsImportData,
  validateTripsImportData,
} from "@/services/import-service";
import { exportAllData, exportItemsData, exportTripsData } from "@/services/export-service";
import { addReceiptLineAsItem, matchLateReceiptLines, matchReceiptLine } from "@/services/receipt-reconcile";
import { packPhone, type Pack } from "@/move/pack";
import { unpackPhone } from "@/move/unpack";

function item(id: string, name: string, barcode: string): Item {
  return { id, name, barcode, currentPrice: 1, unitType: "each", createdAt: 1, updatedAt: 1 };
}

const itemsFile = (...items: Item[]) => JSON.stringify({ type: "items", items });

const names = async () => (await db.items.toArray()).map((i) => i.name).sort();

describe("import barcode clash", () => {
  beforeEach(async () => {
    await db.items.clear();
  });

  it("adds the others, keeps the phone's item and names the one left out", async () => {
    const mine = item("phone", "Oat Milk", "111");
    await db.items.add(mine);

    const result = await importItemsData(
      itemsFile(item("a", "Bread", "222"), item("b", "Milk", "111"), item("c", "Eggs", "333")),
    );

    expect(result).toEqual({ added: 2, skipped: 0, leftOut: [{ name: "Milk", holderName: "Oat Milk" }] });
    expect(await names()).toEqual(["Bread", "Eggs", "Oat Milk"]);
    expect(await db.items.get("phone")).toEqual(mine);
  });

  it("adds the first of two items in the file that share a barcode", async () => {
    const result = await importItemsData(
      itemsFile(item("a", "Bread", "222"), item("b", "Rye Bread", "222")),
    );

    expect(result).toEqual({ added: 1, skipped: 0, leftOut: [{ name: "Rye Bread", holderName: "Bread" }] });
    expect(await names()).toEqual(["Bread"]);
  });

  it("still skips an item already on the phone by its id", async () => {
    await db.items.add(item("a", "Bread", "222"));

    const result = await importItemsData(itemsFile(item("a", "Bread", "222")));

    expect(result).toEqual({ added: 0, skipped: 1, leftOut: [] });
  });

  it("gives an item with an empty barcode a made-up one, so two of them do not clash", async () => {
    await db.items.add(item("phone", "Loose Kale", ""));

    const result = await importItemsData(itemsFile(item("a", "Plums", ""), item("b", "Figs", "  ")));

    expect(result).toEqual({ added: 2, skipped: 0, leftOut: [] });
    for (const id of ["a", "b"]) {
      expect((await db.items.get(id))?.barcode).toMatch(/^manual-/);
    }
  });
});

const line = (id: string, itemId: string): TripItem => ({
  id, tripId: "t", itemId, price: 2, quantity: 1, lineTotal: 2, onSale: false, addedAt: 1,
});

const paid = (id: string, itemId: string): PriceHistoryEntry => ({
  id, itemId, storeId: "s", tripItemId: `line-${id}`, price: 2, recordedAt: 1,
});

/** Phone A has one trip with a line and a price entry for each item; returns its two files and leaves the phone empty. */
async function phoneAFiles(...items: Item[]) {
  await db.stores.add({ id: "s", name: "Shop", createdAt: 1, updatedAt: 1 });
  await db.trips.add({
    id: "t", storeId: "s", status: "completed", startedAt: 1, endedAt: 2,
    scannedSubtotal: 2 * items.length, createdAt: 1, updatedAt: 1,
  });
  await db.items.bulkAdd(items);
  await db.tripItems.bulkAdd(items.map((i) => line(`line-${i.id}`, i.id)));
  await db.priceHistory.bulkAdd(items.map((i) => paid(i.id, i.id)));
  const files = { items: await exportItemsData(), trips: await exportTripsData() };
  await Promise.all(db.tables.map((table) => table.clear()));
  return files;
}

const missingItems = async () => {
  const ids = [...(await db.tripItems.toArray()), ...(await db.priceHistory.toArray())].map((r) => r.itemId);
  return (await db.items.bulkGet(ids)).filter((i) => !i).length;
};

const everything = () => Promise.all(db.tables.map((table) => table.toArray()));

describe("trips file and the items its lines use", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
  });

  it("gives the trip line of a left out item, and its price, the item holding its barcode", async () => {
    const files = await phoneAFiles(item("a", "Milk", "111"));
    const mine = item("phone", "Oat Milk", "111");
    await db.items.add(mine);

    await importItemsData(files.items);
    await importTripsData(files.trips);

    expect((await db.tripItems.get("line-a"))?.itemId).toBe("phone");
    expect((await db.priceHistory.get("a"))?.itemId).toBe("phone");
    expect(await missingItems()).toBe(0);
    expect(await db.items.toArray()).toEqual([mine]);
  });

  it("adds the items its lines use to a phone with no items", async () => {
    const bread = item("a", "Bread", "222");
    const kale = item("b", "Kale", "");
    const files = await phoneAFiles(bread, kale);

    await importTripsData(files.trips);

    expect(await db.items.get("a")).toEqual(bread);
    expect((await db.items.get("b"))?.barcode).toMatch(/^manual-/);
    expect(await missingItems()).toBe(0);
  });

  it("adds an item with a made-up barcode as its own item", async () => {
    const files = await phoneAFiles(item("a", "Plums", "manual-1"));
    const mine = item("phone", "Figs", "manual-1");
    await db.items.add(mine);

    await importTripsData(files.trips);

    expect((await db.tripItems.get("line-a"))?.itemId).toBe("a");
    expect((await db.items.get("a"))?.barcode).toMatch(/^manual-/);
    expect(await db.items.get("phone")).toEqual(mine);
  });

  it("never changes an item already on the phone", async () => {
    const files = await phoneAFiles(item("a", "Milk", "111"));
    const mine = { ...item("a", "My Milk", "999"), currentPrice: 7 };
    await db.items.add(mine);

    await importTripsData(files.trips);

    expect(await db.items.toArray()).toEqual([mine]);
  });

  it("imports a trips file with no items list as before", async () => {
    const files = await phoneAFiles(item("a", "Milk", "111"));
    const old = JSON.parse(files.trips) as Record<string, unknown>;
    delete old.items;

    expect(await importTripsData(JSON.stringify(old))).toEqual({ added: 1, skipped: 0 });

    expect((await db.tripItems.get("line-a"))?.itemId).toBe("a");
    expect(await db.items.count()).toBe(0);
  });

  it("adds nothing the second time the same trips file is imported", async () => {
    const files = await phoneAFiles(item("a", "Milk", "111"), item("b", "Bread", "222"));
    await db.items.add(item("phone", "Oat Milk", "111"));
    await importTripsData(files.trips);
    const after = await everything();

    expect(await importTripsData(files.trips)).toEqual({ added: 0, skipped: 1 });

    expect(await everything()).toEqual(after);
  });
});

describe("trips import mends a line already imported", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
  });

  /** The phone as an older version left it: the trip, its line and price, but no item. */
  async function importedWithoutItems(...items: Item[]) {
    const files = await phoneAFiles(...items);
    const old = JSON.parse(files.trips) as Record<string, unknown>;
    delete old.items;
    await importTripsData(JSON.stringify(old));
    return { trips: files.trips, old: JSON.stringify(old) };
  }

  const rows = async (id: string) => [await db.tripItems.get(`line-${id}`), await db.priceHistory.get(id)];

  it("gives the line and its price the file's item, and changes nothing else of them", async () => {
    const bread = item("a", "Bread", "222");
    const files = await importedWithoutItems(bread);
    const before = await rows("a");

    expect(await importTripsData(files.trips)).toEqual({ added: 0, skipped: 1, mended: 1 });

    expect(await db.items.toArray()).toEqual([bread]);
    expect(await rows("a")).toEqual(before);
    expect(await missingItems()).toBe(0);
  });

  it("gives them the item here that holds the barcode, and leaves it as it was", async () => {
    const files = await importedWithoutItems(item("a", "Milk", "111"));
    const mine = item("phone", "Oat Milk", "111");
    await db.items.add(mine);
    const before = await rows("a");

    expect(await importTripsData(files.trips)).toEqual({ added: 0, skipped: 1, mended: 1 });

    expect(await rows("a")).toEqual(before.map((row) => ({ ...row, itemId: "phone" })));
    expect(await db.items.toArray()).toEqual([mine]);
  });

  it("counts both lines of one item, and no price entry", async () => {
    const files = await importedWithoutItems(item("a", "Milk", "111"));
    await db.tripItems.add(line("line-again", "a"));
    const twice = JSON.parse(files.trips) as { tripItems: TripItem[] };
    twice.tripItems.push(line("line-again", "a"));

    expect(await importTripsData(JSON.stringify(twice))).toEqual({ added: 0, skipped: 1, mended: 2 });
    expect(await missingItems()).toBe(0);
  });

  it("mends an old line when the same import adds a new line of its item first", async () => {
    const files = await importedWithoutItems(item("a", "Milk", "111"));
    const more = JSON.parse(files.trips) as { tripItems: TripItem[] };
    more.tripItems.unshift(line("line-new", "a"));

    expect(await importTripsData(JSON.stringify(more))).toEqual({ added: 0, skipped: 1, mended: 1 });
  });

  it("leaves a row whose item is on this phone, whatever the file says", async () => {
    const files = await importedWithoutItems(item("a", "Milk", "111"));
    await db.items.add(item("other", "Figs", "999"));
    await db.tripItems.update("line-a", { itemId: "other" });
    await db.priceHistory.update("a", { itemId: "other" });
    const before = await everything();

    expect(await importTripsData(files.trips)).toEqual({ added: 0, skipped: 1 });

    expect(await everything()).toEqual(before);
  });

  it("leaves a line that waits for a lookup", async () => {
    const files = await importedWithoutItems(item("a", "Milk", "111"));
    await db.tripItems.update("line-a", { itemId: "pending:x", pending: true });
    await db.priceHistory.clear();
    const file = JSON.parse(files.trips) as { items: Item[]; priceHistory: PriceHistoryEntry[] };
    file.items.push(item("pending:x", "Not Yet", "555"));
    file.priceHistory = [];
    const before = await everything();

    expect(await importTripsData(JSON.stringify(file))).toEqual({ added: 0, skipped: 1 });

    expect(await everything()).toEqual(before);
  });

  it("mends nothing from a file with no items list", async () => {
    const files = await importedWithoutItems(item("a", "Milk", "111"));
    const before = await everything();

    expect(await importTripsData(files.old)).toEqual({ added: 0, skipped: 1 });

    expect(await everything()).toEqual(before);
  });

  it.each([
    ["no other item", []],
    ["another item with the barcode", [item("phone", "Oat Milk", "111")]],
  ])("changes nothing the second time, with %s", async (_, mine) => {
    const files = await importedWithoutItems(item("a", "Milk", "111"));
    await db.items.bulkAdd(mine);
    await importTripsData(files.trips);
    const after = await everything();

    expect(await importTripsData(files.trips)).toEqual({ added: 0, skipped: 1 });

    expect(await everything()).toEqual(after);
  });
});

describe("a number barcode that lost its leading zero, in an items or trips file", () => {
  beforeEach(async () => {
    await db.items.clear();
  });

  const numbered = { ...item("file", "Milk", ""), barcode: 41570052129 };

  it("leaves out the item whose barcode the phone's item holds", async () => {
    await db.items.add(item("phone", "Oat Milk", "041570052129"));

    const result = await importItemsData(JSON.stringify({ type: "items", items: [numbered] }));

    expect(result.leftOut).toEqual([{ name: "Milk", holderName: "Oat Milk" }]);
    expect((await db.items.toArray()).map((i) => i.id)).toEqual(["phone"]);
  });

  it("stores an added item's barcode as text", async () => {
    await importItemsData(JSON.stringify({ type: "items", items: [numbered] }));

    expect((await db.items.get("file"))?.barcode).toBe("041570052129");
  });

  it("leaves out the item the phone has stored without its zero", async () => {
    await db.items.add(item("phone", "Oat Milk", "41570052129"));

    const result = await importItemsData(JSON.stringify({ type: "items", items: [numbered] }));

    expect(result.leftOut).toEqual([{ name: "Milk", holderName: "Oat Milk" }]);
    expect((await db.items.toArray()).map((i) => [i.id, i.barcode])).toEqual([["phone", "41570052129"]]);
  });

  it("puts a trips file's line on the item stored without its zero", async () => {
    await noTables();
    await db.items.add(item("phone", "Oat Milk", "41570052129"));
    const file = { ...goodFile(), type: "trips", items: [{ ...numbered, id: "a" }] };

    await importTripsData(JSON.stringify(file));

    expect((await db.items.toArray()).map((i) => [i.id, i.barcode])).toEqual([["phone", "41570052129"]]);
    expect((await db.tripItems.toArray()).map((l) => l.itemId)).toEqual(["phone"]);
  });
});

type List = "stores" | "items" | "trips" | "tripItems" | "priceHistory";
type FileRows = Record<List, unknown[]> & { type?: string };

const noTables = () => Promise.all(db.tables.map((table) => table.clear()));

/** A file with one good row in every list. */
function goodFile(): FileRows {
  return {
    stores: [{ id: "s", name: "Shop", createdAt: 1, updatedAt: 1 }],
    items: [item("a", "Milk", "111")],
    trips: [{
      id: "t", storeId: "s", status: "completed", startedAt: 1, endedAt: 2,
      scannedSubtotal: 2, createdAt: 1, updatedAt: 1,
    }],
    tripItems: [line("line-a", "a")],
    priceHistory: [paid("a", "a")],
  };
}

/** The good file with a second row in `list`: the first one again under another id, with `changes` (null: a null row). */
function withRow(list: List, changes: Record<string, unknown> | null): FileRows {
  const file = goodFile();
  const good = file[list][0] as Record<string, unknown>;
  file[list].push(changes && { ...good, id: "second", barcode: "222", ...changes });
  return file;
}

/** What a phone holds before an import: rows no file here names. */
async function phoneWithRows() {
  await noTables();
  await db.stores.add({ id: "mine", name: "Mine", createdAt: 1, updatedAt: 1 });
  await db.items.add(item("mine", "Figs", "999"));
}

const wrongRows: [string, List, Record<string, unknown> | null, string][] = [
  ["a trip total given as text", "trips", { scannedSubtotal: "4.00" }, "trips[1]: scannedSubtotal must be a number"],
  ["an actual total given as text", "trips", { actualTotal: "4.00" }, "trips[1]: actualTotal must be a number"],
  ["a budget given as text", "trips", { budget: "40" }, "trips[1]: budget must be a number"],
  ["a price given as text", "tripItems", { price: "2.00" }, "tripItems[1]: price must be a number"],
  ["a null line total", "tripItems", { lineTotal: null }, "tripItems[1]: lineTotal must be a number"],
  ["a quantity given as text", "tripItems", { quantity: "1" }, "tripItems[1]: quantity must be a number"],
  ["a weight given as text", "tripItems", { weightLbs: "1.5" }, "tripItems[1]: weightLbs must be a number"],
  ["a deposit given as text", "tripItems", { bottleDeposit: "0.05" }, "tripItems[1]: bottleDeposit must be a number"],
  ["a line time given as text", "tripItems", { addedAt: "soon" }, "tripItems[1]: addedAt must be a number"],
  ["a null row", "trips", null, "trips[1]: must be an object"],
  ["a start of 'soon'", "trips", { startedAt: "soon" }, "trips[1]: startedAt must be a number"],
  ["a start that is a bare day", "trips", { startedAt: "2026-12-26" }, "trips[1]: startedAt must be a number"],
  ["an end of 'soon'", "trips", { endedAt: "soon" }, "trips[1]: endedAt must be a number"],
  ["a completedAt of 'soon'", "trips", { completedAt: "soon" }, "trips[1]: completedAt must be a number"],
  ["a made time given as text", "trips", { createdAt: "soon" }, "trips[1]: createdAt must be a number"],
  ["a price paid given as text", "priceHistory", { price: "2" }, "priceHistory[1]: price must be a number"],
  ["a price's time given as text", "priceHistory", { recordedAt: "2026-12-26" }, "priceHistory[1]: recordedAt must be a number"],
  ["an item's price given as text", "items", { currentPrice: "1.00" }, "items[1]: currentPrice must be a number"],
  ["an item's pricing time as text", "items", { pricedAt: "soon" }, "items[1]: pricedAt must be a number"],
  ["a store's time given as text", "stores", { updatedAt: "soon" }, "stores[1]: updatedAt must be a number"],
  ["an id that is a number", "tripItems", { id: 7 }, "tripItems[1]: id must be text"],
  ["a sent time given as text", "trips", { receiptPending: { txid: "x", sentAt: "soon" } }, "trips[1]: receiptPending.sentAt must be a number"],
  [
    "an unmatched receipt price given as text",
    "trips",
    { receiptReconcile: { changes: [], unmatched: [{ text: "MILK", price: "2" }], added: [], total: null } },
    "trips[1]: receiptReconcile.unmatched[0].price must be a number",
  ],
  [
    "a null receipt change",
    "trips",
    { receiptReconcile: { changes: [null], unmatched: [], added: [], total: null } },
    "trips[1]: receiptReconcile.changes[0] must be an object",
  ],
  // mw-mr4xgrw.272: text and choice fields
  ["a null item name", "items", { name: null }, "items[1]: name must be text"],
  ["a barcode that is a list", "items", { barcode: ["222"] }, "items[1]: barcode must be text or a whole number"],
  ["an unknown unit type", "items", { unitType: "per_kg" }, 'items[1]: unitType must be "each" or "per_lb"'],
  ["a category that is a number", "items", { category: 7 }, "items[1]: category must be text"],
  ["a store name that is a number", "stores", { name: 7 }, "stores[1]: name must be text"],
  ["a null store id on a trip", "trips", { storeId: null }, "trips[1]: storeId must be text"],
  ["an unknown status", "trips", { status: "done" }, 'trips[1]: status must be "completed" or "active"'],
  ["a null item id on a line", "tripItems", { itemId: null }, "tripItems[1]: itemId must be text"],
  ["an on sale of 'false'", "tripItems", { onSale: "false" }, "tripItems[1]: onSale must be true or false"],
  ["an unknown price flag", "tripItems", { priceFlag: "maybe" }, 'tripItems[1]: priceFlag must be "check" or "add"'],
  ["a guess that is text", "tripItems", { guess: "1.00" }, "tripItems[1]: guess must be an object"],
  ["a price paid with a null store", "priceHistory", { storeId: null }, "priceHistory[1]: storeId must be text"],
];

describe("trips file row that is wrong", () => {
  beforeEach(phoneWithRows);

  it.each(wrongRows)("refuses %s and writes nothing", async (_, list, changes, message) => {
    const file = JSON.stringify({ type: "trips", ...withRow(list, changes) });
    const before = await everything();

    expect(validateTripsImportData(JSON.parse(file))).toEqual({ valid: false, errors: [message] });
    await expect(importTripsData(file)).rejects.toThrow(message);
    expect(await everything()).toEqual(before);
  });

  it("still refuses an old text total, which only the phone's own copies read as a number", async () => {
    const file = JSON.stringify({ type: "trips", ...withRow("trips", { actualTotal: "12.50" }) });
    const before = await everything();

    await expect(importTripsData(file)).rejects.toThrow("trips[1]: actualTotal must be a number");
    expect(await everything()).toEqual(before);
  });

  it("refuses a trips file and an items file holding an item whose name is null", async () => {
    const rows = withRow("items", { name: null });
    const message = "items[1]: name must be text";
    const before = await everything();

    await expect(importTripsData(JSON.stringify({ type: "trips", ...rows }))).rejects.toThrow(message);
    await expect(importItemsData(JSON.stringify({ type: "items", items: rows.items }))).rejects.toThrow(message);
    expect(await everything()).toEqual(before);
  });
});

// the rows of a full backup that the phone's own copy cannot be restored without
const refusedFromBackup = wrongRows.filter(([name]) =>
  ["a null line total", "a line time given as text", "a null row", "a start of 'soon'", "a start that is a bare day",
    "a made time given as text", "a price's time given as text", "a store's time given as text", "an id that is a number"].includes(name),
);

/** The other wrong rows: what the second row of the list holds once restored (undefined: the field is not there), and how many values were left out. */
const mendedFromBackup: [string, List, Record<string, unknown>, Record<string, unknown>, number][] = [
  ["a trip total given as text", "trips", { scannedSubtotal: "4.00" }, { scannedSubtotal: 4 }, 0],
  ["a price given as text", "tripItems", { price: "2.50" }, { price: 2.5 }, 0],
  ["a quantity given as text", "tripItems", { quantity: "3" }, { quantity: 3 }, 0],
  ["a weight given as text", "tripItems", { weightLbs: "1.5" }, { weightLbs: 1.5 }, 0],
  ["a deposit given as text", "tripItems", { bottleDeposit: "0.05" }, { bottleDeposit: 0.05 }, 0],
  ["a price paid given as text", "priceHistory", { price: "2" }, { price: 2 }, 0],
  ["an item's price given as text", "items", { currentPrice: "1.25" }, { currentPrice: 1.25 }, 0],
  ["an end of 'soon'", "trips", { endedAt: "soon" }, { endedAt: undefined }, 1],
  ["a null actual total", "trips", { actualTotal: null }, { actualTotal: undefined }, 1],
  ["a budget that is no plain number", "trips", { budget: "$40" }, { budget: undefined }, 1],
  ["an item's pricing time as text", "items", { pricedAt: "soon" }, { pricedAt: undefined }, 1],
  ["a sent time given as text", "trips", { receiptPending: { txid: "x", sentAt: "soon" } }, { receiptPending: undefined }, 1],
  [
    "an unmatched receipt price given as text",
    "trips",
    { receiptReconcile: { changes: [], unmatched: [{ text: "MILK", price: "2", weightLbs: "abc" }], added: [], total: "x" } },
    { receiptReconcile: { changes: [], unmatched: [{ text: "MILK", price: 2, weightLbs: null }], added: [], matchedTripItemIds: [], total: null } },
    2,
  ],
  [
    "a null receipt change",
    "trips",
    { receiptReconcile: { changes: [null], unmatched: [], added: [], total: null } },
    { receiptReconcile: { changes: [], unmatched: [], added: [], matchedTripItemIds: [], total: null } },
    1,
  ],
  ["a null item name", "items", { name: null }, { name: "" }, 1],
  ["a barcode that is a list", "items", { barcode: ["222"] }, { barcode: expect.stringMatching(/^manual-/) }, 1],
  ["a barcode that is a number", "items", { barcode: 41570052129 }, { barcode: "041570052129" }, 0],
  ["an unknown unit type", "items", { unitType: "per_kg" }, { unitType: "each" }, 1],
  ["a category that is a number", "items", { category: 7 }, { category: "7" }, 0],
  ["a store name that is a number", "stores", { name: 7 }, { name: "7" }, 0],
  ["a city that is a list", "stores", { city: ["x"] }, { city: undefined }, 1],
  ["a null store id on a trip", "trips", { storeId: null }, { storeId: "" }, 1],
  ["an unknown status", "trips", { status: "done" }, { status: "completed" }, 1],
  ["an on sale of 'true'", "tripItems", { onSale: "true" }, { onSale: true }, 0],
  ["an on sale that is a number", "tripItems", { onSale: 1 }, { onSale: false }, 1],
  ["an unknown price flag", "tripItems", { priceFlag: "maybe" }, { priceFlag: undefined }, 1],
  ["a guess that is text", "tripItems", { guess: "1.00" }, { guess: undefined }, 1],
];

describe("full backup with an old text total", () => {
  beforeEach(phoneWithRows);

  it("restores, reads the total, leaves out the budget that is no number and says one value was left out", async () => {
    const file = withRow("trips", { actualTotal: "12.50", budget: "abc" });
    const expected = structuredClone(file) as unknown as Record<List, Record<string, unknown>[]>;
    expected.trips[1].actualTotal = 12.5;
    delete expected.trips[1].budget;

    expect(validateImportData(structuredClone(file))).toEqual({ valid: true, errors: [] });
    expect(await importAllData(JSON.stringify(file))).toEqual({ leftOut: 1 });

    const stored = await tablesOf();
    expect(stored.trips.find((t) => t.id === "second")).toStrictEqual(expected.trips[1]);
    expect(stored.stores).toEqual(expected.stores);
    expect(stored.items).toEqual(expected.items);
    expect(stored.trips).toEqual(expect.arrayContaining(expected.trips as never));
    expect(stored.tripItems).toEqual(expected.tripItems);
    expect(stored.priceHistory).toEqual(expected.priceHistory);
  });
});

describe("full backup with a wrong row", () => {
  beforeEach(phoneWithRows);

  it.each(refusedFromBackup)("refuses %s and keeps the old data", async (_, list, changes, message) => {
    const file = JSON.stringify(withRow(list, changes));
    const before = await everything();

    expect(validateImportData(JSON.parse(file))).toEqual({ valid: false, errors: [message] });
    await expect(importAllData(file)).rejects.toThrow(message);
    expect(await everything()).toEqual(before);
  });

  it.each(mendedFromBackup)("restores %s", async (_, list, changes, restored, leftOut) => {
    expect(await importAllData(JSON.stringify(withRow(list, changes)))).toEqual({ leftOut });

    const row = (await db.table(list).get("second")) as Record<string, unknown>;
    for (const [field, value] of Object.entries(restored)) expect(row[field], field).toEqual(value);
    expect(await db.table(list).count()).toBe(2);
  });
});

describe("items file with a wrong row", () => {
  beforeEach(phoneWithRows);

  it.each(wrongRows.filter(([, list]) => list === "items"))(
    "refuses %s and writes nothing",
    async (_, list, changes, message) => {
      const file = JSON.stringify({ type: "items", items: withRow(list, changes).items });
      const before = await everything();

      expect(validateItemsImportData(JSON.parse(file))).toEqual({ valid: false, errors: [message] });
      await expect(importItemsData(file)).rejects.toThrow(message);
      expect(await everything()).toEqual(before);
    },
  );

  it("refuses a null row", async () => {
    const before = await everything();

    await expect(importItemsData(JSON.stringify({ type: "items", items: [null] }))).rejects.toThrow(
      "items[0]: must be an object",
    );
    expect(await everything()).toEqual(before);
  });
});

/** The good file, its optional money, weight and time fields all given, and a receipt read with its nulls. */
function fullRows(): FileRows {
  const file = goodFile();
  Object.assign(file.items[0] as object, { pricedAt: 3 });
  Object.assign(file.trips[0] as object, {
    actualTotal: 2.1,
    budget: 40,
    receiptReconcile: {
      changes: [{
        tripItemId: "line-a", name: "Milk", oldPrice: 1, newPrice: 2,
        oldQuantity: 1, newQuantity: 1, oldWeightLbs: null, newWeightLbs: null,
      }],
      unmatched: [{ text: "BAG", price: 0.1, quantity: 1, weightLbs: null, tripItemId: null, confidence: "low" }],
      added: [{ tripItemId: "line-a", name: "Milk", price: 2 }],
      matchedTripItemIds: ["line-a"],
      total: null,
      unreadable: null,
    },
    receiptPending: { txid: "x", sentAt: 4, request: { store: "Shop", lines: [] } },
  });
  Object.assign(file.tripItems[0] as object, {
    weightLbs: 1.5, bottleDeposit: 0.05, taxOverride: false, priceFlag: "check", guess: { basis: "Last price you paid." },
  });
  Object.assign(file.stores[0] as object, { city: "Hartford", state: "CT", notes: "Back door" });
  Object.assign(file.items[0] as object, { category: "Dairy" });
  Object.assign(file.trips[0] as object, { note: "Weekly" });
  return file;
}

/** The good file with every optional field left out. */
function bareRows(): FileRows {
  const file = goodFile();
  delete (file.trips[0] as { endedAt?: number }).endedAt;
  return file;
}

const tablesOf = async () => ({
  stores: await db.stores.toArray(),
  items: await db.items.toArray(),
  trips: await db.trips.toArray(),
  tripItems: await db.tripItems.toArray(),
  priceHistory: await db.priceHistory.toArray(),
});

describe("trips file row that is right", () => {
  beforeEach(noTables);

  it.each([
    ["every optional field", fullRows],
    ["no optional field", bareRows],
  ])("still imports the app's own exports, rows with %s", async (_, rows) => {
    const file = rows();
    await importAllData(JSON.stringify(file));
    expect(await tablesOf()).toEqual(file);
    const files = [await exportAllData(), await exportItemsData(), await exportTripsData()] as const;

    await noTables();
    await importAllData(files[0]);
    expect(await tablesOf()).toEqual(file);

    await noTables();
    await importItemsData(files[1]);
    expect(await db.items.toArray()).toEqual(file.items);

    await noTables();
    await importTripsData(files[2]);
    expect(await tablesOf()).toEqual(file);
  });

  it.each([
    ["a full backup", async (rows: FileRows) => importAllData(JSON.stringify(rows))],
    ["a trips file", async (rows: FileRows) => importTripsData(JSON.stringify({ type: "trips", ...rows }))],
  ])("takes a null optional field of %s as not given", async (_, run) => {
    const file = goodFile();
    Object.assign(file.items[0] as object, { pricedAt: null });
    Object.assign(file.trips[0] as object, {
      endedAt: null, actualTotal: null, budget: null, receiptReconcile: null, receiptPending: null,
    });
    Object.assign(file.tripItems[0] as object, { weightLbs: null, bottleDeposit: null });

    await run(file);

    expect(await tablesOf()).toStrictEqual(bareRows());
  });
});

// mw-mr4xgrw.278: a saved receipt read that lacks a list is read by record.unmatched.length and the like.
describe("a receipt read without its lists", () => {
  const LISTS = ["changes", "unmatched", "added", "matchedTripItemIds"] as const;

  beforeEach(async () => {
    await Promise.all(db.tables.map((t) => t.clear()));
    localStorage.clear();
  });

  /** A phone with one completed trip of one line and a receipt read; `lacking` takes lists off it. */
  async function phone(lacking: readonly string[]) {
    await db.stores.add({ id: "s", name: "Shop", createdAt: 1, updatedAt: 1 });
    await db.items.add(item("a", "Milk", "111"));
    await db.trips.add({
      id: "t", storeId: "s", status: "completed", startedAt: 1, endedAt: 2, scannedSubtotal: 2, createdAt: 1, updatedAt: 1,
    });
    await db.tripItems.add(line("l", "a"));
    const read: Record<string, unknown> = {
      changes: [], added: [], matchedTripItemIds: [], stillAtFactoryIds: ["l"], total: null, unreadable: null,
      unmatched: [{ text: "Milk", price: 3, quantity: 1, weightLbs: null, tripItemId: null, confidence: "low" }],
    };
    for (const list of lacking) delete read[list];
    await db.trips.update("t", { receiptReconcile: read as never });
  }

  async function empty() {
    await Promise.all(db.tables.map((t) => t.clear()));
  }

  async function fromBackup() {
    const file = await exportAllData();
    await empty();
    await importAllData(file);
  }

  async function fromMoveFile() {
    const pack = JSON.parse(JSON.stringify(await packPhone({ origin: "http://old.example" }))) as Pack;
    await empty();
    expect(await unpackPhone(pack)).toBe(0);
  }

  async function fromTripsFile() {
    const file = await exportTripsData();
    await empty();
    await importTripsData(file);
  }

  const ways = [
    ["a full backup", fromBackup],
    ["a move file", fromMoveFile],
    ["a trips file", fromTripsFile],
  ] as const;

  describe.each(ways)("from %s", (_, restore) => {
    it.each(LISTS)("gives a read lacking %s an empty one, and the receipt can be settled on it", async (list) => {
      await phone([list]);

      await restore();

      const read = (await db.trips.get("t"))!.receiptReconcile!;
      for (const name of LISTS) expect(Array.isArray(read[name]), name).toBe(true);
      expect(read[list]).toEqual([]);
      await expect(matchLateReceiptLines("t")).resolves.toEqual(expect.any(Number));
      await expect(matchReceiptLine("t", 0, "l")).resolves.toEqual(expect.any(Boolean));
      await expect(addReceiptLineAsItem("t", 0)).resolves.toEqual(expect.any(Boolean));
    });

    it("leaves a read with all four lists as it was", async () => {
      await phone([]);
      const before = await db.trips.get("t");

      await restore();

      expect(await db.trips.get("t")).toStrictEqual(before);
    });
  });

  it("does not change what validateTripsImportData was given", () => {
    const data = {
      type: "trips", stores: [], tripItems: [], priceHistory: [],
      trips: [{ id: "t", receiptReconcile: { total: null, unreadable: null } }],
    };
    const before = structuredClone(data);
    expect(validateTripsImportData(data).valid).toBe(true);
    expect(data).toStrictEqual(before);
  });
});
