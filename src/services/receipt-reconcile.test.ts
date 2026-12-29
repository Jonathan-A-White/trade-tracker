import Dexie from "dexie";
import { db } from "@/db/database";
import { ItemRepository } from "@/db/repositories/item-repository";
import { TripItemRepository } from "@/db/repositories/trip-item-repository";
import { TripRepository } from "@/db/repositories/trip-repository";
import type { ReceiptReconcileAnswer, ReceiptReconcileAnswerLine } from "@/contracts/types";
import type { GristAnswer } from "@/factory/mill";
import {
  addReceiptLineAsItem,
  applyReceiptAnswer,
  settleReceipt,
  matchLateReceiptLines,
  matchReceiptLine,
  buildReceiptRequest,
  reconcileReceipt,
} from "./receipt-reconcile";
import type { ReceiptClient } from "./receipt-reconcile";
import { pastPriceGuess } from "@/db/repositories/price-guess";

const itemRepo = new ItemRepository();
const tripRepo = new TripRepository();
const tripItemRepo = new TripItemRepository();

async function seedTrip() {
  const now = Date.now();
  await db.stores.put({ id: "s1", name: "Trader Joe's", createdAt: now, updatedAt: now });
  const trip = await tripRepo.create({ storeId: "s1", startedAt: now });
  return trip;
}

async function addLine(
  tripId: string,
  barcode: string,
  name: string,
  price: number,
  quantity: number,
  options: {
    unitType?: "each" | "per_lb";
    weightLbs?: number;
    onSale?: boolean;
    bottleDeposit?: number;
  } = {},
) {
  const item = await itemRepo.create({
    barcode,
    name,
    currentPrice: price,
    unitType: options.unitType ?? "each",
  });
  const line = await tripItemRepo.addToTrip({
    tripId,
    itemId: item.id,
    price,
    quantity,
    weightLbs: options.weightLbs,
    onSale: options.onSale ?? false,
    bottleDeposit: options.bottleDeposit,
  });
  return { item, line };
}

function receiptLine(
  tripItemId: string | null,
  price: number,
  extra: Partial<ReceiptReconcileAnswerLine> = {},
): ReceiptReconcileAnswerLine {
  return {
    text: "LINE",
    price,
    quantity: 1,
    weightLbs: null,
    tripItemId,
    confidence: "high",
    ...extra,
  };
}

function answer(
  lines: ReceiptReconcileAnswerLine[],
  total: number | null = null,
): ReceiptReconcileAnswer {
  return { store: "Trader Joe's", date: null, subtotal: null, tax: null, total, lines, unreadable: null };
}

async function addUnmatchedAsItems(tripId: string, count: number): Promise<boolean> {
  for (let i = 0; i < count; i++) {
    if (!(await addReceiptLineAsItem(tripId, 0))) return false;
  }
  return true;
}

describe("buildReceiptRequest", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
  });

  it("sends the trip's priced lines as compact rows, with the store's name", async () => {
    const trip = await seedTrip();
    const { line } = await addLine(trip.id, "0042", "Milk", 3.99, 2);

    const request = await buildReceiptRequest(trip.id);

    expect(request.store).toBe("Trader Joe's");
    expect(request.lines).toEqual([[line.id, "Milk", 3.99, 2, null]]);
  });

  it("leaves the barcode, unit type, sale flag and bottle deposit out of the request", async () => {
    const trip = await seedTrip();
    await addLine(trip.id, "0042-barcode", "Seltzer", 1.29, 1, { onSale: true, bottleDeposit: 0.05 });

    const request = await buildReceiptRequest(trip.id);
    const sent = JSON.stringify(request);

    expect(sent).not.toContain("0042-barcode");
    expect(sent).not.toMatch(/barcode|unitType|onSale|bottleDeposit/);
    expect(request.lines[0]).toHaveLength(5);
    expect(request.lines[0]).not.toContain(0.05);
    expect(request.lines[0]).not.toContain(true);
  });
});

