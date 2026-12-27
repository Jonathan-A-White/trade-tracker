import { db } from "@/db/database";
import { countsTowardTotal } from "@/core/trip-totals";

export async function exportAllData(): Promise<string> {
  const [stores, items, trips, tripItems, priceHistory] = await Promise.all([
    db.stores.toArray(),
    db.items.toArray(),
    db.trips.toArray(),
    db.tripItems.filter(countsTowardTotal).toArray(),
    db.priceHistory.toArray(),
  ]);

  return JSON.stringify(
    { stores, items, trips, tripItems, priceHistory },
    null,
    2,
  );
}

export async function exportItemsData(): Promise<string> {
  const items = await db.items.toArray();
  return JSON.stringify({ type: "items", items }, null, 2);
}

export async function exportTripsData(): Promise<string> {
  const [stores, trips, tripItems, priceHistory] = await Promise.all([
    db.stores.toArray(),
    db.trips.toArray(),
    db.tripItems.filter(countsTowardTotal).toArray(),
    db.priceHistory.toArray(),
  ]);

  // the items the lines and prices name by id, so a phone without them can add them
  const itemIds = new Set([...tripItems, ...priceHistory].map((row) => row.itemId));
  const items = await db.items.where("id").anyOf([...itemIds]).toArray();

  return JSON.stringify(
    { type: "trips", stores, items, trips, tripItems, priceHistory },
    null,
    2,
  );
}

export function downloadAsFile(
  data: string,
  filename: string,
  mimeType: string,
): void {
  const blob = new Blob([data], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
