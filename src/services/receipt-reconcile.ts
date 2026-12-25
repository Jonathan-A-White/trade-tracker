import type { GristAnswer, Photo } from "@/factory/mill";
import { db } from "@/db/database";
import { TripItemRepository } from "@/db/repositories/trip-item-repository";
import { ItemRepository } from "@/db/repositories/item-repository";
import { newManualBarcode } from "@/services/trip-exchange-service";
import type {
  Item,
  ReceiptChange,
  ReceiptPending,
  ReceiptReconcileAnswer,
  ReceiptReconcileAnswerLine,
  ReceiptReconcileRequest,
  ReceiptReconcileRequestLine,
  Trip,
  TripItem,
} from "@/contracts/types";
import { parseReceiptAnswer } from "@/services/receipt-answer";
import { matchByName } from "@/core/receipt-name-match";

/** The grind the receipt reconcile runs: grinds/receipt-reconcile.json, version 2.0 of its input (the compact rows), 1.0 of its answer. */
export const RECEIPT_KIND = "receipt-reconcile";
export const RECEIPT_VERSION = "2.0";

/** How long the page waits for the factory's answer before it gives up and says so. */
export const RECEIPT_TIMEOUT_MS = 10 * 60_000;

const tripItemRepo = new TripItemRepository();
const itemRepo = new ItemRepository();

/** The two things a receipt reconcile needs of the mill; a fake in tests. */
export interface ReceiptClient {
  /**
   * How big the sealed record would be and the most one record may be, measured the way bsv-kit's
   * send measures it. A fake may leave it out, and nothing is measured then.
   */
  measure?(input: ReceiptReconcileRequest, photoCount: number): { bytes: number; cap: number };
  /** Uploads the photos and posts the grist; resolves with its txid. */
  send(call: {
    input: ReceiptReconcileRequest;
    photos: Photo[];
    clientId: string;
  }): Promise<string>;
  /** Polls until the mill's answer arrives; rejects with an AbortError when the signal aborts. */
  awaitAnswer(txid: string, signal: AbortSignal): Promise<GristAnswer>;
}

export type ReceiptReconcileOutcome =
  | { ok: true; answer: ReceiptReconcileAnswer }
  | { ok: false; error: string };

export type { ReceiptChange };

