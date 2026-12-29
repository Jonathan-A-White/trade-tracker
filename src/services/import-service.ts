import { firstErrors } from "@/core/file-errors";
import { db } from "@/db/database";
import { ItemRepository } from "@/db/repositories/item-repository";
import {
  barcodeText,
  zerolessBarcode,
  isBarcodeField,
  isEntry,
  isManualBarcode,
  newManualBarcode,
} from "@/services/trip-exchange-service";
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
  texts?: string[];
  /** text, or a whole number, as a hand-edited file may hold */
  barcodes?: string[];
  /** true or false */
  flags?: string[];
  /** the values a field may hold; the first is what the phone's own copy gets for an unknown one, when the field is not optional */
  choices?: Record<string, string[]>;
  /** fields that may be null. On a row itself null is "not given", as in the AI trip file, and is not written. */
  optional?: string[];
  records?: Record<string, RowShape>;
  lists?: Record<string, RowShape>;
  /** lists that are empty when the record lacks them, as one saved or exported by an older build may */
  emptyWhenMissing?: string[];
  /** a file's bytes as the pack wrote them (isPackedBlob) */
  blobs?: string[];
  blobLists?: string[];
  /** fields the row or record cannot be without; the checks above pass one that is absent */
  needed?: string[] | ((record: Record<string, unknown>) => string[]);
  /** read whole or not at all: none of it is kept with a value left out */
  whole?: boolean;
}

