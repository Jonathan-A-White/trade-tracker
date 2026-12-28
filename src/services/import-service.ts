import { db } from "@/db/database";
import { ItemRepository } from "@/db/repositories/item-repository";
import { barcodeText, isEntry, isManualBarcode, newManualBarcode } from "@/services/trip-exchange-service";
import type {
  Store,
  Item,
  Trip,
  TripItem,
  PriceHistoryEntry,
} from "@/contracts/types";

interface ImportData {
  stores: Store[];
  items: Item[];
  trips: Trip[];
  tripItems: TripItem[];
  priceHistory: PriceHistoryEntry[];
}

interface ImportItemsData {
  type: "items";
  items: Item[];
}

interface ImportTripsData {
  type: "trips";
  stores: Store[];
  /** The items the lines and price history name; a file from an older version has none. */
  items?: Item[];
  trips: Trip[];
  tripItems: TripItem[];
  priceHistory: PriceHistoryEntry[];
}

/** What of a row, or of a record inside one, must be what types.ts says when the file gives it. */
interface RowShape {
  /** money, quantity, weight and time fields */
  numbers?: string[];
  /** fields that may be null. On a row itself null is "not given", as in the AI trip file, and is not written. */
  optional?: string[];
  records?: Record<string, RowShape>;
  lists?: Record<string, RowShape>;
}

const ROW_SHAPES: Record<keyof ImportData, RowShape> = {
  stores: { numbers: ["createdAt", "updatedAt"] },
  items: { numbers: ["currentPrice", "pricedAt", "createdAt", "updatedAt"], optional: ["pricedAt"] },
  trips: {
    numbers: ["startedAt", "endedAt", "completedAt", "scannedSubtotal", "actualTotal", "budget", "createdAt", "updatedAt"],
    optional: ["endedAt", "completedAt", "actualTotal", "budget", "receiptReconcile", "receiptPending"],
    records: {
      receiptReconcile: {
        numbers: ["total"],
        optional: ["total"],
        lists: {
          changes: {
            numbers: ["oldPrice", "newPrice", "oldQuantity", "newQuantity", "oldWeightLbs", "newWeightLbs"],
            optional: ["oldWeightLbs", "newWeightLbs"],
          },
          unmatched: { numbers: ["price", "quantity", "weightLbs"], optional: ["weightLbs"] },
          added: { numbers: ["price"] },
        },
      },
      receiptPending: { numbers: ["sentAt"] },
    },
  },
  tripItems: {
    numbers: ["price", "quantity", "weightLbs", "lineTotal", "bottleDeposit", "addedAt"],
    optional: ["weightLbs", "bottleDeposit"],
  },
  priceHistory: { numbers: ["price", "recordedAt"] },
};

/** `path` leads from the row to `record`: empty, or ending in a dot. */
function fieldErrors(record: Record<string, unknown>, shape: RowShape, path: string): string[] {
  const errors: string[] = [];
  const given = (field: string) =>
    record[field] !== undefined && !(record[field] === null && shape.optional?.includes(field));

  for (const field of shape.numbers ?? []) {
    if (given(field) && !Number.isFinite(record[field])) errors.push(`${path}${field} must be a number`);
  }
  for (const [field, inner] of Object.entries(shape.records ?? {})) {
    const value = record[field];
    if (!given(field)) continue;
    if (!isEntry(value)) errors.push(`${path}${field} must be an object`);
    else errors.push(...fieldErrors(value, inner, `${path}${field}.`));
  }
  for (const [field, inner] of Object.entries(shape.lists ?? {})) {
    const value = record[field];
    if (!given(field)) continue;
    if (!Array.isArray(value)) {
      errors.push(`${path}${field} must be an array`);
      continue;
    }
    value.forEach((entry: unknown, i) => {
      if (!isEntry(entry)) errors.push(`${path}${field}[${i}] must be an object`);
      else errors.push(...fieldErrors(entry, inner, `${path}${field}[${i}].`));
    });
  }
  return errors;
}

/** What is wrong in the rows of the file's `lists`, each named by list, number and field. */
function rowErrors(file: Record<string, unknown>, lists: (keyof ImportData)[]): string[] {
  const errors: string[] = [];
  for (const list of lists) {
    const rows = file[list];
    // a list that is missing or no list is said by the caller
    if (!Array.isArray(rows)) continue;
    rows.forEach((row: unknown, i) => {
      const at = `${list}[${i}]`;
      if (!isEntry(row)) {
        errors.push(`${at}: must be an object`);
        return;
      }
      if (typeof row.id !== "string") errors.push(`${at}: id must be text`);
      errors.push(...fieldErrors(row, ROW_SHAPES[list], "").map((error) => `${at}: ${error}`));
    });
  }
  return errors;
}