export interface ReceiptApplyResult {
  changes: ReceiptChange[];
  /** Receipt lines the factory could not (or was not sure to) match to a trip line. */
  unmatched: ReceiptReconcileAnswerLine[];
  total: number | null;
  unreadable: string | null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The trip's priced lines as the receipt-reconcile request sends them. */
export async function buildReceiptRequest(tripId: string): Promise<ReceiptReconcileRequest> {
  const trip = await db.trips.get(tripId);
  const store = trip ? await db.stores.get(trip.storeId) : undefined;
  const lines = (await tripItemRepo.getByTrip(tripId)).filter((line) => !line.pending);
  const items = await db.items.bulkGet(lines.map((line) => line.itemId));

  const requestLines: ReceiptReconcileRequestLine[] = [];
  lines.forEach((line, index) => {
    const item = items[index];
    if (!item) return;
    requestLines.push([line.id, item.name, line.price, line.quantity, line.weightLbs ?? null]);
  });
  return { store: store?.name ?? "", lines: requestLines };
}

/**
 * Null when the request fits one record; otherwise a plain sentence saying how many of the trip's
 * lines a receipt check can take, found by measuring the first lines until they just fit.
 */
function tooLargeSentence(
  client: ReceiptClient,
  request: ReceiptReconcileRequest,
  photoCount: number,
): string | null {
  if (!client.measure) return null;
  const fits = (count: number) => {
    const { bytes, cap } = client.measure!(
      { ...request, lines: request.lines.slice(0, count) },
      photoCount,
    );
    return bytes <= cap;
  };
  if (fits(request.lines.length)) return null;
  let low = 0;
  let high = request.lines.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return (
    `This trip has ${request.lines.length} lines, too many to check against a receipt at once. ` +
    `The factory can check ${low} lines. Take some lines off the trip, then send the receipt again.`
  );
}

function describeFailure(err: unknown): string {
  const message = err instanceof Error ? err.message.trim() : "";
  return message
    ? `The receipt could not be sent: ${message}`
    : "The receipt could not be sent. Check the connection and try again.";
}

/**
 * Sends the request and photos as one receipt-reconcile grist and waits for the
 * mill's answer, checked against the app's schema. Never throws: a refusal, a
 * failure, a network error, a timeout or an answer out of shape comes back as
 * a plain sentence, and nothing is written.
 */
export async function reconcileReceipt(
  client: ReceiptClient,
  request: ReceiptReconcileRequest,
  photos: Photo[],
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ReceiptReconcileOutcome> {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? RECEIPT_TIMEOUT_MS;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const relay = () => controller.abort();
  options.signal?.addEventListener("abort", relay);

  try {
    const tooLarge = tooLargeSentence(client, request, photos.length);
    if (tooLarge) return { ok: false, error: tooLarge };
    const txid = await client.send({ input: request, photos, clientId: crypto.randomUUID() });
    const record = await client.awaitAnswer(txid, controller.signal);
    if (record.status !== "answered") {
      const reason = record.reason?.trim();
      return {
        ok: false,
        error: reason
          ? `The factory could not read the receipt: ${reason}`
          : "The factory could not read the receipt.",
      };
    }
    const parsed = parseReceiptAnswer(record.answer, request);
    return parsed.ok ? { ok: true, answer: parsed.answer } : parsed;
  } catch (err) {
    if (timedOut) {
      return {
        ok: false,
        error:
          "The factory did not answer in time. Your trip is as it was; try again in a little while.",
      };
    }
    if (controller.signal.aborted) {
      return { ok: false, error: "Stopped waiting for the factory." };
    }
    return { ok: false, error: describeFailure(err) };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", relay);
  }
}

/**
 * The photos of the receipt last sent for each trip, kept in memory so 'Send again' needs no new
 * photos while the app stays open (after a restart he photographs the receipt again).
 */
const sentPhotos = new Map<string, Photo[]>();

export function lastSentReceiptPhotos(tripId: string): Photo[] {
  return sentPhotos.get(tripId) ?? [];
}

/** True once the factory has had RECEIPT_TIMEOUT_MS to answer a receipt and has not. */
export function receiptTimedOut(pending: ReceiptPending, now: number): boolean {
  return now - pending.sentAt >= RECEIPT_TIMEOUT_MS;
}

const MARK_NOT_SAVED =
  "The receipt was sent, but this phone could not save that it is waiting for the answer. Send it again.";

/**
 * Sends the request and photos as one receipt-reconcile grist and marks the trip as waiting for
 * its answer (txid and sent time, kept in the database). The answer is fetched and applied by the
 * receipt runner, whether or not any page is open. Never throws: a refusal, a network error or a
 * request too large comes back as a plain sentence, and the trip is not marked. The receipt has
 * gone once the post resolves, so a refused mark is written once more, and if it is refused again
 * the sentence says it was sent.
 */
export async function sendReceipt(
  client: ReceiptClient,
  tripId: string,
  photos: Photo[],
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const request = await buildReceiptRequest(tripId);
    const tooLarge = tooLargeSentence(client, request, photos.length);
    if (tooLarge) return { ok: false, error: tooLarge };
    const txid = await client.send({ input: request, photos, clientId: crypto.randomUUID() });
    sentPhotos.set(tripId, photos);
    const receiptPending: ReceiptPending = { txid, sentAt: Date.now(), request };
    const mark = () => db.trips.update(tripId, { receiptPending });
    try {
      await mark().catch(mark);
    } catch (err) {
      console.error("Failed to mark the trip as waiting for its receipt:", err);
      return { ok: false, error: MARK_NOT_SAVED };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: describeFailure(err) };
  }
}

/** Drops the pending mark (he chose to send again). */
export async function clearReceiptPending(tripId: string): Promise<void> {
  await db.trips.update(tripId, { receiptPending: undefined });
}

async function failPending(tripId: string, txid: string, error: string): Promise<void> {
  await db.transaction("rw", db.trips, async () => {
    const trip = await db.trips.get(tripId);
    if (trip?.receiptPending?.txid !== txid) return;
    await db.trips.update(tripId, { receiptPending: { ...trip.receiptPending, error } });
  });
}

/**
 * The factory's answer to the receipt the trip is waiting on (matched by txid; an answer to a
 * receipt since sent again is dropped): checked against what was sent and applied, which clears the
 * pending mark; or, when it was refused or is out of shape, the mark keeps a plain sentence saying
 * so and nothing else changes.
 */
export async function settleReceipt(
  tripId: string,
  txid: string,
  record: GristAnswer,
): Promise<void> {
  const pending = (await db.trips.get(tripId))?.receiptPending;
  if (!pending || pending.txid !== txid || pending.error) return;
  if (record.status !== "answered") {
    const reason = record.reason?.trim();
    await failPending(
      tripId,
      txid,
      reason
        ? `The factory could not read the receipt: ${reason}`
        : "The factory could not read the receipt.",
    );
    return;
  }
  const parsed = parseReceiptAnswer(record.answer, pending.request);
  if (!parsed.ok) {
    await failPending(tripId, txid, parsed.error);
    return;
  }
  try {
    await applyReceiptAnswer(tripId, parsed.answer, {
      sentLineIds: new Set(pending.request.lines.map((row) => row[0])),
    });
  } catch (err) {
    console.error("Failed to apply the receipt:", err);
    await failPending(
      tripId,
      txid,
      "The factory answered, but its answer could not be applied to your trip, so your trip is as it was. Please send the receipt again.",
    );
  }
}

/**
 * When the price on a trip's line was paid, and whether it is the item's current price: a completed
 * trip's price was paid at its end, and is not current when another trip line priced the item since.
 */
async function datePaid(
  itemId: string,
  tripItemId: string,
  trip: Trip | undefined,
  now: number,
): Promise<{ paidAt: number; isCurrent: boolean }> {
  const endedAt = trip?.status === "completed" ? trip.endedAt : undefined;
  if (endedAt === undefined) return { paidAt: now, isCurrent: true };
  const newer = await db.priceHistory
    .where("itemId")
    .equals(itemId)
    .filter((e) => e.price > 0 && e.tripItemId !== tripItemId && e.recordedAt > endedAt)
    .count();
  return { paidAt: endedAt, isCurrent: newer === 0 };
}

/**
 * Gives one trip line the receipt's figures for it, when they differ: the line's
 * price (and count, or per-pound weight), then one priceHistory entry when the
 * unit price moved and the item's currentPrice with it, unless the item has been
 * priced since that trip (datePaid). Returns what changed, or null.
 * Must be called inside a read/write transaction over tripItems, trips, items
 * and priceHistory.
 */
async function applyToLine(
  receiptLine: ReceiptReconcileAnswerLine,
  line: TripItem,
  item: Item,
  trip: Trip | undefined,
  now: number,
): Promise<ReceiptChange | null> {
  if (!(receiptLine.price > 0) || !Number.isFinite(receiptLine.price)) return null;

  const perLb = item.unitType === "per_lb";
  const receiptWeight =
    perLb && receiptLine.weightLbs !== null && receiptLine.weightLbs > 0
      ? receiptLine.weightLbs
      : null;
  const newWeight = receiptWeight ?? line.weightLbs;
  const newQuantity =
    !perLb && Number.isInteger(receiptLine.quantity) && receiptLine.quantity >= 1
      ? receiptLine.quantity
      : line.quantity;
  const divisor = perLb && newWeight !== undefined && newWeight > 0 ? newWeight : newQuantity;
  const newPrice = round2(receiptLine.price / divisor);

  const priceChanged = newPrice !== round2(line.price);
  const quantityChanged = newQuantity !== line.quantity;
  const weightChanged = receiptWeight !== null && receiptWeight !== line.weightLbs;
  const wasGuess = line.guess !== undefined;
  const { paidAt, isCurrent } = await datePaid(item.id, line.id, trip, now);
  if (!priceChanged && !quantityChanged && !weightChanged) {
    // the receipt agrees with a guess: the price is real now, though nothing changed
    if (wasGuess) {
      await tripItemRepo.update(line.id, { guess: undefined });
      if (isCurrent && item.currentPrice !== newPrice) {
        await db.items.update(item.id, { currentPrice: newPrice, updatedAt: now });
      }
    }
    return null;
  }

  await tripItemRepo.update(line.id, {
    price: newPrice,
    ...(wasGuess ? { guess: undefined } : {}),
    ...(quantityChanged ? { quantity: newQuantity } : {}),
    ...(weightChanged && receiptWeight !== null ? { weightLbs: receiptWeight } : {}),
  });
  if (priceChanged || (wasGuess && item.currentPrice !== newPrice)) {
    if (isCurrent) await db.items.update(item.id, { currentPrice: newPrice, updatedAt: now });
    if (trip) {
      await db.priceHistory.put({
        id: crypto.randomUUID(),
        itemId: item.id,
        storeId: trip.storeId,
        tripItemId: line.id,
        price: newPrice,
        recordedAt: paidAt,
      });
    }
  }
  return {
    tripItemId: line.id,
    name: item.name,
    oldPrice: line.price,
    newPrice,
    oldQuantity: line.quantity,
    newQuantity,
    oldWeightLbs: line.weightLbs ?? null,
    newWeightLbs: newWeight ?? null,
    ...(wasGuess ? { wasGuess: true as const } : {}),
  };
}

function printedName(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function unitPrice(line: ReceiptReconcileAnswerLine): number {
  const count = Number.isInteger(line.quantity) && line.quantity >= 1 ? line.quantity : 1;
  return round2(line.price / count);
}

/**
 * A store that prints each unit of a product on its own line (Trader Joe's) gives
 * the grind one matched line and the rest unmatched. As a guard, an unmatched
 * receipt line that prints the same text at the same unit price as a line matched
 * to an each-priced trip line is folded into it: the matched line takes the
 * summed count and price, so the trip line gets the right quantity and no new
 * line is added. Anything else stays as the grind answered. Must be called inside
 * a read transaction over tripItems and items.
 */
async function foldRepeatedLines(
  tripId: string,
  lines: ReceiptReconcileAnswerLine[],
): Promise<ReceiptReconcileAnswerLine[]> {
  const hosts = new Map<number, ReceiptReconcileAnswerLine>();
  const claimed = new Set<string>();
  const strays: number[] = [];
  for (const [index, receiptLine] of lines.entries()) {
    const line = receiptLine.tripItemId
      ? await db.tripItems.get(receiptLine.tripItemId)
      : undefined;
    const item = line && !claimed.has(line.id) ? await db.items.get(line.itemId) : undefined;
    if (line && item && line.tripId === tripId && !line.pending) {
      claimed.add(line.id);
      if (item.unitType !== "per_lb") hosts.set(index, { ...receiptLine });
    } else {
      strays.push(index);
    }
  }

  const folded = new Set<number>();
  for (const index of strays) {
    const stray = lines[index];
    if (!(stray.price > 0) || !Number.isFinite(stray.price)) continue;
    const host = [...hosts.values()].find(
      (candidate) =>
        candidate.price > 0 &&
        printedName(candidate.text) === printedName(stray.text) &&
        unitPrice(candidate) === unitPrice(stray),
    );
    if (!host) continue;
    const hostCount = Number.isInteger(host.quantity) && host.quantity >= 1 ? host.quantity : 1;
    const strayCount = Number.isInteger(stray.quantity) && stray.quantity >= 1 ? stray.quantity : 1;
    host.price = round2(host.price + stray.price);
    host.quantity = hostCount + strayCount;
    folded.add(index);
  }

  return lines.flatMap((receiptLine, index) =>
    folded.has(index) ? [] : [hosts.get(index) ?? receiptLine],
  );
}

/**
 * A trip line the receipt request did not carry (a lookup still pending when it went out, filled
 * in since) could not be matched by the factory. A receipt line left unmatched whose printed name
 * fits exactly one such line (and no other receipt line claims that line) is given that line, so
 * its price replaces the line's guess. Lines the factory saw are left as it answered. Must be
 * called inside a read transaction over tripItems and items.
 */
async function matchLinesNotSent(
  tripId: string,
  lines: ReceiptReconcileAnswerLine[],
  sentLineIds: ReadonlySet<string>,
): Promise<ReceiptReconcileAnswerLine[]> {
  const taken = new Set(lines.flatMap((line) => (line.tripItemId ? [line.tripItemId] : [])));
  const candidates: Array<{ id: string; name: string }> = [];
  for (const line of await db.tripItems.where("tripId").equals(tripId).toArray()) {
    if (line.pending || sentLineIds.has(line.id) || taken.has(line.id)) continue;
    const item = await db.items.get(line.itemId);
    if (item) candidates.push({ id: line.id, name: item.name });
  }
  if (candidates.length === 0) return lines;

  const picks = lines.map((line) =>
    line.tripItemId === null ? matchByName(line.text, candidates) : null,
  );
  return lines.map((line, index) => {
    const pick = picks[index];
    // two receipt lines picking the same trip line: neither is sure
    return pick !== null && picks.filter((other) => other === pick).length === 1
      ? { ...line, tripItemId: pick }
      : line;
  });
}

/**
 * Applies a checked receipt answer to the trip, in one transaction. For each
 * receipt line matched to one of the trip's lines whose price (or count, or a
 * per-pound weight) differs, the trip line takes the receipt's figures and,
 * when the unit price moved, one priceHistory entry and (unless the item has been
 * priced since the trip) the item's currentPrice follow. The receipt's line price is for the whole
 * line, so the unit price is the line price over the weight (a per-pound line with a weight) or the
 * count.
 * A completed trip's actual total follows the receipt's total, in the same transaction, so the
 * answer is applied whole or not at all.
 * Barcode, name and category are never touched. With `sentLineIds` (the trip lines the request
 * carried), unmatched receipt lines are also matched by name to the trip lines it did not.
 */
export async function applyReceiptAnswer(
  tripId: string,
  answer: ReceiptReconcileAnswer,
  options: { sentLineIds?: ReadonlySet<string> } = {},
): Promise<ReceiptApplyResult> {
  const changes: ReceiptChange[] = [];
  const unmatched: ReceiptReconcileAnswerLine[] = [];

  await db.transaction("rw", [db.tripItems, db.trips, db.items, db.priceHistory], async () => {
    const trip = await db.trips.get(tripId);
    const now = Date.now();
    const claimed = new Set<string>();

    const named = options.sentLineIds
      ? await matchLinesNotSent(tripId, answer.lines, options.sentLineIds)
      : answer.lines;
    const lines = await foldRepeatedLines(tripId, named);
    for (const receiptLine of lines) {
      const line = receiptLine.tripItemId
        ? await db.tripItems.get(receiptLine.tripItemId)
        : undefined;
      if (!line || line.tripId !== tripId || line.pending || claimed.has(line.id)) {
        unmatched.push(receiptLine);
        continue;
      }
      const item = await db.items.get(line.itemId);
      if (!item) {
        unmatched.push(receiptLine);
        continue;
      }
      claimed.add(line.id);
      const change = await applyToLine(receiptLine, line, item, trip, now);
      if (change) changes.push(change);
    }

    const stillAtFactory = (await db.tripItems.where("tripId").equals(tripId).toArray())
      .filter((line) => line.pending && !options.sentLineIds?.has(line.id))
      .map((line) => line.id);
    await db.trips.update(tripId, {
      receiptReconcile: {
        changes,
        unmatched,
        added: [],
        matchedTripItemIds: [...claimed],
        ...(stillAtFactory.length > 0 ? { stillAtFactoryIds: stillAtFactory } : {}),
        total: answer.total,
        unreadable: answer.unreadable,
      },
      receiptPending: undefined,
      ...(answer.total !== null && trip?.status === "completed"
        ? { actualTotal: answer.total, updatedAt: now }
        : {}),
    });
  });

  return { changes, unmatched, total: answer.total, unreadable: answer.unreadable };
}

const RECEIPT_TABLES = [db.tripItems, db.trips, db.items, db.priceHistory];

/**
 * A lookup has landed on a trip whose receipt was answered while the lookup was still at the
 * factory: the receipt lines left unmatched are tried against the lines that were pending then and
 * are filled now. The same rule as when the lookup lands first: a receipt line takes a trip line
 * only when its printed name fits exactly that one line and no other receipt line fits it too, and
 * a line already matched (by the factory, by name or by hand) is not touched. A filled line stays
 * in the reckoning after it is matched, so a receipt line that fits two is never given the one left
 * over: run again, it places nothing more. Returns how many receipt lines were placed.
 */
export async function matchLateReceiptLines(tripId: string): Promise<number> {
  return db.transaction("rw", RECEIPT_TABLES, async () => {
    const trip = await db.trips.get(tripId);
    const record = trip?.receiptReconcile;
    if (!trip || !record?.stillAtFactoryIds || record.unmatched.length === 0) return 0;

    const candidates: Array<{ id: string; name: string }> = [];
    for (const id of record.stillAtFactoryIds) {
      const line = await db.tripItems.get(id);
      if (!line || line.tripId !== tripId || line.pending) continue;
      const item = await db.items.get(line.itemId);
      if (item) candidates.push({ id, name: item.name });
    }
    if (candidates.length === 0) return 0;

    const picks = record.unmatched.map((line) =>
      line.tripItemId === null ? matchByName(line.text, candidates) : null,
    );
    const now = Date.now();
    const changes = [...record.changes];
    const matched = [...record.matchedTripItemIds];
    const placed = new Set<number>();
    for (const [index, pick] of picks.entries()) {
      // two receipt lines picking the same trip line: neither is sure
      if (pick === null || picks.filter((other) => other === pick).length !== 1) continue;
      if (record.matchedTripItemIds.includes(pick)) continue;
      const line = await db.tripItems.get(pick);
      const item = line ? await db.items.get(line.itemId) : undefined;
      if (!line || !item) continue;
      const change = await applyToLine(record.unmatched[index], line, item, trip, now);
      if (change) changes.push(change);
      matched.push(line.id);
      placed.add(index);
    }
    if (placed.size === 0) return 0;

    await db.trips.update(tripId, {
      receiptReconcile: {
        ...record,
        changes,
        unmatched: record.unmatched.filter((_, index) => !placed.has(index)),
        matchedTripItemIds: matched,
      },
    });
    return placed.size;
  });
}

/**
 * He places an unmatched receipt line (by its place in the trip's record) on
 * one of the trip's lines: the line takes the receipt's price as a matched one
 * does, moves to 'What changed' and is no longer 'Not on receipt'. Returns false
 * and changes nothing when the line is gone or already matched.
 */
export async function matchReceiptLine(
  tripId: string,
  unmatchedIndex: number,
  tripItemId: string,
): Promise<boolean> {
  return db.transaction("rw", RECEIPT_TABLES, async () => {
    const trip = await db.trips.get(tripId);
    const record = trip?.receiptReconcile;
    const receiptLine = record?.unmatched[unmatchedIndex];
    if (!trip || !record || !receiptLine) return false;
    const line = await db.tripItems.get(tripItemId);
    if (!line || line.tripId !== tripId || line.pending || record.matchedTripItemIds.includes(line.id)) {
      return false;
    }
    const item = await db.items.get(line.itemId);
    if (!item) return false;

    const change = await applyToLine(receiptLine, line, item, trip, Date.now());
    await db.trips.update(tripId, {
      receiptReconcile: {
        ...record,
        changes: change ? [...record.changes, change] : record.changes,
        unmatched: record.unmatched.filter((_, index) => index !== unmatchedIndex),
        matchedTripItemIds: [...record.matchedTripItemIds, line.id],
      },
    });
    return true;
  });
}

/**
 * He adds an unmatched receipt line as a new item: an Item named with the
 * receipt's text and the receipt's unit price, with a placeholder barcode (it
 * can be scanned later), and a trip line for it. Returns false and changes
 * nothing when the receipt line is gone.
 */
export async function addReceiptLineAsItem(
  tripId: string,
  unmatchedIndex: number,
): Promise<boolean> {
  return db.transaction("rw", RECEIPT_TABLES, async () => {
    const trip = await db.trips.get(tripId);
    const record = trip?.receiptReconcile;
    const receiptLine = record?.unmatched[unmatchedIndex];
    if (!trip || !record || !receiptLine) return false;

    const quantity =
      Number.isInteger(receiptLine.quantity) && receiptLine.quantity >= 1 ? receiptLine.quantity : 1;
    const price =
      receiptLine.price > 0 && Number.isFinite(receiptLine.price)
        ? round2(receiptLine.price / quantity)
        : 0;
    const name = receiptLine.text.trim() || "Receipt item";
    const item = await itemRepo.create({
      barcode: newManualBarcode(),
      name,
      currentPrice: price,
      unitType: "each",
    });
    const line = await tripItemRepo.addToTrip({
      tripId,
      itemId: item.id,
      price,
      quantity,
      onSale: false,
    });
    await db.trips.update(tripId, {
      receiptReconcile: {
        ...record,
        unmatched: record.unmatched.filter((_, index) => index !== unmatchedIndex),
        added: [...record.added, { tripItemId: line.id, name, price }],
        matchedTripItemIds: [...record.matchedTripItemIds, line.id],
      },
    });
    return true;
  });
}
