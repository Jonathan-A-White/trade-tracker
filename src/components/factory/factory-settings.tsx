import { useCallback, useContext, useRef, useState } from "react";
import { useAlive } from "pwa-kit/alive";
import { useFactory, type MadeKeyResult } from "@/contexts/factory-context";
import { ownWords } from "@/core/own-words";
import { NoticeContext, NoticeSays } from "@/contexts/notice-context";
import { useSayIfLeft } from "@/hooks/use-save";
import { useSaveOnLeaving } from "@/hooks/use-save-on-leaving";
import type { FactoryLicence } from "@/contracts/types";
import { KeyQr } from "@/components/factory/key-qr";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { SettingRow } from "@/settings/setting-row";

const LICENCE_TEXT: Record<FactoryLicence, string> = {
  checking: "Checking",
  licensed: "Held",
  unlicensed: "None",
};

const buttonClass =
  "w-full rounded-lg border border-blue-300 dark:border-blue-600 text-blue-600 dark:text-blue-400 px-4 py-2.5 text-sm font-medium hover:bg-blue-50 dark:hover:bg-blue-900/30 active:bg-blue-100 transition-colors cursor-pointer disabled:opacity-50";
const inputClass =
  "w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 disabled:opacity-50";

const BACKEND_NOT_SAVED = "The backend address was not saved.";
const ONLY_WAY_IN =
  "will then be the only way to open this key. If you did not write them down, keep the fingerprint: they cannot be shown again.";

/** The app's notice for a refusal that lands after he left: what was not done, then why when the factory says why. */
function notDone(what: string, err: unknown): string {
  const why = ownWords(err, "");
  return why ? `${what} ${why}` : what;
}

/** What the app's notice says of a key made with no page to draw it on: the 12 words are shown nowhere else. */
function madeWords({ phrase, fingerprintNote }: MadeKeyResult): string {
  const note = fingerprintNote ? `. The fingerprint is not set up. ${fingerprintNote}` : "";
  return `Key made. Write down these 12 words; they are shown only now: ${phrase}${note}`;
}

