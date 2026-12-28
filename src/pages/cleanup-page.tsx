// Clean up: YNAB's unapproved transactions, oldest first, twenty to a page, grouped by payee. Each group carries the category its
// payee usually goes to and how sure that is (src/ynab/cleanup.ts); the sure ones are ticked and first, the rest wait unticked.
// Nothing reaches YNAB until he taps Approve, and then only the ticked ones, in one request. "Always <category>" on a card approves all
// of that payee's unapproved transactions at once and keeps a payee rule (src/ynab/payee-rules.ts): the payee's new ones are approved as
// they are read, before this lists them; Undo takes the last "Always" back for 10 seconds, and Payee rules lists the rules to remove (asking whether to put back what the rule approved), with an Undo for the last one removed.
// A check (payee text 'CHECK <number>') is its own card in a Checks pile at the end: "Add check image" keeps an image on the device
// (never sent to YNAB), and the mill reads its payee and memo to suggest the category; Approve writes the payee read into the memo.
// A charge that stands twice in YNAB (the bank's import and the copy Trade Tracker entered) is listed first, "In YNAB twice", with Merge for each
// and for all: the bank's copy takes the other's category and memo and the other is deleted, only on his tap (src/ynab/bank-copy.ts).
// Every card has Drop (deleted in YNAB, after a confirm); one with the same account, payee, amount and date as another waiting is marked
// "Possible duplicate hold" and has Keep, which clears the mark on this phone (the same Keep as the Sort sheet's).
import { useLiveQuery } from "dexie-react-hooks";
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent } from "react";
import { Link } from "react-router";
import type { CheckImage, YnabCategory, YnabPayeeRule, YnabRestore } from "@/contracts/types";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { PHONE_FAILED, ownWords } from "@/core/own-words";
import { SaveError } from "@/components/feedback/save-error";
import { PageHeader } from "@/components/layout/page-header";
import { UndoNotice } from "@/components/undo-notice";
import { useAskInTurn, type AskOne } from "@/hooks/use-ask-in-turn";
import { PUT_BACK_FAILED, REMOVE_FAILED, SAVE_FAILED, useSave, useSayIfLeft } from "@/hooks/use-save";
import { useUndo } from "@/hooks/use-undo";
import { db } from "@/db/database";
import { CheckImageRepository } from "@/db/repositories/check-image-repository";
import { YnabRepository } from "@/db/repositories/ynab-repository";
import { RECEIPT_STILL, stillFromFile } from "@/scanner/capture-still";
import { useYnabOn } from "@/settings/connections";
import { useCleanupDeps } from "@/sort/sort-context";
import { buildRequest, readHistory, resolveSuggestion, tallyFor } from "@/sort/suggest";
import { keepCharge, money } from "@/sort/waiting";
import { refreshCache } from "@/ynab/cache";
import { resolveCheckRead } from "@/ynab/check-read";
import { applyCheckRead, compareItems, groupPage, isInflowCategory, loadCleanup, pageAfter, withHeldNotes, type CleanupGroup, type CleanupItem, type CleanupPair, type Confidence } from "@/ynab/cleanup";
import { AfterYnabError, PayeeRuleRepository, putBackOf, removeRule, setAlways, undoAlways, unapprovedWithRules, type AlwaysDone } from "@/ynab/payee-rules";
import { readTally } from "@/ynab/tally";

const BUTTON = "min-h-12 rounded-lg px-4 text-base font-medium";
const SECONDARY = `${BUTTON} border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-100`;
const SELECT = "min-h-12 w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-2 text-base text-gray-900 dark:text-gray-100";
const BADGE: Record<Confidence, string> = {
  sure: "bg-green-100 text-green-900 dark:bg-green-900 dark:text-green-100",
  likely: "bg-amber-100 text-amber-900 dark:bg-amber-900 dark:text-amber-100",
  unsure: "bg-gray-200 text-gray-800 dark:bg-gray-700 dark:text-gray-100",
};
const RANK: Record<Confidence, number> = { sure: 2, likely: 1, unsure: 0 };
const WORD: Record<Confidence, string> = { sure: "Sure", likely: "Likely", unsure: "Unsure" };

type Phase = { state: "loading" } | { state: "failed"; error: string } | { state: "ready" };

/** What a card says of its category once he has chosen one other than the guess. */
const YOUR_PICK = "Your pick.";

/** A check card's line while its image is read. */
const READING = "Reading the image…";

/** How long Undo stays after "Always". */
const UNDO_MS = 10_000;

type Undoable =
  | {
      kind: "always";
      done: AlwaysDone;
      /** the items that left the list, as they were */
      items: CleanupItem[];
      categoryName: string;
    }
  | {
      /** the page's Approve of the ticked cards */
      kind: "page";
      /** each approved transaction as it was before: unapproved, in its old category, and in its old memo where the Approve wrote one */
      restores: YnabRestore[];
      items: CleanupItem[];
    };

const plural = (n: number) => (n === 1 ? "1 transaction" : `${n} transactions`);
/** Dollars as said on a row: money out plain, money in marked. */
const said = (amount: number) => `${money(Math.abs(amount))}${amount > 0 ? " in" : ""}`;
/** His pick (pick() gives it YOUR_PICK as its why) is no guess, so it carries no confidence. */
const isPick = (item: CleanupItem) => item.why === YOUR_PICK;
/** The best confidence among the guesses still standing; null when every item is his pick. */
const bestOf = (items: readonly CleanupItem[]): Confidence | null => items.filter((i) => !isPick(i)).reduce<Confidence | null>((best, i) => (best === null || RANK[i.confidence] > RANK[best] ? i.confidence : best), null);

