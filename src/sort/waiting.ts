// The charges waiting to be sorted, and the ones sorted today, as this phone sees them. The feed is the family's (every phone
// sees every alert); what is this phone's own is kept on the device: whose phone it is, what it handed to the other person,
// and what it sorted.
import { ANYONE, type CardBook } from "@/family/cards";
import type { FamilyAlert } from "@/family/alerts-client";
import type { FamilyCard, YnabCategory } from "@/contracts/types";

/** Whose phone this is: one of the names the cards were added with. Device-only. */
export const ME_KEY = "tradetracker-family-me";
/** The alerts this phone said were not its person's. Device-only. */
export const HANDED_KEY = "tradetracker-sort-handed";
/** What was sorted lately, by this phone or seen gone from the feed. Device-only. */
export const SORTED_KEY = "tradetracker-sort-sorted";
/** The alerts this phone dropped (not a real charge: nothing was written to YNAB). Device-only. */
export const DROPPED_KEY = "tradetracker-sort-dropped";
/** The alerts this phone kept after they were marked a possible duplicate hold: the mark is cleared. Device-only. */
export const NOT_DUPLICATE_KEY = "tradetracker-sort-not-duplicate";
/** The window event sent when any of what this phone keeps of sorting changes, so every screen reads them again. */
export const SORT_CHANGED = "tradetracker-sort-changed";

/** A card's owner word for a card both people use. */
export const SHARED = "shared";
/** A sorted record is kept this long (it is only shown for today). */
const KEEP_MS = 2 * 24 * 60 * 60_000;

/** One charge waiting to be sorted. */
export interface WaitingCharge {
  alert: FamilyAlert;
  /** dollars, parsed from the alert's amount */
  amount: number;
  merchant: string;
  /** whose card: a name, 'shared' or 'anyone' */
  owner: string;
  /** this phone's person should sort it: their card, a shared one or one no card names, and not handed off */
  mine: boolean;
  /** this phone handed it to the other person */
  handed: boolean;
  /** a twin (same card, merchant and amount, within DUPLICATE_WINDOW_MS) is waiting before it or is already sorted: possibly a hold that will drop */
  duplicate: boolean;
}

/** A charge sorted: by this phone (`by` is its person) or by another phone (seen gone from the feed). */
export interface SortedRecord {
  id: string;
  amount: number;
  merchant: string;
  by: string;
  at: number;
  /** the card's last four, when the alert had one (to find a twin of a later charge) */
  last4?: string;
  /** when the charge happened as the alert said (epoch ms), when it said */
  happened?: number;
  /** `by` stands in: the record was made before the family's cards were read, and is named when they are (nameSorted) */
  unnamed?: true;
}

/** Two catches on the same card with the same merchant and amount this close are taken for one charge shown twice. The window is the Governor's to confirm. */
export const DUPLICATE_WINDOW_MS = 10 * 60_000;

