// The Sort sheet: one charge's facts at the top, the YNAB categories with what is left in each (or a split), a memo, and
// Done, Later, Not mine and Drop (a catch that never became a charge: off the list, nothing written to YNAB). Done queues the entered transaction in the YNAB outbox and claims the alert, so it leaves every
// phone. Every load here has a deadline with Try again (rule 32); every control is at least 48 px (rule 42's dialog).
import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { useNavigate, useOutletContext, useParams } from "react-router";
import { useLiveQuery } from "dexie-react-hooks";
import { openWithin, LaunchTimeout } from "pwa-kit/launch-gate";
import type { LaunchTiming } from "pwa-kit/launch-gate";
import { useSettled, useTapGuard } from "pwa-kit/tap";
import { PHONE_FAILED, ownWords } from "@/core/own-words";
import { useSave, useSayIfLeft } from "@/hooks/use-save";
import { YnabRepository } from "@/db/repositories/ynab-repository";
import type { YnabCategory, YnabTransactionInput } from "@/contracts/types";
import { ANYONE } from "@/family/cards";
import { useYnabOn } from "@/settings/connections";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { SaveError } from "@/components/feedback/save-error";
import { MicRow } from "@/components/forms/mic-row";
import { AvailableLines, CategoryPicker } from "./CategoryPicker";
import { MEMO_LIMIT, orderMemo } from "./amazon-memo";
import { SplitEditor } from "./SplitEditor";
import { newPart, partCents, remainderCents, splitReady, type SplitPart } from "./split";
import { dropReceiptShots, receiptShotsOf, type ReceiptReader } from "./receipt-read";
import { groupLines, receiptSplits } from "./receiptSplits";
import {
  SUGGEST_LATE_MS,
  buildRequest,
  readHistory,
  resolveGrouping,
  resolveSuggestion,
  seenCategoryIds,
  suggestAtOnce,
  tallyFor,
  type AtOnce,
  type SortChargeAsk,
  type Suggestion,
} from "./suggest";
import { readShortMode } from "@/ynab/payee-rules";
import { readTally, TALLY_FRESH_MS } from "@/ynab/tally";
import { judgeTransfer, missingPayeeLine, transferPayee, transferTitle, type TransferOffer } from "./transfer";
import type { FamilyFeed } from "./sort-context";
import type { FeedPhase } from "./useAlerts";
import { UnsavedList } from "./UnsavedCharges";
import { findUnsaved, forgetUnsaved, keepNoteOwed, keepUnsaved, noteAgain, noteFailedWords, noteWritten } from "./unsaved";
import { chargeDate, dropCharge, handOff, keepCharge, money, readSorted, shortBy, takeBack, whenLine, type WaitingCharge } from "./waiting";

const ynab = new YnabRepository();
/** The memo's longest: YNAB keeps 200 characters, and the writer adds its marker to the tail. */
const MEMO_MAX = MEMO_LIMIT;
/** The balances' deadline: slow at 3 s, Try again at 6 s, given up at 12 s. */
const BALANCE_TIMING: Required<LaunchTiming> = { slowAfterMs: 3_000, tryAgainAfterMs: 6_000, timeoutMs: 12_000 };
/** YNAB's own groups, not ones a charge is sorted into. */
const NOT_FOR_CHARGES = new Set(["Internal Master Category", "Credit Card Payments", "Hidden Categories"]);

const PRIMARY = "min-h-12 rounded-xl bg-blue-600 px-4 text-base font-semibold text-white disabled:bg-gray-300 disabled:text-gray-600 dark:disabled:bg-gray-700 dark:disabled:text-gray-300";
const SECONDARY = "min-h-12 rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-4 text-base font-medium text-gray-800 dark:text-gray-100";
const LINK = "min-h-12 rounded-lg px-3 text-base font-medium text-blue-700 dark:text-blue-400";

function seconds(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  return `${s} second${s === 1 ? "" : "s"}`;
}

/** The sheet's frame: a dialog that rises from the bottom, its title read out, Escape and the dimmed page close it. */
function Sheet({ title, onClose, children, footer, scroller }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; scroller?: RefObject<HTMLDivElement | null> }) {
  const titleId = useId();
  const ref = useRef<HTMLDivElement>(null);
  // the second tap of the double tap that opened the sheet lands on the dimmed page: it does not close it
  const settled = useSettled();
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center">
      <div
        aria-hidden="true"
        onClick={() => {
          if (settled()) onClose();
        }}
        className="absolute inset-0 bg-black/40"
      />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
        }}
        className="relative flex max-h-[92dvh] w-full max-w-lg flex-col rounded-t-2xl bg-gray-50 dark:bg-gray-900 shadow-xl outline-none"
      >
        <div ref={scroller} className="overflow-y-auto overscroll-contain px-4 pt-4 pb-2">
          <h2 id={titleId} className="text-2xl font-bold text-gray-900 dark:text-gray-100 break-words">
            {title}
          </h2>
          {children}
        </div>
        {footer && (
          <div data-sheet-footer className="border-t border-gray-200 dark:border-gray-700 px-4 pt-3 pb-[max(1rem,var(--tt-bar-inset))]">{footer}</div>
        )}
      </div>
    </div>
  );
}

/** A wait in words, with Try again once it is offered and after it failed. */
function Waiting({ phase, words, failed, onRetry }: { phase: FeedPhase; words: { opening: string; slow: string }; failed: string | null; onRetry: () => void }) {
  const line = phase === "failed" ? failed : phase === "slow" || phase === "retryable" ? words.slow : words.opening;
  return (
    <div role="status" className="mt-4 space-y-2">
      <p className={`text-base ${phase === "failed" ? "text-red-700 dark:text-red-400" : "text-gray-700 dark:text-gray-300"}`}>{line}</p>
      {(phase === "retryable" || phase === "failed") && (
        <button type="button" onClick={onRetry} className={SECONDARY}>
          Try again
        </button>
      )}
    </div>
  );
}

