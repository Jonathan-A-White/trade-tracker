import { db } from "../database";
import type {
  PriceHistoryEntry,
  CreatePriceHistoryInput,
  Trip,
} from "../../contracts/types";

export interface PriceHistoryFilters {
  storeId?: string;
  after?: number;
  before?: number;
}

/**
 * When a trip ended. One whose stored end is the instant it was created was imported before 0.1.201
 * from a file with no end (he creates a trip before he ends it): it ended at its start.
 */
export function tripEndedAt(
  trip: Partial<Pick<Trip, "startedAt" | "endedAt" | "createdAt">>,
): number | undefined {
  return trip.endedAt !== undefined && trip.endedAt === trip.createdAt ? trip.startedAt : trip.endedAt;
}

/**
 * The one rule every writer of a price asks: when it was paid, and whether it is the item's current
 * price. A completed trip's price was paid at its end (tripEndedAt), and is not current when the item
 * has been priced since: by another trip line in the history, or by a price he typed (Item.pricedAt).
 * A trip still going, one with no end date, and no trip are priced now. `tripItemId` is the line
 * being priced, whose own entries do not count.
 * Inside a transaction, it must cover items and priceHistory.
 */
export async function datePaid(
  itemId: string,
  trip: (Pick<Trip, "status" | "endedAt"> & Partial<Pick<Trip, "startedAt" | "createdAt">>) | undefined,
  now: number,
  tripItemId?: string,
): Promise<{ paidAt: number; isCurrent: boolean }> {
  const endedAt = trip?.status === "completed" ? tripEndedAt(trip) : undefined;
  if (endedAt === undefined) return { paidAt: now, isCurrent: true };
  const typedSince = ((await db.items.get(itemId))?.pricedAt ?? 0) > endedAt;
  const boughtSince = await db.priceHistory
    .where("itemId")
    .equals(itemId)
    .filter((e) => e.price > 0 && e.tripItemId !== tripItemId && e.recordedAt > endedAt)
    .count();
  return { paidAt: endedAt, isCurrent: !typedSince && boughtSince === 0 };
}

/** A price of 0 (or one that is no number) is not a price: it is never written over an item's. */
export function isPrice(price: number): boolean {
  return price > 0 && Number.isFinite(price);
}

/**
 * Writes the history entry of a line's price. A past trip's entries all carry its end, so a second
 * price for the same line at the same instant replaces the first: two would read in either order.
 */
export async function recordPaid(entry: PriceHistoryEntry): Promise<void> {
  const same = entry.tripItemId
    ? await db.priceHistory
        .where("tripItemId")
        .equals(entry.tripItemId)
        .filter((e) => e.itemId === entry.itemId && e.recordedAt === entry.recordedAt)
        .first()
    : undefined;
  await db.priceHistory.put(same ? { ...entry, id: same.id } : entry);
}

export class PriceHistoryRepository {
  async record(entry: CreatePriceHistoryInput): Promise<PriceHistoryEntry> {
    const priceEntry: PriceHistoryEntry = {
      id: crypto.randomUUID(),
      ...entry,
    };
    await db.priceHistory.put(priceEntry);
    return priceEntry;
  }

  async getByItem(
    itemId: string,
    filters?: PriceHistoryFilters
  ): Promise<PriceHistoryEntry[]> {
    let results: PriceHistoryEntry[];

    if (filters?.storeId) {
      results = await db.priceHistory
        .where("[itemId+storeId]")
        .equals([itemId, filters.storeId])
        .toArray();
    } else {
      results = await db.priceHistory
        .where("itemId")
        .equals(itemId)
        .toArray();
    }

    if (filters?.after) {
      results = results.filter((e) => e.recordedAt >= filters.after!);
    }
    if (filters?.before) {
      results = results.filter((e) => e.recordedAt <= filters.before!);
    }

    return results.sort((a, b) => a.recordedAt - b.recordedAt);
  }

  async getLatestPrice(
    itemId: string,
    storeId?: string
  ): Promise<PriceHistoryEntry | undefined> {
    let entries: PriceHistoryEntry[];

    if (storeId) {
      entries = await db.priceHistory
        .where("[itemId+storeId]")
        .equals([itemId, storeId])
        .toArray();
    } else {
      entries = await db.priceHistory
        .where("itemId")
        .equals(itemId)
        .toArray();
    }

    if (entries.length === 0) return undefined;

    return entries.reduce((latest, entry) =>
      entry.recordedAt > latest.recordedAt ? entry : latest
    );
  }

  async getBestPrice(
    itemId: string
  ): Promise<PriceHistoryEntry | undefined> {
    const entries = await db.priceHistory
      .where("itemId")
      .equals(itemId)
      .toArray();

    if (entries.length === 0) return undefined;

    return entries.reduce((best, entry) =>
      entry.price < best.price ? entry : best
    );
  }
}