/** What marks and sweeps waitingCharges is given beyond the ids it hides. */
export interface WaitingMarks {
  /** alerts this phone dropped: out of the list, and no twin to another */
  dropped?: ReadonlySet<string>;
  /** alerts this phone kept: never marked a possible duplicate */
  kept?: ReadonlySet<string>;
  /** the charges sorted lately: a waiting catch with a twin among them is marked */
  sortedRecords?: readonly SortedRecord[];
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The dollars of an alert's amount ("42.17", "$1,042.17", "0.00"); null when it is no amount. Zero is an amount: a card
 * verification comes as $0.00 and must still be seen (and Dropped); an empty string or a negative is not one.
 */
export function parseAmount(amount: string | undefined): number | null {
  if (amount === undefined || amount.replace(/[$,\s]/g, "") === "") return null;
  const value = Number(amount.replace(/[$,\s]/g, ""));
  return Number.isFinite(value) && value >= 0 ? Math.round(value * 100) / 100 : null;
}

/**
 * What the bank feed calls a temporary authorization: a card check or a pre-authorization that is reversed, never a charge to
 * sort ('GOOGLE*GPAY TEMP MOUNTAIN VIEW USA' for $1.00 is the one seen). Matched on the descriptor, whole words only, so a shop
 * called Tempe Market or Authentic Pizza is still a charge. A hold that settles posts as a new alert under the shop's own name.
 */
const HOLD_WORDS: readonly RegExp[] = [
  /\bGPAY\s+TEMP\b/i, // Google Pay's card check
  /\*\s*TEMP\b/i, // 'ACME*TEMP 123'
  /\bTEMP(ORARY)?\s+(AUTH(ORI[SZ]ATION)?|HOLD)\b/i, // 'APPLE PAY TEMP AUTH', 'HERTZ TEMP HOLD'
  /\bPRE-?\s?AUTH(ORI[SZ]ATION|ORI[SZ]ED)?\b/i, // a petrol pump's 'PRE-AUTH'
  /\bAUTH(ORI[SZ]ATION)?\s+HOLD\b/i, // a hotel's or car rental's 'AUTHORIZATION HOLD'
  /\bCARD\s+VERIFICATION\b/i,
];

/**
 * True when the alert is a temporary authorization: nothing to sort, it drops off by itself. An alert Postern marks kind 'hold' is
 * one already; a kind 'charge' is one when its descriptor says so.
 */
export function isTemporaryHold(alert: FamilyAlert): boolean {
  if (alert.kind === "hold") return true;
  if (alert.kind !== "charge") return false;
  const merchant = alert.merchant ?? "";
  return HOLD_WORDS.some((word) => word.test(merchant));
}

/** A hold is still shown for this long after it happened, then it drops off by itself. */
export const HOLD_SHOW_MS = KEEP_MS;

/** The temporary holds worth a quiet line: those of the last two days (an alert with no time counts as new), newest first. */
export function temporaryHolds(alerts: readonly FamilyAlert[], now: Date = new Date()): FamilyAlert[] {
  return alerts
    .filter((alert) => {
      if (!isTemporaryHold(alert) || parseAmount(alert.amount) === null) return false;
      const at = alert.when ? Date.parse(alert.when) : NaN;
      return Number.isNaN(at) || now.getTime() - at < HOLD_SHOW_MS;
    })
    .sort((a, b) => b.seq - a.seq);
}

/**
 * The charges waiting, this phone's person's first: their own card's, a shared card's, and an unknown card's (both are
 * pinged for those); then the other person's. Newest first within each. `me` null: every charge is this phone's.
 */
export function waitingCharges(
  alerts: readonly FamilyAlert[],
  book: CardBook,
  me: string | null,
  handed: ReadonlySet<string>,
  sorted: ReadonlySet<string> = new Set(),
  marks: WaitingMarks = {},
): WaitingCharge[] {
  const dropped = marks.dropped ?? new Set<string>();
  const kept = marks.kept ?? new Set<string>();
  const charges: WaitingCharge[] = [];
  for (const alert of alerts) {
    if (alert.kind !== "charge" || sorted.has(alert.id) || dropped.has(alert.id) || isTemporaryHold(alert)) continue;
    const amount = parseAmount(alert.amount);
    if (amount === null) continue;
    const owner = book.owner(alert.last4);
    const isHanded = handed.has(alert.id);
    const ours = me === null || same(owner, me) || same(owner, SHARED) || owner === ANYONE;
    charges.push({ alert, amount, merchant: alert.merchant?.trim() || "A charge", owner, mine: ours && !isHanded, handed: isHanded, duplicate: false });
  }
  for (const charge of charges) {
    charge.duplicate = !kept.has(charge.alert.id) && hasTwin(charge, charges, marks.sortedRecords ?? []);
  }
  return charges.sort((a, b) => Number(b.mine) - Number(a.mine) || b.alert.seq - a.alert.seq);
}

/** When an alert happened, in epoch ms; NaN when it does not say. */
function happenedAt(alert: FamilyAlert): number {
  return alert.when ? Date.parse(alert.when) : NaN;
}

/**
 * Whether a charge has a twin: another waiting catch that came before it (or the same moment, with a lower seq), or a charge already sorted, on
 * the same card with the same merchant and amount, within DUPLICATE_WINDOW_MS. A catch with no time or no card has none: nothing says it is one.
 */
function hasTwin(charge: WaitingCharge, charges: readonly WaitingCharge[], records: readonly SortedRecord[]): boolean {
  const { alert, amount, merchant } = charge;
  const last4 = alert.last4?.trim();
  const at = happenedAt(alert);
  if (!last4 || Number.isNaN(at)) return false;
  const near = (other: number) => Math.abs(at - other) <= DUPLICATE_WINDOW_MS;
  const waitingTwin = charges.some((other) => {
    if (other === charge || other.alert.last4?.trim() !== last4 || other.amount !== amount || !same(other.merchant, merchant)) return false;
    const otherAt = happenedAt(other.alert);
    if (Number.isNaN(otherAt) || !near(otherAt)) return false;
    return otherAt < at || (otherAt === at && other.alert.seq < alert.seq);
  });
  if (waitingTwin) return true;
  return records.some(
    (record) =>
      record.id !== alert.id &&
      record.last4?.trim() === last4 &&
      record.amount === amount &&
      same(record.merchant, merchant) &&
      record.happened !== undefined &&
      near(record.happened),
  );
}

/** The people the cards name (not 'shared'), in the order first named. */
export function people(owners: readonly string[]): string[] {
  const found: string[] = [];
  for (const owner of owners) {
    const name = owner.trim();
    if (name && !same(name, SHARED) && !same(name, ANYONE) && !found.some((f) => same(f, name))) found.push(name);
  }
  return found;
}

/** The other person of a family of two, when the cards name exactly one besides `me`; null otherwise. */
export function otherPerson(owners: readonly string[], me: string | null): string | null {
  const others = people(owners).filter((name) => me === null || !same(name, me));
  return others.length === 1 ? others[0]! : null;
}

/** The most last fours the backend takes in a subscription's list (Postern's POST /api/push/subscribe). */
export const MAX_OWN_CARDS = 32;

/**
 * The last fours this phone's person is pinged about with the amount and store: their own cards and the shared ones, never the
 * other person's, and not a card owned by 'anyone' (the backend sends an unlisted card to every phone). `me` null: none.
 */
export function ownLastFours(cards: readonly FamilyCard[], me: string | null): string[] {
  if (me === null) return [];
  const own = cards.filter((card) => same(card.owner, me) || same(card.owner, SHARED)).map((card) => card.lastFour);
  return [...new Set(own)].sort().slice(0, MAX_OWN_CARDS);
}

/** The YNAB date (YYYY-MM-DD, this phone's day) of a charge: when the alert says it happened, or today. */
export function chargeDate(when: string | undefined, now: Date = new Date()): string {
  const at = when ? new Date(when) : now;
  const day = Number.isNaN(at.getTime()) ? now : at;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

/** When a charge happened, in words: '2:14 PM' today, 'Yesterday 2:14 PM', 'Oct 28, 2:14 PM'. */
export function whenLine(when: string | undefined, now: Date = new Date()): string | null {
  if (!when) return null;
  const at = new Date(when);
  if (Number.isNaN(at.getTime())) return null;
  const time = at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const days = Math.round((startOfDay(now) - startOfDay(at)) / 86_400_000);
  if (days === 0) return time;
  if (days === 1) return `Yesterday ${time}`;
  return `${at.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${time}`;
}

function startOfDay(at: Date): number {
  return new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
}

/** Dollars as the sheet says them: '$43.12'. */
export function money(dollars: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(dollars);
}

/** Dollars rounded to the dollar, for a balance at a glance: '$212'. */
export function wholeMoney(dollars: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0, minimumFractionDigits: 0 }).format(dollars);
}

