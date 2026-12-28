import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Dexie from "dexie";
import { MemoryRouter, useRoutes } from "react-router";
import { tapSettings } from "pwa-kit/tap";
import { FactoryProvider } from "@/contexts/factory-context";
import { ThemeProvider } from "@/contexts/theme-context";
import { ToastProvider } from "@/contexts/toast-context";
import { db } from "@/db/database";
import { CheckImageRepository } from "@/db/repositories/check-image-repository";
import { YnabRepository } from "@/db/repositories/ynab-repository";
import { appRoutes } from "@/routes";
import type { PasskeyPort } from "@/services/passkey";
import { setYnabOn } from "@/settings/connections";
import { SortProvider, type SortSeams } from "@/sort/sort-context";
import type { SortChargeAsk } from "@/sort/suggest";
import { holdToRefuse, tryAgain } from "@/test/leaving";
import { createYnabClient } from "@/ynab/api";
import { accountOf, doubledCharges, fakeYnab, groupOf, type FakeYnab, type FakeYnabTransaction } from "@/ynab/fake-ynab";
import type { CheckReader } from "@/ynab/check-read";
import { YNAB_BUSY_KEY, createYnabWriter } from "@/ynab/writer";
import { PayeeRuleRepository, RuleApprovalRepository } from "@/ynab/payee-rules";

// the browser's canvas makes the JPEG; here the picture is kept as it came, and one named "bad.jpg" cannot be used
vi.mock("@/scanner/capture-still", async (original) => ({
  ...(await original<typeof import("@/scanner/capture-still")>()),
  stillFromFile: async (file: Blob) => {
    if (file instanceof File && file.name === "bad.jpg") throw new Error("not a picture");
    return file;
  },
}));

const noWebAuthn: PasskeyPort = {
  isAvailable: () => false,
  create: async () => {
    throw new Error("no WebAuthn");
  },
  getPrfSecret: async () => null,
};

function Routed() {
  return useRoutes(appRoutes);
}

let ynab: FakeYnab;
let n = 0;
const row = (payee: string, categoryId: string | null, date: string, over: Partial<FakeYnabTransaction> = {}): FakeYnabTransaction => ({
  id: `t${++n}`,
  account_id: "a1",
  date,
  amount: -10_000,
  payee_name: payee,
  category_id: categoryId,
  approved: true,
  ...over,
});
const unapproved = (payee: string, categoryId: string | null, date: string, over: Partial<FakeYnabTransaction> = {}) =>
  row(payee, categoryId, date, { approved: false, ...over });

function renderPage(seams: Partial<SortSeams> = {}, path = "/cleanup") {
  const client = createYnabClient("good", ynab.fetch);
  const writer = createYnabWriter({ getClient: async () => client });
  return render(
    <ThemeProvider>
      <FactoryProvider checkLicence={async () => ({ state: "none", checkedAt: "x" })} passkeyPort={noWebAuthn}>
        <SortProvider client={null} writer={writer} ynabClient={async () => client} refreshBalances={async () => {}} suggest={null} approveOnOpen={false} {...seams}>
          <MemoryRouter initialEntries={[path]}>
            <ToastProvider>
              <Routed />
            </ToastProvider>
          </MemoryRouter>
        </SortProvider>
      </FactoryProvider>
    </ThemeProvider>,
  );
}

const patches = () => ynab.requests.filter((r) => r.method === "PATCH");
const groupOfPayee = (name: string) => screen.getByRole("group", { name });