/** The balances, read from YNAB each time the sheet opens, with a deadline; the kept ones stay shown meanwhile. */
function useBalances(enabled: boolean, refresh: () => Promise<void>, timing: LaunchTiming | undefined) {
  const { slowAfterMs, tryAgainAfterMs, timeoutMs } = { ...BALANCE_TIMING, ...timing };
  const [phase, setPhase] = useState<FeedPhase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const refreshRef = useRef(refresh);
  useEffect(() => {
    refreshRef.current = refresh;
  });
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    const abort = new AbortController();
    openWithin(() => refreshRef.current(), {
      slowAfterMs,
      tryAgainAfterMs,
      timeoutMs,
      signal: abort.signal,
      onPhase: (p) => {
        if (current) setPhase(p);
      },
    }).then(
      () => {
        if (!current) return;
        setPhase("ready");
        setError(null);
      },
      (err: unknown) => {
        if (!current) return;
        setPhase("failed");
        console.error(err);
        setError(
          err instanceof LaunchTimeout
            ? `YNAB did not answer in ${seconds(timeoutMs)}; these balances are from before.`
            : `${ownWords(err, "YNAB could not be reached.", PHONE_FAILED)} These balances are from before.`,
        );
      },
    );
    return () => {
      current = false;
      abort.abort();
    };
  }, [enabled, attempt, slowAfterMs, tryAgainAfterMs, timeoutMs]);
  return { phase, error, retry: () => setAttempt((n) => n + 1) };
}

/**
 * Whether YNAB's tally can be read for the suggestion: at once when one is kept (a newer one is read meanwhile, for the next charge),
 * else once this sheet's read of it has ended, whether it was read or not.
 */
function useTallyRead(enabled: boolean, refresh: () => Promise<void>): boolean {
  // a tally old enough to be read again (or kept before the transfers were) is waited for, so the sheet is not drawn from a stale one
  const [kept] = useState(() => {
    const tally = readTally();
    return tally !== null && tally.transfers !== undefined && Date.now() - tally.readAt < TALLY_FRESH_MS;
  });
  const [ended, setEnded] = useState(false);
  const refreshRef = useRef(refresh);
  useEffect(() => {
    refreshRef.current = refresh;
  });
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    refreshRef
      .current()
      .catch(() => {})
      .finally(() => {
        if (current) setEnded(true);
      });
    return () => {
      current = false;
    };
  }, [enabled]);
  return kept || ended;
}

/** Where the AI's suggestion stands: asking while the mill answers, slow when its deadline passed, quiet otherwise. */
type SuggestStatus = "off" | "asking" | "slow" | "done";

/**
 * Asks the mill where the charge goes once `ready` (the categories and their balances are in). Past the deadline the sheet says it is
 * slow but the wait goes on for SUGGEST_LATE_MS more, so an answer that comes late still reaches `onSuggestion` (which leaves a choice
 * already made alone) and clears the notice. Nothing is said of a refusal (no licence) or a failure: the sheet works by hand.
 */
function useSuggestion(opts: {
  suggest: SortChargeAsk | null;
  timeoutMs: number;
  ready: boolean;
  charge: WaitingCharge;
  categories: YnabCategory[] | undefined;
  onSuggestion: (suggestion: Suggestion) => void;
}): SuggestStatus {
  const { suggest, timeoutMs, ready } = opts;
  const [result, setResult] = useState<"slow" | "done" | null>(null);
  const latest = useRef(opts);
  useEffect(() => {
    latest.current = opts;
  });
  useEffect(() => {
    const { charge: c, categories: list } = latest.current;
    if (!suggest || !ready || !list) return;
    const abort = new AbortController();
    let current = true;
    const owner = c.owner === ANYONE ? undefined : c.owner;
    const request = buildRequest({ merchant: c.merchant, amount: c.amount, owner }, list, readHistory(c.merchant), undefined, tallyFor(c.alert.merchant ?? "", readTally(), list));
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      if (!current) return;
      setResult("slow");
      giveUp = setTimeout(() => abort.abort(), SUGGEST_LATE_MS);
    }, timeoutMs);
    const stopTimers = () => {
      clearTimeout(timer);
      clearTimeout(giveUp);
    };
    suggest(request, abort.signal).then(
      (answer) => {
        if (!current || abort.signal.aborted) return;
        stopTimers();
        setResult("done");
        // Food and Household are suggested only for a merchant seen there before; a stranger's guess falls to Stuff I Forgot to Budget For
        const suggestion = resolveSuggestion(answer, list, c.amount, seenCategoryIds(c.alert.merchant ?? "", list, readTally()));
        if (suggestion) latest.current.onSuggestion(suggestion);
      },
      () => {
        if (!current || abort.signal.aborted) return;
        stopTimers();
        setResult("done");
      },
    );
    return () => {
      current = false;
      stopTimers();
      abort.abort();
    };
  }, [suggest, ready, timeoutMs]);
  return result ?? (suggest && ready ? "asking" : "off");
}

/** Where the photographed receipt stands: read by the mill, its lines grouped, then done; `failed` ends it with a sentence. */
type ReceiptStatus =
  | { phase: "off" }
  | { phase: "reading" | "grouping" | "slow" }
  | { phase: "failed"; message: string }
  | { phase: "done"; why: string; line: string | null; parts: { categoryId: string; amount: number }[]; kept: boolean };

/** The parts a photographed receipt makes of the charge, as the sheet's own category ids and typed dollars. */
interface ReceiptParts {
  parts: { categoryId: string; amount: string }[];
}

/**
 * Reads the receipt photographed for the charge once the categories are in: the receipt grind reads its lines, the sort-charge grind
 * groups them, and receiptSplits spreads the tax and checks the total against the charge. Each wait has the deadline; `onParts` is
 * given the split (or the one category) and answers false when his own choice stands instead; a receipt that cannot make one (over
 * the charge) fails with its plain sentence.
 */