/** Takes the null optional fields off a checked file's rows, so none is written: a screen would draw it as a number. */
function leaveOutNulls(file: Partial<Record<keyof ImportData, object[]>>): void {
  for (const [list, shape] of Object.entries(ROW_SHAPES)) {
    for (const row of (file[list as keyof ImportData] ?? []) as Record<string, unknown>[]) {
      for (const field of shape.optional ?? []) {
        if (row[field] === null) delete row[field];
      }
    }
  }
}

export function validateImportData(data: unknown): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (typeof data !== "object" || data === null) {
    errors.push("Import data must be a JSON object");
    return { valid: false, errors };
  }

  const record = data as Record<string, unknown>;
  const requiredKeys: (keyof ImportData)[] = [
    "stores",
    "items",
    "trips",
    "tripItems",
    "priceHistory",
  ];

  for (const key of requiredKeys) {
    if (!(key in record)) {
      errors.push(`Missing required key: "${key}"`);
    } else if (!Array.isArray(record[key])) {
      errors.push(`"${key}" must be an array`);
    }
  }
  errors.push(...rowErrors(record, requiredKeys));

  return { valid: errors.length === 0, errors };
}

export async function importAllData(jsonString: string): Promise<void> {
  const parsed: unknown = JSON.parse(jsonString);
  const validation = validateImportData(parsed);

  if (!validation.valid) {
    throw new Error(
      `Invalid import data: ${validation.errors.join("; ")}`,
    );
  }

  const data = parsed as ImportData;
  leaveOutNulls(data);

  await db.transaction(
    "rw",
    [db.stores, db.items, db.trips, db.tripItems, db.priceHistory, db.pendingLookups],
    async () => {
      await db.stores.clear();
      await db.items.clear();
      await db.trips.clear();
      await db.tripItems.clear();
      await db.priceHistory.clear();
      // the export carries no pending lookups, and the lines they belong to are gone
      await db.pendingLookups.clear();

      await db.stores.bulkAdd(data.stores);
      await db.items.bulkAdd(data.items);
      await db.trips.bulkAdd(data.trips);
      await db.tripItems.bulkAdd(data.tripItems);
      await db.priceHistory.bulkAdd(data.priceHistory);
    },
  );
}

export function validateItemsImportData(data: unknown): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (typeof data !== "object" || data === null) {
    errors.push("Import data must be a JSON object");
    return { valid: false, errors };
  }

  const record = data as Record<string, unknown>;

  if (record.type !== "items") {
    errors.push('File type must be "items". Did you select the wrong file?');
  }

  if (!("items" in record)) {
    errors.push('Missing required key: "items"');
  } else if (!Array.isArray(record.items)) {
    errors.push('"items" must be an array');
  }
  errors.push(...rowErrors(record, ["items"]));

  return { valid: errors.length === 0, errors };
}

export function validateTripsImportData(data: unknown): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (typeof data !== "object" || data === null) {
    errors.push("Import data must be a JSON object");
    return { valid: false, errors };
  }

  const record = data as Record<string, unknown>;

  if (record.type !== "trips") {
    errors.push('File type must be "trips". Did you select the wrong file?');
  }

  const requiredKeys: (keyof ImportTripsData)[] = [
    "stores",
    "trips",
    "tripItems",
    "priceHistory",
  ];

  for (const key of requiredKeys) {
    if (!(key in record)) {
      errors.push(`Missing required key: "${key}"`);
    } else if (!Array.isArray(record[key])) {
      errors.push(`"${key}" must be an array`);
    }
  }

  if ("items" in record && !Array.isArray(record.items)) {
    errors.push('"items" must be an array');
  }
  errors.push(...rowErrors(record, ["stores", "items", "trips", "tripItems", "priceHistory"]));

  return { valid: errors.length === 0, errors };
}

// a hand-edited file may hold a number, or no barcode at all
function barcodeOrMadeUp(item: Item): string {
  const barcode = barcodeText(item.barcode);
  return barcode?.trim() ? barcode : newManualBarcode();
}

/** An item of the file that was not added, and the item that already has its barcode. */
export interface LeftOutItem {
  name: string;
  holderName: string;
}

export interface ItemsImportResult {
  added: number;
  skipped: number;
  leftOut: LeftOutItem[];
}