describe("applyReceiptAnswer", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
  });

  it("writes nothing for a line whose price is unchanged", async () => {
    const trip = await seedTrip();
    const { item, line } = await addLine(trip.id, "0042", "Milk", 3.99, 1);
    const historyBefore = await db.priceHistory.count();
    const itemBefore = await db.items.get(item.id);

    const result = await applyReceiptAnswer(trip.id, answer([receiptLine(line.id, 3.99)]));

    expect(result.changes).toEqual([]);
    expect(await db.priceHistory.count()).toBe(historyBefore);
    expect(await db.items.get(item.id)).toEqual(itemBefore);
    expect((await db.tripItems.get(line.id))?.price).toBe(3.99);
  });

  it("updates the line, the item's current price and the price history, keeping the barcode", async () => {
    const trip = await seedTrip();
    const { item, line } = await addLine(trip.id, "0042", "Milk", 3.99, 1);

    const result = await applyReceiptAnswer(trip.id, answer([receiptLine(line.id, 4.29)], 4.55));

    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]).toMatchObject({ name: "Milk", oldPrice: 3.99, newPrice: 4.29 });
    expect(result.total).toBe(4.55);
    const saved = await db.tripItems.get(line.id);
    expect(saved?.price).toBe(4.29);
    expect(saved?.lineTotal).toBeCloseTo(4.29, 2);
    const savedItem = await db.items.get(item.id);
    expect(savedItem?.currentPrice).toBe(4.29);
    expect(savedItem?.barcode).toBe("0042");
    expect(savedItem?.name).toBe("Milk");
    const history = await db.priceHistory.where("itemId").equals(item.id).toArray();
    expect(history.some((entry) => entry.price === 4.29 && entry.tripItemId === line.id)).toBe(true);
  });

  it("a line at $0.00 takes the receipt's price, and the item's current price follows", async () => {
    const trip = await seedTrip();
    const item = await itemRepo.create({
      barcode: "0099",
      name: "Reduced Sodium Italian Dressing",
      currentPrice: 0,
      unitType: "each",
    });
    const line = await tripItemRepo.addToTrip({
      tripId: trip.id,
      itemId: item.id,
      price: 0,
      quantity: 1,
      onSale: false,
    });

    const result = await applyReceiptAnswer(trip.id, answer([receiptLine(line.id, 3.49)], 3.49));

    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]).toMatchObject({ oldPrice: 0, newPrice: 3.49 });
    const saved = await db.tripItems.get(line.id);
    expect(saved?.price).toBe(3.49);
    expect(saved?.lineTotal).toBeCloseTo(3.49, 2);
    expect(saved?.priceFlag).toBeUndefined();
    expect((await db.items.get(item.id))?.currentPrice).toBe(3.49);
    const history = await db.priceHistory.where("itemId").equals(item.id).toArray();
    expect(history.some((entry) => entry.price === 3.49 && entry.tripItemId === line.id)).toBe(true);
  });

  it("takes the receipt's price for the whole line and divides it by the count", async () => {
    const trip = await seedTrip();
    const banana = await addLine(trip.id, "0001", "Bananas", 0.19, 7);
    const deal = await addLine(trip.id, "0002", "Beans", 2.5, 4);

    const result = await applyReceiptAnswer(
      trip.id,
      answer([
        receiptLine(banana.line.id, 1.61, { quantity: 7 }),
        receiptLine(deal.line.id, 11.99, { quantity: 4 }),
      ]),
    );

    expect(result.changes).toHaveLength(2);
    const bananaLine = await db.tripItems.get(banana.line.id);
    expect(bananaLine?.price).toBe(0.23);
    expect(bananaLine?.quantity).toBe(7);
    expect((await db.items.get(banana.item.id))?.currentPrice).toBe(0.23);
    const dealLine = await db.tripItems.get(deal.line.id);
    expect(dealLine?.price).toBe(3);
    expect(dealLine?.quantity).toBe(4);
    expect((await db.items.get(deal.item.id))?.currentPrice).toBe(3);
  });

  it("takes the receipt's count for an each line", async () => {
    const trip = await seedTrip();
    const { line } = await addLine(trip.id, "0003", "Cucumber", 3.49, 2);

    await applyReceiptAnswer(trip.id, answer([receiptLine(line.id, 10.47, { quantity: 3 })]));

    const saved = await db.tripItems.get(line.id);
    expect(saved?.quantity).toBe(3);
    expect(saved?.price).toBe(3.49);
    expect(saved?.lineTotal).toBeCloseTo(10.47, 2);
  });

  it("gives a per_lb line the receipt's weight and a price per pound", async () => {
    const trip = await seedTrip();
    const { item, line } = await addLine(trip.id, "0004", "Shaved Steak", 10.12, 1, {
      unitType: "per_lb",
      weightLbs: 1.12,
    });

    const result = await applyReceiptAnswer(
      trip.id,
      answer([receiptLine(line.id, 12.0, { weightLbs: 1.5 })]),
    );

    expect(result.changes).toHaveLength(1);
    const saved = await db.tripItems.get(line.id);
    expect(saved?.weightLbs).toBe(1.5);
    expect(saved?.price).toBe(8);
    expect(saved?.lineTotal).toBeCloseTo(12, 2);
    expect((await db.items.get(item.id))?.currentPrice).toBe(8);
  });

  it("ignores a weight the receipt prints for an each line", async () => {
    const trip = await seedTrip();
    const { line } = await addLine(trip.id, "0005", "Bread", 3, 1);

    await applyReceiptAnswer(trip.id, answer([receiptLine(line.id, 3.5, { weightLbs: 1.2 })]));

    const saved = await db.tripItems.get(line.id);
    expect(saved?.weightLbs).toBeUndefined();
    expect(saved?.price).toBe(3.5);
  });

  it("replaces a guessed price with the receipt's, clears the mark and lists the change as a guess", async () => {
    const trip = await seedTrip();
    const { item, line } = await addLine(trip.id, "0006", "Oat Bars", 3.49, 1);
    await db.items.update(item.id, { currentPrice: 0 });
    await tripItemRepo.update(line.id, { guess: { basis: "Typical price." } });

    const result = await applyReceiptAnswer(trip.id, answer([receiptLine(line.id, 3.99)]));

    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]).toMatchObject({ oldPrice: 3.49, newPrice: 3.99, wasGuess: true });
    const saved = await db.tripItems.get(line.id);
    expect(saved?.price).toBe(3.99);
    expect(saved?.guess).toBeUndefined();
    expect((await db.items.get(item.id))?.currentPrice).toBe(3.99);
    expect((await db.trips.get(trip.id))?.receiptReconcile?.changes[0].wasGuess).toBe(true);
  });

  it("clears the mark when the receipt agrees with the guess", async () => {
    const trip = await seedTrip();
    const { item, line } = await addLine(trip.id, "0006", "Oat Bars", 3.49, 1);
    await db.items.update(item.id, { currentPrice: 0 });
    await tripItemRepo.update(line.id, { guess: { basis: "Typical price." } });

    const result = await applyReceiptAnswer(trip.id, answer([receiptLine(line.id, 3.49)]));

    expect(result.changes).toHaveLength(0);
    expect((await db.tripItems.get(line.id))?.guess).toBeUndefined();
    expect((await db.items.get(item.id))?.currentPrice).toBe(3.49);
  });

  it("lists receipt lines with no trip line as not matched and leaves the trip alone", async () => {
    const trip = await seedTrip();
    const { line } = await addLine(trip.id, "0042", "Milk", 3.99, 1);

    const result = await applyReceiptAnswer(
      trip.id,
      answer([receiptLine(null, 2.5, { text: "MYSTERY" }), receiptLine("not-a-line", 9)]),
    );

    expect(result.unmatched.map((entry) => entry.text)).toEqual(["MYSTERY", "LINE"]);
    expect(result.changes).toEqual([]);
    expect((await db.tripItems.get(line.id))?.price).toBe(3.99);
  });

  it("folds a second receipt line of the same product into the matched trip line's quantity", async () => {
    const trip = await seedTrip();
    const { line } = await addLine(trip.id, "0007", "Crustless peanut butter and strawberry", 3.79, 1);
    const printed = "CRUSTLESS SANDWICH PB &";

    const result = await applyReceiptAnswer(
      trip.id,
      answer([
        receiptLine(line.id, 3.79, { text: printed }),
        receiptLine(null, 3.79, { text: printed }),
      ]),
    );

    expect(result.unmatched).toEqual([]);
    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]).toMatchObject({ oldQuantity: 1, newQuantity: 2, newPrice: 3.79 });
    const saved = await db.tripItems.get(line.id);
    expect(saved?.quantity).toBe(2);
    expect(saved?.price).toBe(3.79);
    expect(saved?.lineTotal).toBeCloseTo(7.58, 2);
    expect(await db.tripItems.where("tripId").equals(trip.id).count()).toBe(1);
    const record = (await db.trips.get(trip.id))?.receiptReconcile;
    expect(record?.unmatched).toEqual([]);
    expect(record?.matchedTripItemIds).toEqual([line.id]);
  });

  it("folds a repeat the grind pointed at an already matched line too", async () => {
    const trip = await seedTrip();
    const { line } = await addLine(trip.id, "0007", "Crustless PBJ", 3.79, 1);

    const result = await applyReceiptAnswer(
      trip.id,
      answer([
        receiptLine(line.id, 3.79, { text: "Crustless Sandwich PB &" }),
        receiptLine(line.id, 3.79, { text: "CRUSTLESS SANDWICH PB &" }),
      ]),
    );

    expect(result.unmatched).toEqual([]);
    expect((await db.tripItems.get(line.id))?.quantity).toBe(2);
  });

  it("does not fold unmatched lines of other products or other unit prices into a matched line", async () => {
    const trip = await seedTrip();
    const { line } = await addLine(trip.id, "0007", "Crustless PBJ", 3.79, 1);

    const result = await applyReceiptAnswer(
      trip.id,
      answer([
        receiptLine(line.id, 3.79, { text: "CRUSTLESS SANDWICH PB &" }),
        receiptLine(null, 3.99, { text: "CRUSTLESS SANDWICH PB &" }),
        receiptLine(null, 3.79, { text: "ORG BNNA" }),
      ]),
    );

    expect(result.unmatched).toHaveLength(2);
    expect((await db.tripItems.get(line.id))?.quantity).toBe(1);
  });

  it("still leaves two different unmatched products at different prices as two lines to add", async () => {
    const trip = await seedTrip();
    const { line } = await addLine(trip.id, "0007", "Crustless PBJ", 3.79, 1);

    const result = await applyReceiptAnswer(
      trip.id,
      answer([
        receiptLine(line.id, 3.79, { text: "CRUSTLESS SANDWICH PB &" }),
        receiptLine(null, 2.49, { text: "ORG BNNA" }),
        receiptLine(null, 5.99, { text: "TJ MNDRN OR CHKN" }),
      ]),
    );

    expect(result.unmatched.map((entry) => entry.text)).toEqual(["ORG BNNA", "TJ MNDRN OR CHKN"]);
    expect(result.changes).toEqual([]);
    expect(await addUnmatchedAsItems(trip.id, 2)).toBe(true);
    expect(await db.tripItems.where("tripId").equals(trip.id).count()).toBe(3);
  });

  it("does not touch a line of another trip", async () => {
    const trip = await seedTrip();
    const other = await tripRepo.create({ storeId: "s1", startedAt: Date.now() });
    const { item, line } = await addLine(other.id, "0042", "Milk", 3.99, 1);

    const result = await applyReceiptAnswer(trip.id, answer([receiptLine(line.id, 9)]));

    expect(result.changes).toEqual([]);
    expect(result.unmatched).toHaveLength(1);
    expect((await db.tripItems.get(line.id))?.price).toBe(3.99);
    expect((await db.items.get(item.id))?.currentPrice).toBe(3.99);
  });

  it("gives a new trip the receipt's price when it scans a matched barcode", async () => {
    const trip = await seedTrip();
    const { line } = await addLine(trip.id, "0042", "Milk", 3.99, 1);
    await applyReceiptAnswer(trip.id, answer([receiptLine(line.id, 4.29)]));

    const next = await tripRepo.create({ storeId: "s1", startedAt: Date.now() + 1000 });
    const scanned = await itemRepo.findByBarcode("0042");
    expect(scanned?.currentPrice).toBe(4.29);
    const added = await tripItemRepo.addToTrip({
      tripId: next.id,
      itemId: scanned!.id,
      price: scanned!.currentPrice,
      quantity: 1,
      onSale: false,
    });
    expect(added.price).toBe(4.29);
    const history = await db.priceHistory.where("itemId").equals(scanned!.id).toArray();
    expect(history.map((entry) => entry.price)).toContain(4.29);
  });
});

