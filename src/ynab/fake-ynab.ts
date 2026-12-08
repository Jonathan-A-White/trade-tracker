// A fake api.ynab.com for tests: answers the four reads the app makes, with the server_knowledge and delta a real one gives,
// and keeps the transactions written to it (create, list since a date, update, delete).
import type { YnabAccountWire, YnabCategoryGroupWire, YnabPayeeWire } from "./types";

export interface FakeYnabBudget {
  id: string;
  name: string;
  categoryGroups: YnabCategoryGroupWire[];
  accounts: YnabAccountWire[];
  payees: YnabPayeeWire[];
}

/** A transaction as the fake keeps it (snake_case, as YNAB writes it). */
export interface FakeYnabTransaction {
  id: string;
  account_id: string;
  date: string;
  amount: number;
  payee_name?: string | null;
  payee_id?: string | null;
  category_id?: string | null;
  memo?: string | null;
  cleared?: string;
  approved?: boolean;
  import_id?: string | null;
  subtransactions?: { amount: number; category_id?: string | null; memo?: string | null; transfer_account_id?: string | null }[];
  category_name?: string | null;
  transfer_account_id?: string | null;
  transfer_transaction_id?: string | null;
  deleted?: boolean;
}

/** One request the fake received. */
export interface FakeYnabRequest {
  method: string;
  path: string;
  /** the JSON body of a write, as sent */
  body?: unknown;
  /** whether the request carried an abort signal (every call the app makes has a time limit) */
  hasSignal: boolean;
}

export interface FakeYnab {
  fetch: typeof fetch;
  /** every request made: method, path and query, and the Authorization header */
  calls: { path: string; authorization: string | null }[];
  /** the budgets' content; a test changes it between reads and sets `knowledge` to what the server is then at */
  budgets: FakeYnabBudget[];
  knowledge: number;
  /** every request made, with its method and the body of a write (`calls` is kept for the reads' tests) */
  requests: FakeYnabRequest[];
  /** the transactions in the budget; a delete removes the row */
  transactions: FakeYnabTransaction[];
  /** the next write lands in the budget, but its answer never comes (the fetch fails as a timeout does); reset after it */
  loseNextResponse: boolean;
  /** while set, every call answers 429, with a Retry-After header when `retryAfterSeconds` is given */
  rateLimited: { retryAfterSeconds?: number } | null;
  /** the next bulk PATCH of transactions answers this status and changes nothing; reset after it */
  failNextBulk: number | null;
}

/** A group of categories: [id, name] or [id, name, balance in milliunits]. */
export function groupOf(id: string, name: string, categories: ([string, string] | [string, string, number])[]): YnabCategoryGroupWire {
  return {
    id,
    name,
    hidden: false,
    deleted: false,
    categories: categories.map(([cid, cname, balance]) => ({
      id: cid,
      category_group_id: id,
      name: cname,
      hidden: false,
      deleted: false,
      ...(balance === undefined ? {} : { balance }),
    })),
  };
}

/** An account; YNAB's type is 'checking' unless given ('savings', 'creditCard', 'mortgage', 'otherAsset', ...). */
export function accountOf(id: string, name: string, type = "checking", onBudget = true): YnabAccountWire {
  return { id, name, type, on_budget: onBudget, closed: false, deleted: false };
}

export function payeeOf(id: string, name: string, transferAccountId?: string): YnabPayeeWire {
  return { id, name, deleted: false, ...(transferAccountId ? { transfer_account_id: transferAccountId } : {}) };
}

