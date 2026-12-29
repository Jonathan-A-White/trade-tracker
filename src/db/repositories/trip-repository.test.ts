// jsdom's Blob does not survive fake-indexeddb's structured clone; Node's does.
import { Blob } from "node:buffer";
import { db } from "@/db/database";
import { applyReceiptAnswer, matchReceiptLine } from "@/services/receipt-reconcile";
import { exportAllData, exportTripsData } from "@/services/export-service";
import { importAllData, importTripsData } from "@/services/import-service";
import { importTripFromAI, reimportTripFromAI } from "@/services/trip-exchange-service";
import { ItemRepository } from "./item-repository";
import { PendingLookupRepository } from "./pending-lookup-repository";
import { TripItemRepository } from "./trip-item-repository";
import { TripRepository } from "./trip-repository";

const itemRepo = new ItemRepository();
const lookups = new PendingLookupRepository();
const tripRepo = new TripRepository();
const tripItemRepo = new TripItemRepository();

const photo = () => new Blob(["tag"], { type: "image/jpeg" }) as unknown as globalThis.Blob;

const answer = {
  name: "Butter",
  category: "Dairy & Eggs" as const,
  unitType: "each" as const,
  price: 4.99,
  size: "8 oz",
  confidence: "high" as const,
};

beforeEach(async () => {
  await Promise.all(db.tables.map((table) => table.clear()));
  await db.stores.put({ id: "s1", name: "Corner Shop", createdAt: 1, updatedAt: 1 });
});

const startTrip = () => tripRepo.create({ storeId: "s1", startedAt: Date.now() });
const milk = () => itemRepo.create({ barcode: "1", name: "Milk", currentPrice: 3, unitType: "each" });
const addLine = (tripId: string, itemId: string, price = 3) =>
  tripItemRepo.addToTrip({ tripId, itemId, price, quantity: 1, onSale: false });

