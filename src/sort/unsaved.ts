// The charges Done takes and has not written yet. The write is kept here before the claim goes out and forgotten once it is made, so
// an app closed in between still has it; one that failed (the phone would not keep the transaction) stays too. Either way the charge
// may be off the family's list and not in YNAB, so this phone keeps the write itself until it is made (Home's "Not saved", with Try
// again) or dismissed. While this run of the app is still writing one that has not failed, it is not shown (sort-context.tsx).
// A transfer YNAB already holds has nothing to write (`input` null): only its claim is kept, so that an app closed during it names
// no other phone. It is never shown, and is forgotten once the feed no longer lists the charge.
import { rememberAccount } from "@/family/cards";
import type { YnabTransactionInput } from "@/contracts/types";
import { learnChoice, recordCharge } from "./suggest";
import { SORT_CHANGED, type WaitingCharge } from "./waiting";

/** The writes not made, oldest first. Device-only. */
export const UNSAVED_KEY = "tradetracker-sort-unsaved";

/** One write not made, with all that Done would have done once it was made. */
export interface UnsavedCharge {
  charge: WaitingCharge;
  /** null: there is nothing to write */
  input: YnabTransactionInput | null;
  /** the family's feed gave the charge to this phone; false: it was out of reach, and the charge is still everybody's */
  claimed: boolean;
  /** this phone sent a claim and never heard the answer, so a charge gone from the feed may be its own claim's doing */
  asked?: boolean;
  /** why the last try failed; empty when none has (it is being written, or the app was closed before it was) */
  reason: string;
  /** what the sort records to suggest from; null for a transfer, which is no charge sorted into a category */
  sortedInto: { category: string; amount: number }[] | null;
  /** the category he changed the suggestion to, to be taught for the merchant */
  teach: { id: string; name: string } | null;
  /** the account he chose for a card the book did not map */
  account: { lastFour: string; accountId: string } | null;
}

/** A write not made: what "Not saved" shows. */
export type UnsavedWrite = UnsavedCharge & { input: YnabTransactionInput };

/** Held here when the phone's storage would not take the list either: it then lasts as long as the app is open. */
let held: string | null = null;

/** The list as kept, a string that changes whenever it does. */
export function unsavedSnapshot(): string {
  if (held !== null) return held;
  try {
    return localStorage.getItem(UNSAVED_KEY) ?? "";
  } catch {
    return "";
  }
}

export function parseUnsaved(raw: string): UnsavedCharge[] {
  try {
    const rows = JSON.parse(raw || "[]") as unknown;
    if (!Array.isArray(rows)) return [];
    return rows.filter((r): r is UnsavedCharge => typeof (r as UnsavedCharge | null)?.charge?.alert?.id === "string" && typeof (r as UnsavedCharge).input === "object");
  } catch {
    return [];
  }
}

export function readUnsaved(): UnsavedCharge[] {
  return parseUnsaved(unsavedSnapshot());
}

function write(list: UnsavedCharge[]): void {
  const raw = JSON.stringify(list);
  try {
    if (list.length === 0) localStorage.removeItem(UNSAVED_KEY);
    else localStorage.setItem(UNSAVED_KEY, raw);
    held = null;
  } catch {
    held = raw;
  }
  window.dispatchEvent(new Event(SORT_CHANGED));
}

/** Keeps a write not made, in place of any kept for the same charge. */
export function keepUnsaved(entry: UnsavedCharge): void {
  const list = readUnsaved();
  const at = list.findIndex((u) => u.charge.alert.id === entry.charge.alert.id);
  write(at < 0 ? [...list, entry] : list.map((u, i) => (i === at ? entry : u)));
}

export function findUnsaved(alertId: string): UnsavedCharge | undefined {
  return readUnsaved().find((u) => u.charge.alert.id === alertId);
}

/** Changes what is kept of a charge's write; nothing when none is kept. */
export function patchUnsaved(alertId: string, patch: Partial<Pick<UnsavedCharge, "claimed" | "asked">>): void {
  const entry = findUnsaved(alertId);
  if (entry) keepUnsaved({ ...entry, ...patch });
}

/** Forgets the write kept for a charge: it was made, or he dismissed it. */
export function forgetUnsaved(alertId: string): void {
  const list = readUnsaved();
  const left = list.filter((u) => u.charge.alert.id !== alertId);
  if (left.length !== list.length) write(left);
}

/** What Done does once the write is made: keeps the card's account, the sort, and what the sort teaches. */
export async function noteWritten(entry: Omit<UnsavedCharge, "asked" | "reason" | "input">, sortedHere: (charge: WaitingCharge, claimed: boolean) => void): Promise<void> {
  const { charge, account, sortedInto, teach, claimed } = entry;
  // the account he chose is kept for the card's next charge; failing to keep it loses nothing sent
  if (account) await rememberAccount(account.lastFour, account.accountId).catch((err: unknown) => console.warn(`The account for the card ending ${account.lastFour} was not kept, so the next charge on it asks again.`, err));
  sortedHere(charge, claimed);
  forgetUnsaved(charge.alert.id);
  if (!sortedInto) return;
  recordCharge(charge.merchant, charge.amount, sortedInto);
  if (teach) learnChoice(charge.alert.merchant ?? "", teach);
}