const ROW_SHAPES: Record<keyof ImportData, RowShape> = {
  stores: {
    texts: ["name", "city", "state", "notes"],
    numbers: ["createdAt", "updatedAt"],
    optional: ["city", "state", "notes"],
  },
  items: {
    barcodes: ["barcode"],
    texts: ["name", "category"],
    choices: { unitType: ["each", "per_lb"] },
    numbers: ["currentPrice", "pricedAt", "createdAt", "updatedAt"],
    optional: ["barcode", "category", "pricedAt"],
  },
  trips: {
    texts: ["storeId", "note"],
    choices: { status: ["completed", "active"] },
    numbers: ["startedAt", "endedAt", "completedAt", "scannedSubtotal", "actualTotal", "budget", "createdAt", "updatedAt"],
    optional: ["note", "endedAt", "completedAt", "actualTotal", "budget", "receiptReconcile", "receiptPending"],
    records: {
      receiptReconcile: {
        emptyWhenMissing: ["changes", "unmatched", "added", "matchedTripItemIds"],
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
    texts: ["tripId", "itemId"],
    flags: ["onSale", "taxOverride", "pending"],
    choices: { priceFlag: ["check", "add"] },
    numbers: ["price", "quantity", "weightLbs", "lineTotal", "bottleDeposit", "addedAt"],
    optional: ["weightLbs", "bottleDeposit", "taxOverride", "pending", "priceFlag", "guess"],
    records: { guess: { texts: ["basis"] } },
  },
  priceHistory: {
    texts: ["itemId", "storeId", "tripItemId", "tripId"],
    numbers: ["price", "recordedAt"],
    optional: ["tripId"],
  },
};

/** A YNAB write as the outbox sends it: half of one is never sent. */
const QUEUED_WRITE: RowShape = {
  whole: true,
  needed: (write) => (write.kind === "delete" ? ["kind", "localId"] : ["kind", "localId", "transaction"]),
  choices: { kind: ["create", "update", "delete"] },
  texts: ["localId"],
  optional: ["transaction"],
  records: {
    transaction: {
      needed: ["accountId", "date", "amount"],
      texts: ["accountId", "date", "payeeName", "categoryId", "memo"],
      numbers: ["amount"],
      optional: ["payeeName", "categoryId", "memo", "transfer", "splits"],
      records: { transfer: { needed: ["accountId", "payeeId"], texts: ["accountId", "payeeId"] } },
      lists: {
        splits: { needed: ["categoryId", "amount"], texts: ["categoryId", "memo"], numbers: ["amount"], optional: ["memo"] },
      },
    },
  },
};

/**
 * The move file's other tables (every table of the database that is not in ROW_SHAPES). A row that cannot be read is left out and counted,
 * never refused, and nothing stands in for a value of it; a null a field may hold stays.
 */
const OTHER_SHAPES: Record<string, RowShape> = {
  pendingLookups: {
    needed: ["id", "barcode", "tripId", "itemId", "photos", "status"],
    texts: ["id", "barcode", "tripId", "itemId", "status", "gristTxid", "answer", "error"],
    choices: { mode: ["new-item", "price-only", "estimate"] },
    numbers: ["sentAt", "resentAt", "createdAt"],
    flags: ["notBack", "noPrice"],
    blobLists: ["photos"],
    optional: ["mode", "gristTxid", "sentAt", "resentAt", "notBack", "answer", "error", "noPrice"],
  },
  ynabConnection: {
    needed: ["id", "budgetId"],
    choices: { id: ["connection"] },
    texts: ["budgetId", "budgetName"],
    numbers: ["connectedAt", "categoriesKnowledge", "accountsKnowledge", "payeesKnowledge"],
  },
  ynabCategories: {
    needed: ["id", "groupId", "groupName", "name"],
    texts: ["id", "groupId", "groupName", "name"],
    flags: ["hidden"],
    numbers: ["balance"],
    optional: ["balance"],
  },
  ynabAccounts: { needed: ["id", "name"], texts: ["id", "name", "type"], flags: ["onBudget", "closed"] },
  ynabPayees: { needed: ["id", "name"], texts: ["id", "name", "transferAccountId"], optional: ["transferAccountId"] },
  ynabOutbox: {
    // a row with no stage is never sent; one with a stage is a write the outbox acts on
    needed: (row) => (row.stage === undefined ? ["clientId"] : ["clientId", "payload", "queuedAt", "attempts"]),
    texts: ["clientId", "reason"],
    choices: { stage: ["waiting", "sending", "sent", "failed"] },
    numbers: ["queuedAt", "attempts", "nextAt", "sentAt"],
    optional: ["nextAt", "reason", "sentAt"],
    records: { payload: QUEUED_WRITE },
  },
  ynabLinks: {
    needed: ["localId"],
    texts: ["localId", "ynabId", "bankMemo"],
    numbers: ["startedAt"],
    flags: ["bank"],
    optional: ["ynabId", "bank", "bankMemo"],
  },
  ynabPayeeRules: {
    needed: ["key", "budgetId", "payee", "categoryId"],
    texts: ["key", "budgetId", "payee", "categoryId"],
    numbers: ["createdAt", "approved"],
    optional: ["alwaysRestores"],
    lists: {
      alwaysRestores: { whole: true, needed: ["id"], texts: ["id", "categoryId", "memo"], optional: ["categoryId", "memo"] },
    },
  },
  ynabRuleApprovals: {
    needed: ["id", "budgetId", "payee", "amount", "date", "categoryId"],
    texts: ["id", "budgetId", "ruleKey", "payee", "date", "categoryId", "previousCategoryId"],
    numbers: ["amount", "approvedAt", "shortBy"],
    flags: ["undone"],
    optional: ["previousCategoryId", "shortBy"],
  },
  familyCards: {
    needed: ["id", "lastFour", "owner"],
    texts: ["id", "lastFour", "owner", "accountId"],
    numbers: ["createdAt"],
    optional: ["accountId"],
  },
  checkImages: {
    needed: ["transactionId", "image"],
    texts: ["transactionId"],
    numbers: ["addedAt"],
    blobs: ["image"],
    optional: ["read"],
    records: {
      read: {
        needed: ["payTo", "memo", "confidence", "why"],
        texts: ["payTo", "memo", "category", "why"],
        choices: { confidence: ["high", "medium", "low"] },
        optional: ["category"],
      },
    },
  },
};

/** A Blob as the pack carries it (src/move/pack.ts), with bytes that can be read back. */
export function isPackedBlob(value: unknown): value is { blob: string; type: string } {
  if (!isEntry(value) || Object.keys(value).length !== 2) return false;
  if (typeof value.blob !== "string" || typeof value.type !== "string") return false;
  try {
    atob(value.blob);
    return true;
  } catch {
    return false;
  }
}

/** How a file is read. The phone's own copy (a full backup, a move file) mends what it can; a file from elsewhere is only checked. */
interface Reading {
  own: boolean;
  /** nothing takes the place of a value that cannot be read: it, or its row, is left out */
  noStandIns?: boolean;
  /** values of the phone's own copy that could not be read, and are not restored as they were */
  leftOut: number;
}

/** Text that is plainly a number ("12.50"), as that number. */
function plainNumber(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\s*-?(\d+(\.\d+)?|\.\d+)\s*$/.test(value)) return undefined;
  const read = Number(value);
  return Number.isFinite(read) ? read : undefined;
}

/** `path` leads from the row to `record`: empty, or ending in a dot. The phone's own copy is mended in place. */
function fieldErrors(record: Record<string, unknown>, shape: RowShape, path: string, reading: Reading): string[] {
  const errors: string[] = [];
  const leftOutBefore = reading.leftOut;
  const optional = (field: string) => shape.optional?.includes(field) ?? false;
  const given = (field: string) => record[field] !== undefined && !(record[field] === null && optional(field));

  /**
   * A value of the wrong kind: an error, or in the phone's own copy counted and left out (inside a record it is null), `instead`
   * taking its place when given. A field that is not optional and has no `instead` is an error in both.
   */
  function wrong(field: string, must: string, instead?: unknown): void {
    if (!reading.own || (instead === undefined && !optional(field))) {
      errors.push(`${path}${field} must be ${must}`);
      return;
    }
    reading.leftOut++;
    if (instead !== undefined) record[field] = instead;
    else if (path === "" || reading.noStandIns) delete record[field];
    else record[field] = null;
  }
  /** What a field that must hold something gets when its own value cannot be read. */
  const unlessOptional = (field: string, value: unknown) => (optional(field) || reading.noStandIns ? undefined : value);

  const needed = typeof shape.needed === "function" ? shape.needed(record) : (shape.needed ?? []);
  for (const field of needed) {
    if (record[field] === undefined || record[field] === null) errors.push(`${path}${field} is missing`);
  }
  for (const field of shape.emptyWhenMissing ?? []) {
    record[field] ??= [];
  }
  for (const field of shape.blobs ?? []) {
    if (given(field) && !isPackedBlob(record[field])) wrong(field, "a file");
  }
  for (const field of shape.blobLists ?? []) {
    const value = record[field];
    if (!given(field)) continue;
    if (!Array.isArray(value)) {
      wrong(field, "an array");
      continue;
    }
    const kept = value.filter(isPackedBlob);
    reading.leftOut += value.length - kept.length;
    record[field] = kept;
  }
  for (const field of shape.numbers ?? []) {
    // on a row of the phone's own copy a null is a number that was lost, and is said
    const lost = reading.own && path === "" && record[field] === null && optional(field);
    if (!lost && (!given(field) || Number.isFinite(record[field]))) continue;
    const read = reading.own ? plainNumber(record[field]) : undefined;
    if (read !== undefined) record[field] = read;
    else wrong(field, "a number");
  }
  for (const field of shape.texts ?? []) {
    const value = record[field];
    if (!given(field) || typeof value === "string") continue;
    if (reading.own && Number.isFinite(value)) record[field] = String(value);
    else wrong(field, "text", unlessOptional(field, ""));
  }
  for (const field of shape.barcodes ?? []) {
    // an item must have a barcode a screen can read, so an unreadable one gets a made-up one
    if (given(field) && !isBarcodeField(record[field])) wrong(field, "text or a whole number", newManualBarcode());
  }
  for (const field of shape.flags ?? []) {
    const value = record[field];
    if (!given(field) || typeof value === "boolean") continue;
    if (reading.own && (value === "true" || value === "false")) record[field] = value === "true";
    else wrong(field, "true or false", unlessOptional(field, false));
  }
  for (const [field, values] of Object.entries(shape.choices ?? {})) {
    if (given(field) && !values.includes(record[field] as string)) {
      wrong(field, values.map((v) => `"${v}"`).join(" or "), unlessOptional(field, values[0]));
    }
  }
  for (const [field, inner] of Object.entries(shape.records ?? {})) {
    const value = record[field];
    if (!given(field)) continue;
    if (!isEntry(value)) {
      wrong(field, "an object");
      continue;
    }
    const before = reading.leftOut;
    const found = fieldErrors(value, inner, `${path}${field}.`, reading);
    if (found.length === 0) continue;
    if (reading.own && optional(field)) {
      // a record that cannot be read is left out whole, and counts once
      delete record[field];
      reading.leftOut = before + 1;
    } else {
      errors.push(...found);
    }
  }
  for (const [field, inner] of Object.entries(shape.lists ?? {})) {
    const value = record[field];
    if (!given(field)) continue;
    if (!Array.isArray(value)) {
      errors.push(`${path}${field} must be an array`);
      continue;
    }
    const kept = value.filter((entry: unknown, i) => {
      const at = `${path}${field}[${i}]`;
      const before = reading.leftOut;
      const found = isEntry(entry) ? fieldErrors(entry, inner, `${at}.`, reading) : [`${at} must be an object`];
      if (found.length === 0) return true;
      if (!reading.own) {
        errors.push(...found);
        return true;
      }
      reading.leftOut = before + 1;
      return false;
    });
    record[field] = kept;
  }
  if (shape.whole && errors.length === 0 && reading.leftOut > leftOutBefore) errors.push(`${path}could not be read whole`);
  return errors;
}

/** What is wrong in the rows of the file's `lists`, each named by list, number and field. */
function rowErrors(file: Record<string, unknown>, lists: (keyof ImportData)[], reading: Reading): string[] {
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
      errors.push(...fieldErrors(row, ROW_SHAPES[list], "", reading).map((error) => `${at}: ${error}`));
    });
  }
  return errors;
}

