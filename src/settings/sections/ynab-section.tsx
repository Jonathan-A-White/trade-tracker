import { useCallback, useRef, useState } from "react";
import { Link } from "react-router";
import { link } from "pwa-kit/settings";
import { useAlive } from "pwa-kit/alive";
import { useLiveQuery } from "dexie-react-hooks";
import { useFactory } from "@/factory";
import { ownWords } from "@/core/own-words";
import { REMOVE_FAILED, useSave, useSayIfLeft } from "@/hooks/use-save";
import { SaveError } from "@/components/feedback/save-error";
import { useSaveOnLeaving } from "@/hooks/use-save-on-leaving";
import { YnabRepository } from "@/db/repositories/ynab-repository";
import { browserStorage } from "@/services/factory-service";
import { YnabRefusedError, createYnabClient } from "@/ynab/api";
import { connectBudget, refreshCache } from "@/ynab/cache";
import { staleTally } from "@/ynab/tally";
import { readIdeaSettings, writeIdeaSettings } from "@/ynab/budget-ideas";
import { readReasons, removeReason } from "@/ynab/budget-idea-reply";
import { readShortMode, writeShortMode, type ShortMode } from "@/ynab/payee-rules";
import { disconnectYnab } from "@/ynab/disconnect";
import { forgetToken, openToken, sealToken } from "@/ynab/token";
import type { YnabBudgetSummary } from "@/ynab/types";
import { SettingRow } from "../setting-row";
import { setYnabOn, useYnabOn } from "../connections";
import { SETTINGS_PATH } from "../registry";
import { OUTLINE_BUTTON_CLASS, ErrorNote, SectionCard, SectionNote } from "../parts";

const repo = new YnabRepository();
// what a typed Budget ideas threshold must be to be saved: the old one is kept otherwise, and the line under the box says so
const spendKept = (text: string) => Number(text) > 0;
const chargesKept = (text: string) => Math.floor(Number(text)) >= 1;
const INPUT_CLASS =
  "w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 disabled:opacity-50";

