import { liveQuery, type Subscription } from "dexie";
import { door } from "bsv-kit/bsv";
import { AwaitAbortedError, GristInputError } from "@/factory/mill";
import type { GristAnswer, Photo } from "@/factory/mill";
import type { LookupMode, PendingLookup, UnitType } from "@/contracts/types";
import { GROCERY_CATEGORIES } from "@/core/categories";
import { db } from "@/db/database";
import { PendingLookupRepository } from "@/db/repositories/pending-lookup-repository";
import { GIVE_UP_AFTER_MS, RESEND_AFTER_MS, notBackAt, resendDueAt, type LookupWaitLimits } from "@/core/lookup-wait";
import { parseItemAnswer } from "@/services/lookup-answer";
import { matchLateReceiptLines } from "@/services/receipt-reconcile";
import { isManualBarcode } from "@/services/trip-exchange-service";

/** What one lookup sends: the app's input (schemas/item-from-photos-input-1.0) plus its photos. */
export interface LookupRequest {
  barcode: string;
  mode: LookupMode;
  categories: string[];
  photos: Photo[];
  /** For mode 'estimate' only: what the factory is told of the item, since it has no photo to read. */
  estimate?: { name: string; unitType: UnitType; category?: string };
  /** The lookup's id, so the backend stores a retried send once. */
  clientId: string;
}

/** The two things the runner needs of the mill; a fake in tests. */
export interface LookupClient {
  /** Uploads the photos and posts the grist; resolves with its txid. */
  send(request: LookupRequest): Promise<string>;
  /** Polls (every 20 s) until the mill's answer arrives; rejects with an AbortError when the signal aborts. */
  awaitAnswer(txid: string, signal: AbortSignal): Promise<GristAnswer>;
  /** Reads the backend once for the mill's answer: it, or null when the mill has sent none. */
  findAnswer(txid: string): Promise<GristAnswer | null>;
}

export interface LookupRunnerOptions {
  /** First wait after a network error, doubled for each failure in a row. */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** How long after the stored send time a lookup may wait for its answer before it is sent once more. */
  resendAfterMs?: number;
  /** How long after that second send the line gives up and says the answer did not come back. */
  giveUpAfterMs?: number;
}

interface Waiter {
  controller: AbortController;
  /** The limit on this wait; none once the line has said the answer did not come back. */
  limit: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_REASON = "The factory could not read this one.";
const ANSWER_NOT_SAVED = "The factory answered, but this phone could not save the answer.";

/** A post the factory took and the phone has not saved yet: only the saving is tried again, never the post. */
interface OwedMark {
  /** The status the lookup had when it was posted; one that has moved on since is left as it is. */
  from: "waiting-to-send" | "at-the-factory";
  postedAt: number;
  write(): Promise<void>;
}

function isAbort(err: unknown): boolean {
  return (
    err instanceof AwaitAbortedError ||
    (err instanceof Error && err.name === "AbortError")
  );
}

async function toPhoto(blob: Blob): Promise<Photo> {
  return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: blob.type };
}

/** The request for a lookup; always the same request id (the lookup's own), so a send repeated reaches the factory once. */
async function requestOf(lookup: PendingLookup): Promise<LookupRequest> {
  const mode = lookup.mode ?? "new-item";
  // an estimate has no photo: the factory is told the item's name, unit and category instead
  const item = mode === "estimate" ? await db.items.get(lookup.itemId) : undefined;
  if (mode === "estimate" && !item) throw new GristInputError("The item for this estimate is gone.");
  return {
    // our made-up barcode is not one he scanned; the schema wants a word, so the factory is told there is none
    barcode: isManualBarcode(lookup.barcode) ? "none" : lookup.barcode,
    mode,
    categories: [...GROCERY_CATEGORIES],
    photos: await Promise.all(lookup.photos.map(toPhoto)),
    ...(item
      ? {
          estimate: {
            name: item.name,
            unitType: item.unitType,
            ...(item.category ? { category: item.category } : {}),
          },
        }
      : {}),
    clientId: lookup.id,
  };
}