/** A fake YNAB that accepts exactly `token`; any other answers 401. */
export function fakeYnab(token: string, budgets: FakeYnabBudget[]): FakeYnab {
  const fake: FakeYnab = {
    budgets,
    knowledge: 100,
    calls: [],
    requests: [],
    transactions: [],
    loseNextResponse: false,
    rateLimited: null,
    failNextBulk: null,
    fetch: async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const headers = new Headers(init?.headers);
      const authorization = headers.get("Authorization");
      const method = (init?.method ?? "GET").toUpperCase();
      fake.calls.push({ path: url.pathname + url.search, authorization });
      const sentBody: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      fake.requests.push({ method, path: url.pathname + url.search, body: sentBody, hasSignal: init?.signal != null });
      const reply = (status: number, body: unknown, extra: Record<string, string> = {}) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...extra } });
      if (authorization !== `Bearer ${token}`) {
        return reply(401, { error: { id: "401", name: "unauthorized", detail: "Unauthorized" } });
      }
      if (fake.rateLimited) {
        const seconds = fake.rateLimited.retryAfterSeconds;
        return reply(429, { error: { id: "429", name: "too_many_requests" } }, seconds === undefined ? {} : { "Retry-After": String(seconds) });
      }
      const path = url.pathname.replace(/^\/v1/, "");
      const tx = /^\/budgets\/([^/]+)\/transactions(?:\/([^/]+))?$/.exec(path);
      if (tx) {
        if (!fake.budgets.some((b) => b.id === decodeURIComponent(tx[1]!))) return reply(404, { error: { id: "404.2", name: "resource_not_found" } });
        const written = (sentBody as { transaction?: Omit<FakeYnabTransaction, "id"> } | undefined)?.transaction;
        const lose = (response: Response): Response => {
          if (!fake.loseNextResponse) return response;
          fake.loseNextResponse = false;
          throw new DOMException("The operation timed out.", "TimeoutError");
        };
        if (method === "POST" && !tx[2] && written) {
          const made: FakeYnabTransaction = { ...written, id: `ynab-tx-${fake.transactions.length + 1}-${fake.requests.length}` };
          // as YNAB does: naming the 'Transfer : <account>' payee makes the transaction a transfer to that account
          const budget = fake.budgets.find((b) => b.id === decodeURIComponent(tx[1]!));
          const transferPayee = written.payee_id ? budget?.payees.find((p) => p.id === written.payee_id && p.name.startsWith("Transfer : ")) : undefined;
          const target = transferPayee ? budget?.accounts.find((a) => a.id === transferPayee.transfer_account_id || `Transfer : ${a.name}` === transferPayee.name) : undefined;
          if (target) {
            made.transfer_account_id = target.id;
            made.payee_name = transferPayee!.name;
          }
          fake.transactions.push(made);
          return lose(reply(201, { data: { transaction_ids: [made.id], transaction: made, server_knowledge: fake.knowledge } }));
        }
        if (method === "PATCH" && !tx[2]) {
          if (fake.failNextBulk !== null) {
            const status = fake.failNextBulk;
            fake.failNextBulk = null;
            return reply(status, { error: { id: String(status), name: "failed" } });
          }
          const changes = (sentBody as { transactions?: (Partial<FakeYnabTransaction> & { id: string })[] } | undefined)?.transactions ?? [];
          if (changes.some((c) => !fake.transactions.some((t) => t.id === c.id))) return reply(400, { error: { id: "400", name: "bad_request" } });
          for (const change of changes) {
            const at = fake.transactions.findIndex((t) => t.id === change.id);
            fake.transactions[at] = { ...fake.transactions[at]!, ...change };
          }
          const done = changes.map((c) => fake.transactions.find((t) => t.id === c.id)!);
          return reply(209, { data: { transaction_ids: done.map((t) => t.id), transactions: done, server_knowledge: fake.knowledge } });
        }
        if (method === "GET" && !tx[2]) {
          const since = url.searchParams.get("since_date") ?? "";
          const unapprovedOnly = url.searchParams.get("type") === "unapproved";
          const rows = fake.transactions.filter((t) => t.date >= since && (!unapprovedOnly || (!t.approved && !t.deleted)));
          return reply(200, { data: { transactions: rows, server_knowledge: fake.knowledge } });
        }
        const at = fake.transactions.findIndex((t) => t.id === tx[2]);
        if (at < 0) return reply(404, { error: { id: "404.2", name: "resource_not_found" } });
        if (method === "PUT" && written) {
          const updated: FakeYnabTransaction = { ...written, id: tx[2]! };
          fake.transactions[at] = updated;
          return lose(reply(200, { data: { transaction: updated, server_knowledge: fake.knowledge } }));
        }
        if (method === "DELETE") {
          const [gone] = fake.transactions.splice(at, 1);
          return lose(reply(200, { data: { transaction: gone, server_knowledge: fake.knowledge } }));
        }
        return reply(400, { error: { id: "400", name: "bad_request" } });
      }
      if (path === "/budgets") {
        return reply(200, { data: { budgets: fake.budgets.map(({ id, name }) => ({ id, name })) } });
      }
      const m = /^\/budgets\/([^/]+)\/(categories|accounts|payees)$/.exec(path);
      const budget = m ? fake.budgets.find((b) => b.id === decodeURIComponent(m[1])) : undefined;
      if (!m || !budget) return reply(404, { error: { id: "404.2", name: "resource_not_found" } });
      if (m[2] === "categories" && method === "POST") {
        const sent = (sentBody as { category?: { name?: string; category_group_id?: string } } | undefined)?.category;
        const group = budget.categoryGroups.find((g) => g.id === sent?.category_group_id);
        if (!sent?.name || !group) return reply(400, { error: { id: "400", name: "bad_request" } });
        const made = { id: `ynab-cat-${budget.categoryGroups.reduce((n, g) => n + g.categories.length, 0) + 1}`, category_group_id: group.id, name: sent.name, hidden: false, deleted: false };
        group.categories.push(made);
        return reply(201, { data: { category: made, server_knowledge: fake.knowledge } });
      }
      const server_knowledge = fake.knowledge;
      if (m[2] === "categories") return reply(200, { data: { category_groups: budget.categoryGroups, server_knowledge } });
      if (m[2] === "accounts") return reply(200, { data: { accounts: budget.accounts, server_knowledge } });
      return reply(200, { data: { payees: budget.payees, server_knowledge } });
    },
  };
  return fake;
}

