import { db } from "@/db/database";
import type { Store, Item, Trip, TripItem } from "@/contracts/types";
import {
  exportTripForAI,
  validateTripImportData,
  importTripFromAI,
  reimportTripFromAI,
  isManualBarcode,
  nameSimilarity,
  findItemByDescriptionAndPrice,
} from "./trip-exchange-service";

beforeEach(async () => {
  await db.delete();
  await db.open();
});

function makeStore(overrides?: Partial<Store>): Store {
  return {
    id: crypto.randomUUID(),
    name: "Test Store",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeItem(overrides?: Partial<Item>): Item {
  return {
    id: crypto.randomUUID(),
    barcode: crypto.randomUUID(),
    name: "Test Item",
    currentPrice: 2.99,
    unitType: "each",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeTrip(storeId: string, overrides?: Partial<Trip>): Trip {
  return {
    id: crypto.randomUUID(),
    storeId,
    status: "completed",
    startedAt: Date.now(),
    endedAt: Date.now(),
    scannedSubtotal: 5.98,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeTripItem(tripId: string, itemId: string, overrides?: Partial<TripItem>): TripItem {
  return {
    id: crypto.randomUUID(),
    tripId,
    itemId,
    price: 2.99,
    quantity: 1,
    lineTotal: 2.99,
    onSale: false,
    addedAt: Date.now(),
    ...overrides,
  };
}

describe("isManualBarcode", () => {
  it("returns true for manual barcodes", () => {
    expect(isManualBarcode("manual-abc123")).toBe(true);
  });

  it("returns false for real barcodes", () => {
    expect(isManualBarcode("0123456789")).toBe(false);
  });
});

describe("exportTripForAI", () => {
  it("exports a trip with store, items, and instructions", async () => {
    const store = makeStore({ name: "Trader Joe's" });
    const item1 = makeItem({ name: "Organic Bananas", currentPrice: 0.29 });
    const item2 = makeItem({ name: "Almond Milk", currentPrice: 3.49 });
    const trip = makeTrip(store.id, { scannedSubtotal: 3.78 });
    const ti1 = makeTripItem(trip.id, item1.id, { price: 0.29, lineTotal: 0.29 });
    const ti2 = makeTripItem(trip.id, item2.id, { price: 3.49, lineTotal: 3.49 });

    await db.stores.put(store);
    await db.items.bulkPut([item1, item2]);
    await db.trips.put(trip);
    await db.tripItems.bulkPut([ti1, ti2]);

    const json = await exportTripForAI(trip.id);
    const data = JSON.parse(json);

    expect(data.type).toBe("trip-exchange");
    expect(data.version).toBe(1);
    expect(data.instructions).toContain("trip-import");
    expect(data.example.store.name).toBe("Trader Joe's");
    expect(data.example.items).toHaveLength(2);
    expect(data.example.tripItems).toHaveLength(2);
    const itemNames = data.example.items.map((i: { name: string }) => i.name);
    expect(itemNames).toContain("Organic Bananas");
    expect(itemNames).toContain("Almond Milk");
  });

  it("sets barcode to null for manual-barcode items", async () => {
    const store = makeStore();
    const item = makeItem({ barcode: "manual-abc123", name: "Receipt Item" });
    const trip = makeTrip(store.id);
    const ti = makeTripItem(trip.id, item.id);

    await db.stores.put(store);
    await db.items.put(item);
    await db.trips.put(trip);
    await db.tripItems.put(ti);

    const json = await exportTripForAI(trip.id);
    const data = JSON.parse(json);

    expect(data.example.items[0].barcode).toBeNull();
  });

  /** The end the export gives for a trip stored with these instants. */
  async function exportedEnd(times: Pick<Trip, "startedAt" | "endedAt" | "createdAt">) {
    const store = makeStore();
    const trip = makeTrip(store.id, times);
    await db.stores.put(store);
    await db.trips.put(trip);
    return JSON.parse(await exportTripForAI(trip.id)).example.trip.endedAt;
  }

  it("gives an old imported trip, its end stored as the import's own instant, its start as its end", async () => {
    expect(await exportedEnd({ startedAt: 1000, endedAt: 9000, createdAt: 9000 })).toBe(1000);
  });

  it("keeps any other end", async () => {
    expect(await exportedEnd({ startedAt: 1000, endedAt: 5000, createdAt: 9000 })).toBe(5000);
  });

  it("includes per-item bottleDeposit and taxable flag", async () => {
    const store = makeStore({ name: "Stop & Shop", state: "CT" });
    const soda = makeItem({ name: "Seltzer 12-pack" });
    const candy = makeItem({ name: "Swedish Fish" });
    const trip = makeTrip(store.id);
    const tiSoda = makeTripItem(trip.id, soda.id, {
      taxOverride: false,
      bottleDeposit: 0.6,
    });
    const tiCandy = makeTripItem(trip.id, candy.id, { taxOverride: true });

    await db.stores.put(store);
    await db.items.bulkPut([soda, candy]);
    await db.trips.put(trip);
    await db.tripItems.bulkPut([tiSoda, tiCandy]);

    const data = JSON.parse(await exportTripForAI(trip.id));

    const tripItems = data.example.tripItems as Array<{
      taxable?: boolean;
      bottleDeposit?: number;
    }>;
    const flags = tripItems.map((t) => t.taxable);
    expect(flags).toContain(false);
    expect(flags).toContain(true);
    const deposits = tripItems.map((t) => t.bottleDeposit);
    expect(deposits).toContain(0.6);
  });
});

describe("validateTripImportData", () => {
  const validData = {
    type: "trip-import",
    version: 1,
    store: { name: "Trader Joe's" },
    trip: { actualTotal: 25.0 },
    items: [
      { name: "Bananas", currentPrice: 0.29, unitType: "each" },
    ],
    tripItems: [
      { itemIndex: 0, price: 0.29, quantity: 2, onSale: false },
    ],
  };

  it("passes for valid data", () => {
    const result = validateTripImportData(validData);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("fails for non-object", () => {
    const result = validateTripImportData("string");
    expect(result.valid).toBe(false);
  });

  it("fails for wrong type", () => {
    const result = validateTripImportData({ ...validData, type: "wrong" });
    expect(result.valid).toBe(false);
  });

  it("fails for missing store name", () => {
    const result = validateTripImportData({ ...validData, store: { name: "" } });
    expect(result.valid).toBe(false);
  });

  it("fails for invalid item", () => {
    const result = validateTripImportData({
      ...validData,
      items: [{ name: "", currentPrice: -1, unitType: "wrong" }],
    });
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(1);
  });

  it("fails for out-of-range itemIndex", () => {
    const result = validateTripImportData({
      ...validData,
      tripItems: [{ itemIndex: 5, price: 1, quantity: 1, onSale: false }],
    });
    expect(result.valid).toBe(false);
  });
});

describe("importTripFromAI", () => {
  const validImport = {
    type: "trip-import",
    version: 1,
    store: { name: "Trader Joe's", city: "Portland", state: "OR" },
    trip: {
      startedAt: "2025-01-15T10:30:00Z",
      actualTotal: 12.47,
      note: "Weekly groceries",
    },
    items: [
      { name: "Organic Bananas", barcode: null, currentPrice: 0.29, unitType: "each", category: "produce" },
      { name: "Almond Milk", barcode: null, currentPrice: 3.49, unitType: "each", category: "dairy" },
    ],
    tripItems: [
      { itemIndex: 0, price: 0.29, quantity: 3, onSale: false },
      { itemIndex: 1, price: 3.49, quantity: 1, onSale: true },
    ],
  };

  it("imports a trip with new store and items", async () => {
    const result = await importTripFromAI(JSON.stringify(validImport));

    expect(result.storeCreated).toBe(true);
    expect(result.itemsCreated).toBe(2);
    expect(result.itemsMissingBarcode).toBe(2);

    // Verify trip was created
    const trip = await db.trips.get(result.tripId);
    expect(trip).toBeDefined();
    expect(trip!.status).toBe("completed");
    expect(trip!.actualTotal).toBe(12.47);
    expect(trip!.note).toBe("Weekly groceries");

    // Verify subtotal was calculated: 0.29*3 + 3.49*1 = 4.36
    expect(trip!.scannedSubtotal).toBeCloseTo(4.36, 2);

    // Verify items were created with manual barcodes
    const items = await db.items.toArray();
    expect(items).toHaveLength(2);
    expect(items.every((i) => isManualBarcode(i.barcode))).toBe(true);

    // Verify trip items
    const tripItems = await db.tripItems.where("tripId").equals(result.tripId).toArray();
    expect(tripItems).toHaveLength(2);

    // Verify price history was created
    const priceHistory = await db.priceHistory.toArray();
    expect(priceHistory).toHaveLength(2);
  });

  it("matches existing store by name (case-insensitive)", async () => {
    const store = makeStore({ name: "Trader Joe's" });
    await db.stores.put(store);

    const result = await importTripFromAI(JSON.stringify(validImport));

    expect(result.storeCreated).toBe(false);

    const trip = await db.trips.get(result.tripId);
    expect(trip!.storeId).toBe(store.id);
  });

  it("matches existing items by barcode", async () => {
    const existingItem = makeItem({ barcode: "1234567890", name: "Organic Bananas" });
    await db.items.put(existingItem);

    const importData = {
      ...validImport,
      items: [
        { name: "Organic Bananas", barcode: "1234567890", currentPrice: 0.29, unitType: "each" },
        { name: "Almond Milk", barcode: null, currentPrice: 3.49, unitType: "each" },
      ],
    };

    const result = await importTripFromAI(JSON.stringify(importData));

    expect(result.itemsMatched).toBe(1);
    expect(result.itemsCreated).toBe(1);
  });

  it("handles weight-based items", async () => {
    const importData = {
      type: "trip-import",
      version: 1,
      store: { name: "Test Store" },
      trip: { actualTotal: 5.99 },
      items: [
        { name: "Chicken Breast", barcode: null, currentPrice: 3.99, unitType: "per_lb" },
      ],
      tripItems: [
        { itemIndex: 0, price: 3.99, quantity: 1, weightLbs: 1.5, onSale: false },
      ],
    };

    const result = await importTripFromAI(JSON.stringify(importData));

    const tripItems = await db.tripItems.where("tripId").equals(result.tripId).toArray();
    expect(tripItems[0].weightLbs).toBe(1.5);
    // lineTotal = 3.99 * 1.5 = 5.985
    expect(tripItems[0].lineTotal).toBeCloseTo(5.985, 2);
  });

  it("persists per-item taxable and bottleDeposit", async () => {
    const importData = {
      type: "trip-import",
      version: 1,
      store: { name: "Stop & Shop", state: "CT" },
      trip: { actualTotal: 10.6 },
      items: [
        { name: "Seltzer 12-pack", barcode: null, currentPrice: 5.99, unitType: "each", category: "beverages" },
        { name: "Paper Towels", barcode: null, currentPrice: 4.0, unitType: "each", category: "household" },
      ],
      tripItems: [
        { itemIndex: 0, price: 5.99, quantity: 1, onSale: false, taxable: false, bottleDeposit: 0.6 },
        { itemIndex: 1, price: 4.0, quantity: 1, onSale: false, taxable: true },
      ],
    };

    const result = await importTripFromAI(JSON.stringify(importData));
    const tripItems = await db.tripItems.where("tripId").equals(result.tripId).toArray();
    const byPrice = new Map(tripItems.map((t) => [t.price, t]));

    expect(byPrice.get(5.99)!.bottleDeposit).toBe(0.6);
    expect(byPrice.get(5.99)!.taxOverride).toBe(false);
    expect(byPrice.get(4.0)!.taxOverride).toBe(true);
    expect(byPrice.get(4.0)!.bottleDeposit).toBeUndefined();
  });

  it("rejects negative bottleDeposit", () => {
    const bad = {
      type: "trip-import",
      version: 1,
      store: { name: "Stop & Shop" },
      trip: {},
      items: [{ name: "Seltzer", currentPrice: 5.99, unitType: "each" }],
      tripItems: [{ itemIndex: 0, price: 5.99, quantity: 1, onSale: false, bottleDeposit: -1 }],
    };
    const result = validateTripImportData(bad);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("bottleDeposit"))).toBe(true);
  });

  it("rejects non-boolean taxable", () => {
    const bad = {
      type: "trip-import",
      version: 1,
      store: { name: "Store" },
      trip: {},
      items: [{ name: "Item", currentPrice: 1, unitType: "each" }],
      tripItems: [{ itemIndex: 0, price: 1, quantity: 1, onSale: false, taxable: "yes" }],
    };
    const result = validateTripImportData(bad);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("taxable"))).toBe(true);
  });

  it("parses ISO date string for startedAt", async () => {
    const result = await importTripFromAI(JSON.stringify(validImport));
    const trip = await db.trips.get(result.tripId);
    const expected = new Date("2025-01-15T10:30:00Z").getTime();
    expect(trip!.startedAt).toBe(expected);
  });

  it("reuses an existing item by description + price when the import has no barcode", async () => {
    // Existing item with a real (scanned) barcode.
    const existing = makeItem({
      barcode: "0123456789012",
      name: "Almond Milk",
      currentPrice: 3.49,
    });
    await db.items.put(existing);

    const importData = {
      ...validImport,
      items: [
        { name: "Organic Bananas", barcode: null, currentPrice: 0.29, unitType: "each" },
        // Same product/price as the existing item, no barcode on the receipt.
        { name: "Almond milk", barcode: null, currentPrice: 3.49, unitType: "each" },
      ],
    };

    const result = await importTripFromAI(JSON.stringify(importData));

    // Bananas created; Almond Milk matched to the existing item, not duplicated.
    expect(result.itemsMatched).toBe(1);
    expect(result.itemsCreated).toBe(1);
    expect(result.itemsMissingBarcode).toBe(1);

    // No duplicate "Almond Milk" item was created.
    const almondMilks = await db.items
      .filter((i) => i.name.toLowerCase().includes("almond milk"))
      .toArray();
    expect(almondMilks).toHaveLength(1);

    // The imported line links to the existing item, so it carries the real barcode.
    const tripItems = await db.tripItems.where("tripId").equals(result.tripId).toArray();
    const linkedItemIds = tripItems.map((t) => t.itemId);
    expect(linkedItemIds).toContain(existing.id);
  });

  it("matches fuzzily when the receipt name has extra words but the price matches", async () => {
    const existing = makeItem({
      barcode: "9990001112223",
      name: "Almond Milk",
      currentPrice: 3.49,
    });
    await db.items.put(existing);

    const importData = {
      ...validImport,
      items: [
        { name: "Almond Milk Unsweetened 64oz", barcode: null, currentPrice: 3.49, unitType: "each" },
      ],
      tripItems: [{ itemIndex: 0, price: 3.49, quantity: 1, onSale: false }],
    };

    const result = await importTripFromAI(JSON.stringify(importData));
    expect(result.itemsMatched).toBe(1);
    expect(result.itemsCreated).toBe(0);
  });

  it("does not reuse an existing item when the price differs", async () => {
    const existing = makeItem({
      barcode: "0123456789012",
      name: "Almond Milk",
      currentPrice: 3.49,
    });
    await db.items.put(existing);

    const importData = {
      ...validImport,
      items: [
        { name: "Almond Milk", barcode: null, currentPrice: 2.0, unitType: "each" },
      ],
      tripItems: [{ itemIndex: 0, price: 2.0, quantity: 1, onSale: false }],
    };

    const result = await importTripFromAI(JSON.stringify(importData));
    expect(result.itemsMatched).toBe(0);
    expect(result.itemsCreated).toBe(1);
    expect(result.itemsMissingBarcode).toBe(1);
  });

  it("adopts a real barcode onto a placeholder item matched by description + price", async () => {
    const placeholder = makeItem({
      barcode: "manual-old-uuid",
      name: "Shaved Beef Steak",
      currentPrice: 11.65,
    });
    await db.items.put(placeholder);

    const importData = {
      ...validImport,
      items: [
        { name: "Shaved Beef Steak", barcode: "0044700000000", currentPrice: 11.65, unitType: "each" },
      ],
      tripItems: [{ itemIndex: 0, price: 11.65, quantity: 1, onSale: false }],
    };

    const result = await importTripFromAI(JSON.stringify(importData));
    expect(result.itemsMatched).toBe(1);
    expect(result.itemsCreated).toBe(0);

    const updated = await db.items.get(placeholder.id);
    expect(updated!.barcode).toBe("0044700000000");
    expect(isManualBarcode(updated!.barcode)).toBe(false);
  });
});

describe("nameSimilarity", () => {
  it("scores identical normalized names as 1", () => {
    expect(nameSimilarity("Almond Milk", "almond milk")).toBe(1);
    expect(nameSimilarity("Shaved  Beef Steak", "shaved beef steak")).toBe(1);
  });

  it("tolerates extra words via token containment", () => {
    expect(nameSimilarity("Almond Milk", "Almond Milk 64oz")).toBe(1);
  });

  it("scores clearly different products low", () => {
    expect(nameSimilarity("Almond Milk", "Almond Butter")).toBeLessThan(0.6);
  });

  it("returns 0 for empty names", () => {
    expect(nameSimilarity("", "Milk")).toBe(0);
  });
});

describe("findItemByDescriptionAndPrice", () => {
  it("returns undefined when nothing matches", async () => {
    await db.items.put(makeItem({ name: "Bananas", currentPrice: 0.29 }));
    const match = await findItemByDescriptionAndPrice("Almond Milk", 3.49);
    expect(match).toBeUndefined();
  });

  it("prefers a real barcode over a placeholder on equal name match", async () => {
    const placeholder = makeItem({
      barcode: "manual-xyz",
      name: "Almond Milk",
      currentPrice: 3.49,
    });
    const real = makeItem({
      barcode: "0123456789012",
      name: "Almond Milk",
      currentPrice: 3.49,
    });
    await db.items.bulkPut([placeholder, real]);

    const match = await findItemByDescriptionAndPrice("Almond Milk", 3.49);
    expect(match!.id).toBe(real.id);
  });
});

describe("reimportTripFromAI and pending lookups", () => {
  it("deletes the pending lookups of the trip whose items it replaces", async () => {
    const { reimportTripFromAI } = await import("./trip-exchange-service");
    const store = makeStore();
    await db.stores.add(store);
    const trip = makeTrip(store.id);
    await db.trips.add(trip);
    await db.pendingLookups.put({
      id: "l1",
      barcode: "0099887766",
      tripId: trip.id,
      itemId: "pending:l1",
      photos: [],
      status: "waiting-to-send",
      createdAt: Date.now(),
    });
    const json = JSON.stringify({
      type: "trip-import",
      store: { name: "Test Store" },
      trip: { startedAt: new Date().toISOString() },
      items: [{ name: "Milk", barcode: "123456789012", currentPrice: 2, unitType: "each" }],
      tripItems: [{ itemIndex: 0, price: 2, quantity: 1, onSale: false }],
    });
    await reimportTripFromAI(trip.id, json);
    expect(await db.pendingLookups.where("tripId").equals(trip.id).count()).toBe(0);
  });
});

describe("an imported trip is priced at its own date", () => {
  function file(startedAt: string, price: number, barcode: string | null = "555", name = "Oat Bars") {
    return JSON.stringify({
      type: "trip-import",
      version: 1,
      store: { name: "Shop" },
      trip: { startedAt },
      items: [{ name, barcode, currentPrice: price, unitType: "each" }],
      tripItems: [{ itemIndex: 0, price, quantity: 1, onSale: false }],
    });
  }

  /** The item at 4.99, paid on 2025-06-01. */
  async function paidInJune() {
    const item = makeItem({ barcode: "555", name: "Oat Bars", currentPrice: 4.99 });
    await db.items.put(item);
    await db.priceHistory.add({
      id: "june",
      itemId: item.id,
      storeId: "s1",
      tripItemId: "other",
      price: 4.99,
      recordedAt: Date.parse("2025-06-01T12:00:00Z"),
    });
    return item;
  }

  it("an older trip, imported and then imported again, leaves a newer price alone", async () => {
    const item = await paidInJune();

    const { tripId } = await importTripFromAI(file("2025-01-15T10:30:00Z", 2.99));
    expect((await db.items.get(item.id))?.currentPrice).toBe(4.99);

    await reimportTripFromAI(tripId, file("2025-01-15T10:30:00Z", 3.09));
    expect((await db.items.get(item.id))?.currentPrice).toBe(4.99);
    const entry = (await db.priceHistory.toArray()).find((e) => e.price === 3.09);
    expect(entry?.recordedAt).toBe(Date.parse("2025-01-15T10:30:00Z"));
  });

  it("an older trip leaves a newer price alone when the item is matched by name, too", async () => {
    const item = makeItem({ barcode: "manual-1", name: "Oat Bars", currentPrice: 2.99, pricedAt: Date.parse("2025-06-01T12:00:00Z") });
    await db.items.put(item);

    await importTripFromAI(file("2025-01-15T10:30:00Z", 2.991, null));

    expect((await db.items.get(item.id))?.currentPrice).toBe(2.99);
  });

  it("an import of the newest trip sets the price", async () => {
    const item = await paidInJune();

    const { tripId } = await importTripFromAI(file("2025-07-01T10:30:00Z", 5.49));
    expect((await db.items.get(item.id))?.currentPrice).toBe(5.49);

    await reimportTripFromAI(tripId, file("2025-07-01T10:30:00Z", 5.29));
    expect((await db.items.get(item.id))?.currentPrice).toBe(5.29);
  });

  it("an import whose matched item has currentPrice 0 leaves the known price alone", async () => {
    const item = await paidInJune();

    const { tripId } = await importTripFromAI(file("2025-07-01T10:30:00Z", 0));
    expect((await db.items.get(item.id))?.currentPrice).toBe(4.99);

    await reimportTripFromAI(tripId, file("2025-07-01T10:30:00Z", 0));
    expect((await db.items.get(item.id))?.currentPrice).toBe(4.99);
  });

  it("an import writes no history entry for a line at price 0, and keeps the line", async () => {
    await paidInJune();

    const { tripId } = await importTripFromAI(file("2025-07-01T10:30:00Z", 0));

    expect((await db.priceHistory.toArray()).map((e) => e.id)).toEqual(["june"]);
    expect((await db.tripItems.where("tripId").equals(tripId).toArray()).map((l) => l.price)).toEqual([0]);
  });

  it("an import again writes no history entry for a line now at price 0, and keeps the line", async () => {
    await paidInJune();
    const { tripId } = await importTripFromAI(file("2025-07-01T10:30:00Z", 5.49));

    await reimportTripFromAI(tripId, file("2025-07-01T10:30:00Z", 0));

    expect((await db.priceHistory.toArray()).map((e) => e.id)).toEqual(["june"]);
    expect((await db.tripItems.where("tripId").equals(tripId).toArray()).map((l) => l.price)).toEqual([0]);
  });
});

describe("a number barcode and the other fields read as text or a number", () => {
  function file(item: object, more: { store?: object; trip?: object; line?: object } = {}) {
    return JSON.stringify({
      type: "trip-import",
      version: 1,
      store: { name: "Test Store", ...more.store },
      trip: { startedAt: Date.now(), ...more.trip },
      items: [{ name: "Oat Milk", currentPrice: 3.49, unitType: "each", ...item }],
      tripItems: [{ itemIndex: 0, price: 3.49, quantity: 1, onSale: false, ...more.line }],
    });
  }

  it("imports an item whose barcode is a number, as its digits", async () => {
    await importTripFromAI(file({ barcode: 41570052126 }));

    expect((await db.items.toArray()).map((i) => i.barcode)).toEqual(["41570052126"]);
  });

  it("matches the item on the phone that has a number barcode's digits", async () => {
    const onPhone = makeItem({ name: "Almond drink", barcode: "41570052126" });
    await db.items.add(onPhone);

    const result = await importTripFromAI(file({ barcode: 41570052126 }));

    expect(result.itemsMatched).toBe(1);
    expect((await db.items.toArray()).map((i) => i.id)).toEqual([onPhone.id]);
  });

  it("matches a number barcode on a reimport too", async () => {
    const onPhone = makeItem({ name: "Almond drink", barcode: "41570052126" });
    await db.items.add(onPhone);
    const { tripId } = await importTripFromAI(file({ barcode: null }));

    await reimportTripFromAI(tripId, file({ barcode: 41570052126 }));

    const [line] = await db.tripItems.where("tripId").equals(tripId).toArray();
    expect(line.itemId).toBe(onPhone.id);
  });

  it.each([{}, [], true, -5, 1.5, 1e21])("refuses a number barcode's stand-in %j, naming the item", (barcode) => {
    const { valid, errors } = validateTripImportData(JSON.parse(file({ barcode })));

    expect(valid).toBe(false);
    expect(errors).toEqual(['items[0] "Oat Milk": barcode must be text or a whole number']);
  });

  it("reads a number barcode, category, city, state and note as text", async () => {
    const { tripId } = await importTripFromAI(
      file({ category: 7 }, { store: { city: 6, state: 9 }, trip: { note: 12 } }),
    );

    expect((await db.items.toArray())[0].category).toBe("7");
    expect((await db.stores.toArray())[0]).toMatchObject({ city: "6", state: "9" });
    expect((await db.trips.get(tripId))?.note).toBe("12");
  });

  it("takes a null in a number barcode's place, and in the other optional fields, as not given", async () => {
    const { tripId } = await importTripFromAI(
      file(
        { barcode: null, category: null },
        { store: { city: null, state: null }, trip: { note: null, actualTotal: null, budget: null }, line: { weightLbs: null } },
      ),
    );

    const trip = await db.trips.get(tripId);
    expect([trip?.note, trip?.actualTotal, trip?.budget]).toEqual([undefined, undefined, undefined]);
    expect((await db.items.toArray())[0].category).toBeUndefined();
    const [line] = await db.tripItems.toArray();
    expect([line.weightLbs, line.lineTotal]).toEqual([undefined, 3.49]);
  });

  it("refuses fields of the wrong kind beside a number barcode, naming each", () => {
    const { errors } = validateTripImportData(
      JSON.parse(
        file(
          { barcode: 1, category: { a: 1 } },
          {
            store: { city: ["x"], state: true },
            trip: { note: {}, actualTotal: "45.67", budget: "50" },
            line: { weightLbs: "1.5" },
          },
        ),
      ),
    );

    expect(errors).toEqual([
      "store: city must be text",
      "store: state must be text",
      "trip: note must be text",
      "trip: actualTotal must be a number",
      "trip: budget must be a number",
      'items[0] "Oat Milk": category must be text',
      "tripItems[0]: weightLbs must be a non-negative number",
    ]);
  });
});

describe("the day a trip file names", () => {
  beforeEach(() => {
    vi.stubEnv("TZ", "America/New_York");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const startingAt = (startedAt: string) =>
    JSON.stringify({
      type: "trip-import",
      store: { name: "Corner Shop" },
      trip: { startedAt },
      items: [{ name: "Milk", currentPrice: 3, unitType: "each" }],
      tripItems: [{ itemIndex: 0, price: 3, quantity: 1 }],
    });

  it("puts a trip with a day and no time on that day of the phone's calendar", async () => {
    const { tripId } = await importTripFromAI(startingAt("2026-12-26"));

    const trip = await db.trips.get(tripId);
    expect(trip?.startedAt).toBe(new Date(2026, 11, 26).getTime());
    expect(trip?.endedAt).toBe(new Date(2026, 11, 26).getTime());
  });

  it("reads a string with a time as the instant it names", async () => {
    const { tripId } = await importTripFromAI(startingAt("2026-12-26T02:30:00Z"));

    expect((await db.trips.get(tripId))?.startedAt).toBe(Date.UTC(2026, 11, 26, 2, 30));
  });
});

/** A good file of one item and one line, with the given entries in place of or beside them. */
function oneLineFile(parts: { item?: object; line?: object; items?: unknown[]; tripItems?: unknown[] } = {}) {
  return JSON.stringify({
    type: "trip-import",
    version: 1,
    store: { name: "Test Store" },
    trip: { startedAt: "2026-12-01T12:00:00Z" },
    items: parts.items ?? [{ name: "Oat Milk", currentPrice: 3.49, unitType: "each", ...parts.item }],
    tripItems: parts.tripItems ?? [{ itemIndex: 0, price: 3.49, quantity: 1, onSale: false, ...parts.line }],
  });
}

describe("a null entry, or a text entry, in a list of the file", () => {
  const goodItem = { name: "Oat Milk", currentPrice: 3.49, unitType: "each" };
  const goodLine = { itemIndex: 0, price: 3.49, quantity: 1, onSale: false };

  it.each([[null], ["Oat Milk"], [7], [[]]])("names the entry %j in items, and checks the others", (entry) => {
    const file = oneLineFile({ items: [goodItem, entry, { ...goodItem, name: "" }] });

    expect(validateTripImportData(JSON.parse(file)).errors).toEqual([
      "items[1]: must be an object",
      "items[2]: must have a non-empty name",
    ]);
  });

  it.each([[null], ["Oat Milk"], [7], [[]]])("names the entry %j in tripItems, and checks the others", (entry) => {
    const file = oneLineFile({ tripItems: [entry, goodLine, { ...goodLine, price: -1 }] });

    expect(validateTripImportData(JSON.parse(file)).errors).toEqual([
      "tripItems[0]: must be an object",
      "tripItems[2]: price must be a non-negative number",
    ]);
  });
});

describe("itemIndex and onSale", () => {
  const errorsWith = (line: object) => validateTripImportData(JSON.parse(oneLineFile({ line }))).errors;

  it("refuses an itemIndex that is not a whole number", () => {
    const file = oneLineFile({
      items: [
        { name: "Oat Milk", currentPrice: 3.49, unitType: "each" },
        { name: "Bread", currentPrice: 2, unitType: "each" },
      ],
      line: { itemIndex: 0.5 },
    });

    expect(validateTripImportData(JSON.parse(file)).errors).toEqual([
      "tripItems[0]: itemIndex must reference a valid item (0-1)",
    ]);
  });

  it.each(["false", 0, 1])("refuses onSale %j", (onSale) => {
    expect(errorsWith({ onSale })).toEqual(["tripItems[0]: onSale must be true or false when provided"]);
  });

  it.each([true, false, null, undefined])("takes onSale %j, on sale only when true", async (onSale) => {
    expect(errorsWith({ onSale })).toEqual([]);

    await importTripFromAI(oneLineFile({ line: { onSale } }));

    expect((await db.tripItems.toArray()).map((l) => l.onSale)).toEqual([onSale === true]);
  });

  it("takes a null taxable and bottleDeposit as not given", async () => {
    await importTripFromAI(oneLineFile({ line: { taxable: null, bottleDeposit: null } }));

    const [line] = await db.tripItems.toArray();
    expect(line).not.toHaveProperty("taxOverride");
    expect(line).not.toHaveProperty("bottleDeposit");
  });
});

describe("a number barcode that lost its leading zero", () => {
  const onPhone = () => makeItem({ name: "Almond drink", barcode: "041570052129" });

  it("matches the item on the phone and makes no second item", async () => {
    const item = onPhone();
    await db.items.add(item);

    const result = await importTripFromAI(oneLineFile({ item: { barcode: 41570052129 } }));

    expect([result.itemsMatched, result.itemsCreated]).toEqual([1, 0]);
    expect((await db.items.toArray()).map((i) => [i.id, i.barcode])).toEqual([[item.id, "041570052129"]]);
  });

  it("matches it on a reimport too", async () => {
    const item = onPhone();
    await db.items.add(item);
    const { tripId } = await importTripFromAI(oneLineFile({ item: { barcode: "041570052129" } }));

    const result = await reimportTripFromAI(tripId, oneLineFile({ item: { barcode: 41570052129 } }));

    expect([result.itemsMatched, result.itemsCreated]).toEqual([1, 0]);
    expect((await db.items.toArray()).map((i) => i.id)).toEqual([item.id]);
    expect((await db.tripItems.toArray()).map((l) => l.itemId)).toEqual([item.id]);
  });

  it.each([
    [41570052129, "041570052129"],
    // 9 and 10 digits lost more than one zero
    [360002911, "000360002911"],
    [3600029143, "003600029143"],
    // a wrong check digit, and lengths outside 9 to 11, stay as their digits
    [41570052126, "41570052126"],
    [12345670, "12345670"],
    [4011, "4011"],
    [4006381333931, "4006381333931"],
    // text is never changed
    ["41570052129", "41570052129"],
  ])("reads the barcode %j as %s", async (barcode, stored) => {
    await importTripFromAI(oneLineFile({ item: { barcode } }));

    expect((await db.items.toArray()).map((i) => i.barcode)).toEqual([stored]);
  });
});

describe("an item stored without its zero by an earlier import", () => {
  // the name is not the file's "Oat Milk", so only the barcode can match
  const zeroless = () => makeItem({ name: "Almond drink", barcode: "41570052129" });
  const numbered = () => oneLineFile({ item: { barcode: 41570052129 } });
  const itemRows = async () => (await db.items.toArray()).map((i) => [i.id, i.barcode]);
  const lineItemIds = async () => (await db.tripItems.toArray()).map((l) => l.itemId);

  async function emptyTrip() {
    const store = makeStore();
    const trip = makeTrip(store.id);
    await db.stores.add(store);
    await db.trips.add(trip);
    return trip.id;
  }

  it("is matched by the number in an import, and keeps its barcode", async () => {
    const item = zeroless();
    await db.items.add(item);

    const result = await importTripFromAI(numbered());

    expect([result.itemsMatched, result.itemsCreated]).toEqual([1, 0]);
    expect(await itemRows()).toEqual([[item.id, "41570052129"]]);
    expect(await lineItemIds()).toEqual([item.id]);
  });

  it("is matched by the number in a reimport, and keeps its barcode", async () => {
    const item = zeroless();
    await db.items.add(item);
    const tripId = await emptyTrip();

    const result = await reimportTripFromAI(tripId, numbered());

    expect([result.itemsMatched, result.itemsCreated]).toEqual([1, 0]);
    expect(await itemRows()).toEqual([[item.id, "41570052129"]]);
    expect(await lineItemIds()).toEqual([item.id]);
  });

  it.each(["import", "reimport"])(
    "stored without its zero beside the full code: the full code's item is matched in an %s",
    async (how) => {
      const short = zeroless();
      const full = makeItem({ name: "Almond drink, new", barcode: "041570052129" });
      await db.items.bulkAdd([short, full]);

      const result =
        how === "import" ? await importTripFromAI(numbered()) : await reimportTripFromAI(await emptyTrip(), numbered());

      expect([result.itemsMatched, result.itemsCreated]).toEqual([1, 0]);
      expect(await lineItemIds()).toEqual([full.id]);
    },
  );
});

describe("an unreadable date in a trip file", () => {
  const fileWith = (trip: object) =>
    JSON.stringify({
      type: "trip-import",
      store: { name: "Corner Shop" },
      trip,
      items: [{ name: "Milk", currentPrice: 3, unitType: "each" }],
      tripItems: [{ itemIndex: 0, price: 3, quantity: 1 }],
    });
  const errorsWith = (trip: object) => validateTripImportData(JSON.parse(fileWith(trip))).errors;
  const refusal = (field: string) =>
    `trip: ${field} must be a date (like 2025-01-15 or 2025-01-15T10:30:00Z) or epoch milliseconds`;

  it.each(["startedAt", "endedAt"])("names %s when it is there but cannot be read", (field) => {
    for (const value of ["last Tuesday", "", true, false, {}, [], 1e20]) {
      expect(errorsWith({ [field]: value }), JSON.stringify(value)).toEqual([refusal(field)]);
    }
  });

  it("refuses the whole file and writes nothing", async () => {
    await expect(importTripFromAI(fileWith({ startedAt: "last Tuesday" }))).rejects.toThrow(refusal("startedAt"));

    expect([await db.trips.count(), await db.items.count(), await db.stores.count()]).toEqual([0, 0, 0]);
  });

  it.each([undefined, null])("takes the time it is when the dates are %s, not an unreadable date", async (value) => {
    const before = Date.now();

    const { tripId } = await importTripFromAI(fileWith({ startedAt: value, endedAt: value }));

    const trip = await db.trips.get(tripId);
    expect(trip?.startedAt).toBeGreaterThanOrEqual(before);
    expect(trip?.startedAt).toBeLessThanOrEqual(Date.now());
    expect(trip?.endedAt).toBe(trip?.startedAt);
  });

  it.each([
    "2025-01-15",
    "2025-01-15T10:30:00Z",
    "2025-01-15T10:30:00-05:00",
    "January 15, 2025",
    "1/15/2025",
    1736937000000,
  ])("still reads %j, not an unreadable date", (value) => {
    expect(errorsWith({ startedAt: value, endedAt: value })).toEqual([]);
  });
});

// mw-mr4xgrw.276: JSON.parse reads 1e999 as Infinity, which a later backup writes as null.
describe("an AI trip file with too large a number", () => {
  const good = () => ({
    type: "trip-import",
    version: 1,
    store: { name: "Shop", city: "Town" },
    trip: { actualTotal: 1, budget: 2, note: "n" },
    items: [{ name: "Milk", currentPrice: 3, unitType: "per_lb", category: "dairy" }],
    tripItems: [{ itemIndex: 0, price: 3, quantity: 1, weightLbs: 1, onSale: false, bottleDeposit: 0 }],
  });
  /** The file's text with `1e999` where `spoil` puts the marker. */
  const fileWith = (spoil: (file: ReturnType<typeof good>) => void) => {
    const file = good();
    spoil(file);
    return JSON.stringify(file).replace('"HUGE"', "1e999");
  };
  const huge = "HUGE" as unknown as number;

  it.each([
    ["currentPrice", (f: ReturnType<typeof good>) => (f.items[0].currentPrice = huge), "items[0]: currentPrice must be a non-negative number"],
    ["price", (f: ReturnType<typeof good>) => (f.tripItems[0].price = huge), "tripItems[0]: price must be a non-negative number"],
    ["quantity", (f: ReturnType<typeof good>) => (f.tripItems[0].quantity = huge), "tripItems[0]: quantity must be at least 1"],
    ["weightLbs", (f: ReturnType<typeof good>) => (f.tripItems[0].weightLbs = huge), "tripItems[0]: weightLbs must be a non-negative number"],
    ["bottleDeposit", (f: ReturnType<typeof good>) => (f.tripItems[0].bottleDeposit = huge), "tripItems[0]: bottleDeposit must be a non-negative number"],
    ["actualTotal", (f: ReturnType<typeof good>) => (f.trip.actualTotal = huge), "trip: actualTotal must be a number"],
    ["budget", (f: ReturnType<typeof good>) => (f.trip.budget = huge), "trip: budget must be a number"],
    ["note", (f: ReturnType<typeof good>) => (f.trip.note = "HUGE"), "trip: note must be text"],
    ["city", (f: ReturnType<typeof good>) => (f.store.city = "HUGE"), "store: city must be text"],
    ["category", (f: ReturnType<typeof good>) => (f.items[0].category = "HUGE"), 'items[0] "Milk": category must be text'],
  ])("refuses it in %s, naming the field", async (_, spoil, words) => {
    const text = fileWith(spoil);
    expect(text).toContain("1e999");

    expect(validateTripImportData(JSON.parse(text)).errors).toEqual([words]);
    await expect(importTripFromAI(text)).rejects.toThrow(words);
    expect(await db.trips.count()).toBe(0);
  });
});
