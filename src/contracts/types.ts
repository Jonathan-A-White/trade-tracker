export type UnitType = "each" | "per_lb";
export type TripStatus = "active" | "completed";

export interface Store {
  id: string;
  name: string;
  city?: string;
  state?: string;
  notes?: string;
  createdAt: number;
  updatedAt: number;
}

export interface Item {
  id: string;
  barcode: string;
  name: string;
  currentPrice: number;
  unitType: UnitType;
  category?: string;
  /** When he last typed a different price on the item's page: it counts as a pricing of the item. */
  pricedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface Trip {
  id: string;
  storeId: string;
  status: TripStatus;
  startedAt: number;
  endedAt?: number;
  scannedSubtotal: number;
  actualTotal?: number;
  budget?: number;
  note?: string;
  /** What the last receipt reconcile found, kept so End Trip shows the same lists when he comes back. */
  receiptReconcile?: ReceiptReconcileRecord;
  /** A receipt sent to the factory and not yet answered; kept so the wait survives leaving the page or restarting the app. */
  receiptPending?: ReceiptPending;
  createdAt: number;
  updatedAt: number;
}

export interface TripItem {
  id: string;
  tripId: string;
  itemId: string;
  price: number;
  quantity: number;
  weightLbs?: number;
  lineTotal: number;
  onSale: boolean;
  /** Tax override: true = force taxable, false = force exempt, undefined = use heuristic */
  taxOverride?: boolean;
  /** Bottle/container deposit total for this line (e.g., CT $0.05/can × 12 = 0.60). Added on top of lineTotal. */
  bottleDeposit?: number;
  /** True while the line is only a pending factory lookup (no price yet); such a line is left out of totals. */
  pending?: true;
  /**
   * Set when a factory answer filled the line: "check" when the tag gave a price
   * the shopper should look at, "add" when it gave none. Cleared by a tap or an edit.
   */
  priceFlag?: "check" | "add";
  /**
   * Set when the line's price is a best guess (the item's past price, or the factory's
   * estimate) because no tag price came; it counts in totals. `basis` says what it rests on.
   * Cleared when a receipt or a hand edit gives the real price.
   */
  guess?: { basis: string };
  addedAt: number;
}

export type PendingLookupStatus =
  | "waiting-to-send"
  | "at-the-factory"
  | "ready"
  | "applied"
  | "failed";

/**
 * What a lookup asks of the factory: the whole item from a new product, only the price of a known
 * item from its shelf tag, or an estimated price of a known item from its name alone (no photos;
 * 'Use an estimate' on a line whose price he judges wrong).
 */
export type LookupMode = "new-item" | "price-only" | "estimate";

/** A photographed product waiting for the factory to name and price it. */
export interface PendingLookup {
  id: string;
  barcode: string;
  tripId: string;
  /** The itemId its pending TripItem carries: a placeholder until the line is filled, then the real item. A price-only or estimate lookup carries the known item's id and has no pending line. */
  itemId: string;
  /** Absent on lookups made before price-only existed: those are "new-item". */
  mode?: LookupMode;
  photos: Blob[];
  status: PendingLookupStatus;
  gristTxid?: string;
  /** When the grist went out. The waits are read from this stored time, so closing the app does not restart them; absent on lookups sent before it was kept (their `createdAt` stands in). */
  sentAt?: number;
  /** When the runner sent it a second time, having heard nothing; it sends a lookup again only once. */
  resentAt?: number;
  /** Sent twice and still no answer: the line says it did not come back and offers Try again. The runner goes on listening. */
  notBack?: true;
  answer?: string;
  error?: string;
  /** A price-only lookup the factory answered without a price: nothing changed, and the shopper is told until they dismiss it. */
  noPrice?: true;
  createdAt: number;
}

/** The item-from-photos answer 1.0 (schemas/item-from-photos-answer-1.0.schema.json). */
export interface ItemFromPhotosAnswer {
  name: string;
  category: string;
  unitType: UnitType;
  /** The tag price only; null when no readable tag. */
  price: number | null;
  /** Best guess in dollars (per unitType) from what the item is; given whenever price is null. */
  estimatedPrice?: number;
  /** One short line: what estimatedPrice is based on. */
  estimateNote?: string;
  size?: string;
  /** Net weight in lb read from a per-pound label; only for a per_lb item whose label shows it. */
  weightLbs?: number;
  confidence: "high" | "medium" | "low";
  notes?: string;
}

/**
 * One trip line as the receipt-reconcile request sends it, a short row to fit the 10 KB record
 * (schemas/receipt-reconcile-input-2.0.schema.json): [tripItemId, name, price, quantity, weightLbs].
 * The barcode, unit type, sale flag and bottle deposit stay on the app's own lines.
 */
export type ReceiptReconcileRequestLine = [
  tripItemId: string,
  name: string,
  price: number,
  quantity: number,
  weightLbs: number | null,
];

/** The receipt-reconcile input 2.0 (schemas/receipt-reconcile-input-2.0.schema.json). */
export interface ReceiptReconcileRequest {
  store: string;
  lines: ReceiptReconcileRequestLine[];
}

/** One printed receipt line of the receipt-reconcile answer. */
export interface ReceiptReconcileAnswerLine {
  text: string;
  price: number;
  quantity: number;
  weightLbs: number | null;
  /** The request line this receipt line is, or null when unmatched or unsure. */
  tripItemId: string | null;
  confidence: "high" | "medium" | "low";
}

/** The receipt-reconcile answer 1.0 (schemas/receipt-reconcile-answer-1.0.schema.json). */
export interface ReceiptReconcileAnswer {
  store: string | null;
  /** YYYY-MM-DD */
  date: string | null;
  subtotal: number | null;
  tax: number | null;
  total: number | null;
  lines: ReceiptReconcileAnswerLine[];
  unreadable: string | null;
}

/** One trip line the receipt changed: the unit price (and count or weight) before and after. */
export interface ReceiptChange {
  tripItemId: string;
  name: string;
  oldPrice: number;
  newPrice: number;
  oldQuantity: number;
  newQuantity: number;
  oldWeightLbs: number | null;
  newWeightLbs: number | null;
  /** True when the old price was a best guess, not a tag or earlier receipt price. */
  wasGuess?: true;
}

/** A receipt line he placed as a new item: the trip line it became. */
export interface ReceiptAddedLine {
  tripItemId: string;
  name: string;
  price: number;
}

/** A receipt-reconcile grist in flight: what the app needs to fetch its answer and check it later. */
export interface ReceiptPending {
  /** The grist's txid, to ask the factory for the answer. */
  txid: string;
  /** When it was sent (epoch ms). */
  sentAt: number;
  /** What was sent, so the answer is checked against the same trip lines. */
  request: ReceiptReconcileRequest;
  /** Set when the factory refused or could not read it; nothing more is awaited. */
  error?: string;
}

/** A trip's receipt reconcile, as applied: kept on the trip (no index) so End Trip can be left and reopened. */
export interface ReceiptReconcileRecord {
  changes: ReceiptChange[];
  /** Receipt lines not (yet) placed on a trip line; he matches each to a line or adds it as a new item. */
  unmatched: ReceiptReconcileAnswerLine[];
  /** Receipt lines he added as new items. */
  added: ReceiptAddedLine[];
  /** The trip lines a receipt line is, so the others are 'Not on receipt'. */
  matchedTripItemIds: string[];
  /**
   * The trip lines that were still pending factory lookups when the answer was applied, so the
   * request never carried them. When one lands, an unmatched receipt line that fits it is placed.
   */
  stillAtFactoryIds?: string[];
  total: number | null;
  unreadable: string | null;
}

export interface PriceHistoryEntry {
  id: string;
  itemId: string;
  storeId: string;
  tripItemId: string;
  /** The trip it was paid on, so deleting the trip finds it once its line is gone; rows saved before mw-mr4xgrw.296 have none. */
  tripId?: string;
  price: number;
  recordedAt: number;
}

export type CreateStoreInput = Omit<Store, "id" | "createdAt" | "updatedAt">;
export type CreateItemInput = Omit<Item, "id" | "createdAt" | "updatedAt">;
export type CreateTripInput = Omit<
  Trip,
  | "id"
  | "status"
  | "endedAt"
  | "scannedSubtotal"
  | "actualTotal"
  | "createdAt"
  | "updatedAt"
>;
export type CreateTripItemInput = Omit<TripItem, "id" | "lineTotal" | "addedAt">;
export type CreatePendingLookupInput = Pick<
  PendingLookup,
  "barcode" | "tripId" | "photos"
> &
  (
    | { mode?: "new-item"; itemId?: undefined }
    | { mode: "price-only"; itemId: string }
  );
export type CreatePriceHistoryInput = Omit<PriceHistoryEntry, "id">;

/** Where the app's factory key stands: none made, wrapped but locked, unlocked, or unlocked and licensed. */
export type FactoryDoorState = "no-key" | "locked" | "unlocked" | "licensed";

/** What the app knows of its licence in the collection trade-tracker (bsv-kit's three words). */
export type FactoryLicence = "licensed" | "unlicensed" | "checking";

/** The YNAB budget this device is connected to, and how far each cached list has been read (YNAB's server_knowledge). One row, id "connection". */
export interface YnabConnection {
  id: "connection";
  budgetId: string;
  budgetName: string;
  connectedAt: number;
  categoriesKnowledge: number;
  accountsKnowledge: number;
  payeesKnowledge: number;
}

/** A YNAB category, cached with the name of its group. */
export interface YnabCategory {
  id: string;
  groupId: string;
  groupName: string;
  name: string;
  hidden: boolean;
  /** what is left in it this month, in dollars, as of the last read; absent before a read that gave it */
  balance?: number;
}

/** A YNAB account, cached. */
export interface YnabAccount {
  id: string;
  name: string;
  type: string;
  onBudget: boolean;
  closed: boolean;
}

/** A YNAB payee, cached. */
export interface YnabPayee {
  id: string;
  name: string;
  /** for a transfer payee, the account it moves money to (YNAB's transfer_account_id); null when YNAB gave none; absent on a row cached before it was kept */
  transferAccountId?: string | null;
}

/** A transaction the app enters in YNAB. `amount` is dollars spent (positive); the writer sends it as negative milliunits. */
export interface YnabTransactionInput {
  accountId: string;
  /** YYYY-MM-DD, the day of the trip */
  date: string;
  amount: number;
  payeeName?: string;
  /** the one category, when the transaction is not split */
  categoryId?: string;
  /** money moved to another of his own accounts (a card payment) instead of spent: the account, and YNAB's 'Transfer : <account>' payee that makes it one; no category */
  transfer?: { accountId: string; payeeId: string };
  /** a split: each part's dollars, adding up to `amount` */
  splits?: { categoryId: string; amount: number; memo?: string }[];
  /** the user's memo; the writer adds the marker 'TT:<local id>' to its tail */
  memo?: string;
}

/** A transaction to approve in YNAB, with the category to set; none leaves its category as it is (a split, a transfer). */
export interface YnabApproval {
  /** YNAB's own id of the transaction */
  id: string;
  categoryId?: string;
  /** the memo to write with the approval (Clean up's check read); none leaves YNAB's memo as it is */
  memo?: string;
}

/** What the check-read grind answers for a check image (grinds/check-read.json, answer 1.0). */
export interface CheckReadAnswer {
  /** who the check is made out to ('Pay to the order of'); empty when it cannot be read */
  payTo: string;
  /** the check's memo line; empty when there is none */
  memo: string;
  /** the budget category it suggests, named as the request listed it; left out when none fits */
  category?: string;
  confidence: "high" | "medium" | "low";
  why: string;
}

/** A check's image, kept on the device only (never sent to YNAB), with what the mill read from it. One per YNAB transaction. */
export interface CheckImage {
  /** YNAB's id of the check's transaction */
  transactionId: string;
  image: Blob;
  addedAt: number;
  /** the mill's read of the image, kept so it is not asked again */
  read?: CheckReadAnswer;
}

/** A transaction to put back as it was before an approval: unapproved, in its old category (null: it had none), and in its old memo when the approval wrote one. */
export interface YnabRestore {
  id: string;
  /** the category it had (null: none); left out for a split or transfer, whose category Approve never changed, so the restore sends none */
  categoryId?: string | null;
  /** the memo it had, put back too; left out when the approval wrote no memo (YNAB's memo is then not touched) */
  memo?: string;
}

/**
 * One doubled charge put right (Clean up's "Merge"): the bank's import (`keepId`) takes what Trade Tracker's own copy (`removeId`) held,
 * and that copy is deleted. A field left out is not changed on the bank's copy.
 */
export interface YnabMerge {
  keepId: string;
  removeId: string;
  categoryId?: string | null;
  /** the memo to put on the bank's copy (the marker 'TT:<local id>' with it) */
  memo?: string;
  /** a transfer's payee (YNAB's 'Transfer : <account>'), when the copy is a transfer */
  payeeId?: string;
}

/** A payee rule: unapproved transactions of this payee in the connected budget are approved into `categoryId` as they are read. */
export interface YnabPayeeRule {
  /** the payee's key (src/ynab/cleanup.ts payeeKey) */
  key: string;
  budgetId: string;
  /** the payee as YNAB names it, for the list */
  payee: string;
  categoryId: string;
  createdAt: number;
  /** how many transactions the rule has approved */
  approved: number;
  /** What each "Always" tap approved, as it was before (kept so Remove can offer to put them back long after the Undo's ten seconds); absent on a rule made before this was kept */
  alwaysRestores?: YnabRestore[];
}

/** A transaction a payee rule approved without his tapping, kept so Home can show it and Undo it (Home's "Approved for you"). One per YNAB transaction. */
export interface YnabRuleApproval {
  /** the YNAB transaction id */
  id: string;
  budgetId: string;
  /** the rule's payee key */
  ruleKey: string;
  /** the payee as YNAB names it */
  payee: string;
  /** milliunits, as YNAB holds it (negative: money out) */
  amount: number;
  /** YYYY-MM-DD, the transaction's date */
  date: string;
  /** the category the rule approved it into */
  categoryId: string;
  /** the category it had before (null: none), put back by Undo */
  previousCategoryId: string | null;
  approvedAt: number;
  /** Dollars the category lacked for it when the rule approved it (the category went over budget by this much); absent when it held enough or its balance was not known */
  shortBy?: number;
  /** Undone from Home: not listed again, and the rule leaves it alone while YNAB holds it unapproved */
  undone: boolean;
}

/** One write waiting in the YNAB outbox. `localId` names the transaction in this app (and is its marker in YNAB's memo). */
export type YnabWrite =
  | { kind: "create"; localId: string; transaction: YnabTransactionInput }
  | { kind: "update"; localId: string; transaction: YnabTransactionInput }
  | { kind: "delete"; localId: string };

/** A YNAB outbox row: the pwa-kit OutboxItem shape, keyed by clientId. */
export interface YnabOutboxItem {
  clientId: string;
  payload: YnabWrite;
  stage: "waiting" | "sending" | "sent" | "failed";
  queuedAt: number;
  attempts: number;
  nextAt?: number;
  reason?: string;
  sentAt?: number;
}

/** Where a locally entered transaction stands in YNAB: `startedAt` is when its create was first posted; `ynabId` is set once YNAB's answer (or a recheck) gave it. */
export interface YnabLink {
  localId: string;
  ynabId?: string;
  startedAt: number;
  /** set when the YNAB transaction is the bank's own import (the entry took it, or a merge moved the link to it): an update then leaves its cleared state and payee alone */
  bank?: true;
  /** the memo words the bank's import held when the entry took it ('' when it held none); an update with no memo of his own puts these back before the marker. Unknown after a merge or a retry that found the copy. */
  bankMemo?: string;
}

/** A card the family spends with, by its last four digits: whose it is and the YNAB account it maps to. */
export interface FamilyCard {
  id: string;
  /** exactly four digits; one card per last four */
  lastFour: string;
  /** a name, or "shared" */
  owner: string;
  /** a cached YNAB account's id */
  accountId?: string;
  createdAt: number;
}
