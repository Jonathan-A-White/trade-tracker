// Home's "Not sent to YNAB": the writes the YNAB outbox gave up on (stage 'failed': the bank's copy is ambiguous, a split does not add up,
// YNAB did not accept it), each with the reason the writer gave, a Try again and a Discard. Without it only writer.status() knew.
// Drawn only while YNAB is On and something has failed; a write that is merely waiting to try again is not shown.
import { useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { SaveError } from "@/components/feedback/save-error";
import { db } from "@/db/database";
import type { YnabOutboxItem } from "@/contracts/types";
import { useSave } from "@/hooks/use-save";
import { useYnabOn } from "@/settings/connections";
import { useCleanupDeps } from "./sort-context";
import { money } from "./waiting";

const ROW = "flex flex-col gap-1 rounded-lg bg-white dark:bg-gray-800 border border-red-200 dark:border-red-900 px-3 py-2";
const SMALL_BUTTON = "min-h-12 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-4 text-sm font-medium text-gray-800 dark:text-gray-100 disabled:opacity-50";

/** 'Dec 1' from YNAB's YYYY-MM-DD, with no time zone to shift it. */
function dayLine(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  if (!y || !m || !d) return date;
  return new Date(y, m - 1, d).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** What the write was, in a line: 'Cleaners · $43.12 · Dec 1'. */
function writeLine(item: YnabOutboxItem): string {
  const { payload } = item;
  if (payload.kind === "delete") return "Removing an entry from YNAB";
  const t = payload.transaction;
  const parts = [t.payeeName ?? "A charge", money(t.amount), dayLine(t.date)];
  return payload.kind === "update" ? `Change to ${parts.join(" · ")}` : parts.join(" · ");
}

export function FailedWrites() {
  const on = useYnabOn();
  const { retryWrite, discardWrite } = useCleanupDeps();
  const [busy, setBusy] = useState<string | null>(null);
  // the phone refusing Try again or Discard, said under the row it was for
  const { save: tryWrite, error } = useSave();
  const [failedId, setFailedId] = useState<string | null>(null);
  const failed = useLiveQuery(async () => (await db.ynabOutbox.orderBy("queuedAt").toArray()).filter((i) => i.stage === "failed"), []);

  if (!on || !failed || failed.length === 0) return null;

  async function act(clientId: string, run: (clientId: string) => Promise<void>, words: { failed: string; left: string }) {
    if (busy) return;
    setBusy(clientId);
    setFailedId(clientId);
    await tryWrite(() => run(clientId), words);
    setBusy(null);
  }

  const sendAgain = (item: YnabOutboxItem, run: (clientId: string) => Promise<void>) =>
    void act(item.clientId, run, { failed: `Not sent: ${writeLine(item)}. Please try again.`, left: `${writeLine(item)} was not sent to YNAB.` });
  const throwAway = (item: YnabOutboxItem, run: (clientId: string) => Promise<void>) =>
    void act(item.clientId, run, { failed: `Not discarded: ${writeLine(item)}. Please try again.`, left: `${writeLine(item)} was not discarded.` });

  return (
    <section aria-label="Not sent to YNAB" className="space-y-2">
      <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">Not sent to YNAB · {failed.length}</h2>
      <ul aria-label="Not sent to YNAB" className="space-y-2">
        {failed.map((item) => (
          <li key={item.clientId} className={ROW}>
            <span className="break-words text-base text-gray-900 dark:text-gray-100">{writeLine(item)}</span>
            <span className="text-sm text-red-700 dark:text-red-400">{item.reason ?? "YNAB did not take this."}</span>
            <span className="flex flex-wrap gap-2">
              <button type="button" disabled={!retryWrite || busy !== null} onClick={() => retryWrite && sendAgain(item, retryWrite)} className={SMALL_BUTTON}>
                Try again
              </button>
              <button type="button" disabled={!discardWrite || busy !== null} onClick={() => discardWrite && throwAway(item, discardWrite)} className={SMALL_BUTTON}>
                Discard
              </button>
            </span>
            <SaveError error={failedId === item.clientId ? error : null} />
          </li>
        ))}
      </ul>
    </section>
  );
}
