// Home's "Budget ideas": what keeps landing in Stuff I Forgot to Budget For, proposed as a category with an amount. Each idea has
// Add (the app creates the category and its target in YNAB and says so; when it cannot, it says exactly what to add by hand),
// Not now (hidden 90 days), Never, and Reply (his words go to the budget-idea-reply grind: the idea is revised, retired or explained, and
// his reason is kept for later ideas, src/ynab/budget-idea-reply.ts). Drawn only while YNAB is On and the budget has the fallback category.
// An answer of his that the phone will not keep (Not now, Never, what a reply changed) is said on the card (useSave), and what a reply
// said is kept, so Home drawn again shows it. An Add or a reply that fails once he has left Home is said by the app's notice, whose Try
// again makes it (useSayIfLeft).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { ownWords } from "@/core/own-words";
import { db } from "@/db/database";
import { useAskInTurn, type AskOne } from "@/hooks/use-ask-in-turn";
import { SAVE_FAILED, useSave, useSayIfLeft } from "@/hooks/use-save";
import { SaveError } from "@/components/feedback/save-error";
import { NoticeSays } from "@/contexts/notice-context";
import { YnabRepository } from "@/db/repositories/ynab-repository";
import { NotAllowed } from "@/factory/mill";
import { useYnabOn } from "@/settings/connections";
import { FALLBACK_NAME, OTHER_KIND, askKind, fallbackCategory } from "@/sort/suggest";
import { useCleanupDeps } from "@/sort/sort-context";
import { money, wholeMoney } from "@/sort/waiting";
import { ReplyBox, NO_ANSWER } from "@/components/forms/reply-box";
import { refreshCache } from "./cache";
import {
  type IdeaReplyAsk,
  type ReplyResult,
  addReason,
  applyRevisions,
  buildReplyRequest,
  readReasons,
  readRevisions,
  resolveReply,
  ruledOutPayees,
  writeRevision,
} from "./budget-idea-reply";
import { day } from "./tally";
import {
  dismiss,
  forgetNote,
  isDismissed,
  keepFarewell,
  keepNote,
  chooseShown,
  payeeSentence,
  proposeIdeas,
  readCharges,
  readDismissed,
  readIdeaSettings,
  readIntroduced,
  readKinds,
  readSaid,
  refreshIdeaCharges,
  takeFarewells,
  writeIntroduced,
  writeKind,
  type BudgetIdea,
  type KeptCharges,
} from "./budget-ideas";

/** The most payees asked about their kind in one visit to Home; the rest wait for the next. */
const KINDS_ASKED_AT_A_TIME = 8;
const BUTTON = "min-h-12 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-4 text-sm font-medium text-gray-800 dark:text-gray-100 disabled:opacity-50";

const dayLine = (date: string): string => {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y!, m! - 1, d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
};

/** The window event after an answer is kept: an answer that lands after he left reaches the card Home has drawn again. */
const ANSWERED = "budget-idea-answered";
const announce = () => window.dispatchEvent(new Event(ANSWERED));

/** Said after an Add that YNAB took and the phone would not keep: the group is read before a second create, so no harm comes of it. */
const NOT_NOTED = "This phone could not note that, so the idea may show again.";

/** What the idea is, in dollars: '$40 a month' or '$595 a year, due Feb 1, 2027'. */
const amountLine = (idea: BudgetIdea): string =>
  idea.cadence === "monthly" ? `${wholeMoney(idea.amount)} a month` : `${wholeMoney(idea.amount)} a year, due ${dayLine(idea.dueDate!)}`;