beforeEach(async () => {
  await Promise.all(db.tables.map((table) => table.clear()));
  localStorage.clear();
  localStorage.setItem("tradetracker-theme", "light");
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  tapSettings.ms = 0;
  n = 0;
  ynab = fakeYnab("good", [
    {
      id: "b1",
      name: "Our Budget",
      categoryGroups: [groupOf("gi", "Internal Master Category", [["unc", "Uncategorized"]]), groupOf("g1", "Food", [["c1", "Groceries"], ["c2", "Eating Out"]]), groupOf("g2", "Home", [["c3", "Household"]]), groupOf("g3", "Surprises", [["c4", "Stuff I Forgot to Budget For"]])],
      accounts: [],
      payees: [],
    },
  ]);
  const repo = new YnabRepository();
  await repo.saveConnection({ budgetId: "b1", budgetName: "Our Budget" });
  await repo.applyCategories(
    [groupOf("gi", "Internal Master Category", [["unc", "Uncategorized"]]), groupOf("g1", "Food", [["c1", "Groceries"], ["c2", "Eating Out"]]), groupOf("g2", "Home", [["c3", "Household"]]), groupOf("g3", "Surprises", [["c4", "Stuff I Forgot to Budget For"]])],
    1,
  );
  await setYnabOn(true);
  ynab.transactions.push(
    // history: Trader Joe's is sure (last three all Groceries), Costco is likely (two of three)
    row("Trader Joe's", "c1", "2026-08-01"),
    row("Trader Joe's", "c1", "2026-08-08"),
    row("Trader Joe's", "c1", "2026-08-15"),
    row("Costco", "c1", "2026-08-01"),
    row("Costco", "c1", "2026-08-08"),
    row("Costco", "c3", "2026-08-15"),
    // the unapproved
    unapproved("Trader Joe's", null, "2026-10-01", { id: "tj1", amount: -12_340 }),
    unapproved("Trader Joe's", null, "2026-10-05", { id: "tj2", amount: -30_000 }),
    unapproved("Costco", null, "2026-10-02", { id: "co1" }),
    unapproved("Mystery Shop", null, "2026-10-03", { id: "my1" }),
    unapproved("Shell", "c2", "2026-10-04", { id: "sh1", category_name: "Eating Out" }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem(YNAB_BUSY_KEY);
});

describe("Clean up", () => {
  it("lists the unapproved transactions grouped by payee, with the count, the total and one category for the group", async () => {
    renderPage();
    const tj = await screen.findByRole("group", { name: "Trader Joe's" });
    expect(within(tj).getByText("2 transactions · $42.34")).toBeInTheDocument();
    expect(within(tj).getByLabelText("Category for Trader Joe's")).toHaveValue("c1");
    expect(within(groupOfPayee("Costco")).getByText("1 transaction · $10.00")).toBeInTheDocument();
    // the approved ones are not here
    expect(screen.queryByText(/2026-08/)).not.toBeInTheDocument();
    expect(ynab.requests.some((r) => r.path.includes("type=unapproved"))).toBe(true);
  });

  it("ticks the sure ones and puts them first; the others are unticked, with their confidence shown", async () => {
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    const names = screen.getAllByRole("group").map((g) => g.getAttribute("aria-label"));
    expect(names[0]).toBe("Trader Joe's");

    const tj = groupOfPayee("Trader Joe's");
    expect(within(tj).getByText("Sure")).toBeInTheDocument();
    for (const box of within(tj).getAllByRole("checkbox", { name: /^Approve / })) expect(box).toBeChecked();

    const costco = groupOfPayee("Costco");
    expect(within(costco).getByText("Likely")).toBeInTheDocument();
    expect(within(costco).getByLabelText("Category for Costco")).toHaveValue("c1");
    expect(within(costco).getByRole("checkbox", { name: /^Approve / })).not.toBeChecked();

    const mystery = groupOfPayee("Mystery Shop");
    expect(within(mystery).getByText("Unsure")).toBeInTheDocument();
    expect(within(mystery).getByRole("checkbox", { name: /^Approve / })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Approve 2" })).toBeInTheDocument();
  });

  it("writes only the ticked ones, category and approved, in one bulk PATCH, and nothing before the tap", async () => {
    const user = userEvent.setup();
    renderPage();
    const tj = await screen.findByRole("group", { name: "Trader Joe's" });
    expect(patches()).toHaveLength(0);

    await user.click(within(tj).getByRole("checkbox", { name: /Approve \$30\.00/ }));
    await user.click(screen.getByRole("button", { name: "Approve 1" }));

    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]?.body).toEqual({ transactions: [{ id: "tj1", category_id: "c1", approved: true }] });
    const byId = (id: string) => ynab.transactions.find((t) => t.id === id);
    expect(byId("tj1")).toMatchObject({ approved: true, category_id: "c1" });
    expect(byId("tj2")?.approved).toBe(false);
    expect(byId("co1")?.approved).toBe(false);
    expect(byId("my1")?.approved).toBe(false);
  });

  it("moves to the next page after the write, the unticked ones left behind", async () => {
    const user = userEvent.setup();
    ynab.transactions = ynab.transactions.filter((t) => t.approved);
    for (let i = 1; i <= 25; i++) ynab.transactions.push(unapproved("Trader Joe's", null, `2026-10-${String(i).padStart(2, "0")}`, { id: `x${i}` }));
    renderPage();
    await screen.findByRole("button", { name: "Approve 20" });
    expect(screen.getAllByRole("checkbox", { name: /^Approve \$/ })).toHaveLength(20);
    await user.click(screen.getByRole("button", { name: "Approve 20" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve 5" })).toBeInTheDocument());
    expect(patches()).toHaveLength(1);
    expect((patches()[0]?.body as { transactions: unknown[] }).transactions).toHaveLength(20);
    expect(screen.getAllByRole("checkbox", { name: /^Approve \$/ })).toHaveLength(5);
  });

  const byId = (id: string) => ynab.transactions.find((t) => t.id === id);

  it("shows 'Approved N · Undo' after the page's Approve, and Undo puts each back through restore() as it was", async () => {
    const user = userEvent.setup();
    ynab.transactions.push(unapproved("Shell", "c2", "2026-10-06", { id: "sh2", category_name: "Eating Out" }));
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    // the two Trader Joe's (no category yet, guessed Groceries) and Shell's two (kept as they are) are ticked
    await user.click(within(groupOfPayee("Shell")).getAllByRole("checkbox", { name: /^Approve / })[0]!);
    await user.click(screen.getByRole("button", { name: /^Approve \d/ }));
    expect(await screen.findByText("Approved 3 ·")).toBeInTheDocument();
    expect(byId("tj1")).toMatchObject({ approved: true, category_id: "c1" });
    const written = patches().length;

    await user.click(screen.getByRole("button", { name: "Undo" }));

    await waitFor(() => expect(patches()).toHaveLength(written + 1));
    const put = (patches()[written]?.body as { transactions: { id: string }[] }).transactions;
    expect([...put].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: "sh1", category_id: "c2", approved: false },
      { id: "tj1", category_id: null, approved: false },
      { id: "tj2", category_id: null, approved: false },
    ]);
    expect([byId("tj1"), byId("tj2"), byId("sh1")].map((t) => [t?.approved, t?.category_id])).toEqual([[false, null], [false, null], [false, "c2"]]);
    // they are on the page again, and the notice is gone
    expect(await screen.findByRole("group", { name: "Trader Joe's" })).toBeInTheDocument();
    expect(screen.queryByText(/^Approved 3 ·/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  });

  it("Undo of a page Approve that ticked a split and a transfer does not send a category for them", async () => {
    const user = userEvent.setup();
    ynab.transactions.push(
      unapproved("Costco", null, "2026-10-06", { id: "sp1", amount: -30_000, category_id: "split-cat", subtransactions: [{ amount: -20_000, category_id: "c1" }, { amount: -10_000, category_id: "c3" }] }),
      unapproved("Ally Savings", null, "2026-10-07", { id: "tr1", amount: -50_000, transfer_account_id: "a2" }),
    );
    renderPage();
    const split = await screen.findByRole("group", { name: "Costco" });
    const transfer = screen.getByRole("group", { name: "Ally Savings" });
    for (const card of [split, transfer]) {
      for (const box of within(card).getAllByRole("checkbox", { name: /^Approve / })) if (!(box as HTMLInputElement).checked) await user.click(box);
    }
    await user.click(screen.getByRole("button", { name: /^Approve \d/ }));
    await screen.findByRole("button", { name: "Undo" });
    expect(patches().at(-1)?.body).toMatchObject({ transactions: expect.arrayContaining([{ id: "sp1", approved: true }, { id: "tr1", approved: true }]) });

    await user.click(screen.getByRole("button", { name: "Undo" }));

    await waitFor(() => expect(byId("sp1")?.approved).toBe(false));
    const put = (patches().at(-1)?.body as { transactions: Record<string, unknown>[] }).transactions;
    expect(put.find((t) => t.id === "sp1")).toEqual({ id: "sp1", approved: false });
    expect(put.find((t) => t.id === "tr1")).toEqual({ id: "tr1", approved: false });
    // the split still holds its parts and its category as YNAB had them
    expect(byId("sp1")).toMatchObject({ category_id: "split-cat" });
    expect(byId("sp1")?.subtransactions).toHaveLength(2);
  });

  it("says when the page's Undo could not write, keeps the Undo, and a second tap works", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    await user.click(screen.getByRole("button", { name: "Approve 2" }));
    const undo = await screen.findByRole("button", { name: "Undo" });
    ynab.failNextBulk = 500;
    await user.click(undo);
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not undo/i);
    expect(byId("tj1")?.approved).toBe(true);
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(byId("tj1")?.approved).toBe(false));
    expect(await screen.findByRole("group", { name: "Trader Joe's" })).toBeInTheDocument();
  });

  it("says when a write failed and leaves the page as it was, nothing approved", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    ynab.failNextBulk = 500;
    await user.click(screen.getByRole("button", { name: "Approve 2" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not approve/i);
    // the same transactions, still ticked, still on the page; a second tap works
    const tj = groupOfPayee("Trader Joe's");
    for (const box of within(tj).getAllByRole("checkbox", { name: /^Approve / })) expect(box).toBeChecked();
    expect(ynab.transactions.filter((t) => !t.approved)).toHaveLength(5);
    await user.click(screen.getByRole("button", { name: "Approve 2" }));
    await waitFor(() => expect(ynab.transactions.filter((t) => t.approved && t.id.startsWith("tj"))).toHaveLength(2));
  });

  it("keeps the category a categorized transaction has, and writes a changed one", async () => {
    const user = userEvent.setup();
    renderPage();
    const shell = await screen.findByRole("group", { name: "Shell" });
    const select = within(shell).getByLabelText("Category for Shell");
    expect(select).toHaveValue("c2");
    expect(within(shell).getByRole("checkbox", { name: /^Approve / })).not.toBeChecked();

    await user.click(within(shell).getByRole("checkbox", { name: /^Approve / }));
    await user.click(screen.getByRole("button", { name: "Approve 3" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect((patches()[0]?.body as { transactions: { id: string; category_id?: string }[] }).transactions).toContainEqual({ id: "sh1", category_id: "c2", approved: true });

    // the page is done (the unticked were passed by); going through them again reads YNAB afresh
    await user.click(await screen.findByRole("button", { name: "Go through them again" }));
    // a changed one: Mystery Shop to Household, which ticks it
    const mystery = await screen.findByRole("group", { name: "Mystery Shop" });
    await user.selectOptions(within(mystery).getByLabelText("Category for Mystery Shop"), "c3");
    expect(within(mystery).getByRole("checkbox", { name: /^Approve / })).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Approve 1" }));
    await waitFor(() => expect(patches()).toHaveLength(2));
    expect(patches()[1]?.body).toEqual({ transactions: [{ id: "my1", category_id: "c3", approved: true }] });
  });

  it("changes the category of the whole group, or of one transaction", async () => {
    const user = userEvent.setup();
    renderPage();
    const tj = await screen.findByRole("group", { name: "Trader Joe's" });
    await user.selectOptions(within(tj).getByLabelText("Category for Trader Joe's"), "c2");
    for (const select of within(tj).getAllByLabelText(/^Category for \$/)) expect(select).toHaveValue("c2");
    await user.selectOptions(within(tj).getAllByLabelText(/^Category for \$/)[1]!, "c3");
    expect(within(tj).getByLabelText("Category for Trader Joe's")).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "Approve 2" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]?.body).toEqual({
      transactions: [
        { id: "tj1", category_id: "c2", approved: true },
        { id: "tj2", category_id: "c3", approved: true },
      ],
    });
  });

  it("opens again showing only what is still unapproved", async () => {
    const user = userEvent.setup();
    const first = renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    await user.click(screen.getByRole("button", { name: "Approve 2" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    first.unmount();

    renderPage();
    await screen.findByRole("group", { name: "Costco" });
    expect(screen.queryByRole("group", { name: "Trader Joe's" })).not.toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Mystery Shop" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Shell" })).toBeInTheDocument();
  });

  it("asks the AI for a payee nothing else knows, and marks its category unsure and unticked", async () => {
    const suggest: SortChargeAsk = vi.fn(async () => ({ category: "Eating Out", why: "It sounds like a cafe." }));
    renderPage({ suggest });
    const mystery = await screen.findByRole("group", { name: "Mystery Shop" });
    await waitFor(() => expect(within(mystery).getByLabelText("Category for Mystery Shop")).toHaveValue("c2"));
    expect(within(mystery).getByText("Unsure")).toBeInTheDocument();
    expect(within(mystery).getByRole("checkbox", { name: /^Approve / })).not.toBeChecked();
    // not asked for the ones the history knows
    expect(vi.mocked(suggest).mock.calls.map((c) => c[0].merchant)).toEqual(["Mystery Shop"]);
  });

  it("puts a payee nothing knows in Stuff I Forgot to Budget For, unticked, before and without the AI", async () => {
    renderPage();
    const mystery = await screen.findByRole("group", { name: "Mystery Shop" });
    expect(within(mystery).getByLabelText("Category for Mystery Shop")).toHaveValue("c4");
    expect(within(mystery).getByText("Unsure")).toBeInTheDocument();
    expect(within(mystery).getByRole("checkbox", { name: /^Approve / })).not.toBeChecked();
    expect(within(mystery).getByText(/Stuff I Forgot to Budget For/, { selector: "p" })).toBeInTheDocument();
  });

  it("does not let the AI put a payee new to Groceries or Household there: it stays in Stuff I Forgot to Budget For, unticked, saying so", async () => {
    const suggest: SortChargeAsk = vi.fn(async () => ({ category: "Groceries", why: "A guess: everyday spending." }));
    renderPage({ suggest });
    const mystery = await screen.findByRole("group", { name: "Mystery Shop" });
    await waitFor(() => expect(suggest).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(within(mystery).getByLabelText("Category for Mystery Shop")).toHaveValue("c4");
    expect(within(mystery).getByRole("checkbox", { name: /^Approve / })).not.toBeChecked();
    expect(within(mystery).queryByText(/everyday/i)).not.toBeInTheDocument();
  });

  it("says the pick is his, not the guess, once he chooses another category (the Ring Multi Plan card kept 'Nothing here to go by')", async () => {
    const user = userEvent.setup();
    renderPage();
    const mystery = await screen.findByRole("group", { name: "Mystery Shop" });
    expect(within(mystery).getByText("Nothing here to go by, so Stuff I Forgot to Budget For.")).toBeInTheDocument();
    await user.selectOptions(within(mystery).getByLabelText("Category for Mystery Shop"), "c3");
    expect(within(mystery).getByLabelText("Category for Mystery Shop")).toHaveValue("c3");
    expect(within(mystery).queryByText(/Nothing here to go by/)).not.toBeInTheDocument();
    expect(within(mystery).queryByText(/Stuff I Forgot to Budget For\./)).not.toBeInTheDocument();
    expect(within(mystery).getByText("Your pick.")).toBeInTheDocument();
  });

  it("shows no Unsure or Likely badge on a card once he has picked its category, nor on a transaction he picked in a group", async () => {
    const user = userEvent.setup();
    renderPage();
    const mystery = await screen.findByRole("group", { name: "Mystery Shop" });
    expect(within(mystery).getByText("Unsure")).toBeInTheDocument();
    await user.selectOptions(within(mystery).getByLabelText("Category for Mystery Shop"), "c3");
    expect(within(mystery).queryByText("Unsure")).not.toBeInTheDocument();
    expect(within(mystery).queryByText("Likely")).not.toBeInTheDocument();
    // a card he has not touched keeps its badge
    expect(within(await screen.findByRole("group", { name: "Costco" })).getByText("Likely")).toBeInTheDocument();
    // a group: the badge goes only when every transaction in it is his pick
    const tj = screen.getByRole("group", { name: "Trader Joe's" });
    const before = within(tj).queryAllByText(/^(Sure|Likely|Unsure)$/).length;
    expect(before).toBeGreaterThan(0);
    await user.selectOptions(within(tj).getByLabelText("Category for Trader Joe's"), "c3");
    expect(within(tj).queryAllByText(/^(Sure|Likely|Unsure)$/)).toHaveLength(0);
  });

  it("leaves the guess's words alone when the pick is the guess itself", async () => {
    const user = userEvent.setup();
    renderPage();
    const mystery = await screen.findByRole("group", { name: "Mystery Shop" });
    await user.selectOptions(within(mystery).getByLabelText("Category for Mystery Shop"), "c4");
    expect(within(mystery).getByText("Nothing here to go by, so Stuff I Forgot to Budget For.")).toBeInTheDocument();
    expect(within(mystery).queryByText("Your pick.")).not.toBeInTheDocument();
  });

  it("says the pick is his on a transaction of a group whose own category he changes, and on the whole group", async () => {
    const user = userEvent.setup();
    renderPage();
    const tj = await screen.findByRole("group", { name: "Trader Joe's" });
    await user.selectOptions(within(tj).getAllByLabelText(/^Category for \$/)[0]!, "c2");
    expect(within(tj).getAllByText("Your pick.")).toHaveLength(1);
    await user.selectOptions(within(tj).getByLabelText("Category for Trader Joe's"), "c3");
    expect(within(tj).getAllByText("Your pick.")).toHaveLength(2);
    expect(within(tj).queryByText(/went to/)).not.toBeInTheDocument();
  });

  it("drops 'Already in <category> in YNAB' when he picks a different category for that transaction", async () => {
    const user = userEvent.setup();
    renderPage();
    const shell = await screen.findByRole("group", { name: "Shell" });
    expect(within(shell).getByText("Already in Eating Out in YNAB; only needs approving")).toBeInTheDocument();
    await user.selectOptions(within(shell).getByLabelText("Category for Shell"), "c3");
    expect(within(shell).queryByText(/Already in/)).not.toBeInTheDocument();
    expect(within(shell).getByText("Your pick.")).toBeInTheDocument();
  });

  it("lets the AI answer Household for a payee whose YNAB history has Household before", async () => {
    // Hardware Hank was Household once and Groceries once: no majority, so the AI is asked, and Household is seen there
    ynab.transactions.push(
      row("Hardware Hank", "c3", "2026-08-01"),
      row("Hardware Hank", "c1", "2026-08-08"),
      unapproved("Hardware Hank", null, "2026-10-06", { id: "hh1" }),
    );
    const suggest: SortChargeAsk = vi.fn(async () => ({ category: "Household", why: "Hardware." }));
    renderPage({ suggest });
    const hank = await screen.findByRole("group", { name: "Hardware Hank" });
    await waitFor(() => expect(within(hank).getByLabelText("Category for Hardware Hank")).toHaveValue("c3"));
    expect(within(hank).getByRole("checkbox", { name: /^Approve / })).not.toBeChecked();
    expect(within(hank).getByText("Unsure")).toBeInTheDocument();
  });

  /** Three payees nothing knows (Mystery Shop and two more), and a guesser that answers each after a moment. */
  function threeUnknown(answer: (merchant: string, signal?: AbortSignal) => Promise<{ category: string; why: string }>) {
    ynab.transactions.push(unapproved("Odd Store", null, "2026-10-06"), unapproved("Strange Place", null, "2026-10-07"));
    return vi.fn<SortChargeAsk>((request, signal) => answer(request.merchant, signal));
  }
  /** An answer after a moment, cut when the signal aborts, as the mill's wait is. */
  const later = <T,>(value: T, signal?: AbortSignal, ms = 20) =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => resolve(value), ms);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  const UNKNOWN = ["Mystery Shop", "Odd Store", "Strange Place"];
  const cafe = { category: "Eating Out", why: "It sounds like a cafe." };

  it("gives all of three unknown payees their suggestion, asked one at a time (mw-mr4xgrw.84)", async () => {
    let waiting = 0;
    let most = 0;
    const suggest = threeUnknown(async (_merchant, signal) => {
      most = Math.max(most, ++waiting);
      try {
        return await later(cafe, signal);
      } finally {
        waiting--;
      }
    });
    renderPage({ suggest });
    await screen.findByRole("group", { name: "Mystery Shop" });
    for (const payee of UNKNOWN) await waitFor(() => expect(within(groupOfPayee(payee)).getByLabelText(`Category for ${payee}`)).toHaveValue("c2"));
    // each was sent once: an answer cuts no request, so none goes to the mill twice
    expect(suggest.mock.calls.map((c) => c[0].merchant).sort()).toEqual(UNKNOWN);
    expect(most).toBe(1);
  });

  it("does not ask again, in the same visit, for a payee whose request failed or timed out (mw-mr4xgrw.84)", async () => {
    const asked: string[] = [];
    const suggest = threeUnknown(async (merchant, signal) => {
      asked.push(merchant);
      // the first fails, the second never answers in time, the third answers
      if (asked.length === 1) throw new Error("The factory could not answer this one.");
      return later(cafe, signal, asked.length === 2 ? 10_000 : 20);
    });
    renderPage({ suggest, suggestTimeoutMs: 100 });
    await screen.findByRole("group", { name: "Mystery Shop" });
    await waitFor(() => expect(asked).toHaveLength(3));
    await waitFor(() => expect(within(groupOfPayee(asked[2]!)).getByLabelText(`Category for ${asked[2]}`)).toHaveValue("c2"));
    await new Promise((r) => setTimeout(r, 100));
    expect([...asked].sort()).toEqual(UNKNOWN);
    for (const payee of asked.slice(0, 2)) expect(within(groupOfPayee(payee)).getByLabelText(`Category for ${payee}`)).toHaveValue("c4");
  });

  describe("a suggestion that answers after he has ticked (mw-mr4xgrw.90)", () => {
    /** A guesser that answers only when the test says so. */
    function held() {
      const answers: (() => void)[] = [];
      const suggest = vi.fn<SortChargeAsk>(() => new Promise((resolve) => answers.push(() => resolve(cafe))));
      return { suggest, answer: () => act(async () => answers.forEach((give) => give())) };
    }
    // a late answer rightly ignored brings nothing to the screen, so there is nothing to wait for. It passes only promise steps (no
    // IndexedDB), which answer()'s act has already run; this short wait is only a margin
    const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 30)));

    async function tickThenAnswer(taps: number) {
      const { suggest, answer } = held();
      const user = userEvent.setup();
      renderPage({ suggest });
      const mystery = await screen.findByRole("group", { name: "Mystery Shop" });
      await waitFor(() => expect(suggest).toHaveBeenCalledTimes(1));
      const box = within(mystery).getByRole("checkbox", { name: /^Approve / });
      for (let tap = 0; tap < taps; tap++) await user.click(box);
      await answer();
      await settle();
      expect(within(mystery).getByLabelText("Category for Mystery Shop")).toHaveValue("c4");
      return box;
    }

    it("leaves the category and the tick of a transaction he ticked", async () => {
      expect(await tickThenAnswer(1)).toBeChecked();
    });

    it("does not open a transaction to a suggestion again when he takes the tick off", async () => {
      expect(await tickThenAnswer(2)).not.toBeChecked();
    });

    it("leaves the categories and the ticks of a group he ticked with Tick all", async () => {
      ynab.transactions.push(unapproved("Mystery Shop", null, "2026-10-06"));
      const { suggest, answer } = held();
      const user = userEvent.setup();
      renderPage({ suggest });
      const mystery = await screen.findByRole("group", { name: "Mystery Shop" });
      await waitFor(() => expect(suggest).toHaveBeenCalledTimes(1));
      await user.click(within(mystery).getByRole("checkbox", { name: "Tick all of Mystery Shop" }));
      await answer();
      await settle();
      expect(within(mystery).getByLabelText("Category for Mystery Shop")).toHaveValue("c4");
      for (const box of within(mystery).getAllByRole("checkbox", { name: /^Approve / })) expect(box).toBeChecked();
    });
  });

  describe("a change to a card while it is being sent (mw-mr4xgrw.98)", () => {
    // a write a failed test left held would keep the writer busy for the tests after it
    let release = () => {};
    afterEach(() => release());

    /** Holds every write to YNAB until the test lets it go; asked for before renderPage, which takes the fetch. */
    function heldWrites() {
      const real = ynab.fetch;
      const gate = new Promise<void>((resolve) => (release = resolve));
      ynab.fetch = async (input, init) => {
        if (init?.method && init.method !== "GET") await gate;
        return real(input, init);
      };
      return () => act(async () => release());
    }

    it("takes no category or tick on the cards while Approve is being sent", async () => {
      const user = userEvent.setup();
      const release = heldWrites();
      renderPage();
      const tj = await screen.findByRole("group", { name: "Trader Joe's" });
      await user.click(screen.getByRole("button", { name: "Approve 2" }));
      await screen.findByRole("button", { name: "Approving…" });

      // his pick on a card being sent is refused, not taken and then lost with the card
      const group = within(tj).getByLabelText("Category for Trader Joe's");
      await user.selectOptions(group, "c2");
      expect(group).toHaveValue("c1");
      expect(group).toBeDisabled();
      for (const select of within(tj).getAllByLabelText(/^Category for \$/)) expect(select).toBeDisabled();
      for (const box of within(tj).getAllByRole("checkbox")) {
        await user.click(box);
        expect(box).toBeChecked();
        expect(box).toBeDisabled();
      }
      expect(within(groupOfPayee("Costco")).getByLabelText("Category for Costco")).toBeDisabled();

      await release();
      await waitFor(() => expect(screen.queryByRole("group", { name: "Trader Joe's" })).not.toBeInTheDocument());
      expect(patches()[0]?.body).toEqual({
        transactions: [
          { id: "tj1", category_id: "c1", approved: true },
          { id: "tj2", category_id: "c1", approved: true },
        ],
      });
    });

    it("takes his changes again when the write fails", async () => {
      const user = userEvent.setup();
      const release = heldWrites();
      renderPage();
      const tj = await screen.findByRole("group", { name: "Trader Joe's" });
      ynab.failNextBulk = 500;
      await user.click(screen.getByRole("button", { name: "Approve 2" }));
      await screen.findByRole("button", { name: "Approving…" });
      await release();
      await screen.findByRole("alert");
      await user.selectOptions(within(tj).getByLabelText("Category for Trader Joe's"), "c2");
      expect(within(tj).getByLabelText("Category for Trader Joe's")).toHaveValue("c2");
      for (const box of within(tj).getAllByRole("checkbox")) expect(box).toBeEnabled();
    });

    it("takes no category or tick while Always is being sent", async () => {
      const user = userEvent.setup();
      const release = heldWrites();
      renderPage();
      const tj = await screen.findByRole("group", { name: "Trader Joe's" });
      await user.click(within(tj).getByRole("button", { name: "Always Groceries" }));
      await screen.findByRole("button", { name: "Approving…" });
      expect(within(tj).getByLabelText("Category for Trader Joe's")).toBeDisabled();
      for (const box of within(tj).getAllByRole("checkbox")) expect(box).toBeDisabled();
      await release();
      await waitFor(() => expect(screen.queryByRole("group", { name: "Trader Joe's" })).not.toBeInTheDocument());
    });

    it("takes no category or tick while a Drop is being sent", async () => {
      const user = userEvent.setup();
      const release = heldWrites();
      renderPage();
      await screen.findByRole("group", { name: "Trader Joe's" });
      await user.click(within(groupOfPayee("Costco")).getByRole("button", { name: /^Drop / }));
      await user.click(await screen.findByRole("button", { name: "Drop" }));
      await screen.findByRole("button", { name: "Approving…" });
      const costco = groupOfPayee("Costco");
      expect(within(costco).getByLabelText("Category for Costco")).toBeDisabled();
      expect(within(costco).getByRole("checkbox", { name: /^Approve / })).toBeDisabled();
      await release();
      await waitFor(() => expect(screen.queryByRole("group", { name: "Costco" })).not.toBeInTheDocument());
    });
  });

  it("says there is nothing to clean when nothing is unapproved", async () => {
    ynab.transactions = ynab.transactions.filter((t) => t.approved);
    renderPage();
    expect(await screen.findByText("Nothing is waiting to be approved.")).toBeInTheDocument();
  });

  it("is reached from a Clean up link on Home while the connection is On", async () => {
    renderPage({}, "/");
    expect(await screen.findByRole("link", { name: "Clean up" })).toHaveAttribute("href", "/cleanup");
  });
});