describe("reconcileReceipt", () => {
  const request = { store: "Trader Joe's", lines: [] };
  const grind = { app: "trade-tracker", kind: "receipt-reconcile", v: "1.0" };

  function clientAnswering(record: GristAnswer): ReceiptClient {
    return {
      send: vi.fn(async () => "direct:tx1"),
      awaitAnswer: vi.fn(async () => record),
    };
  }

  it("sends the request and photos as the receipt-reconcile input and returns the checked answer", async () => {
    const client = clientAnswering({
      re: "direct:tx1",
      status: "answered",
      answer: answer([], 9.99),
      grind,
    });
    const photos = [{ bytes: new Uint8Array([1]), mime: "image/jpeg" }];

    const outcome = await reconcileReceipt(client, request, photos);

    expect(outcome).toMatchObject({ ok: true, answer: { total: 9.99 } });
    expect(client.send).toHaveBeenCalledWith(
      expect.objectContaining({ input: request, photos, clientId: expect.any(String) }),
    );
  });

  it("gives the reason of a refusal in words", async () => {
    const client = clientAnswering({ re: "x", status: "refused", reason: "Too dark.", grind });
    expect(await reconcileReceipt(client, request, [])).toEqual({
      ok: false,
      error: "The factory could not read the receipt: Too dark.",
    });
  });

  it("does not use an answer that is not in the schema's shape", async () => {
    const client = clientAnswering({ re: "x", status: "answered", answer: { total: "lots" }, grind });
    const outcome = await reconcileReceipt(client, request, []);
    expect(outcome.ok).toBe(false);
  });

  it("gives up with a plain sentence when the factory does not answer in time", async () => {
    const client: ReceiptClient = {
      send: vi.fn(async () => "direct:tx1"),
      awaitAnswer: (_txid, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
        ),
    };
    const outcome = await reconcileReceipt(client, request, [], { timeoutMs: 20 });
    expect(outcome).toMatchObject({ ok: false });
    expect(!outcome.ok && outcome.error).toContain("did not answer in time");
  });
});