function useReceipt(opts: {
  shots: Blob[] | undefined;
  readReceipt: ReceiptReader | null;
  suggest: SortChargeAsk | null;
  timeoutMs: number;
  charge: WaitingCharge;
  categories: YnabCategory[] | undefined;
  onParts: (result: ReceiptParts | { categoryId: string }) => boolean;
}): { status: ReceiptStatus; retry: () => void } {
  const { shots, readReceipt, suggest, timeoutMs } = opts;
  const [status, setStatus] = useState<ReceiptStatus>({ phase: "off" });
  const [attempt, setAttempt] = useState(0);
  const latest = useRef(opts);
  useEffect(() => {
    latest.current = opts;
  });
  const ready = !!opts.categories;
  useEffect(() => {
    const { charge: c, categories: list, onParts } = latest.current;
    if (!shots || !ready || !list) return;
    if (!readReceipt || !suggest) return;
    const abort = new AbortController();
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const within = <T,>(work: Promise<T>): Promise<T> =>
      new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          setStatus({ phase: "slow" });
          abort.abort();
        }, timeoutMs);
        work.then(resolve, reject).finally(() => clearTimeout(timer));
      });
    const fail = (message: string) => {
      if (current) setStatus({ phase: "failed", message });
    };
    const run = async () => {
      setStatus({ phase: "reading" });
      const read = await within(readReceipt(c.merchant, shots, abort.signal));
      if (!current || abort.signal.aborted) return;
      if (!read.ok) return fail(read.error);
      const lines = read.answer.lines.filter((l) => l.price > 0).map((l) => ({ text: l.text, price: l.price }));
      if (lines.length === 0) return fail(read.answer.unreadable ?? "No lines could be read from the receipt. Take the photo again, or choose by hand.");
      setStatus({ phase: "grouping" });
      const owner = c.owner === ANYONE ? undefined : c.owner;
      const request = buildRequest({ merchant: c.merchant, amount: c.amount, owner }, list, readHistory(c.merchant), lines, tallyFor(c.alert.merchant ?? "", readTally(), list));
      const answer = await within(suggest(request, abort.signal));
      if (!current || abort.signal.aborted) return;
      const resolved = resolveGrouping(answer, list);
      const groups = resolved && groupLines(lines, resolved.grouping);
      if (!resolved || !groups) return fail("The factory could not sort the receipt's lines into your categories. Choose by hand.");
      const tax = read.answer.tax;
      const total = read.answer.total;
      const split = receiptSplits({
        groups,
        taxCents: tax === null ? null : Math.round(tax * 100),
        totalCents: total === null ? null : Math.round(total * 100),
        chargeCents: Math.round(c.amount * 100),
      });
      if (!split.ok) return fail(split.line);
      const used =
        split.rows.length === 1
          ? onParts({ categoryId: split.rows[0]!.categoryId })
          : onParts({ parts: split.rows.map((r) => ({ categoryId: r.categoryId, amount: (r.cents / 100).toFixed(2) })) });
      setStatus({ phase: "done", why: resolved.why, line: split.line, parts: split.rows.map((r) => ({ categoryId: r.categoryId, amount: r.cents / 100 })), kept: !used });
    };
    run().catch((err: unknown) => {
      if (!current || abort.signal.aborted) return;
      fail(err instanceof Error && err.message ? err.message : "The receipt could not be read. Choose by hand.");
    });
    return () => {
      current = false;
      clearTimeout(timer);
      abort.abort();
    };
  }, [shots, ready, readReceipt, suggest, timeoutMs, attempt]);
  // a receipt photographed while the factory cannot be asked (the licence went) is said so, not waited for
  const notReady: ReceiptStatus = { phase: "failed", message: "The factory is not ready to read the receipt. Choose by hand." };
  return { status: shots && (!readReceipt || !suggest) ? notReady : status, retry: () => setAttempt((n) => n + 1) };
}

function chargeTitle(charge: WaitingCharge): string {
  return `${money(charge.amount)} at ${charge.merchant}`;
}

