// "Not saved": the charges Done took from the family's list but could not write to the outbox (src/sort/unsaved.ts). Each stands until
// Try again makes the write (the same write under the same local id, so never twice) or Dismiss forgets it. Home draws them all; the
// sheet of a charge that has gone from the feed draws its own.
import { useState } from "react";
import type { FamilyFeed } from "./sort-context";
import { forgetUnsaved, keepUnsaved, noteWritten, type UnsavedCharge } from "./unsaved";
import { money } from "./waiting";

const ROW = "flex flex-col gap-1 rounded-lg bg-white dark:bg-gray-800 border border-red-200 dark:border-red-900 px-3 py-2";
const SMALL_BUTTON = "min-h-12 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-4 text-sm font-medium text-gray-800 dark:text-gray-100 disabled:opacity-50";

/** The charges with a Try again in flight: Home's line and the sheet's are the same write. */
const trying = new Set<string>();

async function tryAgain(entry: UnsavedCharge, family: FamilyFeed): Promise<void> {
  const { charge, input, reason } = entry;
  const id = charge.alert.id;
  if (!family.writer || trying.has(id)) return;
  trying.add(id);
  let claimed = entry.claimed;
  let release = () => {};
  try {
    if (!claimed) {
      const take = await family.takeCharge(charge.alert);
      const { taken } = take;
      release = take.release;
      // another phone has taken it meanwhile: writing it here would enter it twice
      if (taken === "gone") return forgetUnsaved(id);
      claimed = taken === "claimed";
      // kept as taken before the write: a feed read after the app is opened again must not put it down to another phone
      if (claimed) keepUnsaved({ ...entry, claimed });
    }
    try {
      await family.writer.create(input, { localId: `alert-${id}` });
    } catch (err) {
      keepUnsaved({ ...entry, claimed, reason: err instanceof Error && err.message ? err.message : reason });
      return;
    }
    await noteWritten({ ...entry, claimed }, family.sortedHere);
  } finally {
    release();
    trying.delete(id);
  }
}

export function UnsavedList({ entries, family, onDismissed }: { entries: readonly UnsavedCharge[]; family: FamilyFeed; onDismissed?: () => void }) {
  const [busy, setBusy] = useState(false);

  function dismiss({ charge, claimed }: UnsavedCharge) {
    // a taken charge leaves this phone's list with its line: the next feed read must not put it down to another phone
    if (claimed) family.feed.forget(charge.alert.id);
    forgetUnsaved(charge.alert.id);
    onDismissed?.();
  }

  async function retry(entry: UnsavedCharge) {
    setBusy(true);
    try {
      await tryAgain(entry, family);
    } finally {
      setBusy(false);
    }
  }

  return (
    <ul aria-label="Not saved" className="space-y-2">
      {entries.map((entry) => (
        <li key={entry.charge.alert.id} className={ROW}>
          <span className="break-words text-base text-gray-900 dark:text-gray-100">{`${money(entry.charge.amount)} at ${entry.charge.merchant} was not saved.`}</span>
          <span className="text-sm text-red-700 dark:text-red-400">{entry.reason}</span>
          <span className="flex flex-wrap gap-2">
            <button type="button" disabled={!family.writer || busy} onClick={() => void retry(entry)} className={SMALL_BUTTON}>
              Try again
            </button>
            <button type="button" disabled={busy} onClick={() => dismiss(entry)} className={SMALL_BUTTON}>
              Dismiss
            </button>
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Home's standing lines; nothing when every write was made. */
export function UnsavedCharges({ family }: { family: FamilyFeed }) {
  if (family.unsaved.length === 0) return null;
  return (
    <section aria-label="Not saved" className="space-y-2">
      <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">Not saved · {family.unsaved.length}</h2>
      <UnsavedList entries={family.unsaved} family={family} />
    </section>
  );
}