export function YnabSection() {
  const { door, getKey } = useFactory();
  const alive = useAlive();
  const sayIfLeft = useSayIfLeft();
  const on = useYnabOn();
  // undefined while read, null with no connection
  const connection = useLiveQuery(async () => (await repo.getConnection()) ?? null, []);
  // The person turned the switch on and has not finished: nothing is On (or kept) until a budget is chosen.
  const [setup, setSetup] = useState(false);
  const [token, setToken] = useState("");
  const [budgets, setBudgets] = useState<YnabBudgetSummary[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ideas, setIdeas] = useState(readIdeaSettings);
  // what is typed in the two fields, kept as typed so a field can be cleared and retyped; only a valid number is saved
  const [typed, setTyped] = useState(() => ({ spend: String(ideas.minSpend), charges: String(ideas.minCharges) }));
  // typed and not yet saved: a half-typed number (150 deleted down to 1) must not take effect, so nothing is written while he types
  const unsaved = useRef<{ spend?: string; charges?: string }>({});
  const { save: saveThresholds, error: thresholdsError } = useSave();
  const { save: removeKept, error: removeError } = useSave();
  const saveIdeas = useCallback(async () => {
    const { spend = "", charges = "" } = unsaved.current;
    unsaved.current = {};
    if (!spendKept(spend) && !chargesKept(charges)) return;
    const stored = readIdeaSettings();
    const next = {
      minSpend: spendKept(spend) ? Number(spend) : stored.minSpend,
      minCharges: chargesKept(charges) ? Math.floor(Number(charges)) : stored.minCharges,
    };
    const kept = await saveThresholds(() => writeIdeaSettings(next), { left: "The Budget ideas thresholds were not saved." });
    if (kept) setIdeas(next);
    // still to be saved: the next blur or Enter tries again
    else unsaved.current = { spend, charges, ...unsaved.current };
  }, [saveThresholds]);
  useSaveOnLeaving(saveIdeas);

  const [reasons, setReasons] = useState(readReasons);
  const [shortMode, setShortMode] = useState<ShortMode>(readShortMode);

  const connected = on && !!connection;
  const switchedOn = connected || setup;
  const unlocked = door === "unlocked" || door === "licensed";

  function reset() {
    setSetup(false);
    setToken("");
    setBudgets(null);
  }

  async function handleSwitch() {
    setError(null);
    if (connected) {
      setBusy(true);
      const turnOff = () => disconnectYnab(browserStorage());
      try {
        await turnOff();
      } catch (err) {
        console.error(err);
        if (!sayIfLeft(err, "YNAB was not turned off.", turnOff)) setError(ownWords(err, "YNAB was not turned off."));
      } finally {
        if (alive()) setBusy(false);
      }
      return;
    }
    if (setup) reset();
    else setSetup(true);
  }

  async function handleCheck() {
    setBusy(true);
    setError(null);
    try {
      const list = await createYnabClient(token.trim()).budgets();
      if (!alive()) return;
      setBudgets(list);
      if (list.length === 0) setError("YNAB has no budget for this token.");
    } catch (err) {
      console.error(err);
      if (!alive()) return;
      if (err instanceof YnabRefusedError) reset();
      setError(ownWords(err, "The token was not checked. Please try again."));
    } finally {
      if (alive()) setBusy(false);
    }
  }

  async function handleChoose(budget: YnabBudgetSummary) {
    if (!getKey()) {
      setError("Unlock the key under Factory first.");
      return;
    }
    setBusy(true);
    setError(null);
    // the typed token is held here, in memory only, for as long as the notice may run the choice again
    const pat = token.trim();
    const connect = async () => {
      const key = getKey();
      if (!key) throw new Error("Unlock the key under Factory first.");
      // all or nothing: a refusal here has kept nothing, so a connection made since (before a Try again) is left as it is
      await connectBudget(createYnabClient(pat), budget);
      try {
        await sealToken(browserStorage(), key, pat);
        await setYnabOn(true);
      } catch (err) {
        // the half-made copy goes, the sealed token with it; a refusal of that must not hide the first one
        await Promise.all([repo.clearAll(), forgetToken(browserStorage())]).catch((again) => console.error(again));
        throw err;
      }
    };
    try {
      await connect();
      if (alive()) reset();
    } catch (err) {
      console.error(err);
      const notConnected = `YNAB was not connected to ${budget.name}.`;
      if (sayIfLeft(err, notConnected, connect)) return;
      if (err instanceof YnabRefusedError) reset();
      setError(ownWords(err, notConnected));
    } finally {
      if (alive()) setBusy(false);
    }
  }

  async function handleRefresh() {
    if (!getKey()) return;
    setBusy(true);
    setError(null);
    const refresh = async () => {
      const key = getKey();
      if (!key) throw new Error("Unlock the key under Factory first.");
      const pat = await openToken(browserStorage(), key);
      if (pat === null) throw new Error("The token could not be opened. Turn YNAB off and on again to enter it.");
      await refreshCache(createYnabClient(pat));
      // the transactions kept for the Sort sheet (its history and the transfers YNAB holds) are read again at the next sheet
      staleTally();
    };
    try {
      await refresh();
    } catch (err) {
      console.error(err);
      if (!sayIfLeft(err, "YNAB was not refreshed.", refresh)) setError(ownWords(err, "YNAB was not refreshed."));
    } finally {
      if (alive()) setBusy(false);
    }
  }

  return (
    <SectionCard title="YNAB">
      <div className="flex items-center justify-between gap-3">
        <SectionNote>
          {connected && connection
            ? `Connected as ${connection.budgetName}`
            : "Off until you turn it on. Connect your YNAB budget so this app can fit around it."}
        </SectionNote>
        <button
          type="button"
          role="switch"
          aria-checked={switchedOn}
          aria-label="Connect YNAB"
          disabled={busy}
          onClick={handleSwitch}
          className="relative inline-flex h-8 w-14 shrink-0 items-center rounded-full transition-colors cursor-pointer disabled:opacity-50"
          style={{ backgroundColor: switchedOn ? "#3b82f6" : "#d1d5db" }}
        >
          <span
            className="inline-block h-6 w-6 rounded-full bg-white shadow-sm transition-transform"
            style={{ transform: switchedOn ? "translateX(1.625rem)" : "translateX(0.25rem)" }}
          />
        </button>
      </div>

      {setup && budgets === null && (
        <>
          <SectionNote>
            Get a Personal Access Token at app.ynab.com &gt; Account Settings &gt; Developer Settings &gt; New Token, and paste it here.
            It is kept sealed under your key on this device, never in the clear.
          </SectionNote>
          {!unlocked && (
            <SectionNote>
              {door === "no-key" ? "Make the key" : "Unlock the key"} under{" "}
              <Link to={link("factory", SETTINGS_PATH)} className="font-medium text-blue-600 dark:text-blue-400 underline">
                Factory
              </Link>{" "}
              first: the token is kept sealed under it.
            </SectionNote>
          )}
          <label className="block space-y-1">
            <span className="text-xs text-gray-600 dark:text-gray-400">Personal Access Token</span>
            <input
              type="password"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={token}
              // closed while Check runs, so the token sealed on choosing a budget is the one that was checked
              disabled={busy}
              onChange={(e) => setToken(e.target.value)}
              className={INPUT_CLASS}
            />
          </label>
          <button
            type="button"
            disabled={busy || !unlocked || token.trim() === ""}
            onClick={handleCheck}
            className={`w-full ${OUTLINE_BUTTON_CLASS} disabled:opacity-50`}
          >
            Check
          </button>
        </>
      )}

      {setup && budgets !== null && budgets.length > 0 && (
        <div className="space-y-2">
          <SectionNote>Choose the budget to connect.</SectionNote>
          <ul aria-label="Your budgets" className="space-y-2">
            {budgets.map((budget) => (
              <li key={budget.id}>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleChoose(budget)}
                  className={`w-full text-left ${OUTLINE_BUTTON_CLASS} disabled:opacity-50`}
                >
                  {budget.name}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {connected && (
        <button type="button" disabled={busy || !unlocked} onClick={handleRefresh} className={`w-full ${OUTLINE_BUTTON_CLASS} disabled:opacity-50`}>
          Refresh
        </button>
      )}
      {connected && !unlocked && <SectionNote>Unlock the key under Factory to refresh.</SectionNote>}

      <SettingRow settingKey="ideas-spend">
        <label className="block space-y-1">
          <span className="text-xs text-gray-600 dark:text-gray-400">Budget ideas: dollars a year</span>
          <input
            type="number"
            inputMode="decimal"
            min={1}
            value={typed.spend}
            onChange={(e) => {
              setTyped({ ...typed, spend: e.target.value });
              unsaved.current.spend = e.target.value;
            }}
            onBlur={saveIdeas}
            onKeyDown={(e) => {
              if (e.key === "Enter") saveIdeas();
            }}
            className={INPUT_CLASS}
          />
        </label>
        {!spendKept(typed.spend) && <SectionNote>Still {ideas.minSpend}: type more than 0</SectionNote>}
      </SettingRow>
      <SettingRow settingKey="ideas-charges">
        <label className="block space-y-1">
          <span className="text-xs text-gray-600 dark:text-gray-400">Budget ideas: charges</span>
          <input
            type="number"
            inputMode="numeric"
            min={1}
            step={1}
            value={typed.charges}
            onChange={(e) => {
              setTyped({ ...typed, charges: e.target.value });
              unsaved.current.charges = e.target.value;
            }}
            onBlur={saveIdeas}
            onKeyDown={(e) => {
              if (e.key === "Enter") saveIdeas();
            }}
            className={INPUT_CLASS}
          />
        </label>
        {!chargesKept(typed.charges) && <SectionNote>Still {ideas.minCharges}: type 1 or more</SectionNote>}
        <SaveError error={thresholdsError} />
      </SettingRow>
      <SettingRow settingKey="ideas-reasons">
        <div className="space-y-1">
          <span className="text-xs text-gray-600 dark:text-gray-400">Budget ideas: your reasons</span>
          {reasons.length === 0 ? (
            <SectionNote>None kept. Reply to a Budget idea on Home to give one.</SectionNote>
          ) : (
            <ul aria-label="Your reasons" className="space-y-2">
              {reasons.map((reason) => (
                <li key={reason.id} className="flex items-start justify-between gap-3 text-sm text-gray-800 dark:text-gray-200">
                  <span className="min-w-0 break-words">
                    {reason.words}
                    {reason.payees.length > 0 && <span className="block text-xs text-gray-600 dark:text-gray-400">Not proposed again: {reason.payees.join(", ")}</span>}
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove reason: ${reason.words}`}
                    onClick={async () => {
                      const removed = await removeKept(() => removeReason(reason.id), { failed: REMOVE_FAILED, left: "Your reason was not removed." });
                      if (removed) setReasons(readReasons());
                    }}
                    className={OUTLINE_BUTTON_CLASS}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
          <SaveError error={removeError} />
        </div>
      </SettingRow>
      <SettingRow settingKey="short-mode">
        <label className="block space-y-1">
          <span className="text-xs text-gray-600 dark:text-gray-400">When a category is short</span>
          <select
            value={shortMode}
            onChange={(e) => {
              const next: ShortMode = e.target.value === "cleanup" ? "cleanup" : "strict";
              setShortMode(next);
              writeShortMode(next);
            }}
            className={INPUT_CLASS}
          >
            <option value="strict">Strict</option>
            <option value="cleanup">Cleanup mode</option>
          </select>
        </label>
      </SettingRow>

      {error && <ErrorNote>{error}</ErrorNote>}
    </SectionCard>
  );
}