function Badge({ confidence }: { confidence: Confidence }) {
  return <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${BADGE[confidence]}`}>{WORD[confidence]}</span>;
}

/** Ready to Assign is for money in: a list for an outflow leaves it out. */
const choicesFor = (categories: readonly YnabCategory[], moneyIn: boolean): readonly YnabCategory[] => (moneyIn ? categories : categories.filter((c) => !isInflowCategory(c)));

/** The categories as a list narrowed by their group; `value` "" says none (or, for a group, that its transactions differ). */
function CategorySelect({ label, value, categories, onChange, mixed = false, disabled }: { label: string; value: string; categories: readonly YnabCategory[]; onChange: (id: string) => void; mixed?: boolean; disabled: boolean }) {
  const groups = new Map<string, YnabCategory[]>();
  for (const category of categories) groups.set(category.groupName, [...(groups.get(category.groupName) ?? []), category]);
  return (
    <select aria-label={label} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} className={SELECT}>
      <option value="" disabled={!mixed}>
        {mixed ? "Different categories" : "Choose a category"}
      </option>
      {[...groups].map(([group, rows]) => (
        <optgroup key={group} label={group}>
          {rows.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

/** What marks an item that may be a hold that drops off by itself: the same words as the Sort sheet and Home's Waiting. */
const DUPLICATE_HOLD = "Possible duplicate hold";

/** Keep (only on one marked a possible duplicate hold) and Drop, for one item: Drop deletes it in YNAB, after its confirm. */
function ItemActions({ item, what, busy, onKeep, onDrop, className = "" }: { item: CleanupItem; what: string; busy: boolean; onKeep: (id: string) => void; onDrop: ((item: CleanupItem) => void) | null; className?: string }) {
  // the phone refusing to keep the mark cleared, said on this item
  const { save: tryKeep, error: keepError } = useSave();
  const keep = () => void tryKeep(() => onKeep(item.id), { left: `The ${item.payee} charge was not kept.` });
  return (
    <>
      {item.duplicate && (
        <p className={`text-sm text-gray-700 dark:text-gray-300 ${className}`}>
          <span className="font-medium text-amber-700 dark:text-amber-400">{DUPLICATE_HOLD}</span> · the same account, payee, amount and date as another waiting here. It may drop off the card by itself.
        </p>
      )}
      {(item.duplicate || onDrop) && (
        <div className={`flex gap-2 ${className}`}>
          {item.duplicate && (
            <button type="button" aria-label={`Keep ${what}`} disabled={busy} className={`${SECONDARY} flex-1`} onClick={keep}>
              Keep
            </button>
          )}
          {onDrop && (
            <button type="button" aria-label={`Drop ${what}`} disabled={busy} className={`${SECONDARY} flex-1`} onClick={() => onDrop(item)}>
              Drop
            </button>
          )}
        </div>
      )}
      <SaveError error={keepError} className={className} />
    </>
  );
}

function GroupCard({
  group,
  categories,
  onGroupCategory,
  onItemCategory,
  onTick,
  onTickAll,
  onAlways,
  onKeep,
  onDrop,
  busy,
}: {
  group: CleanupGroup;
  categories: readonly YnabCategory[];
  onGroupCategory: (key: string, categoryId: string) => void;
  onItemCategory: (id: string, categoryId: string) => void;
  onTick: (id: string, on: boolean) => void;
  onTickAll: (key: string, on: boolean) => void;
  /** taps "Always <category>"; null while that cannot be done (no writer) */
  onAlways: ((group: CleanupGroup, categoryId: string) => void) | null;
  onKeep: (id: string) => void;
  /** taps Drop on an item; null while that cannot be done (no writer) */
  onDrop: ((item: CleanupItem) => void) | null;
  busy: boolean;
}) {
  const best = bestOf(group.items);
  const editable = group.items.filter((i) => !i.fixedLabel);
  const shared = editable.length > 0 && editable.every((i) => i.categoryId === editable[0]!.categoryId) ? (editable[0]!.categoryId ?? "") : "";
  const mixed = editable.length > 1 && shared === "" && editable.some((i) => i.categoryId !== null);
  const tickable = group.items.filter((i) => i.categoryId !== null || i.fixedLabel);
  const sharedName = shared ? categories.find((c) => c.id === shared)?.name : undefined;
  const allTicked = tickable.length > 0 && tickable.every((i) => i.ticked);
  return (
    <section role="group" aria-label={group.payee} className="space-y-2 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h2 className="min-w-0 break-words text-base font-semibold text-gray-900 dark:text-gray-100">{group.payee}</h2>
        {best && <Badge confidence={best} />}
      </div>
      <p className="text-sm text-gray-600 dark:text-gray-400">
        {plural(group.items.length)} · {said(group.total)}
      </p>
      {editable.length > 0 && <CategorySelect disabled={busy} label={`Category for ${group.payee}`} value={shared} mixed={mixed} categories={choicesFor(categories, group.items.some((i) => i.amount > 0))} onChange={(id) => onGroupCategory(group.key, id)} />}
      {onAlways && sharedName && (
        <button type="button" disabled={busy} className={`${SECONDARY} w-full`} onClick={() => onAlways(group, shared)}>
          Always {sharedName}
        </button>
      )}
      {group.items.length > 1 && tickable.length > 0 && (
        <label className="flex min-h-12 items-center gap-3 text-sm text-gray-800 dark:text-gray-200">
          <input type="checkbox" className="h-5 w-5" aria-label={`Tick all of ${group.payee}`} checked={allTicked} disabled={busy} onChange={(e) => onTickAll(group.key, e.target.checked)} />
          Tick all
        </label>
      )}
      <ul className="space-y-2">
        {group.items.map((item) => {
          const what = `${said(item.amount)} on ${item.date}`;
          return (
            <li key={item.id} className="space-y-1 border-t border-gray-100 dark:border-gray-700 pt-2">
              <label className="flex min-h-12 items-center gap-3">
                <input
                  type="checkbox"
                  className="h-5 w-5 shrink-0"
                  aria-label={`Approve ${what}`}
                  checked={item.ticked}
                  disabled={busy || (item.categoryId === null && !item.fixedLabel)}
                  onChange={(e) => onTick(item.id, e.target.checked)}
                />
                <span className="min-w-0 flex-1 text-base text-gray-900 dark:text-gray-100">
                  {said(item.amount)} <span className="text-sm text-gray-600 dark:text-gray-400">· {item.date}</span>
                </span>
                {!isPick(item) && item.confidence !== best && <Badge confidence={item.confidence} />}
              </label>
              {item.memo && <p className="break-words pl-8 text-sm text-gray-600 dark:text-gray-400">{item.memo}</p>}
              {item.note && <p className="break-words pl-8 text-sm text-gray-800 dark:text-gray-200">{item.note}</p>}
              <p className="pl-8 text-xs text-gray-600 dark:text-gray-400">{item.why}</p>
              {item.fixedLabel ? (
                <p className="pl-8 text-sm font-medium text-gray-800 dark:text-gray-200">{item.fixedLabel}</p>
              ) : (
                group.items.length > 1 && (
                  <div className="pl-8">
                    <CategorySelect disabled={busy} label={`Category for ${what}`} value={item.categoryId ?? ""} categories={choicesFor(categories, item.amount > 0)} onChange={(id) => onItemCategory(item.id, id)} />
                  </div>
                )
              )}
              <ItemActions item={item} what={what} busy={busy} onKeep={onKeep} onDrop={onDrop} className="pl-8" />
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** An object URL for a blob, made while it is shown. */
function useBlobUrl(blob: Blob | undefined): string | undefined {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!blob || typeof URL.createObjectURL !== "function") return;
    const objectUrl = URL.createObjectURL(blob);
    // set after the effect body, so StrictMode's re-run never shows a revoked URL
    let live = true;
    queueMicrotask(() => {
      if (live) setUrl(objectUrl);
    });
    return () => {
      live = false;
      URL.revokeObjectURL(objectUrl);
      setUrl(undefined);
    };
  }, [blob]);
  return url;
}

/** The image of a check as a thumbnail that opens full size. */
function CheckThumb({ image, check }: { image: Blob; check: string }) {
  const url = useBlobUrl(image);
  const [open, setOpen] = useState(false);
  if (!url) return null;
  return (
    <>
      <button type="button" aria-label={`Open the image of check ${check} full size`} className="block overflow-hidden rounded-lg border border-gray-300 dark:border-gray-600" onClick={() => setOpen(true)}>
        <img src={url} alt={`Image of check ${check}`} className="h-24 w-auto max-w-full object-cover" />
      </button>
      {open && (
        <div role="dialog" aria-modal="true" aria-label={`Check ${check}`} className="fixed inset-0 z-50 flex flex-col gap-3 overflow-auto bg-black/90 p-3">
          <button type="button" className={`${SECONDARY} self-end`} onClick={() => setOpen(false)}>
            Close
          </button>
          <img src={url} alt={`Check ${check}, full size`} className="mx-auto h-auto max-w-full" />
        </div>
      )}
    </>
  );
}

/** One check, its own card in the Checks pile: its number, date and amount, the image he adds, and the category the read suggests. */
function CheckCard({
  group,
  categories,
  image,
  note,
  onItemCategory,
  onTick,
  onImage,
  canUndo,
  onUndo,
  error,
  onKeep,
  onDrop,
  busy,
}: {
  group: CleanupGroup;
  categories: readonly YnabCategory[];
  image: Blob | undefined;
  /** what is happening to its image now, or what went wrong */
  note: string | undefined;
  onItemCategory: (id: string, categoryId: string) => void;
  onTick: (id: string, on: boolean) => void;
  onImage: (item: CleanupItem, file: Blob) => void;
  /** an image he replaced is still kept, until he leaves the card */
  canUndo: boolean;
  onUndo: (item: CleanupItem) => void;
  /** the phone refused to keep or put back its image */
  error: string | null;
  onKeep: (id: string) => void;
  onDrop: ((item: CleanupItem) => void) | null;
  busy: boolean;
}) {
  const item = group.items[0]!;
  const number = item.check ?? "";
  const what = `${said(item.amount)} on ${item.date}`;
  const file = useRef<HTMLInputElement>(null);
  const pasted = (event: ClipboardEvent) => {
    if (busy) return;
    const picture = [...(event.clipboardData?.files ?? [])].find((f) => f.type.startsWith("image/"));
    if (!picture) return;
    event.preventDefault();
    onImage(item, picture);
  };
  return (
    <section role="group" aria-label={group.payee} onPaste={pasted} className="space-y-2 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 className="min-w-0 break-words text-base font-semibold text-gray-900 dark:text-gray-100">{group.payee}</h3>
        {!isPick(item) && <Badge confidence={item.confidence} />}
      </div>
      <label className="flex min-h-12 items-center gap-3">
        <input
          type="checkbox"
          className="h-5 w-5 shrink-0"
          aria-label={`Approve ${what}`}
          checked={item.ticked}
          disabled={busy || (item.categoryId === null && !item.fixedLabel)}
          onChange={(e) => onTick(item.id, e.target.checked)}
        />
        <span className="min-w-0 flex-1 text-base text-gray-900 dark:text-gray-100">
          {said(item.amount)} <span className="text-sm text-gray-600 dark:text-gray-400">· {item.date}</span>
        </span>
      </label>
      {item.memo && <p className="break-words text-sm text-gray-600 dark:text-gray-400">{item.memo}</p>}
      {item.writeMemo && <p className="break-words text-sm text-gray-700 dark:text-gray-300">Memo on approve: {item.writeMemo}</p>}
      {item.note && <p className="break-words text-sm text-gray-800 dark:text-gray-200">{item.note}</p>}
      <p className="text-xs text-gray-600 dark:text-gray-400">{item.why}</p>
      {item.fixedLabel ? (
        <p className="text-sm font-medium text-gray-800 dark:text-gray-200">{item.fixedLabel}</p>
      ) : (
        <CategorySelect disabled={busy} label={`Category for ${group.payee}`} value={item.categoryId ?? ""} categories={choicesFor(categories, item.amount > 0)} onChange={(id) => onItemCategory(item.id, id)} />
      )}
      <ItemActions item={item} what={what} busy={busy} onKeep={onKeep} onDrop={onDrop} />
      {image && <CheckThumb image={image} check={number} />}
      <button type="button" disabled={busy} className={`${SECONDARY} w-full`} onClick={() => file.current?.click()}>
        {image ? "Replace check image" : "Add check image"}
      </button>
      <input
        ref={file}
        type="file"
        accept="image/*"
        className="hidden"
        data-testid="check-file-input"
        onChange={(e) => {
          const picked = e.target.files?.[0];
          e.target.value = "";
          if (picked) onImage(item, picked);
        }}
      />
      <p className="text-xs text-gray-600 dark:text-gray-400">Take a photo, choose a file, or paste an image here. It stays on this phone and never goes to YNAB.</p>
      {canUndo && (
        <UndoNotice disabled={busy} onUndo={() => onUndo(item)}>The earlier image was replaced.</UndoNotice>
      )}
      <SaveError error={error} />
      {note && (
        <p role="status" className="text-sm text-gray-800 dark:text-gray-200">
          {note}
        </p>
      )}
    </section>
  );
}

/** The payee rules: each with its payee, category and how many it has approved; Remove stops it and, when it approved charges, asks whether to put those back ("Just remove" changes nothing already written), and Undo puts the rule back as it was. */
function PayeeRules({ restore }: { restore: ((restores: readonly YnabRestore[]) => Promise<void>) | null }) {
  const rules = useLiveQuery(() => new PayeeRuleRepository().list(), []);
  const names = useLiveQuery(async () => new Map((await db.ynabCategories.toArray()).map((c) => [c.id, c.name])), []);
  // the rule he removed last, kept until he leaves the panel (the shared Undo, as for the check images)
  const removed = useUndo<YnabPayeeRule>("payee-rules");
  const removedRule = Object.values(removed.kept)[0];
  // the phone refusing to put a removed rule back
  const { save: tryPutBack, error: putBackError, clearError: clearPutBackError } = useSave();

  // the rule he is removing, with what it approved, waiting for his answer to "Also put back the N it approved?"
  const [asking, setAsking] = useState<{ rule: YnabPayeeRule; count: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sayIfLeft = useSayIfLeft();

  const finish = async (rule: YnabPayeeRule, putBack: boolean) => {
    setBusy(true);
    setError(null);
    const write = () => removeRule(rule, putBack ? (restore ?? null) : null);
    try {
      await write();
      removed.drop();
      removed.keep(rule.key, rule);
      clearPutBackError();
      setAsking(null);
    } catch (err) {
      console.error(err);
      // YNAB has the put back and only the rule is left: never say it failed, and never send it again
      const taken = err instanceof AfterYnabError ? err : null;
      const left = taken ? `They were put back, but the rule for ${rule.payee} was not removed.` : `The rule for ${rule.payee} was not removed.`;
      // the next Remove asks only while something is left to put back (kept on the rule, or still listed); else it just removes.
      // Read before sayIfLeft, so nothing is awaited between it and the words
      const asks = taken !== null && (await putBackOf(rule).then((back) => back.length > 0, () => false));
      if (sayIfLeft(err, left, taken?.retry ?? write)) return;
      setAsking(null);
      if (taken) {
        setError(`They were put back, but the rule was not removed. ${asks ? "Tap Remove, then Just remove." : "Tap Remove again."}`);
      } else {
        // only a put back goes to YNAB, whose reason helps him
        setError(putBack ? `Could not put them back: ${ownWords(err, "YNAB did not answer.", PHONE_FAILED)}` : REMOVE_FAILED);
      }
    } finally {
      setBusy(false);
    }
  };
  const remove = async (rule: YnabPayeeRule) => {
    setError(null);
    let count = 0;
    try {
      if (restore) count = (await putBackOf(rule)).length;
    } catch (err) {
      console.error(err);
      setError(REMOVE_FAILED);
      return;
    }
    if (count === 0) await finish(rule, false);
    else setAsking({ rule, count });
  };
  const undo = async (rule: YnabPayeeRule) => {
    const words = { failed: PUT_BACK_FAILED, left: `The rule for ${rule.payee} was not put back.` };
    if (await tryPutBack(() => new PayeeRuleRepository().put(rule), words)) removed.drop(rule.key);
  };

  if (!rules) return null;
  return (
    <div className="space-y-2">
      {removedRule && <UndoNotice onUndo={() => void undo(removedRule)}>The rule for {removedRule.payee} was removed.</UndoNotice>}
      <SaveError error={putBackError} />
      {error && (
        <p role="alert" className="text-base text-red-700 dark:text-red-400">
          {error}
        </p>
      )}
      <ConfirmDialog
        open={asking !== null}
        title={`Remove the rule for ${asking?.rule.payee ?? ""}?`}
        message={`Also put back the ${asking?.count ?? 0} it approved?`}
        confirmLabel="Yes"
        cancelLabel="Just remove"
        onConfirm={() => asking && !busy && void finish(asking.rule, true)}
        onCancel={() => asking && !busy && void finish(asking.rule, false)}
      />
      {rules.length === 0 ? (
        <p className="text-base text-gray-700 dark:text-gray-300">No payee rules yet.</p>
      ) : (
        <ul aria-label="Payee rules" className="space-y-2">
          {rules.map((rule) => (
            <li key={rule.key} className="flex items-center justify-between gap-3 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3">
              <div className="min-w-0">
                <p className="break-words text-base font-semibold text-gray-900 dark:text-gray-100">{rule.payee}</p>
                <p className="text-sm text-gray-700 dark:text-gray-300">{names?.get(rule.categoryId) ?? "A category no longer in YNAB"}</p>
                <p className="text-sm text-gray-600 dark:text-gray-400">Approved {rule.approved}</p>
              </div>
              <button type="button" className={SECONDARY} onClick={() => void remove(rule)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Charges that stand twice in YNAB: each with one Merge, and one for all; nothing is deleted until he taps. */
function DoubledCharges({ pairs, merged, busy, canMerge, onMerge }: { pairs: readonly CleanupPair[]; merged: number | null; busy: boolean; canMerge: boolean; onMerge: (pairs: readonly CleanupPair[]) => void }) {
  const mergeable = pairs.filter((p) => p.merge);
  return (
    <section aria-label="Charges in YNAB twice" className="space-y-2 rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-gray-800 p-3">
      {merged !== null && (
        <p role="status" className="text-base text-gray-900 dark:text-gray-100">
          {merged === 1 ? "Merged 1 charge." : `Merged ${merged} charges.`}
        </p>
      )}
      {pairs.length > 0 && (
        <>
          <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">In YNAB twice</h2>
          <p className="text-sm text-gray-700 dark:text-gray-300">
            {pairs.length === 1 ? "1 charge is" : `${pairs.length} charges are`} in YNAB twice: the bank's copy and the one Trade Tracker entered. Merge keeps the bank's copy and its memo words, gives it the category and memo words of the other, and deletes the other. This cannot be undone here.
          </p>
          <ul aria-label="Charges in YNAB twice" className="space-y-2">
            {pairs.map((pair) => {
              const what = `${said(pair.amount)} on ${pair.date}`;
              return (
                <li key={pair.id} className="space-y-1 border-t border-gray-100 dark:border-gray-700 pt-2">
                  <p className="break-words text-base text-gray-900 dark:text-gray-100">
                    {pair.payee} · {said(pair.amount)} <span className="text-sm text-gray-600 dark:text-gray-400">· {pair.date}</span>
                  </p>
                  <p className="break-words text-sm text-gray-700 dark:text-gray-300">
                    Trade Tracker's copy{pair.copyDate === pair.date ? "" : ` (dated ${pair.copyDate})`}: {pair.categoryName || "no category"}
                  </p>
                  {pair.why && <p className="text-xs text-gray-600 dark:text-gray-400">{pair.why}</p>}
                  {pair.merge && (
                    <button type="button" aria-label={`Merge ${what}`} disabled={busy || !canMerge} className={`${SECONDARY} w-full`} onClick={() => onMerge([pair])}>
                      Merge
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          {mergeable.length > 1 && (
            <button type="button" disabled={busy || !canMerge} className={`${BUTTON} w-full bg-blue-600 text-white disabled:opacity-50`} onClick={() => onMerge(mergeable)}>
              Merge all {mergeable.length}
            </button>
          )}
        </>
      )}
    </section>
  );
}

export default function CleanupPage() {
  const sayIfLeft = useSayIfLeft();
  const on = useYnabOn();
  const deps = useCleanupDeps();
  const { getClient, approve, restore, merge, drop, suggest, suggestTimeoutMs, readCheck, checkTimeoutMs } = deps;
  const [phase, setPhase] = useState<Phase>({ state: "loading" });
  const [items, setItems] = useState<CleanupItem[]>([]);
  const [categories, setCategories] = useState<YnabCategory[]>([]);
  // charges that stand twice in YNAB, and what the last Merge did
  const [pairs, setPairs] = useState<CleanupPair[]>([]);
  const [merged, setMerged] = useState<number | null>(null);
  const [start, setStart] = useState(0);
  // while a write is being sent the cards take no change: what is sent is what they held at the tap, and a later change would be lost
  const [saving, setSaving] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [undoable, setUndoable] = useState<Undoable | null>(null);
  const [showRules, setShowRules] = useState(false);
  const [checkNotes, setCheckNotes] = useState<Record<string, string>>({});
  // a second image waiting for his answer to "Replace the check image?"
  const [pendingImage, setPendingImage] = useState<{ item: CleanupItem; file: Blob; since: number } | null>(null);
  // the item he tapped Drop on, waiting for his answer to "Drop this charge?"
  const [dropping, setDropping] = useState<CleanupItem | null>(null);
  // the phone refusing to keep or put back a check image, said on the card it was for
  const { save: trySaveImage, error: imageError, clearError: clearImageError } = useSave();
  const [imageFailedId, setImageFailedId] = useState<string | null>(null);
  const asked = useRef(new Set<string>());
  // how often he has picked a category or set a tick, by item: a check image's read compares it with the count when he gave the image
  const choices = useRef(new Map<string, number>());

  // read YNAB afresh on opening and when he goes through them again
  useEffect(() => {
    if (!on) return;
    let cancelled = false;
    void (async () => {
      setPhase({ state: "loading" });
      clearImageError();
      try {
        const connection = await new YnabRepository().getConnection();
        if (!connection) throw new Error("No budget is connected.");
        const client = await getClient();
        // a category made in YNAB lately is on offer; a failed refresh keeps the list as it was
        await refreshCache(client).catch(() => {});
        // the payee rules approve their payees' new transactions first, so those are never listed
        const read = await unapprovedWithRules(client, connection.budgetId, approve);
        const loaded = await loadCleanup(client, connection.budgetId, Date.now(), read.rows);
        if (cancelled) return;
        setRuleError(read.error);
        asked.current = new Set();
        setCategories(loaded.categories);
        setPairs(loaded.pairs);
        setMerged(null);
        setItems(withHeldNotes(loaded.items, read.held, loaded.categories));
        setStart(0);
        setWriteError(null);
        setPhase({ state: "ready" });
      } catch (err) {
        console.error(err);
        if (!cancelled) setPhase({ state: "failed", error: ownWords(err, "YNAB could not be read.", PHONE_FAILED) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [on, getClient, approve, round, clearImageError]);

  const page = useMemo(() => pageAfter(items, start), [items, start]);
  const groups = useMemo(() => groupPage(page), [page]);
  const checkIds = useMemo(() => page.filter((i) => i.check !== undefined).map((i) => i.id), [page]);
  const checkIdsKey = checkIds.join("\u0000");
  const pageKey = `${round}:${start}:${checkIdsKey}`;
  // the images he has replaced on this page, kept for Undo until he leaves the card (the rows are tied to the page they were replaced on)
  const replacedImages = useUndo<CheckImage>(pageKey);
  const replaced = replacedImages.kept;
  // the images kept for the checks on this page
  const images = useLiveQuery(async () => new Map([...(await new CheckImageRepository().many(checkIds))].map(([id, row]) => [id, row.image])), [checkIdsKey]);

  // a payee nothing else knows holds Stuff I Forgot to Budget For and is asked of the AI, one at a time; its answer replaces that
  // unsure and unticked, and never names Food or Household for a payee not seen there before
  const needing = useMemo(() => groups.filter((g) => g.items.some((i) => !i.fixedLabel && i.open)).map((g) => g.payee), [groups]);
  const askCategory: AskOne | null =
    suggest && categories.length > 0
      ? async (payee, signal) => {
          const key = payee.trim().toLowerCase();
          const amount = Math.abs(items.find((i) => i.payee === payee)?.amount ?? 0);
          const spending = categories.filter((c) => !isInflowCategory(c));
          const tally = tallyFor(payee, readTally(), spending);
          // the AI is only a help: a failure leaves the group as it is until he chooses a category
          const answer = await suggest(buildRequest({ merchant: payee, amount }, spending, readHistory(payee), undefined, tally), signal);
          const seen = new Set(items.find((i) => i.payee === payee)?.seen ?? []);
          const found = resolveSuggestion(answer, spending, amount, seen);
          return () => {
            if (found && "categoryId" in found) {
              setItems((all) => all.map((i) => (i.key === key && !i.fixedLabel && i.open ? { ...i, categoryId: found.categoryId, why: found.why, open: false } : i)));
            }
          };
        }
      : null;
  useAskInTurn(needing, askCategory, { asked, timeoutMs: suggestTimeoutMs });

  const change = useCallback((match: (i: CleanupItem) => boolean, patch: Partial<CleanupItem>) => {
    setItems((all) => all.map((i) => (match(i) ? { ...i, ...patch } : i)));
  }, []);
  const choicesOf = (id: string) => choices.current.get(id) ?? 0;
  const chose = (match: (i: CleanupItem) => boolean) => {
    for (const { id } of items.filter(match)) choices.current.set(id, choicesOf(id) + 1);
  };
  // a pick that differs from the category the card holds is his: the words about the guess (why) and about YNAB's category (note) no
  // longer say what the card will do, so they give way to "Your pick."
  const pick = (match: (i: CleanupItem) => boolean, categoryId: string) => {
    chose(match);
    setItems((all) => all.map((i) => (match(i) ? { ...i, categoryId, ticked: true, open: false, ...(i.categoryId === categoryId ? {} : { why: YOUR_PICK, note: undefined }) } : i)));
  };
  // a tick he sets is his word on the category shown, so it closes the item to a late suggestion; taking it off does not open it again
  const tick = (match: (i: CleanupItem) => boolean, ticked: boolean) => {
    if (ticked) chose(match);
    change(match, ticked ? { ticked, open: false } : { ticked });
  };
  const onGroupCategory = (key: string, categoryId: string) => pick((i) => i.key === key && page.some((p) => p.id === i.id) && !i.fixedLabel, categoryId);
  const onItemCategory = (id: string, categoryId: string) => pick((i) => i.id === id, categoryId);
  const onTick = (id: string, ticked: boolean) => tick((i) => i.id === id, ticked);
  const onTickAll = (key: string, ticked: boolean) =>
    tick((i) => i.key === key && page.some((p) => p.id === i.id) && (i.categoryId !== null || !!i.fixedLabel), ticked);

  // `over`: the card's note is changed only while it still says that
  const note = (id: string, text: string | null, over?: string) =>
    setCheckNotes((all) => {
      if (over !== undefined && all[id] !== over) return all;
      const rest = Object.fromEntries(Object.entries(all).filter(([key]) => key !== id));
      return text === null ? rest : { ...rest, [id]: text };
    });

  const imageNotSaved = (item: CleanupItem) => `The check image for ${item.payee} was not saved.`;

  /** Runs a read or write of the check images for one card, which says so when the phone refuses it. */
  async function writeImage(id: string, write: () => Promise<unknown>, words: { failed: string; left: string; retry?: () => unknown }): Promise<boolean> {
    const ok = await trySaveImage(write, words);
    if (!ok) setImageFailedId(id);
    return ok;
  }

  // an image he adds is kept on the device first, then read by the mill (when allowed) for the payee and memo; a failed read leaves
  // the image kept and the card as it was. `since` is choicesOf(item.id) as he gave the image: what he chose after it outlasts the read
  async function addImage(item: CleanupItem, file: Blob, since: number, previous?: CheckImage) {
    let image: Blob;
    try {
      image = await stillFromFile(file, RECEIPT_STILL);
    } catch {
      note(item.id, "That picture could not be used. Try another.");
      return;
    }
    const repo = new CheckImageRepository();
    let added: CheckImage | undefined;
    const stored = await writeImage(item.id, async () => {
      added = await repo.put(item.id, image);
    }, { failed: SAVE_FAILED, left: imageNotSaved(item) });
    if (!stored || !added) return;
    const kept = added;
    if (previous) replacedImages.keep(item.id, previous);
    if (!readCheck) return note(item.id, null);
    note(item.id, READING);
    // a read that ends after another image took this one's place (replaced, or put back by Undo) writes nothing: the card's note is that one's
    // a phone that cannot say which image the card holds is taken to hold this one
    const onCard = async () => (await repo.get(item.id).catch(() => kept))?.addedAt === kept.addedAt;
    const run = new AbortController();
    const deadline = setTimeout(() => run.abort(), checkTimeoutMs);
    try {
      const request = { check: item.payee, date: item.date, amount: Math.abs(item.amount), categories: categories.filter((c) => !isInflowCategory(c)).slice(0, 150).map((c) => ({ name: c.name.slice(0, 60) })) };
      const answer = await readCheck(request, image, run.signal);
      const keepRead = () => repo.setRead(item.id, kept.addedAt, answer);
      try {
        await keepRead();
      } catch (err) {
        // the factory answered: it is the phone that would not keep it
        console.error(err);
        sayIfLeft(err, `What the check image for ${item.payee} says was not saved.`, keepRead);
        if (await onCard()) note(item.id, "The image was read, but this phone could not save what it says.", READING);
        return;
      }
      if (!(await onCard())) return;
      const read = resolveCheckRead(answer, categories);
      const keepChoice = choicesOf(item.id) !== since;
      if (read) setItems((all) => all.map((i) => (i.id === item.id ? applyCheckRead(i, read, { keepChoice }) : i)));
      note(item.id, !read ? "The image was read, but it said nothing to go by." : keepChoice ? "The image was read. Your category is kept." : null, READING);
    } catch (err) {
      if (!(await onCard())) return;
      console.error(err);
      const why = run.signal.aborted ? "The factory took too long." : ownWords(err, "The factory did not answer.");
      note(item.id, `The image is kept, but it could not be read: ${why}`, READING);
    } finally {
      clearTimeout(deadline);
    }
  }

  // a second image on a check that has one is asked about first; the first image of a check is just kept
  async function offerImage(item: CleanupItem, file: Blob) {
    const since = choicesOf(item.id);
    let had: CheckImage | undefined;
    // the image he gave is not kept yet: Try again keeps it, but never over one already there, which only his word replaces
    const keep = async () => {
      const repo = new CheckImageRepository();
      if (await repo.get(item.id)) throw new Error("This check already has an image");
      await repo.put(item.id, await stillFromFile(file, RECEIPT_STILL));
    };
    const words = { failed: SAVE_FAILED, left: imageNotSaved(item), retry: keep };
    if (!(await writeImage(item.id, async () => (had = await new CheckImageRepository().get(item.id)), words))) return;
    if (had) setPendingImage({ item, file, since });
    else await addImage(item, file, since);
  }

  async function replaceImage() {
    const pending = pendingImage;
    if (!pending) return;
    setPendingImage(null);
    let previous: CheckImage | undefined;
    const words = {
      failed: SAVE_FAILED,
      left: imageNotSaved(pending.item),
      retry: async () => new CheckImageRepository().put(pending.item.id, await stillFromFile(pending.file, RECEIPT_STILL)),
    };
    if (!(await writeImage(pending.item.id, async () => (previous = await new CheckImageRepository().get(pending.item.id)), words))) return;
    await addImage(pending.item, pending.file, pending.since, previous);
  }

  // Undo puts the replaced image back, with its read, and what that read suggested
  async function undoImage(item: CleanupItem) {
    const previous = replaced[item.id];
    if (!previous) return;
    const words = { failed: PUT_BACK_FAILED, left: `The earlier check image for ${item.payee} was not put back.` };
    if (!(await writeImage(item.id, () => new CheckImageRepository().restore(previous), words))) return;
    replacedImages.drop(item.id);
    note(item.id, null);
    const read = previous.read ? resolveCheckRead(previous.read, categories) : null;
    if (read) setItems((all) => all.map((i) => (i.id === item.id ? applyCheckRead(i, read) : i)));
  }

  // Undo is there for ten seconds after "Always"
  useEffect(() => {
    if (!undoable) return;
    const timer = setTimeout(() => setUndoable(null), UNDO_MS);
    return () => clearTimeout(timer);
  }, [undoable]);

  async function always(group: CleanupGroup, categoryId: string) {
    if (!approve || saving) return;
    const targets = items.filter((i) => i.key === group.key && !i.fixedLabel);
    if (targets.length === 0) return;
    setSaving(true);
    setWriteError(null);
    const categoryName = categories.find((c) => c.id === categoryId)?.name ?? "that category";
    const write = async () => {
      const connection = await new YnabRepository().getConnection();
      if (!connection) throw new Error("No budget is connected.");
      return setAlways(
        { budgetId: connection.budgetId, payee: group.payee, key: group.key, categoryId, items: targets.map((i) => ({ id: i.id, ynabCategoryId: i.ynabCategoryId })) },
        approve,
      );
    };
    try {
      const done = await write();
      const gone = new Set(targets.map((i) => i.id));
      // the page keeps its place: the ones that left from before it move it back
      const before = items.slice(0, start).filter((i) => gone.has(i.id)).length;
      setItems((all) => all.filter((i) => !gone.has(i.id)));
      setStart((s) => Math.max(0, s - before));
      setUndoable({ kind: "always", done, items: targets, categoryName });
    } catch (err) {
      console.error(err);
      const taken = err instanceof AfterYnabError ? err : null;
      // true either way: with no rule kept, the payee is not set to go anywhere
      if (sayIfLeft(err, `${group.payee} was not set to always go to ${categoryName}.`, taken?.retry ?? write)) return;
      // the card stays, so the same tap saves the rule
      setWriteError(
        taken
          ? `YNAB approved these, but this phone could not save the rule for ${group.payee}. Tap Always ${categoryName} again to save it.`
          : `Could not approve these: ${ownWords(err, "YNAB did not answer.", PHONE_FAILED)}`,
      );
    } finally {
      setSaving(false);
    }
  }

  async function undo() {
    if (!undoable || !restore || saving) return;
    setSaving(true);
    setWriteError(null);
    const write = () => (undoable.kind === "always" ? undoAlways(undoable.done, restore) : restore(undoable.restores));
    // YNAB holds them unapproved again: back on the cards, and no Undo left to send the same put back twice
    const showBack = () => {
      const back = undoable.items;
      setItems((all) => [...all, ...back].sort(compareItems));
      setStart(0);
      setUndoable(null);
    };
    try {
      await write();
      showBack();
    } catch (err) {
      console.error(err);
      if (err instanceof AfterYnabError && undoable.kind === "always") {
        const { payee, previous } = undoable.done;
        const unchanged = previous ? "changed back" : "removed";
        if (sayIfLeft(err, `Your approvals were undone, but the rule for ${payee} was not ${unchanged}.`, err.retry)) return;
        showBack();
        setWriteError(
          previous
            ? `They were put back, but the rule for ${payee} was not changed back: it still says ${undoable.categoryName}. Check it under Payee rules.`
            : `They were put back, but the rule for ${payee} was not removed. Open Payee rules, tap Remove, then Just remove.`,
        );
        return;
      }
      if (sayIfLeft(err, "Your approvals were not undone.", write)) return;
      setWriteError(`Could not undo: ${ownWords(err, "YNAB did not answer.", PHONE_FAILED)}`);
    } finally {
      setSaving(false);
    }
  }

  // Merge: the bank's copy takes the category of Trade Tracker's and keeps its own memo words (Trade Tracker's follow them), and Trade Tracker's is deleted; only on his tap
  async function mergeThese(these: readonly CleanupPair[]) {
    const merges = these.flatMap((p) => (p.merge ? [p.merge] : []));
    if (!merge || saving || merges.length === 0) return;
    setSaving(true);
    setWriteError(null);
    setMerged(null);
    const write = () => merge(merges);
    try {
      await write();
      const done = new Set(these.filter((p) => p.merge).map((p) => p.id));
      // the bank's copy is approved now, so it leaves the cards; the page keeps its place
      const before = items.slice(0, start).filter((i) => done.has(i.id)).length;
      setItems((all) => all.filter((i) => !done.has(i.id)));
      setStart((s) => Math.max(0, s - before));
      setPairs((all) => all.filter((p) => !done.has(p.id)));
      setMerged(merges.length);
    } catch (err) {
      console.error(err);
      if (sayIfLeft(err, "The transactions were not merged.", write)) return;
      setWriteError(`Could not merge these: ${ownWords(err, "YNAB did not answer.", PHONE_FAILED)}`);
    } finally {
      setSaving(false);
    }
  }

  // Keep: the mark is cleared on this phone and nothing is written; the item stays to approve
  const onKeep = (id: string) => {
    keepCharge(id);
    change((i) => i.id === id, { duplicate: undefined });
  };

  // Drop: deleted in YNAB after his confirm; it leaves the list, its last twin loses the mark, and the page keeps its place
  async function dropItem(item: CleanupItem) {
    if (!drop || saving) return;
    setSaving(true);
    setWriteError(null);
    const write = () => drop(item.id);
    try {
      await write();
      const before = items.slice(0, start).some((i) => i.id === item.id) ? 1 : 0;
      const sameCharge = (i: CleanupItem) => i.account === item.account && i.key === item.key && i.amount === item.amount && i.date === item.date;
      // a charge left with no twin is no longer a possible duplicate
      setItems((all) => {
        const rest = all.filter((i) => i.id !== item.id);
        const twins = rest.filter(sameCharge);
        return twins.length === 1 ? rest.map((i) => (i.id === twins[0]!.id ? { ...i, duplicate: undefined } : i)) : rest;
      });
      setStart((s) => Math.max(0, s - before));
    } catch (err) {
      console.error(err);
      if (sayIfLeft(err, `The ${item.payee} charge was not dropped.`, write)) return;
      setWriteError(`Could not drop this: ${ownWords(err, "YNAB did not answer.", PHONE_FAILED)}`);
    } finally {
      setSaving(false);
    }
  }

  const picked = page.filter((i) => i.ticked && (i.categoryId !== null || !!i.fixedLabel));

  async function approvePage() {
    if (!approve || picked.length === 0 || saving) return;
    setSaving(true);
    setWriteError(null);
    const write = () => approve(picked.map((i) => ({ id: i.id, ...(i.fixedLabel || i.categoryId === null ? {} : { categoryId: i.categoryId }), ...(i.writeMemo ? { memo: i.writeMemo } : {}) })));
    try {
      await write();
      const gone = new Set(picked.map((i) => i.id));
      setItems((all) => all.filter((i) => !gone.has(i.id)));
      // the ones left unticked are passed by: the next page starts after them
      setStart((s) => s + (page.length - picked.length));
      // kept for Undo, as the YNAB writer's restore() takes them; a split or transfer keeps the category Approve never touched
      setUndoable({ kind: "page", restores: picked.map((i) => ({ id: i.id, ...(i.fixedLabel ? {} : { categoryId: i.ynabCategoryId }), ...(i.writeMemo ? { memo: i.memo } : {}) })), items: picked });
    } catch (err) {
      console.error(err);
      if (sayIfLeft(err, picked.length === 1 ? "1 transaction was not approved." : `${picked.length} transactions were not approved.`, write)) return;
      setWriteError(`Could not approve these: ${ownWords(err, "YNAB did not answer.", PHONE_FAILED)}`);
    } finally {
      setSaving(false);
    }
  }

  if (!on) {
    return (
      <div className="flex min-h-full flex-col">
        <PageHeader title="Clean up" backTo="/" />
        <p className="px-4 py-6 text-base text-gray-700 dark:text-gray-300">
          Connect your budget under{" "}
          <Link to="/settings" className="font-medium text-blue-700 dark:text-blue-400 underline">
            Settings
          </Link>{" "}
          to clean up its transactions.
        </p>
      </div>
    );
  }

  const left = items.length;
  return (
    <div className="flex min-h-full flex-col">
      <PageHeader title="Clean up" backTo="/" />
      <div className="flex-1 space-y-3 px-4 py-4">
        <button type="button" aria-expanded={showRules} className={SECONDARY} onClick={() => setShowRules((v) => !v)}>
          Payee rules
        </button>
        {showRules && <PayeeRules restore={restore} />}
        {ruleError && (
          <p role="alert" className="text-base text-red-700 dark:text-red-400">
            {ruleError}
          </p>
        )}
        {undoable && (
          <UndoNotice className="rounded-lg bg-gray-800 px-3 py-2 text-base text-white" disabled={saving || !restore} onUndo={() => void undo()}>
            {undoable.kind === "always" ? `Approved ${undoable.items.length} from ${undoable.done.payee} as ${undoable.categoryName} ·` : `Approved ${undoable.items.length} ·`}
          </UndoNotice>
        )}
        <ConfirmDialog
          open={pendingImage !== null}
          title="Replace the check image?"
          message="The image on this check is replaced by the new one. You can undo it on the card until you leave it."
          confirmLabel="Replace"
          cancelLabel="Keep"
          onConfirm={() => void replaceImage()}
          onCancel={() => setPendingImage(null)}
        />
        <ConfirmDialog
          open={dropping !== null}
          title="Drop this charge?"
          message={`${dropping ? `${said(dropping.amount)} at ${dropping.payee} on ${dropping.date}` : "This charge"} is deleted in YNAB and comes off this list. Use it for a hold that never became a charge. This cannot be undone here.`}
          confirmLabel="Drop"
          variant="danger"
          onConfirm={() => {
            const item = dropping;
            setDropping(null);
            if (item) void dropItem(item);
          }}
          onCancel={() => setDropping(null)}
        />
        {phase.state === "ready" && (pairs.length > 0 || merged !== null) && (
          <DoubledCharges pairs={pairs} merged={merged} busy={saving} canMerge={!!merge} onMerge={(these) => void mergeThese(these)} />
        )}
        {phase.state === "ready" && writeError && (
          <p role="alert" className="text-base text-red-700 dark:text-red-400">
            {writeError}
          </p>
        )}
        {phase.state === "loading" && <p role="status" className="text-base text-gray-700 dark:text-gray-300">Reading the transactions…</p>}
        {phase.state === "failed" && (
          <div role="alert" className="space-y-2">
            <p className="text-base text-red-700 dark:text-red-400">{phase.error}</p>
            <button type="button" className={SECONDARY} onClick={() => setRound((r) => r + 1)}>
              Try again
            </button>
          </div>
        )}
        {phase.state === "ready" && left === 0 && <p className="text-base text-gray-700 dark:text-gray-300">Nothing is waiting to be approved.</p>}
        {phase.state === "ready" && left > 0 && page.length === 0 && (
          <div className="space-y-3">
            <p className="text-base text-gray-700 dark:text-gray-300">{left === 1 ? "1 is still unapproved." : `${left} are still unapproved.`}</p>
            <button type="button" className={SECONDARY} onClick={() => setRound((r) => r + 1)}>
              Go through them again
            </button>
          </div>
        )}
        {phase.state === "ready" && page.length > 0 && (
          <>
            <p className="text-sm text-gray-600 dark:text-gray-400">
              Showing {start + 1}–{start + page.length} of {left}, oldest first. Nothing goes to YNAB until you tap Approve.
            </p>
            {groups.map((group, at) =>
              group.items[0]?.check !== undefined ? (
                <div key={group.key} className="space-y-3">
                  {groups[at - 1]?.items[0]?.check === undefined && (
                    <h2 className="pt-2 text-lg font-semibold text-gray-900 dark:text-gray-100">Checks</h2>
                  )}
                  <CheckCard
                    group={group}
                    categories={categories}
                    image={images?.get(group.items[0].id)}
                    note={checkNotes[group.items[0].id]}
                    onItemCategory={onItemCategory}
                    onTick={onTick}
                    onImage={(item, file) => void offerImage(item, file)}
                    canUndo={replaced[group.items[0].id] !== undefined}
                    onUndo={(item) => void undoImage(item)}
                    error={imageFailedId === group.items[0].id ? imageError : null}
                    onKeep={onKeep}
                    onDrop={drop ? setDropping : null}
                    busy={saving}
                  />
                </div>
              ) : (
                <GroupCard key={group.key} group={group} categories={categories} onGroupCategory={onGroupCategory} onItemCategory={onItemCategory} onTick={onTick} onTickAll={onTickAll} onAlways={approve ? (g, id) => void always(g, id) : null} onKeep={onKeep} onDrop={drop ? setDropping : null} busy={saving} />
              ),
            )}
            <div className="sticky bottom-(--tt-nav-h) flex flex-wrap gap-2 bg-gray-50 dark:bg-gray-900 py-2">
              <button
                type="button"
                disabled={!approve || picked.length === 0 || saving}
                onClick={() => void approvePage()}
                className={`${BUTTON} flex-1 bg-blue-600 text-white disabled:opacity-50`}
              >
                {saving ? "Approving…" : `Approve ${picked.length}`}
              </button>
              {start + page.length < left && (
                <button type="button" disabled={saving} className={SECONDARY} onClick={() => setStart((s) => s + page.length)}>
                  Skip this page
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