/** Gives an item's number barcode its text, as an items or trips file does, unless another item of the file already holds that text. */
function barcodesAsText(items: unknown): void {
  if (!Array.isArray(items)) return;
  const rows = items.filter(isEntry);
  const taken = new Set(rows.map((row) => row.barcode));
  for (const row of rows) {
    if (typeof row.barcode !== "number") continue;
    const text = barcodeText(row.barcode);
    if (taken.has(text)) continue;
    row.barcode = text;
    taken.add(text);
  }
}

/** Takes the null optional fields off a checked file's rows, so none is written: a screen would draw it as a number. */
function leaveOutNulls(file: Partial<Record<keyof ImportData, object[]>>): void {
  for (const [list, shape] of Object.entries(ROW_SHAPES)) {
    const rows = file[list as keyof ImportData];
    if (!Array.isArray(rows)) continue;
    for (const row of rows as unknown as Record<string, unknown>[]) {
      for (const field of shape.optional ?? []) {
        if (row[field] === null) delete row[field];
      }
    }
  }
}

/**
 * The rows of the phone's own copy (a full backup, or a move file's tables), mended in place as they will be restored: a number held as
 * text is read, and an optional value that cannot be read is left out and counted. `errors` names what the copy cannot be restored
 * without, and then nothing of it is to be written.
 */