/**
 * Runs the lookup queue while the app is open: sends waiting lookups one at a
 * time (oldest first) and waits for the answer of each one at the factory, but
 * only while it has a client (the door is licensed), the device is online, and,
 * for the waiting, the page is visible. State lives in the stored lookups, so a
 * reload resumes from the stored status.
 *
 * A lookup waits for its answer at most `resendAfterMs` after the send time stored on it before it
 * is sent once more (under the same request id, so the factory grinds it once), and a further
 * `giveUpAfterMs` before the line says it did not come back. The limits are read from the stored
 * times (sentAt, resentAt), so closing the app, hiding the page or going offline does not restart
 * them: a lookup found past both limits is sent once more and marked not come back in one write.
 * At each limit the backend is read first, and an answer already there fills the line: the line says
 * the answer did not come back only once the backend has been read and holds none (mw-31qug1.19).
 * The runner goes on listening for a lookup that did not come back, so a late answer still fills its line.
 *
 * A write the phone refuses after the post or the answer is tried again at a later run, never by posting
 * again. What is owed is kept in memory only: an app closed before the mark is written posts once more
 * (under the same request id).
 */
export class LookupRunner {
  private readonly repo = new PendingLookupRepository();
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly resendAfterMs: number;
  private readonly giveUpAfterMs: number;
  private readonly limits: LookupWaitLimits;
  private client: LookupClient | null = null;
  private online = true;
  private visible = true;
  private subscription: Subscription | null = null;
  private stopped = true;
  private pumping = false;
  private again = false;
  private failures = 0;
  private retryAt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly waiters = new Map<string, Waiter>();
  /** Lookups whose limit is being dealt with (sent again, or marked not come back): not waited on until that is done. */
  private readonly atLimit = new Set<string>();
  /** Lookups whose answer is being saved: still at-the-factory in the store, not waited on until that is done. */
  private readonly settling = new Set<string>();
  private backingOff = false;
  /** Sends the phone has not saved, by lookup id. */
  private readonly owed = new Map<string, OwedMark>();
  /** Lookups the phone's store refused (a failed mark, or anything at a limit): left alone until the later run. */
  private readonly resting = new Set<string>();
  private laterTimer: ReturnType<typeof setTimeout> | null = null;
  private refusals = 0;
  /** A late receipt match may be owed: one was refused, or none has been looked for since the app opened. */
  private matchOwed = true;
  private onBackoffChange: ((backingOff: boolean) => void) | null = null;

  constructor(options: LookupRunnerOptions = {}) {
    this.backoffBaseMs = options.backoffBaseMs ?? 5_000;
    this.backoffMaxMs = options.backoffMaxMs ?? 5 * 60_000;
    this.resendAfterMs = options.resendAfterMs ?? RESEND_AFTER_MS;
    this.giveUpAfterMs = options.giveUpAfterMs ?? GIVE_UP_AFTER_MS;
    this.limits = { resendAfterMs: this.resendAfterMs, giveUpAfterMs: this.giveUpAfterMs };
  }

  /** Begins watching the queue; safe to call once per runner. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.subscription = liveQuery(() => this.repo.listRunnable()).subscribe({
      next: () => this.kick(),
      error: () => undefined,
    });
    this.kick();
  }

  stop(): void {
    this.stopped = true;
    this.subscription?.unsubscribe();
    this.subscription = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.laterTimer) clearTimeout(this.laterTimer);
    this.laterTimer = null;
    this.resting.clear();
    this.abortWaiters();
  }

  /** The client is null while the door is not licensed (or not unlocked): then nothing goes out and nothing is polled. */
  setClient(client: LookupClient | null): void {
    if (client === this.client) return;
    this.client = client;
    this.kick();
  }

  /** Tells `listener` whenever the queue starts or stops waiting out a failed send (it is told the current state at once). */
  watchBackoff(listener: ((backingOff: boolean) => void) | null): void {
    this.onBackoffChange = listener;
    listener?.(this.backingOff);
  }

  setOnline(online: boolean): void {
    if (online === this.online) return;
    this.online = online;
    this.kick();
  }

