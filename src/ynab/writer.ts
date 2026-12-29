import { createOutbox, PermanentSendError } from "pwa-kit/outbox";
import type { Outbox, OutboxItem, OutboxPage, OutboxStatus } from "pwa-kit/outbox";
import { YnabOutboxRepository } from "@/db/repositories/ynab-outbox-repository";
import { PHONE_FAILED, isPhoneFailure, ownWords } from "@/core/own-words";
import { YnabRepository } from "@/db/repositories/ynab-repository";
import type { YnabApproval, YnabMerge, YnabRestore, YnabTransactionInput, YnabWrite } from "@/contracts/types";
import { YnabError, YnabNotFoundError, YnabRateLimitedError, YnabRefusedError, type YnabClient } from "./api";
import { BANK_COPY_DAYS, isBankImport, isUnsorted, markerOf, sameCharge, shiftDay } from "./bank-copy";
import type { YnabTransactionPatch, YnabTransactionWire } from "./types";

/** Where the end of YNAB's rate-limit wait is kept (device-only, so a reload still waits). */
export const YNAB_BUSY_KEY = "tradetracker-ynab-busy-until";
/** YNAB cuts a memo at 200 characters. */
const MEMO_MAX = 200;
/** How far before this charge's date the marker is looked for: another phone, or a bank copy sorted earlier, may have dated it before. */
const MARKER_DAYS = 31;
/** The hour's limit resets within an hour; that is the wait when YNAB names none. */
const BUSY_DEFAULT_MS = 60 * 60_000;
/** One send may make two calls (the recheck, then the create), each with its own time limit. */
const SEND_TIMEOUT_MS = 40_000;
const BUSY_PREFIX = "YNAB is busy, waiting until ";
/** Merge's words when the phone's store refuses to move a link (never the store's own text). */
const MERGE_NOT_SAVED = "The bank's copies were sorted, but this phone could not save. Merge again.";
/** Merge's words when the phone fails between the patch and the deletes. */
const MERGE_STOPPED = "The bank's copies were sorted, but this phone could not go on. Merge again.";

