import { firstErrors } from "@/core/file-errors";
import { db } from "@/db/database";
import type {
  Store,
  Item,
  Trip,
  TripItem,
  PriceHistoryEntry,
  PendingLookup,
  UnitType,
} from "@/contracts/types";
import { dayStart, isDay } from "@/core/local-day";
import { calculateLineTotal } from "@/core/pricing";
import { countsTowardTotal } from "@/core/trip-totals";
import { datePaid, isPrice, tripEndedAt } from "@/db/repositories/price-history-repository";
import { gtinCheckDigit } from "@/scanner/scan-value";

// --- Export types ---

interface TripExportData {
  type: "trip-exchange";
  version: 1;
  exportedAt: number;
  instructions: string;
  example: {
    store: Pick<Store, "name" | "city" | "state">;
    trip: {
      startedAt: number;
      endedAt?: number;
      actualTotal?: number;
      budget?: number;
      note?: string;
    };
    items: Array<{
      name: string;
      barcode: string | null;
      currentPrice: number;
      unitType: UnitType;
      category?: string;
    }>;
    tripItems: Array<{
      itemIndex: number;
      price: number;
      quantity: number;
      weightLbs?: number;
      onSale: boolean;
      taxable?: boolean;
      bottleDeposit?: number;
    }>;
  };
}

// --- Import types ---

interface TripImportStore {
  name: string;
  city?: string;
  state?: string;
}

interface TripImportItem {
  name: string;
  barcode?: string | null;
  /** Not a field of the file: see zerolessBarcode. */
  zerolessBarcode?: string;
  currentPrice: number;
  unitType: UnitType;
  category?: string;
}

interface TripImportTripItem {
  itemIndex: number;
  price: number;
  quantity: number;
  weightLbs?: number;
  onSale: boolean;
  /** Explicit taxable flag from the receipt. If omitted, the app's heuristic is used. */
  taxable?: boolean;
  /** Bottle/container deposit total for this line (e.g., CT $0.05/can × 12 = 0.60). */
  bottleDeposit?: number;
}

interface TripImportData {
  type: "trip-import";
  version: 1;
  store: TripImportStore;
  trip: {
    startedAt?: number | string;
    endedAt?: number | string;
    actualTotal?: number;
    budget?: number;
    note?: string;
  };
  items: TripImportItem[];
  tripItems: TripImportTripItem[];
}

interface TripImportResult {
  tripId: string;
  storeCreated: boolean;
  itemsCreated: number;
  itemsMatched: number;
  itemsMissingBarcode: number;
}

const MANUAL_BARCODE_PREFIX = "manual-";

/** What a screen says of a refused import: each import is one transaction, so nothing of it stays. */
export const TRIP_NOT_IMPORTED = "The trip was not imported. Nothing on this phone was changed.";