/** Adds the items the phone does not have; one whose barcode another item holds is left out, never written over it. */
export async function importItemsData(jsonString: string): Promise<ItemsImportResult> {
  const parsed: unknown = JSON.parse(jsonString);
  const validation = validateItemsImportData(parsed);

  if (!validation.valid) {
    throw new Error(`Invalid import data: ${validation.errors.join("; ")}`);
  }

  const data = parsed as ImportItemsData;
  leaveOutNulls(data);
  const items = new ItemRepository();
  let added = 0;
  let skipped = 0;
  const leftOut: LeftOutItem[] = [];

  await db.transaction("rw", [db.items], async () => {
    for (const item of data.items) {
      const existing = await db.items.get(item.id);
      if (existing) {
        skipped++;
        continue;
      }
      const barcode = barcodeOrMadeUp(item);
      const holder = await items.holderOfBarcode(barcode);
      if (holder) {
        leftOut.push({ name: item.name, holderName: holder.name });
      } else {
        await db.items.add({ ...item, barcode });
        added++;
      }
    }
  });

  return { added, skipped, leftOut };
}

export interface TripsImportResult {
  added: number;
  skipped: number;
  /** Lines already on the phone that got their item back; absent when none did. */
  mended?: number;
}

export async function importTripsData(jsonString: string): Promise<TripsImportResult> {
  const parsed: unknown = JSON.parse(jsonString);
  const validation = validateTripsImportData(parsed);

  if (!validation.valid) {
    throw new Error(`Invalid import data: ${validation.errors.join("; ")}`);
  }

  const data = parsed as ImportTripsData;
  leaveOutNulls(data);
  let added = 0;
  let skipped = 0;
  let mended = 0;

  const items = new ItemRepository();
  const fileItems = new Map((data.items ?? []).map((item) => [item.id, item]));

  /**
   * The id a line or price of the file is added under: its own when the phone has
   * that item, else the id of the item holding its barcode, else the file's item,
   * added first. A made-up barcode never matches another item.
   */
  async function itemIdHere(id: string): Promise<string> {
    const fileItem = fileItems.get(id);
    if (!fileItem || (await db.items.get(id))) return id;
    let barcode = barcodeOrMadeUp(fileItem);
    const holder = await items.holderOfBarcode(barcode);
    if (holder) {
      if (!isManualBarcode(barcode)) return holder.id;
      barcode = newManualBarcode();
    }
    await db.items.add({ ...fileItem, barcode });
    return id;
  }

  await db.transaction(
    "rw",
    [db.stores, db.items, db.trips, db.tripItems, db.priceHistory],
    async () => {
      // the file's items this phone lacks, read before any is added here
      const fileIds = [...fileItems.keys()];
      const here = await db.items.bulkGet(fileIds);
      const lacked = new Set(fileIds.filter((_, i) => !here[i]));

      /** The id a row already on the phone gets its item back under; undefined leaves the row alone. */
      async function mendedItemId(id: string): Promise<string | undefined> {
        // a line waiting for a lookup holds a placeholder, not an item
        if (!lacked.has(id) || id.startsWith("pending:")) return undefined;
        return itemIdHere(id);
      }

      // Import stores (skip existing)
      for (const store of data.stores) {
        const existing = await db.stores.get(store.id);
        if (!existing) {
          await db.stores.add(store);
        }
      }

      // Import trips (skip existing)
      for (const trip of data.trips) {
        const existing = await db.trips.get(trip.id);
        if (existing) {
          skipped++;
        } else {
          await db.trips.add(trip);
          added++;
        }
      }

      // Import trip items (skip existing, giving one its item back if it has none)
      for (const tripItem of data.tripItems) {
        const existing = await db.tripItems.get(tripItem.id);
        if (!existing) {
          await db.tripItems.add({ ...tripItem, itemId: await itemIdHere(tripItem.itemId) });
          continue;
        }
        const itemId = await mendedItemId(existing.itemId);
        if (itemId !== undefined) {
          await db.tripItems.update(existing.id, { itemId });
          mended++;
        }
      }

      // Import price history (the same; a mended entry is not counted)
      for (const entry of data.priceHistory) {
        const existing = await db.priceHistory.get(entry.id);
        if (!existing) {
          await db.priceHistory.add({ ...entry, itemId: await itemIdHere(entry.itemId) });
          continue;
        }
        const itemId = await mendedItemId(existing.itemId);
        if (itemId !== undefined) {
          await db.priceHistory.update(existing.id, { itemId });
        }
      }
    },
  );

  return mended > 0 ? { added, skipped, mended } : { added, skipped };
}