export function readOwnCopy(file: Record<string, unknown>): { errors: string[]; leftOut: number } {
  const reading: Reading = { own: true, leftOut: 0 };
  const errors = rowErrors(file, Object.keys(ROW_SHAPES) as (keyof ImportData)[], reading);
  if (errors.length === 0) {
    leaveOutNulls(file as Partial<ImportData>);
    barcodesAsText(file.items);
  }
  return { errors, leftOut: reading.leftOut };
}

/**
 * The rows of a move file's other tables, mended in place as readOwnCopy mends the five: a row that cannot be read is taken out of its
 * table and counts once. Answers how many values were left out.
 */
export function readOtherTables(tables: Record<string, unknown[]>): number {
  const reading: Reading = { own: true, noStandIns: true, leftOut: 0 };
  for (const [name, shape] of Object.entries(OTHER_SHAPES)) {
    const rows = tables[name];
    if (!Array.isArray(rows)) continue;
    tables[name] = rows.filter((row) => {
      const before = reading.leftOut;
      if (isEntry(row) && fieldErrors(row, shape, "", reading).length === 0) return true;
      reading.leftOut = before + 1;
      return false;
    });
  }
  return reading.leftOut;
}

/** What is wrong in a full backup; its rows are mended in place, as readOwnCopy says. */
function readBackup(data: unknown): { errors: string[]; leftOut: number } {
  if (typeof data !== "object" || data === null) {
    return { errors: ["Import data must be a JSON object"], leftOut: 0 };
  }

  const errors: string[] = [];
  const record = data as Record<string, unknown>;

  for (const key of Object.keys(ROW_SHAPES)) {
    if (!(key in record)) {
      errors.push(`Missing required key: "${key}"`);
    } else if (!Array.isArray(record[key])) {
      errors.push(`"${key}" must be an array`);
    }
  }
  const rows = readOwnCopy(record);

  return { errors: [...errors, ...rows.errors], leftOut: rows.leftOut };
}