describe("settleReceipt: trip lines filled in after the receipt was sent", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
  });

  /**
   * His 2026-10-30 trip: the receipt went out while most lines were still pending factory
   * lookups, which the request leaves out. The lookups then landed (a guessed price each), so the
   * grist could not have matched them and every one came back 'Not matched'.
   */
  async function sentWhileLookupsPending(lateLines: Array<[string, number]>) {
    const trip = await seedTrip();
    const bananas = await addLine(trip.id, "0001", "Bananas", 1.07, 1);
    const late: Record<string, { itemId: string; lineId: string }> = {};
    for (const [index, [name, price]] of lateLines.entries()) {
      const { item, line } = await addLine(trip.id, `10${index}`, name, price, 1);
      await tripItemRepo.update(line.id, { guess: { basis: "The factory's estimate." } });
      late[name] = { itemId: item.id, lineId: line.id };
    }
    await db.trips.update(trip.id, {
      receiptPending: {
        txid: "direct:tx1",
        sentAt: Date.now(),
        request: { store: "Trader Joe's", lines: [[bananas.line.id, "Bananas", 1.07, 1, null]] },
      },
    });
    return { trip, bananas, late };
  }

  function record(lines: ReceiptReconcileAnswerLine[]): GristAnswer {
    return { status: "answered", answer: answer(lines, 20), reason: null } as unknown as GristAnswer;
  }

  it("matches HOL VANILLA SUGAR to Trader Joe's Vanilla Sugar and replaces the guessed price", async () => {
    const { trip, bananas, late } = await sentWhileLookupsPending([
      ["Trader Joe's Vanilla Sugar", 2.99],
      ["Trader Joe's Maple & Brown Sugar Instant Oatmeal", 2.99],
    ]);

    await settleReceipt(
      trip.id,
      "direct:tx1",
      record([
        receiptLine(bananas.line.id, 1.07, { text: "BANANAS" }),
        receiptLine(null, 3.99, { text: "HOL VANILLA SUGAR" }),
      ]),
    );

    const kept = (await db.trips.get(trip.id))?.receiptReconcile;
    expect(kept?.unmatched).toHaveLength(0);
    const sugar = late["Trader Joe's Vanilla Sugar"];
    expect(kept?.matchedTripItemIds).toContain(sugar.lineId);
    const saved = await db.tripItems.get(sugar.lineId);
    expect(saved?.price).toBe(3.99);
    expect(saved?.guess).toBeUndefined();
    expect(kept?.changes.find((change) => change.tripItemId === sugar.lineId)).toMatchObject({
      oldPrice: 2.99,
      newPrice: 3.99,
      wasGuess: true,
    });
    // the other guessed line is untouched
    const oatmeal = late["Trader Joe's Maple & Brown Sugar Instant Oatmeal"];
    expect((await db.tripItems.get(oatmeal.lineId))?.price).toBe(2.99);
  });

  it("matches each Skyr flavour to its own line, with the receipt's count", async () => {
    const { trip, late } = await sentWhileLookupsPending([
      ["Trader Joe's Icelandic Style Skyr Lowfat Yogurt Cherry", 1.19],
      ["Trader Joe's Icelandic Style Skyr Lowfat Yogurt Vanilla", 1.19],
    ]);

    await settleReceipt(
      trip.id,
      "direct:tx1",
      record([
        receiptLine(null, 2.38, { text: "YOGURT SKYR CHERRY 5.3 O", quantity: 2 }),
        receiptLine(null, 2.38, { text: "YOGURT SKYR VANILLA 5.3", quantity: 2 }),
      ]),
    );

    const kept = (await db.trips.get(trip.id))?.receiptReconcile;
    expect(kept?.unmatched).toHaveLength(0);
    const cherry = late["Trader Joe's Icelandic Style Skyr Lowfat Yogurt Cherry"];
    const vanilla = late["Trader Joe's Icelandic Style Skyr Lowfat Yogurt Vanilla"];
    expect(kept?.matchedTripItemIds).toEqual(expect.arrayContaining([cherry.lineId, vanilla.lineId]));
    expect((await db.tripItems.get(cherry.lineId))?.quantity).toBe(2);
  });

  it("still asks when two late lines fit a receipt line equally (two Skyr yogurts)", async () => {
    const { trip, late } = await sentWhileLookupsPending([
      ["Trader Joe's Icelandic Style Skyr Lowfat Yogurt Cherry", 1.19],
      ["Trader Joe's Icelandic Style Skyr Lowfat Yogurt Vanilla", 1.19],
    ]);

    await settleReceipt(
      trip.id,
      "direct:tx1",
      record([receiptLine(null, 1.19, { text: "YOGURT SKYR 5.3 OZ" })]),
    );

    const kept = (await db.trips.get(trip.id))?.receiptReconcile;
    expect(kept?.unmatched.map((line) => line.text)).toEqual(["YOGURT SKYR 5.3 OZ"]);
    for (const { lineId } of Object.values(late)) {
      expect((await db.tripItems.get(lineId))?.price).toBe(1.19);
    }
  });

  it("does not match a line the grist saw and left unmatched", async () => {
    const { trip, bananas } = await sentWhileLookupsPending([]);
    const { line: seen } = await addLine(trip.id, "0777", "Organic Bananas Bunch", 1.5, 1);
    await db.trips.update(trip.id, {
      receiptPending: {
        txid: "direct:tx1",
        sentAt: Date.now(),
        request: {
          store: "Trader Joe's",
          lines: [
            [bananas.line.id, "Bananas", 1.07, 1, null],
            [seen.id, "Organic Bananas Bunch", 1.5, 1, null],
          ],
        },
      },
    });

    await settleReceipt(
      trip.id,
      "direct:tx1",
      record([receiptLine(null, 2.32, { text: "BANANA ORG EACH" })]),
    );

    expect((await db.trips.get(trip.id))?.receiptReconcile?.unmatched).toHaveLength(1);
  });
});

