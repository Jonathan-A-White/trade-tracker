// "Not saved": the charges Done took from the family's list but did not write to the outbox (src/sort/unsaved.ts). Each stands until
// Try again makes the write (the same write under the same local id, so never twice) or Dismiss forgets it. Home draws them all; the
// sheet of a charge that has gone from the feed draws its own. A write YNAB has and this phone could not note says that instead,
// and its Try again is the note alone; refused after he leaves, the app's notice says it (useSayIfLeft).
import { useState } from "react";
import { ownWords } from "@/core/own-words";
import { useSayIfLeft } from "@/hooks/use-save";
import type { FamilyFeed } from "./sort-context";
import { findUnsaved, forgetUnsaved, keepNoteOwed, keepUnsaved, noteAgain, noteFailedWords, noteWritten, type UnsavedWrite } from "./unsaved";
import { money } from "./waiting";

const ROW = "flex flex-col gap-1 rounded-lg bg-white dark:bg-gray-800 border border-red-200 dark:border-red-900 px-3 py-2";
const SMALL_BUTTON = "min-h-12 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-4 text-sm font-medium text-gray-800 dark:text-gray-100 disabled:opacity-50";

/** Said of a write that never failed: the app was closed while it was being made. */
const CLOSED_REASON = "The app was closed before this was saved.";

async function tryAgain(entry: UnsavedWrite, family: FamilyFeed, sayIfLeft: ReturnType<typeof useSayIfLeft>): Promise<void> {
  const { charge } = entry;
  const id = charge.alert.id;
  const noteRefused = (err: unknown) => {
    console.error(err);
    sayIfLeft(err, noteFailedWords(charge), () => noteAgain(id, family.sortedHere));
  };
  if (entry.written) {
    // YNAB has it: nothing is taken or written
    await noteAgain(id, family.sortedHere).catch(noteRefused);
    return;
  }
  const { input } = entry;
  // Home's line and the sheet's are the same write
  if (!family.writer || family.holding(id) !== null) return;
  // with a reason, so that the line stands while it is tried
  const kept = { charge, input, sortedInto: entry.sortedInto, teach: entry.teach, account: entry.account };
  const reason = entry.reason || CLOSED_REASON;
  keepUnsaved({ ...entry, reason });
  const { taken, lookFirst, release } = await family.takeCharge(charge.alert, kept);
  // another phone has taken it meanwhile: writing it here would enter it twice
  if (taken === "gone") return;
  const claimed = taken === "claimed";
  try {
    try {
      await family.writer.create(input, { localId: `alert-${id}`, ...(lookFirst ? { lookFirst } : {}) });
    } catch (err) {
      console.error(err);
      // what the claim's answer, however late, has said of it since stands
      keepUnsaved({ ...entry, claimed, ...findUnsaved(id), reason: ownWords(err, reason) });
      return;
    }
    try {
      await noteWritten({ ...kept, claimed }, family.sortedHere);
    } catch (err) {
      noteRefused(err);
      keepNoteOwed({ ...kept, claimed, ...findUnsaved(id), input });
    }
  } finally {
    release();
  }
}

export function UnsavedList({ entries, family, onDismissed }: { entries: readonly UnsavedWrite[]; family: FamilyFeed; onDismissed?: () => void }) {
  const [busy, setBusy] = useState(false);
  const sayIfLeft = useSayIfLeft();

  function dismiss({ charge, claimed, asked, written }: UnsavedWrite) {
    // one YNAB has that was never taken is claimed now, or it would wait here again and be entered twice
    if (written && !claimed) void family.feed.claim(charge.alert.id);
    // a taken charge leaves this phone's list with its line: the next feed read must not put it down to another phone
    else if (claimed || asked) family.feed.forget(charge.alert.id);
    forgetUnsaved(charge.alert.id);
    onDismissed?.();
  }

  async function retry(entry: UnsavedWrite) {
    setBusy(true);
    try {
      await tryAgain(entry, family, sayIfLeft);
    } finally {
      setBusy(false);
    }
  }

  return (
    <ul aria-label="Not saved" className="space-y-2">
      {entries.map((entry) => (
        <li key={entry.charge.alert.id} className={ROW}>
          {entry.written ? (
            <span className="break-words text-base text-gray-900 dark:text-gray-100">{noteFailedWords(entry.charge)}</span>
          ) : (
            <>
              <span className="break-words text-base text-gray-900 dark:text-gray-100">{`${money(entry.charge.amount)} at ${entry.charge.merchant} was not saved.`}</span>
              <span className="text-sm text-red-700 dark:text-red-400">{entry.reason || CLOSED_REASON}</span>
            </>
          )}
          <span className="flex flex-wrap gap-2">
            <button type="button" disabled={(!family.writer && !entry.written) || busy || family.holding(entry.charge.alert.id) !== null} onClick={() => void retry(entry)} className={SMALL_BUTTON}>
              Try again
            </button>
            <button type="button" disabled={busy || family.holding(entry.charge.alert.id) !== null} onClick={() => dismiss(entry)} className={SMALL_BUTTON}>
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
