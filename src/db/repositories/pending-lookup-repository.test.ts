// jsdom's Blob does not survive fake-indexeddb's structured clone; Node's does.
import { Blob } from "node:buffer";
import { db } from "@/db/database";
import { PendingLookupRepository } from "./pending-lookup-repository";
import { TripRepository } from "./trip-repository";
import { TripItemRepository } from "./trip-item-repository";
import { ItemRepository } from "./item-repository";

const lookups = new PendingLookupRepository();
const tripRepo = new TripRepository();
const tripItemRepo = new TripItemRepository();
const itemRepo = new ItemRepository();

async function startTrip() {
  const now = Date.now();
  await db.stores.put({ id: "s1", name: "Shop", createdAt: now, updatedAt: now });
  return tripRepo.create({ storeId: "s1", startedAt: now });
}

describe("PendingLookupRepository", () => {
  it("round-trips a pending lookup with its photos", async () => {
    const trip = await startTrip();
    const photo = new Blob(["front of the box"], { type: "image/jpeg" }) as unknown as globalThis.Blob;

    const created = await lookups.create({
      barcode: "0044",
      tripId: trip.id,
      photos: [photo],
    });

    const read = await lookups.getById(created.id);
    expect(read).toBeDefined();
    expect(read?.barcode).toBe("0044");
    expect(read?.tripId).toBe(trip.id);
    expect(read?.status).toBe("waiting-to-send");
    expect(read?.itemId).toBe(created.itemId);
    expect(typeof read?.createdAt).toBe("number");
    expect(read?.photos).toHaveLength(1);
    expect(read?.photos[0].type).toBe("image/jpeg");
    expect(read?.photos[0].size).toBe(photo.size);
    expect(await read?.photos[0].text()).toBe("front of the box");
  });

  it("puts a pending line in the trip that adds nothing to the subtotal", async () => {
    const trip = await startTrip();
    const milk = await itemRepo.create({
      barcode: "1",
      name: "Milk",
      currentPrice: 3,
      unitType: "each",
    });
    await tripItemRepo.addToTrip({
      tripId: trip.id,
      itemId: milk.id,
      price: 3,
      quantity: 2,
      onSale: false,
    });

    const lookup = await lookups.create({
      barcode: "0044",
      tripId: trip.id,
      photos: [],
    });

    const lines = await tripItemRepo.getByTrip(trip.id);
    const pending = lines.find((l) => l.pending);
    expect(pending?.itemId).toBe(lookup.itemId);
    expect((await tripRepo.getById(trip.id))?.scannedSubtotal).toBe(6);
  });

  it("fill by hand marks the lookup applied and turns the line into an ordinary one", async () => {
    const trip = await startTrip();
    const lookup = await lookups.create({
      barcode: "0044",
      tripId: trip.id,
      photos: [new Blob(["x"]) as unknown as globalThis.Blob],
    });
    const item = await itemRepo.create({
      barcode: "0044",
      name: "Oat Bars",
      currentPrice: 4.25,
      unitType: "each",
    });

    await lookups.fillByHand(lookup.id, item);

    expect((await lookups.getById(lookup.id))?.status).toBe("applied");
    const lines = await tripItemRepo.getByTrip(trip.id);
    expect(lines).toHaveLength(1);
    expect(lines[0].pending).toBeUndefined();
    expect(lines[0].itemId).toBe(item.id);
    expect(lines[0].lineTotal).toBe(4.25);
    expect((await tripRepo.getById(trip.id))?.scannedSubtotal).toBe(4.25);
  });

  it("discard removes the lookup and its pending line", async () => {
    const trip = await startTrip();
    const lookup = await lookups.create({
      barcode: "0044",
      tripId: trip.id,
      photos: [],
    });

    await lookups.discard(lookup.id);

    expect(await lookups.getById(lookup.id)).toBeUndefined();
    expect(await tripItemRepo.getByTrip(trip.id)).toHaveLength(0);
  });

  it("restoreDiscarded puts back what discard returned: the lookup with its photos and its line", async () => {
    const trip = await startTrip();
    const lookup = await lookups.create({
      barcode: "0044",
      tripId: trip.id,
      photos: [new Blob(["photo"], { type: "image/jpeg" }) as unknown as globalThis.Blob],
    });
    const line = (await tripItemRepo.getByTrip(trip.id))[0];
    await tripItemRepo.update(line.id, { quantity: 3 });

    const discarded = await lookups.discard(lookup.id);
    expect(discarded?.lookup.id).toBe(lookup.id);
    expect(await lookups.discard(lookup.id)).toBeUndefined();

    await lookups.restoreDiscarded(discarded!);

    expect((await lookups.getById(lookup.id))?.photos).toHaveLength(1);
    const lines = await tripItemRepo.getByTrip(trip.id);
    expect(lines).toHaveLength(1);
    expect(lines[0].id).toBe(line.id);
    expect(lines[0].quantity).toBe(3);
  });

  it("a pending line that has been given a price counts toward the total", async () => {
    const trip = await startTrip();
    const lookup = await lookups.create({
      barcode: "0044",
      tripId: trip.id,
      photos: [],
    });
    const line = (await tripItemRepo.getByTrip(trip.id))[0];

    await tripItemRepo.update(line.id, { price: 2 });

    expect(lookup.id).toBeDefined();
    expect((await tripRepo.getById(trip.id))?.scannedSubtotal).toBe(2);
  });
  describe("quantity of a pending line", () => {
    it("setQuantity saves the quantity on the pending line at once", async () => {
      const trip = await startTrip();
      const lookup = await lookups.create({ barcode: "0044", tripId: trip.id, photos: [] });

      await lookups.setQuantity(lookup.id, 3);

      const line = (await tripItemRepo.getByTrip(trip.id)).find((l) => l.pending);
      expect(line?.quantity).toBe(3);
      expect(line?.itemId).toBe(lookup.itemId);
    });

    it("never goes below 1", async () => {
      const trip = await startTrip();
      const lookup = await lookups.create({ barcode: "0044", tripId: trip.id, photos: [] });

      await lookups.setQuantity(lookup.id, 0);

      const line = (await tripItemRepo.getByTrip(trip.id)).find((l) => l.pending);
      expect(line?.quantity).toBe(1);
    });

    it("does nothing for an unknown lookup", async () => {
      await expect(lookups.setQuantity("nope", 2)).resolves.toBeUndefined();
    });

    it("the item the factory fills in keeps that quantity and counts price x quantity", async () => {
      const trip = await startTrip();
      const lookup = await lookups.create({ barcode: "0044", tripId: trip.id, photos: [] });
      await lookups.setQuantity(lookup.id, 2);

      await lookups.applyAnswer(lookup.id, {
        name: "Oat Bars",
        unitType: "each",
        category: "other",
        price: 4.25,
        confidence: "high",
      });

      const lines = await tripItemRepo.getByTrip(trip.id);
      expect(lines).toHaveLength(1);
      expect(lines[0].pending).toBeUndefined();
      expect(lines[0].quantity).toBe(2);
      expect(lines[0].lineTotal).toBe(8.5);
      expect((await tripRepo.getById(trip.id))?.scannedSubtotal).toBe(8.5);
    });

    it("fill by hand starts from that quantity", async () => {
      const trip = await startTrip();
      const lookup = await lookups.create({ barcode: "0777", tripId: trip.id, photos: [] });
      await lookups.setQuantity(lookup.id, 3);
      const item = await itemRepo.create({
        barcode: "0777",
        name: "Oat Bars",
        currentPrice: 2,
        unitType: "each",
      });

      await lookups.fillByHand(lookup.id, item);

      const lines = await tripItemRepo.getByTrip(trip.id);
      expect(lines).toHaveLength(1);
      expect(lines[0].quantity).toBe(3);
      expect(lines[0].lineTotal).toBe(6);
    });

    it("the quantity survives a reload (it is in the database)", async () => {
      const trip = await startTrip();
      const lookup = await lookups.create({ barcode: "0044", tripId: trip.id, photos: [] });
      await lookups.setQuantity(lookup.id, 4);

      const fresh = new TripItemRepository();
      expect((await fresh.getByTrip(trip.id))[0].quantity).toBe(4);
    });
  });
  describe("weight read from a per-pound label", () => {
    beforeEach(async () => {
      // the db singleton outlives the per-test IDBFactory, so start each test empty
      await Promise.all(db.tables.map((table) => table.clear()));
    });

    const chicken = {
      name: "Fresh Boneless Skinless Chicken Thighs",
      unitType: "per_lb" as const,
      category: "Meat & Seafood",
      price: 4.99,
      weightLbs: 2.03,
      size: "2.03 lb",
      confidence: "high" as const,
    };

    it("applyAnswer sets the line's weightLbs so the total is price x weight", async () => {
      const trip = await startTrip();
      const lookup = await lookups.create({ barcode: "0055", tripId: trip.id, photos: [] });

      await lookups.applyAnswer(lookup.id, chicken);

      const lines = await tripItemRepo.getByTrip(trip.id);
      expect(lines).toHaveLength(1);
      expect(lines[0].weightLbs).toBe(2.03);
      expect(lines[0].price).toBe(4.99);
      expect(lines[0].lineTotal).toBeCloseTo(10.13, 2);
      expect((await tripRepo.getById(trip.id))?.scannedSubtotal).toBeCloseTo(10.13, 2);
    });

    it("a per_lb answer without a weight leaves the line as price x quantity", async () => {
      const trip = await startTrip();
      const lookup = await lookups.create({ barcode: "0055", tripId: trip.id, photos: [] });
      await lookups.setQuantity(lookup.id, 2);

      await lookups.applyAnswer(lookup.id, { ...chicken, weightLbs: undefined });

      const [line] = await tripItemRepo.getByTrip(trip.id);
      expect(line.weightLbs).toBeUndefined();
      expect(line.lineTotal).toBeCloseTo(9.98, 2);
    });

    it("ignores a weight on an each item", async () => {
      const trip = await startTrip();
      const lookup = await lookups.create({ barcode: "0055", tripId: trip.id, photos: [] });

      await lookups.applyAnswer(lookup.id, { ...chicken, unitType: "each" });

      const [line] = await tripItemRepo.getByTrip(trip.id);
      expect(line.weightLbs).toBeUndefined();
      expect(line.lineTotal).toBe(4.99);
    });

    it("a price-only answer with a weight sets the weight on the item's per_lb line", async () => {
      const trip = await startTrip();
      const thighs = await itemRepo.create({
        barcode: "0055",
        name: "Chicken Thighs",
        currentPrice: 3.99,
        unitType: "per_lb",
      });
      await tripItemRepo.addToTrip({
        tripId: trip.id,
        itemId: thighs.id,
        price: 3.99,
        quantity: 1,
        onSale: false,
      });
      const lookup = await lookups.create({
        barcode: "0055",
        tripId: trip.id,
        photos: [],
        mode: "price-only",
        itemId: thighs.id,
      });

      await lookups.applyAnswer(lookup.id, chicken);

      const [line] = await tripItemRepo.getByTrip(trip.id);
      expect(line.price).toBe(4.99);
      expect(line.weightLbs).toBe(2.03);
      expect(line.lineTotal).toBeCloseTo(10.13, 2);
    });

    it("a price-only answer with a weight leaves an each item's line alone", async () => {
      const trip = await startTrip();
      const milk = await itemRepo.create({
        barcode: "0055",
        name: "Milk",
        currentPrice: 3,
        unitType: "each",
      });
      await tripItemRepo.addToTrip({
        tripId: trip.id,
        itemId: milk.id,
        price: 3,
        quantity: 2,
        onSale: false,
      });
      const lookup = await lookups.create({
        barcode: "0055",
        tripId: trip.id,
        photos: [],
        mode: "price-only",
        itemId: milk.id,
      });

      await lookups.applyAnswer(lookup.id, chicken);

      const [line] = await tripItemRepo.getByTrip(trip.id);
      expect(line.weightLbs).toBeUndefined();
      expect(line.lineTotal).toBe(9.98);
    });
  });

  describe("a best guess when the tag gave no price", () => {
    beforeEach(async () => {
      await Promise.all(db.tables.map((table) => table.clear()));
    });

    const noTag = {
      name: "Oat Bars",
      category: "Snacks & Candy",
      unitType: "each" as const,
      price: null,
      confidence: "medium" as const,
    };

    it("fills the line with the factory's estimate, marked as a guess, and counts it", async () => {
      const trip = await startTrip();
      const lookup = await lookups.create({ barcode: "0066", tripId: trip.id, photos: [] });

      await lookups.applyAnswer(lookup.id, {
        ...noTag,
        estimatedPrice: 3.49,
        estimateNote: "Typical price for a box of granola bars.",
      });

      const [line] = await tripItemRepo.getByTrip(trip.id);
      expect(line.pending).toBeUndefined();
      expect(line.price).toBe(3.49);
      expect(line.lineTotal).toBe(3.49);
      expect(line.guess).toEqual({ basis: "Typical price for a box of granola bars." });
      expect(line.priceFlag).toBeUndefined();
      expect((await tripRepo.getById(trip.id))?.scannedSubtotal).toBe(3.49);
    });

    it("leaves the item's stored price alone and writes no price history", async () => {
      const trip = await startTrip();
      const lookup = await lookups.create({ barcode: "0066", tripId: trip.id, photos: [] });

      await lookups.applyAnswer(lookup.id, { ...noTag, estimatedPrice: 3.49 });

      const item = await db.items.where("barcode").equals("0066").first();
      expect(item?.currentPrice).toBe(0);
      expect(await db.priceHistory.count()).toBe(0);
    });

    it("prefers the item's past price to the factory's estimate", async () => {
      const trip = await startTrip();
      await itemRepo.create({
        barcode: "0066",
        name: "Oat Bars",
        currentPrice: 4.19,
        unitType: "each",
      });
      const lookup = await lookups.create({ barcode: "0066", tripId: trip.id, photos: [] });

      await lookups.applyAnswer(lookup.id, { ...noTag, estimatedPrice: 3.49 });

      const [line] = await tripItemRepo.getByTrip(trip.id);
      expect(line.price).toBe(4.19);
      expect(line.guess?.basis).toMatch(/last price/i);
      expect((await db.items.where("barcode").equals("0066").first())?.currentPrice).toBe(4.19);
    });

    it("prefers the item's last price at this store to its current price", async () => {
      const trip = await startTrip();
      const item = await itemRepo.create({
        barcode: "0066",
        name: "Oat Bars",
        currentPrice: 4.19,
        unitType: "each",
      });
      await db.priceHistory.put({
        id: "h1",
        itemId: item.id,
        storeId: "s1",
        tripItemId: "old",
        price: 3.99,
        recordedAt: 1000,
      });
      await db.priceHistory.put({
        id: "h2",
        itemId: item.id,
        storeId: "other",
        tripItemId: "old2",
        price: 5.5,
        recordedAt: 2000,
      });
      const lookup = await lookups.create({ barcode: "0066", tripId: trip.id, photos: [] });

      await lookups.applyAnswer(lookup.id, { ...noTag, estimatedPrice: 3.49 });

      const [line] = await tripItemRepo.getByTrip(trip.id);
      expect(line.price).toBe(3.99);
      expect(line.guess?.basis).toMatch(/Shop/);
    });

    it("keeps 'Add price' when there is no past price and no estimate", async () => {
      const trip = await startTrip();
      const lookup = await lookups.create({ barcode: "0066", tripId: trip.id, photos: [] });

      await lookups.applyAnswer(lookup.id, noTag);

      const [line] = await tripItemRepo.getByTrip(trip.id);
      expect(line.price).toBe(0);
      expect(line.guess).toBeUndefined();
      expect(line.priceFlag).toBe("add");
    });

    it("a known item stored at $0.00 gets its last price here as a Guess, and the total counts it", async () => {
      const trip = await startTrip();
      const item = await itemRepo.create({
        barcode: "0077",
        name: "Oat Bars",
        currentPrice: 0,
        unitType: "each",
      });
      await db.priceHistory.put({
        id: "h1",
        itemId: item.id,
        storeId: "s1",
        tripItemId: "old",
        price: 2.79,
        recordedAt: 1000,
      });
      const lookup = await lookups.create({ barcode: "0077", tripId: trip.id, photos: [] });

      await lookups.applyAnswer(lookup.id, { ...noTag, price: null });

      const [line] = await tripItemRepo.getByTrip(trip.id);
      expect(line.price).toBe(2.79);
      expect(line.guess?.basis).toMatch(/last price here/i);
      expect(line.priceFlag).toBeUndefined();
      expect((await db.trips.get(trip.id))?.scannedSubtotal).toBeCloseTo(2.79, 2);
    });

    it("a tag price beats any guess and is not marked", async () => {
      const trip = await startTrip();
      const lookup = await lookups.create({ barcode: "0066", tripId: trip.id, photos: [] });

      await lookups.applyAnswer(lookup.id, { ...noTag, price: 4.25, estimatedPrice: 3.49 });

      const [line] = await tripItemRepo.getByTrip(trip.id);
      expect(line.price).toBe(4.25);
      expect(line.guess).toBeUndefined();
      expect(line.priceFlag).toBe("check");
    });

    it("a tag price of 0 means unknown: the line gets the best guess, not $0.00", async () => {
      const trip = await startTrip();
      const lookup = await lookups.create({ barcode: "0066", tripId: trip.id, photos: [] });

      await lookups.applyAnswer(lookup.id, { ...noTag, price: 0, estimatedPrice: 3.49 });

      const [line] = await tripItemRepo.getByTrip(trip.id);
      expect(line.price).toBe(3.49);
      expect(line.guess).toBeDefined();
      expect(line.priceFlag).toBeUndefined();
      expect(await db.priceHistory.count()).toBe(0);
    });

    it("a tag price of 0 with no guess to be had is flagged 'Add price'", async () => {
      const trip = await startTrip();
      const lookup = await lookups.create({ barcode: "0066", tripId: trip.id, photos: [] });

      await lookups.applyAnswer(lookup.id, { ...noTag, price: 0 });

      const [line] = await tripItemRepo.getByTrip(trip.id);
      expect(line.price).toBe(0);
      expect(line.guess).toBeUndefined();
      expect(line.priceFlag).toBe("add");
      expect(await db.priceHistory.count()).toBe(0);
    });

    it("a price-only answer of 0 changes no price and remembers that none was read", async () => {
      const trip = await startTrip();
      const item = await itemRepo.create({
        barcode: "0066",
        name: "Oat Bars",
        currentPrice: 4.19,
        unitType: "each",
      });
      const lookup = await lookups.create({
        barcode: "0066",
        tripId: trip.id,
        photos: [],
        mode: "price-only",
        itemId: item.id,
      });

      await lookups.applyAnswer(lookup.id, { ...noTag, price: 0 });

      expect((await db.items.get(item.id))?.currentPrice).toBe(4.19);
      expect(await db.priceHistory.count()).toBe(0);
      expect((await db.pendingLookups.get(lookup.id))?.noPrice).toBe(true);
    });

    it("a price of 0 typed by hand is kept as 0 and not marked as a guess", async () => {
      const trip = await startTrip();
      const lookup = await lookups.create({ barcode: "0066", tripId: trip.id, photos: [] });
      await lookups.applyAnswer(lookup.id, { ...noTag, estimatedPrice: 3.49 });
      const [line] = await tripItemRepo.getByTrip(trip.id);

      await tripItemRepo.update(line.id, { price: 0 });

      const saved = await db.tripItems.get(line.id);
      expect(saved?.price).toBe(0);
      expect(saved?.guess).toBeUndefined();
    });

    it("a hand edit of the price clears the mark; a quantity edit keeps it", async () => {
      const trip = await startTrip();
      const lookup = await lookups.create({ barcode: "0066", tripId: trip.id, photos: [] });
      await lookups.applyAnswer(lookup.id, { ...noTag, estimatedPrice: 3.49 });
      const [line] = await tripItemRepo.getByTrip(trip.id);

      await tripItemRepo.update(line.id, { quantity: 2 });
      expect((await db.tripItems.get(line.id))?.guess).toBeDefined();

      await tripItemRepo.update(line.id, { price: 3.75 });
      const saved = await db.tripItems.get(line.id);
      expect(saved?.guess).toBeUndefined();
      expect(saved?.price).toBe(3.75);
      expect((await db.items.where("barcode").equals("0066").first())?.currentPrice).toBe(0);
    });
  });
});