describe("matchLateReceiptLines", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
  });

  /** A receipt answered while two Skyr lines were pending; both are filled by the time it is asked. */
  async function answeredWithTwoFilled() {
    const trip = await seedTrip();
    const { line: cherry } = await addLine(
      trip.id,
      "201",
      "Trader Joe's Icelandic Style Skyr Lowfat Yogurt Cherry",
      1.19,
      1,
    );
    const { line: vanilla } = await addLine(
      trip.id,
      "202",
      "Trader Joe's Icelandic Style Skyr Lowfat Yogurt Vanilla",
      1.19,
      1,
    );
    await db.trips.update(trip.id, {
      receiptReconcile: {
        changes: [],
        unmatched: [receiptLine(null, 1.29, { text: "YOGURT SKYR 5.3 OZ" })],
        added: [],
        matchedTripItemIds: [],
        stillAtFactoryIds: [cherry.id, vanilla.id],
        total: 20,
        unreadable: null,
      },
    });
    return { trip, cherry, vanilla };
  }

  it("asks, and changes nothing, when two filled lines fit a receipt line equally", async () => {
    const { trip, cherry, vanilla } = await answeredWithTwoFilled();

    expect(await matchLateReceiptLines(trip.id)).toBe(0);

    expect((await db.trips.get(trip.id))?.receiptReconcile?.unmatched).toHaveLength(1);
    expect((await db.tripItems.get(cherry.id))?.price).toBe(1.19);
    expect((await db.tripItems.get(vanilla.id))?.price).toBe(1.19);
  });

  it("skips a line already matched, and one still pending", async () => {
    const { trip, cherry, vanilla } = await answeredWithTwoFilled();
    await db.trips.update(trip.id, (t) => {
      t.receiptReconcile!.matchedTripItemIds = [cherry.id];
    });
    await db.tripItems.update(vanilla.id, { pending: true });

    expect(await matchLateReceiptLines(trip.id)).toBe(0);
    expect((await db.tripItems.get(cherry.id))?.price).toBe(1.19);
  });

  it("does nothing for a receipt answered with no line at the factory", async () => {
    const trip = await seedTrip();
    await db.trips.update(trip.id, {
      receiptReconcile: {
        changes: [],
        unmatched: [receiptLine(null, 1)],
        added: [],
        matchedTripItemIds: [],
        total: null,
        unreadable: null,
      },
    });
    expect(await matchLateReceiptLines(trip.id)).toBe(0);
  });
});

