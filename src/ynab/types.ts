// What api.ynab.com/v1 answers, as much of it as the app reads (snake_case, as YNAB writes it).

export interface YnabBudgetSummary {
  id: string;
  name: string;
}

export interface YnabCategoryWire {
  id: string;
  category_group_id: string;
  name: string;
  hidden: boolean;
  deleted: boolean;
  /** what is left in the category this month, in milliunits */
  balance?: number;
}

export interface YnabCategoryGroupWire {
  id: string;
  name: string;
  hidden: boolean;
  deleted: boolean;
  categories: YnabCategoryWire[];
}

export interface YnabAccountWire {
  id: string;
  name: string;
  type: string;
  on_budget: boolean;
  closed: boolean;
  deleted: boolean;
}

export interface YnabPayeeWire {
  id: string;
  name: string;
  deleted: boolean;
  /** set on the payee YNAB makes for transfers into an account */
  transfer_account_id?: string | null;
}

/** A list read from YNAB: the rows and the server_knowledge to ask the next delta from. */
export interface YnabDelta<T> {
  rows: T[];
  serverKnowledge: number;
}

/** A transaction as YNAB reads and writes it (snake_case; `amount` in milliunits, negative for an outflow). The app sends no `import_id` (YNAB's own bank import matches what it enters, when it comes after); one it reads has `import_id` when the bank's import put it in. */
export interface YnabTransactionWire {
  id?: string;
  account_id: string;
  date: string;
  amount: number;
  payee_name?: string | null;
  /** the payee by id; a transfer is written by naming YNAB's 'Transfer : <account>' payee, which makes transfer_account_id on the read */
  payee_id?: string | null;
  category_id?: string | null;
  memo?: string | null;
  cleared?: "cleared" | "uncleared" | "reconciled";
  approved?: boolean;
  subtransactions?: { amount: number; category_id?: string | null; memo?: string | null; category_name?: string | null; transfer_account_id?: string | null; deleted?: boolean }[];
  deleted?: boolean;
  /** what YNAB answers on a read, never sent: the bank import's id (null or absent on what the app entered), the category's name ('Uncategorized'), and the account of a transfer */
  import_id?: string | null;
  category_name?: string | null;
  transfer_account_id?: string | null;
  /** the other side of a transfer, the transaction YNAB holds in the other account; null while YNAB has not matched one */
  transfer_transaction_id?: string | null;
}

/** One change in a bulk PATCH of transactions: the id, and the fields to change. */
export interface YnabTransactionPatch {
  id: string;
  category_id?: string | null;
  /** a transfer is made by naming YNAB's 'Transfer : <account>' payee */
  payee_id?: string | null;
  memo?: string | null;
  approved?: boolean;
}