/** The sheet for one charge that is waiting. `sayIfLeft` is the whole sheet's: this one gives way while the sheet stays open. */
function ChargeSheet({ family, charge, onClose, stillOpen, sayIfLeft }: { family: FamilyFeed; charge: WaitingCharge; onClose: () => void; stillOpen: () => boolean; sayIfLeft: ReturnType<typeof useSayIfLeft> }) {
  const guard = useTapGuard();
  const scroller = useRef<HTMLDivElement>(null);
  const memoId = useId();
  const accountId = useId();
  const reasonId = useId();
  const onceId = useId();
  const cardId = useId();
  const sourceId = useId();
  const ynabOn = useYnabOn();
  const categories = useLiveQuery(
    async () => (await ynab.listCategories()).filter((c: YnabCategory) => !c.hidden && !NOT_FOR_CHARGES.has(c.groupName)),
    [],
  );
  const accounts = useLiveQuery(async () => (await ynab.listAccounts()).filter((a) => !a.closed), []);
  const payees = useLiveQuery(() => ynab.listPayees(), []);
  const balances = useBalances(ynabOn, family.refreshBalances, family.balanceTiming);

  const { alert, amount } = charge;
  const cardAccount = family.book.account(alert.last4);
  const [chosenAccount, setChosenAccount] = useState("");
  const account = cardAccount ?? (chosenAccount || null);
  const accountName = accounts?.find((a) => a.id === account)?.name;
  const [categoryId, setCategoryId] = useState<string | null>(null);
  // Strict or Cleanup mode (Settings > YNAB), read as the sheet opens
  const [shortMode] = useState(readShortMode);
  const [splitting, setSplitting] = useState(false);
  const [parts, setParts] = useState<SplitPart[]>(() => [newPart(), newPart()]);
  // an Amazon charge's memo is written from its order mail's items; he can edit or clear it before Done
  const [memo, setMemo] = useState(() => orderMemo(family.feed.alerts ?? [], charge.merchant, amount, alert.when));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [dropping, setDropping] = useState(false);
  // the phone refusing to keep Not mine, Mine after all, Keep or Drop in its own lists
  const { save: tryList, error: listError } = useSave();
  // Done or Try again elsewhere (this sheet closed and opened again meanwhile) is writing this charge
  const savingElsewhere = !saving && family.holding(alert.id) !== null;
  // what Done writes was read at the tap: until it ends, nothing it is made of can be changed, by him or by an answer that comes late
  const sending = saving || savingElsewhere;
  // the transfer offer the sheet showed at the Done being sent: YNAB's tally read meanwhile does not redraw it
  const [offerSent, setOfferSent] = useState<TransferOffer | null>(null);

  const navigate = useNavigate();
  // the receipt photographed for this charge, if the camera page has just handed it back
  const [shots] = useState(() => receiptShotsOf(alert.id));
  useEffect(() => () => dropReceiptShots(alert.id), [alert.id]);

  // the suggestion fills the sheet in only while nothing has been chosen by hand; a receipt he photographed takes its place
  const touched = useRef(shots !== undefined);
  // whether he has chosen by hand since he gave the receipt (the photos, or Try again): its answer then leaves his choice alone
  const choseSinceReceipt = useRef(false);
  const byHand = () => {
    touched.current = true;
    choseSinceReceipt.current = true;
  };
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  const [notTransfer, setNotTransfer] = useState(false);
  const [chosenCard, setChosenCard] = useState("");
  const [chosenSource, setChosenSource] = useState("");
  // first what he taught, else what the merchant normally goes to, both at once with no grist; else the mill is asked
  const tallyRead = useTallyRead(ynabOn && !shots, family.refreshTally);
  // a card payment is money moved to one of his cards, not an expense: offered as a Transfer (to a card YNAB has a transfer payee for) until he says otherwise
  // a payment YNAB already holds as a transfer (same amount, within two days) is shown as that one, whatever the alert calls the merchant
  // the same judgement Home's Waiting draws (judgeTransfer); a card with no transfer payee is said in `missing`, not dropped
  const judged =
    ynabOn && !shots && tallyRead && accounts && payees && categories
      ? judgeTransfer({
          merchant: alert.merchant ?? "",
          amount,
          date: chargeDate(alert.when),
          account: accounts.find((a) => a.id === account),
          accounts,
          payees,
          categories,
          tally: readTally(),
        })
      : null;
  const offer = saving ? offerSent : (judged?.offer ?? null);
  const missingPayee = judged?.missing ?? [];
  // a transfer YNAB already holds is shown whatever a suggestion has chosen meanwhile: there is nothing to choose
  const transferMode = offer !== null && !notTransfer && (offer.held === true || (categoryId === null && !splitting));
  const transferTo = offer ? (offer.account ?? offer.cards?.find((c) => c.id === chosenCard)) : undefined;
  // a payment read on the card itself comes from a cash account: the one there is, or the one he chooses of several
  const transferSource = offer ? (offer.source ?? offer.sources?.find((a) => a.id === chosenSource)) : undefined;
  const transferPayeeId = transferTo && payees ? transferPayee(transferTo, payees)?.id : undefined;
  // no category is chosen for him until the judgement is made: a suggestion landing first would turn a card payment into an expense
  const suggesting = ynabOn && !shots && !transferMode && judged !== null;
  const [atOnce, setAtOnce] = useState<AtOnce | "ask" | null>(null);
  if (atOnce === null && !sending && suggesting && tallyRead && categories && categories.length > 0) {
    // the alert's own merchant: a charge with none ('A charge' on the sheet) has no tally and teaches nothing
    const local = suggestAtOnce(alert.merchant ?? "", categories, readTally(), amount);
    setAtOnce(local ?? "ask");
    if (local && categoryId === null && !splitting) {
      setSuggestion(local);
      setCategoryId(local.categoryId);
    }
  }
  // Done after he changed the suggestion to one category teaches it for the merchant, unless he says it is just this once
  const [justOnce, setJustOnce] = useState(false);
  const suggestStatus = useSuggestion({
    suggest: suggesting && atOnce === "ask" ? family.suggest : null,
    timeoutMs: family.suggestTimeoutMs,
    ready: !!categories && categories.length > 0 && ["ready", "failed", "retryable"].includes(balances.phase),
    charge,
    categories,
    onSuggestion: (s) => {
      if (touched.current) return;
      setSuggestion(s);
      if ("categoryId" in s) setCategoryId(s.categoryId);
      else {
        setSplitting(true);
        setParts(s.parts.map((p) => ({ ...newPart(p.categoryId), amount: p.amount.toFixed(2) })));
      }
    },
  });
  const suggestedShown = suggestion !== null && ("categoryId" in suggestion ? !splitting && categoryId === suggestion.categoryId : splitting);
  const [fullList, setFullList] = useState(false);
  const changedTo = suggestion !== null && !splitting && categoryId !== null && !suggestedShown ? categories?.find((c) => c.id === categoryId) : undefined;
  const receipt = useReceipt({
    shots: ynabOn ? shots : undefined,
    readReceipt: family.readReceipt,
    suggest: family.suggest,
    timeoutMs: family.receiptTimeoutMs,
    charge,
    categories,
    onParts: (result) => {
      if (choseSinceReceipt.current) return false;
      if ("parts" in result) {
        setSplitting(true);
        setParts(result.parts.map((p) => ({ ...newPart(p.categoryId), amount: p.amount })));
      } else {
        setSplitting(false);
        setCategoryId(result.categoryId);
      }
      return true;
    },
  });
  // Try again gives the receipt anew, so its answer takes the place of what he chose before it
  const retryReceipt = () => {
    choseSinceReceipt.current = false;
    receipt.retry();
  };
  // like the suggestion's box: the receipt's words stay only while the sheet still shows what the receipt made of the charge, or
  // when his own choice stood against them, so that what was read is still said
  const receiptUsed =
    receipt.status.phase === "done" &&
    !receipt.status.kept &&
    (receipt.status.parts.length === 1 ? !splitting && categoryId === receipt.status.parts[0]!.categoryId : splitting);
  const receiptShown = receiptUsed || (receipt.status.phase === "done" && receipt.status.kept);
  // a suggestion, or a receipt, of one category opens the list narrowed to it, with an X (clearChoice) that brings the full list back for good
  const narrowed = !fullList && ((suggestedShown && suggestion !== null && "categoryId" in suggestion) || (receiptUsed && receipt.status.phase === "done" && receipt.status.parts.length === 1));
  const selectCategory = (id: string) => {
    byHand();
    setCategoryId(id);
  };
  const clearChoice = () => {
    byHand();
    setFullList(true);
    setCategoryId(null);
    // the full list begins at its top, with its search field
    if (scroller.current) scroller.current.scrollTop = 0;
  };
  const changeParts = (next: SplitPart[]) => {
    byHand();
    setParts(next);
  };

  // the transfer YNAB already holds needs no account chosen and no write
  const heldMode = transferMode && offer?.held === true;
  const ready = heldMode ? true : transferMode ? !!transferPayeeId && (!offer?.sources || !!transferSource) : splitting ? splitReady(parts, amount) : categoryId !== null;
  // a category that cannot cover its part of the charge: in Strict mode (the setting, the default) Done is off and says which is short; in
  // Cleanup mode it warns and Done goes through, YNAB takes the overspend
  const shortNames = transferMode
    ? []
    : (splitting
        ? parts.map((p) => ({ categoryId: p.categoryId, amount: (partCents(p.amount) ?? 0) / 100 }))
        : categoryId !== null
          ? [{ categoryId, amount }]
          : []
      ).flatMap((p) => {
        const category = categories?.find((c) => c.id === p.categoryId);
        const lack = category && p.amount > 0 ? shortBy(category, p.amount) : null;
        return category && lack !== null ? [{ name: category.name, lack: money(lack) }] : [];
      });
  const strict = shortMode === "strict";
  const shortReason = strict && shortNames.length > 0 ? shortNames.map((n) => `${n.name} is short by ${n.lack}`).join("; ") : null;
  const shortLines = strict ? [] : shortNames.map((n) => `${n.name} will be short by ${n.lack}`);
  const reason = !ynabOn
    ? null
    : savingElsewhere
      ? SAVING_LINE
    : heldMode
      ? null
      : !family.writer
      ? "This phone cannot write to YNAB yet."
      : !account
        ? accounts === undefined
          ? "YNAB's account list has not loaded yet."
          : accounts.length === 0
            ? "YNAB has no open account to choose. Refresh YNAB under Settings."
            : "Choose the YNAB account first."
        : transferMode
          ? transferPayeeId
            ? offer?.sources && !transferSource
              ? "Choose which account paid it."
              : null
            : "Choose which card this pays."
        : splitting
          ? remainderCents(parts, amount) !== 0
            ? "The parts must add up to the charge."
            : parts.some((p) => p.categoryId === "" || (partCents(p.amount) ?? 0) <= 0)
              ? "Give every part a category and an amount."
              : shortReason
          : categoryId === null
            ? "Choose a category."
            : shortReason;
  // a card the book does not map is asked its account in the footer, beside the line that says why Done is off, where no scrolling hides it
  const askAccount = ynabOn && !cardAccount && !heldMode;
  const canDone = ynabOn && (heldMode || (!!family.writer && !!account)) && ready && !shortReason && !sending;

  function inputFor(accountId: string): YnabTransactionInput {
    return {
      // a payment read on the card itself is written from the cash account it came from, as a transfer to the card
      accountId: transferMode && transferSource ? transferSource.id : accountId,
      date: chargeDate(alert.when),
      amount,
      ...(transferMode && transferTo && transferPayeeId
        ? { transfer: { accountId: transferTo.id, payeeId: transferPayeeId } }
        : {
            ...(alert.merchant?.trim() ? { payeeName: alert.merchant.trim() } : {}),
            ...(splitting
              ? { splits: parts.map((p) => ({ categoryId: p.categoryId, amount: (partCents(p.amount) ?? 0) / 100 })) }
              : { categoryId: categoryId ?? undefined }),
          }),
      ...(memo.trim() ? { memo: memo.trim() } : {}),
    };
  }

  async function done() {
    if (!canDone || family.holding(alert.id) !== null || (!heldMode && (!family.writer || !account))) return;
    setSaving(true);
    setSaveError(null);
    // what is sent stands, as if he had chosen it himself: a suggestion or a receipt answering later changes nothing
    byHand();
    setOfferSent(offer);
    // the transfer YNAB already holds is not written again: Done only takes the alert off the list
    const write = heldMode || !family.writer || !account ? null : { writer: family.writer, input: inputFor(account) };
    const nameOf = (id: string) => categories?.find((c) => c.id === id)?.name;
    // a transfer is not a charge sorted into a category: nothing is recorded to suggest from, nothing taught
    const sortedInto = transferMode
      ? null
      : (splitting ? parts.map((p) => ({ id: p.categoryId, amount: (partCents(p.amount) ?? 0) / 100 })) : [{ id: categoryId ?? "", amount }])
          .map((p) => ({ category: nameOf(p.id), amount: p.amount }))
          .filter((p): p is { category: string; amount: number } => p.category !== undefined);
    const toNote = {
      charge,
      sortedInto,
      teach: !transferMode && changedTo && !justOnce ? { id: changedTo.id, name: changedTo.name } : null,
      account: !cardAccount && chosenAccount && alert.last4 ? { lastFour: alert.last4, accountId: chosenAccount } : null,
    };
    // the first Done of the family takes it: one another phone already took is not written twice
    const { taken, lookFirst, release } = await family.takeCharge(alert, { ...toNote, input: write?.input ?? null });
    if (taken === "gone") {
      // the feed is read again, and the sheet says it was sorted on another phone
      setSaving(false);
      return;
    }
    const after = { ...toNote, claimed: taken === "claimed" };
    try {
      try {
        if (write) await write.writer.create(write.input, { localId: `alert-${alert.id}`, ...(lookFirst ? { lookFirst } : {}) });
      } catch (err) {
        console.error(err);
        const why = ownWords(err, "This phone could not keep the transaction. Try again.");
        // the charge has been taken, and this sheet may be gone by now: the write is kept, and Home says so. What the claim's
        // answer, however late, has said of it since stands
        if (write) keepUnsaved({ ...after, ...findUnsaved(alert.id), ...toNote, input: write.input, reason: why });
        setSaveError(why);
        setSaving(false);
        return;
      }
      try {
        await noteWritten(after, family.sortedHere);
        // he may have tapped Later and opened another charge while this one was being taken: that sheet is not this Done's to close
        if (stillOpen()) onClose();
      } catch (err) {
        console.error(err);
        // YNAB has the charge: what is kept is the note alone, and it is no longer waiting, so this sheet gives way to its line
        sayIfLeft(err, noteFailedWords(charge), () => noteAgain(alert.id, family.sortedHere));
        keepNoteOwed({ ...after, ...findUnsaved(alert.id), ...toNote, input: write?.input ?? null });
        setSaving(false);
      }
    } finally {
      release();
    }
  }

  // the sheet closes on these two only once the phone has kept them
  async function notMine() {
    if (await tryList(() => handOff(alert.id), { left: `${chargeTitle(charge)} was not handed off.` })) onClose();
  }

  async function drop() {
    setDropping(false);
    const write = () => {
      dropCharge(alert.id);
      forgetUnsaved(alert.id);
    };
    if (await tryList(write, { left: `${chargeTitle(charge)} was not dropped.` })) onClose();
  }

  const owner = charge.owner === ANYONE ? null : charge.owner;
  const when = whenLine(alert.when);

  const footer = (
    <div className="space-y-2">
      {askAccount && accounts && accounts.length > 0 && (
        <div className="space-y-1">
          <label htmlFor={accountId} className="text-sm font-medium text-gray-700 dark:text-gray-300">
            YNAB account
          </label>
          <select
            id={accountId}
            disabled={sending}
            value={chosenAccount}
            onChange={(e) => setChosenAccount(e.target.value)}
            className="min-h-12 w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-3 text-base text-gray-900 dark:text-gray-100 disabled:opacity-50"
          >
            <option value="">Choose the account</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
          {alert.last4 && (
            <p className="text-sm text-gray-600 dark:text-gray-400">
              {`First charge on the card ending ${alert.last4}: choose its YNAB account once; later charges on it fill this in.`}
            </p>
          )}
        </div>
      )}
      {ynabOn &&
        shortLines.map((line, index) => (
          <p key={`${index}-${line}`} className="text-sm font-medium text-amber-700 dark:text-amber-400">
            {line}
          </p>
        ))}
      {saveError && <p className="text-sm text-red-700 dark:text-red-400">{saveError}</p>}
      <SaveError error={listError} />
      {charge.duplicate && (
        <p className="text-sm font-medium text-amber-700 dark:text-amber-400">
          Possible duplicate hold: the same card, store and amount came in within 10 minutes of another. It may drop off the card by itself.
        </p>
      )}
      {ynabOn && (
        <button
          type="button"
          disabled={!canDone}
          aria-describedby={reason ? reasonId : undefined}
          onClick={guard(() => void done())}
          className={`${PRIMARY} w-full`}
        >
          Done
        </button>
      )}
      {reason && ynabOn && (
        <p id={reasonId} className="text-center text-sm font-medium text-gray-700 dark:text-gray-300">
          {reason}
        </p>
      )}
      <div className="grid grid-cols-2 gap-2">
        <button type="button" onClick={guard(onClose)} className={SECONDARY}>
          Later
        </button>
        {charge.handed ? (
          <button type="button" disabled={sending} onClick={guard(() => void tryList(() => takeBack(alert.id), { left: `${chargeTitle(charge)} was not taken back.` }))} className={`${SECONDARY} disabled:opacity-50`}>
            Mine after all
          </button>
        ) : (
          <button
            type="button"
            disabled={sending}
            onClick={guard(() => void notMine())}
            className={`${SECONDARY} disabled:opacity-50`}
          >
            Not mine
          </button>
        )}
      </div>
      <div className={`grid gap-2 ${charge.duplicate ? "grid-cols-2" : "grid-cols-1"}`}>
        {charge.duplicate && (
          <button type="button" disabled={sending} onClick={guard(() => void tryList(() => keepCharge(alert.id), { left: `${chargeTitle(charge)} was not kept.` }))} className={`${SECONDARY} disabled:opacity-50`}>
            Keep
          </button>
        )}
        <button type="button" disabled={sending} onClick={guard(() => setDropping(true))} className={`${SECONDARY} disabled:opacity-50`}>
          Drop
        </button>
      </div>
      <ConfirmDialog
        open={dropping}
        title="Drop this charge?"
        message="It comes off the list on this phone and nothing is written to YNAB. Use it for a hold that never became a charge."
        confirmLabel="Drop"
        variant="danger"
        onCancel={() => setDropping(false)}
        onConfirm={() => void drop()}
      />
    </div>
  );

  return (
    <Sheet title={chargeTitle(charge)} onClose={onClose} footer={footer} scroller={scroller}>
      <dl className="mt-1 space-y-0.5 text-base text-gray-700 dark:text-gray-300">
        {alert.last4 && (
          <div>
            <dt className="sr-only">Card</dt>
            <dd>{owner ? `•••• ${alert.last4} · ${owner}` : `•••• ${alert.last4}`}</dd>
          </div>
        )}
        {accountName && (
          <div>
            <dt className="sr-only">YNAB account</dt>
            <dd>{accountName}</dd>
          </div>
        )}
        {when && (
          <div>
            <dt className="sr-only">When</dt>
            <dd>{when}</dd>
          </div>
        )}
        {charge.handed && family.other && <dd className="text-sm text-gray-500 dark:text-gray-400">Handed to {family.other}</dd>}
      </dl>

      {!ynabOn ? (
        <p className="mt-4 text-base text-gray-700 dark:text-gray-300">Connect YNAB under Settings to sort a charge into a category.</p>
      ) : (
        <fieldset disabled={sending} className="mt-4 min-w-0 space-y-4 disabled:opacity-60">
          {transferMode && offer && (
            <div className="space-y-3">
              <div role="status" className="rounded-lg bg-blue-50 dark:bg-blue-950 px-3 py-2 text-sm text-gray-800 dark:text-gray-100">
                <p className="text-base font-semibold">
                  {transferTitle(offer, transferTo, transferSource)}
                </p>
                <p className="mt-1">
                  {heldMode
                    ? "YNAB already has this payment as a transfer, so nothing is written to YNAB. Done only takes it off the list."
                    : "This looks like a credit card payment, so YNAB gets it as money moved to the card, with no budget category."}
                </p>
              </div>
              {offer.cards && (
                <div className="space-y-1">
                  <label htmlFor={cardId} className="text-sm font-medium text-gray-700 dark:text-gray-300">
                    Which card
                  </label>
                  <select
                    id={cardId}
                    value={chosenCard}
                    onChange={(e) => setChosenCard(e.target.value)}
                    className="min-h-12 w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-3 text-base text-gray-900 dark:text-gray-100"
                  >
                    <option value="">Choose the card</option>
                    {offer.cards.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {offer.sources && (
                <div className="space-y-1">
                  <label htmlFor={sourceId} className="text-sm font-medium text-gray-700 dark:text-gray-300">
                    Paid from
                  </label>
                  <select
                    id={sourceId}
                    value={chosenSource}
                    onChange={(e) => setChosenSource(e.target.value)}
                    className="min-h-12 w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-3 text-base text-gray-900 dark:text-gray-100"
                  >
                    <option value="">Choose the account</option>
                    {offer.sources.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <button type="button" onClick={() => setNotTransfer(true)} className={`${SECONDARY} w-full`}>
                Not a transfer
              </button>
            </div>
          )}
          {missingPayee.length > 0 && (
            <div role="status" className="rounded-lg bg-amber-50 dark:bg-amber-950 px-3 py-2 text-sm text-gray-800 dark:text-gray-100">
              <p className="text-base font-semibold">{missingPayeeLine(missingPayee)}</p>
              <p className="mt-1">This looks like a credit card payment, but YNAB has no transfer payee for the card yet, so it is shown here as an expense.</p>
            </div>
          )}
          {!transferMode && offer && notTransfer && (
            <button type="button" onClick={() => setNotTransfer(false)} className={LINK}>
              Make it a transfer
            </button>
          )}

          {!transferMode && (<>
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">{splitting ? "Split" : "Category"}</h3>
            <button
              type="button"
              onClick={() => {
                byHand();
                setSplitting((s) => !s);
              }}
              className={LINK}
            >
              {splitting ? "One category" : "Split"}
            </button>
          </div>

          {suggestStatus === "asking" && (
            <p role="status" className="text-sm text-gray-600 dark:text-gray-400">
              Asking for a suggestion…
            </p>
          )}
          {suggestStatus === "slow" && (
            <p role="status" className="text-sm text-amber-700 dark:text-amber-400">
              The suggestion is taking too long. Choose by hand.
            </p>
          )}
          {family.readReceipt && receipt.status.phase !== "reading" && receipt.status.phase !== "grouping" && (
            <button type="button" onClick={guard(() => navigate(`/sort/${alert.id}/receipt`))} className={`${SECONDARY} w-full`}>
              Photo the receipt
            </button>
          )}
          {(receipt.status.phase === "reading" || receipt.status.phase === "grouping") && (
            <p role="status" className="text-sm text-gray-600 dark:text-gray-400">
              {receipt.status.phase === "reading" ? "Reading the receipt…" : "Sorting the receipt's lines…"}
            </p>
          )}
          {receipt.status.phase === "slow" && (
            <div role="status" className="space-y-2 text-sm text-amber-700 dark:text-amber-400">
              <p>The receipt is taking too long. Choose by hand.</p>
              <button type="button" onClick={retryReceipt} className={SECONDARY}>
                Try again
              </button>
            </div>
          )}
          {receipt.status.phase === "failed" && (
            <div role="status" className="space-y-2 text-sm text-amber-700 dark:text-amber-400">
              <p>{receipt.status.message}</p>
              <button type="button" onClick={retryReceipt} className={SECONDARY}>
                Try again
              </button>
            </div>
          )}
          {receiptShown && receipt.status.phase === "done" && (
            <div role="status" className="rounded-lg bg-blue-50 dark:bg-blue-950 px-3 py-2 text-sm text-gray-800 dark:text-gray-100">
              <p>
                <span className="font-semibold">From the receipt · </span>
                {receipt.status.why}
              </p>
              {receipt.status.line && <p className="mt-1 font-medium">{receipt.status.line}</p>}
              {categories && <AvailableLines categories={categories} parts={receipt.status.parts} />}
            </div>
          )}
          {suggestedShown && (
            <div role="status" className="rounded-lg bg-blue-50 dark:bg-blue-950 px-3 py-2 text-sm text-gray-800 dark:text-gray-100">
              <p>
                <span className="font-semibold">Suggested · </span>
                {suggestion.why}
              </p>
              {categories && <AvailableLines categories={categories} parts={"parts" in suggestion ? suggestion.parts : [{ categoryId: suggestion.categoryId, amount }]} />}
            </div>
          )}
          {changedTo && (
            <div className="space-y-1">
              <label className="flex min-h-12 items-center gap-3 text-base font-medium text-gray-800 dark:text-gray-100">
                <input
                  type="checkbox"
                  checked={justOnce}
                  onChange={(e) => setJustOnce(e.target.checked)}
                  aria-describedby={onceId}
                  className="h-6 w-6 shrink-0"
                />
                Just this once
              </label>
              <p id={onceId} className="text-sm text-gray-600 dark:text-gray-400">
                {justOnce
                  ? "Done sorts only this charge; the suggestion here stays as it was."
                  : `Done also teaches the suggestion: ${changedTo.name} here from now on.`}
              </p>
            </div>
          )}

          {balances.phase !== "ready" && balances.phase !== "idle" && (
            <div role="status" className="space-y-2 text-sm">
              <p className={balances.phase === "failed" ? "text-amber-700 dark:text-amber-400" : "text-gray-600 dark:text-gray-400"}>
                {balances.phase === "failed"
                  ? balances.error
                  : balances.phase === "opening"
                    ? "Updating the balances from YNAB…"
                    : "Still waiting for YNAB…"}
              </p>
              {(balances.phase === "retryable" || balances.phase === "failed") && (
                <button type="button" onClick={balances.retry} className={SECONDARY}>
                  Try again
                </button>
              )}
            </div>
          )}

          {categories === undefined ? null : categories.length === 0 ? (
            <p className="text-base text-gray-700 dark:text-gray-300">No categories are kept yet. Refresh YNAB under Settings.</p>
          ) : splitting ? (
            <SplitEditor categories={categories} amount={amount} parts={parts} onChange={changeParts} />
          ) : (
            <CategoryPicker categories={categories} amount={amount} selected={categoryId} onSelect={selectCategory} onClear={narrowed ? clearChoice : undefined} />
          )}
          </>)}

          <div className="space-y-1">
            <div className="flex items-baseline justify-between gap-2">
              <label htmlFor={memoId} className="text-sm font-medium text-gray-700 dark:text-gray-300">
                Memo
              </label>
              <span className="text-xs text-gray-500 dark:text-gray-400">
                {memo.length} of {MEMO_MAX}
              </span>
            </div>
            {/* words a mic hold is still bringing in are left out too: the box keeps what was sent */}
            <MicRow name="Memo" value={memo} onChange={sending ? () => {} : setMemo} maxLength={MEMO_MAX} disabled={sending}>
              <input
                id={memoId}
                autoComplete="off"
                maxLength={MEMO_MAX}
                value={memo}
                onChange={(e) => setMemo(e.target.value)}
                className="min-h-12 w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-3 text-base text-gray-900 dark:text-gray-100"
              />
            </MicRow>
          </div>
        </fieldset>
      )}
    </Sheet>
  );
}

/** Said while this phone is still taking or writing the charge. */
const SAVING_LINE = "This phone is saving this charge now.";

/** The sheet for an alert id: the charge when it is waiting, the wait for the feed while it is read, or what became of it. */
export function SortSheet({ family, alertId, onClose }: { family: FamilyFeed; alertId: string; onClose: () => void }) {
  const charge = family.waiting.find((c) => c.alert.id === alertId);
  // the alert whose sheet is open now, null once no sheet is: asked by a Done that comes back late. It is kept here, not in the
  // ChargeSheet, which gives way to "not waiting any more" as soon as the charge is taken while the sheet itself is still open
  const openId = useRef<string | null>(null);
  useEffect(() => {
    openId.current = alertId;
    return () => {
      openId.current = null;
    };
  }, [alertId]);
  const sayIfLeft = useSayIfLeft();
  if (charge) return <ChargeSheet key={alertId} family={family} charge={charge} onClose={onClose} stillOpen={() => openId.current === alertId} sayIfLeft={sayIfLeft} />;

  // a charge taken whose write failed is not waiting any more, and no other phone sorted it: say what became of it
  const unsaved = family.unsaved.filter((u) => u.charge.alert.id === alertId);
  const { phase, error, refresh } = family.feed;
  const closeFooter = (
    <button type="button" onClick={onClose} className={`${SECONDARY} w-full`}>
      Close
    </button>
  );
  let body: ReactNode;
  if (unsaved.length > 0) {
    body = (
      <div className="mt-4">
        <UnsavedList entries={unsaved} family={family} onDismissed={onClose} />
      </div>
    );
  } else if (family.holding(alertId) === "ours") {
    body = (
      <p role="status" className="mt-4 text-base text-gray-700 dark:text-gray-300">
        {SAVING_LINE}
      </p>
    );
  } else if (!family.on) {
    body = <p className="mt-4 text-base text-gray-700 dark:text-gray-300">Family is Off on this phone. Turn it on under Settings to sort the family's charges.</p>;
  } else if (family.blocked) {
    body = <p className="mt-4 text-base text-gray-700 dark:text-gray-300">{family.blocked} under Settings &gt; Factory to read the family's charges.</p>;
  } else if (phase === "ready") {
    const record = readSorted().find((r) => r.id === alertId);
    body = (
      <p className="mt-4 text-base text-gray-700 dark:text-gray-300">
        {(record && record.by === (family.me ?? "This phone")) || family.tookUnwritten(alertId)
          ? "You sorted this charge already."
          : "This charge is not waiting any more: it was sorted on another phone."}
      </p>
    );
  } else {
    body = (
      <Waiting
        phase={phase}
        words={{ opening: "Reading the family's charges…", slow: "Still waiting for the backend…" }}
        failed={error}
        onRetry={refresh}
      />
    );
  }
  return (
    <Sheet title="Sort a charge" onClose={onClose} footer={closeFooter}>
      {body}
    </Sheet>
  );
}

/** The route /sort/:alertId, drawn over Home (whose feed it reads). */
export function SortRoute() {
  const { alertId = "" } = useParams();
  const family = useOutletContext<FamilyFeed>();
  const navigate = useNavigate();
  return <SortSheet family={family} alertId={alertId} onClose={() => navigate("/", { replace: true })} />;
}