describe("applyReceiptAnswer: lines still at the factory", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
  });

  it("records the trip lines still pending when the answer applied", async () => {
    const trip = await seedTrip();
    const { line: pendingLine } = await addLine(trip.id, "301", "Pending thing", 0, 1);
    await tripItemRepo.update(pendingLine.id, { pending: true });
    const { line: sent } = await addLine(trip.id, "302", "Milk", 3.99, 1);

    await applyReceiptAnswer(trip.id, answer([receiptLine(sent.id, 3.99)]), {
      sentLineIds: new Set([sent.id]),
    });

    expect((await db.trips.get(trip.id))?.receiptReconcile?.stillAtFactoryIds).toEqual([pendingLine.id]);
  });
});

describe("a line priced by 'Use an estimate'", () => {
  it("is replaced by the receipt's price like any guess, and the item takes the receipt's price", async () => {
    const trip = await seedTrip();
    const { item, line } = await addLine(trip.id, "0007", "Italian Dressing", 2.99, 1);
    const { PendingLookupRepository } = await import("@/db/repositories/pending-lookup-repository");
    const lookups = new PendingLookupRepository();
    const lookup = (await lookups.askForEstimate(line.id))!;
    await lookups.applyAnswer(lookup.id, {
      name: "Italian Dressing",
      category: "Condiments & Sauces",
      unitType: "each",
      price: null,
      estimatedPrice: 3.49,
      estimateNote: "Typical price.",
      confidence: "medium",
    });
    expect((await db.tripItems.get(line.id))?.guess).toBeDefined();
    expect((await db.items.get(item.id))?.currentPrice).toBe(2.99);

    const result = await applyReceiptAnswer(trip.id, answer([receiptLine(line.id, 3.99)]));

    expect(result.changes[0]).toMatchObject({ oldPrice: 3.49, newPrice: 3.99, wasGuess: true });
    const saved = await db.tripItems.get(line.id);
    expect(saved?.price).toBe(3.99);
    expect(saved?.guess).toBeUndefined();
    expect((await db.items.get(item.id))?.currentPrice).toBe(3.99);
  });
});