/** How short a category is for `amount`: the dollars it lacks, or null when it holds enough (or its balance is not known). */
export function shortBy(category: YnabCategory, amount: number): number | null {
  if (category.balance === undefined) return null;
  const lack = Math.round((amount - category.balance) * 100) / 100;
  return lack > 0 ? lack : null;
}

/** What is left in a category, in words: '$212 left', 'nothing left'. */
export function leftLine(balance: number): string {
  return balance > 0.5 ? `${wholeMoney(balance)} left` : "nothing left";
}

// --- what this phone keeps -------------------------------------------------------------------------------------------

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const storage = (): Store | null => (typeof localStorage === "undefined" ? null : localStorage);

function changed(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(SORT_CHANGED));
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = storage()?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function readMe(): string | null {
  const me = storage()?.getItem(ME_KEY)?.trim();
  return me ? me : null;
}

export function writeMe(name: string | null): void {
  if (name && name.trim()) storage()?.setItem(ME_KEY, name.trim());
  else storage()?.removeItem(ME_KEY);
  changed();
}

export function readHanded(): Set<string> {
  const ids = readJson<unknown>(HANDED_KEY, []);
  return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
}

/** Hands a charge to the other person: it leaves this phone's own part of Waiting. */
export function handOff(id: string): void {
  const ids = readHanded();
  ids.add(id);
  storage()?.setItem(HANDED_KEY, JSON.stringify([...ids].slice(-200)));
  changed();
}