const INSTRUCTIONS = `You are helping import a shopping trip into a grocery price tracking app.

Given a receipt (photo or text), generate a JSON object matching the "trip-import" format below.
Use the "example" field as a reference for the data structure.

IMPORT FORMAT:
{
  "type": "trip-import",
  "version": 1,
  "store": {
    "name": "Store Name",
    "city": "City (optional)",
    "state": "ST (optional)"
  },
  "trip": {
    "startedAt": "2025-01-15T10:30:00Z or epoch ms (optional, use receipt date)",
    "actualTotal": 45.67,
    "note": "Optional note about the trip"
  },
  "items": [
    {
      "name": "Clear, descriptive product name",
      "barcode": null,
      "currentPrice": 3.49,
      "unitType": "each or per_lb",
      "category": "Optional: produce, dairy, meat, bakery, frozen, pantry, beverage, snacks, household, other"
    }
  ],
  "tripItems": [
    {
      "itemIndex": 0,
      "price": 3.49,
      "quantity": 1,
      "onSale": false,
      "taxable": false,
      "bottleDeposit": 0.60
    }
  ]
}

RULES:
1. Each item in "items" is a unique product. Each entry in "tripItems" links to an item by its index in the "items" array.
2. If the same product appears multiple times on the receipt, create ONE item and ONE tripItem with the correct quantity.
3. Set "barcode" to null for all receipt items (barcodes aren't on receipts). The app will generate placeholder barcodes.
4. Use "per_lb" for unitType when the receipt shows a weight-based price (e.g., "1.5 lb @ $3.99/lb"). Set weightLbs on the tripItem.
5. For weight-based items: set tripItem.quantity to 1 and tripItem.weightLbs to the weight. Set tripItem.price to the per-lb price.
6. "currentPrice" on the item should match the tripItem price.
7. Write clear, full product names — expand abbreviations from the receipt (e.g., "ORG BANA" → "Organic Bananas").
8. If the receipt shows a total, set trip.actualTotal to that value.
9. If an item appears to be on sale or discounted, set onSale to true.
10. "startedAt" can be an ISO date string or epoch milliseconds. Use the receipt date if visible.
11. Assign reasonable categories when possible based on the product name.
12. TAX: If the receipt marks individual lines as taxable (e.g., with a "T" flag, or a "Taxable" column), set tripItem.taxable accordingly (true = taxed, false = exempt). Omit taxable if the receipt doesn't distinguish — the app will fall back to its own classification heuristic. Do NOT include a separate tax line as a tripItem.
13. BOTTLE DEPOSITS: If the receipt shows a per-container deposit (e.g., CT $0.05/can, "CT DEP"), attribute it to the beverage line it belongs to by setting tripItem.bottleDeposit to the total deposit for that line (e.g., 12 cans × $0.05 = 0.60). Do NOT create a separate tripItem for deposit lines, and do NOT include the deposit in tripItem.price or items.currentPrice.`;

/** The placeholder barcode of an item added without one (the barcode index is unique, so two may not be empty). */
export function newManualBarcode(): string {
  return `${MANUAL_BARCODE_PREFIX}${crypto.randomUUID()}`;
}

export function isManualBarcode(barcode: string): boolean {
  return barcode.startsWith(MANUAL_BARCODE_PREFIX);
}

/** The barcode as he reads it: a made-up one is never shown. */
export function shownBarcode(barcode: string): string {
  return isManualBarcode(barcode) ? "" : barcode;
}

export async function exportTripForAI(tripId: string): Promise<string> {
  const trip = await db.trips.get(tripId);
  if (!trip) throw new Error("Trip not found");

  const store = await db.stores.get(trip.storeId);
  if (!store) throw new Error("Store not found");

  const tripItems = await db.tripItems
    .where("tripId")
    .equals(tripId)
    .filter(countsTowardTotal)
    .toArray();

  const itemIds = [...new Set(tripItems.map((ti) => ti.itemId))];
  const items = await db.items.where("id").anyOf(itemIds).toArray();
  const itemMap: Record<string, Item> = {};
  for (const item of items) {
    itemMap[item.id] = item;
  }

  const exportItems = tripItems.map((ti) => {
    const item = itemMap[ti.itemId];
    return {
      name: item?.name ?? "Unknown Item",
      barcode: item ? (isManualBarcode(item.barcode) ? null : item.barcode) : null,
      currentPrice: ti.price,
      unitType: (item?.unitType ?? "each") as UnitType,
      category: item?.category,
    };
  });

  const exportTripItems = tripItems.map((ti, index) => ({
    itemIndex: index,
    price: ti.price,
    quantity: ti.quantity,
    weightLbs: ti.weightLbs,
    onSale: ti.onSale,
    taxable: ti.taxOverride,
    bottleDeposit: ti.bottleDeposit,
  }));

  const data: TripExportData = {
    type: "trip-exchange",
    version: 1,
    exportedAt: Date.now(),
    instructions: INSTRUCTIONS,
    example: {
      store: {
        name: store.name,
        city: store.city,
        state: store.state,
      },
      trip: {
        startedAt: trip.startedAt,
        endedAt: tripEndedAt(trip),
        actualTotal: trip.actualTotal,
        budget: trip.budget,
        note: trip.note,
      },
      items: exportItems,
      tripItems: exportTripItems,
    },
  };

  return JSON.stringify(data, null, 2);
}

// The optional fields of a file: null is "not given", and a number serves where text is wanted.
function isAbsent(value: unknown): value is null | undefined {
  return value === undefined || value === null;
}