export function validateImportData(data: unknown): {
  valid: boolean;
  errors: string[];
} {
  // the check must not change what it was given
  const { errors } = readBackup(structuredClone(data));
  return { valid: errors.length === 0, errors };
}

/** Replaces the phone's rows with the backup's; `leftOut` counts the values of it that could not be read. */
export async function importAllData(jsonString: string): Promise<{ leftOut: number }> {
  const parsed: unknown = JSON.parse(jsonString);
  const { errors, leftOut } = readBackup(parsed);

  if (errors.length > 0) {
    throw new Error(`Invalid import data: ${firstErrors(errors, "; ")}`);
  }

  const data = parsed as ImportData;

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
  return { leftOut };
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
  errors.push(...rowErrors(record, ["items"], { own: false, leftOut: 0 }));

  return { valid: errors.length === 0, errors };
}

export function validateTripsImportData(data: unknown): {
  valid: boolean;
  errors: string[];
} {
  // the check must not change what it was given
  const { errors } = readTripsFile(structuredClone(data));
  return { valid: errors.length === 0, errors };
}

/** What is wrong in a trips file; a list its receipt read lacks is given to it here, empty. */
function readTripsFile(data: unknown): {
  errors: string[];
} {
  const errors: string[] = [];

  if (typeof data !== "object" || data === null) {
    errors.push("Import data must be a JSON object");
    return { errors };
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
  errors.push(...rowErrors(record, ["stores", "items", "trips", "tripItems", "priceHistory"], { own: false, leftOut: 0 }));

  return { errors };
}

// a hand-edited file may hold a number, or no barcode at all
function barcodeOrMadeUp(item: Item): string {
  const barcode = barcodeText(item.barcode);
  return barcode?.trim() ? barcode : newManualBarcode();
}

/** The item holding a file item's barcode; a number also finds one saved before it got its zeros back. */
async function fileBarcodeHolder(items: ItemRepository, fileItem: Item, barcode: string): Promise<Item | undefined> {
  const zeroless = zerolessBarcode(fileItem.barcode);
  return (await items.holderOfBarcode(barcode)) ?? (zeroless ? await items.holderOfBarcode(zeroless) : undefined);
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
    throw new Error(`Invalid import data: ${firstErrors(validation.errors, "; ")}`);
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
      const holder = await fileBarcodeHolder(items, item, barcode);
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
  const { errors } = readTripsFile(parsed);

  if (errors.length > 0) {
    throw new Error(`Invalid import data: ${firstErrors(errors, "; ")}`);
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
    const holder = await fileBarcodeHolder(items, fileItem, barcode);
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
