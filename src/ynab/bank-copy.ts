// The bank's own copy of a charge, and Trade Tracker's. YNAB's bank import puts a charge in with an import_id; what Trade Tracker enters
// has none and carries 'TT:<local id>' as the tail of its memo (src/ynab/writer.ts). The two meet in two places: before the writer creates
// (it sorts the bank's copy instead, if the import is already there) and in Clean up, which lists copies that doubled before it did.
import type { YnabTransactionWire } from "./types";

/** How many days apart the bank's date and the date he entered may be, for the two to be one charge. */
export const BANK_COPY_DAYS = 3;

const DAY_MS = 24 * 60 * 60_000;
const dayNumber = (date: string): number => Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);

/** `date` (YYYY-MM-DD) moved by a number of days. */
export function shiftDay(date: string, days: number): string {
  // eslint-disable-next-line pwa-kit-day/no-utc-day -- a true UTC key: the day is read as UTC midnight and written back in UTC, so no zone enters
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** How many days lie between two YYYY-MM-DD dates. */
export const daysApart = (a: string, b: string): number => Math.abs(dayNumber(a) - dayNumber(b));

const MARKER_TAIL = /(?:^|\s)(TT:\S+)$/;

/** The marker 'TT:<local id>' at the tail of a memo, or null: the memo of a transaction Trade Tracker entered. */
export const markerOf = (memo: string | null | undefined): string | null => MARKER_TAIL.exec(memo?.trim() ?? "")?.[1] ?? null;

/** Whether YNAB holds no category for it: none at all, or its own 'Uncategorized'. */
const noCategory = (t: YnabTransactionWire): boolean =>
  !(t.subtransactions && t.subtransactions.length > 0) && !t.transfer_account_id && (!t.category_id || (t.category_name ?? "").trim().toLowerCase() === "uncategorized");

/** A transaction the bank's import put in: it has an import_id and is not deleted. */
export const isBankImport = (t: YnabTransactionWire): boolean => typeof t.id === "string" && !t.deleted && !!t.import_id;

/** A bank import nobody has sorted: not approved, or still without a category. */
export const isUnsorted = (t: YnabTransactionWire): boolean => t.approved !== true || noCategory(t);

/** The same charge as far as account, amount and date can say. */
export const sameCharge = (a: YnabTransactionWire, b: { account_id: string; amount: number; date: string }): boolean =>
  a.account_id === b.account_id && a.amount === b.amount && daysApart(a.date, b.date) <= BANK_COPY_DAYS;

/** The pairs where Trade Tracker's own copy and the bank's import of one charge both stand. */
export interface DoubledPair {
  /** the copy Trade Tracker entered */
  tracker: YnabTransactionWire;
  /** the bank's import */
  bank: YnabTransactionWire;
}

/**
 * Trade Tracker's copies (a TT marker at the tail of the memo, no import_id) each with the one bank import of the same account and
 * amount within BANK_COPY_DAYS (no TT marker, or the very same one, which a merge cut short leaves). A copy with no import, or with
 * two or more that fit it, or an import that two copies fit, is left out: it is not clear which belongs to which. Oldest first.
 */
export function doubledPairs(rows: readonly YnabTransactionWire[]): DoubledPair[] {
  const live = rows.filter((r) => typeof r.id === "string" && !r.deleted);
  const trackers = live.filter((r) => !r.import_id && markerOf(r.memo) !== null);
  const imports = live.filter((r) => !!r.import_id);
  const candidates = (t: YnabTransactionWire) => imports.filter((b) => sameCharge(b, t) && (markerOf(b.memo) === null || markerOf(b.memo) === markerOf(t.memo)));
  const taken = new Map<string, number>();
  for (const t of trackers) for (const b of candidates(t)) taken.set(b.id!, (taken.get(b.id!) ?? 0) + 1);
  return trackers
    .flatMap((tracker) => {
      const fits = candidates(tracker);
      return fits.length === 1 && taken.get(fits[0]!.id!) === 1 ? [{ tracker, bank: fits[0]! }] : [];
    })
    .sort((a, b) => (a.bank.date < b.bank.date ? -1 : a.bank.date > b.bank.date ? 1 : a.bank.id! < b.bank.id! ? -1 : 1));
}