/** A number too large to hold (1e999) reads as Infinity, which a backup would write as null. */
function isNumber(value: unknown): value is number {
  return Number.isFinite(value);
}

function isTextField(value: unknown): boolean {
  return isAbsent(value) || typeof value === "string" || isNumber(value);
}

/** A barcode given as a number must have digits to read: a whole one, short enough to be exact. */
export function isBarcodeField(value: unknown): boolean {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0;
  return isAbsent(value) || typeof value === "string";
}

function asText(value: unknown): string | undefined {
  return isAbsent(value) ? undefined : String(value);
}

/** A barcode as text: a number of 9 to 11 digits that is a UPC-A without its leading zeros gets them back. */
export function barcodeText(value: unknown): string | undefined {
  const text = asText(value);
  if (typeof value !== "number" || text === undefined || !/^\d{9,11}$/.test(text)) return text;
  const upcA = text.padStart(12, "0");
  return Number(upcA[11]) === gtinCheckDigit(upcA.slice(0, 11)) ? upcA : text;
}

/**
 * A number barcode's bare digits, when barcodeText gives it zeros back: an item an earlier import saved
 * from that number is stored so, and is looked for when none holds the full code.
 */
export function zerolessBarcode(value: unknown): string | undefined {
  return typeof value === "number" && barcodeText(value) !== String(value) ? String(value) : undefined;
}