describe("a receipt line placed on an older trip keeps the newer price", () => {
  const DAY = 24 * 60 * 60_000;
  const NAME = "Trader Joe's Vanilla Sugar";

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await Promise.all(db.tables.map((table) => table.clear()));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A trip of three weeks ago with the item at 2.99, and one a week ago where he paid 4.99. */
  async function shoppedTwice() {
    const today = Date.now();
    vi.setSystemTime(today - 21 * DAY);
    const old = await seedTrip();
    const { item, line } = await addLine(old.id, "0042", NAME, 2.99, 1);
    await tripRepo.complete(old.id);

    vi.setSystemTime(today - 7 * DAY);
    const newer = await tripRepo.create({ storeId: "s1", startedAt: Date.now() });
    await tripItemRepo.addToTrip({
      tripId: newer.id,
      itemId: item.id,
      price: 4.99,
      quantity: 1,
      onSale: false,
    });
    await itemRepo.update(item.id, { currentPrice: 4.99 });
    await tripRepo.complete(newer.id);

    vi.setSystemTime(today);
    const oldEndedAt = (await db.trips.get(old.id))!.endedAt!;
    return { old, item, line, oldEndedAt, today };
  }

  /** The old trip's receipt is answered, and its one line is left over. */
  async function leftOver(tripId: string, lineId: string, price: number) {
    await db.trips.update(tripId, {
      receiptReconcile: {
        changes: [],
        unmatched: [receiptLine(null, price, { text: "HOL VANILLA SUGAR" })],
        added: [],
        matchedTripItemIds: [],
        stillAtFactoryIds: [lineId],
        total: null,
        unreadable: null,
      },
    });
  }

  async function entryAt(itemId: string, price: number) {
    const history = await db.priceHistory.where("itemId").equals(itemId).toArray();
    return history.filter((entry) => entry.price === price);
  }

  const ways = [
    ["by the late match", (tripId: string) => matchLateReceiptLines(tripId)],
    ["by hand", (tripId: string, lineId: string) => matchReceiptLine(tripId, 0, lineId)],
  ] as const;

  it.each(ways)("placed %s: the line takes the receipt's price, dated at the trip's end", async (_way, place) => {
    const { old, item, line, oldEndedAt } = await shoppedTwice();
    await leftOver(old.id, line.id, 3.29);

    await place(old.id, line.id);

    expect((await db.items.get(item.id))?.currentPrice).toBe(4.99);
    expect((await db.tripItems.get(line.id))?.price).toBe(3.29);
    expect((await entryAt(item.id, 3.29)).map((entry) => entry.recordedAt)).toEqual([oldEndedAt]);
    expect((await db.trips.get(old.id))?.receiptReconcile?.changes).toMatchObject([
      { oldPrice: 2.99, newPrice: 3.29 },
    ]);
  });

  it("clears a guess the receipt agrees with, and the item keeps the newer price", async () => {
    const { old, item, line } = await shoppedTwice();
    await db.tripItems.update(line.id, { guess: { basis: "The factory's estimate." } });

    await applyReceiptAnswer(old.id, answer([receiptLine(line.id, 2.99)]));

    expect((await db.tripItems.get(line.id))?.guess).toBeUndefined();
    expect((await db.items.get(item.id))?.currentPrice).toBe(4.99);
  });

  it("leaves the newer trip's price as the guess for the next trip", async () => {
    const { old, item, line } = await shoppedTwice();
    await leftOver(old.id, line.id, 3.29);

    await matchLateReceiptLines(old.id);

    const after = (await db.items.get(item.id))!;
    expect((await pastPriceGuess(after, "s1", "Trader Joe's"))?.price).toBe(4.99);
  });

  it("takes the receipt's price when a completed trip is the newest that priced the item", async () => {
    const today = Date.now();
    vi.setSystemTime(today - 7 * DAY);
    const trip = await seedTrip();
    const { item, line } = await addLine(trip.id, "0042", NAME, 2.99, 1);
    await tripRepo.complete(trip.id);
    const endedAt = (await db.trips.get(trip.id))!.endedAt!;
    // neither an earlier price, this line's own later one, nor a later $0.00 is a newer price
    const entry = { itemId: item.id, storeId: "s1", tripItemId: "other" };
    await db.priceHistory.bulkAdd([
      { ...entry, id: "earlier", price: 2.5, recordedAt: endedAt - DAY },
      { ...entry, id: "own", tripItemId: line.id, price: 2.99, recordedAt: endedAt + DAY },
      { ...entry, id: "unknown", price: 0, recordedAt: endedAt + DAY },
    ]);
    vi.setSystemTime(today);

    await applyReceiptAnswer(trip.id, answer([receiptLine(line.id, 3.29)]));

    expect((await db.items.get(item.id))?.currentPrice).toBe(3.29);
    expect((await entryAt(item.id, 3.29)).map((e) => e.recordedAt)).toEqual([endedAt]);
  });

  it("added as a new item on the old trip: its entry is dated at the trip's end", async () => {
    const { old, line, oldEndedAt } = await shoppedTwice();
    await leftOver(old.id, line.id, 3.29);

    await addReceiptLineAsItem(old.id, 0);

    const added = (await db.items.where("name").equals("HOL VANILLA SUGAR").first())!;
    expect((await entryAt(added.id, 3.29)).map((entry) => entry.recordedAt)).toEqual([oldEndedAt]);
  });

  it("takes the receipt's price for an open trip, dated now", async () => {
    const today = Date.now();
    const trip = await seedTrip();
    const { item, line } = await addLine(trip.id, "0042", NAME, 2.99, 1);
    await db.priceHistory.add({
      id: "later",
      itemId: item.id,
      storeId: "s1",
      tripItemId: "other",
      price: 4.99,
      recordedAt: today + DAY,
    });

    await applyReceiptAnswer(trip.id, answer([receiptLine(line.id, 3.29)]));

    expect((await db.items.get(item.id))?.currentPrice).toBe(3.29);
    expect((await entryAt(item.id, 3.29)).map((e) => e.recordedAt)).toEqual([today]);
  });
});