describe("a lookup answered after its trip ended", () => {
  const DAY = 24 * 60 * 60_000;
  const tag = {
    name: "Oat Bars",
    price: 2.5,
    unitType: "each" as const,
    category: "snacks" as const,
    confidence: "high" as const,
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await Promise.all(db.tables.map((table) => table.clear()));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function entries(itemId: string, price: number) {
    const all = await db.priceHistory.where("itemId").equals(itemId).toArray();
    return all.filter((e) => e.price === price).map((e) => e.recordedAt);
  }

  it("price only: the item keeps a newer price, and the entry is dated at the trip's end", async () => {
    const today = Date.now();
    vi.setSystemTime(today - 7 * DAY);
    const trip = await startTrip();
    const item = await itemRepo.create({ barcode: "0044", name: "Oat Bars", currentPrice: 2, unitType: "each" });
    await tripItemRepo.addToTrip({ tripId: trip.id, itemId: item.id, price: 2, quantity: 1, onSale: false });
    const lookup = await lookups.create({
      barcode: "0044",
      tripId: trip.id,
      itemId: item.id,
      mode: "price-only",
      photos: [],
    });
    await tripRepo.complete(trip.id);
    const endedAt = Date.now();
    vi.setSystemTime(today);
    await db.priceHistory.add({
      id: "newer",
      itemId: item.id,
      storeId: "s1",
      tripItemId: "other",
      price: 4,
      recordedAt: endedAt + DAY,
    });
    await itemRepo.update(item.id, { currentPrice: 4 });

    await lookups.applyAnswer(lookup.id, tag);

    expect((await db.items.get(item.id))?.currentPrice).toBe(4);
    expect((await tripItemRepo.getByTrip(trip.id))[0].price).toBe(2.5);
    expect(await entries(item.id, 2.5)).toEqual([endedAt]);
  });

  it("price only: the item takes the price when nothing priced it since", async () => {
    const trip = await startTrip();
    const item = await itemRepo.create({ barcode: "0044", name: "Oat Bars", currentPrice: 2, unitType: "each" });
    const lookup = await lookups.create({
      barcode: "0044",
      tripId: trip.id,
      itemId: item.id,
      mode: "price-only",
      photos: [],
    });
    await tripRepo.complete(trip.id);
    vi.setSystemTime(Date.now() + DAY);

    await lookups.applyAnswer(lookup.id, tag);

    expect((await db.items.get(item.id))?.currentPrice).toBe(2.5);
  });

  it("full lookup: the entry is dated at the trip's end", async () => {
    const trip = await startTrip();
    const lookup = await lookups.create({ barcode: "0044", tripId: trip.id, photos: [] });
    await tripRepo.complete(trip.id);
    const endedAt = Date.now();
    vi.setSystemTime(endedAt + DAY);

    await lookups.applyAnswer(lookup.id, tag);

    const item = (await db.items.where("barcode").equals("0044").first())!;
    expect(await entries(item.id, 2.5)).toEqual([endedAt]);
  });

  it("filled by hand: the entry is dated at the trip's end", async () => {
    const trip = await startTrip();
    const lookup = await lookups.create({ barcode: "0044", tripId: trip.id, photos: [] });
    await tripRepo.complete(trip.id);
    const endedAt = Date.now();
    vi.setSystemTime(endedAt + DAY);
    const item = await itemRepo.create({ barcode: "0044", name: "Oat Bars", currentPrice: 4, unitType: "each" });

    await lookups.fillByHand(lookup.id, item);

    expect(await entries(item.id, 4)).toEqual([endedAt]);
  });
});

describe("an answer that ends after its lookup is gone", () => {
  it("puts nothing back when the lookups are cleared between reading the lookup and filling it", async () => {
    const trip = await startTrip();
    const lookup = await lookups.create({ barcode: "0099", tripId: trip.id, photos: [] });
    const row = await lookups.getById(lookup.id);
    // the read answers with the row as Clear All Data clears the tables behind it
    vi.spyOn(db.pendingLookups, "get").mockImplementationOnce((async () => {
      await Promise.all([db.pendingLookups, db.items, db.tripItems, db.trips, db.priceHistory].map((table) => table.clear()));
      return row;
    }) as never);

    await lookups.applyAnswer(lookup.id, { name: "Oat Bars", unitType: "each", category: "other", price: 4.25, confidence: "high" });
    vi.restoreAllMocks();

    expect(await db.pendingLookups.count()).toBe(0);
    expect(await db.items.count()).toBe(0);
    expect(await db.priceHistory.count()).toBe(0);
  });
});