  setVisible(visible: boolean): void {
    if (visible === this.visible) return;
    this.visible = visible;
    this.kick();
  }

  /** Looks at the queue again; runs are serialised, a call during a run asks for one more pass. */
  kick(): void {
    if (this.stopped) return;
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    void this.pump().finally(() => {
      this.pumping = false;
      if (this.again) {
        this.again = false;
        this.kick();
      }
    });
  }

  private async pump(): Promise<void> {
    // the match and the owed marks are writes on this phone only: they need no client and no connection
    if (this.matchOwed) await this.matchOwedReceipts();
    for (const id of [...this.owed.keys()]) await this.writeMark(id);

    const client = this.client;
    if (!client || !this.online) {
      this.abortWaiters();
      return;
    }

    let lookups: PendingLookup[];
    try {
      lookups = await this.repo.listRunnable();
    } catch {
      return;
    }

    // forget waits for lookups that are gone (discarded) or no longer at the factory
    const atFactory = new Set(
      lookups.filter((l) => l.status === "at-the-factory").map((l) => l.id),
    );
    for (const id of [...this.waiters.keys()]) {
      if (!atFactory.has(id) || !this.visible) this.dropWaiter(id);
    }

    // a timer can fire a hair before the clock says the backoff is over: wait out the rest
    if (Date.now() < this.retryAt && !this.retryTimer) this.armRetryTimer();

    let sent = false;
    if (Date.now() >= this.retryAt) {
      for (const lookup of lookups) {
        if (lookup.status !== "waiting-to-send" || this.resting.has(lookup.id)) continue;
        // posted already: only its mark is owed
        if (this.owed.get(lookup.id)?.from === "waiting-to-send") continue;
        if (this.stopped || this.client !== client || !this.online) return;
        sent = true;
        if (!(await this.send(client, lookup))) break;
      }
    }

    // the sends took time: a lookup answered or discarded meanwhile is not waited on from its old row
    if (sent) {
      try {
        lookups = await this.repo.listRunnable();
      } catch {
        return;
      }
    }

    if (this.visible && !this.stopped && Date.now() >= this.retryAt) {
      for (const lookup of lookups) {
        if (lookup.status !== "at-the-factory" || !lookup.gristTxid) continue;
        const busy = this.atLimit.has(lookup.id) || this.settling.has(lookup.id);
        if (busy || this.waiters.has(lookup.id) || this.resting.has(lookup.id)) continue;
        this.wait(client, lookup);
      }
    }
  }

  /** Sends one lookup; false when the queue should stop for now (a network error, backing off). */
  private async send(client: LookupClient, lookup: PendingLookup): Promise<boolean> {
    let posting = false;
    try {
      // the list is a moment old: a lookup discarded or changed since is not sent
      if ((await this.repo.getById(lookup.id))?.status !== "waiting-to-send") return true;
      const request = await requestOf(lookup);
      posting = true;
      const txid = await client.send(request);
      const postedAt = Date.now();
      // from here on the factory has it: a refused write is no reason to post it again
      await this.keepMark(lookup.id, {
        from: "waiting-to-send",
        postedAt,
        write: async () => {
          await this.repo.markSent(lookup.id, txid);
          // the wait for the answer is counted from the post, however late the mark is written
          await db.pendingLookups.update(lookup.id, { sentAt: postedAt });
        },
      });
      this.failures = 0;
      this.setBackingOff(false);
      return true;
    } catch (err) {
      if (err instanceof GristInputError || door.isPermanentRefusal(err)) {
        await this.fail(lookup.id, err.message || DEFAULT_REASON);
        return true;
      }
      if (!posting) {
        // this phone's own store, before anything went out: the others are still sent
        console.error("Failed to read a lookup to send it:", err);
        this.rest(lookup.id);
        return true;
      }
      // a network error, or a door that is not open after all: the lookup stays waiting
      this.backOff();
      return false;
    }
  }

  /** Writes the mark of a send just posted, once more if it is refused; refused again, it stays owed. */
  private async keepMark(id: string, mark: OwedMark): Promise<void> {
    this.owed.set(id, mark);
    await this.writeMark(id, 2);
  }