describe("reconcileReceipt: these places in plain words (mw-mr4xgrw.247)", () => {
  const logged = vi.fn();
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(logged);
  });
  afterEach(() => {
    logged.mockReset();
    vi.restoreAllMocks();
  });

  async function sendRefusedWith(err: unknown) {
    const client: ReceiptClient = { send: () => Promise.reject(err), awaitAnswer: () => Promise.reject(new Error("not reached")) };
    const outcome = await reconcileReceipt(client, { store: "Trader Joe's", lines: [] }, []);
    return outcome.ok ? null : outcome.error;
  }

  it.each([
    ["a database error", new Dexie.DatabaseClosedError("closed under us"), "The receipt could not be sent. Please try again."],
    ["a browser error", new DOMException("closed under us", "DataError"), "The receipt could not be sent. Please try again."],
    ["a TypeError", new TypeError("closed under us"), "The receipt could not be sent. Check the connection and try again."],
  ])("%s shows plain words", async (_, err, words) => {
    expect(await sendRefusedWith(err)).toBe(words);
    expect(logged).toHaveBeenCalledWith("Failed to send the receipt:", err);
  });

  it("a worded refusal still says why, and is logged", async () => {
    const err = new Error("The factory is locked.");
    expect(await sendRefusedWith(err)).toBe("The receipt could not be sent: The factory is locked.");
    expect(logged).toHaveBeenCalledWith("Failed to send the receipt:", err);
  });
});