/** The sentence for the screen while YNAB's hour is used up. */
export function busyLine(untilMs: number): string {
  const time = new Date(untilMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return `${BUSY_PREFIX}${time}`;
}

type BusyStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface YnabWriterOptions {
  /** The YNAB client for the sealed token, or null while the key is locked. */
  getClient: () => Promise<YnabClient | null>;
  repo?: YnabOutboxRepository;
  connections?: YnabRepository;
  /** The page's online and visible state; default the browser's. */
  page?: OutboxPage;
  /** Where the rate-limit wait is kept; default localStorage. */
  storage?: BusyStorage;
  /** The longest one queued write may take to send. */
  timeoutMs?: number;
  backoff?: { baseMs?: number; maxMs?: number };
  onStatus?: (status: OutboxStatus) => void;
  newId?: () => string;
}

export interface YnabWriter {
  /** Starts sending what is queued; answers the call that stops it. */
  start(): () => void;
  /**
   * Queues a transaction to be entered in YNAB; answers its local id (the marker 'TT:<id>' in YNAB's memo). `lookFirst`: it may have
   * been entered already under this id (by another phone), so the send looks for the marker before it posts.
   */
  create(input: YnabTransactionInput, options?: { localId?: string; lookFirst?: boolean }): Promise<string>;
  /** Queues a change to a transaction entered earlier. */
  update(localId: string, input: YnabTransactionInput): Promise<void>;
  /** Queues the deletion of a transaction entered earlier. */
  remove(localId: string): Promise<void>;
  /**
   * Approves transactions already in YNAB (the Clean up screen), each with its category, in one PATCH, and answers when YNAB has done
   * it. Not queued: the person is waiting to be told, so a failure rejects with its plain sentence and nothing is kept to try again.
   * While YNAB's hour is used up it rejects with the busy line and sends nothing.
   */
  approve(approvals: readonly YnabApproval[]): Promise<void>;
  /** Puts approved transactions back as they were (unapproved, in their old category), in one PATCH; awaited and unqueued like approve. */
  restore(restores: readonly YnabRestore[]): Promise<void>;
  /**
   * Puts right charges that stand twice in YNAB (Clean up's Merge): each bank import takes its Trade Tracker copy's category and memo
   * (one PATCH), then the copy is deleted. Awaited and unqueued like approve; nothing is deleted when the patch fails.
   */
  mergePairs(merges: readonly YnabMerge[]): Promise<void>;
  /**
   * Deletes an unapproved transaction in YNAB (Clean up's Drop: a hold that never became a charge). Awaited and unqueued like approve: a
   * failure rejects with its plain sentence; one already gone is as good as dropped.
   */
  drop(id: string): Promise<void>;
  retry(clientId: string): Promise<void>;
  discard(clientId: string): Promise<void>;
  status(): Promise<OutboxStatus>;
  itemStatus: Outbox<YnabWrite>["itemStatus"];
  settled(): Promise<void>;
}

const milliunits = (dollars: number): number => Math.round(dollars * 1000) * -1 || 0;

/** The memo with the marker as its tail: the user's words are cut, never the marker. */
function memoWithMarker(memo: string | undefined, localId: string): string {
  const marker = `TT:${localId}`;
  const words = memo?.trim() ?? "";
  if (!words) return marker;
  return `${words.slice(0, MEMO_MAX - marker.length - 1)} ${marker}`;
}

function toWire(input: YnabTransactionInput, localId: string): YnabTransactionWire {
  const wire: YnabTransactionWire = {
    account_id: input.accountId,
    date: input.date,
    amount: milliunits(input.amount),
    memo: memoWithMarker(input.memo, localId),
    cleared: "uncleared",
    approved: true,
  };
  if (input.transfer) {
    // a transfer is the transfer payee and nothing else: YNAB sets the other side itself and takes no category on it
    wire.payee_id = input.transfer.payeeId;
    return wire;
  }
  if (input.payeeName) wire.payee_name = input.payeeName;
  if (input.splits && input.splits.length > 0) {
    const parts = input.splits.map((s) => ({
      amount: milliunits(s.amount),
      category_id: s.categoryId,
      ...(s.memo ? { memo: s.memo.slice(0, MEMO_MAX) } : {}),
    }));
    if (parts.reduce((sum, p) => sum + p.amount, 0) !== wire.amount) {
      throw new PermanentSendError("The split does not add up to the total.");
    }
    wire.subtransactions = parts;
  } else if (input.categoryId) {
    wire.category_id = input.categoryId;
  }
  return wire;
}

const BANK_COPY_AMBIGUOUS = "Which one? YNAB already holds more than one bank copy of this charge. Sort the right one in YNAB, then discard this.";
const BANK_COPY_SPLIT = "The bank's copy of this charge is already in YNAB, and a split cannot be made on it from here. Split it in YNAB, then discard this.";

/** The reason a queued write is kept with: a phone failure in plain words (its own text is logged), anything else in its own. */
function reasonOf(err: unknown): string {
  if (isPhoneFailure(err)) {
    console.error(err);
    return PHONE_FAILED;
  }
  return err instanceof Error ? err.message || err.name : String(err);
}

/** The bank's imports of this charge that nobody has sorted or linked: same account and amount, a date within BANK_COPY_DAYS, no TT marker. */
async function bankCopies(client: YnabClient, budgetId: string, wire: YnabTransactionWire, call: { signal: AbortSignal }, taken: ReadonlySet<string>): Promise<YnabTransactionWire[]> {
  const rows = await client.transactionsSince(budgetId, shiftDay(wire.date, -BANK_COPY_DAYS), call);
  return rows.filter((t) => isBankImport(t) && markerOf(t.memo) === null && isUnsorted(t) && sameCharge(t, wire) && !taken.has(t.id!));
}

/** Every write to YNAB goes through here. Entered transactions (no import_id, so YNAB's own bank import matches them) go through the outbox: created once, updated and deleted by their YNAB id; but when the bank's own import of the charge is already in YNAB, that copy is sorted instead and no second one is made. Approving existing ones (Clean up) is one awaited PATCH. */
export function createYnabWriter(options: YnabWriterOptions): YnabWriter {
  const repo = options.repo ?? new YnabOutboxRepository();
  const connections = options.connections ?? new YnabRepository();
  const storage: BusyStorage | undefined = options.storage ?? (typeof localStorage === "undefined" ? undefined : localStorage);
  let busyTimer: ReturnType<typeof setTimeout> | undefined;

  const busyUntil = (): number => Number(storage?.getItem(YNAB_BUSY_KEY)) || 0;

  function waitForBusy(until: number): void {
    clearTimeout(busyTimer);
    busyTimer = setTimeout(() => outbox.kick(true), Math.max(0, until - Date.now()));
  }

  function beBusy(retryAfterMs: number | undefined): Error {
    const until = Date.now() + (retryAfterMs ?? BUSY_DEFAULT_MS);
    storage?.setItem(YNAB_BUSY_KEY, String(until));
    waitForBusy(until);
    return new Error(busyLine(until));
  }

  async function send(item: OutboxItem<YnabWrite>, signal: AbortSignal): Promise<void> {
    const until = busyUntil();
    if (until > Date.now()) throw new Error(busyLine(until));
    if (until) storage?.removeItem(YNAB_BUSY_KEY);

    // cleared since the queue was read (Clear All Data): nothing is sent, and nothing is kept of it
    if (!(await repo.table.get(item.clientId))) return;
    const write = item.payload;
    // a link is kept only while its write is still queued, so an answer that comes after a clear puts none back
    const keepLink = (ynabId: string, options?: { bank?: boolean; bankMemo?: string }) => repo.whileQueued(item.clientId, () => repo.setYnabId(write.localId, ynabId, options));
    const connection = await connections.getConnection();
    if (!connection) throw new PermanentSendError("YNAB is not connected.");
    const client = await options.getClient();
    if (!client) throw new Error("The key is locked, so the YNAB token cannot be opened.");
    const { budgetId } = connection;
    const call = { signal };
    let freshlyStarted = false;

    try {
      if (write.kind === "create") {
        const link = await repo.getLink(write.localId);
        if (link?.ynabId) return;
        const wire = toWire(write.transaction, write.localId);
        if (link) {
          // an earlier try may have landed without our hearing, or another phone entered it: look for it by its marker before posting again.
          // The marker names this one charge, so whatever carries it is the charge, on any account and for any amount
          const marker = ` TT:${write.localId}`;
          const marked = (await client.transactionsSince(budgetId, shiftDay(write.transaction.date, -MARKER_DAYS), call)).filter(
            (t) => typeof t.id === "string" && !t.deleted && ((t.memo ?? "").endsWith(marker) || t.memo === `TT:${write.localId}`),
          );
          // a transfer may carry the memo on both its sides: the side signed like this charge is the one that was entered
          const found = marked.find((t) => Math.sign(t.amount) === Math.sign(wire.amount)) ?? marked[0];
          if (found?.id) {
            await keepLink(found.id, { bank: !!found.import_id });
            return;
          }
        }
        // the bank's own import of this charge may be in YNAB already (he sorts days later): sort that one, never make a second copy
        const copies = await bankCopies(client, budgetId, wire, call, await repo.linkedYnabIds());
        if (copies.length > 1) throw new PermanentSendError(BANK_COPY_AMBIGUOUS);
        if (copies.length === 1 && write.transaction.splits && write.transaction.splits.length > 0) throw new PermanentSendError(BANK_COPY_SPLIT);
        // the recheck took time: a write cleared meanwhile is not posted
        const queued = await repo.whileQueued(item.clientId, async () => {
          if (!link) await repo.markStarted(write.localId);
        });
        if (!queued) return;
        freshlyStarted = !link;
        if (copies.length === 1) {
          const copy = copies[0]!;
          const memo = write.transaction.memo?.trim() || copy.memo?.trim() || undefined;
          await client.updateTransactions(
            budgetId,
            [
              {
                id: copy.id!,
                memo: memoWithMarker(memo, write.localId),
                approved: true,
                ...(write.transaction.transfer ? { payee_id: write.transaction.transfer.payeeId } : write.transaction.categoryId ? { category_id: write.transaction.categoryId } : {}),
              },
            ],
            call,
          );
          await keepLink(copy.id!, { bank: true, bankMemo: copy.memo?.trim() ?? "" });
          return;
        }
        const created = await client.createTransaction(budgetId, wire, call);
        await keepLink(created.id);
      } else if (write.kind === "update") {
        const link = await repo.getLink(write.localId);
        const ynabId = link?.ynabId;
        if (!ynabId) throw new PermanentSendError("The transaction never reached YNAB, so there is nothing to change there.");
        if (link.bank) {
          // the bank's own import took this entry: change what he sorts (category, memo) and leave what the bank owns (cleared, payee, amount, date)
          const t = write.transaction;
          if (t.splits && t.splits.length > 0) throw new PermanentSendError(BANK_COPY_SPLIT);
          // no words of his own: the bank's own words stay (kept on the link when the entry took the copy); when they are not known, the memo is left as it is
          const words = t.memo?.trim() || link.bankMemo;
          await client.updateTransactions(
            budgetId,
            [
              {
                id: ynabId,
                ...(words === undefined ? {} : { memo: memoWithMarker(words, write.localId) }),
                approved: true,
                ...(t.transfer ? { payee_id: t.transfer.payeeId } : t.categoryId ? { category_id: t.categoryId } : {}),
              },
            ],
            call,
          );
          return;
        }
        await client.updateTransaction(budgetId, ynabId, toWire(write.transaction, write.localId), call);
      } else {
        const ynabId = await repo.ynabIdOf(write.localId);
        if (ynabId) {
          try {
            await client.deleteTransaction(budgetId, ynabId, call);
          } catch (err) {
            if (!(err instanceof YnabNotFoundError)) throw err; // already gone from YNAB: that is what was wanted
          }
        }
        await repo.removeLink(write.localId);
      }
    } catch (err) {
      if (err instanceof YnabRateLimitedError) {
        // a 429 refused the post, so nothing landed: the retry need not look for it first
        if (freshlyStarted) await repo.removeLink(write.localId);
        throw beBusy(err.retryAfterMs);
      }
      if (err instanceof YnabNotFoundError) {
        throw new PermanentSendError(write.kind === "update" ? "That transaction is no longer in YNAB." : "YNAB cannot find that budget.");
      }
      if (err instanceof YnabRefusedError) throw err;
      if (err instanceof YnabError && err.status !== undefined && err.status >= 400 && err.status < 500 && err.status !== 408) {
        throw new PermanentSendError(`YNAB did not accept this transaction (${err.status}).`);
      }
      throw err;
    }
  }

  /** The client and budget for one awaited call (approve, restore, merge): rejects with a plain sentence while YNAB's hour is used up, or when there is no connection or key. */
  async function awaited(): Promise<{ client: YnabClient; budgetId: string }> {
    const until = busyUntil();
    if (until > Date.now()) throw new Error(busyLine(until));
    if (until) storage?.removeItem(YNAB_BUSY_KEY);
    const connection = await connections.getConnection();
    if (!connection) throw new Error("YNAB is not connected.");
    const client = await options.getClient();
    if (!client) throw new Error("The key is locked, so the YNAB token cannot be opened.");
    return { client, budgetId: connection.budgetId };
  }

  /** One awaited PATCH of existing transactions (approve, restore): a failure rejects with its plain sentence and nothing is kept to try again. */
  async function patchBulk(patches: YnabTransactionPatch[]): Promise<void> {
    if (patches.length === 0) return;
    const { client, budgetId } = await awaited();
    try {
      await client.updateTransactions(budgetId, patches);
    } catch (err) {
      if (err instanceof YnabRateLimitedError) throw beBusy(err.retryAfterMs);
      if (err instanceof YnabNotFoundError) throw new Error("One of those is no longer in YNAB. Open Clean up again.");
      if (err instanceof YnabError && err.status !== undefined && err.status >= 400 && err.status < 500) {
        throw new Error(`YNAB did not accept these (${err.status}).`);
      }
      throw err;
    }
  }

  const outbox = createOutbox<YnabWrite>({
    table: repo.table,
    sender: (item, { signal }) => send(item, signal),
    onStatus: options.onStatus,
    page: options.page,
    timeoutMs: options.timeoutMs ?? SEND_TIMEOUT_MS,
    backoff: options.backoff,
    newId: options.newId,
    reasonOf,
    words: {
      // the rate-limit sentence is already the whole label
      willRetry: (reason) => (reason.startsWith(BUSY_PREFIX) ? reason : `Will try again: ${reason}`),
    },
  });

  return {
    start() {
      const stopOutbox = outbox.start();
      const until = busyUntil();
      if (until > Date.now()) waitForBusy(until);
      return () => {
        clearTimeout(busyTimer);
        stopOutbox();
      };
    },
    async create(input, createOptions = {}) {
      const localId = createOptions.localId ?? crypto.randomUUID();
      // a link marked started is what makes the send look for its marker first
      if (createOptions.lookFirst && !(await repo.getLink(localId))) await repo.markStarted(localId);
      await outbox.enqueue({ kind: "create", localId, transaction: input }, { clientId: localId });
      return localId;
    },
    async update(localId, input) {
      await outbox.enqueue({ kind: "update", localId, transaction: input });
    },
    async remove(localId) {
      await outbox.enqueue({ kind: "delete", localId });
    },
    async approve(approvals) {
      await patchBulk(
        approvals.map((a) => ({
          id: a.id,
          ...(a.categoryId ? { category_id: a.categoryId } : {}),
          ...(a.memo ? { memo: a.memo.slice(0, MEMO_MAX) } : {}),
          approved: true,
        })),
      );
    },
    async restore(restores) {
      await patchBulk(
        restores.map((r) => ({ id: r.id, ...(r.categoryId === undefined ? {} : { category_id: r.categoryId }), ...(r.memo === undefined ? {} : { memo: r.memo || null }), approved: false })),
      );
    },
    async mergePairs(merges) {
      if (merges.length === 0) return;
      await patchBulk(
        merges.map((m) => ({
          id: m.keepId,
          ...(m.categoryId === undefined ? {} : { category_id: m.categoryId }),
          ...(m.payeeId ? { payee_id: m.payeeId } : {}),
          ...(m.memo === undefined ? {} : { memo: m.memo.slice(0, MEMO_MAX) }),
          approved: true,
        })),
      );
      // only now, with the bank's copies holding what the others held, are the others deleted; one already gone is as good as deleted
      const { client, budgetId } = await awaited().catch((err: unknown) => {
        if (!isPhoneFailure(err)) throw err;
        console.error(MERGE_STOPPED, err);
        throw new Error(MERGE_STOPPED);
      });
      for (const m of merges) {
        // the link moves before the delete: the bank's copy holds everything, and a refused save must not leave a link on a deleted one
        try {
          await repo.relink(m.removeId, m.keepId);
        } catch (err) {
          console.error(MERGE_NOT_SAVED, err);
          throw new Error(MERGE_NOT_SAVED);
        }
        try {
          await client.deleteTransaction(budgetId, m.removeId);
        } catch (err) {
          if (err instanceof YnabRateLimitedError) throw beBusy(err.retryAfterMs);
          if (!(err instanceof YnabNotFoundError)) {
            console.error(err);
            const why = ownWords(err, "YNAB did not answer", "this phone could not go on");
            throw new Error(`The bank's copies were sorted, but a copy Trade Tracker entered could not be deleted (${why}). Merge again.`);
          }
        }
      }
    },
    async drop(id) {
      const { client, budgetId } = await awaited();
      try {
        await client.deleteTransaction(budgetId, id);
      } catch (err) {
        if (err instanceof YnabRateLimitedError) throw beBusy(err.retryAfterMs);
        if (err instanceof YnabNotFoundError) return;
        // the code broke here: no word from YNAB to pass on, and the caller says it was the phone
        if (isPhoneFailure(err)) throw err;
        throw new Error(`YNAB did not delete it (${err instanceof Error && err.message ? err.message : "no answer"}).`);
      }
    },
    retry: (clientId) => outbox.retry(clientId),
    discard: (clientId) => outbox.discard(clientId),
    status: () => outbox.status(),
    itemStatus: (item) => outbox.itemStatus(item),
    settled: () => outbox.settled(),
  };
}
