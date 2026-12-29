import { useEffect, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { Link } from "react-router";
import type { Photo } from "@/factory/mill";
import { db } from "@/db/database";
import { ownWords } from "@/core/own-words";
import { ReceiptCamera } from "@/components/scanner/receipt-camera";
import { formatCurrency } from "@/core/pricing";
import { doorWords } from "@/factory/door-words";
import { receiptHoldText, useReceiptHold } from "@/factory/send-hold";
import { useReceiptClient } from "@/hooks/use-receipt-client";
import { SAVE_FAILED, useSayIfLeft } from "@/hooks/use-save";
import { RECEIPT_STILL, stillFromFile } from "@/scanner/capture-still";
import {
  RECEIPT_TIMEOUT_MS,
  addReceiptLineAsItem,
  clearReceiptPending,
  lastSentReceiptPhotos,
  matchReceiptLine,
  receiptTimedOut,
  sendReceipt,
} from "@/services/receipt-reconcile";
import type { ReceiptChange, ReceiptReconcileAnswerLine } from "@/contracts/types";

/** The grind takes one to three photos of a receipt. */
export const MAX_RECEIPT_PHOTOS = 3;

interface ReceiptReconcileCardProps {
  tripId: string;
  /** The receipt's total, when the factory read one. */
  onTotal: (total: number) => void;
}

async function toPhoto(blob: Blob): Promise<Photo> {
  return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: blob.type };
}

/** Try again for a receipt line: the line is found afresh, since placing another one moves those after it. */
async function placeAgain(tripId: string, line: ReceiptReconcileAnswerLine, action: (index: number) => Promise<boolean>) {
  const unmatched = (await db.trips.get(tripId))?.receiptReconcile?.unmatched ?? [];
  const index = unmatched.findIndex((other) => JSON.stringify(other) === JSON.stringify(line));
  // gone: placed since, or a new receipt's answer replaced it
  if (index < 0) return;
  if (!(await action(index))) throw new Error("The receipt line was not placed.");
}