  /** Tries an owed mark; a lookup filled or failed meanwhile is left alone, one discarded is kept for Undo. */
  private async writeMark(id: string, tries = 1): Promise<void> {
    const mark = this.owed.get(id);
    if (!mark) return;
    for (let left = tries; left > 0; left--) {
      try {
        const gone = await db.transaction("rw", db.pendingLookups, async () => {
          const row = await db.pendingLookups.get(id);
          if (row?.status === mark.from) await mark.write();
          return !row;
        });
        if (!gone && this.owed.get(id) === mark) this.owed.delete(id);
        this.settleRefusals();
        return;
      } catch (err) {
        console.error("Failed to mark a lookup as sent:", err);
      }
    }
    this.laterRun();
  }

  /** Marks the lookup failed; a phone that refuses that too leaves it as it is until a later run. */
  private async fail(id: string, reason: string): Promise<void> {
    try {
      await this.repo.markFailed(id, reason);
      this.settleRefusals();
    } catch (err) {
      console.error("Failed to mark a lookup as failed:", err);
      this.rest(id);
    }
  }

  /** Leaves a lookup the phone's store refused alone until a later run; the others go on. */
  private rest(id: string): void {
    this.resting.add(id);
    this.laterRun();
  }

  /** Asks for a run after a refused write, waiting longer each time, so it is never a tight loop. */
  private laterRun(): void {
    if (this.stopped || this.laterTimer) return;
    const delay = Math.min(this.backoffBaseMs * 2 ** this.refusals++, this.backoffMaxMs);
    this.laterTimer = setTimeout(() => {
      this.laterTimer = null;
      this.resting.clear();
      this.kick();
    }, delay);
  }

  private settleRefusals(): void {
    if (this.owed.size === 0 && this.resting.size === 0) this.refusals = 0;
  }

  private wait(client: LookupClient, lookup: PendingLookup): void {
    const { id } = lookup;
    const txid = lookup.gristTxid!;
    const controller = new AbortController();
    // a second send not yet saved counts as made
    const owed = this.owed.get(id);
    const timed = owed?.from === "at-the-factory" ? { ...lookup, resentAt: owed.postedAt } : lookup;
    const due = timed.resentAt !== undefined ? notBackAt(timed, this.limits) : resendDueAt(timed, this.limits);
    const limit = lookup.notBack
      ? null
      : setTimeout(() => void this.pastLimit(client, id), Math.max(0, due - Date.now()));
    const waiter: Waiter = { controller, limit };
    this.waiters.set(id, waiter);
    const forget = () => {
      if (waiter.limit) clearTimeout(waiter.limit);
      if (this.waiters.get(id) === waiter) this.waiters.delete(id);
    };
    client.awaitAnswer(txid, controller.signal).then(
      async (record) => {
        this.settling.add(id);
        try {
          forget();
          this.failures = 0;
          this.setBackingOff(false);
          await this.settle(id, record);
        } finally {
          this.settling.delete(id);
          // a pass made meanwhile left it alone
          this.kick();
        }
      },
      (err: unknown) => {
        forget();
        if (controller.signal.aborted || isAbort(err)) return;
        this.backOff();
      },
    );
  }