/**
 * Two of the real doubled charges of 2026-12 (mw-mr4xgrw.69), with their amounts and dates as they were and the payees made up: the
 * bank's own import (an import_id, no memo, Uncategorized, cleared, not approved) and the copy Trade Tracker entered, which carries
 * its marker in the memo and no import_id. Both sit in `accountId`.
 */
export function doubledCharges(accountId = "a1"): { bank: FakeYnabTransaction[]; tracker: FakeYnabTransaction[] } {
  const bank = (id: string, date: string, amount: number, payee: string): FakeYnabTransaction => ({
    id,
    account_id: accountId,
    date,
    amount,
    payee_name: payee,
    category_id: null,
    category_name: "Uncategorized",
    memo: null,
    cleared: "cleared",
    approved: false,
    import_id: `YNAB:${amount}:${date}:1`,
  });
  const tracker = (id: string, date: string, amount: number, payee: string, category: string, marker: string): FakeYnabTransaction => ({
    id,
    account_id: accountId,
    date,
    amount,
    payee_name: payee,
    category_id: category,
    memo: `TT:${marker}`,
    cleared: "uncleared",
    approved: true,
    import_id: null,
  });
  return {
    bank: [bank("bank-cleaners", "2026-12-03", -49_980, "Test Cleaners Bank"), bank("bank-taqueria", "2026-12-03", -25_520, "Test Taqueria Bank")],
    tracker: [
      tracker("tt-cleaners", "2026-12-03", -49_980, "TEST CLEANERS ANYTOWN USA", "c2", "alert-0000000000000001"),
      tracker("tt-taqueria", "2026-12-03", -25_520, "TEST TAQUERIA ANYTOWN USA", "c1", "alert-0000000000000002"),
    ],
  };
}