function formatSentTime(sentAt: number): string {
  return new Date(sentAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function describeChange(change: ReceiptChange): string {
  const parts = [
    `${change.wasGuess ? "Guess " : ""}${formatCurrency(change.oldPrice)} → ${formatCurrency(change.newPrice)}`,
  ];
  if (change.newQuantity !== change.oldQuantity) {
    parts.push(`${change.oldQuantity} → ${change.newQuantity} bought`);
  }
  if (change.newWeightLbs !== change.oldWeightLbs && change.newWeightLbs !== null) {
    parts.push(`${change.newWeightLbs} lb`);
  }
  return parts.join(", ");
}

/**
 * End Trip, or a completed trip's page: photograph the receipt, send it with the trip's lines to the factory, and let its answer
 * update every matched line's price and the receipt total, then list what changed.
 */
export function ReceiptReconcileCard({ tripId, onTotal }: ReceiptReconcileCardProps) {
  const { ready, door, licence, unlock, getClient } = useReceiptClient();
  const hold = useReceiptHold();
  const sayIfLeft = useSayIfLeft();
  const [photos, setPhotos] = useState<Blob[]>([]);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [sending, setSending] = useState(false);
  // only here to draw the card again when the 10-minute wait runs out
  const [, setClockTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);
  // why the fingerprint did not open the key; the card then points to Settings
  const [unlockError, setUnlockError] = useState<string | null>(null);
  // the trip keeps the last result and the receipt still out at the factory, so leaving End Trip
  // and coming back (or restarting the app) shows the same lists and the same wait
  const kept = useLiveQuery(async () => {
    const trip = await db.trips.get(tripId);
    return { result: trip?.receiptReconcile ?? null, pending: trip?.receiptPending ?? null };
  }, [tripId]);
  const result = kept?.result ?? null;
  const pending = kept?.pending ?? null;
  const tripLines = useLiveQuery(async () => {
    const lines = (await db.tripItems.where("tripId").equals(tripId).sortBy("addedAt")).filter(
      (line) => !line.pending,
    );
    const items = await db.items.bulkGet(lines.map((line) => line.itemId));
    return lines.map((line, index) => ({
      id: line.id,
      name: items[index]?.name ?? "Unknown Item",
      price: line.price,
    }));
  }, [tripId]);
  // trip lines that were at the factory when the receipt's answer applied and have not come back
  const atFactory = useLiveQuery(async () => {
    const trip = await db.trips.get(tripId);
    const ids = trip?.receiptReconcile?.stillAtFactoryIds ?? [];
    return (await db.tripItems.bulkGet(ids)).filter((line) => line?.pending).length;
  }, [tripId]);
  const [matching, setMatching] = useState<number | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // the receipt runner (app-level) applies the answer; when it does while this card is open, the page gets the total
  const hadPending = useRef(false);
  useEffect(() => {
    if (kept === undefined) return;
    const answered = hadPending.current && pending === null && kept.result?.total != null;
    hadPending.current = pending !== null && !pending.error;
    if (answered && kept.result?.total != null) onTotal(kept.result.total);
  }, [kept, pending, onTotal]);

  // when the wait runs out, the card says so
  useEffect(() => {
    if (!pending || pending.error) return;
    const left = pending.sentAt + RECEIPT_TIMEOUT_MS - Date.now();
    if (left <= 0) return;
    const timer = setTimeout(() => setClockTick((tick) => tick + 1), left);
    return () => clearTimeout(timer);
  }, [pending]);

  const timedOut = pending !== null && !pending.error && receiptTimedOut(pending, Date.now());
  const waiting = sending || (pending !== null && !pending.error && !timedOut);

  const full = photos.length >= MAX_RECEIPT_PHOTOS;

  function addPhoto(photo: Blob) {
    setPhotos((prev) => [...prev, photo].slice(0, MAX_RECEIPT_PHOTOS));
    setError(null);
  }

  async function handleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setError(null);
    try {
      addPhoto(await stillFromFile(file, RECEIPT_STILL));
    } catch (err) {
      console.error("Failed to read the chosen photo:", err);
      setError("Could not use that photo. Try another one.");
    }
  }

  function handleTake(photo: Blob) {
    addPhoto(photo);
    if (photos.length + 1 >= MAX_RECEIPT_PHOTOS) setCameraOpen(false);
  }

  /** The send as the notice's Try again makes it, with no card left to draw: rejects so the notice stays. */
  async function post(sentPhotos: Photo[]) {
    const client = getClient();
    if (!client) throw new Error("The factory is not ready.");
    const outcome = await sendReceipt(client, tripId, sentPhotos);
    if (!outcome.ok) throw new Error(outcome.error);
  }

  async function send(sentPhotos: Photo[]) {
    const client = getClient();
    if (!client) {
      setError(doorWords(door, licence) ?? "The factory is not ready. Try again in a moment.");
      return;
    }
    setSending(true);
    setError(null);
    setNotice(null);
    try {
      const outcome = await sendReceipt(client, tripId, sentPhotos);
      if (!outcome.ok) {
        if (!sayIfLeft(outcome, outcome.error, () => post(sentPhotos))) setError(outcome.error);
        return;
      }
      setMatching(null);
      setPhotos([]);
    } finally {
      setSending(false);
    }
  }

  async function handleSend() {
    const read = () => Promise.all(photos.map(toPhoto));
    try {
      await send(await read());
    } catch (err) {
      console.error("Failed to send the receipt:", err);
      if (!sayIfLeft(err, "The receipt was not sent.", async () => post(await read()))) {
        setError("The receipt could not be sent. Please try again.");
      }
    }
  }

  /**
   * Sends the same photos again when the app still has them; otherwise asks for the photos again.
   * With photos kept the pending mark stays until a new send replaces it, so a send that fails
   * leaves 'Send again' on the card.
   */
  async function handleSendAgain() {
    setError(null);
    const photosKept = lastSentReceiptPhotos(tripId);
    if (photosKept.length === 0) {
      // nothing is sent here: a refusal is the phone's, and is said as a save that failed
      const clear = () => clearReceiptPending(tripId);
      try {
        await clear();
        setNotice("Photograph the receipt again, then send it.");
      } catch (err) {
        console.error("Failed to clear the old receipt wait:", err);
        if (!sayIfLeft(err, "The old receipt wait was not cleared.", clear)) setError(SAVE_FAILED);
      }
      return;
    }
    try {
      await send(photosKept);
    } catch (err) {
      console.error("Failed to send the receipt:", err);
      setError("The receipt could not be sent. Please try again.");
    }
  }

  async function handleUnlock() {
    setUnlocking(true);
    setUnlockError(null);
    try {
      await unlock();
    } catch (err) {
      console.error("Failed to unlock the key:", err);
      setUnlockError(ownWords(err, "The fingerprint did not open the key."));
    } finally {
      setUnlocking(false);
    }
  }

  async function place(line: ReceiptReconcileAnswerLine, index: number, action: (at: number) => Promise<boolean>) {
    setError(null);
    try {
      await action(index);
    } catch (err) {
      console.error("Failed to place the receipt line:", err);
      const again = () => placeAgain(tripId, line, action);
      if (!sayIfLeft(err, `The receipt line ${line.text} was not placed.`, again)) {
        setError("That receipt line could not be placed. Please try again.");
      }
    } finally {
      setMatching(null);
    }
  }

  const matched = new Set(result?.matchedTripItemIds ?? []);
  const notOnReceipt = result ? (tripLines ?? []).filter((line) => !matched.has(line.id)) : [];

  const button =
    "rounded-lg px-4 py-3 text-sm font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed";
  const primary = `${button} bg-blue-600 text-white hover:bg-blue-700`;
  const secondary = `${button} border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700`;

  return (
    <div className="bg-white dark:bg-gray-800 rounded-lg border dark:border-gray-700 p-4 space-y-3">
      <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
        Check against the receipt
      </h2>
      <p className="text-xs text-gray-500 dark:text-gray-400">
        Photograph the receipt and the factory updates each line's price and the receipt total. Barcodes are kept.
      </p>

      {!ready && (
        <div className="space-y-2">
          <p className="text-sm text-amber-600 dark:text-amber-400">{doorWords(door, licence)}</p>
          {door === "locked" && (
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" onClick={handleUnlock} disabled={unlocking} className={primary}>
                Unlock
              </button>
              {unlockError && (
                <Link to="/settings" className="text-sm text-blue-600 dark:text-blue-400 underline">
                  Unlock in Settings
                </Link>
              )}
            </div>
          )}
          {door !== "locked" && (
            <Link to="/settings" className="text-sm text-blue-600 dark:text-blue-400 underline">
              Open Settings
            </Link>
          )}
          {unlockError && (
            <p role="alert" className="text-sm text-red-700 dark:text-red-300">
              {unlockError}
            </p>
          )}
        </div>
      )}

      {photos.length > 0 && (
        <p className="text-sm text-gray-700 dark:text-gray-300">
          {photos.length} photo{photos.length === 1 ? "" : "s"} ready
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => setCameraOpen(true)}
          disabled={!ready || waiting || full}
          className={photos.length === 0 ? primary : secondary}
        >
          {photos.length === 0 ? "Photograph receipt" : "Add another photo"}
        </button>
        <button
          type="button"
          onClick={() => fileInput.current?.click()}
          disabled={!ready || waiting || full}
          className={secondary}
        >
          Choose a photo
        </button>
        <input
          ref={fileInput}
          type="file"
          accept="image/*"
          onChange={handleFile}
          className="hidden"
          data-testid="receipt-file-input"
        />
      </div>

      {photos.length > 0 && (
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={handleSend} disabled={waiting} className={primary}>
            Send receipt
          </button>
          <button
            type="button"
            onClick={() => setPhotos([])}
            disabled={waiting}
            className={secondary}
          >
            Clear photos
          </button>
        </div>
      )}

      {waiting && (
        <p role="status" className="text-sm text-gray-600 dark:text-gray-300">
          Waiting for the factory to read your receipt…
          {pending && !sending ? ` Sent at ${formatSentTime(pending.sentAt)}.` : ""} This can take a minute or two.
        </p>
      )}

      {pending && !pending.error && !timedOut && hold && (
        <p role="status" className="text-sm text-amber-600 dark:text-amber-400">
          {receiptHoldText(hold)}
        </p>
      )}

      {pending && !sending && (timedOut || pending.error) && (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-red-700 dark:text-red-300">
            {pending.error ??
              `The factory has not answered since ${formatSentTime(pending.sentAt)}. Your trip is as it was.`}
          </p>
          <button type="button" onClick={handleSendAgain} disabled={!ready} className={primary}>
            Send again
          </button>
        </div>
      )}

      {notice && <p className="text-sm text-gray-600 dark:text-gray-300">{notice}</p>}

      {error && (
        <p role="alert" className="text-sm text-red-700 dark:text-red-300">
          {error}
        </p>
      )}

      {result && (
        <div className="space-y-3 border-t dark:border-gray-700 pt-3">
          {result.unreadable && (
            <p className="text-sm text-amber-600 dark:text-amber-400">{result.unreadable}</p>
          )}
          {(atFactory ?? 0) > 0 && (
            <p role="status" className="text-sm text-amber-600 dark:text-amber-400">
              {atFactory === 1 ? "1 line is" : `${atFactory} lines are`} still at the factory. When{" "}
              {atFactory === 1 ? "it comes" : "they come"} back, a receipt line left under Not
              matched that fits {atFactory === 1 ? "it" : "one of them"} is placed for you.
            </p>
          )}
          <div>
            <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">What changed</h3>
            {result.changes.length === 0 ? (
              <p className="text-sm text-gray-500 dark:text-gray-400">
                Every matched price already agreed with the receipt.
              </p>
            ) : (
              <ul className="mt-1 space-y-1 text-sm">
                {result.changes.map((change) => (
                  <li key={change.tripItemId} className="flex justify-between gap-3">
                    <span className="text-gray-900 dark:text-gray-100">{change.name}</span>
                    <span className="text-gray-600 dark:text-gray-300 text-right">
                      {describeChange(change)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
              Not matched: {result.unmatched.length}
            </h3>
            {result.unmatched.length > 0 && (
              <ul className="mt-1 space-y-2 text-sm">
                {result.unmatched.map((line, index) => (
                  <li key={index} className="space-y-1">
                    <div className="flex justify-between gap-3">
                      <span className="text-gray-900 dark:text-gray-100">{line.text}</span>
                      <span className="text-gray-600 dark:text-gray-300">
                        {formatCurrency(line.price)}
                      </span>
                    </div>
                    {matching === index ? (
                      <div className="space-y-1">
                        <p className="text-xs text-gray-500 dark:text-gray-400">
                          {notOnReceipt.length === 0
                            ? "Every trip line already matches a receipt line."
                            : "Which trip line is it?"}
                        </p>
                        {notOnReceipt.map((tripLine) => (
                          <button
                            key={tripLine.id}
                            type="button"
                            onClick={() => place(line, index, (at) => matchReceiptLine(tripId, at, tripLine.id))}
                            className={`${secondary} block w-full text-left`}
                          >
                            {tripLine.name} ({formatCurrency(tripLine.price)})
                          </button>
                        ))}
                        <button type="button" onClick={() => setMatching(null)} className={secondary}>
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <div className="flex flex-wrap gap-2">
                        <button type="button" onClick={() => setMatching(index)} className={secondary}>
                          Match to a line
                        </button>
                        <button
                          type="button"
                          onClick={() => place(line, index, (at) => addReceiptLineAsItem(tripId, at))}
                          className={secondary}
                        >
                          Add as new item
                        </button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
          {result.added.length > 0 && (
            <div>
              <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Added as new items</h3>
              <ul className="mt-1 space-y-1 text-sm">
                {result.added.map((added) => (
                  <li key={added.tripItemId} className="flex justify-between gap-3">
                    <span className="text-gray-900 dark:text-gray-100">{added.name}</span>
                    <span className="text-gray-600 dark:text-gray-300">{formatCurrency(added.price)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {notOnReceipt.length > 0 && (
            <div>
              <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                Trip lines not on the receipt
              </h3>
              <ul className="mt-1 space-y-1 text-sm">
                {notOnReceipt.map((tripLine) => (
                  <li key={tripLine.id} className="flex items-center justify-between gap-3">
                    <span className="text-gray-900 dark:text-gray-100">{tripLine.name}</span>
                    <span className="rounded bg-amber-100 dark:bg-amber-900/40 px-2 py-0.5 text-xs text-amber-800 dark:text-amber-300">
                      Not on receipt
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {cameraOpen && (
        <ReceiptCamera
          taken={photos.length}
          maxPhotos={MAX_RECEIPT_PHOTOS}
          onTake={handleTake}
          onClose={() => setCameraOpen(false)}
        />
      )}
    </div>
  );
}