describe("Clean up: Always", () => {
  const ruleOf = (key: string) => db.ynabPayeeRules.get(key);
  const byId = (id: string) => ynab.transactions.find((t) => t.id === id);

  it("approves every unapproved transaction of the payee into the card's category in one PATCH, saves a rule, and the card goes", async () => {
    const user = userEvent.setup();
    renderPage();
    const tj = await screen.findByRole("group", { name: "Trader Joe's" });
    expect(screen.getByText(/of 5, oldest first/)).toBeInTheDocument();
    await user.click(within(tj).getByRole("button", { name: "Always Groceries" }));

    await waitFor(() => expect(screen.queryByRole("group", { name: "Trader Joe's" })).not.toBeInTheDocument());
    expect(patches()).toHaveLength(1);
    expect(patches()[0]?.body).toEqual({
      transactions: [
        { id: "tj1", category_id: "c1", approved: true },
        { id: "tj2", category_id: "c1", approved: true },
      ],
    });
    expect(byId("co1")?.approved).toBe(false);
    expect(await ruleOf("trader joe's")).toMatchObject({ budgetId: "b1", payee: "Trader Joe's", categoryId: "c1", approved: 2 });
    expect(screen.getByText(/of 3, oldest first/)).toBeInTheDocument();
  });

  it("reaches the payee's transactions on every page, not just this one", async () => {
    const user = userEvent.setup();
    ynab.transactions = ynab.transactions.filter((t) => t.approved);
    for (let i = 1; i <= 25; i++) ynab.transactions.push(unapproved("Chewy", null, `2026-09-${String(i).padStart(2, "0")}`, { id: `ch${i}` }));
    ynab.transactions.push(unapproved("Shell", "c2", "2026-10-04", { id: "sh1", category_name: "Eating Out" }));
    renderPage();
    const chewy = await screen.findByRole("group", { name: "Chewy" });
    expect(within(chewy).getAllByRole("checkbox", { name: /^Approve \$/ })).toHaveLength(20);
    await user.click(within(chewy).getByRole("button", { name: "Always Stuff I Forgot to Budget For" }));

    await waitFor(() => expect(screen.queryByRole("group", { name: "Chewy" })).not.toBeInTheDocument());
    expect(patches()).toHaveLength(1);
    expect((patches()[0]?.body as { transactions: unknown[] }).transactions).toHaveLength(25);
    expect(ynab.transactions.filter((t) => t.id.startsWith("ch") && t.approved && t.category_id === "c4")).toHaveLength(25);
    expect((await ruleOf("chewy"))?.approved).toBe(25);
    expect(await screen.findByRole("group", { name: "Shell" })).toBeInTheDocument();
  });

  it("leaves a payee's split and transfer alone and listed", async () => {
    const user = userEvent.setup();
    ynab.transactions.push(
      unapproved("Trader Joe's", null, "2026-10-06", { id: "tjs", subtransactions: [{ amount: -5_000, category_id: "c1" }, { amount: -5_000, category_id: "c2" }] }),
      unapproved("Trader Joe's", null, "2026-10-07", { id: "tjt", transfer_account_id: "a2" }),
    );
    renderPage();
    const tj = await screen.findByRole("group", { name: "Trader Joe's" });
    await user.click(within(tj).getByRole("button", { name: "Always Groceries" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect((patches()[0]?.body as { transactions: { id: string }[] }).transactions.map((t) => t.id)).toEqual(["tj1", "tj2"]);
    // the card is redrawn with only the split and the transfer on it
    await waitFor(() => expect(within(screen.getByRole("group", { name: "Trader Joe's" })).queryByRole("button", { name: /^Always/ })).not.toBeInTheDocument());
    const left = screen.getByRole("group", { name: "Trader Joe's" });
    expect(within(left).getByText("Split")).toBeInTheDocument();
    expect(within(left).getByText("Transfer")).toBeInTheDocument();
  });

  it("says so when the write fails, saves no rule, and a second tap works", async () => {
    const user = userEvent.setup();
    renderPage();
    const tj = await screen.findByRole("group", { name: "Trader Joe's" });
    ynab.failNextBulk = 500;
    await user.click(within(tj).getByRole("button", { name: "Always Groceries" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not approve/i);
    expect(await db.ynabPayeeRules.count()).toBe(0);
    expect(screen.getByRole("group", { name: "Trader Joe's" })).toBeInTheDocument();
    expect(byId("tj1")?.approved).toBe(false);

    await user.click(within(screen.getByRole("group", { name: "Trader Joe's" })).getByRole("button", { name: "Always Groceries" }));
    await waitFor(() => expect(byId("tj1")?.approved).toBe(true));
    expect(await ruleOf("trader joe's")).toMatchObject({ approved: 2 });
  });

  it("shows 'Approved N from <payee> as <category> · Undo', and Undo puts them back as they were and drops the rule", async () => {
    const user = userEvent.setup();
    ynab.transactions.push(unapproved("Trader Joe's", "c2", "2026-10-06", { id: "tj3", category_name: "Eating Out" }));
    renderPage();
    const tj = await screen.findByRole("group", { name: "Trader Joe's" });
    // the three differ, so the card has no one category to be 'Always' until he chooses it
    expect(within(tj).queryByRole("button", { name: /^Always/ })).not.toBeInTheDocument();
    await user.selectOptions(within(tj).getByLabelText("Category for Trader Joe's"), "c1");
    await user.click(within(tj).getByRole("button", { name: "Always Groceries" }));
    expect(await screen.findByText("Approved 3 from Trader Joe's as Groceries ·")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Undo" }));

    await waitFor(() => expect(screen.getByRole("group", { name: "Trader Joe's" })).toBeInTheDocument());
    expect(patches()).toHaveLength(2);
    expect(patches()[1]?.body).toEqual({
      transactions: [
        { id: "tj1", category_id: null, approved: false },
        { id: "tj2", category_id: null, approved: false },
        { id: "tj3", category_id: "c2", approved: false },
      ],
    });
    expect([byId("tj1"), byId("tj2"), byId("tj3")].map((t) => [t?.approved, t?.category_id])).toEqual([[false, null], [false, null], [false, "c2"]]);
    expect(await db.ynabPayeeRules.count()).toBe(0);
    expect(screen.queryByText(/^Approved 3 from/)).not.toBeInTheDocument();
  });

  it("takes the Undo away after 10 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
    try {
      renderPage();
      const tj = await screen.findByRole("group", { name: "Trader Joe's" });
      within(tj).getByRole("button", { name: "Always Groceries" }).click();
      expect(await screen.findByRole("button", { name: "Undo" })).toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(9_000);
      expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(1_500);
      await waitFor(() => expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument());
      expect(await db.ynabPayeeRules.count()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("approves a standing rule's new transactions on opening, so they are never listed; a split stays", async () => {
    await db.ynabPayeeRules.put({ key: "shell", budgetId: "b1", payee: "Shell", categoryId: "c2", createdAt: 1, approved: 4 });
    ynab.transactions.push(unapproved("Shell", null, "2026-10-08", { id: "sh2" }), unapproved("Shell", null, "2026-10-09", { id: "sh3", subtransactions: [{ amount: -5_000, category_id: "c1" }, { amount: -5_000, category_id: "c2" }] }));
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    expect(patches()).toHaveLength(1);
    expect((patches()[0]?.body as { transactions: unknown[] }).transactions).toEqual([
      { id: "sh1", category_id: "c2", approved: true },
      { id: "sh2", category_id: "c2", approved: true },
    ]);
    const shell = screen.getByRole("group", { name: "Shell" });
    expect(within(shell).getByText("Split")).toBeInTheDocument();
    expect(within(shell).getAllByRole("checkbox", { name: /^Approve / })).toHaveLength(1);
    expect((await ruleOf("shell"))?.approved).toBe(6);
  });

  it("approves a standing rule's transactions when the app opens, without Clean up being opened", async () => {
    await db.ynabPayeeRules.put({ key: "shell", budgetId: "b1", payee: "Shell", categoryId: "c2", createdAt: 1, approved: 0 });
    renderPage({ approveOnOpen: true }, "/settings");
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(byId("sh1")).toMatchObject({ approved: true, category_id: "c2" });
    await waitFor(async () => expect((await ruleOf("shell"))?.approved).toBe(1));
  });

  it("says a rule's write failed, still lists those transactions, and writes them once on the next load", async () => {
    await db.ynabPayeeRules.put({ key: "shell", budgetId: "b1", payee: "Shell", categoryId: "c2", createdAt: 1, approved: 0 });
    ynab.failNextBulk = 500;
    const { unmount } = renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent(/payee rules/i);
    expect(screen.getByRole("group", { name: "Shell" })).toBeInTheDocument();
    expect(byId("sh1")?.approved).toBe(false);
    expect((await ruleOf("shell"))?.approved).toBe(0);

    unmount();
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    await waitFor(() => expect(byId("sh1")?.approved).toBe(true));
    expect(screen.queryByRole("group", { name: "Shell" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(patches()).toHaveLength(2);
    expect((await ruleOf("shell"))?.approved).toBe(1);
  });

  it("lists the payee rules with their payee, category and how many they approved; Remove stops them and changes nothing written", async () => {
    const user = userEvent.setup();
    const { unmount } = renderPage();
    const tj = await screen.findByRole("group", { name: "Trader Joe's" });
    await user.click(within(tj).getByRole("button", { name: "Always Groceries" }));
    await waitFor(() => expect(patches()).toHaveLength(1));

    await user.click(screen.getByRole("button", { name: "Payee rules" }));
    const list = await screen.findByRole("list", { name: "Payee rules" });
    const item = within(list).getByRole("listitem");
    expect(item).toHaveTextContent("Trader Joe's");
    expect(item).toHaveTextContent("Groceries");
    expect(item).toHaveTextContent("Approved 2");
    await user.click(within(item).getByRole("button", { name: "Remove" }));
    expect(await screen.findByText("Also put back the 2 it approved?")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Just remove" }));
    await waitFor(() => expect(db.ynabPayeeRules.count()).resolves.toBe(0));
    expect(await screen.findByText("No payee rules yet.")).toBeInTheDocument();
    expect(patches()).toHaveLength(1);
    expect(byId("tj1")).toMatchObject({ approved: true, category_id: "c1" });

    // a new one of that payee is now left for him
    unmount();
    ynab.transactions.push(unapproved("Trader Joe's", null, "2026-10-09", { id: "tj9" }));
    renderPage();
    expect(await screen.findByRole("group", { name: "Trader Joe's" })).toBeInTheDocument();
    expect(patches()).toHaveLength(1);
  });

  it("Remove asks 'Also put back the 2 it approved?'; Yes puts both back unapproved in the category they had, in one PATCH, and the rule goes", async () => {
    const user = userEvent.setup();
    renderPage();
    const tj = await screen.findByRole("group", { name: "Trader Joe's" });
    await user.click(within(tj).getByRole("button", { name: "Always Groceries" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    // the ten seconds of the Undo are long gone: the put-back does not depend on them
    await user.click(screen.getByRole("button", { name: "Payee rules" }));
    const item = within(await screen.findByRole("list", { name: "Payee rules" })).getByRole("listitem");
    await user.click(within(item).getByRole("button", { name: "Remove" }));
    expect(await screen.findByText("Also put back the 2 it approved?")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Yes" }));
    await waitFor(() => expect(db.ynabPayeeRules.count()).resolves.toBe(0));
    expect(patches()).toHaveLength(2);
    expect(byId("tj1")).toMatchObject({ approved: false, category_id: null });
    expect(byId("tj2")).toMatchObject({ approved: false, category_id: null });
    expect(await screen.findByText("No payee rules yet.")).toBeInTheDocument();
  });

  it("a rule made before the restores were kept removes at once when it approved nothing", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    await db.ynabPayeeRules.put({ key: "shell", budgetId: "b1", payee: "Shell", categoryId: "c2", createdAt: 5, approved: 4 });
    await user.click(screen.getByRole("button", { name: "Payee rules" }));
    const list = await screen.findByRole("list", { name: "Payee rules" });
    await user.click(within(within(list).getByRole("listitem")).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(db.ynabPayeeRules.count()).resolves.toBe(0));
    expect(screen.queryByText(/Also put back/)).not.toBeInTheDocument();
    expect(patches()).toHaveLength(0);
  });

  it("Remove on a payee rule can be taken back with Undo, and the rule comes back as it was", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    await db.ynabPayeeRules.put({ key: "shell", budgetId: "b1", payee: "Shell", categoryId: "c2", createdAt: 5, approved: 4 });

    await user.click(screen.getByRole("button", { name: "Payee rules" }));
    const list = await screen.findByRole("list", { name: "Payee rules" });
    await user.click(within(within(list).getByRole("listitem")).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(db.ynabPayeeRules.count()).resolves.toBe(0));
    expect(await screen.findByText("No payee rules yet.")).toBeInTheDocument();
    expect(screen.getByText("The rule for Shell was removed.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(await ruleOf("shell")).toEqual({ key: "shell", budgetId: "b1", payee: "Shell", categoryId: "c2", createdAt: 5, approved: 4 });
    expect(await screen.findByRole("list", { name: "Payee rules" })).toHaveTextContent("Shell");
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  });

  describe("the phone refuses a write (mw-mr4xgrw.132)", () => {
    afterEach(() => vi.restoreAllMocks());

    const shell = { key: "shell", budgetId: "b1", payee: "Shell", categoryId: "c2", createdAt: 5, approved: 4 };
    const full = () => new Error("QuotaExceededError");

    async function removeShell(user: ReturnType<typeof userEvent.setup>) {
      renderPage();
      await screen.findByRole("group", { name: "Trader Joe's" });
      await db.ynabPayeeRules.put(shell);
      await user.click(screen.getByRole("button", { name: "Payee rules" }));
      const list = await screen.findByRole("list", { name: "Payee rules" });
      await user.click(within(list).getByRole("button", { name: "Remove" }));
    }

    it("says so when the rule undo is refused, keeps the Undo, and a second tap puts the rule back", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const user = userEvent.setup();
      await removeShell(user);
      const undo = await screen.findByRole("button", { name: "Undo" });
      vi.spyOn(PayeeRuleRepository.prototype, "put").mockRejectedValueOnce(full());

      await user.click(undo);
      expect(await screen.findByRole("alert")).toHaveTextContent("Not put back. Please try again.");
      expect(screen.getByText("The rule for Shell was removed.")).toBeInTheDocument();
      expect(await db.ynabPayeeRules.count()).toBe(0);

      await user.click(screen.getByRole("button", { name: "Undo" }));
      await waitFor(async () => expect(await ruleOf("shell")).toEqual(shell));
      expect(screen.queryByText("Not put back. Please try again.")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    });

    it("clears the refused Undo's words when another rule is removed", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const user = userEvent.setup();
      await removeShell(user);
      vi.spyOn(PayeeRuleRepository.prototype, "put").mockRejectedValueOnce(full());
      await user.click(await screen.findByRole("button", { name: "Undo" }));
      expect(await screen.findByText("Not put back. Please try again.")).toBeInTheDocument();

      await db.ynabPayeeRules.put({ ...shell, key: "costco", payee: "Costco" });
      await user.click(await screen.findByRole("button", { name: "Remove" }));
      expect(await screen.findByText("The rule for Costco was removed.")).toBeInTheDocument();
      expect(screen.queryByText("Not put back. Please try again.")).not.toBeInTheDocument();
    });
  });
});

describe("Clean up: the Checks pile (his words, 2026-11-12)", () => {
  const jpeg = () => new File([new Uint8Array([1, 2, 3])], "check.jpg", { type: "image/jpeg" });
  const checks = () =>
    ynab.transactions.push(
      unapproved("CHECK 1089 *8368", null, "2026-01-22", { id: "ck1", amount: -15_000 }),
      unapproved("CHECK 1090 *8368", null, "2026-01-23", { id: "ck2", amount: -40_000 }),
    );
  const diner: CheckReader = async () => ({ payTo: "Joe's Diner", memo: "lunch", category: "Eating Out", confidence: "high", why: "A diner." });
  const writes = () => ynab.requests.filter((r) => r.method !== "GET");

  beforeEach(() => {
    Object.assign(URL, { createObjectURL: vi.fn(() => "blob:check"), revokeObjectURL: vi.fn() });
  });

  it("lists each check after every other card under a Checks heading, with its number, date and amount", async () => {
    checks();
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    const names = screen.getAllByRole("group").filter((g) => g.tagName === "SECTION").map((g) => g.getAttribute("aria-label"));
    expect(names).toEqual(["Trader Joe's", "Costco", "Mystery Shop", "Shell", "CHECK 1089 *8368", "CHECK 1090 *8368"]);
    const heading = screen.getByRole("heading", { name: "Checks" });
    expect(heading.compareDocumentPosition(groupOfPayee("Shell")) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(heading.compareDocumentPosition(groupOfPayee("CHECK 1089 *8368")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(groupOfPayee("CHECK 1089 *8368")).toHaveTextContent("$15.00");
    expect(groupOfPayee("CHECK 1089 *8368")).toHaveTextContent("2026-01-22");
    expect(groupOfPayee("CHECK 1090 *8368")).toHaveTextContent("$40.00");
    // a check is not a payee to learn: no Always, no AI asked of the payee text, unsure and unticked
    expect(within(groupOfPayee("CHECK 1089 *8368")).queryByRole("button", { name: /^Always/ })).not.toBeInTheDocument();
    expect(within(groupOfPayee("CHECK 1089 *8368")).getByText("Unsure")).toBeInTheDocument();
    expect(within(groupOfPayee("CHECK 1089 *8368")).getByRole("checkbox", { name: /^Approve / })).not.toBeChecked();
  });

  it("shows no Unsure badge on a check once he has picked its category", async () => {
    checks();
    const user = userEvent.setup();
    renderPage();
    const card = await screen.findByRole("group", { name: "CHECK 1089 *8368" });
    expect(within(card).getByText("Unsure")).toBeInTheDocument();
    await user.selectOptions(within(card).getByLabelText("Category for CHECK 1089 *8368"), "c3");
    expect(within(card).queryByText("Unsure")).not.toBeInTheDocument();
    expect(within(card).queryByText("Likely")).not.toBeInTheDocument();
  });

  it("has no Checks heading when no check is waiting", async () => {
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    expect(screen.queryByRole("heading", { name: "Checks" })).not.toBeInTheDocument();
  });

  it("keeps an image he adds on the device, shows it as a thumbnail that opens full size, and sends nothing to YNAB", async () => {
    checks();
    const user = userEvent.setup();
    renderPage({ readCheck: null });
    const card = await screen.findByRole("group", { name: "CHECK 1089 *8368" });
    expect(within(card).getByRole("button", { name: "Add check image" })).toBeInTheDocument();
    await user.upload(within(card).getByTestId("check-file-input"), jpeg());

    const thumb = await within(card).findByRole("img", { name: "Image of check 1089" });
    expect(thumb).toHaveAttribute("src", "blob:check");
    const kept = await db.checkImages.get("ck1");
    expect(kept?.image).toBeDefined();
    expect(kept?.addedAt).toBeGreaterThan(0);
    expect(await db.checkImages.get("ck2")).toBeUndefined();
    expect(writes()).toHaveLength(0);

    await user.click(within(card).getByRole("button", { name: "Open the image of check 1089 full size" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("img", { name: "Check 1089, full size" })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("takes an image pasted on the card", async () => {
    checks();
    renderPage({ readCheck: null });
    const card = await screen.findByRole("group", { name: "CHECK 1090 *8368" });
    fireEvent.paste(card, { clipboardData: { files: [jpeg()], items: [] } });
    expect(await within(card).findByRole("img", { name: "Image of check 1090" })).toBeInTheDocument();
    expect(await db.checkImages.get("ck2")).toBeDefined();
  });

  it("reads the image for the payee and memo, suggests the category from them with its why, and writes nothing until Approve", async () => {
    checks();
    const user = userEvent.setup();
    const readCheck = vi.fn(diner);
    renderPage({ readCheck });
    const card = await screen.findByRole("group", { name: "CHECK 1089 *8368" });
    await user.upload(within(card).getByTestId("check-file-input"), jpeg());

    await waitFor(() => expect(within(card).getByLabelText("Category for CHECK 1089 *8368")).toHaveValue("c2"));
    expect(readCheck).toHaveBeenCalledTimes(1);
    const [request, photo] = readCheck.mock.calls[0]!;
    expect(request).toMatchObject({ check: "CHECK 1089 *8368", date: "2026-01-22", amount: 15 });
    expect(request.categories.map((c) => c.name)).toContain("Eating Out");
    expect(request.categories.map((c) => c.name)).not.toContain("Uncategorized");
    expect(photo).toBeInstanceOf(Blob);
    expect(card).toHaveTextContent("Joe's Diner");
    expect(card).toHaveTextContent("lunch");
    expect(within(card).getByText("Likely")).toBeInTheDocument();
    expect(writes()).toHaveLength(0);

    // the read is kept with the image: opening again asks nothing more
    expect((await db.checkImages.get("ck1"))?.read).toMatchObject({ payTo: "Joe's Diner", category: "Eating Out" });
  });

  it("writes the payee read into the YNAB memo on Approve, and the payee text is left as YNAB has it", async () => {
    checks();
    const user = userEvent.setup();
    renderPage({ readCheck: diner });
    const card = await screen.findByRole("group", { name: "CHECK 1089 *8368" });
    await user.upload(within(card).getByTestId("check-file-input"), jpeg());
    await waitFor(() => expect(within(card).getByLabelText("Category for CHECK 1089 *8368")).toHaveValue("c2"));

    await user.click(within(card).getByRole("checkbox", { name: /^Approve / }));
    await user.click(screen.getByRole("button", { name: "Approve 3" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    const sent = (patches()[0]?.body as { transactions: Record<string, unknown>[] }).transactions;
    expect(sent).toContainEqual({ id: "ck1", category_id: "c2", memo: "Paid to Joe's Diner (lunch)", approved: true });
    expect(ynab.transactions.find((t) => t.id === "ck1")).toMatchObject({ payee_name: "CHECK 1089 *8368", approved: true });
    // an image never goes to YNAB, and a check with no read has no memo written
    expect(JSON.stringify(patches()[0]?.body)).not.toContain("blob");
    expect(sent.find((t) => t.id === "tj1")).not.toHaveProperty("memo");
  });

  it("Undo of the page's Approve puts back the memo the Approve wrote, and leaves a memo it did not write alone", async () => {
    ynab.transactions.push(
      unapproved("CHECK 1089 *8368", null, "2026-01-22", { id: "ck1", amount: -15_000, memo: "from the bank" }),
      unapproved("CHECK 1090 *8368", null, "2026-01-23", { id: "ck2", amount: -40_000 }),
    );
    const user = userEvent.setup();
    renderPage({ readCheck: diner });
    const card = await screen.findByRole("group", { name: "CHECK 1089 *8368" });
    await user.upload(within(card).getByTestId("check-file-input"), jpeg());
    await waitFor(() => expect(within(card).getByLabelText("Category for CHECK 1089 *8368")).toHaveValue("c2"));
    await user.click(within(card).getByRole("checkbox", { name: /^Approve / }));
    await user.click(screen.getByRole("button", { name: "Approve 3" }));
    await screen.findByRole("button", { name: "Undo" });
    expect(ynab.transactions.find((t) => t.id === "ck1")?.memo).toBe("from the bank · Paid to Joe's Diner (lunch)");

    await user.click(screen.getByRole("button", { name: "Undo" }));

    await waitFor(() => expect(ynab.transactions.find((t) => t.id === "ck1")?.approved).toBe(false));
    expect(ynab.transactions.find((t) => t.id === "ck1")).toMatchObject({ memo: "from the bank", category_id: null });
    // a transaction whose memo the Approve did not touch is put back without a memo in the request
    const put = (patches().at(-1)?.body as { transactions: Record<string, unknown>[] }).transactions;
    expect(put.find((t) => t.id === "ck1")).toEqual({ id: "ck1", category_id: null, memo: "from the bank", approved: false });
    expect(put.find((t) => t.id === "tj1")).not.toHaveProperty("memo");
  });

  it("shows the kept image and its read when Clean up is opened again, and asks the mill nothing", async () => {
    checks();
    const user = userEvent.setup();
    const first = renderPage({ readCheck: diner });
    const card = await screen.findByRole("group", { name: "CHECK 1089 *8368" });
    await user.upload(within(card).getByTestId("check-file-input"), jpeg());
    await waitFor(() => expect(within(card).getByLabelText("Category for CHECK 1089 *8368")).toHaveValue("c2"));
    first.unmount();

    const readCheck = vi.fn(diner);
    renderPage({ readCheck });
    const again = await screen.findByRole("group", { name: "CHECK 1089 *8368" });
    expect(await within(again).findByRole("img", { name: "Image of check 1089" })).toBeInTheDocument();
    expect(within(again).getByLabelText("Category for CHECK 1089 *8368")).toHaveValue("c2");
    expect(again).toHaveTextContent("Joe's Diner");
    expect(readCheck).not.toHaveBeenCalled();
    // the other check has none
    expect(within(groupOfPayee("CHECK 1090 *8368")).queryByRole("img")).not.toBeInTheDocument();
  });

  it("keeps the image and says so when the read fails, leaving the category as it was", async () => {
    checks();
    const user = userEvent.setup();
    renderPage({
      readCheck: async () => {
        throw new Error("The factory could not answer this one.");
      },
    });
    const card = await screen.findByRole("group", { name: "CHECK 1089 *8368" });
    await user.upload(within(card).getByTestId("check-file-input"), jpeg());
    expect(await within(card).findByText(/could not be read/i)).toBeInTheDocument();
    expect(await within(card).findByRole("img", { name: "Image of check 1089" })).toBeInTheDocument();
    expect(within(card).getByLabelText("Category for CHECK 1089 *8368")).toHaveValue("c4");
    expect((await db.checkImages.get("ck1"))?.read).toBeUndefined();
  });

  it("asks 'Replace the check image?' before a second image replaces the first: Keep leaves it, Replace keeps the old one undoable on the card", async () => {
    checks();
    const user = userEvent.setup();
    renderPage({ readCheck: null });
    const card = await screen.findByRole("group", { name: "CHECK 1089 *8368" });
    await user.upload(within(card).getByTestId("check-file-input"), jpeg());
    await within(card).findByRole("img", { name: "Image of check 1089" });
    const first = await db.checkImages.get("ck1");
    expect(within(card).queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();

    // Keep: nothing changes
    await user.upload(within(card).getByTestId("check-file-input"), new File([new Uint8Array([9, 9])], "second.jpg", { type: "image/jpeg" }));
    expect(await screen.findByText("Replace the check image?")).toBeInTheDocument();
    expect((await db.checkImages.get("ck1"))?.addedAt).toBe(first?.addedAt);
    await user.click(screen.getByRole("button", { name: "Keep" }));
    expect(screen.queryByText("Replace the check image?")).not.toBeInTheDocument();
    expect((await db.checkImages.get("ck1"))?.addedAt).toBe(first?.addedAt);
    expect(within(card).queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();

    // Replace: the new one is kept and Undo brings the first back
    await new Promise((r) => setTimeout(r, 5));
    await user.upload(within(card).getByTestId("check-file-input"), new File([new Uint8Array([9, 9])], "second.jpg", { type: "image/jpeg" }));
    await user.click(await screen.findByRole("button", { name: "Replace" }));
    await waitFor(async () => expect((await db.checkImages.get("ck1"))?.addedAt).not.toBe(first?.addedAt));
    await user.click(await within(card).findByRole("button", { name: "Undo" }));
    await waitFor(async () => expect((await db.checkImages.get("ck1"))?.addedAt).toBe(first?.addedAt));
    expect(within(card).queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    expect(await within(card).findByRole("img", { name: "Image of check 1089" })).toBeInTheDocument();
  });

  it("takes no category, tick or image on a check card while Approve is being sent (mw-mr4xgrw.98)", async () => {
    checks();
    const user = userEvent.setup();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const real = ynab.fetch;
    ynab.fetch = async (input, init) => {
      if (init?.method === "PATCH") await gate;
      return real(input, init);
    };
    const readCheck = vi.fn(diner);
    renderPage({ readCheck: null });
    const card = await screen.findByRole("group", { name: "CHECK 1089 *8368" });
    await user.upload(within(card).getByTestId("check-file-input"), jpeg());
    await within(card).findByRole("img", { name: "Image of check 1089" });
    await user.upload(within(card).getByTestId("check-file-input"), jpeg());
    await user.click(await screen.findByRole("button", { name: "Replace" }));
    await within(card).findByRole("button", { name: "Undo" });
    await user.click(screen.getByRole("button", { name: /^Approve \d/ }));
    await screen.findByRole("button", { name: "Approving…" });

    expect(within(card).getByLabelText("Category for CHECK 1089 *8368")).toBeDisabled();
    expect(within(card).getByRole("checkbox", { name: /^Approve / })).toBeDisabled();
    expect(within(card).getByRole("button", { name: "Replace check image" })).toBeDisabled();
    expect(within(card).getByRole("button", { name: "Undo" })).toBeDisabled();
    fireEvent.paste(card, { clipboardData: { files: [jpeg()] } });
    await act(async () => {
      await new CheckImageRepository().get("ck1");
    });
    expect(screen.queryByText("Replace the check image?")).not.toBeInTheDocument();
    expect(readCheck).not.toHaveBeenCalled();
    await act(async () => release());
  });

  describe("the phone refuses a write (mw-mr4xgrw.132)", () => {
    beforeEach(() => {
      vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());

    const second = () => new File([new Uint8Array([9, 9])], "second.jpg", { type: "image/jpeg" });
    const full = () => new Error("QuotaExceededError");

    async function cardWithImage(user: ReturnType<typeof userEvent.setup>) {
      checks();
      renderPage({ readCheck: null });
      const card = await screen.findByRole("group", { name: "CHECK 1089 *8368" });
      await user.upload(within(card).getByTestId("check-file-input"), jpeg());
      await within(card).findByRole("img", { name: "Image of check 1089" });
      const first = (await db.checkImages.get("ck1"))!;
      await new Promise((r) => setTimeout(r, 5));
      return { card, first };
    }

    async function replace(user: ReturnType<typeof userEvent.setup>, card: HTMLElement) {
      await user.upload(within(card).getByTestId("check-file-input"), second());
      await user.click(await screen.findByRole("button", { name: "Replace" }));
    }

    it("says so when the image undo is refused, keeps the newer image and the Undo, and a second tap puts the first back", async () => {
      const user = userEvent.setup();
      const { card, first } = await cardWithImage(user);
      await replace(user, card);
      const undo = await within(card).findByRole("button", { name: "Undo" });
      const newer = (await db.checkImages.get("ck1"))!;
      expect(newer.addedAt).not.toBe(first.addedAt);
      vi.spyOn(CheckImageRepository.prototype, "restore").mockRejectedValueOnce(full());

      await user.click(undo);
      expect(await within(card).findByRole("alert")).toHaveTextContent("Not put back. Please try again.");
      expect((await db.checkImages.get("ck1"))?.addedAt).toBe(newer.addedAt);

      await user.click(within(card).getByRole("button", { name: "Undo" }));
      await waitFor(async () => expect((await db.checkImages.get("ck1"))?.addedAt).toBe(first.addedAt));
      expect(within(card).queryByText("Not put back. Please try again.")).not.toBeInTheDocument();
      expect(within(card).queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    });

    it("clears the refused Undo's words when the image is replaced again", async () => {
      const user = userEvent.setup();
      const { card } = await cardWithImage(user);
      await replace(user, card);
      vi.spyOn(CheckImageRepository.prototype, "restore").mockRejectedValueOnce(full());
      await user.click(await within(card).findByRole("button", { name: "Undo" }));
      expect(await within(card).findByText("Not put back. Please try again.")).toBeInTheDocument();

      await replace(user, card);
      await waitFor(() => expect(within(card).queryByText("Not put back. Please try again.")).not.toBeInTheDocument());
    });

    it("says so when a new image is refused, and offers no Undo of a replacement that did not happen", async () => {
      const user = userEvent.setup();
      const { card, first } = await cardWithImage(user);
      vi.spyOn(CheckImageRepository.prototype, "put").mockRejectedValueOnce(full());

      await replace(user, card);
      expect(await within(card).findByRole("alert")).toHaveTextContent("Not saved. Please try again.");
      expect((await db.checkImages.get("ck1"))?.addedAt).toBe(first.addedAt);
      expect(within(card).queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();

      await replace(user, card);
      await within(card).findByRole("button", { name: "Undo" });
      expect(within(card).queryByText("Not saved. Please try again.")).not.toBeInTheDocument();
    });

    it("says so when the phone will not look for the earlier image, before the question and after Replace", async () => {
      const user = userEvent.setup();
      const { card, first } = await cardWithImage(user);
      const get = vi.spyOn(CheckImageRepository.prototype, "get").mockRejectedValueOnce(full());
      await user.upload(within(card).getByTestId("check-file-input"), second());
      expect(await within(card).findByRole("alert")).toHaveTextContent("Not saved. Please try again.");
      expect(screen.queryByText("Replace the check image?")).not.toBeInTheDocument();

      await user.upload(within(card).getByTestId("check-file-input"), second());
      await screen.findByText("Replace the check image?");
      expect(within(card).queryByRole("alert")).not.toBeInTheDocument();
      get.mockRejectedValueOnce(full());
      await user.click(screen.getByRole("button", { name: "Replace" }));
      expect(await within(card).findByRole("alert")).toHaveTextContent("Not saved. Please try again.");
      expect((await db.checkImages.get("ck1"))?.addedAt).toBe(first.addedAt);
    });
  });

  it("does not ask for the first image of a check", async () => {
    checks();
    const user = userEvent.setup();
    renderPage({ readCheck: null });
    const card = await screen.findByRole("group", { name: "CHECK 1089 *8368" });
    await user.upload(within(card).getByTestId("check-file-input"), jpeg());
    await within(card).findByRole("img", { name: "Image of check 1089" });
    expect(screen.queryByText("Replace the check image?")).not.toBeInTheDocument();
  });

  describe("a second image while the first is still being read (mw-mr4xgrw.84)", () => {
    type Read = Awaited<ReturnType<CheckReader>>;
    /** A reader whose two answers the test gives when and as it likes. */
    async function twoReads() {
      checks();
      const reads: { resolve: (answer: Read) => void; reject: (err: Error) => void }[] = [];
      const user = userEvent.setup();
      // each read sets its deadline and clears it as the last thing it does, so the cleared deadline says that read has ended
      const set = vi.spyOn(globalThis, "setTimeout");
      const cleared = vi.spyOn(globalThis, "clearTimeout");
      renderPage({ readCheck: () => new Promise<Read>((resolve, reject) => reads.push({ resolve, reject })), checkTimeoutMs: DEADLINE });
      const card = await screen.findByRole("group", { name: "CHECK 1089 *8368" });
      await user.upload(within(card).getByTestId("check-file-input"), jpeg());
      await waitFor(() => expect(reads).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 5));
      await user.upload(within(card).getByTestId("check-file-input"), jpeg());
      await user.click(await screen.findByRole("button", { name: "Replace" }));
      await waitFor(() => expect(reads).toHaveLength(2));
      const deadline = set.mock.results[set.mock.calls.findIndex(([, ms]) => ms === DEADLINE)]!.value;
      const olderEnded = () => waitFor(() => expect(cleared).toHaveBeenCalledWith(deadline));
      return { card, older: reads[0]!, newer: reads[1]!, olderEnded };
    }
    /** A read's deadline, a length no other timer has. */
    const DEADLINE = 123_456;
    afterEach(() => vi.restoreAllMocks());
    const newerAnswer: Read = { payTo: "Joe's Diner", memo: "lunch", category: "Eating Out", confidence: "high", why: "A diner." };
    const olderAnswer: Read = { payTo: "Farmer Joe", memo: "eggs", category: "Household", confidence: "high", why: "Eggs." };

    it("keeps the newer read's 'Reading the image…' when the older one ends", async () => {
      const { card, older, olderEnded } = await twoReads();
      older.resolve(olderAnswer);
      await olderEnded();
      expect(within(card).getByText("Reading the image…")).toBeInTheDocument();
      expect(card).not.toHaveTextContent("Farmer Joe");
    });

    it("keeps the newer read's 'Reading the image…' when the older one fails", async () => {
      const { card, older, olderEnded } = await twoReads();
      older.reject(new Error("The factory could not answer this one."));
      await olderEnded();
      expect(within(card).getByText("Reading the image…")).toBeInTheDocument();
      expect(within(card).queryByText(/could not be read/i)).not.toBeInTheDocument();
    });

    it("keeps the newer read's answer when the older one fails after it", async () => {
      const { card, older, newer, olderEnded } = await twoReads();
      newer.resolve(newerAnswer);
      await waitFor(() => expect(within(card).getByLabelText("Category for CHECK 1089 *8368")).toHaveValue("c2"));
      older.reject(new Error("The factory could not answer this one."));
      await olderEnded();
      expect(within(card).queryByText(/could not be read/i)).not.toBeInTheDocument();
      expect(card).toHaveTextContent("Joe's Diner");
      expect(within(card).getByLabelText("Category for CHECK 1089 *8368")).toHaveValue("c2");
    });
  });

  describe("a read that answers after he has chosen (mw-mr4xgrw.90)", () => {
    type Read = Awaited<ReturnType<CheckReader>>;
    const answerOf: Read = { payTo: "Joe's Diner", memo: "lunch", category: "Eating Out", confidence: "high", why: "A diner." };
    /** The first check's card, and a reader that answers only when the test says so. `before` is what he does ahead of the image. */
    async function heldRead(before?: (card: HTMLElement, user: ReturnType<typeof userEvent.setup>) => Promise<void>) {
      checks();
      const reads: ((answer: Read) => void)[] = [];
      const user = userEvent.setup();
      renderPage({ readCheck: () => new Promise<Read>((resolve) => reads.push(resolve)) });
      const card = await screen.findByRole("group", { name: "CHECK 1089 *8368" });
      await before?.(card, user);
      await user.upload(within(card).getByTestId("check-file-input"), jpeg());
      await waitFor(() => expect(reads).toHaveLength(1));
      // the answer passes several IndexedDB awaits before the card changes, so wait for what it brings (the memo line, which every test
      // here gets), never for a time: a busy host takes longer than any fixed wait
      const answer = async () => {
        reads[0]!(answerOf);
        await within(card).findByText("Memo on approve: Paid to Joe's Diner (lunch)");
      };
      const category = () => within(card).getByLabelText("Category for CHECK 1089 *8368");
      const box = () => within(card).getByRole("checkbox", { name: /^Approve / });
      return { user, card, answer, category, box };
    }

    it("keeps the category he picked while the image was read, and still writes the memo it read", async () => {
      const { user, card, answer, category, box } = await heldRead();
      await user.selectOptions(category(), "c3");
      await answer();
      expect(category()).toHaveValue("c3");
      expect(box()).toBeChecked();
      expect(within(card).getByText("Your pick.")).toBeInTheDocument();
      expect(within(card).getByText("Memo on approve: Paid to Joe's Diner (lunch)")).toBeInTheDocument();
      expect(within(card).getByRole("status")).toHaveTextContent("The image was read. Your category is kept.");
    });

    it("keeps the tick he set while the image was read, and the category he ticked", async () => {
      const { user, card, answer, category, box } = await heldRead();
      await user.click(box());
      await answer();
      expect(category()).toHaveValue("c4");
      expect(box()).toBeChecked();
      expect(within(card).getByText("Memo on approve: Paid to Joe's Diner (lunch)")).toBeInTheDocument();
    });

    it("replaces a category he picked before he gave the image, and takes its tick off, as before", async () => {
      const { card, answer, category, box } = await heldRead(async (card, user) => {
        await user.selectOptions(within(card).getByLabelText("Category for CHECK 1089 *8368"), "c3");
      });
      await answer();
      expect(category()).toHaveValue("c2");
      expect(box()).not.toBeChecked();
      expect(within(card).queryByRole("status")).not.toBeInTheDocument();
    });

    it("keeps 'That picture could not be used' from a second picture when the first read ends", async () => {
      const { user, card, answer, category } = await heldRead();
      await user.upload(within(card).getByTestId("check-file-input"), new File([new Uint8Array([9])], "bad.jpg", { type: "image/jpeg" }));
      await user.click(await screen.findByRole("button", { name: "Replace" }));
      await within(card).findByText("That picture could not be used. Try another.");
      await answer();
      expect(within(card).getByText("That picture could not be used. Try another.")).toBeInTheDocument();
      // what it read is applied all the same
      expect(category()).toHaveValue("c2");
    });
  });

  it("will not name Groceries for a payee read, which falls to Stuff I Forgot to Budget For", async () => {
    checks();
    const user = userEvent.setup();
    renderPage({ readCheck: async () => ({ payTo: "Farmer Joe", memo: "eggs", category: "Groceries", confidence: "high", why: "Eggs." }) });
    const card = await screen.findByRole("group", { name: "CHECK 1089 *8368" });
    await user.upload(within(card).getByTestId("check-file-input"), jpeg());
    await waitFor(() => expect(card).toHaveTextContent("Farmer Joe"));
    expect(within(card).getByLabelText("Category for CHECK 1089 *8368")).toHaveValue("c4");
  });
});

describe("Clean up: an inflow (his words, 2026-11-12: 'Inflow should go to Ready to Assign')", () => {
  it("suggests Ready to Assign for a $108.93 Chase Rewards inflow, and Always makes a Ready to Assign rule", async () => {
    const user = userEvent.setup();
    await new YnabRepository().applyCategories(
      [groupOf("gi", "Internal Master Category", [["unc", "Uncategorized"], ["rta", "Inflow: Ready to Assign"]]), groupOf("g1", "Food", [["c1", "Groceries"], ["c2", "Eating Out"]]), groupOf("g2", "Home", [["c3", "Household"]]), groupOf("g3", "Surprises", [["c4", "Stuff I Forgot to Budget For"]])],
      2,
    );
    ynab.transactions.push(unapproved("Chase Rewards", null, "2026-03-17", { id: "cr1", amount: 108_930 }));
    renderPage();
    const chase = await screen.findByRole("group", { name: "Chase Rewards" });
    expect(within(chase).getByRole("combobox", { name: "Category for Chase Rewards" })).toHaveValue("rta");
    expect(within(chase).getByText(/Ready to Assign/, { selector: "p" })).toBeInTheDocument();
    expect(within(chase).queryByText(/Stuff I Forgot to Budget For/, { selector: "p" })).not.toBeInTheDocument();
    expect(within(chase).getByText("Unsure")).toBeInTheDocument();
    await user.click(within(chase).getByRole("button", { name: "Always Inflow: Ready to Assign" }));

    await waitFor(() => expect(screen.queryByRole("group", { name: "Chase Rewards" })).not.toBeInTheDocument());
    expect(ynab.transactions.find((t) => t.id === "cr1")).toMatchObject({ approved: true, category_id: "rta" });
    expect(await db.ynabPayeeRules.get("chase rewards")).toMatchObject({ categoryId: "rta", approved: 1 });
  });

  it("does not offer Ready to Assign for a charge", async () => {
    await new YnabRepository().applyCategories([groupOf("gi", "Internal Master Category", [["unc", "Uncategorized"], ["rta", "Inflow: Ready to Assign"]])], 2);
    renderPage();
    const tj = await screen.findByRole("group", { name: "Trader Joe's" });
    expect(within(tj).queryByRole("option", { name: "Inflow: Ready to Assign" })).not.toBeInTheDocument();
  });
});

describe("Clean up: a transfer says what moved (his words, 2026-11-12: 'transfer is right, but needs to be more detailed')", () => {
  const LINE = "Credit card payment: $6,925.28 from PNC Checking to Citi Double Cash, 2026-02-17";
  const byId = (id: string) => ynab.transactions.find((t) => t.id === id);
  beforeEach(() => {
    ynab.budgets[0]!.accounts = [accountOf("pnc", "PNC Checking"), accountOf("citi", "Citi Double Cash", "creditCard")];
    ynab.transactions = ynab.transactions.filter((t) => t.approved);
  });

  it("names both accounts, the direction and the kind, says YNAB holds the other side approved, and Approve writes approved only", async () => {
    const user = userEvent.setup();
    ynab.transactions.push(
      unapproved("Transfer : PNC Checking", null, "2026-02-17", { id: "citi1", account_id: "citi", amount: 6_925_280, transfer_account_id: "pnc", transfer_transaction_id: "pnc1" }),
      row("Transfer : Citi Double Cash", null, "2026-02-17", { id: "pnc1", account_id: "pnc", amount: -6_925_280, transfer_account_id: "citi", transfer_transaction_id: "citi1" }),
    );
    renderPage();
    const card = await screen.findByRole("group", { name: "Transfer : PNC Checking" });
    expect(within(card).getByText(LINE)).toBeInTheDocument();
    expect(within(card).getByText("YNAB has the other side in PNC Checking, and it is approved.")).toBeInTheDocument();
    expect(within(card).getByText("Sure")).toBeInTheDocument();
    expect(within(card).getByRole("checkbox", { name: "Approve $6,925.28 in on 2026-02-17" })).toBeChecked();

    await user.click(screen.getByRole("button", { name: "Approve 1" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect((patches()[0]?.body as { transactions: unknown[] }).transactions).toEqual([{ id: "citi1", approved: true }]);
    expect(byId("citi1")).toMatchObject({ approved: true, category_id: null });
    await waitFor(() => expect(screen.queryByRole("group", { name: "Transfer : PNC Checking" })).not.toBeInTheDocument());
  });

  it("can be ticked by hand when the other side is not approved yet (Likely), and approves with no category", async () => {
    const user = userEvent.setup();
    ynab.transactions.push(
      unapproved("Transfer : PNC Checking", null, "2026-02-17", { id: "citi1", account_id: "citi", amount: 6_925_280, transfer_account_id: "pnc", transfer_transaction_id: "pnc1" }),
      unapproved("Transfer : Citi Double Cash", null, "2026-02-17", { id: "pnc1", account_id: "pnc", amount: -6_925_280, transfer_account_id: "citi", transfer_transaction_id: "citi1" }),
    );
    renderPage();
    const card = await screen.findByRole("group", { name: "Transfer : PNC Checking" });
    expect(within(card).getByText("YNAB has the other side in PNC Checking, not approved yet.")).toBeInTheDocument();
    expect(within(card).getByText("Likely")).toBeInTheDocument();
    const box = within(card).getByRole("checkbox", { name: "Approve $6,925.28 in on 2026-02-17" });
    expect(box).not.toBeChecked();
    await user.click(box);
    await user.click(screen.getByRole("button", { name: "Approve 1" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect((patches()[0]?.body as { transactions: unknown[] }).transactions).toEqual([{ id: "citi1", approved: true }]);
  });

  it("says 'No matching transaction in <account> yet' and stays unticked when YNAB has matched nothing", async () => {
    ynab.transactions.push(unapproved("Transfer : PNC Checking", null, "2026-02-17", { id: "citi1", account_id: "citi", amount: 6_925_280, transfer_account_id: "pnc" }));
    renderPage();
    const card = await screen.findByRole("group", { name: "Transfer : PNC Checking" });
    expect(within(card).getByText(LINE)).toBeInTheDocument();
    expect(within(card).getByText("No matching transaction in PNC Checking yet.")).toBeInTheDocument();
    expect(within(card).getByRole("checkbox", { name: "Approve $6,925.28 in on 2026-02-17" })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Approve 0" })).toBeDisabled();
  });

  it("leaves the category YNAB holds on the budget side of a move to a tracking account untouched when approved", async () => {
    const user = userEvent.setup();
    ynab.budgets[0]!.accounts = [accountOf("pnc", "PNC Checking"), accountOf("inv", "Brokerage", "otherAsset", false)];
    ynab.transactions.push(
      unapproved("Transfer : Brokerage", "c1", "2026-02-17", { id: "tr1", account_id: "pnc", amount: -250_000, category_name: "Groceries", transfer_account_id: "inv", transfer_transaction_id: "tr2" }),
      row("Transfer : PNC Checking", null, "2026-02-17", { id: "tr2", account_id: "inv", amount: 250_000, transfer_account_id: "pnc", transfer_transaction_id: "tr1" }),
    );
    renderPage();
    const card = await screen.findByRole("group", { name: "Transfer : Brokerage" });
    expect(within(card).getByText("Tracking account move: $250.00 from PNC Checking to Brokerage, 2026-02-17")).toBeInTheDocument();
    expect(within(card).queryByRole("combobox")).not.toBeInTheDocument();
    expect(within(card).getByRole("checkbox", { name: "Approve $250.00 on 2026-02-17" })).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Approve 1" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect((patches()[0]?.body as { transactions: unknown[] }).transactions).toEqual([{ id: "tr1", approved: true }]);
    expect(byId("tr1")).toMatchObject({ approved: true, category_id: "c1" });
  });

  it("says a savings move and a loan payment in their own words", async () => {
    ynab.budgets[0]!.accounts = [accountOf("pnc", "PNC Checking"), accountOf("sav", "Ally Savings", "savings"), accountOf("mtg", "Home Mortgage", "mortgage", false)];
    ynab.transactions.push(
      unapproved("Transfer : Ally Savings", null, "2026-02-10", { id: "t1", account_id: "pnc", amount: -500_000, transfer_account_id: "sav" }),
      unapproved("Transfer : Home Mortgage", null, "2026-02-11", { id: "t2", account_id: "pnc", amount: -1_200_000, transfer_account_id: "mtg" }),
    );
    renderPage();
    expect(await screen.findByText("Savings move: $500.00 from PNC Checking to Ally Savings, 2026-02-10")).toBeInTheDocument();
    expect(screen.getByText("Loan payment: $1,200.00 from PNC Checking to Home Mortgage, 2026-02-11")).toBeInTheDocument();
  });
});

describe("Clean up: already in a category in YNAB (his words, 2026-11-12: 'It looks like this was already categorized')", () => {
  it("says so first and pre-ticks the Anthropic charges, whose history agrees (18 of 20); Approve writes them in that category", async () => {
    const user = userEvent.setup();
    ynab.transactions = ynab.transactions.filter((t) => t.approved);
    for (let i = 1; i <= 18; i++) ynab.transactions.push(row("Anthropic", "c4", `2026-01-${String(i).padStart(2, "0")}`));
    ynab.transactions.push(row("Anthropic", "c1", "2026-02-01"), row("Anthropic", "c2", "2026-02-02"));
    ynab.transactions.push(
      unapproved("Anthropic", "c4", "2026-03-07", { id: "an1", amount: -11_540, category_name: "Stuff I Forgot to Budget For" }),
      unapproved("Anthropic", "c4", "2026-03-07", { id: "an2", amount: -11_200, category_name: "Stuff I Forgot to Budget For" }),
    );
    renderPage();
    const card = await screen.findByRole("group", { name: "Anthropic" });
    expect(within(card).getByText("2 transactions · $22.74")).toBeInTheDocument();
    expect(within(card).getAllByText("Already in Stuff I Forgot to Budget For in YNAB; only needs approving")).toHaveLength(2);
    expect(within(card).getAllByText("18 of 20 here went to Stuff I Forgot to Budget For.")).toHaveLength(2);
    expect(within(card).getAllByRole("checkbox", { name: /^Approve \$/ }).every((b) => (b as HTMLInputElement).checked)).toBe(true);
    await user.click(screen.getByRole("button", { name: "Approve 2" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect((patches()[0]?.body as { transactions: unknown[] }).transactions).toEqual([
      { id: "an1", category_id: "c4", approved: true },
      { id: "an2", category_id: "c4", approved: true },
    ]);
  });

  it("names a split's parts and their categories", async () => {
    ynab.transactions = ynab.transactions.filter((t) => t.approved);
    ynab.transactions.push(unapproved("Costco", null, "2026-10-06", { id: "sp1", amount: -30_000, subtransactions: [{ amount: -20_000, category_id: "c1" }, { amount: -10_000, category_id: "c3" }] }));
    renderPage();
    const card = await screen.findByRole("group", { name: "Costco" });
    expect(within(card).getByText("Split in YNAB into 2 parts: $20.00 Groceries, $10.00 Household.")).toBeInTheDocument();
  });
});

describe("Clean up: a payee whose history splits by size (his words, 2026-11-21: 'the big charge is utilities')", () => {
  it("suggests Utilities for Mint Mobile's $585.28 and Stuff I Forgot to Budget For for its $10, each with why", async () => {
    await new YnabRepository().applyCategories(
      [groupOf("gi", "Internal Master Category", [["unc", "Uncategorized"]]), groupOf("g1", "Food", [["c1", "Groceries"], ["c2", "Eating Out"]]), groupOf("g2", "Home", [["c3", "Household"], ["c5", "Utilities"]]), groupOf("g3", "Surprises", [["c4", "Stuff I Forgot to Budget For"]])],
      2,
    );
    ynab.transactions = ynab.transactions.filter((t) => t.approved);
    ynab.transactions.push(
      row("Mint Mobile", "c5", "2026-05-18", { amount: -585_000 }),
      row("Mint Mobile", "c4", "2026-08-02", { amount: -10_000 }),
      row("Mint Mobile", "c4", "2026-09-02", { amount: -10_000 }),
      row("Mint Mobile", "c4", "2026-10-02", { amount: -10_000 }),
      unapproved("Mint Mobile", null, "2026-10-18", { id: "mm1", amount: -585_280 }),
      unapproved("Mint Mobile", null, "2026-10-19", { id: "mm2", amount: -10_000 }),
    );
    renderPage();
    const card = await screen.findByRole("group", { name: "Mint Mobile" });
    expect(within(card).getByText("Charges this size went to Utilities.")).toBeInTheDocument();
    expect(within(card).getByText("Charges this size went to Stuff I Forgot to Budget For.")).toBeInTheDocument();
  });
});

describe("Clean up: charges in YNAB twice (mw-mr4xgrw.69)", () => {
  const deletes = () => ynab.requests.filter((r) => r.method === "DELETE");
  beforeEach(() => {
    const { bank, tracker } = doubledCharges("a1");
    ynab.transactions.push(...bank, ...tracker);
  });

  it("takes no category or tick on the cards while a Merge is being sent (mw-mr4xgrw.98)", async () => {
    const user = userEvent.setup();
    const real = ynab.fetch;
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    ynab.fetch = async (input, init) => {
      if (init?.method && init.method !== "GET") await gate;
      return real(input, init);
    };
    renderPage();
    await user.click((await screen.findAllByRole("button", { name: /^Merge \$/ }))[0]!);
    const card = groupOfPayee("Costco");
    await waitFor(() => expect(within(card).getByLabelText("Category for Costco")).toBeDisabled());
    for (const box of within(card).getAllByRole("checkbox", { name: /^Approve / })) expect(box).toBeDisabled();
    await act(async () => release());
    await screen.findByText("Merged 1 charge.");
    expect(within(groupOfPayee("Costco")).getByLabelText("Category for Costco")).toBeEnabled();
  });

  it("lists each pair with the category Trade Tracker's copy holds, and writes nothing until he taps", async () => {
    renderPage();
    const list = await screen.findByRole("list", { name: "Charges in YNAB twice" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText(/Test Cleaners Bank · \$49\.98/)).toBeInTheDocument();
    expect(within(rows[0]!).getByText(/Trade Tracker's copy: Eating Out/)).toBeInTheDocument();
    expect(within(rows[1]!).getByText(/Trade Tracker's copy: Groceries/)).toBeInTheDocument();
    expect(patches()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
  });

  it("merges one pair on one tap: the bank's copy takes the category and memo, Trade Tracker's is deleted, and the card leaves", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("list", { name: "Charges in YNAB twice" });
    expect(screen.getByRole("group", { name: "Test Cleaners Bank" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Merge $49.98 on 2026-12-03" }));

    expect(await screen.findByText("Merged 1 charge.")).toBeInTheDocument();
    expect(deletes()).toHaveLength(1);
    expect(ynab.transactions.find((t) => t.id === "tt-cleaners")).toBeUndefined();
    expect(ynab.transactions.find((t) => t.id === "tt-taqueria")).toBeDefined();
    expect(ynab.transactions.find((t) => t.id === "bank-cleaners")).toMatchObject({ category_id: "c2", memo: "TT:alert-0000000000000001", approved: true });
    expect(screen.queryByRole("group", { name: "Test Cleaners Bank" })).not.toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Test Taqueria Bank" })).toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "Charges in YNAB twice" })).getAllByRole("listitem")).toHaveLength(1);
  });

  it("merges all of them on one tap", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Merge all 2" }));
    expect(await screen.findByText("Merged 2 charges.")).toBeInTheDocument();
    expect(ynab.transactions.filter((t) => t.id.startsWith("tt-"))).toHaveLength(0);
    expect(ynab.transactions.filter((t) => t.id.startsWith("bank-")).every((t) => t.approved)).toBe(true);
    expect(screen.queryByRole("list", { name: "Charges in YNAB twice" })).not.toBeInTheDocument();
  });

  it("says so when YNAB refuses, deletes nothing, and keeps the pairs listed", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("list", { name: "Charges in YNAB twice" });
    ynab.failNextBulk = 400;
    await user.click(screen.getByRole("button", { name: "Merge all 2" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Could not merge these/);
    expect(deletes()).toHaveLength(0);
    expect(within(screen.getByRole("list", { name: "Charges in YNAB twice" })).getAllByRole("listitem")).toHaveLength(2);
  });

  it("lists nothing when no charge stands twice", async () => {
    ynab.transactions = ynab.transactions.filter((t) => !t.id.startsWith("tt-"));
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    expect(screen.queryByRole("list", { name: "Charges in YNAB twice" })).not.toBeInTheDocument();
  });
});

describe("Clean up: a possible duplicate hold, Drop and Keep (mw-mr4xgrw.68)", () => {
  const deletes = () => ynab.requests.filter((r) => r.method === "DELETE");
  // ConfirmDialog has no dialog role: its card is the parent of its heading
  const dialog = async () => within((await screen.findByRole("heading", { name: "Drop this charge?" })).parentElement!);
  // the Nov 21 Danbury charges as YNAB's unapproved items: two of $100.00 the same day, and the $0.01 check of the card
  beforeEach(() => {
    ynab.transactions.push(
      unapproved("DANBURY HOSPITAL", null, "2026-11-21", { id: "dh1", amount: -100_000 }),
      unapproved("DANBURY HOSPITAL", null, "2026-11-21", { id: "dh2", amount: -100_000 }),
      unapproved("NORWALK HOS DANBURY USA", null, "2026-11-21", { id: "dh3", amount: -10 }),
    );
  });

  it("labels each of the pair 'Possible duplicate hold', with Keep, and not the $0.01 charge", async () => {
    renderPage();
    const pair = await screen.findByRole("group", { name: "DANBURY HOSPITAL" });
    expect(within(pair).getAllByText("Possible duplicate hold")).toHaveLength(2);
    expect(within(pair).getAllByRole("button", { name: /^Keep \$100\.00 on 2026-11-21$/ })).toHaveLength(2);
    const small = groupOfPayee("NORWALK HOS DANBURY USA");
    expect(within(small).queryByText("Possible duplicate hold")).not.toBeInTheDocument();
    expect(within(small).queryByRole("button", { name: /^Keep/ })).not.toBeInTheDocument();
    // a Drop on every waiting item, marked or not
    expect(within(small).getByRole("button", { name: "Drop $0.01 on 2026-11-21" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Drop \$/ })).toHaveLength(screen.getAllByRole("checkbox", { name: /^Approve / }).length);
    expect(deletes()).toHaveLength(0);
  });

  it("Drop asks first; cancelling deletes nothing", async () => {
    const user = userEvent.setup();
    renderPage();
    const small = await screen.findByRole("group", { name: "NORWALK HOS DANBURY USA" });
    await user.click(within(small).getByRole("button", { name: "Drop $0.01 on 2026-11-21" }));
    await user.click((await dialog()).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Drop this charge?" })).not.toBeInTheDocument());
    expect(deletes()).toHaveLength(0);
    expect(ynab.transactions.find((t) => t.id === "dh3")).toBeDefined();
    expect(screen.getByRole("group", { name: "NORWALK HOS DANBURY USA" })).toBeInTheDocument();
  });

  it("Drop, once confirmed, deletes that one in YNAB and takes it off the list", async () => {
    const user = userEvent.setup();
    renderPage();
    const small = await screen.findByRole("group", { name: "NORWALK HOS DANBURY USA" });
    await user.click(within(small).getByRole("button", { name: "Drop $0.01 on 2026-11-21" }));
    await user.click((await dialog()).getByRole("button", { name: "Drop" }));
    await waitFor(() => expect(screen.queryByRole("group", { name: "NORWALK HOS DANBURY USA" })).not.toBeInTheDocument());
    expect(deletes()).toHaveLength(1);
    expect(deletes()[0]!.path).toContain("/budgets/b1/transactions/dh3");
    expect(ynab.transactions.find((t) => t.id === "dh3")).toBeUndefined();
    expect(ynab.transactions.find((t) => t.id === "dh1")).toBeDefined();
  });

  it("Drop of one of the pair leaves the other in the list, no longer marked", async () => {
    const user = userEvent.setup();
    renderPage();
    const pair = await screen.findByRole("group", { name: "DANBURY HOSPITAL" });
    await user.click(within(pair).getAllByRole("button", { name: /^Drop \$100\.00/ })[0]!);
    await user.click((await dialog()).getByRole("button", { name: "Drop" }));
    await waitFor(() => expect(deletes()).toHaveLength(1));
    await waitFor(() => expect(within(screen.getByRole("group", { name: "DANBURY HOSPITAL" })).getAllByRole("button", { name: /^Drop \$/ })).toHaveLength(1));
    // its twin is gone: nothing is left for it to be a duplicate of
    expect(within(screen.getByRole("group", { name: "DANBURY HOSPITAL" })).queryByText("Possible duplicate hold")).not.toBeInTheDocument();
  });

  it("says so when YNAB refuses the delete, and keeps the item listed", async () => {
    const user = userEvent.setup();
    renderPage();
    const small = await screen.findByRole("group", { name: "NORWALK HOS DANBURY USA" });
    ynab.transactions = ynab.transactions.filter((t) => t.id !== "dh3");
    ynab.transactions.push(unapproved("NORWALK HOS DANBURY USA", null, "2026-11-21", { id: "dh3", amount: -10 }));
    localStorage.setItem(YNAB_BUSY_KEY, String(Date.now() + 60_000));
    await user.click(within(small).getByRole("button", { name: "Drop $0.01 on 2026-11-21" }));
    await user.click((await dialog()).getByRole("button", { name: "Drop" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Could not drop/);
    expect(screen.getByRole("group", { name: "NORWALK HOS DANBURY USA" })).toBeInTheDocument();
  });

  it("Keep clears the label of that one, leaves the item listed, writes nothing, and is kept on the device", async () => {
    const user = userEvent.setup();
    renderPage();
    const pair = await screen.findByRole("group", { name: "DANBURY HOSPITAL" });
    await user.click(within(pair).getAllByRole("button", { name: /^Keep \$100\.00/ })[0]!);
    const after = screen.getByRole("group", { name: "DANBURY HOSPITAL" });
    expect(within(after).getAllByText("Possible duplicate hold")).toHaveLength(1);
    expect(within(after).getAllByRole("checkbox", { name: /^Approve / })).toHaveLength(2);
    expect(deletes()).toHaveLength(0);
    expect(patches()).toHaveLength(0);
  });

  it("a Kept item stays unmarked when Clean up is opened again", async () => {
    const user = userEvent.setup();
    const first = renderPage();
    const pair = await screen.findByRole("group", { name: "DANBURY HOSPITAL" });
    await user.click(within(pair).getAllByRole("button", { name: /^Keep \$100\.00/ })[0]!);
    first.unmount();
    renderPage();
    const again = await screen.findByRole("group", { name: "DANBURY HOSPITAL" });
    expect(within(again).getAllByText("Possible duplicate hold")).toHaveLength(1);
  });

  it("a phone list refused: Keep says so on the card, the mark stays, and clears once it is kept (mw-mr4xgrw.283)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const user = userEvent.setup();
    renderPage();
    const pair = await screen.findByRole("group", { name: "DANBURY HOSPITAL" });
    const real = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, name: string, value: string) {
      if (name === "tradetracker-sort-not-duplicate") throw new DOMException("full", "QuotaExceededError");
      real.call(this, name, value);
    });
    await user.click(within(pair).getAllByRole("button", { name: /^Keep \$100\.00/ })[0]!);
    expect(await within(pair).findByText("Not saved. Please try again.")).toBeInTheDocument();
    expect(within(pair).getAllByText("Possible duplicate hold")).toHaveLength(2);

    full.mockRestore();
    await user.click(within(pair).getAllByRole("button", { name: /^Keep \$100\.00/ })[0]!);
    await waitFor(() => expect(within(pair).getAllByText("Possible duplicate hold")).toHaveLength(1));
    expect(within(pair).queryByText("Not saved. Please try again.")).not.toBeInTheDocument();
  });
});

describe("Clean up: a write to YNAB that fails after leaving the page", () => {
  it("fails after leaving: the app says what was not approved, and Try again approves it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const real = ynab.fetch;
    let refused = false;
    ynab.fetch = async (...args: Parameters<typeof real>) => {
      if (args[1]?.method === "PATCH" && !refused) {
        refused = true;
        await held;
        throw new TypeError("offline");
      }
      return real(...args);
    };
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    await user.click(screen.getByRole("button", { name: "Approve 2" }));
    await waitFor(() => expect(refused).toBe(true));
    await user.click(screen.getAllByRole("link", { name: "Home" })[0]!);
    await act(async () => release());

    expect(await screen.findByText("2 transactions were not approved.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText("2 transactions were not approved.")).not.toBeInTheDocument());
    expect(ynab.transactions.find((t) => t.id === "tj1")).toMatchObject({ approved: true });
    expect(screen.queryByRole("group", { name: "Trader Joe's" })).not.toBeInTheDocument();
  });
});

describe("Clean up: a payee rule's removal is refused", () => {
  const full = () => new Error("QuotaExceededError");

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The rules panel with one rule, its Remove button ready. With `approved`, the rule has one charge it could put back. */
  async function openRules(user: ReturnType<typeof userEvent.setup>, approved: boolean) {
    await db.ynabPayeeRules.put({
      key: "chewy",
      budgetId: "b1",
      payee: "Chewy",
      categoryId: "c2",
      createdAt: 1,
      approved: approved ? 1 : 0,
      alwaysRestores: approved ? [{ id: "tj1", categoryId: null }] : [],
    });
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    await user.click(screen.getByRole("button", { name: "Payee rules" }));
    const list = await screen.findByRole("list", { name: "Payee rules" });
    return within(list).getByRole("button", { name: "Remove" });
  }

  async function expectNotRemoved() {
    expect(await screen.findByRole("alert")).toHaveTextContent("Not removed. Please try again.");
    expect(screen.queryByText(/put them back|QuotaExceededError/)).not.toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Payee rules" })).toHaveTextContent("Chewy");
    expect(await db.ynabPayeeRules.count()).toBe(1);
  }

  it("a plain removal the phone refuses says it was not removed, and the next tap removes it", async () => {
    const user = userEvent.setup();
    const remove = await openRules(user, false);
    vi.spyOn(PayeeRuleRepository.prototype, "remove").mockRejectedValueOnce(full());

    await user.click(remove);
    await expectNotRemoved();

    await user.click(remove);
    expect(await screen.findByText("No payee rules yet.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("'Just remove' the phone refuses says the same", async () => {
    const user = userEvent.setup();
    const remove = await openRules(user, true);
    vi.spyOn(PayeeRuleRepository.prototype, "remove").mockRejectedValueOnce(full());

    await user.click(remove);
    await user.click(await screen.findByRole("button", { name: "Just remove" }));
    await expectNotRemoved();
  });

  it("a refused read before the question says the same, and asks nothing", async () => {
    const user = userEvent.setup();
    const remove = await openRules(user, false);
    vi.spyOn(RuleApprovalRepository.prototype, "recent").mockRejectedValueOnce(full());

    await user.click(remove);
    await expectNotRemoved();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("a removal with a put back that YNAB refuses still gives YNAB's reason", async () => {
    const user = userEvent.setup();
    const remove = await openRules(user, true);
    ynab.failNextBulk = 500;

    await user.click(remove);
    await user.click(await screen.findByRole("button", { name: "Yes" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/^Could not put them back: .*(YNAB|500)/);
    expect(await db.ynabPayeeRules.count()).toBe(1);
  });
});

/** The phone's own failures (mw-mr4xgrw.250): its database, and the code itself. */
const DB_TEXT = "DatabaseClosedError: Database has been closed";
const PHONE_FAILURES: [string, () => Error][] = [
  ["a Dexie error", () => new Dexie.DatabaseClosedError(DB_TEXT)],
  ["a DOMException", () => new DOMException("The Database transaction was aborted.", "AbortError")],
  ["a TypeError", () => new TypeError("Database is not a function")],
];
const PHONE = "This phone could not do that.";

const writerWith = (over: Partial<ReturnType<typeof createYnabWriter>>) => ({
  writer: { ...createYnabWriter({ getClient: async () => createYnabClient("good", ynab.fetch) }), ...over },
});
const says = async (words: string) => {
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(words));
  expect(document.body).not.toHaveTextContent(/Database|YNAB did not answer|YNAB could not be/);
  expect(console.error).toHaveBeenCalled();
};
const approveAlways = async (user: ReturnType<typeof userEvent.setup>) => {
  const tj = await screen.findByRole("group", { name: "Trader Joe's" });
  await user.click(within(tj).getByRole("button", { name: "Always Groceries" }));
};
const removeAsked = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: "Payee rules" }));
  const item = within(await screen.findByRole("list", { name: "Payee rules" })).getByRole("listitem");
  await user.click(within(item).getByRole("button", { name: "Remove" }));
  return screen.findByRole("button", { name: "Yes" });
};
const dropIt = async (user: ReturnType<typeof userEvent.setup>) => {
  const small = await screen.findByRole("group", { name: "NORWALK HOS DANBURY USA" });
  await user.click(within(small).getByRole("button", { name: "Drop $0.01 on 2026-11-21" }));
  await user.click(within((await screen.findByRole("heading", { name: "Drop this charge?" })).parentElement!).getByRole("button", { name: "Drop" }));
};
const twice = () => {
  const { bank, tracker } = doubledCharges("a1");
  ynab.transactions.push(...bank, ...tracker);
};
const hold = () => ynab.transactions.push(unapproved("NORWALK HOS DANBURY USA", null, "2026-11-21", { id: "dh3", amount: -10 }));

describe.each(PHONE_FAILURES)("Clean up: phone failed, not YNAB: %s (mw-mr4xgrw.250)", (_name, failure) => {
  const refused = async (): Promise<never> => {
    throw failure();
  };

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reading YNAB", async () => {
    renderPage({ ynabClient: refused });
    await says(PHONE);
  });

  it("the payee rules' approval on opening", async () => {
    await db.ynabPayeeRules.put({ key: "shell", budgetId: "b1", payee: "Shell", categoryId: "c2", createdAt: 1, approved: 0 });
    renderPage(writerWith({ approve: refused }));
    await says(`Could not approve 1 from payee rules: ${PHONE}`);
  });

  it("approve", async () => {
    const user = userEvent.setup();
    renderPage(writerWith({ approve: refused }));
    await screen.findByRole("group", { name: "Trader Joe's" });
    await user.click(screen.getByRole("button", { name: "Approve 2" }));
    await says(`Could not approve these: ${PHONE}`);
  });

  it("Always", async () => {
    const user = userEvent.setup();
    renderPage(writerWith({ approve: refused }));
    await approveAlways(user);
    await says(`Could not approve these: ${PHONE}`);
  });

  it("undo", async () => {
    const user = userEvent.setup();
    renderPage(writerWith({ restore: refused }));
    await screen.findByRole("group", { name: "Trader Joe's" });
    await user.click(screen.getByRole("button", { name: "Approve 2" }));
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await says(`Could not undo: ${PHONE}`);
  });

  it("put back", async () => {
    const user = userEvent.setup();
    renderPage(writerWith({ restore: refused }));
    await approveAlways(user);
    await waitFor(() => expect(patches()).toHaveLength(1));
    await user.click(await removeAsked(user));
    await says(`Could not put them back: ${PHONE}`);
  });

  it("merge", async () => {
    twice();
    const user = userEvent.setup();
    renderPage(writerWith({ mergePairs: refused }));
    await user.click(await screen.findByRole("button", { name: "Merge all 2" }));
    await says(`Could not merge these: ${PHONE}`);
  });

  it("drop", async () => {
    hold();
    const user = userEvent.setup();
    renderPage(writerWith({ drop: refused }));
    await dropIt(user);
    await says(`Could not drop this: ${PHONE}`);
  });
});

describe("Clean up: phone failed, not YNAB: a refusal or an unreached YNAB reads as today (mw-mr4xgrw.250)", () => {
  // YNAB saying no in its own words, for one method only
  const yNabSaysNo = (method: string) => {
    const real = ynab.fetch;
    ynab.fetch = async (input, init) => ((init?.method ?? "GET") === method ? new Response("{}", { status: 401 }) : real(input, init));
  };

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reading YNAB: a refusal's own words stay", async () => {
    yNabSaysNo("GET");
    renderPage();
    await says("YNAB did not accept this token.");
  });

  it("reading YNAB: a YNAB that was never reached", async () => {
    ynab.fetch = async () => {
      throw new TypeError("Failed to fetch");
    };
    renderPage();
    await says("Could not reach YNAB. Check the connection and try again.");
  });

  it("approve: a refusal's own words stay", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    ynab.failNextBulk = 400;
    await user.click(screen.getByRole("button", { name: "Approve 2" }));
    await says("Could not approve these: YNAB did not accept these (400).");
  });

  it("undo: a refusal's own words stay", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    await user.click(screen.getByRole("button", { name: "Approve 2" }));
    const undo = await screen.findByRole("button", { name: "Undo" });
    ynab.failNextBulk = 400;
    await user.click(undo);
    await says("Could not undo: YNAB did not accept these (400).");
  });

  it("put back: a refusal's own words stay", async () => {
    const user = userEvent.setup();
    renderPage();
    await approveAlways(user);
    await waitFor(() => expect(patches()).toHaveLength(1));
    const yes = await removeAsked(user);
    ynab.failNextBulk = 400;
    await user.click(yes);
    await says("Could not put them back: YNAB did not accept these (400).");
  });

  it("merge: a refusal's own words stay", async () => {
    twice();
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Merge all 2" });
    ynab.failNextBulk = 400;
    await user.click(screen.getByRole("button", { name: "Merge all 2" }));
    await says("Could not merge these: YNAB did not accept these (400).");
  });

  it("drop: a refusal's own words stay", async () => {
    hold();
    const user = userEvent.setup();
    yNabSaysNo("DELETE");
    renderPage();
    await dropIt(user);
    await says("Could not drop this: YNAB did not delete it (YNAB did not accept this token.).");
  });
});

describe("Clean up: check read not saved says so (mw-mr4xgrw.250)", () => {
  const NOT_SAVED = "The image was read, but this phone could not save what it says.";

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    ynab.transactions.push(unapproved("CHECK 1089 *8368", null, "2026-01-22", { id: "ck1", amount: -15_000 }));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const giveImage = async (readCheck: CheckReader) => {
    const user = userEvent.setup();
    renderPage({ readCheck });
    const card = await screen.findByRole("group", { name: "CHECK 1089 *8368" });
    await user.upload(within(card).getByTestId("check-file-input"), new File([new Uint8Array([1])], "check.jpg", { type: "image/jpeg" }));
    return card;
  };

  it("the factory answers and the phone refuses to keep the read", async () => {
    vi.spyOn(CheckImageRepository.prototype, "setRead").mockRejectedValueOnce(new Dexie.QuotaExceededError("QuotaExceededError"));
    const card = await giveImage(async () => ({ payTo: "Corner Diner", memo: "", category: "Groceries", confidence: "high", why: "A diner." }));

    expect(await within(card).findByText(NOT_SAVED)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/factory|QuotaExceeded/);
    expect(await new CheckImageRepository().get("ck1")).toBeDefined();
    expect(console.error).toHaveBeenCalled();
  });

  it.each([
    ["the fetch never reached it", new TypeError("Failed to fetch")],
    ["the ask ended in a database error", new Dexie.DatabaseClosedError(DB_TEXT)],
  ])("a factory that does not answer still reads as today: %s", async (_name, failure) => {
    const card = await giveImage(async () => {
      throw failure;
    });
    expect(await within(card).findByText("The image is kept, but it could not be read: The factory did not answer.")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("Database");
  });
});

describe("Clean up: a phone refuses before YNAB is asked (mw-mr4xgrw.263)", () => {
  const closed = () => new Dexie.DatabaseClosedError(DB_TEXT);
  const unreached = () => {
    const real = ynab.fetch;
    ynab.fetch = async (input, init) => {
      if (init?.method === "PATCH") throw new TypeError("Failed to fetch");
      return real(input, init);
    };
  };

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function askToPutBack(user: ReturnType<typeof userEvent.setup>) {
    await db.ynabPayeeRules.put({ key: "chewy", budgetId: "b1", payee: "Chewy", categoryId: "c2", createdAt: 1, approved: 1, alwaysRestores: [{ id: "tj1", categoryId: null }] });
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    return removeAsked(user);
  }

  it("Remove: the rule's approvals cannot be read", async () => {
    const user = userEvent.setup();
    const yes = await askToPutBack(user);
    vi.spyOn(RuleApprovalRepository.prototype, "recent").mockRejectedValueOnce(closed());
    await user.click(yes);
    await says(`Could not put them back: ${PHONE}`);
    expect(patches()).toHaveLength(0);
  });

  it("Remove: the connection cannot be read", async () => {
    const user = userEvent.setup();
    const yes = await askToPutBack(user);
    vi.spyOn(YnabRepository.prototype, "getConnection").mockRejectedValueOnce(closed());
    await user.click(yes);
    await says(`Could not put them back: ${PHONE}`);
    expect(patches()).toHaveLength(0);
  });

  it("Remove: a YNAB that did not answer reads as today", async () => {
    const user = userEvent.setup();
    unreached();
    await user.click(await askToPutBack(user));
    await says("Could not put them back: Could not reach YNAB. Check the connection and try again.");
  });

  it("Merge: the connection cannot be read", async () => {
    twice();
    const user = userEvent.setup();
    renderPage();
    const all = await screen.findByRole("button", { name: "Merge all 2" });
    vi.spyOn(YnabRepository.prototype, "getConnection").mockRejectedValueOnce(closed());
    await user.click(all);
    await says(`Could not merge these: ${PHONE}`);
    expect(patches()).toHaveLength(0);
  });

  it("Merge: a YNAB that did not answer reads as today", async () => {
    twice();
    const user = userEvent.setup();
    unreached();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Merge all 2" }));
    await says("Could not merge these: Could not reach YNAB. Check the connection and try again.");
  });
});

describe("Clean up: after a put back YNAB took, a rule with no kept restores or with some (mw-mr4xgrw.263)", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["a rule with kept restores", true, "They were put back, but the rule was not removed. Tap Remove, then Just remove."],
    ["a rule with no kept restores", false, "They were put back, but the rule was not removed. Tap Remove again."],
  ])("%s: the words name only a button the next tap shows", async (_name, kept, words) => {
    await db.ynabPayeeRules.put({
      key: "chewy",
      budgetId: "b1",
      payee: "Chewy",
      categoryId: "c2",
      createdAt: 1,
      approved: 1,
      ...(kept ? { alwaysRestores: [{ id: "tj1", categoryId: null }] } : {}),
    });
    if (!kept) {
      await new RuleApprovalRepository().put([
        { id: "tj1", budgetId: "b1", ruleKey: "chewy", payee: "Chewy", amount: -1_000, date: "2026-11-21", categoryId: "c2", previousCategoryId: null, approvedAt: Date.now(), undone: false },
      ]);
    }
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    const yes = await removeAsked(user);
    vi.spyOn(PayeeRuleRepository.prototype, "remove").mockRejectedValueOnce(new Dexie.DatabaseClosedError(DB_TEXT));
    await user.click(yes);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(words));
    expect(patches()).toHaveLength(1);

    await user.click(within(screen.getByRole("list", { name: "Payee rules" })).getByRole("button", { name: "Remove" }));
    if (kept) await user.click(await screen.findByRole("button", { name: "Just remove" }));
    expect(await screen.findByText("No payee rules yet.")).toBeInTheDocument();
    expect(patches()).toHaveLength(1);
  });
});

describe("Clean up: YNAB takes a write and the phone then refuses (mw-mr4xgrw.220)", () => {
  const full = () => new Error("QuotaExceededError");
  const rules = () => new PayeeRuleRepository();

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The rules panel with one rule that has tj1 to put back, up to the question's Yes. */
  async function askToPutBack(user: ReturnType<typeof userEvent.setup>) {
    await db.ynabPayeeRules.put({ key: "chewy", budgetId: "b1", payee: "Chewy", categoryId: "c2", createdAt: 1, approved: 1, alwaysRestores: [{ id: "tj1", categoryId: null }] });
    renderPage();
    await screen.findByRole("group", { name: "Trader Joe's" });
    await user.click(screen.getByRole("button", { name: "Payee rules" }));
    const list = await screen.findByRole("list", { name: "Payee rules" });
    await user.click(within(list).getByRole("button", { name: "Remove" }));
    return screen.findByRole("button", { name: "Yes" });
  }

  it("Remove: the phone refuses after the put back, so he reads they were put back, and Just remove sends YNAB nothing more", async () => {
    const user = userEvent.setup();
    const yes = await askToPutBack(user);
    vi.spyOn(PayeeRuleRepository.prototype, "remove").mockRejectedValueOnce(full());

    await user.click(yes);
    expect(await screen.findByRole("alert")).toHaveTextContent(/^They were put back, but the rule was not removed\. Tap Remove, then Just remove\.$/);
    expect(document.body).not.toHaveTextContent("QuotaExceededError");
    expect(console.error).toHaveBeenCalled();
    expect(patches()).toHaveLength(1);
    expect(await rules().get("chewy")).toBeDefined();

    await user.click(within(screen.getByRole("list", { name: "Payee rules" })).getByRole("button", { name: "Remove" }));
    await user.click(await screen.findByRole("button", { name: "Just remove" }));
    expect(await screen.findByText("No payee rules yet.")).toBeInTheDocument();
    expect(patches()).toHaveLength(1);
  });

  it("Remove, left while the phone is saving: the notice says they were put back, and Try again only removes the rule", async () => {
    const user = userEvent.setup();
    const yes = await askToPutBack(user);
    const write = holdToRefuse(PayeeRuleRepository.prototype, "remove");
    await user.click(yes);
    await waitFor(() => expect(write.spy).toHaveBeenCalled());
    await user.click(screen.getAllByRole("link", { name: "Home" })[0]!);
    await act(async () => write.refuse());

    const words = "They were put back, but the rule for Chewy was not removed.";
    expect(await screen.findByText(words)).toBeInTheDocument();
    await tryAgain(user, words);
    expect(await rules().get("chewy")).toBeUndefined();
    expect(patches()).toHaveLength(1);
  });

  it("Always: says YNAB approved them and the rule was not saved, and a second tap saves it", async () => {
    const user = userEvent.setup();
    renderPage();
    const tj = await screen.findByRole("group", { name: "Trader Joe's" });
    vi.spyOn(PayeeRuleRepository.prototype, "put").mockRejectedValueOnce(full());
    await user.click(within(tj).getByRole("button", { name: "Always Groceries" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /^YNAB approved these, but this phone could not save the rule for Trader Joe's\. Tap Always Groceries again to save it\.$/,
    );
    expect(document.body).not.toHaveTextContent("QuotaExceededError");
    expect(ynab.transactions.find((t) => t.id === "tj1")?.approved).toBe(true);

    await user.click(within(screen.getByRole("group", { name: "Trader Joe's" })).getByRole("button", { name: "Always Groceries" }));
    await waitFor(() => expect(screen.queryByRole("group", { name: "Trader Joe's" })).not.toBeInTheDocument());
    expect(await rules().get("trader joe's")).toMatchObject({ categoryId: "c1", alwaysRestores: [{ id: "tj1", categoryId: null }, { id: "tj2", categoryId: null }] });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("Always, left while the phone is saving: the notice's Try again saves the rule and sends YNAB nothing more", async () => {
    const user = userEvent.setup();
    renderPage();
    const tj = await screen.findByRole("group", { name: "Trader Joe's" });
    const write = holdToRefuse(PayeeRuleRepository.prototype, "put");
    await user.click(within(tj).getByRole("button", { name: "Always Groceries" }));
    await waitFor(() => expect(write.spy).toHaveBeenCalled());
    await user.click(screen.getAllByRole("link", { name: "Home" })[0]!);
    await act(async () => write.refuse());

    const words = "Trader Joe's was not set to always go to Groceries.";
    expect(await screen.findByText(words)).toBeInTheDocument();
    await tryAgain(user, words);
    expect(await rules().get("trader joe's")).toBeDefined();
    expect(patches()).toHaveLength(1);
  });

  async function alwaysTraderJoes(user: ReturnType<typeof userEvent.setup>) {
    const tj = await screen.findByRole("group", { name: "Trader Joe's" });
    await user.click(within(tj).getByRole("button", { name: "Always Groceries" }));
    return screen.findByRole("button", { name: "Undo" });
  }

  it("Undo of Always: says they were put back and the rule was not removed, and shows them again", async () => {
    const user = userEvent.setup();
    renderPage();
    const undo = await alwaysTraderJoes(user);
    vi.spyOn(PayeeRuleRepository.prototype, "remove").mockRejectedValueOnce(full());
    await user.click(undo);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /^They were put back, but the rule for Trader Joe's was not removed\. Open Payee rules, tap Remove, then Just remove\.$/,
    );
    expect(document.body).not.toHaveTextContent("QuotaExceededError");
    expect(screen.getByRole("group", { name: "Trader Joe's" })).toBeInTheDocument();
    // a second Undo would send the same put back again
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    expect(patches()).toHaveLength(2);
    expect(await rules().get("trader joe's")).toBeDefined();
  });

  it("Undo of Always over an earlier rule: says they were put back and the rule was not changed back", async () => {
    // an earlier rule into a category no longer on offer: it approves nothing, so the charges are listed
    await db.ynabPayeeRules.put({ key: "trader joe's", budgetId: "b1", payee: "Trader Joe's", categoryId: "gone", createdAt: 1, approved: 4 });
    const user = userEvent.setup();
    renderPage();
    const undo = await alwaysTraderJoes(user);
    vi.spyOn(PayeeRuleRepository.prototype, "put").mockRejectedValueOnce(full());
    await user.click(undo);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /^They were put back, but the rule for Trader Joe's was not changed back: it still says Groceries\. Check it under Payee rules\.$/,
    );
    expect(screen.getByRole("group", { name: "Trader Joe's" })).toBeInTheDocument();
  });

  it("Undo of Always, left while the phone is saving: the notice says they were put back, and Try again only removes the rule", async () => {
    const user = userEvent.setup();
    renderPage();
    const undo = await alwaysTraderJoes(user);
    const write = holdToRefuse(PayeeRuleRepository.prototype, "remove");
    await user.click(undo);
    await waitFor(() => expect(write.spy).toHaveBeenCalled());
    await user.click(screen.getAllByRole("link", { name: "Home" })[0]!);
    await act(async () => write.refuse());

    const words = "Your approvals were undone, but the rule for Trader Joe's was not removed.";
    expect(await screen.findByText(words)).toBeInTheDocument();
    await tryAgain(user, words);
    expect(await rules().get("trader joe's")).toBeUndefined();
    expect(patches()).toHaveLength(2);
  });
});
