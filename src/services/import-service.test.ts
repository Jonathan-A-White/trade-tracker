import { db } from "@/db/database";
import type { Item, PriceHistoryEntry, TripItem } from "@/contracts/types";
import { importItemsData, importTripsData } from "@/services/import-service";
import { exportItemsData, exportTripsData } from "@/services/export-service";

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
});