  /**
   * The wait for an answer ran out: the backend is read once, and an answer there fills the line; with
   * none, the first time the lookup is sent again, the second time the line says the answer did not come
   * back. Listening goes on either way (the pass after this one starts it).
   */
  private async pastLimit(client: LookupClient, id: string): Promise<void> {
    this.dropWaiter(id);
    this.atLimit.add(id);
    // only a refused post holds the queue: anything else thrown here is this phone's own store
    let posting = false;
    try {
      const lookup = await this.repo.getById(id);
      if (this.stopped || this.client !== client) return;
      if (!lookup || lookup.status !== "at-the-factory" || lookup.notBack || !lookup.gristTxid) return;
      let found: GristAnswer | null;
      try {
        found = await client.findAnswer(lookup.gristTxid);
      } catch {
        // the backend could not be read: nothing is said of the limit until it can be
        this.backOff();
        return;
      }
      if (this.stopped || this.client !== client) return;
      if (found) {
        await this.settle(id, found);
        return;
      }
      if (lookup.resentAt || this.owed.get(id)?.from === "at-the-factory") {
        await this.repo.markNotBack(id);
        this.settleRefusals();
        return;
      }
      // found past both limits (the app was closed while they ran out): one last send, and the line
      // says so at once instead of waiting a second limit it has already had
      const over = Date.now() >= notBackAt(lookup, this.limits);
      const request = await requestOf(lookup);
      posting = true;
      const txid = await client.send(request);
      await this.keepMark(id, {
        from: "at-the-factory",
        postedAt: Date.now(),
        write: () => this.repo.markResent(id, txid, over),
      });
    } catch (err) {
      if (err instanceof GristInputError || door.isPermanentRefusal(err)) {
        await this.fail(id, err.message || DEFAULT_REASON);
      } else if (posting) {
        this.backOff();
      } else {
        console.error("Failed to deal with a lookup past its limit:", err);
        this.rest(id);
      }
    } finally {
      this.atLimit.delete(id);
      this.kick();
    }
  }

  private dropWaiter(id: string): void {
    const waiter = this.waiters.get(id);
    if (!waiter) return;
    waiter.controller.abort();
    if (waiter.limit) clearTimeout(waiter.limit);
    this.waiters.delete(id);
  }

  /** A lookup that landed after the receipt's answer gets its chance to match a receipt line left over. */
  private async matchLateReceipt(id: string): Promise<void> {
    try {
      const lookup = await this.repo.getById(id);
      if (lookup && lookup.mode !== "price-only" && lookup.mode !== "estimate") await matchLateReceiptLines(lookup.tripId);
    } catch (err) {
      this.matchOwed = true;
      console.error("Failed to match the receipt to a lookup that landed:", err);
    }
  }

  /**
   * Tries the late match on every trip that still has receipt lines left over, so one the phone refused
   * is not lost. A trip with nothing to place is left as it is, so trying again does no harm.
   */
  private async matchOwedReceipts(): Promise<void> {
    this.matchOwed = false;
    try {
      const trips = await db.trips
        .filter((trip) => !!trip.receiptReconcile?.stillAtFactoryIds && trip.receiptReconcile.unmatched.length > 0)
        .toArray();
      for (const trip of trips) await matchLateReceiptLines(trip.id);
    } catch (err) {
      this.matchOwed = true;
      console.error("Failed to match a receipt to the lines that landed after it:", err);
    }
  }

  private async settle(id: string, record: GristAnswer): Promise<void> {
    if (record.status !== "answered") return this.fail(id, record.reason?.trim() || DEFAULT_REASON);
    const parsed = parseItemAnswer(record.answer);
    if (!parsed.ok) return this.fail(id, parsed.error);
    try {
      await this.repo.applyAnswer(id, parsed.answer);
      this.settleRefusals();
    } catch (err) {
      console.error("Failed to save the answer to a lookup:", err);
      return this.fail(id, ANSWER_NOT_SAVED);
    }
    await this.matchLateReceipt(id);
  }

  private abortWaiters(): void {
    for (const id of [...this.waiters.keys()]) this.dropWaiter(id);
  }

  /** Exponential backoff after a network error: the queue idles until the delay passes, then looks again. */
  private backOff(): void {
    this.failures++;
    const delay = Math.min(
      this.backoffBaseMs * 2 ** (this.failures - 1),
      this.backoffMaxMs,
    );
    this.retryAt = Date.now() + delay;
    this.setBackingOff(true);
    this.armRetryTimer();
  }

  private setBackingOff(backingOff: boolean): void {
    if (backingOff === this.backingOff) return;
    this.backingOff = backingOff;
    this.onBackoffChange?.(backingOff);
  }

  /** (Re)starts the timer that looks at the queue again when the backoff ends. */
  private armRetryTimer(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (Date.now() >= this.retryAt) this.setBackingOff(false);
      this.kick();
    }, Math.max(0, this.retryAt - Date.now()));
  }
}