describe("TripRepository.delete", () => {
  it("deleting a trip removes its pending lookups", async () => {
    const gone = await startTrip();
    const kept = await startTrip();
    const waiting = await lookups.create({ barcode: "0044", tripId: gone.id, photos: [photo()] });
    const other = await lookups.create({ barcode: "0055", tripId: kept.id, photos: [photo()] });

    await tripRepo.delete(gone.id);

    expect(await db.pendingLookups.get(waiting.id)).toBeUndefined();
    expect(await db.pendingLookups.get(other.id)).toBeDefined();
  });

  it("deleting a trip removes the prices of lines removed earlier", async () => {
    const gone = await startTrip();
    const kept = await startTrip();
    const item = await milk();
    const line = await addLine(gone.id, item.id);
    await addLine(kept.id, item.id, 3.5);
    await tripItemRepo.remove(line.id);

    await tripRepo.delete(gone.id);

    const rows = await db.priceHistory.toArray();
    expect(rows.map((r) => r.price)).toEqual([3.5]);
    expect(rows[0].storeId).toBe("s1");
  });

  it("removing a line and undoing it leaves its price history as it was", async () => {
    const trip = await startTrip();
    const item = await milk();
    await addLine(trip.id, item.id);
    const before = await db.priceHistory.toArray();
    const removed = await tripItemRepo.remove(before[0].tripItemId);

    await tripItemRepo.restore(removed!);

    expect(await db.priceHistory.toArray()).toEqual(before);
  });

  it("removes the price of a line added twice and then removed", async () => {
    const trip = await startTrip();
    const item = await milk();
    await addLine(trip.id, item.id);
    const line = await addLine(trip.id, item.id, 3.25);
    await tripItemRepo.remove(line.id);

    await tripRepo.delete(trip.id);

    expect(await db.priceHistory.count()).toBe(0);
  });

  it("removes the price a photo answer wrote on a line removed since", async () => {
    const trip = await startTrip();
    const lookup = await lookups.create({ barcode: "0044", tripId: trip.id, photos: [photo()] });
    await lookups.applyAnswer(lookup.id, answer);
    const [line] = await db.tripItems.toArray();
    await tripItemRepo.remove(line.id);
    expect(await db.priceHistory.count()).toBe(1);

    await tripRepo.delete(trip.id);

    expect(await db.priceHistory.count()).toBe(0);
  });

  it("removes a price-tag answer's price, with a line removed since or with none", async () => {
    const trip = await startTrip();
    const item = await milk();
    const ask = () =>
      lookups.create({ barcode: "1", tripId: trip.id, photos: [photo()], mode: "price-only", itemId: item.id });
    const line = await addLine(trip.id, item.id);
    await lookups.applyAnswer((await ask()).id, answer);
    await tripItemRepo.remove(line.id);
    await lookups.applyAnswer((await ask()).id, { ...answer, price: 5.25 });
    expect((await db.priceHistory.toArray()).some((r) => r.tripItemId === "")).toBe(true);

    await tripRepo.delete(trip.id);

    expect(await db.priceHistory.count()).toBe(0);
  });

  it("removes the price a receipt wrote on a line removed since", async () => {
    const trip = await startTrip();
    const item = await milk();
    const line = await addLine(trip.id, item.id);
    await db.priceHistory.clear();
    await applyReceiptAnswer(trip.id, {
      store: null,
      date: null,
      subtotal: null,
      tax: null,
      lines: [{ tripItemId: null, text: "MILK", price: 3.79, quantity: 1, weightLbs: null, confidence: "high" }],
      total: 3.79,
      unreadable: null,
    });
    await matchReceiptLine(trip.id, 0, line.id);
    expect(await db.priceHistory.count()).toBe(1);
    await tripItemRepo.remove(line.id);

    await tripRepo.delete(trip.id);

    expect(await db.priceHistory.count()).toBe(0);
  });

  const file = JSON.stringify({
    type: "trip-import",
    version: 1,
    store: { name: "Corner Shop" },
    trip: { startedAt: "2026-03-01T12:00:00Z" },
    items: [
      { name: "Eggs", currentPrice: 2, unitType: "each" },
      { name: "Bread", currentPrice: 4, unitType: "each" },
    ],
    tripItems: [
      { itemIndex: 0, price: 2, quantity: 1 },
      { itemIndex: 1, price: 4, quantity: 1 },
    ],
  });

  it("leaves no price of a trip file imported as a new trip, one line removed first", async () => {
    const { tripId } = await importTripFromAI(file);
    const [line] = await db.tripItems.toArray();
    await tripItemRepo.remove(line.id);
    expect(await db.priceHistory.count()).toBe(2);

    await tripRepo.delete(tripId);

    expect(await db.priceHistory.count()).toBe(0);
  });

  it("leaves no price of a trip file imported over a trip, one line removed first", async () => {
    const trip = await startTrip();
    await reimportTripFromAI(trip.id, file);
    const [line] = await db.tripItems.toArray();
    await tripItemRepo.remove(line.id);
    expect(await db.priceHistory.count()).toBe(2);

    await tripRepo.delete(trip.id);

    expect(await db.priceHistory.count()).toBe(0);
  });

  it.each([
    ["a full backup", exportAllData, importAllData],
    ["a trips file", exportTripsData, importTripsData],
  ])("leaves no price of a trip read back from %s, its line removed first", async (_name, write, read) => {
    const trip = await startTrip();
    const line = await addLine(trip.id, (await milk()).id);
    await tripItemRepo.remove(line.id);
    const file = await write();
    await Promise.all(db.tables.map((table) => table.clear()));
    await read(file);
    expect(await db.priceHistory.count()).toBe(1);

    await tripRepo.delete(trip.id);

    expect(await db.priceHistory.count()).toBe(0);
  });

  it("keeps a price saved before rows carried the trip, when its line is gone", async () => {
    const trip = await startTrip();
    await db.priceHistory.add({ id: "old", itemId: "i1", storeId: "s1", tripItemId: "gone", price: 3, recordedAt: 1 });

    await tripRepo.delete(trip.id);

    expect(await db.priceHistory.get("old")).toBeDefined();
  });
});