export function BudgetIdeas() {
  const on = useYnabOn();
  const { getClient, suggest, suggestTimeoutMs, replyIdea, replyTimeoutMs } = useCleanupDeps();
  const categories = useLiveQuery(() => db.ynabCategories.toArray(), []);
  const [charges, setCharges] = useState<KeptCharges | null>(readCharges);
  const [kinds, setKinds] = useState(readKinds);
  const [dismissed, setDismissed] = useState(readDismissed);
  const [busy, setBusy] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reasons, setReasons] = useState(readReasons);
  const [revisions, setRevisions] = useState(readRevisions);
  // what a reply said: a revised or explained idea's sentence under its card, and a retired idea's goodbye (shown once)
  const [notes, setNotes] = useState(() => readSaid().notes);
  const [farewells, setFarewells] = useState<string[]>([]);
  // the idea whose tap the phone would not keep: the line saying so is under its card
  const [unkept, setUnkept] = useState<string | null>(null);
  const { save: saveAnswer, error: answerError, clearError } = useSave();
  const { save: saveReply } = useSave();
  const asked = useRef(new Set<string>());
  const sayIfLeft = useSayIfLeft();

  const forgot = useMemo(() => (categories ? fallbackCategory(categories) : undefined), [categories]);
  const hasForgot = forgot !== undefined;

  // what was answered, read again when an answer is kept; a goodbye not yet shown is taken once the card can draw it
  useEffect(() => {
    if (!on || !hasForgot) return;
    const show = () => {
      const unseen = takeFarewells();
      if (unseen.length > 0) setFarewells((was) => [...was, ...unseen]);
    };
    const read = () => {
      setReasons(readReasons());
      setRevisions(readRevisions());
      setDismissed(readDismissed());
      setNotes((was) => ({ ...was, ...readSaid().notes }));
      show();
    };
    show();
    window.addEventListener(ANSWERED, read);
    return () => window.removeEventListener(ANSWERED, read);
  }, [on, hasForgot]);

  // the year's charges to the fallback: kept, and read from YNAB when they are old
  useEffect(() => {
    if (!on || !hasForgot) return;
    let cancelled = false;
    void (async () => {
      try {
        const read = await refreshIdeaCharges(await getClient());
        if (!cancelled && read) setCharges(read);
      } catch {
        // nothing blocks on YNAB: the ideas from what is kept stay, and the next visit tries again
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [on, hasForgot, getClient]);

  // what each payee's spend is for, asked once of the guesser and kept
  const payeesToAsk = useMemo(() => {
    const spend = new Map<string, { name: string; dollars: number }>();
    for (const c of charges?.charges ?? []) {
      const key = c.payee.trim().toLowerCase();
      spend.set(key, { name: c.payee, dollars: (spend.get(key)?.dollars ?? 0) + c.amount });
    }
    return [...spend].filter(([key]) => !kinds.has(key)).sort((a, b) => b[1].dollars - a[1].dollars).map(([, v]) => v.name);
  }, [charges, kinds]);
  const askWhatFor: AskOne | null =
    on && hasForgot && suggest
      ? async (payee, signal) => {
          try {
            const kind = await askKind(payee, suggest, signal);
            writeKind(payee, kind ?? OTHER_KIND);
            return () => setKinds(readKinds());
          } catch (err) {
            // the licence is not held: nothing more is asked; any other failure leaves this payee to the next visit
            if (err instanceof NotAllowed) return "stop";
            throw err;
          }
        }
      : null;
  // an answer shortens the list, so the limit is on all that were asked since Home opened
  useAskInTurn(payeesToAsk, askWhatFor, { asked, timeoutMs: suggestTimeoutMs, limit: KINDS_ASKED_AT_A_TIME });

  const today = day(Date.now());
  const settings = readIdeaSettings();
  const { shown, introduced } = useMemo(() => {
    if (!on || !forgot || !charges) return { shown: [], introduced: [] as string[] };
    const ideas = proposeIdeas(charges.charges, {
      today,
      kindOf: (payee) => {
        const kind = kinds.get(payee.trim().toLowerCase());
        return kind && kind !== OTHER_KIND ? kind : undefined;
      },
      settings,
      existingNames: (categories ?? []).map((c) => c.name),
      ruledOut: ruledOutPayees(reasons),
    });
    const hidden = new Set(ideas.filter((i) => isDismissed(dismissed, i.key)).map((i) => i.key));
    return chooseShown(applyRevisions(ideas, revisions), readIntroduced(today), hidden);
    // the thresholds are read from storage at each draw
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, forgot, charges, kinds, dismissed, categories, today, reasons, revisions, settings.minSpend, settings.minCharges]);
  const introducedKey = introduced.join("\u0000");
  useEffect(() => {
    if (introducedKey !== "") writeIntroduced(today, introducedKey.split("\u0000"));
  }, [introducedKey, today]);

  /** The idea is answered: what a reply said of it is done with. */
  const forgetSaid = useCallback((key: string) => {
    forgetNote(key);
    setNotes((was) => Object.fromEntries(Object.entries(was).filter(([k]) => k !== key)));
  }, []);

  async function answer(idea: BudgetIdea, how: "not-now" | "never") {
    setUnkept(idea.key);
    const kept = await saveAnswer(() => dismiss(idea.key, how), { left: `Your answer about the budget idea ${idea.name} was not saved.` });
    if (!kept) return;
    forgetSaid(idea.key);
    setDismissed(readDismissed());
  }

  /** Asks the grind about his words; resolves with what keeps the answer, and throws when none came that can be used. */
  async function askAbout(idea: BudgetIdea, words: string, ask: IdeaReplyAsk): Promise<() => void> {
    const names = (categories ?? []).filter((c) => !c.hidden).map((c) => c.name);
    const run = new AbortController();
    const deadline = setTimeout(() => run.abort(), replyTimeoutMs);
    try {
      const result = resolveReply(await ask(buildReplyRequest(idea, words, names), run.signal), idea, names);
      if (!result) throw new Error("The answer to the reply could not be used.");
      return keeping(idea, words, result);
    } finally {
      clearTimeout(deadline);
    }
  }

  /**
   * The write that keeps a reply's answer. It throws when the phone refuses; run again, it makes only the steps not yet made. The
   * card changes only when all are made, save that a sentence of an explanation or revision is drawn here even if it cannot be kept.
   */
  function keeping(idea: BudgetIdea, words: string, result: ReplyResult): () => void {
    const steps: (() => void)[] = [];
    let reason: string | undefined;
    // only a payee this idea was made from can be ruled out
    const mine = new Set(idea.payees.map((p) => p.trim().toLowerCase()));
    if (result.kind !== "explain") {
      const rulesOut = result.rulesOut.filter((p) => mine.has(p.trim().toLowerCase()));
      // a retire always keeps his reason (the grind's line of it, else his words); a revise keeps one only when the grind found one
      reason = result.note ?? (result.kind === "retire" ? words : undefined);
      // a retired idea is answered first: a reason kept alone could take its card away
      if (result.kind === "retire") steps.push(() => dismiss(idea.key, "never"));
      else steps.push(() => writeRevision(idea.key, result.revision));
      if (reason) {
        const kept = reason;
        steps.push(() => addReason({ words: kept, payees: rulesOut }));
      }
    }
    if (result.kind === "retire") {
      const goodbye = `${result.say}${reason ? ` Your reason, kept for later ideas: "${reason}"` : ""}`;
      steps.push(() => forgetNote(idea.key), () => keepFarewell(goodbye));
    } else {
      steps.push(() => keepNote(idea.key, result.say));
    }
    return () => {
      if (result.kind === "retire") setNotes((was) => Object.fromEntries(Object.entries(was).filter(([k]) => k !== idea.key)));
      else setNotes((was) => ({ ...was, [idea.key]: result.say }));
      while (steps.length > 0) {
        steps[0]!();
        steps.shift();
      }
      announce();
    };
  }

  /** null when the answer was used and kept, else what to tell him (the card stays, and his words). */
  async function reply(idea: BudgetIdea, words: string): Promise<string | null> {
    if (!replyIdea) return "Hold the licence to send a reply.";
    setUnkept(null);
    clearError();
    forgetSaid(idea.key);
    let keep: () => void;
    try {
      keep = await askAbout(idea, words, replyIdea);
    } catch (err) {
      console.error(err);
      sayIfLeft(err, `Your reply about the budget idea ${idea.name} got no answer.`, async () => (await askAbout(idea, words, replyIdea))());
      return NO_ANSWER;
    }
    const kept = await saveReply(keep, { left: `The answer to your reply about the budget idea ${idea.name} was not saved.` });
    return kept ? null : SAVE_FAILED;
  }

  /**
   * Makes the idea's category in YNAB and keeps that the idea is answered. The group is read first: one of the same name there
   * means it is made already (YNAB made it and its answer was lost, or he added it by hand), and no second one is made.
   * Resolves with the phone's refusal when it is in YNAB and the phone would not keep that the idea is answered (it is added all the
   * same), else with null.
   */
  async function makeCategory(idea: BudgetIdea, groupId: string): Promise<{ refusal: unknown } | null> {
    const client = await getClient();
    const connection = await new YnabRepository().getConnection();
    if (!connection) throw new Error("YNAB is not connected.");
    const { rows } = await client.categoryGroups(connection.budgetId);
    const name = idea.name.trim().toLowerCase();
    const made = rows.find((g) => g.id === groupId)?.categories.some((c) => !c.deleted && c.name.trim().toLowerCase() === name);
    if (!made) {
      await client.createCategory(connection.budgetId, {
        name: idea.name,
        groupId,
        target: { dollars: idea.amount, frequency: idea.cadence === "monthly" ? "monthly" : "yearly", ...(idea.dueDate ? { dueDate: idea.dueDate } : {}) },
      });
    }
    // the idea is answered for good: it is in his budget now
    let unnoted: { refusal: unknown } | null = null;
    try {
      noteAdded(idea);
    } catch (err) {
      console.error(err);
      unnoted = { refusal: err };
    }
    await refreshCache(client).catch(() => undefined);
    return unnoted;
  }

  function noteAdded(idea: BudgetIdea): void {
    dismiss(idea.key, "never");
    forgetSaid(idea.key);
    announce();
  }

  const notNoted = (idea: BudgetIdea) => `${idea.name} was added to YNAB. ${NOT_NOTED}`;

  async function add(idea: BudgetIdea) {
    if (!forgot || busy) return;
    setBusy(idea.key);
    setError(null);
    setAdded(null);
    try {
      const unnoted = await makeCategory(idea, forgot.groupId);
      const words = `Added ${idea.name} to YNAB in the group ${forgot.groupName}, with a target of ${amountLine(idea)}.`;
      setAdded(unnoted ? `${words} ${NOT_NOTED}` : words);
      // once he has left, the notice says it, and its Try again notes it
      if (unnoted) sayIfLeft(unnoted.refusal, notNoted(idea), () => noteAdded(idea));
    } catch (err) {
      console.error(err);
      const again = async () => ((await makeCategory(idea, forgot.groupId)) ? new NoticeSays(notNoted(idea)) : undefined);
      if (sayIfLeft(err, `The budget idea ${idea.name} was not added to YNAB.`, again)) return;
      setError(`Could not add it in YNAB (${ownWords(err, "YNAB did not answer", "this phone could not do that")}). ${howToAdd(idea, forgot.groupName)}`);
    } finally {
      setBusy(null);
    }
  }

  if (!on || !forgot || (shown.length === 0 && !added && !error && farewells.length === 0)) return null;
  return (
    <section aria-label="Budget ideas" className="space-y-2">
      <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">Budget ideas</h2>
      {added && (
        <p role="status" className="text-sm text-green-800 dark:text-green-300">
          {added}
        </p>
      )}
      {farewells.map((farewell, i) => (
        <p key={i} role="status" className="text-sm text-gray-700 dark:text-gray-300">
          {farewell}
        </p>
      ))}
      {error && (
        <p role="alert" className="text-sm text-red-700 dark:text-red-400">
          {error}
        </p>
      )}
      <ul aria-label="Budget ideas" className="space-y-2">
        {shown.map((idea) => (
          <li key={idea.key} aria-label={idea.name} className="flex flex-col gap-1 rounded-lg bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 px-3 py-2">
            <span className="flex flex-wrap items-baseline justify-between gap-x-3">
              <span className="min-w-0 flex-1 break-words text-base font-medium text-gray-900 dark:text-gray-100">{idea.name}</span>
              <span className="text-base font-semibold text-gray-900 dark:text-gray-100">{amountLine(idea)}</span>
            </span>
            <span className="text-sm text-gray-600 dark:text-gray-400">
              {idea.charges.length} {idea.charges.length === 1 ? "charge" : "charges"}, {money(idea.total)} in the last year went to {FALLBACK_NAME}: {payeeSentence(idea)}.
            </span>
            <span className="text-sm text-gray-600 dark:text-gray-400">{howToAdd(idea, forgot.groupName)}</span>
            <details>
              <summary className="min-h-8 cursor-pointer text-sm text-blue-600 dark:text-blue-400">The charges behind it</summary>
              <ul className="mt-1 space-y-1 text-sm text-gray-700 dark:text-gray-300">
                {[...idea.charges]
                  .sort((a, b) => (a.date < b.date ? 1 : -1))
                  .map((c) => (
                    <li key={c.id} className="flex justify-between gap-3">
                      <span className="min-w-0 break-words">
                        {dayLine(c.date)} · {c.payee}
                      </span>
                      <span>{money(c.amount)}</span>
                    </li>
                  ))}
              </ul>
            </details>
            {notes[idea.key] && <p className="text-sm text-gray-800 dark:text-gray-200">{notes[idea.key]}</p>}
            {unkept === idea.key && <SaveError error={answerError} />}
            <span className="flex flex-wrap gap-2">
              <button type="button" disabled={busy !== null} onClick={() => void add(idea)} className={BUTTON}>
                Add
              </button>
              <button type="button" disabled={busy !== null} onClick={() => void answer(idea, "not-now")} className={BUTTON}>
                Not now
              </button>
              <button type="button" disabled={busy !== null} onClick={() => void answer(idea, "never")} className={BUTTON}>
                Never
              </button>
              <ReplyBox subject={idea.name} disabled={busy !== null} onSend={(words) => reply(idea, words)} />
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Exactly what to add in YNAB for an idea, said whether or not the app can do it. */
function howToAdd(idea: BudgetIdea, group: string): string {
  return `To add in YNAB: a category named ${idea.name} in the group ${group}, with a target of ${amountLine(idea)}.`;
}