/** Takes a handed charge back. */
export function takeBack(id: string): void {
  const ids = readHanded();
  if (!ids.delete(id)) return;
  storage()?.setItem(HANDED_KEY, JSON.stringify([...ids]));
  changed();
}

function readIds(key: string): Set<string> {
  const ids = readJson<unknown>(key, []);
  return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
}

function addId(key: string, id: string): void {
  const ids = readIds(key);
  if (ids.has(id)) return;
  ids.add(id);
  storage()?.setItem(key, JSON.stringify([...ids].slice(-200)));
  changed();
}

/** The alerts this phone dropped. */
export function readDropped(): Set<string> {
  return readIds(DROPPED_KEY);
}

/** Drops a catch: it leaves the list on this phone, and nothing is written to YNAB or claimed from the family's feed. */
export function dropCharge(id: string): void {
  addId(DROPPED_KEY, id);
}

/** The alerts this phone kept after they were marked a possible duplicate hold. */
export function readKept(): Set<string> {
  return readIds(NOT_DUPLICATE_KEY);
}

/** Keeps a marked catch: the mark is cleared and the catch stays to sort. */
export function keepCharge(id: string): void {
  addId(NOT_DUPLICATE_KEY, id);
}

export function readSorted(now: number = Date.now()): SortedRecord[] {
  const rows = readJson<unknown>(SORTED_KEY, []);
  if (!Array.isArray(rows)) return [];
  return rows.filter(
    (r): r is SortedRecord =>
      typeof r === "object" && r !== null && typeof r.id === "string" && typeof r.by === "string" && typeof r.at === "number" && now - r.at < KEEP_MS,
  );
}

/** Keeps that a charge was sorted (once per charge: the first record stands). */
export function recordSorted(records: readonly SortedRecord[]): void {
  if (records.length === 0) return;
  const kept = readSorted();
  const known = new Set(kept.map((r) => r.id));
  const added = records.filter((r) => !known.has(r.id));
  if (added.length === 0) return;
  storage()?.setItem(SORTED_KEY, JSON.stringify([...kept, ...added]));
  changed();
}

/** Names the records made before the family's cards were read; `by` null (the cards do not say who) leaves their stand-in. */
export function nameSorted(by: string | null): void {
  const kept = readSorted();
  if (!kept.some((r) => r.unnamed)) return;
  const named = kept.map(({ unnamed, ...record }) => (unnamed && by !== null ? { ...record, by } : record));
  storage()?.setItem(SORTED_KEY, JSON.stringify(named));
  changed();
}

/** The records of today (this phone's day), newest first. */
export function sortedToday(records: readonly SortedRecord[], now: Date = new Date()): SortedRecord[] {
  const start = startOfDay(now);
  return records.filter((r) => r.at >= start).sort((a, b) => b.at - a.at);
}