export function FactorySettings() {
  const {
    door,
    publicKeyHex,
    licence,
    backendUrl,
    setBackendUrl,
    makeKey,
    unlockWithWords,
    hasPassphraseCopy,
    fingerprintAvailable,
    hasFingerprint,
    enableFingerprint,
    unlockWithFingerprint,
    removeFingerprint,
  } = useFactory();
  const alive = useAlive();
  const sayIfLeft = useSayIfLeft();
  const showNotice = useContext(NoticeContext);
  const [words, setWords] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [phrase, setPhrase] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [askingRemove, setAskingRemove] = useState(false);
  const [backendDraft, setBackendDraft] = useState(backendUrl);
  // typed and not yet kept: a half-typed address must not be where lookups go, so nothing is written while he types
  const unsavedBackend = useRef<string | null>(null);
  const saveBackend = useCallback(() => {
    const url = unsavedBackend.current;
    unsavedBackend.current = null;
    if (url === null) return;
    // this also runs as the box is taken away, where a throw would take the screen down
    try {
      setBackendUrl(url);
    } catch (err) {
      console.error(err);
      if (!sayIfLeft(err, BACKEND_NOT_SAVED, () => setBackendUrl(url))) setError(BACKEND_NOT_SAVED);
    }
  }, [setBackendUrl, sayIfLeft]);
  useSaveOnLeaving(saveBackend);

  async function handleMakeKey() {
    setBusy(true);
    setError(null);
    try {
      const made = await makeKey();
      // the words are kept nowhere, so with the page gone the app's notice is the only place left to show them
      if (!alive()) {
        showNotice({ message: madeWords(made) });
        return;
      }
      setPhrase(made.phrase);
      if (made.fingerprintNote) {
        setError(`The key is made, but the fingerprint is not set up. ${made.fingerprintNote}`);
      }
    } catch (err) {
      console.error(err);
      const again = async () => new NoticeSays(madeWords(await makeKey()));
      if (!sayIfLeft(err, notDone("The key was not made.", err), again)) setError(ownWords(err, "The key was not made."));
    } finally {
      if (alive()) setBusy(false);
    }
  }

  async function handleUnlockWithWords() {
    setBusy(true);
    setError(null);
    try {
      await unlockWithWords(words);
      if (alive()) setWords("");
    } catch (err) {
      console.error(err);
      const again = () => unlockWithWords(words);
      if (!sayIfLeft(err, notDone("The key was not unlocked.", err), again)) setError(ownWords(err, "The key was not unlocked."));
    } finally {
      if (alive()) setBusy(false);
    }
  }

  async function runFingerprint(action: () => Promise<void>, notDoneWords: string) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      console.error(err);
      if (!sayIfLeft(err, notDone(notDoneWords, err), action)) setError(ownWords(err, notDoneWords));
    } finally {
      if (alive()) setBusy(false);
    }
  }

  const unlocked = door === "unlocked" || door === "licensed";

  async function handleCopy() {
    if (!publicKeyHex) return;
    try {
      await navigator.clipboard.writeText(publicKeyHex);
      if (alive()) setCopied(true);
    } catch (err) {
      console.error(err);
      const again = () => navigator.clipboard.writeText(publicKeyHex);
      if (!sayIfLeft(err, "The public key was not copied.", again)) {
        setError("Could not copy. Select the public key and copy it by hand.");
      }
    }
  }

  return (
    <div className="bg-white dark:bg-gray-800 rounded-lg border dark:border-gray-700 p-4 space-y-3">
      <h2 className="text-sm font-medium text-gray-700 dark:text-gray-300">Factory</h2>

      {door === "no-key" && (
        <p className="text-xs text-gray-500 dark:text-gray-400">
          Make a key for this app. It is kept on this device only.{" "}
          {fingerprintAvailable
            ? "You will be asked for your fingerprint to keep it, and shown 12 words once as the fallback."
            : "This device cannot use a fingerprint, so the 12 words shown once are the only way to unlock it. Write them down."}
        </p>
      )}
      {door === "locked" && (
        <p className="text-xs text-gray-500 dark:text-gray-400">
          A key is kept on this device.{" "}
          {fingerprintAvailable && hasFingerprint
            ? "Unlock it with your fingerprint, or with your 12 words."
            : "Unlock it with your 12 words."}
        </p>
      )}
      {(door === "unlocked" || door === "licensed") && (
        <p className="text-xs text-gray-500 dark:text-gray-400">Key unlocked for today.</p>
      )}

      {door === "locked" && fingerprintAvailable && hasFingerprint && (
        <button
          type="button"
          disabled={busy}
          onClick={() => runFingerprint(unlockWithFingerprint, "The key was not unlocked with your fingerprint.")}
          className={buttonClass}
        >
          Unlock with fingerprint
        </button>
      )}

      {door === "no-key" && (
        <button type="button" disabled={busy} onClick={handleMakeKey} className={buttonClass}>
          Make key
        </button>
      )}

      {door === "locked" && (
        <div className="space-y-2">
          <label className="block text-xs text-gray-500 dark:text-gray-400">
            12 words
            <textarea
              rows={2}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={words}
              // what Unlock is reading: success empties the box, so nothing may be typed meanwhile
              disabled={busy}
              onChange={(e) => setWords(e.target.value)}
              className={`${inputClass} mt-1`}
            />
          </label>
          {hasPassphraseCopy && (
            <p className="text-xs text-gray-500 dark:text-gray-400">
              The passphrase you made it with also works here.
            </p>
          )}
          <button type="button" disabled={busy} onClick={handleUnlockWithWords} className={buttonClass}>
            Unlock
          </button>
        </div>
      )}

      {unlocked && fingerprintAvailable && !hasFingerprint && (
        <button
          type="button"
          disabled={busy}
          onClick={() => runFingerprint(enableFingerprint, "The fingerprint was not set up.")}
          className={buttonClass}
        >
          Use fingerprint
        </button>
      )}
      {unlocked && hasFingerprint && (
        <button
          type="button"
          disabled={busy}
          onClick={() => setAskingRemove(true)}
          className={buttonClass}
        >
          Remove fingerprint
        </button>
      )}

      {phrase && (
        <div className="rounded-lg bg-green-50 dark:bg-green-900/30 border border-green-200 dark:border-green-700 p-3 text-sm text-green-700 dark:text-green-300 space-y-1">
          <p>Key made and kept on this device. Write down this recovery phrase; it is shown only now.</p>
          <p data-testid="recovery-phrase" className="font-mono break-words">
            {phrase}
          </p>
        </div>
      )}

      {error && (
        <p className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/30 rounded-lg p-3">
          {error}
        </p>
      )}

      {publicKeyHex && (
        <div className="space-y-2">
          <KeyQr text={publicKeyHex} />
          <div>
            <p className="text-xs text-gray-500 dark:text-gray-400">Public key</p>
            <p className="font-mono slashed-zero text-xs break-all text-gray-900 dark:text-gray-100">{publicKeyHex}</p>
          </div>
          <button type="button" onClick={handleCopy} className={buttonClass}>
            Copy
          </button>
          {copied && <p className="text-xs text-gray-500 dark:text-gray-400">Copied.</p>}
          <div className="flex justify-between text-sm">
            <span className="text-gray-500 dark:text-gray-400">Licence</span>
            <span className="text-gray-900 dark:text-gray-100 font-medium">
              {licence ? LICENCE_TEXT[licence] : ""}
            </span>
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            In the collection trade-tracker.
          </p>
        </div>
      )}

      <SettingRow settingKey="backend">
        <label className="block text-xs text-gray-500 dark:text-gray-400">
          Backend
          <input
            type="url"
            value={backendDraft}
            onChange={(e) => {
              setBackendDraft(e.target.value);
              unsavedBackend.current = e.target.value;
            }}
            onBlur={saveBackend}
            onKeyDown={(e) => {
              if (e.key === "Enter") saveBackend();
            }}
            className={`${inputClass} mt-1`}
          />
        </label>
      </SettingRow>

      {/* asked every time: nothing on the phone knows whether the 12 words were ever read. Last in the card, so its spacing adds no margin to the overlay */}
      <ConfirmDialog
        open={askingRemove}
        title="Remove the fingerprint?"
        message={`${hasPassphraseCopy ? "Your 12 words, or the passphrase you made it with," : "Your 12 words"} ${ONLY_WAY_IN}`}
        confirmLabel="Remove"
        cancelLabel="Keep it"
        variant="danger"
        onCancel={() => setAskingRemove(false)}
        onConfirm={() => {
          setAskingRemove(false);
          void runFingerprint(removeFingerprint, "The fingerprint was not removed.");
        }}
      />
    </div>
  );
}