/** An entry of a list must be an object to have fields to check. */
export function isEntry(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateTripImportData(data: unknown): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (typeof data !== "object" || data === null) {
    errors.push("Import data must be a JSON object");
    return { valid: false, errors };
  }

  const record = data as Record<string, unknown>;

  if (record.type !== "trip-import") {
    errors.push('Field "type" must be "trip-import"');
  }

  if (!record.store || typeof record.store !== "object") {
    errors.push('Missing or invalid "store" object');
  } else {
    const store = record.store as Record<string, unknown>;
    if (typeof store.name !== "string" || store.name.trim() === "") {
      errors.push("Store must have a non-empty name");
    }
    for (const field of ["city", "state"]) {
      if (!isTextField(store[field])) errors.push(`store: ${field} must be text`);
    }
  }

  if (!record.trip || typeof record.trip !== "object") {
    errors.push('Missing or invalid "trip" object');
  } else {
    const trip = record.trip as Record<string, unknown>;
    if (!isTextField(trip.note)) errors.push("trip: note must be text");
    for (const field of ["startedAt", "endedAt"]) {
      if (!isAbsent(trip[field]) && readTimestamp(trip[field]) === undefined) {
        errors.push(`trip: ${field} must be a date (like 2025-01-15 or 2025-01-15T10:30:00Z) or epoch milliseconds`);
      }
    }
    for (const field of ["actualTotal", "budget"]) {
      if (!isAbsent(trip[field]) && !isNumber(trip[field])) {
        errors.push(`trip: ${field} must be a number`);
      }
    }
  }

  if (!Array.isArray(record.items)) {
    errors.push('"items" must be an array');
  } else {
    for (let i = 0; i < record.items.length; i++) {
      const item: unknown = record.items[i];
      if (!isEntry(item)) {
        errors.push(`items[${i}]: must be an object`);
        continue;
      }
      if (typeof item.name !== "string" || item.name.trim() === "") {
        errors.push(`items[${i}]: must have a non-empty name`);
      }
      if (!isNumber(item.currentPrice) || item.currentPrice < 0) {
        errors.push(`items[${i}]: currentPrice must be a non-negative number`);
      }
      if (item.unitType !== "each" && item.unitType !== "per_lb") {
        errors.push(`items[${i}]: unitType must be "each" or "per_lb"`);
      }
      const named = typeof item.name === "string" ? ` "${item.name}"` : "";
      if (!isBarcodeField(item.barcode)) {
        errors.push(`items[${i}]${named}: barcode must be text or a whole number`);
      }
      if (!isTextField(item.category)) {
        errors.push(`items[${i}]${named}: category must be text`);
      }
    }
  }

  if (!Array.isArray(record.tripItems)) {
    errors.push('"tripItems" must be an array');
  } else {
    const itemCount = Array.isArray(record.items) ? record.items.length : 0;
    for (let i = 0; i < record.tripItems.length; i++) {
      const ti: unknown = record.tripItems[i];
      if (!isEntry(ti)) {
        errors.push(`tripItems[${i}]: must be an object`);
        continue;
      }
      if (typeof ti.itemIndex !== "number" || !Number.isInteger(ti.itemIndex) || ti.itemIndex < 0 || ti.itemIndex >= itemCount) {
        errors.push(`tripItems[${i}]: itemIndex must reference a valid item (0-${itemCount - 1})`);
      }
      if (!isNumber(ti.price) || ti.price < 0) {
        errors.push(`tripItems[${i}]: price must be a non-negative number`);
      }
      if (!isNumber(ti.quantity) || ti.quantity < 1) {
        errors.push(`tripItems[${i}]: quantity must be at least 1`);
      }
      if (!isAbsent(ti.onSale) && typeof ti.onSale !== "boolean") {
        errors.push(`tripItems[${i}]: onSale must be true or false when provided`);
      }
      if (!isAbsent(ti.taxable) && typeof ti.taxable !== "boolean") {
        errors.push(`tripItems[${i}]: taxable must be a boolean when provided`);
      }
      if (
        !isAbsent(ti.bottleDeposit) &&
        (!isNumber(ti.bottleDeposit) || ti.bottleDeposit < 0)
      ) {
        errors.push(`tripItems[${i}]: bottleDeposit must be a non-negative number`);
      }
      if (!isAbsent(ti.weightLbs) && (!isNumber(ti.weightLbs) || ti.weightLbs < 0)) {
        errors.push(`tripItems[${i}]: weightLbs must be a non-negative number`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/** The instant a file's date names, or undefined when it cannot be read. */
function readTimestamp(value: unknown): number | undefined {
  let time = NaN;
  if (typeof value === "number") {
    time = value;
  } else if (typeof value === "string") {
    // a day with no time is that day on this phone's calendar; new Date() would read it as UTC midnight, a day early west of UTC
    time = isDay(value) ? dayStart(value).getTime() : new Date(value).getTime();
  }
  return Number.isNaN(new Date(time).getTime()) ? undefined : time;
}

/** A checked file's date; one not given is now. */
function parseTimestamp(value: unknown): number {
  return readTimestamp(value) ?? Date.now();
}

/** A file's text as the data to write: refused with the validator's list, else each optional field in its own type. */
function readTripImport(jsonString: string): TripImportData {
  const parsed: unknown = JSON.parse(jsonString);
  const validation = validateTripImportData(parsed);

  if (!validation.valid) {
    throw new Error(`Invalid trip import data: ${firstErrors(validation.errors, "; ")}`);
  }

  const data = parsed as TripImportData;
  return {
    ...data,
    store: { name: data.store.name, city: asText(data.store.city), state: asText(data.store.state) },
    trip: {
      ...data.trip,
      note: asText(data.trip.note),
      actualTotal: data.trip.actualTotal ?? undefined,
      budget: data.trip.budget ?? undefined,
    },
    items: data.items.map((item) => ({
      ...item,
      barcode: barcodeText(item.barcode),
      zerolessBarcode: zerolessBarcode(item.barcode),
      category: asText(item.category),
    })),
    tripItems: data.tripItems.map((line) => ({
      ...line,
      weightLbs: line.weightLbs ?? undefined,
      taxable: line.taxable ?? undefined,
      bottleDeposit: line.bottleDeposit ?? undefined,
    })),
  };
}

/** Prices that round to the same cent are treated as equal. */
const PRICE_MATCH_EPSILON = 0.005;

/**
 * Minimum token-overlap score (shared tokens / smaller token set) for two
 * product names to be considered the same product. Combined with an exact
 * price match, this tolerates extra words (e.g. sizes) while rejecting
 * genuinely different products.
 */
const NAME_MATCH_THRESHOLD = 0.6;

function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function tokenizeName(name: string): Set<string> {
  const normalized = normalizeName(name);
  return new Set(normalized.length === 0 ? [] : normalized.split(" "));
}

/**
 * Fuzzy similarity between two product names in [0, 1]. Identical normalized
 * names score 1; otherwise the score is the fraction of the smaller name's
 * tokens that also appear in the larger name (containment), so "Almond Milk"
 * matches "Almond Milk 64oz" but not "Almond Butter".
 */
export function nameSimilarity(a: string, b: string): number {
  const normA = normalizeName(a);
  const normB = normalizeName(b);
  if (normA.length === 0 || normB.length === 0) return 0;
  if (normA === normB) return 1;

  const tokensA = tokenizeName(a);
  const tokensB = tokenizeName(b);
  let shared = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) shared++;
  }
  return shared / Math.min(tokensA.size, tokensB.size);
}

/**
 * Finds an existing item whose price matches (within a cent) and whose name is
 * fuzzily similar to the given description. Used to reuse an existing item —
 * and its barcode — for an imported line that has no barcode of its own,
 * instead of minting a duplicate placeholder item. When several items qualify,
 * the closest name wins, with a real (non-placeholder) barcode breaking ties.
 */
export async function findItemByDescriptionAndPrice(
  name: string,
  price: number,
): Promise<Item | undefined> {
  const candidates = await db.items
    .filter((item) => Math.abs(item.currentPrice - price) < PRICE_MATCH_EPSILON)
    .toArray();

  let best: Item | undefined;
  let bestScore = 0;
  for (const item of candidates) {
    const score = nameSimilarity(name, item.name);
    if (score < NAME_MATCH_THRESHOLD) continue;

    const beatsBest = best === undefined || score > bestScore;
    const tieButRealBarcode =
      best !== undefined &&
      score === bestScore &&
      isManualBarcode(best.barcode) &&
      !isManualBarcode(item.barcode);
    if (beatsBest || tieButRealBarcode) {
      best = item;
      bestScore = score;
    }
  }
  return best;
}

interface ResolvedImportItem {
  itemId: string;
  matched: boolean;
  created: boolean;
  missingBarcode: boolean;
  /** A matched item as it was before this line. */
  before?: Item;
}

/**
 * Resolves an imported line to an item id, matching an existing item where
 * possible and creating one otherwise. Resolution order:
 *   1. Exact barcode match (when the import carries a real barcode), else one on a number's
 *      zerolessBarcode; the matched item keeps the barcode it has.
 *   2. Fuzzy description + price match — reuses the existing item and, when the
 *      import supplies a real barcode the match is missing, adopts that barcode.
 *   3. Otherwise create a new item, generating a placeholder barcode if none
 *      was supplied.
 * A matched item takes the imported price only when it is a price (isPrice) and the trip is the
 * newest to price it (datePaid).
 * Must be called inside a read/write transaction covering db.items and db.priceHistory.
 */
async function resolveImportItem(
  importItem: TripImportItem,
  now: number,
  trip: Pick<Trip, "status" | "endedAt">,
): Promise<ResolvedImportItem> {
  const priceIfCurrent = async (itemId: string): Promise<Partial<Item>> =>
    isPrice(importItem.currentPrice) && (await datePaid(itemId, trip, now)).isCurrent
      ? { currentPrice: importItem.currentPrice, updatedAt: now }
      : {};

  const importBarcode =
    importItem.barcode && importItem.barcode.trim() !== ""
      ? importItem.barcode.trim()
      : undefined;

  // 1. Match by exact barcode.
  if (importBarcode) {
    const holding = (barcode: string) => db.items.where("barcode").equals(barcode).first();
    const existingByBarcode =
      (await holding(importBarcode)) ??
      (importItem.zerolessBarcode ? await holding(importItem.zerolessBarcode) : undefined);
    if (existingByBarcode) {
      await db.items.update(existingByBarcode.id, await priceIfCurrent(existingByBarcode.id));
      return {
        itemId: existingByBarcode.id,
        matched: true,
        created: false,
        missingBarcode: false,
        before: existingByBarcode,
      };
    }
  }

  // 2. Match by description + price, reusing the existing item (and barcode).
  const descMatch = await findItemByDescriptionAndPrice(
    importItem.name,
    importItem.currentPrice,
  );
  if (descMatch) {
    const changes: Partial<Item> = await priceIfCurrent(descMatch.id);
    // Adopt a real barcode from the import when the match only has a placeholder.
    if (importBarcode && isManualBarcode(descMatch.barcode)) {
      changes.barcode = importBarcode;
    }
    // Backfill a category when the existing item is missing one.
    if (importItem.category && !descMatch.category) {
      changes.category = importItem.category;
    }
    await db.items.update(descMatch.id, changes);
    return {
      itemId: descMatch.id,
      matched: true,
      created: false,
      missingBarcode: false,
      before: descMatch,
    };
  }

  // 3. No match — create a new item, generating a placeholder barcode if needed.
  const itemId = crypto.randomUUID();
  const barcode = importBarcode ?? newManualBarcode();
  const item: Item = {
    id: itemId,
    barcode,
    name: importItem.name,
    currentPrice: importItem.currentPrice,
    unitType: importItem.unitType,
    category: importItem.category,
    createdAt: now,
    updatedAt: now,
  };
  await db.items.put(item);
  return {
    itemId,
    matched: false,
    created: true,
    missingBarcode: isManualBarcode(barcode),
  };
}

/** An item "Import from AI" matched: as it was, and as the import left it. */
export interface ItemChange {
  before: Item;
  wrote: Item;
}

/** What a trip holds that "Import from AI" replaces, kept so the page can put it back (page state only). */
export interface TripSnapshot {
  trip: Trip;
  tripItems: TripItem[];
  pendingLookups: PendingLookup[];
  priceHistory: PriceHistoryEntry[];
  /** The items the import changed, known once it has run. */
  itemChanges?: ItemChange[];
}

/** Reads the trip, its lines, their waiting lookups and their price history as they are now. */
export async function snapshotTrip(tripId: string): Promise<TripSnapshot> {
  return db.transaction("r", [db.trips, db.tripItems, db.priceHistory, db.pendingLookups], async () => {
    const trip = await db.trips.get(tripId);
    if (!trip) throw new Error("Trip not found");
    const tripItems = await db.tripItems.where("tripId").equals(tripId).toArray();
    const pendingLookups = await db.pendingLookups.where("tripId").equals(tripId).toArray();
    const priceHistory =
      tripItems.length > 0
        ? await db.priceHistory.where("tripItemId").anyOf(tripItems.map((ti) => ti.id)).toArray()
        : [];
    return { trip, tripItems, pendingLookups, priceHistory };
  });
}

/**
 * Gives an item its price, barcode and category from before the import, each only where the item still
 * has what the import wrote: one given since stays. Items the import created are not in the list and stay.
 */
async function restoreItem({ before, wrote }: ItemChange): Promise<void> {
  const item = await db.items.get(before.id);
  if (!item) return;
  const samePrice = item.currentPrice === wrote.currentPrice && item.pricedAt === wrote.pricedAt;
  await db.items.put({
    ...item,
    ...(samePrice ? { currentPrice: before.currentPrice, pricedAt: before.pricedAt } : {}),
    // an edit since (a new name, say) keeps its own time
    ...(samePrice && item.updatedAt === wrote.updatedAt ? { updatedAt: before.updatedAt } : {}),
    ...(item.barcode === wrote.barcode ? { barcode: before.barcode } : {}),
    ...(item.category === wrote.category ? { category: before.category } : {}),
  });
}

/** Puts a trip back as the snapshot has it: what the import wrote is removed, what it removed is written again. */
export async function restoreTripSnapshot(snapshot: TripSnapshot): Promise<void> {
  const tripId = snapshot.trip.id;
  await db.transaction("rw", [db.items, db.trips, db.tripItems, db.priceHistory, db.pendingLookups], async () => {
    const current = await db.tripItems.where("tripId").equals(tripId).toArray();
    if (current.length > 0) {
      await db.priceHistory.where("tripItemId").anyOf(current.map((ti) => ti.id)).delete();
    }
    await db.tripItems.where("tripId").equals(tripId).delete();
    await db.pendingLookups.where("tripId").equals(tripId).delete();
    await db.trips.put(snapshot.trip);
    await db.tripItems.bulkPut(snapshot.tripItems);
    await db.pendingLookups.bulkPut(snapshot.pendingLookups);
    await db.priceHistory.bulkPut(snapshot.priceHistory);
    for (const change of snapshot.itemChanges ?? []) await restoreItem(change);
  });
}

export async function reimportTripFromAI(
  existingTripId: string,
  jsonString: string,
): Promise<TripImportResult & { itemChanges: ItemChange[] }> {
  const data = readTripImport(jsonString);
  const now = Date.now();

  const existingTrip = await db.trips.get(existingTripId);
  if (!existingTrip) throw new Error("Trip not found");

  let itemsCreated = 0;
  let itemsMatched = 0;
  let itemsMissingBarcode = 0;

  const itemIdMap: string[] = [];
  const createdIds = new Set<string>();
  // each matched item as it was before its first line
  const matchedBefore = new Map<string, Item>();
  const itemChanges: ItemChange[] = [];

  await db.transaction(
    "rw",
    [db.items, db.trips, db.tripItems, db.priceHistory, db.pendingLookups],
    async () => {
      // Delete existing trip items and their price history
      const existingTripItems = await db.tripItems
        .where("tripId")
        .equals(existingTripId)
        .toArray();
      const existingTripItemIds = existingTripItems.map((ti) => ti.id);

      await db.tripItems.where("tripId").equals(existingTripId).delete();
      // their pending lines are gone, so the lookups waiting to fill them go too
      await db.pendingLookups.where("tripId").equals(existingTripId).delete();
      if (existingTripItemIds.length > 0) {
        await db.priceHistory
          .where("tripItemId")
          .anyOf(existingTripItemIds)
          .delete();
      }

      // Create or match items
      for (const importItem of data.items) {
        const resolved = await resolveImportItem(importItem, now, existingTrip);
        if (resolved.matched) itemsMatched++;
        if (resolved.created) {
          itemsCreated++;
          createdIds.add(resolved.itemId);
        }
        if (resolved.missingBarcode) itemsMissingBarcode++;
        itemIdMap.push(resolved.itemId);
        const { itemId, before } = resolved;
        if (before && !createdIds.has(itemId) && !matchedBefore.has(itemId)) matchedBefore.set(itemId, before);
      }
      for (const before of matchedBefore.values()) {
        const wrote = await db.items.get(before.id);
        if (wrote) itemChanges.push({ before, wrote });
      }

      // Build new trip items
      let scannedSubtotal = 0;
      const tripItemRecords: TripItem[] = [];
      const priceHistoryRecords: PriceHistoryEntry[] = [];

      for (const importTripItem of data.tripItems) {
        const itemId = itemIdMap[importTripItem.itemIndex];
        const lineTotal = calculateLineTotal(
          importTripItem.price,
          importTripItem.quantity,
          importTripItem.weightLbs,
        );
        scannedSubtotal += lineTotal;

        const tripItemId = crypto.randomUUID();
        const record: TripItem = {
          id: tripItemId,
          tripId: existingTripId,
          itemId,
          price: importTripItem.price,
          quantity: importTripItem.quantity,
          weightLbs: importTripItem.weightLbs,
          lineTotal,
          onSale: importTripItem.onSale ?? false,
          addedAt: now,
        };
        if (importTripItem.taxable !== undefined) {
          record.taxOverride = importTripItem.taxable;
        }
        if (importTripItem.bottleDeposit !== undefined && importTripItem.bottleDeposit > 0) {
          record.bottleDeposit = importTripItem.bottleDeposit;
        }
        tripItemRecords.push(record);

        if (isPrice(importTripItem.price)) {
          priceHistoryRecords.push({
            id: crypto.randomUUID(),
            itemId,
            storeId: existingTrip.storeId,
            tripItemId,
            tripId: existingTripId,
            price: importTripItem.price,
            recordedAt: (await datePaid(itemId, existingTrip, now)).paidAt,
          });
        }
      }

      // Update trip
      await db.trips.update(existingTripId, {
        scannedSubtotal,
        actualTotal: data.trip.actualTotal ?? existingTrip.actualTotal,
        note: data.trip.note ?? existingTrip.note,
        // the lines were replaced, so what a receipt reconcile said of the old ones no longer holds
        receiptReconcile: undefined,
        updatedAt: now,
      });

      await db.tripItems.bulkPut(tripItemRecords);
      await db.priceHistory.bulkPut(priceHistoryRecords);
    },
  );

  return {
    tripId: existingTripId,
    storeCreated: false,
    itemsCreated,
    itemsMatched,
    itemsMissingBarcode,
    itemChanges,
  };
}

export async function importTripFromAI(jsonString: string): Promise<TripImportResult> {
  const data = readTripImport(jsonString);
  const now = Date.now();

  let storeCreated = false;
  let itemsCreated = 0;
  let itemsMatched = 0;
  let itemsMissingBarcode = 0;

  // Find or create store
  const existingStores = await db.stores
    .filter((s) => s.name.toLowerCase() === data.store.name.toLowerCase())
    .toArray();

  let storeId: string;
  if (existingStores.length > 0) {
    storeId = existingStores[0].id;
  } else {
    storeId = crypto.randomUUID();
    storeCreated = true;
  }

  const startedAt = parseTimestamp(data.trip.startedAt);
  // a file with no end is a receipt's: the trip ended on its own date, not today
  const endedAt = data.trip.endedAt ? parseTimestamp(data.trip.endedAt) : startedAt;

  const tripId = crypto.randomUUID();

  // Map item indices to created/matched item IDs
  const itemIdMap: string[] = [];

  await db.transaction(
    "rw",
    [db.stores, db.items, db.trips, db.tripItems, db.priceHistory],
    async () => {
      // Create store if needed
      if (storeCreated) {
        const store: Store = {
          id: storeId,
          name: data.store.name,
          city: data.store.city,
          state: data.store.state,
          createdAt: now,
          updatedAt: now,
        };
        await db.stores.put(store);
      }

      // Create or match items
      for (const importItem of data.items) {
        const resolved = await resolveImportItem(importItem, now, { status: "completed", endedAt });
        if (resolved.matched) itemsMatched++;
        if (resolved.created) itemsCreated++;
        if (resolved.missingBarcode) itemsMissingBarcode++;
        itemIdMap.push(resolved.itemId);
      }

      // Calculate subtotal from trip items
      let scannedSubtotal = 0;
      const tripItemRecords: TripItem[] = [];
      const priceHistoryRecords: PriceHistoryEntry[] = [];

      for (const importTripItem of data.tripItems) {
        const itemId = itemIdMap[importTripItem.itemIndex];
        const lineTotal = calculateLineTotal(
          importTripItem.price,
          importTripItem.quantity,
          importTripItem.weightLbs,
        );
        scannedSubtotal += lineTotal;

        const tripItemId = crypto.randomUUID();
        const record: TripItem = {
          id: tripItemId,
          tripId,
          itemId,
          price: importTripItem.price,
          quantity: importTripItem.quantity,
          weightLbs: importTripItem.weightLbs,
          lineTotal,
          onSale: importTripItem.onSale ?? false,
          addedAt: now,
        };
        if (importTripItem.taxable !== undefined) {
          record.taxOverride = importTripItem.taxable;
        }
        if (importTripItem.bottleDeposit !== undefined && importTripItem.bottleDeposit > 0) {
          record.bottleDeposit = importTripItem.bottleDeposit;
        }
        tripItemRecords.push(record);

        if (isPrice(importTripItem.price)) {
          priceHistoryRecords.push({
            id: crypto.randomUUID(),
            itemId,
            storeId,
            tripItemId,
            tripId,
            price: importTripItem.price,
            recordedAt: (await datePaid(itemId, { status: "completed", endedAt }, now)).paidAt,
          });
        }
      }

      // Create trip
      const trip: Trip = {
        id: tripId,
        storeId,
        status: "completed",
        startedAt,
        endedAt,
        scannedSubtotal,
        actualTotal: data.trip.actualTotal,
        budget: data.trip.budget,
        note: data.trip.note,
        createdAt: now,
        updatedAt: now,
      };
      await db.trips.put(trip);

      // Create trip items and price history
      await db.tripItems.bulkPut(tripItemRecords);
      await db.priceHistory.bulkPut(priceHistoryRecords);
    },
  );

  return {
    tripId,
    storeCreated,
    itemsCreated,
    itemsMatched,
    itemsMissingBarcode,
  };
}
