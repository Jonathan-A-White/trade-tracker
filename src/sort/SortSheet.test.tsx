import { Blob } from "node:buffer";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Dexie from "dexie";
import { MemoryRouter, useLocation, useRoutes } from "react-router";
import { tapSettings } from "pwa-kit/tap";
import { ASYNC_WAIT_MS } from "pwa-kit/test-preset";
import { installMic } from "voice-kit/testing/mic";
import { FactoryProvider } from "@/contexts/factory-context";
import { ThemeProvider } from "@/contexts/theme-context";
import { ToastProvider } from "@/contexts/toast-context";
import { db } from "@/db/database";
import { FamilyRepository } from "@/db/repositories/family-repository";
import { YnabRepository } from "@/db/repositories/ynab-repository";
import { makeAlertsClient, type AlertsClient } from "@/family/alerts-client";
import { fakeAlerts, type FakeAlerts } from "@/family/fake-alerts";
import { appRoutes } from "@/routes";
import type { PasskeyPort } from "@/services/passkey";
import { setFamilyOn, setYnabOn } from "@/settings/connections";
import { YnabError, createYnabClient } from "@/ynab/api";
import { accountOf, fakeYnab, groupOf, type FakeYnab, type FakeYnabTransaction } from "@/ynab/fake-ynab";
import { SHORT_RULE_KEY } from "@/ynab/payee-rules";
import { refreshTally, TALLY_KEY } from "@/ynab/tally";
import { SortProvider, type SortSeams } from "./sort-context";
import { NotAllowed } from "@/factory/mill";
import { keepReceiptShots, type ReceiptReader } from "./receipt-read";
import type { ReceiptReconcileAnswer } from "@/contracts/types";
import { LEARNED_KEY, readHistory, recordCharge, type SortChargeAnswer, type SortChargeAsk } from "./suggest";
import { KEPT_FEED_KEY, PENDING_CLAIMS_KEY, TAKE_TIMEOUT_MS } from "./useAlerts";
import { cardBook } from "@/family/cards";
import { SORTED_KEY, chargeDate, handOff, recordSorted, waitingCharges } from "./waiting";
import * as unsaved from "./unsaved";
import { UNSAVED_KEY, keepNoteOwed } from "./unsaved";

vi.mock("@/scanner/capture-still", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/scanner/capture-still")>()),
  captureStill: vi.fn(async () => new Blob(["jpeg"], { type: "image/jpeg" })),
}));

const BACKEND = "https://backend.example.test";
const key = new Uint8Array(32).fill(7);
const noWebAuthn: PasskeyPort = {
  isAvailable: () => false,
  create: async () => {
    throw new Error("no WebAuthn");
  },
  getPrfSecret: async () => null,
};
// 2:14 PM on Oct 30, this phone's time
const WHEN = new Date(2026, 9, 30, 14, 14).toISOString();

function Routed() {
  const location = useLocation();
  const routes = useRoutes(appRoutes[0].children ?? []);
  return (
    <>
      <p data-testid="where" hidden>
        {location.pathname}
      </p>
      {routes}
    </>
  );
}

const where = () => screen.getByTestId("where").textContent;
/**
 * Done is over: the sheet has closed on what the phone noted. A note that keeps the account he chose waits for the phone's database,
 * so a test that ended on the YNAB write would leave it to land in the next one.
 */
const doneIsOver = () => waitFor(() => expect(where()).toBe("/"));

let backend: FakeAlerts;
let client: AlertsClient;
let create: ReturnType<typeof vi.fn>;

function renderPhone(path = "/", seams: Partial<SortSeams> = {}) {
  return render(
    <ThemeProvider>
      <ToastProvider>
        <FactoryProvider checkLicence={async () => ({ state: "none", checkedAt: "x" })} passkeyPort={noWebAuthn}>
          <SortProvider client={client} writer={{ create }} me="Jonathan" refreshBalances={async () => {}} pollMs={60_000} {...seams}>
            <MemoryRouter initialEntries={[path]}>
              <Routed />
            </MemoryRouter>
          </SortProvider>
        </FactoryProvider>
      </ToastProvider>
    </ThemeProvider>,
  );
}

beforeEach(async () => {
  await Promise.all(db.tables.map((table) => table.clear()));
  localStorage.clear();
  localStorage.setItem("tradetracker-theme", "light");
  localStorage.setItem(SHORT_RULE_KEY, "cleanup");
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  tapSettings.ms = 0;
  backend = fakeAlerts();
  client = makeAlertsClient(BACKEND, key, backend.fetch);
  create = vi.fn(async () => "local-id");
  const ynab = new YnabRepository();
  await ynab.saveConnection({ budgetId: "b1", budgetName: "Our Budget" });
  await ynab.applyCategories(
    [
      groupOf("g1", "Food", [["c1", "Groceries", 212_000], ["c2", "Eating Out", 8_000]]),
      groupOf("g2", "Home", [["c3", "Household", 60_500]]),
    ],
    1,
  );
  await ynab.applyAccounts([accountOf("a1", "Chase Freedom"), accountOf("a2", "Citi Double")], 1);
  const family = new FamilyRepository();
  await family.addCard({ lastFour: "1234", owner: "Jonathan", accountId: "a1" });
  await family.addCard({ lastFour: "5678", owner: "Sarah", accountId: "a2" });
  await setFamilyOn(true);
  await setYnabOn(true);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const clockSpies: { mockRestore: () => void }[] = [];
afterEach(() => clockSpies.splice(0).forEach((spy) => spy.mockRestore()));
/**
 * The phone's deadline for a claim (TAKE_TIMEOUT_MS) taken off the real clock, so a slow host cannot let it pass between two
 * steps of a test: it passes only when the test says so. Call before the claim goes out.
 */
const heldTakeDeadline = () => {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const waiting = new Map<unknown, () => void>();
  const set = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number, ...args: unknown[]) => {
    if (ms !== TAKE_TIMEOUT_MS) return realSet(run, ms, ...args);
    // the handle of a timer that does nothing, so that clearing it says the claim was answered
    const handle = realSet(() => {}, 0);
    waiting.set(handle, run);
    return handle;
  }) as typeof setTimeout);
  const clear = vi.spyOn(globalThis, "clearTimeout").mockImplementation((handle) => {
    waiting.delete(handle);
    realClear(handle);
  });
  clockSpies.push(set, clear);
  return {
    /** the deadline of the claim now waiting passes */
    pass: async () => {
      await waitFor(() => expect(waiting.size).toBeGreaterThan(0));
      await act(async () => {
        const due = [...waiting.values()];
        waiting.clear();
        due.forEach((run) => run());
      });
    },
  };
};

describe("the Sort sheet", () => {
  it("his card's charge waits on his Home, opens the sheet with its facts, and Done writes it with the category and claims it", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "1234", when: WHEN });
    renderPhone();

    expect(await screen.findByRole("heading", { name: "Waiting · 1" })).toBeInTheDocument();
    const row = await screen.findByRole("link", { name: /\$43\.12.*Trader Joe's/ });
    await user.click(row);

    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Trader Joe's" });
    expect(sheet).toHaveAttribute("aria-modal", "true");
    expect(where()).toBe(`/sort/${alert.id}`);
    expect(within(sheet).getByText("•••• 1234 · Jonathan")).toBeInTheDocument();
    expect(within(sheet).getByText("Chase Freedom")).toBeInTheDocument();
    expect(within(sheet).getByText(/2:14 PM/)).toBeInTheDocument();

    // the categories with their balances; one too short for the charge in red, with how short
    const groceries = within(sheet).getByRole("radio", { name: "Groceries · $212 left" });
    const short = within(sheet).getByRole("radio", { name: "Eating Out · $8 left · short by $35.12" });
    expect(within(short).getByText("short by $35.12")).toHaveClass("text-red-600");
    expect(within(sheet).getByRole("button", { name: "Done" })).toBeDisabled();

    await user.click(groceries);
    expect(groceries).toHaveAttribute("aria-checked", "true");
    await user.type(within(sheet).getByLabelText("Memo"), "Weekly shop");
    expect(within(sheet).getByText("11 of 150")).toBeInTheDocument();
    await user.click(within(sheet).getByRole("button", { name: "Done" }));

    await waitFor(() => expect(where()).toBe("/"));
    expect(create).toHaveBeenCalledWith(
      { accountId: "a1", date: "2026-10-30", amount: 43.12, payeeName: "Trader Joe's", categoryId: "c1", memo: "Weekly shop" },
      { localId: `alert-${alert.id}` },
    );
    await waitFor(() => expect(backend.requests.some((r) => r.method === "DELETE" && r.path === `/api/alerts/${alert.id}`)).toBe(true));
    expect(backend.feed).toEqual([]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Waiting · 0" })).toBeInTheDocument();
    const sorted = await screen.findByRole("list", { name: "Sorted today" });
    expect(await screen.findByRole("heading", { name: "Sorted today · 1" })).toBeInTheDocument();
    expect(within(sorted).getByText(/Trader Joe's/)).toBeInTheDocument();
    expect(within(sorted).getByText("Jonathan")).toBeInTheDocument();
  });

  it("a split that does not add up to the amount cannot be Done, and shows what is left", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Target", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Target" });

    await user.click(await within(sheet).findByRole("button", { name: "Split" }));
    await user.selectOptions(within(sheet).getByLabelText("Category for part 1"), "c1");
    await user.type(within(sheet).getByLabelText("Amount for part 1"), "30");
    await user.selectOptions(within(sheet).getByLabelText("Category for part 2"), "c3");
    await user.type(within(sheet).getByLabelText("Amount for part 2"), "10");
    expect(within(sheet).getByText("$3.12 left to place")).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Done" })).toBeDisabled();

    await user.type(within(sheet).getByLabelText("Amount for part 2"), "0");
    expect(within(sheet).getByText("$86.88 too much")).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Done" })).toBeDisabled();

    await user.clear(within(sheet).getByLabelText("Amount for part 2"));
    await user.type(within(sheet).getByLabelText("Amount for part 2"), "13.12");
    expect(within(sheet).getByText("Adds up to $43.12")).toBeInTheDocument();
    await user.click(within(sheet).getByRole("button", { name: "Done" }));

    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toEqual({
      accountId: "a1",
      date: "2026-10-30",
      amount: 43.12,
      payeeName: "Target",
      splits: [
        { categoryId: "c1", amount: 30 },
        { categoryId: "c3", amount: 13.12 },
      ],
    });
  });

  it("a third part can be added and one removed; the remainder follows", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "20.00", merchant: "CVS", last4: "1234" });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$20.00 at CVS" });
    await user.click(await within(sheet).findByRole("button", { name: "Split" }));
    expect(within(sheet).getByText("$20.00 left to place")).toBeInTheDocument();
    await user.click(within(sheet).getByRole("button", { name: "Add a part" }));
    await user.type(within(sheet).getByLabelText("Amount for part 3"), "5");
    expect(within(sheet).getByText("$15.00 left to place")).toBeInTheDocument();
    await user.click(within(sheet).getByRole("button", { name: "Remove part 3" }));
    expect(within(sheet).queryByLabelText("Amount for part 3")).not.toBeInTheDocument();
    expect(within(sheet).getByText("$20.00 left to place")).toBeInTheDocument();
  });

  it("Later leaves it Waiting; Not mine hands it to the other person", async () => {
    const user = userEvent.setup();
    backend.receive({ kind: "charge", amount: "9.99", merchant: "Spotify", last4: "1234" });
    renderPhone();
    await user.click(await screen.findByRole("link", { name: /Spotify/ }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Later" }));
    await waitFor(() => expect(where()).toBe("/"));
    expect(await screen.findByRole("heading", { name: "Waiting · 1" })).toBeInTheDocument();
    expect(within(await screen.findByRole("list", { name: "Yours" })).getByText("Spotify")).toBeInTheDocument();

    await user.click(await screen.findByRole("link", { name: /Spotify/ }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Not mine" }));
    await waitFor(() => expect(where()).toBe("/"));
    expect(await screen.findByRole("heading", { name: "Waiting · 1" })).toBeInTheDocument();
    expect(within(await screen.findByRole("list", { name: "Sarah's" })).getByText("Spotify")).toBeInTheDocument();
    expect(await screen.findByText("Handed to Sarah")).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
    expect(backend.feed).toHaveLength(1);
  });

  it("opened from the ping before the feed answers: waits with a deadline, offers Try again, and gives up in plain words", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "1234" });
    let answer = false;
    const slow: AlertsClient = { ...client, list: (since) => (answer ? client.list(since) : new Promise(() => {})) };
    renderPhone(`/sort/${alert.id}`, { client: slow, feedTiming: { slowAfterMs: 600, tryAgainAfterMs: 1_200, timeoutMs: 1_800 } });

    const sheet = await screen.findByRole("dialog", { name: "Sort a charge" });
    expect(await within(sheet).findByText("Reading the family's charges…")).toBeInTheDocument();
    expect(await within(sheet).findByText("Still waiting for the backend…", undefined, { timeout: ASYNC_WAIT_MS })).toBeInTheDocument();
    expect(await within(sheet).findByRole("button", { name: "Try again" }, { timeout: ASYNC_WAIT_MS })).toBeInTheDocument();
    expect(await within(sheet).findByText("The backend did not answer in 2 seconds.", undefined, { timeout: ASYNC_WAIT_MS })).toBeInTheDocument();

    answer = true;
    await user.click(within(sheet).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("dialog", { name: "$43.12 at Trader Joe's" })).toBeInTheDocument();
  });

  it("the balances' read from YNAB has a deadline too: the kept balances stay, with Try again", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "1234" });
    let reads = 0;
    const refreshBalances = () => {
      reads += 1;
      return reads === 1 ? new Promise<void>(() => {}) : Promise.resolve();
    };
    renderPhone(`/sort/${alert.id}`, { refreshBalances, balanceTiming: { slowAfterMs: 600, tryAgainAfterMs: 1_200, timeoutMs: 1_800 } });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Trader Joe's" });
    expect(await within(sheet).findByText("Updating the balances from YNAB…")).toBeInTheDocument();
    expect(within(sheet).getByRole("radio", { name: "Groceries · $212 left" })).toBeInTheDocument();
    expect(await within(sheet).findByText("YNAB did not answer in 2 seconds; these balances are from before.", undefined, { timeout: ASYNC_WAIT_MS })).toBeInTheDocument();
    await user.click(within(sheet).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(within(sheet).queryByText(/these balances are from before/)).not.toBeInTheDocument());
    expect(reads).toBe(2);
  });

  it("a charge another phone already sorted says so", async () => {
    renderPhone("/sort/00000000000000ff");
    const sheet = await screen.findByRole("dialog", { name: "Sort a charge" });
    expect(await within(sheet).findByText("This charge is not waiting any more: it was sorted on another phone.")).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it("every control on the sheet is at least 48 px tall", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "1234" });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Trader Joe's" });
    await user.click(await within(sheet).findByRole("button", { name: "Split" }));
    const controls = [...within(sheet).queryAllByRole("button"), ...within(sheet).queryAllByRole("radio"), ...within(sheet).queryAllByRole("combobox"), ...within(sheet).queryAllByRole("textbox")];
    expect(controls.length).toBeGreaterThan(6);
    for (const control of controls) expect(control.className, control.textContent ?? "").toMatch(/\bmin-h-12\b/);
  });
});

describe("the Sort sheet: a credit-card payment is a transfer, not an expense (mw-6ww.148.53)", () => {
  beforeEach(async () => {
    const repo = new YnabRepository();
    await repo.applyAccounts([accountOf("a1", "Chase Checking"), accountOf("a3", "Chase Amazon", "creditCard"), accountOf("a4", "Chase Freedom", "creditCard")], 2);
    await repo.applyPayees([{ id: "tp3", name: "Transfer : Chase Amazon", deleted: false }, { id: "tp4", name: "Transfer : Chase Freedom", deleted: false }], 1);
  });

  it("$684.73 to 'Amazon & Whole Foods' on checking reads Transfer to Chase Amazon, asks for no category, and Done writes the transfer", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "684.73", merchant: "Amazon & Whole Foods", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$684.73 at Amazon & Whole Foods" });
    expect(await within(sheet).findByText("Transfer to Chase Amazon")).toBeInTheDocument();
    expect(within(sheet).queryByRole("radio")).not.toBeInTheDocument();
    expect(within(sheet).queryByText(/Stuff I Forgot to Budget For/)).not.toBeInTheDocument();
    expect(within(sheet).queryByRole("button", { name: "Split" })).not.toBeInTheDocument();
    const done = within(sheet).getByRole("button", { name: "Done" });
    expect(done).toBeEnabled();
    await user.click(done);
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create).toHaveBeenCalledWith(
      { accountId: "a1", date: "2026-10-30", amount: 684.73, transfer: { accountId: "a3", payeeId: "tp3" } },
      { localId: `alert-${alert.id}` },
    );
    expect(localStorage.getItem(LEARNED_KEY)).toBeNull();
  });

  it("a wrong guess turns back into an expense with the categories, and Done writes the category (not a transfer)", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "684.73", merchant: "Amazon & Whole Foods", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$684.73 at Amazon & Whole Foods" });
    await within(sheet).findByText("Transfer to Chase Amazon");
    await user.click(within(sheet).getByRole("button", { name: "Not a transfer" }));
    expect(within(sheet).queryByText("Transfer to Chase Amazon")).not.toBeInTheDocument();
    await user.click(await within(sheet).findByRole("radio", { name: /Household/ }));
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    const input = create.mock.calls[0]![0] as Record<string, unknown>;
    expect(input).toMatchObject({ accountId: "a1", amount: 684.73, categoryId: "c3" });
    expect(input).not.toHaveProperty("transfer");
  });

  it("a payment that names no card asks which one, and Done waits for the choice", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "120.00", merchant: "Chase Bank bill", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$120.00 at Chase Bank bill" });
    const which = await within(sheet).findByLabelText("Which card");
    expect(within(sheet).getByRole("button", { name: "Done" })).toBeDisabled();
    // the line names the "Which card" select, which is in the sheet's short transfer view, with no category list to scroll past
    expect(within(sheet.querySelector<HTMLElement>("[data-sheet-footer]")!).getByText("Choose which card this pays.")).toBeInTheDocument();
    expect(within(sheet).queryByRole("radio")).not.toBeInTheDocument();
    await user.selectOptions(which, "a4");
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toMatchObject({ transfer: { accountId: "a4", payeeId: "tp4" } });
  });

  // mw-6ww.148.59: his $684.73 charge on •••• 4944 still read as an expense
  it("a card number the book has no account for is offered the transfer too, and Done writes it once he has chosen the account", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "684.73", merchant: "Amazon & Whole Foods", last4: "4944", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$684.73 at Amazon & Whole Foods" });
    expect(await within(sheet).findByText("Transfer to Chase Amazon")).toBeInTheDocument();
    expect(within(sheet).queryByText(/Stuff I Forgot to Budget For/)).not.toBeInTheDocument();
    await user.selectOptions(within(sheet).getByLabelText(/account/i), "a1");
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toMatchObject({ accountId: "a1", transfer: { accountId: "a3", payeeId: "tp3" } });
    await doneIsOver();
  });

  it("the payment arriving on the card itself reads Transfer from the one checking account and is written on that account", async () => {
    const user = userEvent.setup();
    // one cash account only: with two he is asked Paid from
    await new YnabRepository().applyAccounts([{ ...accountOf("a2", "Citi Double"), deleted: true }], 3);
    const alert = backend.receive({ kind: "charge", amount: "684.73", merchant: "Payment Thank You", last4: "4944", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$684.73 at Payment Thank You" });
    await user.selectOptions(await within(sheet).findByLabelText(/account/i), "a3");
    expect(await within(sheet).findByText("Transfer from Chase Checking")).toBeInTheDocument();
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toMatchObject({ accountId: "a1", amount: 684.73, transfer: { accountId: "a3", payeeId: "tp3" } });
    await doneIsOver();
  });

  it("the payment arriving on the card itself with two cash accounts asks Paid from, and Done waits for the choice", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "684.73", merchant: "Payment Thank You", last4: "4944", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$684.73 at Payment Thank You" });
    await user.selectOptions(await within(sheet).findByLabelText(/account/i), "a3");
    const paidFrom = await within(sheet).findByLabelText("Paid from");
    expect(within(sheet).getByRole("button", { name: "Done" })).toBeDisabled();
    // the line names the "Paid from" select, which is in the sheet's short transfer view
    expect(within(sheet.querySelector<HTMLElement>("[data-sheet-footer]")!).getByText("Choose which account paid it.")).toBeInTheDocument();
    expect(within(sheet).queryByRole("radio")).not.toBeInTheDocument();
    await user.selectOptions(paidFrom, "a2");
    expect(await within(sheet).findByText("Transfer from Citi Double")).toBeInTheDocument();
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toMatchObject({ accountId: "a2", amount: 684.73, transfer: { accountId: "a3", payeeId: "tp3" } });
    await doneIsOver();
  });

  it("an ordinary merchant on the same checking account is still sorted by category", async () => {
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Trader Joe's" });
    expect(await within(sheet).findByRole("radio", { name: /Groceries/ })).toBeInTheDocument();
    expect(within(sheet).queryByText(/Transfer to/)).not.toBeInTheDocument();
  });
});

// mw-6ww.148.66: his $684.73 payment, already a transfer in his YNAB, read on the sheet as 'A charge' (the alert names no merchant)
describe("the Sort sheet: a payment YNAB already holds as a transfer is shown as that transfer (mw-6ww.148.66)", () => {
  let held: FakeYnab;
  const PAID = new Date(2026, 10, 18, 21, 47).toISOString();
  const tx = (id: string, account: string, amount: number, payee: string, to: string, date = "2026-11-18"): FakeYnabTransaction => ({ id, account_id: account, date, amount, payee_name: payee, category_id: null, transfer_account_id: to });
  const seams = (): Partial<SortSeams> => ({ refreshTally: () => refreshTally(createYnabClient("good", held.fetch), { now: Date.parse("2026-11-20T12:00:00Z") }) });

  beforeEach(async () => {
    const repo = new YnabRepository();
    await repo.applyAccounts(
      [
        { ...accountOf("a1", "Chase Freedom"), deleted: true },
        { ...accountOf("a2", "Citi Double"), deleted: true },
        accountOf("pnc", "PNC Checking"),
        accountOf("td", "TD Bank Checking"),
        accountOf("sav", "PNC Savings", "savings"),
        accountOf("awf", "Amazon & Whole Foods", "creditCard"),
        accountOf("tgt", "Target", "creditCard"),
      ],
      2,
    );
    await repo.applyPayees([{ id: "tp-awf", name: "Transfer : Amazon & Whole Foods", deleted: false, transfer_account_id: "awf" }], 1);
    held = fakeYnab("good", [{ id: "b1", name: "Our Budget", categoryGroups: [], accounts: [], payees: [] }]);
    held.transactions.push(
      tx("h1", "pnc", -684_730, "Transfer : Amazon & Whole Foods", "awf"),
      tx("h2", "awf", 684_730, "Transfer : PNC Checking", "pnc"),
    );
  });

  const showsHeldTransfer = async (alertId: string) => {
    const sheet = await screen.findByRole("dialog", { name: "$684.73 at A charge" });
    expect(await within(sheet).findByText("Transfer from PNC Checking to Amazon & Whole Foods")).toBeInTheDocument();
    expect(within(sheet).queryByRole("radio")).not.toBeInTheDocument();
    expect(within(sheet).queryByText(/Stuff I Forgot to Budget For/)).not.toBeInTheDocument();
    expect(within(sheet).queryByRole("button", { name: "Split" })).not.toBeInTheDocument();
    expect(alertId).toBeTruthy();
    return sheet;
  };

  it("on a card number the book has no account for (4944), no merchant: the transfer YNAB holds, no category, and Done writes nothing to YNAB", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "684.73", last4: "4944", when: PAID });
    renderPhone(`/sort/${alert.id}`, seams());
    const sheet = await showsHeldTransfer(alert.id);
    const done = within(sheet).getByRole("button", { name: "Done" });
    await waitFor(() => expect(done).toBeEnabled());
    await user.click(done);
    await waitFor(() => expect(where()).toBe("/"));
    expect(create).not.toHaveBeenCalled();
    expect(localStorage.getItem(LEARNED_KEY)).toBeNull();
  });

  it("on the Amazon & Whole Foods card itself (4944 mapped to it): the same transfer, picker of cash accounts not needed, nothing written", async () => {
    const user = userEvent.setup();
    await new FamilyRepository().addCard({ lastFour: "4944", owner: "Jonathan", accountId: "awf" });
    const alert = backend.receive({ kind: "charge", amount: "684.73", last4: "4944", when: PAID });
    renderPhone(`/sort/${alert.id}`, seams());
    const sheet = await showsHeldTransfer(alert.id);
    expect(within(sheet).queryByLabelText("Paid from")).not.toBeInTheDocument();
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(where()).toBe("/"));
    expect(create).not.toHaveBeenCalled();
  });

  it("a transfer YNAB holds, read while Done is being sent, does not take the category's place (mw-mr4xgrw.149)", async () => {
    const user = userEvent.setup();
    await new FamilyRepository().addCard({ lastFour: "4944", owner: "Jonathan", accountId: "awf" });
    const alert = backend.receive({ kind: "charge", amount: "684.73", last4: "4944", when: PAID });
    let release: () => Promise<void> = async () => {};
    const read = seams().refreshTally!;
    const refresh = () => new Promise<void>((resolve) => (release = () => read().then(resolve)));
    let fail: () => void = () => {};
    create.mockImplementationOnce(() => new Promise((_, reject) => (fail = () => reject(new Error("This phone could not keep the transaction.")))));
    renderPhone(`/sort/${alert.id}`, { refreshTally: refresh });
    const sheet = await screen.findByRole("dialog", { name: "$684.73 at A charge" });
    await user.click(await within(sheet).findByRole("radio", { name: /Household/ }));
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));

    await act(() => release());
    expect(within(sheet).queryByText(/^Transfer from/)).not.toBeInTheDocument();
    expect(within(sheet).getByRole("radio", { name: /Household/ })).toHaveAttribute("aria-checked", "true");

    // the write failed: nothing is sending any more, and what YNAB holds is shown, as it is over a category picked by hand
    await act(async () => fail());
    expect(await within(sheet).findByText("Transfer from PNC Checking to Amazon & Whole Foods")).toBeInTheDocument();
  });

  it("a note fails after leaving: a transfer YNAB holds stays under Not saved through a feed read, and Try again notes it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const user = userEvent.setup();
    await new FamilyRepository().addCard({ lastFour: "4944", owner: "Jonathan", accountId: "awf" });
    const alert = backend.receive({ kind: "charge", amount: "684.73", last4: "4944", when: PAID });
    renderPhone(`/sort/${alert.id}`, seams());
    const sheet = await showsHeldTransfer(alert.id);
    const real = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k, v) {
      if (k === SORTED_KEY) throw new Error("no room");
      real.call(this, k, v);
    });
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    const words = "$684.73 at A charge was entered in YNAB, but this phone could not note it.";
    expect(await screen.findAllByText(words)).not.toHaveLength(0);
    await act(() => void window.dispatchEvent(new Event("online")));
    expect(screen.getAllByText(words)).not.toHaveLength(0);

    full.mockRestore();
    const gone = screen.getByRole("dialog", { name: "Sort a charge" });
    await user.click(within(gone).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText(words)).not.toBeInTheDocument());
    expect(create).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("a charge of the same amount that YNAB holds no transfer for is still sorted by category", async () => {
    held.transactions.length = 0;
    const alert = backend.receive({ kind: "charge", amount: "684.73", last4: "4944", when: PAID });
    renderPhone(`/sort/${alert.id}`, seams());
    const sheet = await screen.findByRole("dialog", { name: "$684.73 at A charge" });
    expect(await within(sheet).findByRole("radio", { name: /Groceries/ })).toBeInTheDocument();
    expect(within(sheet).queryByText(/^Transfer/)).not.toBeInTheDocument();
  });
});

// mw-6ww.148.70: one judge for the sheet and Home's Waiting
describe("the Sort sheet: a transaction not kept in plain words (mw-mr4xgrw.209)", () => {
  const PLAIN = "This phone could not keep the transaction. Try again.";
  const INTERNAL = "DatabaseClosedError: Database has been closed";

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const doneOnDunkin = async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: new Date().toISOString() });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
    const done = within(sheet).getByRole("button", { name: "Done" });
    await waitFor(() => expect(done).toBeEnabled());
    await user.click(done);
    return { user, sheet };
  };
  const noInternals = () => {
    expect(document.body).not.toHaveTextContent("Database");
    expect(console.error).toHaveBeenCalled();
  };

  it("says so on the sheet when the database refuses the outbox write, and keeps the plain words as the reason", async () => {
    create.mockRejectedValueOnce(new Dexie.DatabaseClosedError(INTERNAL));
    const { user, sheet } = await doneOnDunkin();
    expect(await within(sheet).findByText(PLAIN)).toBeInTheDocument();
    noInternals();
    expect(localStorage.getItem(UNSAVED_KEY)).not.toContain("Database");
    await user.click(within(sheet).getByRole("button", { name: "Later" }));
    const line = await screen.findByRole("region", { name: "Not saved" });
    expect(within(line).getByText(PLAIN)).toBeInTheDocument();
  });

  it("says so on the sheet when the database refuses the note of what was written", async () => {
    vi.spyOn(unsaved, "noteWritten").mockRejectedValueOnce(new Dexie.DatabaseClosedError(INTERNAL));
    await doneOnDunkin();
    const gone = await screen.findByRole("dialog", { name: "Sort a charge" });
    expect(within(gone).getByText("$8.50 at Dunkin' was entered in YNAB, but this phone could not note it.")).toBeInTheDocument();
    noInternals();
  });

  it("keeps the earlier reason when the database refuses Try again", async () => {
    create.mockRejectedValueOnce(new Error("YNAB did not accept this one."));
    const { user, sheet } = await doneOnDunkin();
    await within(sheet).findByText("YNAB did not accept this one.");
    await user.click(within(sheet).getByRole("button", { name: "Later" }));
    const line = await screen.findByRole("region", { name: "Not saved" });
    create.mockRejectedValueOnce(new Dexie.DatabaseClosedError(INTERNAL));
    await user.click(within(line).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(within(line).getByRole("button", { name: "Try again" })).toBeEnabled());
    expect(within(line).getByText("YNAB did not accept this one.")).toBeInTheDocument();
    noInternals();
  });

  it.each([
    ["a Dexie error", new Dexie.DatabaseClosedError(INTERNAL), "This phone could not do that. These balances are from before."],
    ["a DOMException", new DOMException("The transaction was aborted.", "AbortError"), "This phone could not do that. These balances are from before."],
    ["a TypeError", new TypeError("Cannot read properties of undefined"), "This phone could not do that. These balances are from before."],
    [
      "an unreached YNAB",
      new YnabError("Could not reach YNAB. Check the connection and try again."),
      "Could not reach YNAB. Check the connection and try again. These balances are from before.",
    ],
  ])("phone failed, not YNAB: the balances failing with %s", async (_name, failure, words) => {
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: new Date().toISOString() });
    renderPhone(`/sort/${alert.id}`, {
      refreshBalances: async () => {
        throw failure;
      },
    });
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    expect(await within(sheet).findByText(words)).toBeInTheDocument();
    noInternals();
  });
});

describe("a card payment is judged a Transfer by one rule: the sheet and Waiting agree (mw-6ww.148.70)", () => {
  const PAID = new Date(2026, 10, 18, 21, 47).toISOString();
  const keepTally = (payees: Record<string, Record<string, number>>, transfers: { from: string; to: string; date: string; amount: number }[] = []) =>
    localStorage.setItem(TALLY_KEY, JSON.stringify({ budgetId: "b1", since: "2024-11-01", readAt: Date.now(), payees, transfers }));

  beforeEach(async () => {
    const repo = new YnabRepository();
    await repo.applyAccounts(
      [
        { ...accountOf("a1", "Chase Freedom"), deleted: true },
        { ...accountOf("a2", "Citi Double"), deleted: true },
        accountOf("pnc", "PNC Checking"),
        accountOf("awf", "Amazon & Whole Foods", "creditCard"),
      ],
      2,
    );
    await new FamilyRepository().addCard({ lastFour: "1234", owner: "Jonathan", accountId: "pnc" });
  });

  const withPayee = () => new YnabRepository().applyPayees([{ id: "tp-awf", name: "Transfer : Amazon & Whole Foods", deleted: false, transfer_account_id: "awf" }], 1);

  // mw-6ww.148.61
  it("a merchant already in his tally as an expense, named exactly like the card, is still offered the Transfer, with Not a transfer", async () => {
    await withPayee();
    keepTally({ "Amazon & Whole Foods": { c1: 3 } });
    const alert = backend.receive({ kind: "charge", amount: "684.73", merchant: "Amazon & Whole Foods", last4: "1234", when: PAID });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$684.73 at Amazon & Whole Foods" });
    expect(await within(sheet).findByText("Transfer to Amazon & Whole Foods")).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Not a transfer" })).toBeInTheDocument();
    expect(within(sheet).queryByRole("radio")).not.toBeInTheDocument();
  });

  // mw-6ww.148.63
  it("a card payment whose card has no transfer payee says so, and still offers the categories", async () => {
    const alert = backend.receive({ kind: "charge", amount: "684.73", merchant: "Amazon & Whole Foods", last4: "1234", when: PAID });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$684.73 at Amazon & Whole Foods" });
    expect(await within(sheet).findByText("Transfer payee missing for Amazon & Whole Foods")).toBeInTheDocument();
    expect(await within(sheet).findByRole("radio", { name: /Groceries/ })).toBeInTheDocument();
  });

  // mw-6ww.148.68
  it("Home's Waiting draws a payment YNAB already holds as that transfer before the sheet is opened", async () => {
    await withPayee();
    keepTally({}, [{ from: "pnc", to: "awf", date: "2026-11-18", amount: 684.73 }]);
    backend.receive({ kind: "charge", amount: "684.73", last4: "1234", when: PAID });
    renderPhone("/");
    const row = await screen.findByRole("link", { name: /\$684\.73.*A charge/ });
    expect(await within(row).findByText("Transfer from PNC Checking to Amazon & Whole Foods")).toBeInTheDocument();
  });

  it("Home's Waiting reads a card payment by its name as a transfer, and a missing payee as a missing payee, as the sheet does", async () => {
    keepTally({});
    backend.receive({ kind: "charge", amount: "684.73", merchant: "Amazon & Whole Foods", last4: "1234", when: PAID });
    renderPhone("/");
    const row = await screen.findByRole("link", { name: /\$684\.73.*Amazon & Whole Foods/ });
    expect(await within(row).findByText("Transfer payee missing for Amazon & Whole Foods")).toBeInTheDocument();
    await withPayee();
    expect(await within(row).findByText("Transfer to Amazon & Whole Foods")).toBeInTheDocument();
  });

  it("an ordinary charge in Waiting has no transfer line", async () => {
    await withPayee();
    keepTally({});
    backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "1234", when: PAID });
    renderPhone("/");
    const row = await screen.findByRole("link", { name: /Trader Joe's/ });
    await waitFor(() => expect(within(row).queryByText(/^Transfer/)).not.toBeInTheDocument());
  });
});

describe("the Sort sheet and a double tap", () => {
  it("the second tap of the one that opened the sheet, landing on the dimmed page, does not close it", async () => {
    tapSettings.ms = 300;
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "1234" });
    renderPhone();
    const row = await screen.findByRole("link", { name: /Trader Joe's/ });
    const { twoTaps } = await import("pwa-kit/tap/testing");
    const { second } = await twoTaps(row, () => document.querySelector(".bg-black\\/40"));
    expect(second).not.toBeNull();
    expect(await screen.findByRole("dialog", { name: "$43.12 at Trader Joe's" })).toBeInTheDocument();
    expect(where()).toBe(`/sort/${alert.id}`);
  });
});

describe("the Sort sheet: the first Done of the family takes the charge", () => {
  it("a Done after another phone took the charge writes nothing and says it was sorted on another phone", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234" });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    // her phone's Done claims it while his sheet is open
    expect(await makeAlertsClient(BACKEND, new Uint8Array(32).fill(9), backend.fetch).claim(alert.id)).toBe(true);

    await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    expect(await screen.findByText("This charge is not waiting any more: it was sorted on another phone.")).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
  });

  it("a Done with the backend out of reach still queues the write, and keeps the claim to send later", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234" });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    backend.refuse = { status: 503 };
    await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(where()).toBe("/"));
    expect(create).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(JSON.parse(localStorage.getItem(PENDING_CLAIMS_KEY) ?? "[]")).toEqual([alert.id]));
    expect(await screen.findByRole("heading", { name: "Waiting · 0" })).toBeInTheDocument();
  });

  // mw-06ggew.42: the first Done, back late, closed whatever sheet he had open by then
  it("a Done answering after Later, with another charge open, writes its charge once and leaves that sheet open (mw-mr4xgrw.85)", async () => {
    const user = userEvent.setup();
    const first = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: WHEN });
    const second = backend.receive({ kind: "charge", amount: "9.99", merchant: "Spotify", last4: "1234", when: WHEN });
    let answerTake: () => void = () => {};
    const slow: AlertsClient = { ...client, claim: (id) => new Promise<boolean>((resolve) => (answerTake = () => resolve(client.claim(id)))) };
    heldTakeDeadline();
    renderPhone("/", { client: slow });

    await user.click(await screen.findByRole("link", { name: /Dunkin'/ }));
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await user.click(within(sheet).getByRole("button", { name: "Later" }));
    await user.click(await screen.findByRole("link", { name: /Spotify/ }));
    await screen.findByRole("dialog", { name: "$9.99 at Spotify" });

    answerTake();
    await waitFor(() => expect(readHistory("Dunkin'")).toHaveLength(1));
    // a close the late Done asked for is drawn a tick later: give it that tick before looking
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![1]).toEqual({ localId: `alert-${first.id}` });
    expect(where()).toBe(`/sort/${second.id}`);
    expect(screen.getByRole("dialog", { name: "$9.99 at Spotify" })).toBeInTheDocument();
  });
});

describe("the Sort sheet with the AI's suggestion", () => {
  const ask = (answer: SortChargeAnswer) => vi.fn<SortChargeAsk>(async () => answer);

  it("opens with the suggestion ready and its why in a line; Done writes it", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "1234", when: WHEN });
    recordCharge("Trader Joe's", 38, [{ category: "Groceries", amount: 38 }]);
    const suggest = ask({ category: "Groceries", why: "The last charge here went to Groceries." });
    renderPhone(`/sort/${alert.id}`, { suggest });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Trader Joe's" });

    expect(await within(sheet).findByText("The last charge here went to Groceries.")).toBeInTheDocument();
    expect(within(sheet).getByRole("radio", { name: "Groceries · $212 left" })).toHaveAttribute("aria-checked", "true");
    // the request: the charge, the categories by name with what is left, and the history; no YNAB ids
    expect(suggest).toHaveBeenCalledTimes(1);
    expect(suggest.mock.calls[0]![0]).toEqual({
      merchant: "Trader Joe's",
      amount: 43.12,
      owner: "Jonathan",
      categories: [{ name: "Eating Out", left: 8 }, { name: "Groceries", left: 212 }, { name: "Household", left: 60.5 }],
      history: [{ amount: 38, category: "Groceries" }],
      tally: [],
    });

    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toMatchObject({ amount: 43.12, categoryId: "c1" });
    // what this charge was sorted into is kept for the next suggestion at the merchant
    expect(readHistory("Trader Joe's")[0]).toEqual({ amount: 43.12, category: "Groceries" });
  });

  it("the suggestion says how much is available in its category with no tap, in the words of the category row (mw-mr4xgrw.47)", async () => {
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Dunkin'", last4: "1234" });
    renderPhone(`/sort/${alert.id}`, { suggest: ask({ category: "Groceries", why: "Usual." }) });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Dunkin'" });
    // already chosen in the list, and the banner carries the same figure the row does
    const banner = (await within(sheet).findByText("Usual.")).closest("[role=status]") as HTMLElement;
    expect(within(sheet).getByRole("radio", { name: "Groceries · $212 left" })).toHaveAttribute("aria-checked", "true");
    expect(banner).toHaveTextContent("Groceries · $212 left");
  });

  it("a suggested category the charge would overspend says short by in the banner too (mw-mr4xgrw.47)", async () => {
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Dunkin'", last4: "1234" });
    renderPhone(`/sort/${alert.id}`, { suggest: ask({ category: "Eating Out", why: "Coffee." }) });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Dunkin'" });
    const banner = (await within(sheet).findByText("Coffee.")).closest("[role=status]") as HTMLElement;
    expect(within(sheet).getByRole("radio", { name: "Eating Out · $8 left · short by $35.12" })).toHaveAttribute("aria-checked", "true");
    expect(banner).toHaveTextContent("Eating Out · $8 left · short by $35.12");
  });

  it("a split suggestion says what is available in each of its categories (mw-mr4xgrw.47)", async () => {
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Target", last4: "1234" });
    const split = [{ category: "Groceries", amount: 30 }, { category: "Eating Out", amount: 13.12 }];
    renderPhone(`/sort/${alert.id}`, { suggest: ask({ split, why: "Food and a coffee." }) });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Target" });
    const banner = (await within(sheet).findByText("Food and a coffee.")).closest("[role=status]") as HTMLElement;
    expect(banner).toHaveTextContent("Groceries · $212 left");
    expect(banner).toHaveTextContent("Eating Out · $8 left · short by $5.12");
  });

  it("a merchant never seen in Groceries is suggested Stuff I Forgot to Budget For, not Groceries, saying so (his words, 2026-11-11)", async () => {
    await new YnabRepository().applyCategories(
      [
        groupOf("g1", "Food", [["c1", "Groceries", 212_000], ["c2", "Eating Out", 8_000]]),
        groupOf("g2", "Home", [["c3", "Household", 60_500]]),
        groupOf("g3", "Surprises", [["c4", "Stuff I Forgot to Budget For", 5_000]]),
      ],
      2,
    );
    const alert = backend.receive({ kind: "charge", amount: "17.90", merchant: "SQ *ZQX 4471", last4: "1234" });
    renderPhone(`/sort/${alert.id}`, { suggest: ask({ category: "Groceries", why: "A guess: everyday spending." }) });
    const sheet = await screen.findByRole("dialog", { name: "$17.90 at SQ *ZQX 4471" });
    expect(await within(sheet).findByText(/New to Groceries here, so Stuff I Forgot to Budget For\./)).toBeInTheDocument();
    expect(within(sheet).getByRole("radio", { name: /Stuff I Forgot to Budget For/ })).toHaveAttribute("aria-checked", "true");
    expect(within(sheet).queryByRole("radio", { name: /Groceries/ })).not.toBeInTheDocument();
  });

  it("opens narrowed to the suggested category: selected, its why kept, the memo shown, and no other row (mw-mr4xgrw.62)", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`, { suggest: ask({ category: "Groceries", why: "18 of 18 here went to Groceries." }) });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Trader Joe's" });
    expect(await within(sheet).findByText("18 of 18 here went to Groceries.")).toBeInTheDocument();
    expect(within(sheet).getAllByRole("radio")).toHaveLength(1);
    expect(within(sheet).getByRole("radio", { name: "Groceries · $212 left" })).toHaveAttribute("aria-checked", "true");
    expect(within(sheet).queryByRole("radio", { name: /Eating Out/ })).not.toBeInTheDocument();
    await user.type(within(sheet).getByLabelText("Memo"), "weekly shop");
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toMatchObject({ categoryId: "c1", memo: "weekly shop" });
  });

  it("the X on the chosen row clears it and brings the full list back, nothing chosen, the memo kept (mw-mr4xgrw.62)", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`, { suggest: ask({ category: "Groceries", why: "18 of 18 here went to Groceries." }) });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Trader Joe's" });
    await within(sheet).findByText("18 of 18 here went to Groceries.");
    await user.type(within(sheet).getByLabelText("Memo"), "weekly shop");
    await user.click(within(sheet).getByRole("button", { name: "Show all categories" }));
    expect(within(sheet).getAllByRole("radio")).toHaveLength(3);
    expect(within(sheet).getAllByRole("radio").every((r) => r.getAttribute("aria-checked") === "false")).toBe(true);
    expect(within(sheet).getByRole("button", { name: "Done" })).toBeDisabled();
    expect(within(sheet).queryByRole("button", { name: "Show all categories" })).not.toBeInTheDocument();
    expect(within(sheet).getByLabelText("Memo")).toHaveValue("weekly shop");
    // choosing another row works as before
    await user.click(within(sheet).getByRole("radio", { name: /Eating Out/ }));
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toMatchObject({ categoryId: "c2", memo: "weekly shop" });
  });

  it("with no suggestion the sheet opens with the full list and no X (mw-mr4xgrw.62)", async () => {
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234" });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await within(sheet).findByRole("radio", { name: /Eating Out/ });
    expect(within(sheet).getAllByRole("radio")).toHaveLength(3);
    expect(within(sheet).queryByRole("button", { name: "Show all categories" })).not.toBeInTheDocument();
  });

  it("a tap on another category changes the suggestion", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234" });
    renderPhone(`/sort/${alert.id}`, { suggest: ask({ category: "Groceries", why: "A guess." }) });
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await within(sheet).findByText("A guess.");
    await user.click(within(sheet).getByRole("button", { name: "Show all categories" }));
    await user.click(within(sheet).getByRole("radio", { name: /Eating Out/ }));
    expect(within(sheet).getByRole("radio", { name: /Eating Out/ })).toHaveAttribute("aria-checked", "true");
    expect(within(sheet).getByRole("radio", { name: /Groceries/ })).toHaveAttribute("aria-checked", "false");
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toMatchObject({ categoryId: "c2" });
  });

  it("a split suggestion opens the split filled in, and Done writes the parts", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Target", last4: "1234" });
    const split = [{ category: "Groceries", amount: 30 }, { category: "Household", amount: 13.12 }];
    renderPhone(`/sort/${alert.id}`, { suggest: ask({ split, why: "Target is food and the house." }) });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Target" });
    expect(await within(sheet).findByText("Target is food and the house.")).toBeInTheDocument();
    expect(within(sheet).getByLabelText("Category for part 1")).toHaveValue("c1");
    expect(within(sheet).getByLabelText("Amount for part 1")).toHaveValue("30.00");
    expect(within(sheet).getByLabelText("Category for part 2")).toHaveValue("c3");
    expect(within(sheet).getByLabelText("Amount for part 2")).toHaveValue("13.12");
    expect(within(sheet).getByText("Adds up to $43.12")).toBeInTheDocument();
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0].splits).toEqual([{ categoryId: "c1", amount: 30 }, { categoryId: "c3", amount: 13.12 }]);
    expect(readHistory("Target")[0]).toEqual({ amount: 43.12, split });
  });

  it("while the mill answers the sheet works by hand, and a late answer does not undo a choice", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234" });
    let answer: (a: SortChargeAnswer) => void = () => {};
    const suggest = vi.fn<SortChargeAsk>(() => new Promise<SortChargeAnswer>((resolve) => (answer = resolve)));
    renderPhone(`/sort/${alert.id}`, { suggest });
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    expect(await within(sheet).findByText("Asking for a suggestion…")).toBeInTheDocument();
    await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
    answer({ category: "Groceries", why: "Usual." });
    await waitFor(() => expect(within(sheet).queryByText("Asking for a suggestion…")).not.toBeInTheDocument());
    expect(within(sheet).getByRole("radio", { name: /Eating Out/ })).toHaveAttribute("aria-checked", "true");
    expect(within(sheet).queryByText("Usual.")).not.toBeInTheDocument();
  });

  it("the mill slow past its deadline: the sheet says so and works by hand, and the wait goes on", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234" });
    let signal: AbortSignal | undefined;
    const suggest = vi.fn<SortChargeAsk>((_request, s) => {
      signal = s;
      return new Promise<SortChargeAnswer>(() => {});
    });
    renderPhone(`/sort/${alert.id}`, { suggest, suggestTimeoutMs: 300 });
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    expect(await within(sheet).findByText("The suggestion is taking too long. Choose by hand.")).toBeInTheDocument();
    expect(signal?.aborted).toBe(false);
    expect(within(sheet).queryByText("Asking for a suggestion…")).not.toBeInTheDocument();
    await user.click(within(sheet).getByRole("radio", { name: /Eating Out/ }));
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toMatchObject({ categoryId: "c2" });
  });

  it("an answer after the deadline, with nothing chosen, still fills the sheet and clears the notice (mw-mr4xgrw.40)", async () => {
    const alert = backend.receive({ kind: "charge", amount: "131.22", merchant: "JONES FAMILY FARMS, LL SHELTON USA", last4: "8235" });
    let answer: (a: SortChargeAnswer) => void = () => {};
    const suggest = vi.fn<SortChargeAsk>(() => new Promise<SortChargeAnswer>((resolve) => (answer = resolve)));
    renderPhone(`/sort/${alert.id}`, { suggest, suggestTimeoutMs: 300 });
    const sheet = await screen.findByRole("dialog", { name: "$131.22 at JONES FAMILY FARMS, LL SHELTON USA" });
    expect(await within(sheet).findByText("The suggestion is taking too long. Choose by hand.")).toBeInTheDocument();
    answer({ category: "Groceries", why: "A farm; food." });
    await waitFor(() => expect(within(sheet).queryByText("The suggestion is taking too long. Choose by hand.")).not.toBeInTheDocument());
    expect(within(sheet).getByRole("radio", { name: /Groceries/ })).toHaveAttribute("aria-checked", "true");
    expect(within(sheet).getByText("A farm; food.")).toBeInTheDocument();
  });

  it("an answer after the deadline, after he has chosen, does not touch his choice (mw-mr4xgrw.40)", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234" });
    let answer: (a: SortChargeAnswer) => void = () => {};
    const suggest = vi.fn<SortChargeAsk>(() => new Promise<SortChargeAnswer>((resolve) => (answer = resolve)));
    renderPhone(`/sort/${alert.id}`, { suggest, suggestTimeoutMs: 300 });
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    expect(await within(sheet).findByText("The suggestion is taking too long. Choose by hand.")).toBeInTheDocument();
    await user.click(within(sheet).getByRole("radio", { name: /Eating Out/ }));
    answer({ category: "Groceries", why: "Usual." });
    await waitFor(() => expect(within(sheet).queryByText("The suggestion is taking too long. Choose by hand.")).not.toBeInTheDocument());
    expect(within(sheet).getByRole("radio", { name: /Eating Out/ })).toHaveAttribute("aria-checked", "true");
    expect(within(sheet).getByRole("radio", { name: /Groceries/ })).toHaveAttribute("aria-checked", "false");
    expect(within(sheet).queryByText("Usual.")).not.toBeInTheDocument();
  });

  it("no licence: the mill refuses with NotAllowed and nothing is shown of it", async () => {
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234" });
    const suggest = vi.fn<SortChargeAsk>(async () => {
      throw new NotAllowed("unlicensed");
    });
    renderPhone(`/sort/${alert.id}`, { suggest });
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await waitFor(() => expect(suggest).toHaveBeenCalled());
    await waitFor(() => expect(within(sheet).queryByText("Asking for a suggestion…")).not.toBeInTheDocument());
    expect(within(sheet).queryByText(/suggest/i)).not.toBeInTheDocument();
    expect(within(sheet).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Done" })).toBeDisabled();
    expect(within(sheet).getAllByRole("radio").every((r) => r.getAttribute("aria-checked") === "false")).toBe(true);
  });

  it("with no factory key or licence the sheet makes no call and works as before", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234" });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await within(sheet).findByRole("radio", { name: /Eating Out/ });
    expect(within(sheet).queryByText(/suggest/i)).not.toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a suggestion naming a category the budget does not have is not shown", async () => {
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234" });
    const suggest = ask({ category: "Boats", why: "Anchors." });
    renderPhone(`/sort/${alert.id}`, { suggest });
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await waitFor(() => expect(suggest).toHaveBeenCalled());
    await waitFor(() => expect(within(sheet).queryByText("Asking for a suggestion…")).not.toBeInTheDocument());
    expect(within(sheet).queryByText("Anchors.")).not.toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Done" })).toBeDisabled();
  });
});

describe("the Sort sheet suggests what a merchant NORMALLY goes to, and learns a change of his (mw-mr4xgrw.41)", () => {
  let ynabBudget: FakeYnab;
  let n = 0;
  const charges = (count: number, payee: string, categoryId: string | null, over: Partial<FakeYnabTransaction> = {}): FakeYnabTransaction[] =>
    Array.from({ length: count }, () => ({ id: `y${++n}`, account_id: "a1", date: "2026-06-01", amount: -20_000, payee_name: payee, category_id: categoryId, ...over }));
  const seams = (suggest: SortChargeAsk): Partial<SortSeams> => ({
    suggest,
    refreshTally: () => refreshTally(createYnabClient("good", ynabBudget.fetch)),
  });
  const never = () => vi.fn<SortChargeAsk>(async () => ({ category: "Groceries", why: "From the mill." }));

  beforeEach(() => {
    ynabBudget = fakeYnab("good", [{ id: "b1", name: "Our Budget", categoryGroups: [], accounts: [], payees: [] }]);
  });

  it("one category holds most of the merchant's charges: it is suggested at once with the count, and no grist is sent", async () => {
    const user = userEvent.setup();
    // 12 to Household, then the newest one to Eating Out
    ynabBudget.transactions.push(...charges(12, "Amazon", "c3", { date: "2026-03-01" }), ...charges(1, "Amazon", "c2", { date: "2026-11-01" }));
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "AMAZON MKTPL*2X3Y4", last4: "1234" });
    const suggest = never();
    renderPhone(`/sort/${alert.id}`, seams(suggest));
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at AMAZON MKTPL*2X3Y4" });

    expect(await within(sheet).findByText("12 of 13 here went to Household.")).toBeInTheDocument();
    expect(within(sheet).getByRole("radio", { name: /Household/ })).toHaveAttribute("aria-checked", "true");
    expect(within(sheet).queryByText("Asking for a suggestion…")).not.toBeInTheDocument();
    // he keeps it: nothing is taught
    expect(within(sheet).queryByRole("checkbox", { name: /Just this once/ })).not.toBeInTheDocument();
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toMatchObject({ categoryId: "c3" });
    expect(suggest).not.toHaveBeenCalled();
    expect(localStorage.getItem(LEARNED_KEY)).toBeNull();
  });

  it("the alert's merchant meets YNAB's payee though they are written differently", async () => {
    ynabBudget.transactions.push(...charges(3, "Jones Family Farms", "c1"), ...charges(4, "Family Dollar", "c3"));
    const alert = backend.receive({ kind: "charge", amount: "131.22", merchant: "JONES FAMILY FARMS, LL SHELTON USA", last4: "1234" });
    const suggest = never();
    renderPhone(`/sort/${alert.id}`, seams(suggest));
    const sheet = await screen.findByRole("dialog", { name: "$131.22 at JONES FAMILY FARMS, LL SHELTON USA" });
    expect(await within(sheet).findByText("3 of 3 here went to Groceries.")).toBeInTheDocument();
    expect(within(sheet).getByRole("radio", { name: /Groceries/ })).toHaveAttribute("aria-checked", "true");
    expect(suggest).not.toHaveBeenCalled();
  });

  it("a mixed history asks the mill as before, carrying the tally and not this phone's newest-first history", async () => {
    ynabBudget.transactions.push(...charges(2, "Costco", "c1"), ...charges(2, "Costco", "c3"));
    recordCharge("Costco", 80, [{ category: "Eating Out", amount: 80 }]);
    const alert = backend.receive({ kind: "charge", amount: "99.10", merchant: "COSTCO WHSE #0123", last4: "1234" });
    const suggest = vi.fn<SortChargeAsk>(async () => ({ category: "Household", why: "Costco is mostly the house." }));
    renderPhone(`/sort/${alert.id}`, seams(suggest));
    const sheet = await screen.findByRole("dialog", { name: "$99.10 at COSTCO WHSE #0123" });
    expect(await within(sheet).findByText("Costco is mostly the house.")).toBeInTheDocument();
    expect(suggest).toHaveBeenCalledTimes(1);
    expect(suggest.mock.calls[0]![0]).toMatchObject({
      tally: [
        { category: "Groceries", count: 2 },
        { category: "Household", count: 2 },
      ],
      history: [],
    });
  });

  it("a merchant with only Uncategorized still gets a suggestion, whatever is left in the category", async () => {
    ynabBudget.transactions.push(...charges(5, "Jones Family Farms", null), ...charges(2, "Jones Family Farms", "unc", { category_name: "Uncategorized" }));
    const alert = backend.receive({ kind: "charge", amount: "131.22", merchant: "JONES FAMILY FARMS, LL SHELTON USA", last4: "1234" });
    const suggest = vi.fn<SortChargeAsk>(async () => ({ category: "Eating Out", why: "A farm stand; it is a guess." }));
    renderPhone(`/sort/${alert.id}`, seams(suggest));
    const sheet = await screen.findByRole("dialog", { name: "$131.22 at JONES FAMILY FARMS, LL SHELTON USA" });
    expect(await within(sheet).findByText("A farm stand; it is a guess.")).toBeInTheDocument();
    expect(suggest.mock.calls[0]![0].tally).toEqual([]);
    // Eating Out has $8 left: it is suggested all the same
    expect(within(sheet).getByRole("radio", { name: "Eating Out · $8 left · short by $123.22" })).toHaveAttribute("aria-checked", "true");
  });

  it("he changes the suggestion and taps Done: that merchant's suggestion is his category from then on, ahead of the tally, across a reload, until he changes it again", async () => {
    const user = userEvent.setup();
    ynabBudget.transactions.push(...charges(12, "Amazon", "c3"));
    const first = backend.receive({ kind: "charge", amount: "43.12", merchant: "AMAZON MKTPL*2X3Y4", last4: "1234" });
    const suggest = never();
    const phone = renderPhone(`/sort/${first.id}`, seams(suggest));
    let sheet = await screen.findByRole("dialog", { name: "$43.12 at AMAZON MKTPL*2X3Y4" });
    await within(sheet).findByText("12 of 12 here went to Household.");
    await user.click(within(sheet).getByRole("button", { name: "Show all categories" }));
    await user.click(within(sheet).getByRole("radio", { name: /Eating Out/ }));
    const once = within(sheet).getByRole("checkbox", { name: /Just this once/ });
    expect(once).not.toBeChecked();
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]![0]).toMatchObject({ categoryId: "c2" });
    phone.unmount();

    // the app is opened again: the next Amazon charge is his category, ahead of 12 in Household, with no grist
    const second = backend.receive({ kind: "charge", amount: "17.99", merchant: "AMAZON MKTPL*9Z8Q1", last4: "1234" });
    const again = renderPhone(`/sort/${second.id}`, seams(suggest));
    sheet = await screen.findByRole("dialog", { name: "$17.99 at AMAZON MKTPL*9Z8Q1" });
    expect(await within(sheet).findByText("You chose Eating Out for this merchant.")).toBeInTheDocument();
    expect(within(sheet).getByRole("radio", { name: /Eating Out/ })).toHaveAttribute("aria-checked", "true");
    // he changes it again
    await user.click(within(sheet).getByRole("button", { name: "Show all categories" }));
    await user.click(within(sheet).getByRole("radio", { name: /Household/ }));
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    again.unmount();

    const third = backend.receive({ kind: "charge", amount: "5.00", merchant: "Amazon Mktpl*AB12", last4: "1234" });
    renderPhone(`/sort/${third.id}`, seams(suggest));
    sheet = await screen.findByRole("dialog", { name: "$5.00 at Amazon Mktpl*AB12" });
    expect(await within(sheet).findByText("You chose Household for this merchant.")).toBeInTheDocument();
    expect(suggest).not.toHaveBeenCalled();
  });

  it("a change of the mill's suggestion is learned too", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin' #3321", last4: "1234" });
    renderPhone(`/sort/${alert.id}`, seams(vi.fn<SortChargeAsk>(async () => ({ category: "Groceries", why: "A guess." }))));
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin' #3321" });
    await within(sheet).findByText("A guess.");
    await user.click(within(sheet).getByRole("button", { name: "Show all categories" }));
    await user.click(within(sheet).getByRole("radio", { name: /Eating Out/ }));
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(JSON.parse(localStorage.getItem(LEARNED_KEY) ?? "{}")).toMatchObject({ dunkin: { categoryId: "c2", name: "Eating Out" } });
  });

  it("'Just this once' sorts this charge into his choice without teaching anything", async () => {
    const user = userEvent.setup();
    ynabBudget.transactions.push(...charges(12, "Amazon", "c3"));
    const first = backend.receive({ kind: "charge", amount: "43.12", merchant: "AMAZON MKTPL*2X3Y4", last4: "1234" });
    const phone = renderPhone(`/sort/${first.id}`, seams(never()));
    let sheet = await screen.findByRole("dialog", { name: "$43.12 at AMAZON MKTPL*2X3Y4" });
    await within(sheet).findByText("12 of 12 here went to Household.");
    await user.click(within(sheet).getByRole("button", { name: "Show all categories" }));
    await user.click(within(sheet).getByRole("radio", { name: /Eating Out/ }));
    await user.click(within(sheet).getByRole("checkbox", { name: /Just this once/ }));
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toMatchObject({ categoryId: "c2" });
    expect(localStorage.getItem(LEARNED_KEY)).toBeNull();
    phone.unmount();

    const second = backend.receive({ kind: "charge", amount: "17.99", merchant: "AMAZON MKTPL*9Z8Q1", last4: "1234" });
    renderPhone(`/sort/${second.id}`, seams(never()));
    sheet = await screen.findByRole("dialog", { name: "$17.99 at AMAZON MKTPL*9Z8Q1" });
    expect(await within(sheet).findByText("12 of 12 here went to Household.")).toBeInTheDocument();
  });
});

describe("the Sort sheet with a photographed receipt", () => {
  const receiptLines = [
    { text: "ORG BNNA", price: 5, quantity: 1, weightLbs: null, tripItemId: null, confidence: "high" as const },
    { text: "MILK", price: 20, quantity: 1, weightLbs: null, tripItemId: null, confidence: "high" as const },
    { text: "PAPER TWL", price: 15, quantity: 1, weightLbs: null, tripItemId: null, confidence: "high" as const },
  ];
  const receipt = (over: Partial<ReceiptReconcileAnswer> = {}): ReceiptReader =>
    vi.fn<ReceiptReader>(async () => ({
      ok: true,
      answer: { store: "Target", date: "2026-10-30", subtotal: 40, tax: 3.12, total: 43.12, lines: receiptLines, unreadable: null, ...over },
    }));
  const grouped = () => vi.fn<SortChargeAsk>(async () => ({ split: [{ category: "Groceries", amount: 25 }, { category: "Household", amount: 15 }], why: "Food went to Groceries, the paper towels to Household." }));

  beforeEach(() => {
    HTMLMediaElement.prototype.play = vi.fn(async () => {});
    URL.createObjectURL = vi.fn(() => "blob:preview");
    URL.revokeObjectURL = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [] })) } });
  });

  it("Photo the receipt opens the camera; the photo comes back as split rows with the tax spread, they can be edited, and Done writes them", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Target", last4: "1234", when: WHEN });
    const readReceipt = receipt();
    const suggest = grouped();
    renderPhone(`/sort/${alert.id}`, { readReceipt, suggest });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Target" });
    await user.click(await within(sheet).findByRole("button", { name: "Photo the receipt" }));

    // the camera, for this charge's receipt
    expect(where()).toBe(`/sort/${alert.id}/receipt`);
    expect(await screen.findByRole("heading", { name: /RECEIPT/ })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Take photo" }));
    await user.click(await screen.findByRole("button", { name: "Use photo" }));
    await user.click(await screen.findByRole("button", { name: "Read the receipt" }));

    // back on the sheet: the lines read, grouped, and the tax spread in proportion (25 : 15 of 3.12 is 1.95 and 1.17)
    const back = await screen.findByRole("dialog", { name: "$43.12 at Target" });
    expect(where()).toBe(`/sort/${alert.id}`);
    expect(await within(back).findByText(/From the receipt/)).toBeInTheDocument();
    expect(within(back).getByText(/the paper towels to Household/)).toBeInTheDocument();
    // and what is available in each category the receipt went to (mw-mr4xgrw.47)
    const fromReceipt = within(back).getByText(/the paper towels to Household/).closest("[role=status]") as HTMLElement;
    expect(fromReceipt).toHaveTextContent("Groceries · $212 left");
    expect(fromReceipt).toHaveTextContent("Household · $61 left");
    expect(readReceipt).toHaveBeenCalledWith("Target", expect.any(Array), expect.any(AbortSignal));
    // the sheet's own suggestion asked first, without lines; the receipt's grouping asked with them
    expect(suggest.mock.calls[0]![0].lines).toBeUndefined();
    expect(suggest.mock.calls.at(-1)![0].lines).toEqual([
      { text: "ORG BNNA", price: 5 },
      { text: "MILK", price: 20 },
      { text: "PAPER TWL", price: 15 },
    ]);
    expect(within(back).getByLabelText("Category for part 1")).toHaveValue("c1");
    expect(within(back).getByLabelText("Amount for part 1")).toHaveValue("26.95");
    expect(within(back).getByLabelText("Category for part 2")).toHaveValue("c3");
    expect(within(back).getByLabelText("Amount for part 2")).toHaveValue("16.17");
    expect(within(back).getByText("Adds up to $43.12")).toBeInTheDocument();

    // a row can be moved to another category, and Done writes the split
    await user.selectOptions(within(back).getByLabelText("Category for part 2"), "c2");
    await user.click(within(back).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toMatchObject({
      accountId: "a1",
      amount: 43.12,
      splits: [
        { categoryId: "c1", amount: 26.95 },
        { categoryId: "c2", amount: 16.17 },
      ],
    });
  });

  it("a receipt under the charge leaves the difference as a row of its own to place, and Done waits for it", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Target", last4: "1234", when: WHEN });
    keepReceiptShots(alert.id, [new Blob(["jpeg"], { type: "image/jpeg" }) as unknown as globalThis.Blob]);
    // 25 + 15 = 40 and 1.80 tax: 41.80
    renderPhone(`/sort/${alert.id}`, { readReceipt: receipt({ tax: 1.8, total: 41.8 }), suggest: grouped() });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Target" });
    expect(await within(sheet).findByText("Receipt $41.80, charge $43.12: $1.32 not on the receipt")).toBeInTheDocument();
    expect(within(sheet).getByLabelText("Amount for part 3")).toHaveValue("1.32");
    expect(within(sheet).getByLabelText("Category for part 3")).toHaveValue("");
    expect(within(sheet).getByText("Adds up to $43.12")).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Done" })).toBeDisabled();
    expect(within(sheet).getByText("Give every part a category and an amount.")).toBeInTheDocument();

    await user.selectOptions(within(sheet).getByLabelText("Category for part 3"), "c2");
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0].splits).toEqual([
      { categoryId: "c1", amount: 26.13 },
      { categoryId: "c3", amount: 15.67 },
      { categoryId: "c2", amount: 1.32 },
    ]);
  });

  it("picking another category by hand takes the From the receipt box away, as it does the Suggested one", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Target", last4: "1234", when: WHEN });
    keepReceiptShots(alert.id, [new Blob(["jpeg"], { type: "image/jpeg" }) as unknown as globalThis.Blob]);
    const oneCategory = vi.fn<SortChargeAsk>(async () => ({ split: [{ category: "Groceries", amount: 40 }], why: "It is all food." }));
    renderPhone(`/sort/${alert.id}`, { readReceipt: receipt(), suggest: oneCategory });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Target" });
    expect(await within(sheet).findByText(/From the receipt/)).toBeInTheDocument();
    expect(within(sheet).getByRole("radio", { name: /Groceries/ })).toBeChecked();

    await user.click(within(sheet).getByRole("button", { name: "Show all categories" }));
    await user.click(within(sheet).getByRole("radio", { name: /Household/ }));
    expect(within(sheet).getByRole("radio", { name: /Household/ })).toBeChecked();
    expect(within(sheet).queryByText(/From the receipt/)).not.toBeInTheDocument();
    expect(within(sheet).queryByText(/It is all food/)).not.toBeInTheDocument();
  });

  it("a receipt that makes one category opens narrowed to it, with Show all categories bringing the full list back (mw-mr4xgrw.63)", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Target", last4: "1234", when: WHEN });
    keepReceiptShots(alert.id, [new Blob(["jpeg"], { type: "image/jpeg" }) as unknown as globalThis.Blob]);
    const oneCategory = vi.fn<SortChargeAsk>(async () => ({ split: [{ category: "Groceries", amount: 40 }], why: "It is all food." }));
    renderPhone(`/sort/${alert.id}`, { readReceipt: receipt(), suggest: oneCategory });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Target" });
    expect(await within(sheet).findByText(/From the receipt/)).toBeInTheDocument();
    expect(within(sheet).getAllByRole("radio")).toHaveLength(1);
    expect(within(sheet).getByRole("radio", { name: /Groceries/ })).toBeChecked();

    await user.click(within(sheet).getByRole("button", { name: "Show all categories" }));
    expect(within(sheet).getAllByRole("radio").length).toBeGreaterThan(1);
    expect(within(sheet).queryByRole("button", { name: "Show all categories" })).not.toBeInTheDocument();
  });

  it("going from the receipt's split back to One category takes the From the receipt box away", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Target", last4: "1234", when: WHEN });
    keepReceiptShots(alert.id, [new Blob(["jpeg"], { type: "image/jpeg" }) as unknown as globalThis.Blob]);
    renderPhone(`/sort/${alert.id}`, { readReceipt: receipt(), suggest: grouped() });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Target" });
    expect(await within(sheet).findByText(/From the receipt/)).toBeInTheDocument();

    await user.click(within(sheet).getByRole("button", { name: "One category" }));
    expect(within(sheet).queryByText(/From the receipt/)).not.toBeInTheDocument();
  });

  it("a receipt over the charge says so plainly and writes nothing", async () => {
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Target", last4: "1234", when: WHEN });
    keepReceiptShots(alert.id, [new Blob(["jpeg"], { type: "image/jpeg" }) as unknown as globalThis.Blob]);
    renderPhone(`/sort/${alert.id}`, { readReceipt: receipt({ tax: 11, total: 51 }), suggest: grouped() });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Target" });
    expect(await within(sheet).findByText("Receipt $51.00 is more than the charge $43.12. Place the charge by hand.")).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Done" })).toBeDisabled();
    expect(create).not.toHaveBeenCalled();
  });

  it("a receipt the factory could not read says why and leaves the sheet to hand", async () => {
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Target", last4: "1234", when: WHEN });
    keepReceiptShots(alert.id, [new Blob(["jpeg"], { type: "image/jpeg" }) as unknown as globalThis.Blob]);
    const readReceipt = vi.fn<ReceiptReader>(async () => ({ ok: false, error: "The factory could not read the receipt." }));
    renderPhone(`/sort/${alert.id}`, { readReceipt, suggest: grouped() });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Target" });
    expect(await within(sheet).findByText("The factory could not read the receipt.")).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(within(sheet).getByRole("radio", { name: /Groceries/ })).toBeInTheDocument();
  });

  /** A receipt reader that answers only when the test says so. */
  const heldReceipt = () => {
    let release: () => void = () => {};
    const answered = receipt();
    const reader = vi.fn<ReceiptReader>(
      (...args) => new Promise((resolve) => (release = () => resolve(answered(...args)))),
    );
    return { reader, release: () => release() };
  };
  const oneFood = () => vi.fn<SortChargeAsk>(async () => ({ split: [{ category: "Groceries", amount: 40 }], why: "It is all food." }));

  // mw-06ggew.44: the receipt's late answer replaced what he had chosen by hand while waiting for it
  it("a category picked while the receipt is being read is kept, and the receipt's answer is still shown (mw-mr4xgrw.85)", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Target", last4: "1234", when: WHEN });
    keepReceiptShots(alert.id, [new Blob(["jpeg"], { type: "image/jpeg" }) as unknown as globalThis.Blob]);
    const { reader, release } = heldReceipt();
    renderPhone(`/sort/${alert.id}`, { readReceipt: reader, suggest: oneFood() });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Target" });
    expect(await within(sheet).findByText("Reading the receipt…")).toBeInTheDocument();
    await user.click(within(sheet).getByRole("radio", { name: /Eating Out/ }));

    release();
    expect(await within(sheet).findByText(/From the receipt/)).toBeInTheDocument();
    expect(within(sheet).getByText(/It is all food/)).toBeInTheDocument();
    expect(within(sheet).getByRole("radio", { name: /Eating Out/ })).toHaveAttribute("aria-checked", "true");
    expect(within(sheet).getByRole("radio", { name: /Groceries/ })).toHaveAttribute("aria-checked", "false");
    // his choice, not the receipt's: the full list stays, with no X
    expect(within(sheet).queryByRole("button", { name: "Show all categories" })).not.toBeInTheDocument();
  });

  it("a split part edited while the receipt is being read is kept, and the receipt's answer is still shown (mw-mr4xgrw.85)", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Target", last4: "1234", when: WHEN });
    keepReceiptShots(alert.id, [new Blob(["jpeg"], { type: "image/jpeg" }) as unknown as globalThis.Blob]);
    const { reader, release } = heldReceipt();
    renderPhone(`/sort/${alert.id}`, { readReceipt: reader, suggest: grouped() });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Target" });
    expect(await within(sheet).findByText("Reading the receipt…")).toBeInTheDocument();
    await user.click(within(sheet).getByRole("button", { name: "Split" }));
    await user.selectOptions(within(sheet).getByLabelText("Category for part 1"), "c2");
    await user.type(within(sheet).getByLabelText("Amount for part 1"), "8");

    release();
    expect(await within(sheet).findByText(/From the receipt/)).toBeInTheDocument();
    expect(within(sheet).getByLabelText("Category for part 1")).toHaveValue("c2");
    expect(within(sheet).getByLabelText("Amount for part 1")).toHaveValue("8");
    expect(within(sheet).getByLabelText("Category for part 2")).toHaveValue("");
    expect(within(sheet).getByLabelText("Amount for part 2")).toHaveValue("");
  });

  it("a category picked before he gave the receipt is replaced by the receipt's answer (mw-mr4xgrw.85)", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Target", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`, { readReceipt: receipt(), suggest: oneFood() });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Target" });
    await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
    await user.click(within(sheet).getByRole("button", { name: "Photo the receipt" }));
    await user.click(screen.getByRole("button", { name: "Take photo" }));
    await user.click(await screen.findByRole("button", { name: "Use photo" }));
    await user.click(await screen.findByRole("button", { name: "Read the receipt" }));

    const back = await screen.findByRole("dialog", { name: "$43.12 at Target" });
    expect(await within(back).findByText(/From the receipt/)).toBeInTheDocument();
    expect(within(back).getByRole("radio", { name: /Groceries/ })).toBeChecked();
  });

  it("Try again gives the receipt anew: what he chose before it is replaced by the answer (mw-mr4xgrw.85)", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Target", last4: "1234", when: WHEN });
    keepReceiptShots(alert.id, [new Blob(["jpeg"], { type: "image/jpeg" }) as unknown as globalThis.Blob]);
    const readReceipt = receipt();
    vi.mocked(readReceipt).mockResolvedValueOnce({ ok: false, error: "The factory could not read the receipt." });
    renderPhone(`/sort/${alert.id}`, { readReceipt, suggest: oneFood() });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Target" });
    await within(sheet).findByText("The factory could not read the receipt.");
    await user.click(within(sheet).getByRole("radio", { name: /Eating Out/ }));
    await user.click(within(sheet).getByRole("button", { name: "Try again" }));

    expect(await within(sheet).findByText(/From the receipt/)).toBeInTheDocument();
    expect(within(sheet).getByRole("radio", { name: /Groceries/ })).toBeChecked();
  });

  it("without the factory there is no Photo the receipt", async () => {
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Target", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Target" });
    await within(sheet).findByRole("radio", { name: /Groceries/ });
    expect(within(sheet).queryByRole("button", { name: "Photo the receipt" })).not.toBeInTheDocument();
  });

  describe("these places in plain words (mw-mr4xgrw.247)", () => {
    const logged = vi.fn();
    beforeEach(() => {
      vi.spyOn(console, "error").mockImplementation(logged);
    });
    afterEach(() => {
      logged.mockReset();
      vi.restoreAllMocks();
    });

    it.each([
      ["a database error", new Dexie.DatabaseClosedError("closed under us"), "The receipt could not be read. Choose by hand."],
      ["a TypeError", new TypeError("closed under us"), "The receipt could not be read. Choose by hand."],
      ["the factory's own words", new Error("The factory is locked."), "The factory is locked."],
    ])("reading a receipt refused by %s", async (_, err, words) => {
      const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Target", last4: "1234", when: WHEN });
      keepReceiptShots(alert.id, [new Blob(["jpeg"], { type: "image/jpeg" }) as unknown as globalThis.Blob]);
      renderPhone(`/sort/${alert.id}`, { readReceipt: receipt(), suggest: vi.fn<SortChargeAsk>(async () => Promise.reject(err)) });
      expect(await screen.findByText(words)).toBeInTheDocument();
      expect(document.body).not.toHaveTextContent("closed under us");
      expect(logged).toHaveBeenCalledWith(err);
    });
  });
});

describe("the account chosen on the sheet is remembered by the card", () => {
  const cardsOf = (lastFour: string) => db.familyCards.where("lastFour").equals(lastFour).toArray();

  async function chooseAccount(user: ReturnType<typeof userEvent.setup>, sheet: HTMLElement, id: string) {
    await user.selectOptions(await within(sheet).findByLabelText("YNAB account"), id);
  }

  // mw-6ww.148.85: why the sheet asks for an account
  const WHY = "First charge on the card ending 8235: choose its YNAB account once; later charges on it fill this in.";

  it("a card with no account says under the picker why it asks, naming the last four", async () => {
    const alert = backend.receive({ kind: "charge", amount: "131.22", merchant: "JONES FAMILY FARMS", last4: "8235", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$131.22 at JONES FAMILY FARMS" });
    expect(await within(sheet).findByLabelText("YNAB account")).toBeInTheDocument();
    expect(within(sheet).getByText(WHY)).toBeInTheDocument();
  });

  it("a charge with no last four asks for the account but gives no card to name", async () => {
    const alert = backend.receive({ kind: "charge", amount: "131.22", merchant: "JONES FAMILY FARMS", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$131.22 at JONES FAMILY FARMS" });
    expect(await within(sheet).findByLabelText("YNAB account")).toBeInTheDocument();
    expect(within(sheet).queryByText(/First charge on the card/)).not.toBeInTheDocument();
  });

  it("a card already mapped to an account shows no picker and no line", async () => {
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Trader Joe's" });
    await within(sheet).findByRole("radio", { name: /Groceries/ });
    expect(within(sheet).queryByLabelText("YNAB account")).not.toBeInTheDocument();
    expect(within(sheet).queryByText(/First charge on the card/)).not.toBeInTheDocument();
  });

  it("a card with a row and no account: Done puts the account on the row, and the next charge asks nothing and writes to it", async () => {
    const user = userEvent.setup();
    await new FamilyRepository().addCard({ lastFour: "4321", owner: "Jonathan" });
    const first = backend.receive({ kind: "charge", amount: "10.00", merchant: "Farm Stand", last4: "4321", when: WHEN });
    const second = backend.receive({ kind: "charge", amount: "12.00", merchant: "Bakery", last4: "4321", when: WHEN });
    renderPhone(`/sort/${first.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$10.00 at Farm Stand" });
    await chooseAccount(user, sheet, "a2");
    await user.click(await within(sheet).findByRole("radio", { name: /Groceries/ }));
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(where()).toBe("/"));

    const [row] = await cardsOf("4321");
    expect(row).toMatchObject({ lastFour: "4321", owner: "Jonathan", accountId: "a2" });

    await user.click(await screen.findByRole("link", { name: /Bakery/ }));
    const next = await screen.findByRole("dialog", { name: "$12.00 at Bakery" });
    await within(next).findByRole("radio", { name: /Groceries/ });
    expect(within(next).queryByLabelText("YNAB account")).not.toBeInTheDocument();
    expect(within(next).getByText("Citi Double")).toBeInTheDocument();
    await user.click(within(next).getByRole("radio", { name: /Groceries/ }));
    await user.click(within(next).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: "a2", amount: 12 }), { localId: `alert-${second.id}` });
  });

  it("a last four with no row: Done adds a row with owner 'anyone' and the account, and who is pinged does not change", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "131.22", merchant: "JONES FAMILY FARMS", last4: "8235", when: WHEN });
    const pinged = async () => {
      const book = cardBook(await new FamilyRepository().listCards());
      return ["Jonathan", "Sarah", null].map((me) => waitingCharges([alert], book, me, new Set())[0]!.mine);
    };
    const before = await pinged();
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$131.22 at JONES FAMILY FARMS" });
    await chooseAccount(user, sheet, "a1");
    await user.click(await within(sheet).findByRole("radio", { name: /Groceries/ }));
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(where()).toBe("/"));

    const rows = await cardsOf("8235");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ lastFour: "8235", owner: "anyone", accountId: "a1" });
    expect(await pinged()).toEqual(before);
    expect(before).toEqual([true, true, true]);
  });

  it("Later and Not mine save no account", async () => {
    const user = userEvent.setup();
    await new FamilyRepository().addCard({ lastFour: "4321", owner: "Jonathan" });
    const known = backend.receive({ kind: "charge", amount: "10.00", merchant: "Farm Stand", last4: "4321", when: WHEN });
    const unknown = backend.receive({ kind: "charge", amount: "12.00", merchant: "Bakery", last4: "8235", when: WHEN });
    renderPhone(`/sort/${known.id}`);
    let sheet = await screen.findByRole("dialog", { name: "$10.00 at Farm Stand" });
    await chooseAccount(user, sheet, "a2");
    await user.click(within(sheet).getByRole("button", { name: "Later" }));
    await waitFor(() => expect(where()).toBe("/"));
    await user.click(await screen.findByRole("link", { name: /Bakery/ }));
    sheet = await screen.findByRole("dialog", { name: "$12.00 at Bakery" });
    await chooseAccount(user, sheet, "a1");
    await user.click(within(sheet).getByRole("button", { name: "Not mine" }));
    await waitFor(() => expect(where()).toBe("/"));

    expect((await cardsOf("4321"))[0]?.accountId).toBeUndefined();
    expect(await cardsOf("8235")).toEqual([]);
    expect(create).not.toHaveBeenCalled();
    expect(unknown.id).toBeTruthy();
  });

  it("choosing an account and leaving without Done saves nothing", async () => {
    const user = userEvent.setup();
    await new FamilyRepository().addCard({ lastFour: "4321", owner: "Jonathan" });
    const known = backend.receive({ kind: "charge", amount: "10.00", merchant: "Farm Stand", last4: "4321", when: WHEN });
    const unknown = backend.receive({ kind: "charge", amount: "12.00", merchant: "Bakery", last4: "8235", when: WHEN });
    for (const [alert, name, id] of [[known, "$10.00 at Farm Stand", "a2"], [unknown, "$12.00 at Bakery", "a1"]] as const) {
      const view = renderPhone(`/sort/${alert.id}`);
      const sheet = await screen.findByRole("dialog", { name });
      await chooseAccount(user, sheet, id);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(where()).toBe("/"));
      view.unmount();
    }
    expect((await cardsOf("4321"))[0]?.accountId).toBeUndefined();
    expect(await cardsOf("8235")).toEqual([]);
  });
});

describe("the Sort sheet's Memo for an Amazon charge", () => {
  const ORDERED = new Date(2026, 9, 28, 9, 30).toISOString();

  it("opens with the memo written from the matching order mail's items, counted, and he can edit it", async () => {
    const user = userEvent.setup();
    backend.receive({ kind: "amazon", merchant: "Amazon", amount: "92.05", when: ORDERED, items: "2 Widgets, 1 Kitchen Gadgets" });
    const charge = backend.receive({ kind: "charge", amount: "92.05", merchant: "AMAZON MKTPLACE PMTS", last4: "1234", when: WHEN });
    renderPhone(`/sort/${charge.id}`);

    const sheet = await screen.findByRole("dialog", { name: "$92.05 at AMAZON MKTPLACE PMTS" });
    const memo = await within(sheet).findByLabelText("Memo");
    expect(memo).toHaveValue("2 Widgets; 1 Kitchen Gadgets");
    expect(within(sheet).getByText("28 of 150")).toBeInTheDocument();
    await user.clear(memo);
    expect(within(sheet).getByText("0 of 150")).toBeInTheDocument();
  });

  it("has a mic for the Memo only: the words are added after what it holds and written only on Done (mw-mr4xgrw.76)", async () => {
    const mic = installMic(window, { openMs: 10 });
    try {
      const user = userEvent.setup();
      backend.receive({ kind: "amazon", merchant: "Amazon", amount: "92.05", when: ORDERED, items: "2 Widgets" });
      const charge = backend.receive({ kind: "charge", amount: "92.05", merchant: "AMAZON MKTPLACE PMTS", last4: "1234", when: WHEN });
      renderPhone(`/sort/${charge.id}`);

      const sheet = await screen.findByRole("dialog", { name: "$92.05 at AMAZON MKTPLACE PMTS" });
      const memo = (await within(sheet).findByLabelText("Memo")) as HTMLInputElement;
      // the category search and every other control have none
      const mics = within(sheet).getAllByRole("button", { name: /^Hold to talk/ });
      expect(mics.map((b) => b.getAttribute("aria-label"))).toEqual(["Hold to talk: Memo"]);

      fireEvent.pointerDown(mics[0]!);
      await waitFor(() => expect(memo.value).toContain("2 Widgets Please"), { timeout: ASYNC_WAIT_MS });
      fireEvent.pointerUp(mics[0]!);
      await waitFor(() => expect(mics[0]).toHaveAttribute("data-state", "idle"), { timeout: ASYNC_WAIT_MS });
      expect(create).not.toHaveBeenCalled();
      expect(within(sheet).getByText(`${memo.value.length} of 150`)).toBeInTheDocument();

      const said = memo.value;
      await user.click(within(sheet).getByRole("radio", { name: /^Groceries/ }));
      await user.click(within(sheet).getByRole("button", { name: "Done" }));
      await waitFor(() => expect(create).toHaveBeenCalled());
      expect(create.mock.calls[0]![0]).toMatchObject({ memo: said.trim() });
    } finally {
      mic.uninstall();
    }
  });

  it("leaves the memo empty when no order matches", async () => {
    backend.receive({ kind: "amazon", merchant: "Amazon", amount: "10.00", when: ORDERED, items: "A Widget" });
    const charge = backend.receive({ kind: "charge", amount: "92.05", merchant: "AMAZON MKTPLACE PMTS", last4: "1234", when: WHEN });
    renderPhone(`/sort/${charge.id}`);

    const sheet = await screen.findByRole("dialog", { name: "$92.05 at AMAZON MKTPLACE PMTS" });
    expect(await within(sheet).findByLabelText("Memo")).toHaveValue("");
    expect(within(sheet).getByText("0 of 150")).toBeInTheDocument();
  });
});

describe("the reason Done is off is beside a control he can reach (mw-mr4xgrw.64)", () => {
  const footerOf = (sheet: HTMLElement) => sheet.querySelector<HTMLElement>("[data-sheet-footer]")!;
  const done = (sheet: HTMLElement) => within(sheet).getByRole("button", { name: "Done" });

  it("an unmapped card with a category chosen: the YNAB account select is in the footer, Done is off, and choosing an account there turns Done on and writes to it", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "10.00", merchant: "Farm Stand", last4: "9999", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$10.00 at Farm Stand" });
    await user.click(await within(sheet).findByRole("radio", { name: /Groceries/ }));

    const footer = footerOf(sheet);
    const select = within(footer).getByLabelText("YNAB account");
    expect(select.closest("[data-sheet-footer]")).toBe(footer);
    expect(within(footer).getByText("Choose the YNAB account first.")).toBeInTheDocument();
    expect(done(sheet)).toBeDisabled();

    await user.selectOptions(select, "a2");
    expect(done(sheet)).toBeEnabled();
    expect(within(footer).queryByText(/Choose the YNAB account/)).not.toBeInTheDocument();
    await user.click(done(sheet));
    await waitFor(() => expect(where()).toBe("/"));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ accountId: "a2", categoryId: "c1" }), { localId: `alert-${alert.id}` });
  });

  it("an unmapped card whose account list has not loaded says so, not 'Choose the YNAB account', and Done turns on when the list arrives and one is chosen", async () => {
    const user = userEvent.setup();
    let release: (accounts: Awaited<ReturnType<YnabRepository["listAccounts"]>>) => void = () => {};
    const real = YnabRepository.prototype.listAccounts;
    const spy = vi.spyOn(YnabRepository.prototype, "listAccounts").mockImplementation(function (this: YnabRepository) {
      return new Promise((resolve) => {
        release = resolve;
      }).then(() => real.call(this)) as ReturnType<YnabRepository["listAccounts"]>;
    });
    try {
      const alert = backend.receive({ kind: "charge", amount: "10.00", merchant: "Farm Stand", last4: "9999", when: WHEN });
      renderPhone(`/sort/${alert.id}`);
      const sheet = await screen.findByRole("dialog", { name: "$10.00 at Farm Stand" });
      await user.click(await within(sheet).findByRole("radio", { name: /Groceries/ }));
      const footer = footerOf(sheet);
      expect(within(footer).getByText("YNAB's account list has not loaded yet.")).toBeInTheDocument();
      expect(within(footer).queryByText(/Choose the YNAB account/)).not.toBeInTheDocument();
      expect(within(sheet).queryByLabelText("YNAB account")).not.toBeInTheDocument();
      expect(done(sheet)).toBeDisabled();

      release([]);
      spy.mockRestore();
      await user.selectOptions(await within(footer).findByLabelText("YNAB account"), "a1");
      expect(done(sheet)).toBeEnabled();
    } finally {
      spy.mockRestore();
    }
  });

  it("an unmapped card whose account list is empty says so, and the account arriving on a refresh brings the select", async () => {
    const user = userEvent.setup();
    const repo = new YnabRepository();
    await repo.applyAccounts([{ ...accountOf("a1", "Chase Freedom"), deleted: true }, { ...accountOf("a2", "Citi Double"), deleted: true }], 2);
    const alert = backend.receive({ kind: "charge", amount: "10.00", merchant: "Farm Stand", last4: "9999", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$10.00 at Farm Stand" });
    await user.click(await within(sheet).findByRole("radio", { name: /Groceries/ }));
    const footer = footerOf(sheet);
    expect(await within(footer).findByText("YNAB has no open account to choose. Refresh YNAB under Settings.")).toBeInTheDocument();
    expect(within(sheet).queryByLabelText("YNAB account")).not.toBeInTheDocument();
    expect(done(sheet)).toBeDisabled();

    await repo.applyAccounts([accountOf("a3", "Fresh Account")], 3);
    await user.selectOptions(await within(footer).findByLabelText("YNAB account"), "a3");
    expect(done(sheet)).toBeEnabled();
  });

  it("a card the book maps shows no account field and no account reason", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Trader Joe's" });
    expect(await within(sheet).findByRole("radio", { name: /Groceries/ })).toBeInTheDocument();
    expect(within(sheet).queryByLabelText("YNAB account")).not.toBeInTheDocument();
    expect(within(sheet).queryByText(/account/i, { selector: "p" })).not.toBeInTheDocument();
    expect(await within(footerOf(sheet)).findByText("Choose a category.")).toBeInTheDocument();
    await user.click(within(sheet).getByRole("radio", { name: /Groceries/ }));
    expect(done(sheet)).toBeEnabled();
  });

  it("a failed remember does not stop the row reaching YNAB, is logged, and the next charge of the card asks for the account again", async () => {
    const user = userEvent.setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const setAccount = vi.spyOn(FamilyRepository.prototype, "setAccount").mockRejectedValue(new Error("disk full"));
    try {
      const first = backend.receive({ kind: "charge", amount: "10.00", merchant: "Farm Stand", last4: "9999", when: WHEN });
      const second = backend.receive({ kind: "charge", amount: "12.00", merchant: "Bakery", last4: "9999", when: WHEN });
      renderPhone(`/sort/${first.id}`);
      const sheet = await screen.findByRole("dialog", { name: "$10.00 at Farm Stand" });
      await user.selectOptions(await within(sheet).findByLabelText("YNAB account"), "a2");
      await user.click(await within(sheet).findByRole("radio", { name: /Groceries/ }));
      await user.click(done(sheet));
      await waitFor(() => expect(where()).toBe("/"));
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ accountId: "a2" }), { localId: `alert-${first.id}` });
      expect(setAccount).toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("9999"), expect.anything());

      await user.click(await screen.findByRole("link", { name: /Bakery/ }));
      const next = await screen.findByRole("dialog", { name: "$12.00 at Bakery" });
      expect(await within(next).findByLabelText("YNAB account")).toHaveValue("");
      expect(second.id).toBeTruthy();
    } finally {
      setAccount.mockRestore();
      warn.mockRestore();
    }
  });
});

describe("every other reason line on the Sort sheet names something he can reach or act on (mw-mr4xgrw.64)", () => {
  const footerOf = (sheet: HTMLElement) => sheet.querySelector<HTMLElement>("[data-sheet-footer]")!;

  it("'This phone cannot write to YNAB yet.' says the cause: the phone has no writer", async () => {
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`, { writer: null });
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Trader Joe's" });
    expect(await within(footerOf(sheet)).findByText("This phone cannot write to YNAB yet.")).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Done" })).toBeDisabled();
  });

  it("'Choose a category.' sits with the category list he is choosing from, and goes when one is chosen", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Trader Joe's" });
    expect(await within(footerOf(sheet)).findByText("Choose a category.")).toBeInTheDocument();
    expect(within(sheet).getByRole("heading", { name: "Category" })).toBeInTheDocument();
    await user.click(await within(sheet).findByRole("radio", { name: /Groceries/ }));
    expect(within(footerOf(sheet)).queryByText("Choose a category.")).not.toBeInTheDocument();
  });

  it("'Give every part a category and an amount.' sits with the split editor he is filling in", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Trader Joe's" });
    await user.click(await within(sheet).findByRole("button", { name: "Split" }));
    expect(within(sheet).getByRole("heading", { name: "Split" })).toBeInTheDocument();
    expect(await within(footerOf(sheet)).findByText("The parts must add up to the charge.")).toBeInTheDocument();
    await user.type(within(sheet).getByLabelText("Amount for part 1"), "20");
    await user.type(within(sheet).getByLabelText("Amount for part 2"), "23.12");
    // the parts add up and the categories are the split editor's own selects, in the same sheet
    expect(await within(footerOf(sheet)).findByText("Give every part a category and an amount.")).toBeInTheDocument();
    expect(within(sheet).getByLabelText("Category for part 1")).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Done" })).toBeDisabled();
  });
});

describe("a short category: Strict blocks Done and says why, Cleanup mode warns and lets it through (mw-mr4xgrw.65, .66)", () => {
  const footerOf = (sheet: HTMLElement) => sheet.querySelector<HTMLElement>("[data-sheet-footer]")!;
  const done = (sheet: HTMLElement) => within(sheet).getByRole("button", { name: "Done" });

  // the file starts every test in Cleanup mode (its older tests tap Done on short categories); Strict is the setting's default
  beforeEach(() => localStorage.removeItem(SHORT_RULE_KEY));

  it("Strict (the default): with the account chosen and the category short, Done is grey and says 'Household is short by $263.08'", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "323.58", merchant: "COSTCO", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$323.58 at COSTCO" });
    await user.click(await within(sheet).findByRole("radio", { name: "Household · $61 left · short by $263.08" }));

    const why = await within(footerOf(sheet)).findByText("Household is short by $263.08");
    expect(done(sheet)).toBeDisabled();
    expect(done(sheet)).toHaveAccessibleDescription("Household is short by $263.08");
    expect(done(sheet).compareDocumentPosition(why) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(footerOf(sheet)).queryByText(/will be short/)).not.toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
  });

  it("Strict: a split with a part its category cannot cover blocks Done and names the category", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "100.00", merchant: "Target", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$100.00 at Target" });
    await user.click(await within(sheet).findByRole("button", { name: "Split" }));
    await user.selectOptions(within(sheet).getByLabelText("Category for part 1"), "c1");
    await user.type(within(sheet).getByLabelText("Amount for part 1"), "20");
    await user.selectOptions(within(sheet).getByLabelText("Category for part 2"), "c3");
    await user.type(within(sheet).getByLabelText("Amount for part 2"), "80");
    expect(await within(footerOf(sheet)).findByText("Household is short by $19.50")).toBeInTheDocument();
    expect(done(sheet)).toBeDisabled();
  });

  it("Cleanup mode: with the account chosen and the category short, a line warns it will be short and Done is on and records the charge", async () => {
    localStorage.setItem(SHORT_RULE_KEY, "cleanup");
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "323.58", merchant: "COSTCO", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$323.58 at COSTCO" });
    await user.click(await within(sheet).findByRole("radio", { name: "Household · $61 left · short by $263.08" }));

    expect(await within(footerOf(sheet)).findByText("Household will be short by $263.08")).toBeInTheDocument();
    expect(done(sheet)).toBeEnabled();
    await user.click(done(sheet));
    await waitFor(() => expect(where()).toBe("/"));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ accountId: "a1", categoryId: "c3", amount: 323.58 }), { localId: `alert-${alert.id}` });
  });

  it("a category with enough in it shows no warning line", async () => {
    localStorage.setItem(SHORT_RULE_KEY, "cleanup");
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$43.12 at Trader Joe's" });
    await user.click(await within(sheet).findByRole("radio", { name: /Groceries/ }));
    expect(within(footerOf(sheet)).queryByText(/will be short/)).not.toBeInTheDocument();
  });

  it("Cleanup mode: a split with a part its category cannot cover warns for that category and still lets Done through", async () => {
    localStorage.setItem(SHORT_RULE_KEY, "cleanup");
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "100.00", merchant: "Target", last4: "1234", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$100.00 at Target" });
    await user.click(await within(sheet).findByRole("button", { name: "Split" }));
    await user.selectOptions(within(sheet).getByLabelText("Category for part 1"), "c1");
    await user.type(within(sheet).getByLabelText("Amount for part 1"), "20");
    await user.selectOptions(within(sheet).getByLabelText("Category for part 2"), "c3");
    await user.type(within(sheet).getByLabelText("Amount for part 2"), "80");
    expect(await within(footerOf(sheet)).findByText("Household will be short by $19.50")).toBeInTheDocument();
    expect(done(sheet)).toBeEnabled();
  });

  it("Cleanup mode: with no account chosen and the category short, Done is grey and says under itself to choose the account; the warning is there too", async () => {
    localStorage.setItem(SHORT_RULE_KEY, "cleanup");
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "323.58", merchant: "COSTCO", last4: "9999", when: WHEN });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$323.58 at COSTCO" });
    await user.click(await within(sheet).findByRole("radio", { name: /Household/ }));

    const footer = footerOf(sheet);
    expect(done(sheet)).toBeDisabled();
    expect(within(footer).getByText("Household will be short by $263.08")).toBeInTheDocument();
    const why = within(footer).getByText("Choose the YNAB account first.");
    // under the button, and the button names it
    expect(done(sheet).compareDocumentPosition(why) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(done(sheet)).toHaveAccessibleDescription("Choose the YNAB account first.");

    await user.selectOptions(within(footer).getByLabelText("YNAB account"), "a2");
    expect(done(sheet)).toBeEnabled();
    expect(within(footer).queryByText(/Choose the YNAB account/)).not.toBeInTheDocument();
    expect(within(footer).getByText("Household will be short by $263.08")).toBeInTheDocument();
  });
});

describe("a possible duplicate hold: marked on Home, Keep clears the mark, Drop takes it off with no YNAB write (mw-mr4xgrw.67)", () => {
  const MARK = "Possible duplicate hold";
  const at = (minutes: number) => new Date(2026, 10, 21, 19, 33 + minutes).toISOString();
  const danbury = (minutes: number, amount = "100.00", merchant = "DANBURY HOSPITAL DANBURY USA") => backend.receive({ kind: "charge", amount, merchant, last4: "1234", when: at(minutes) });
  const writes = { create: vi.fn(), approve: vi.fn(), restore: vi.fn(), mergePairs: vi.fn() };

  beforeEach(() => {
    for (const fn of Object.values(writes)) fn.mockReset();
  });

  it("marks the later of two catches 3 minutes apart and not the earlier; Keep clears the mark and leaves it to sort", async () => {
    const user = userEvent.setup();
    danbury(0);
    const later = danbury(3);
    renderPhone();
    expect(await screen.findByRole("heading", { name: "Waiting · 2" })).toBeInTheDocument();
    expect(screen.getAllByText(MARK)).toHaveLength(1);
    expect(screen.getByText(MARK).closest("a")).toHaveAttribute("href", `/sort/${later.id}`);

    await user.click(screen.getByText(MARK));
    const sheet = await screen.findByRole("dialog", { name: "$100.00 at DANBURY HOSPITAL DANBURY USA" });
    await user.click(within(sheet).getByRole("button", { name: "Keep" }));
    expect(within(sheet).queryByRole("button", { name: "Keep" })).not.toBeInTheDocument();
    await user.click(within(sheet).getByRole("button", { name: "Later" }));
    await waitFor(() => expect(where()).toBe("/"));
    expect(await screen.findByRole("heading", { name: "Waiting · 2" })).toBeInTheDocument();
    expect(screen.queryByText(MARK)).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("tradetracker-sort-not-duplicate") ?? "[]")).toEqual([later.id]);
  });

  it("does not mark catches 11 minutes apart", async () => {
    danbury(0);
    danbury(11);
    renderPhone();
    expect(await screen.findByRole("heading", { name: "Waiting · 2" })).toBeInTheDocument();
    expect(screen.queryByText(MARK)).not.toBeInTheDocument();
  });

  it("Drop asks first: cancelling drops nothing; confirming takes it off the list, stays off after a reload, and never touches YNAB or the family's feed", async () => {
    const user = userEvent.setup();
    danbury(0);
    const later = danbury(3);
    const view = renderPhone("/", { writer: writes });
    await user.click(await screen.findByText(MARK));
    let sheet = await screen.findByRole("dialog", { name: "$100.00 at DANBURY HOSPITAL DANBURY USA" });

    await user.click(within(sheet).getByRole("button", { name: "Drop" }));
    expect(await screen.findByText("Drop this charge?")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Drop this charge?")).not.toBeInTheDocument();
    expect(where()).toBe(`/sort/${later.id}`);
    expect(localStorage.getItem("tradetracker-sort-dropped")).toBeNull();

    sheet = screen.getByRole("dialog", { name: "$100.00 at DANBURY HOSPITAL DANBURY USA" });
    await user.click(within(sheet).getByRole("button", { name: "Drop" }));
    const confirm = (await screen.findByText("Drop this charge?")).closest("div")!;
    await user.click(within(confirm).getByRole("button", { name: "Drop" }));

    await waitFor(() => expect(where()).toBe("/"));
    expect(await screen.findByRole("heading", { name: "Waiting · 1" })).toBeInTheDocument();
    expect(screen.queryByText(MARK)).not.toBeInTheDocument();
    for (const fn of Object.values(writes)) expect(fn).not.toHaveBeenCalled();
    expect(backend.requests.filter((r) => r.method === "DELETE")).toEqual([]);
    expect(backend.feed).toHaveLength(2);

    // a reload: the phone's own record keeps it off
    view.unmount();
    renderPhone("/", { writer: writes });
    expect(await screen.findByRole("heading", { name: "Waiting · 1" })).toBeInTheDocument();
    expect(screen.queryByText(MARK)).not.toBeInTheDocument();
    for (const fn of Object.values(writes)) expect(fn).not.toHaveBeenCalled();
  });

  it("the Nov 21 Danbury trio: the first is sorted with Done, the other two waiting are marked, the $0.01 at 7:37 is not their duplicate and can be Dropped", async () => {
    const user = userEvent.setup();
    const first = danbury(0);
    const second = danbury(0);
    const third = danbury(0);
    const penny = danbury(4, "0.01", "NORWALK HOS DANBURY USA");
    renderPhone("/", { writer: writes });
    expect(await screen.findByRole("heading", { name: "Waiting · 4" })).toBeInTheDocument();
    // nothing is sorted yet; the penny is looked at and left for later
    await user.click(await screen.findByRole("link", { name: /\$0\.01/ }));
    let sheet = await screen.findByRole("dialog", { name: "$0.01 at NORWALK HOS DANBURY USA" });
    await user.click(within(sheet).getByRole("button", { name: "Later" }));
    await waitFor(() => expect(where()).toBe("/"));

    // the first is sorted into YNAB
    const rows = screen.getAllByRole("link").filter((l) => l.getAttribute("href") === `/sort/${first.id}`);
    await user.click(rows[0]!);
    sheet = await screen.findByRole("dialog", { name: "$100.00 at DANBURY HOSPITAL DANBURY USA" });
    await user.click(await within(sheet).findByRole("radio", { name: "Groceries · $212 left" }));
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(where()).toBe("/"));
    expect(writes.create).toHaveBeenCalledTimes(1);

    expect(await screen.findByRole("heading", { name: "Waiting · 3" })).toBeInTheDocument();
    const marked = screen.getAllByText(MARK).map((m) => m.closest("a")?.getAttribute("href"));
    expect(marked.sort()).toEqual([`/sort/${second.id}`, `/sort/${third.id}`].sort());
    const pennyRow = screen.getByRole("link", { name: /\$0\.01/ });
    expect(pennyRow).not.toHaveTextContent(MARK);

    // the penny can be Dropped, with no write
    await user.click(pennyRow);
    sheet = await screen.findByRole("dialog", { name: "$0.01 at NORWALK HOS DANBURY USA" });
    await user.click(within(sheet).getByRole("button", { name: "Drop" }));
    const confirm = (await screen.findByText("Drop this charge?")).closest("div")!;
    await user.click(within(confirm).getByRole("button", { name: "Drop" }));
    await waitFor(() => expect(where()).toBe("/"));
    expect(await screen.findByRole("heading", { name: "Waiting · 2" })).toBeInTheDocument();
    expect(screen.queryByText(/\$0\.01/, { selector: "a *" })).not.toBeInTheDocument();
    expect(writes.create).toHaveBeenCalledTimes(1);
    expect(backend.feed.map((a) => a.id)).toContain(penny.id);
  });
});

describe("the Sort sheet: a write that fails after the take is said where he is (mw-mr4xgrw.92)", () => {
  const WORDS = "This phone could not keep the transaction.";
  // the charge happened just now: one older than 25 days that leaves the feed is the backend's sweep, and names nobody whatever the app does
  const JUST_NOW = new Date().toISOString();
  /** A create that answers only when the test says so. */
  const heldCreate = () => {
    const held: { resolve: () => void; reject: () => void } = { resolve: () => {}, reject: () => {} };
    create.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          held.resolve = () => resolve("local-id");
          held.reject = () => reject(new Error(WORDS));
        }),
    );
    return held;
  };
  /**
   * The backend does what a claim asks at once; its answer reaches the phone only when the test says so (answer), and the phone
   * gives up waiting for it only when the test says so (pass). Call before renderPhone.
   */
  const heldClaimAnswer = () => {
    const real = client;
    const held = { answer: () => {}, ...heldTakeDeadline() };
    client = {
      ...real,
      claim: async (id) => {
        const claimed = await real.claim(id);
        await new Promise<void>((resolve) => (held.answer = resolve));
        return claimed;
      },
    };
    return held;
  };
  /** the feed is read again, as when the network comes back */
  const readFeedAgain = () => act(() => void window.dispatchEvent(new Event("online")));
  const sortedToday = () => screen.findByRole("list", { name: "Sorted today" });
  /** Done is off until the card's account has been read from the phone, and a tap before that does nothing */
  const tapDone = async (user: ReturnType<typeof userEvent.setup>, sheet: HTMLElement) => {
    const done = within(sheet).getByRole("button", { name: "Done" });
    await waitFor(() => expect(done).toBeEnabled());
    await user.click(done);
  };
  const doneOnDunkin = async (user: ReturnType<typeof userEvent.setup>, beforeDone: () => void = () => {}) => {
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: JUST_NOW });
    const phone = renderPhone();
    await user.click(await screen.findByRole("link", { name: /Dunkin'/ }));
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
    beforeDone();
    await tapDone(user, sheet);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    return { alert, phone, sheet };
  };
  const notSaved = () => screen.findByRole("region", { name: "Not saved" });
  const failAfterLater = async (user: ReturnType<typeof userEvent.setup>) => {
    const held = heldCreate();
    const done = await doneOnDunkin(user);
    await user.click(within(done.sheet).getByRole("button", { name: "Later" }));
    await waitFor(() => expect(where()).toBe("/"));
    await act(async () => held.reject());
    return done;
  };

  it("after Later: Home says the charge was not saved, with its merchant and amount, and records and teaches nothing", async () => {
    const user = userEvent.setup();
    await failAfterLater(user);

    const line = await notSaved();
    expect(within(line).getByText("$8.50 at Dunkin' was not saved.")).toBeInTheDocument();
    expect(within(line).getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(within(line).getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
    expect(readHistory("Dunkin'")).toHaveLength(0);
    expect(screen.queryByRole("list", { name: "Sorted today" })).not.toBeInTheDocument();
  });

  it("he stays and the sheet has given way because the charge is taken: the failure is shown there", async () => {
    const user = userEvent.setup();
    const held = heldCreate();
    const { alert } = await doneOnDunkin(user);
    // the feed is read again (a push) while the write is still out: the taken charge is gone from it
    act(() => void window.dispatchEvent(new Event("online")));
    const gone = await screen.findByRole("dialog", { name: "Sort a charge" });
    await act(async () => held.reject());

    expect(await within(gone).findByText("$8.50 at Dunkin' was not saved.")).toBeInTheDocument();
    expect(within(gone).queryByText(/sorted on another phone/)).not.toBeInTheDocument();
    expect(where()).toBe(`/sort/${alert.id}`);
    // another phone did not sort it, so Sorted today does not say one did
    await user.click(within(gone).getByRole("button", { name: "Close" }));
    expect(await notSaved()).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Sorted today" })).not.toBeInTheDocument();
  });

  it("Dismiss on the sheet that has given way closes it, and no other phone is said to have sorted the charge", async () => {
    const user = userEvent.setup();
    const held = heldCreate();
    await doneOnDunkin(user);
    act(() => void window.dispatchEvent(new Event("online")));
    const gone = await screen.findByRole("dialog", { name: "Sort a charge" });
    await act(async () => held.reject());
    await user.click(await within(gone).findByRole("button", { name: "Dismiss" }));

    await waitFor(() => expect(where()).toBe("/"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Sorted today" })).not.toBeInTheDocument();
  });

  it("Dismiss before the feed is read again leaves no charge waiting and none sorted by another phone", async () => {
    const user = userEvent.setup();
    await failAfterLater(user);
    await user.click(within(await notSaved()).getByRole("button", { name: "Dismiss" }));
    expect(await screen.findByRole("heading", { name: "Waiting · 0" })).toBeInTheDocument();
    act(() => void window.dispatchEvent(new Event("online")));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
    expect(screen.queryByRole("list", { name: "Sorted today" })).not.toBeInTheDocument();
  });

  it("the sheet still open says it, and Done again writes it, though the charge is already this phone's", async () => {
    const user = userEvent.setup();
    create.mockRejectedValueOnce(new Error(WORDS));
    const { alert, sheet } = await doneOnDunkin(user);
    expect(await within(sheet).findByText(WORDS)).toBeInTheDocument();

    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(where()).toBe("/"));
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]![1]).toEqual({ localId: `alert-${alert.id}` });
    expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument();
  });

  it("Try again makes the same write once, under the same localId; the line goes and the charge is recorded", async () => {
    const user = userEvent.setup();
    const { alert, phone } = await failAfterLater(user);
    // the line is kept on the phone: it is still there after the app is opened again
    phone.unmount();
    renderPhone();
    await user.click(within(await notSaved()).getByRole("button", { name: "Try again" }));

    await waitFor(() => expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument());
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
    expect(create.mock.calls[1]![1]).toEqual({ localId: `alert-${alert.id}` });
    expect(readHistory("Dunkin'")).toHaveLength(1);
    expect(await screen.findByRole("list", { name: "Sorted today" })).toHaveTextContent("Jonathan");
  });

  it("a second failure keeps the line", async () => {
    const user = userEvent.setup();
    await failAfterLater(user);
    create.mockRejectedValueOnce(new Error("Still no room."));
    await user.click(within(await notSaved()).getByRole("button", { name: "Try again" }));

    const line = await notSaved();
    expect(await within(line).findByText("Still no room.")).toBeInTheDocument();
    expect(within(line).getByText("$8.50 at Dunkin' was not saved.")).toBeInTheDocument();
    expect(within(line).getByRole("button", { name: "Try again" })).toBeEnabled();
    expect(create).toHaveBeenCalledTimes(2);
    expect(readHistory("Dunkin'")).toHaveLength(0);
  });

  it("Dismiss takes the line away and writes nothing", async () => {
    const user = userEvent.setup();
    const { phone } = await failAfterLater(user);
    await user.click(within(await notSaved()).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument());

    phone.unmount();
    renderPhone();
    expect(await screen.findByRole("heading", { name: "Waiting · 0" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("the backend out of reach: Try again leaves a charge another phone has meanwhile taken", async () => {
    const user = userEvent.setup();
    const held = heldCreate();
    const { alert, sheet } = await doneOnDunkin(user, () => (backend.refuse = { status: 503 }));
    await user.click(within(sheet).getByRole("button", { name: "Later" }));
    await act(async () => held.reject());
    const line = await notSaved();
    backend.refuse = null;
    expect(await makeAlertsClient(BACKEND, new Uint8Array(32).fill(9), backend.fetch).claim(alert.id)).toBe(true);

    await user.click(within(line).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument());
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("feed read during Done: Sorted today names this phone, which is still writing the charge (mw-mr4xgrw.95)", async () => {
    const user = userEvent.setup();
    const held = heldCreate();
    await doneOnDunkin(user);
    readFeedAgain();
    await screen.findByRole("dialog", { name: "Sort a charge" });
    await act(async () => held.resolve());

    await waitFor(() => expect(where()).toBe("/"));
    const sorted = await sortedToday();
    expect(within(sorted).getByText("Jonathan")).toBeInTheDocument();
    expect(within(sorted).queryByText("Sarah")).not.toBeInTheDocument();
  });

  it("a feed read while the claim is still unanswered names this phone too (mw-mr4xgrw.95)", async () => {
    const user = userEvent.setup();
    const claim = heldClaimAnswer();
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: JUST_NOW });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
    await tapDone(user, sheet);
    await waitFor(() => expect(backend.feed).toEqual([]));
    readFeedAgain();
    await screen.findByRole("dialog", { name: "Sort a charge" });
    await act(async () => claim.answer());

    await waitFor(() => expect(where()).toBe("/"));
    const sorted = await sortedToday();
    expect(within(sorted).getByText("Jonathan")).toBeInTheDocument();
    expect(within(sorted).queryByText("Sarah")).not.toBeInTheDocument();
  });

  it("a feed read during Done for a charge the other phone had taken still names them (mw-mr4xgrw.95)", async () => {
    const user = userEvent.setup();
    const claim = heldClaimAnswer();
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: JUST_NOW });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
    expect(await makeAlertsClient(BACKEND, new Uint8Array(32).fill(9), backend.fetch).claim(alert.id)).toBe(true);
    const before = backend.requests.filter((r) => r.method === "DELETE").length;
    await tapDone(user, sheet);
    await waitFor(() => expect(backend.requests.filter((r) => r.method === "DELETE")).toHaveLength(before + 1));
    readFeedAgain();
    await screen.findByRole("dialog", { name: "Sort a charge" });
    await act(async () => claim.answer());

    expect(within(await sortedToday()).getByText("Sarah")).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
  });

  it("a feed read while Try again is taking the charge neither drops its line nor names the other phone (mw-mr4xgrw.95)", async () => {
    const user = userEvent.setup();
    const claim = heldClaimAnswer();
    const held = heldCreate();
    // the backend is out of reach at Done, so the charge is still everybody's when Try again takes it
    const { sheet } = await doneOnDunkin(user, () => (backend.refuse = { status: 503 }));
    await user.click(within(sheet).getByRole("button", { name: "Later" }));
    await act(async () => held.reject());
    const line = await notSaved();
    backend.refuse = null;

    await user.click(within(line).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(backend.feed).toEqual([]));
    readFeedAgain();
    expect(await screen.findByRole("heading", { name: "Waiting · 0" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Not saved" })).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Sorted today" })).not.toBeInTheDocument();
    await act(async () => claim.answer());

    await waitFor(() => expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument());
    expect(within(await sortedToday()).getByText("Jonathan")).toBeInTheDocument();
    expect(create).toHaveBeenCalledTimes(2);
  });

  // mw-mr4xgrw.123: what is sent is read at the tap, so a change made while it goes would be lost without a word
  describe("while Done is being sent, what it writes cannot be changed (mw-mr4xgrw.123)", () => {
    const openCharge = async (user: ReturnType<typeof userEvent.setup>, last4 = "1234") => {
      const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4, when: JUST_NOW });
      renderPhone(`/sort/${alert.id}`);
      const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
      await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
      return { alert, sheet };
    };

    it("while Done is being sent, a category pick, Split and the memo are refused", async () => {
      const user = userEvent.setup();
      const claim = heldClaimAnswer();
      const { alert, sheet } = await openCharge(user);
      await user.type(await within(sheet).findByLabelText("Memo"), "Coffee");
      await user.click(within(sheet).getByRole("button", { name: "Done" }));

      const groceries = within(sheet).getByRole("radio", { name: /Groceries/ });
      await user.click(groceries);
      expect(groceries).toHaveAttribute("aria-checked", "false");
      expect(within(sheet).getByRole("radio", { name: /Eating Out/ })).toHaveAttribute("aria-checked", "true");
      expect(groceries).toBeDisabled();
      expect(within(sheet).getByRole("button", { name: "Split" })).toBeDisabled();
      await user.type(within(sheet).getByLabelText("Memo"), " and a bagel");
      expect(within(sheet).getByLabelText("Memo")).toHaveValue("Coffee");

      await act(async () => claim.answer());
      await waitFor(() => expect(where()).toBe("/"));
      expect(create.mock.calls).toEqual([[expect.objectContaining({ categoryId: "c2", memo: "Coffee" }), { localId: `alert-${alert.id}` }]]);
    });

    it("while Done is being sent, words still coming from the mic are not added to the memo", async () => {
      const mic = installMic(window, { openMs: 10 });
      try {
        const user = userEvent.setup();
        const claim = heldClaimAnswer();
        const { sheet } = await openCharge(user);
        const memo = await within(sheet).findByLabelText<HTMLInputElement>("Memo");
        const button = within(sheet).getByRole("button", { name: "Hold to talk: Memo" });
        fireEvent.pointerDown(button);
        await waitFor(() => expect(memo.value).toContain("Please"), { timeout: ASYNC_WAIT_MS });
        fireEvent.click(within(sheet).getByRole("button", { name: "Done" }));
        const sent = memo.value;
        // the mic is still held: the fake says the rest of its sentence over the next moments
        await act(() => new Promise<void>((resolve) => setTimeout(resolve, 500)));
        expect(memo).toHaveValue(sent);

        await act(async () => claim.answer());
        await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
        expect(create.mock.calls[0]![0]).toMatchObject({ memo: sent });
      } finally {
        mic.uninstall();
      }
    });

    it("while Done is being sent, the split parts are refused, and a write that fails gives them back", async () => {
      const user = userEvent.setup();
      const held = heldCreate();
      const { sheet } = await openCharge(user);
      await user.click(within(sheet).getByRole("button", { name: "Split" }));
      await user.selectOptions(within(sheet).getByLabelText("Category for part 1"), "c1");
      await user.type(within(sheet).getByLabelText("Amount for part 1"), "5");
      await user.selectOptions(within(sheet).getByLabelText("Category for part 2"), "c3");
      await user.type(within(sheet).getByLabelText("Amount for part 2"), "3.50");
      await user.click(within(sheet).getByRole("button", { name: "Done" }));
      await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
      // the claim is in, so the charge is still on this sheet only until the feed is read again
      expect(within(sheet).getByLabelText("Category for part 1")).toBeDisabled();
      expect(within(sheet).getByLabelText("Amount for part 1")).toBeDisabled();
      expect(within(sheet).getByRole("button", { name: "Add a part" })).toBeDisabled();
      expect(within(sheet).getByRole("button", { name: "One category" })).toBeDisabled();

      await act(async () => held.reject());
      expect(await within(sheet).findByText(WORDS)).toBeInTheDocument();
      expect(within(sheet).getByLabelText("Category for part 1")).toBeEnabled();
      expect(within(sheet).getByLabelText("Memo")).toBeEnabled();
    });

    it("while Done is being sent, the account of a card not yet known cannot be changed", async () => {
      const user = userEvent.setup();
      const claim = heldClaimAnswer();
      const { sheet } = await openCharge(user, "9999");
      await user.selectOptions(within(sheet).getByLabelText("YNAB account"), "a1");
      await user.click(within(sheet).getByRole("button", { name: "Done" }));

      expect(within(sheet).getByLabelText("YNAB account")).toBeDisabled();

      await act(async () => claim.answer());
      await waitFor(() => expect(where()).toBe("/"));
      expect(create.mock.calls[0]![0]).toMatchObject({ accountId: "a1" });
    });

    it("while Done is being sent, a sheet opened again after Later is off too", async () => {
      const user = userEvent.setup();
      const claim = heldClaimAnswer();
      const { sheet } = await openCharge(user);
      await user.click(within(sheet).getByRole("button", { name: "Done" }));
      await user.click(within(sheet).getByRole("button", { name: "Later" }));
      await user.click(await screen.findByRole("link", { name: /Dunkin'/ }));
      const again = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });

      expect(await within(again).findByRole("radio", { name: /Groceries/ })).toBeDisabled();
      expect(within(again).getByLabelText("Memo")).toBeDisabled();

      await act(async () => claim.answer());
      await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    });

    it("Not mine is off while Done is being sent, and so are Mine after all and Keep; Later stays on (mw-mr4xgrw.149)", async () => {
      const user = userEvent.setup();
      const claim = heldClaimAnswer();
      const { alert, sheet } = await openCharge(user);
      await user.click(within(sheet).getByRole("button", { name: "Done" }));

      const notMine = within(sheet).getByRole("button", { name: "Not mine" });
      expect(notMine).toBeDisabled();
      await user.click(notMine);
      expect(where()).toBe(`/sort/${alert.id}`);
      expect(within(sheet).getByRole("button", { name: "Later" })).toBeEnabled();
      await act(async () => claim.answer());
      await waitFor(() => expect(where()).toBe("/"));
      expect(create).toHaveBeenCalledTimes(1);
      cleanup();

      // "Mine after all" and "Keep" are drawn for a charge handed over and marked a possible duplicate
      backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: new Date(Date.now() - 3 * 60_000).toISOString() });
      const second = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: JUST_NOW });
      handOff(second.id);
      renderPhone(`/sort/${second.id}`);
      const other = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
      await user.click(await within(other).findByRole("radio", { name: /Eating Out/ }));
      expect(within(other).getByRole("button", { name: "Mine after all" })).toBeEnabled();
      expect(within(other).getByRole("button", { name: "Keep" })).toBeEnabled();
      await user.click(within(other).getByRole("button", { name: "Done" }));

      expect(within(other).getByRole("button", { name: "Mine after all" })).toBeDisabled();
      expect(within(other).getByRole("button", { name: "Keep" })).toBeDisabled();
      const later = within(other).getByRole("button", { name: "Later" });
      expect(later).toBeEnabled();
      await user.click(later);
      expect(where()).toBe("/");
      await act(async () => claim.answer());
      await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    });

    const oneFoodAnswer: ReceiptReconcileAnswer = {
      store: "Dunkin'",
      date: null,
      subtotal: 8.5,
      tax: 0,
      total: 8.5,
      lines: [
        { text: "COFFEE", price: 5, quantity: 1, weightLbs: null, tripItemId: null, confidence: "high" },
        { text: "SPONGE", price: 3.5, quantity: 1, weightLbs: null, tripItemId: null, confidence: "high" },
      ],
      unreadable: null,
    };
    const answers = {
      "one category": [{ category: "Groceries", amount: 8.5 }],
      parts: [{ category: "Groceries", amount: 5 }, { category: "Household", amount: 3.5 }],
    };

    it.each([
      { sent: "a category", answer: "one category" as const },
      { sent: "a category", answer: "parts" as const },
      { sent: "a split", answer: "one category" as const },
      { sent: "a split", answer: "parts" as const },
    ])("a receipt answer during Done changes nothing: $sent sent, an answer of $answer (mw-mr4xgrw.149)", async ({ sent, answer }) => {
      const user = userEvent.setup();
      const held = heldCreate();
      let release: () => void = () => {};
      // the first read fails, so there is a Try again; the second answers when the test says so
      const readReceipt = vi.fn<ReceiptReader>(
        () => new Promise((resolve) => (release = () => resolve({ ok: true, answer: oneFoodAnswer }))),
      );
      readReceipt.mockResolvedValueOnce({ ok: false, error: "The factory could not read the receipt." });
      const suggest = vi.fn<SortChargeAsk>(async () => ({ split: answers[answer], why: "It is all food." }));
      const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: JUST_NOW });
      keepReceiptShots(alert.id, [new Blob(["jpeg"], { type: "image/jpeg" }) as unknown as globalThis.Blob]);
      renderPhone(`/sort/${alert.id}`, { readReceipt, suggest });
      const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
      await within(sheet).findByText("The factory could not read the receipt.");

      if (sent === "a split") {
        await user.click(within(sheet).getByRole("button", { name: "Split" }));
        await user.selectOptions(within(sheet).getByLabelText("Category for part 1"), "c2");
        await user.type(within(sheet).getByLabelText("Amount for part 1"), "6");
        await user.selectOptions(within(sheet).getByLabelText("Category for part 2"), "c3");
        await user.type(within(sheet).getByLabelText("Amount for part 2"), "2.50");
      } else {
        await user.click(within(sheet).getByRole("radio", { name: /Eating Out/ }));
      }
      const asSent = () => {
        if (sent === "a split") {
          expect(within(sheet).getByLabelText("Category for part 1")).toHaveValue("c2");
          expect(within(sheet).getByLabelText("Amount for part 1")).toHaveValue("6");
          expect(within(sheet).getByLabelText("Category for part 2")).toHaveValue("c3");
          expect(within(sheet).getByLabelText("Amount for part 2")).toHaveValue("2.50");
        } else {
          expect(within(sheet).queryByLabelText("Category for part 1")).not.toBeInTheDocument();
          expect(within(sheet).getByRole("radio", { name: /Eating Out/ })).toHaveAttribute("aria-checked", "true");
        }
      };

      await user.click(within(sheet).getByRole("button", { name: "Try again" }));
      expect(await within(sheet).findByText("Reading the receipt…")).toBeInTheDocument();
      await user.click(within(sheet).getByRole("button", { name: "Done" }));
      await waitFor(() => expect(create).toHaveBeenCalledTimes(1));

      await act(async () => release());
      // what the receipt read is still said
      expect(await within(sheet).findByText(/From the receipt/)).toBeInTheDocument();
      asSent();

      await act(async () => held.reject());
      expect(await within(sheet).findByText(WORDS)).toBeInTheDocument();
      asSent();
      expect(within(sheet).getByRole("button", { name: "Done" })).toBeEnabled();
    });

    it("a suggestion answer during Done changes nothing, on a sheet opened again after Later (mw-mr4xgrw.149)", async () => {
      const user = userEvent.setup();
      const claim = heldClaimAnswer();
      const suggest = vi.fn<SortChargeAsk>(async () => ({ category: "Household", why: "Sponges are for the house." }));
      const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: JUST_NOW });
      renderPhone(`/sort/${alert.id}`, { suggest });
      const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
      expect(await within(sheet).findByText(/Sponges are for the house/)).toBeInTheDocument();
      await user.click(within(sheet).getByRole("button", { name: "Show all categories" }));
      await user.click(within(sheet).getByRole("radio", { name: /Eating Out/ }));
      await user.click(within(sheet).getByRole("button", { name: "Done" }));
      await user.click(within(sheet).getByRole("button", { name: "Later" }));
      await user.click(await screen.findByRole("link", { name: /Dunkin'/ }));
      const again = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
      await within(again).findByRole("radio", { name: /Household/ });
      await settle();

      expect(within(again).getByRole("radio", { name: /Household/ })).toHaveAttribute("aria-checked", "false");
      expect(within(again).queryByText(/Sponges are for the house/)).not.toBeInTheDocument();
      await act(async () => claim.answer());
      await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    });
  });

  const createCalled = (times: number) => waitFor(() => expect(create).toHaveBeenCalledTimes(times));
  /** The app is closed: nothing of the old one goes on writing, and what opens next has only what the phone kept. */
  const restart = (phone: ReturnType<typeof renderPhone>) => {
    phone.unmount();
    create = vi.fn(async () => "local-id");
    return renderPhone();
  };
  /** Done with the backend out of reach and a write that fails: a line under "Not saved" whose charge is still everybody's. */
  const unclaimedLine = async (user: ReturnType<typeof userEvent.setup>) => {
    const held = heldCreate();
    const done = await doneOnDunkin(user, () => (backend.refuse = { status: 503 }));
    await user.click(within(done.sheet).getByRole("button", { name: "Later" }));
    await act(async () => held.reject());
    const line = await notSaved();
    backend.refuse = null;
    return { ...done, line };
  };
  /** another phone claims the alert */
  const otherClaims = async (id: string) => expect(await makeAlertsClient(BACKEND, new Uint8Array(32).fill(9), backend.fetch).claim(id)).toBe(true);
  /** what a read of the feed leaves behind has been drawn */
  const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));

  it("closed during Done: Home says the charge was not saved, and no other phone is said to have sorted it (mw-mr4xgrw.104)", async () => {
    const user = userEvent.setup();
    const real = client;
    heldClaimAnswer();
    create.mockImplementation(() => new Promise(() => {}));
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: JUST_NOW });
    const phone = renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
    await tapDone(user, sheet);
    await waitFor(() => expect(backend.feed).toEqual([]));

    client = real;
    restart(phone);

    expect(await screen.findByRole("heading", { name: "Waiting · 0" })).toBeInTheDocument();
    const line = await notSaved();
    expect(within(line).getByText("$8.50 at Dunkin' was not saved.")).toBeInTheDocument();
    expect(within(line).getByText("The app was closed before this was saved.")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Sorted today" })).not.toBeInTheDocument();

    // the claim was this phone's: the backend says it is gone, and Try again writes it all the same, looking in YNAB first
    await user.click(within(line).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("list", { name: "Sorted today" })).toHaveTextContent("Jonathan");
    expect(create.mock.calls).toEqual([[expect.objectContaining({ amount: 8.5, categoryId: "c2" }), { localId: `alert-${alert.id}`, lookFirst: true }]]);
    expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument();
  });

  describe("a transfer YNAB already holds, which Done does not write (mw-mr4xgrw.125)", () => {
    beforeEach(async () => {
      await new YnabRepository().applyAccounts([accountOf("pnc", "PNC Checking"), accountOf("awf", "Amazon & Whole Foods", "creditCard")], 2);
      await new YnabRepository().applyPayees([{ id: "tp-awf", name: "Transfer : Amazon & Whole Foods", deleted: false, transfer_account_id: "awf" }], 1);
    });
    /** Done on a payment YNAB holds as a transfer, then the app is closed with the claim unanswered. */
    const closedDuringDone = async (user: ReturnType<typeof userEvent.setup>, claim: AlertsClient["claim"]) => {
      const held = fakeYnab("good", [{ id: "b1", name: "Our Budget", categoryGroups: [], accounts: [], payees: [] }]);
      const date = chargeDate(JUST_NOW);
      held.transactions.push(
        { id: "h1", account_id: "pnc", date, amount: -684_730, payee_name: "Transfer : Amazon & Whole Foods", category_id: null, transfer_account_id: "awf" },
        { id: "h2", account_id: "awf", date, amount: 684_730, payee_name: "Transfer : PNC Checking", category_id: null, transfer_account_id: "pnc" },
      );
      const real = client;
      client = { ...real, claim };
      heldTakeDeadline();
      const alert = backend.receive({ kind: "charge", amount: "684.73", last4: "4944", when: JUST_NOW });
      const phone = renderPhone(`/sort/${alert.id}`, { refreshTally: () => refreshTally(createYnabClient("good", held.fetch)) });
      const sheet = await screen.findByRole("dialog", { name: "$684.73 at A charge" });
      expect(await within(sheet).findByText("Transfer from PNC Checking to Amazon & Whole Foods")).toBeInTheDocument();
      const done = within(sheet).getByRole("button", { name: "Done" });
      await waitFor(() => expect(done).toBeEnabled());
      await user.click(done);
      return { alert, phone, real };
    };
    const reads = () => backend.requests.filter((r) => r.method === "GET" && r.path.startsWith("/api/alerts?")).length;

    it("closed during a held transfer: the next open names no other phone and shows no line (mw-mr4xgrw.125)", async () => {
      const user = userEvent.setup();
      const claim = client.claim;
      const { phone, real } = await closedDuringDone(user, async (id) => {
        await claim(id);
        return new Promise<boolean>(() => {});
      });
      await waitFor(() => expect(backend.feed).toEqual([]));

      client = real;
      const before = reads();
      restart(phone);

      await waitFor(() => expect(reads()).toBeGreaterThan(before));
      expect(await screen.findByRole("heading", { name: "Waiting · 0" })).toBeInTheDocument();
      await settle();
      expect(screen.queryByRole("list", { name: "Sorted today" })).not.toBeInTheDocument();
      expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument();
      expect(localStorage.getItem(UNSAVED_KEY)).toBeNull();
      expect(create).not.toHaveBeenCalled();
    });

    it("closed during a held transfer and opened again on its sheet: it is not said to be sorted on another phone (mw-mr4xgrw.125)", async () => {
      const user = userEvent.setup();
      const claim = client.claim;
      const { alert, phone, real } = await closedDuringDone(user, async (id) => {
        await claim(id);
        return new Promise<boolean>(() => {});
      });
      await waitFor(() => expect(backend.feed).toEqual([]));

      client = real;
      phone.unmount();
      renderPhone(`/sort/${alert.id}`);

      // the screen, not one dialog: the sheet's dialog is replaced while the phone's settings and the feed are read
      expect(await screen.findByText("You sorted this charge already.")).toBeInTheDocument();
      expect(screen.queryByText(/sorted on another phone/)).not.toBeInTheDocument();
    });

    it("closed during a held transfer after a read that no longer listed it: nothing is left kept, and nobody is named (mw-mr4xgrw.125)", async () => {
      const user = userEvent.setup();
      const claim = client.claim;
      const { phone, real } = await closedDuringDone(user, async (id) => {
        await claim(id);
        return new Promise<boolean>(() => {});
      });
      await waitFor(() => expect(backend.feed).toEqual([]));
      readFeedAgain();
      await waitFor(() => expect(localStorage.getItem(KEPT_FEED_KEY)).toBe("[]"));
      // still in hand: what was kept of the claim stands
      expect(localStorage.getItem(UNSAVED_KEY)).not.toBeNull();

      client = real;
      restart(phone);

      await waitFor(() => expect(localStorage.getItem(UNSAVED_KEY)).toBeNull());
      expect(screen.queryByRole("list", { name: "Sorted today" })).not.toBeInTheDocument();
      expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument();
    });

    it("closed during a held transfer whose claim never reached the backend: a charge the other phone takes after is theirs (mw-mr4xgrw.125)", async () => {
      const user = userEvent.setup();
      const { alert, phone, real } = await closedDuringDone(user, () => new Promise<boolean>(() => {}));

      client = real;
      const before = reads();
      restart(phone);
      await waitFor(() => expect(reads()).toBeGreaterThan(before));
      expect(await screen.findByRole("heading", { name: "Waiting · 1" })).toBeInTheDocument();
      await settle();
      expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument();
      await otherClaims(alert.id);
      readFeedAgain();

      expect(within(await sortedToday()).getByText("Sarah")).toBeInTheDocument();
      expect(localStorage.getItem(UNSAVED_KEY)).toBeNull();
    });
  });

  it("claim answered late: the backend claims at once and answers after the deadline; Sorted today names this phone (mw-mr4xgrw.104)", async () => {
    const user = userEvent.setup();
    const claim = heldClaimAnswer();
    const held = heldCreate();
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: JUST_NOW });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
    await tapDone(user, sheet);
    await claim.pass();
    await createCalled(1);
    expect(backend.feed).toEqual([]);
    readFeedAgain();
    await screen.findByRole("dialog", { name: "Sort a charge" });
    await act(async () => held.resolve());

    await waitFor(() => expect(where()).toBe("/"));
    const sorted = await sortedToday();
    expect(within(sorted).getByText("Jonathan")).toBeInTheDocument();
    expect(within(sorted).queryByText("Sarah")).not.toBeInTheDocument();
  });

  it("sheet during Done: a feed read while the write is out never says another phone sorted the charge (mw-mr4xgrw.104)", async () => {
    const user = userEvent.setup();
    const held = heldCreate();
    await doneOnDunkin(user);
    readFeedAgain();
    const gone = await screen.findByRole("dialog", { name: "Sort a charge" });
    await settle();
    expect(within(gone).queryByText(/sorted on another phone/)).not.toBeInTheDocument();
    expect(within(gone).getByText("This phone is saving this charge now.")).toBeInTheDocument();
    // nothing has failed, so nothing is said to be unsaved
    expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument();
    await act(async () => held.resolve());
    await waitFor(() => expect(where()).toBe("/"));
  });

  it("reopened after Later while the write is out: Done is off and says why, so nothing is written twice (mw-mr4xgrw.104)", async () => {
    const user = userEvent.setup();
    const held = heldCreate();
    const { sheet } = await doneOnDunkin(user);
    await user.click(within(sheet).getByRole("button", { name: "Later" }));
    await waitFor(() => expect(where()).toBe("/"));
    expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument();
    await user.click(await screen.findByRole("link", { name: /Dunkin'/ }));
    const again = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await user.click(await within(again).findByRole("radio", { name: /Eating Out/ }));
    expect(within(again).getByRole("button", { name: "Done" })).toBeDisabled();
    expect(within(again).getByText("This phone is saving this charge now.")).toBeInTheDocument();
    expect(within(again).getByRole("button", { name: "Drop" })).toBeDisabled();
    await act(async () => held.resolve());

    expect(await within(await sortedToday()).findByText("Jonathan")).toBeInTheDocument();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("closed during Try again: the line stays and no other phone is named (mw-mr4xgrw.104)", async () => {
    const user = userEvent.setup();
    heldClaimAnswer();
    const { line, phone } = await unclaimedLine(user);
    await user.click(within(line).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(backend.feed).toEqual([]));

    restart(phone);

    expect(await screen.findByRole("heading", { name: "Waiting · 0" })).toBeInTheDocument();
    expect(await notSaved()).toHaveTextContent("$8.50 at Dunkin' was not saved.");
    expect(screen.queryByRole("list", { name: "Sorted today" })).not.toBeInTheDocument();
  });

  it("claim answered late in Try again: a feed read before the write ends names this phone (mw-mr4xgrw.104)", async () => {
    const user = userEvent.setup();
    const claim = heldClaimAnswer();
    const { line } = await unclaimedLine(user);
    const held = heldCreate();
    await user.click(within(line).getByRole("button", { name: "Try again" }));
    await claim.pass();
    await createCalled(2);
    readFeedAgain();
    await settle();
    await act(async () => held.resolve());

    const sorted = await sortedToday();
    expect(within(sorted).getByText("Jonathan")).toBeInTheDocument();
    expect(within(sorted).queryByText("Sarah")).not.toBeInTheDocument();
  });

  it("sheet during Try again: a feed read while the write is out never says another phone sorted it (mw-mr4xgrw.104)", async () => {
    const user = userEvent.setup();
    const first = heldCreate();
    await doneOnDunkin(user);
    readFeedAgain();
    const gone = await screen.findByRole("dialog", { name: "Sort a charge" });
    await act(async () => first.reject());
    const held = heldCreate();
    await user.click(await within(gone).findByRole("button", { name: "Try again" }));
    await createCalled(2);
    readFeedAgain();
    await settle();
    expect(within(gone).queryByText(/sorted on another phone/)).not.toBeInTheDocument();
    await act(async () => held.resolve());
    await waitFor(() => expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument());
  });

  it("claim answered late and the write fails: Try again writes it, though the backend says this phone's claim is gone (mw-mr4xgrw.104)", async () => {
    const user = userEvent.setup();
    const claim = heldClaimAnswer();
    create.mockRejectedValueOnce(new Error(WORDS));
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: JUST_NOW });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
    await tapDone(user, sheet);
    await claim.pass();
    expect(await within(sheet).findByText(WORDS)).toBeInTheDocument();
    await user.click(within(sheet).getByRole("button", { name: "Later" }));
    // the second claim is answered at once, so the held one above does not hold this one
    client.claim = makeAlertsClient(BACKEND, key, backend.fetch).claim;
    await user.click(within(await notSaved()).getByRole("button", { name: "Try again" }));

    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(within(await sortedToday()).getByText("Jonathan")).toBeInTheDocument();
  });

  it("closed while the claim never reached the backend: a charge the other phone takes after is theirs (mw-mr4xgrw.104)", async () => {
    const user = userEvent.setup();
    const real = client;
    client = { ...real, claim: () => new Promise<boolean>(() => {}) };
    // unmount does not stop the closed app's wait for the claim: left on the real clock it ends 4 s on, in a later test, and records this charge there
    heldTakeDeadline();
    create.mockImplementation(() => new Promise(() => {}));
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: JUST_NOW });
    const phone = renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
    await tapDone(user, sheet);
    client = real;
    const reads = () => backend.requests.filter((r) => r.method === "GET" && r.path.startsWith("/api/alerts?")).length;
    const before = reads();

    restart(phone);
    // the charge is still everybody's: it waits, and the line stands beside it
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    expect(await screen.findByRole("heading", { name: "Waiting · 1" })).toBeInTheDocument();
    expect(await notSaved()).toBeInTheDocument();
    await settle();
    await otherClaims(alert.id);
    readFeedAgain();

    expect(within(await sortedToday()).getByText("Sarah")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
  });

  describe("a feed read before cards load (mw-mr4xgrw.151)", () => {
    /** The phone's read of the family's cards answers only when the test says so (load). Call before renderPhone. */
    const heldCards = () => {
      const real = FamilyRepository.prototype.listCards;
      let load: () => void = () => {};
      const loaded = new Promise<void>((resolve) => (load = resolve));
      clockSpies.push(
        vi.spyOn(FamilyRepository.prototype, "listCards").mockImplementation(async function (this: FamilyRepository) {
          await loaded;
          return real.call(this);
        }),
      );
      return { load: () => act(async () => load()) };
    };
    const records = () => JSON.parse(localStorage.getItem(SORTED_KEY) ?? "[]") as { id: string; by: string }[];
    /** A charge this phone has seen waiting, claimed by the other phone while the app was closed. */
    const claimedWhileClosed = async () => {
      const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: JUST_NOW });
      const phone = renderPhone();
      expect(await screen.findByRole("heading", { name: "Waiting · 1" })).toBeInTheDocument();
      phone.unmount();
      await otherClaims(alert.id);
      return alert;
    };
    /** the app is open again and its read of the feed has found the charge gone, the cards still not read */
    const openedAndRead = async () => {
      const phone = renderPhone();
      await waitFor(() => expect(localStorage.getItem(KEPT_FEED_KEY)).toBe("[]"));
      await settle();
      return phone;
    };

    it("read before cards load: once they load, Sorted today and the record kept name the other person, once", async () => {
      const alert = await claimedWhileClosed();
      const cards = heldCards();
      await openedAndRead();
      expect(records()).toHaveLength(1);
      await cards.load();

      const sorted = await sortedToday();
      expect(await within(sorted).findByText("Sarah")).toBeInTheDocument();
      expect(within(sorted).getAllByRole("listitem")).toHaveLength(1);
      expect(records()).toEqual([expect.objectContaining({ id: alert.id, by: "Sarah" })]);
    });

    it("read before cards load and the app closed again: the next open names the other person", async () => {
      const alert = await claimedWhileClosed();
      heldCards();
      const phone = await openedAndRead();
      phone.unmount();
      clockSpies.splice(0).forEach((spy) => spy.mockRestore());
      renderPhone();

      expect(await within(await sortedToday()).findByText("Sarah")).toBeInTheDocument();
      expect(records()).toEqual([expect.objectContaining({ id: alert.id, by: "Sarah" })]);
    });

    it("read before cards load which do not say who the other person is: the line says Another phone", async () => {
      await new FamilyRepository().addCard({ lastFour: "9012", owner: "Sam" });
      const alert = await claimedWhileClosed();
      const cards = heldCards();
      await openedAndRead();
      await cards.load();
      await settle();

      expect(within(await sortedToday()).getByText("Another phone")).toBeInTheDocument();
      expect(records()).toEqual([expect.objectContaining({ id: alert.id, by: "Another phone" })]);
    });
  });

  it("an answer after the deadline that says another phone had it first still names them (mw-mr4xgrw.104)", async () => {
    const user = userEvent.setup();
    const claim = heldClaimAnswer();
    create.mockRejectedValueOnce(new Error(WORDS));
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: JUST_NOW });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
    await otherClaims(alert.id);
    await tapDone(user, sheet);
    await claim.pass();
    expect(await within(sheet).findByText(WORDS)).toBeInTheDocument();
    await act(async () => claim.answer());

    expect(within(await sortedToday()).getByText("Sarah")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument();
  });

  it("offline Done looks first: with the claim refused, the write looks for another phone's entry before it makes one (mw-mr4xgrw.126)", async () => {
    const user = userEvent.setup();
    const { alert } = await doneOnDunkin(user, () => (backend.refuse = { status: 503 }));

    expect(create.mock.calls[0]![1]).toEqual({ localId: `alert-${alert.id}`, lookFirst: true });
  });

  it("slow Done looks first: with the claim unanswered past the deadline, the write looks before it makes one (mw-mr4xgrw.126)", async () => {
    const user = userEvent.setup();
    const claim = heldClaimAnswer();
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: JUST_NOW });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
    await tapDone(user, sheet);
    await claim.pass();
    await createCalled(1);

    expect(create.mock.calls[0]![1]).toEqual({ localId: `alert-${alert.id}`, lookFirst: true });
    await waitFor(() => expect(where()).toBe("/"));
  });

  it("offline Try again looks first too (mw-mr4xgrw.126)", async () => {
    const user = userEvent.setup();
    const { alert, line } = await unclaimedLine(user);
    backend.refuse = { status: 503 };
    await user.click(within(line).getByRole("button", { name: "Try again" }));
    await createCalled(2);

    expect(create.mock.calls[1]![1]).toEqual({ localId: `alert-${alert.id}`, lookFirst: true });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument());
  });

  it("a Done whose claim is answered in time writes at once, looking for nothing first (mw-mr4xgrw.126)", async () => {
    const user = userEvent.setup();
    const { alert } = await doneOnDunkin(user);

    expect(create.mock.calls[0]![1]).toEqual({ localId: `alert-${alert.id}` });
    await waitFor(() => expect(where()).toBe("/"));
  });

  /** The backend does what a claim asks; the connection drops before its answer, as fetch rejects. Call before renderPhone. */
  const dropClaimAnswer = () => {
    const real = client;
    client = {
      ...real,
      claim: async (id) => {
        await real.claim(id);
        throw new TypeError("Failed to fetch");
      },
    };
  };

  it("claim answer dropped: the backend claims and the connection drops; a feed read during the write names this phone (mw-mr4xgrw.124)", async () => {
    const user = userEvent.setup();
    dropClaimAnswer();
    const held = heldCreate();
    const { alert } = await doneOnDunkin(user);
    expect(backend.feed).toEqual([]);
    expect(create.mock.calls[0]![1]).toEqual({ localId: `alert-${alert.id}`, lookFirst: true });
    readFeedAgain();
    await screen.findByRole("dialog", { name: "Sort a charge" });
    await settle();
    await act(async () => held.resolve());

    await waitFor(() => expect(where()).toBe("/"));
    const sorted = await sortedToday();
    expect(within(sorted).getByText("Jonathan")).toBeInTheDocument();
    expect(within(sorted).queryByText("Sarah")).not.toBeInTheDocument();
  });

  it("claim answer dropped through the door: the DELETE is taken and its answer lost; Sorted today names this phone (mw-mr4xgrw.124)", async () => {
    const user = userEvent.setup();
    client = makeAlertsClient(BACKEND, key, async (input, init) => {
      const response = await backend.fetch(input, init);
      if (init?.method === "DELETE") throw new TypeError("Failed to fetch");
      return response;
    });
    const held = heldCreate();
    await doneOnDunkin(user);
    readFeedAgain();
    await screen.findByRole("dialog", { name: "Sort a charge" });
    await settle();
    await act(async () => held.resolve());

    await waitFor(() => expect(where()).toBe("/"));
    expect(within(await sortedToday()).getByText("Jonathan")).toBeInTheDocument();
  });

  it("claim answer dropped in Try again: a feed read before the write ends names this phone (mw-mr4xgrw.124)", async () => {
    const user = userEvent.setup();
    dropClaimAnswer();
    const drops = client.claim;
    client.claim = makeAlertsClient(BACKEND, key, backend.fetch).claim;
    const { line } = await unclaimedLine(user);
    client.claim = drops;
    const held = heldCreate();
    await user.click(within(line).getByRole("button", { name: "Try again" }));
    await createCalled(2);
    readFeedAgain();
    await settle();
    await act(async () => held.resolve());

    const sorted = await sortedToday();
    expect(within(sorted).getByText("Jonathan")).toBeInTheDocument();
    expect(within(sorted).queryByText("Sarah")).not.toBeInTheDocument();
  });

  it("a claim that never left a phone with no network: a charge the other phone takes after a read listed it is theirs (mw-mr4xgrw.124)", async () => {
    const user = userEvent.setup();
    const real = client;
    client = { ...real, claim: () => Promise.reject(new TypeError("Failed to fetch")) };
    const held = heldCreate();
    const { alert, sheet } = await doneOnDunkin(user);
    client.claim = real.claim;
    await user.click(within(sheet).getByRole("button", { name: "Later" }));
    await act(async () => held.reject());
    await notSaved();
    readFeedAgain();
    await settle();
    await otherClaims(alert.id);
    readFeedAgain();

    expect(within(await sortedToday()).getByText("Sarah")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument();
  });

  it("a claim that fails after the deadline without being taken: a charge the other phone takes after is theirs (mw-mr4xgrw.124)", async () => {
    const user = userEvent.setup();
    const real = client;
    let fail: () => void = () => {};
    client = { ...real, claim: () => new Promise<boolean>((_, reject) => (fail = () => reject(new TypeError("Failed to fetch")))) };
    create.mockRejectedValueOnce(new Error(WORDS));
    const deadline = heldTakeDeadline();
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: JUST_NOW });
    renderPhone(`/sort/${alert.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
    await tapDone(user, sheet);
    await deadline.pass();
    expect(await within(sheet).findByText(WORDS)).toBeInTheDocument();
    await user.click(within(sheet).getByRole("button", { name: "Later" }));
    await act(async () => fail());
    readFeedAgain();
    await settle();
    await otherClaims(alert.id);
    readFeedAgain();

    expect(within(await sortedToday()).getByText("Sarah")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument();
  });
});

describe("the Sort sheet: a note fails after leaving, or while he looks (mw-mr4xgrw.226)", () => {
  const NOTED = "$8.50 at Dunkin' was entered in YNAB, but this phone could not note it.";
  const WHEN_NOW = new Date().toISOString();

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The phone's storage takes no record of what was sorted until `room` is called: the YNAB write is not touched. */
  const noRoomForTheNote = () => {
    const real = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k, v) {
      if (k === SORTED_KEY) throw new Error("no room");
      real.call(this, k, v);
    });
    return () => spy.mockRestore();
  };
  const heldCreate = () => {
    const held = { made: () => {} };
    create.mockImplementationOnce(() => new Promise((resolve) => (held.made = () => resolve("local-id"))));
    return held;
  };
  const doneOnDunkin = async (user: ReturnType<typeof userEvent.setup>) => {
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: WHEN_NOW });
    const phone = renderPhone();
    await user.click(await screen.findByRole("link", { name: /Dunkin'/ }));
    const sheet = await screen.findByRole("dialog", { name: "$8.50 at Dunkin'" });
    await user.click(await within(sheet).findByRole("radio", { name: /Eating Out/ }));
    const done = within(sheet).getByRole("button", { name: "Done" });
    await waitFor(() => expect(done).toBeEnabled());
    await user.click(done);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    return { alert, phone, sheet };
  };
  const notSaved = () => screen.findByRole("region", { name: "Not saved" });
  const notice = () => screen.findByRole("alert");
  /** The notice's own Try again notes it: the notice and the line go, the charge is sorted, and YNAB was written once. */
  const notedByTheNotice = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(within(screen.getByRole("alert")).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.queryByText(NOTED)).not.toBeInTheDocument();
    expect(localStorage.getItem(UNSAVED_KEY)).toBeNull();
    expect(readHistory("Dunkin'")).toHaveLength(1);
    expect(create).toHaveBeenCalledTimes(1);
  };

  it("the Sort sheet closed by Later: the notice and Home say the charge is in YNAB, and Try again runs the note alone", async () => {
    const user = userEvent.setup();
    const held = heldCreate();
    const { sheet } = await doneOnDunkin(user);
    await user.click(within(sheet).getByRole("button", { name: "Later" }));
    await waitFor(() => expect(where()).toBe("/"));
    const room = noRoomForTheNote();
    await act(async () => held.made());

    expect(within(await notice()).getByText(NOTED)).toBeInTheDocument();
    expect(within(await notSaved()).getByText(NOTED)).toBeInTheDocument();
    // still no room: the notice stays
    await user.click(within(screen.getByRole("alert")).getByRole("button", { name: "Try again" }));
    expect(await within(screen.getByRole("alert")).findByText("That failed again.")).toBeInTheDocument();
    room();
    await notedByTheNotice(user);
    expect(await screen.findByRole("list", { name: "Sorted today" })).toBeInTheDocument();
  });

  it("on the open sheet: it says the charge is in YNAB, offers no second Done and no notice; Try again runs the note alone", async () => {
    const user = userEvent.setup();
    const room = noRoomForTheNote();
    await doneOnDunkin(user);
    const gone = await screen.findByRole("dialog", { name: "Sort a charge" });
    expect(within(gone).getByText(NOTED)).toBeInTheDocument();
    expect(screen.queryByText(/could not keep the transaction/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Done" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    room();
    await user.click(within(gone).getByRole("button", { name: "Try again" }));
    expect(await within(gone).findByText("You sorted this charge already.")).toBeInTheDocument();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("the app opened again: Home still says it is in YNAB, the charge is not waiting, and Try again writes nothing to YNAB", async () => {
    const user = userEvent.setup();
    const room = noRoomForTheNote();
    const { phone } = await doneOnDunkin(user);
    await screen.findByRole("dialog", { name: "Sort a charge" });
    phone.unmount();
    renderPhone();
    const line = await notSaved();
    expect(within(line).getByText(NOTED)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Dunkin'/ })).not.toBeInTheDocument();

    // on the page, a note refused again reads the same and shows no notice
    await user.click(within(line).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(within(line).getByRole("button", { name: "Try again" })).toBeEnabled());
    expect(within(line).getByText(NOTED)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    room();
    await user.click(within(line).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument());
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("a note fails after leaving Home's Try again: the notice says the charge is in YNAB, and its Try again runs the note alone", async () => {
    const user = userEvent.setup();
    const alert = backend.receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: WHEN_NOW });
    // kept by an earlier run of the app, closed before the write was made
    localStorage.setItem(
      UNSAVED_KEY,
      JSON.stringify([
        {
          charge: { alert, amount: 8.5, merchant: "Dunkin'", owner: "Jonathan", mine: true, handed: false, duplicate: false },
          input: { accountId: "a1", date: chargeDate(alert.when), amount: 8.5, payeeName: "Dunkin'" },
          claimed: false,
          reason: "",
          sortedInto: [{ category: "Eating Out", amount: 8.5 }],
          teach: null,
          account: null,
        },
      ]),
    );
    const held = heldCreate();
    renderPhone();
    const tryIt = within(await notSaved()).getByRole("button", { name: "Try again" });
    await waitFor(() => expect(tryIt).toBeEnabled());
    await user.click(tryIt);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("link", { name: /Items Tracked/ }));
    await waitFor(() => expect(where()).toBe("/items"));
    const room = noRoomForTheNote();
    await act(async () => held.made());

    expect(within(await notice()).getByText(NOTED)).toBeInTheDocument();
    room();
    await notedByTheNotice(user);
  });

  it("Dismiss forgets the line of a note refused while the backend was out of reach, and the charge is not waiting again", async () => {
    const user = userEvent.setup();
    const real = client;
    client = { ...real, claim: async () => Promise.reject(new Error("offline")) };
    const room = noRoomForTheNote();
    await doneOnDunkin(user);
    const gone = await screen.findByRole("dialog", { name: "Sort a charge" });
    room();
    await user.click(within(gone).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(where()).toBe("/"));
    expect(await screen.findByRole("heading", { name: "Waiting · 0" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Not saved" })).not.toBeInTheDocument();
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe("Not sent to YNAB: a failed write refused by the phone is said under its row (mw-mr4xgrw.282)", () => {
  const WORDS = "Cleaners · $43.12 · Dec 1";
  const failedRow = () =>
    db.ynabOutbox.put({
      clientId: "w1",
      payload: { kind: "create", localId: "w1", transaction: { accountId: "a1", date: "2026-12-01", amount: 43.12, payeeName: "Cleaners" } },
      stage: "failed",
      queuedAt: 1,
      attempts: 1,
      reason: "Which one?",
    });

  it.each([
    ["Try again", `Not sent: ${WORDS}. Please try again.`],
    ["Discard", `Not discarded: ${WORDS}. Please try again.`],
  ])("%s", async (button, said) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await failedRow();
    const user = userEvent.setup();
    const write = vi.fn(async (clientId: string) => {
      await db.ynabOutbox.delete(clientId);
    });
    write.mockRejectedValueOnce(new Error("no room"));
    renderPhone("/", { writer: { create, retry: write, discard: write } });
    const region = await screen.findByRole("region", { name: "Not sent to YNAB" });

    await user.click(within(region).getByRole("button", { name: button }));
    const row = within(region).getByRole("listitem");
    expect(await within(row).findByRole("alert")).toHaveTextContent(said);
    expect(within(row).getByRole("button", { name: "Try again" })).toBeEnabled();
    expect(within(row).getByRole("button", { name: "Discard" })).toBeEnabled();

    await user.click(within(row).getByRole("button", { name: button }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Not sent to YNAB" })).not.toBeInTheDocument());
    expect(screen.queryByText(said)).not.toBeInTheDocument();
    expect(write).toHaveBeenCalledTimes(2);
  });
});

describe("a phone list refused: the tap says so and the sheet stays open (mw-mr4xgrw.283)", () => {
  const WORDS = "Not saved. Please try again.";
  const thrown: unknown[] = [];
  const onError = (event: ErrorEvent) => {
    event.preventDefault();
    thrown.push(event.error);
  };
  let full: string | null = null;

  beforeEach(() => {
    thrown.length = 0;
    full = null;
    vi.spyOn(console, "error").mockImplementation(() => {});
    window.addEventListener("error", onError);
    const real = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, name: string, value: string) {
      if (name === full) throw new DOMException("full", "QuotaExceededError");
      real.call(this, name, value);
    });
  });
  afterEach(() => {
    window.removeEventListener("error", onError);
    vi.mocked(Storage.prototype.setItem).mockRestore();
    expect(thrown).toEqual([]);
  });

  const openSheet = async (user: ReturnType<typeof userEvent.setup>) => {
    renderPhone();
    await user.click(await screen.findByRole("link", { name: /Spotify/ }));
    return screen.findByRole("dialog", { name: "$9.99 at Spotify" });
  };
  const spotify = () => backend.receive({ kind: "charge", amount: "9.99", merchant: "Spotify", last4: "1234", when: WHEN });

  it("Not mine, the hand-off: says it, keeps the sheet, and hands it off once it is kept", async () => {
    const user = userEvent.setup();
    spotify();
    const sheet = await openSheet(user);
    full = "tradetracker-sort-handed";
    await user.click(within(sheet).getByRole("button", { name: "Not mine" }));
    expect(await within(sheet).findByText(WORDS)).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "$9.99 at Spotify" })).toBeInTheDocument();

    full = null;
    await user.click(within(sheet).getByRole("button", { name: "Not mine" }));
    await waitFor(() => expect(where()).toBe("/"));
    expect(await screen.findByText("Handed to Sarah")).toBeInTheDocument();
  });

  it("Mine after all, taking it back: says it and keeps the sheet", async () => {
    const user = userEvent.setup();
    handOff(spotify().id);
    const sheet = await openSheet(user);
    full = "tradetracker-sort-handed";
    await user.click(within(sheet).getByRole("button", { name: "Mine after all" }));
    expect(await within(sheet).findByText(WORDS)).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Mine after all" })).toBeEnabled();

    full = null;
    await user.click(within(sheet).getByRole("button", { name: "Mine after all" }));
    expect(await within(sheet).findByRole("button", { name: "Not mine" })).toBeInTheDocument();
    expect(within(sheet).queryByText(WORDS)).not.toBeInTheDocument();
  });

  it("Keep: says it, the mark stays, and clears once it is kept", async () => {
    const user = userEvent.setup();
    spotify();
    const later = backend.receive({ kind: "charge", amount: "9.99", merchant: "Spotify", last4: "1234", when: new Date(Date.parse(WHEN) + 60_000).toISOString() });
    renderPhone(`/sort/${later.id}`);
    const sheet = await screen.findByRole("dialog", { name: "$9.99 at Spotify" });
    full = "tradetracker-sort-not-duplicate";
    await user.click(within(sheet).getByRole("button", { name: "Keep" }));
    expect(await within(sheet).findByText(WORDS)).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Keep" })).toBeInTheDocument();

    full = null;
    await user.click(within(sheet).getByRole("button", { name: "Keep" }));
    await waitFor(() => expect(within(sheet).queryByRole("button", { name: "Keep" })).not.toBeInTheDocument());
    expect(within(sheet).queryByText(WORDS)).not.toBeInTheDocument();
  });

  it("Drop: says it, keeps the sheet and the charge, and drops it once it is kept", async () => {
    const user = userEvent.setup();
    spotify();
    const sheet = await openSheet(user);
    const drop = async () => {
      await user.click(within(sheet).getByRole("button", { name: "Drop" }));
      const confirm = (await screen.findByText("Drop this charge?")).closest("div")!;
      await user.click(within(confirm).getByRole("button", { name: "Drop" }));
    };
    full = "tradetracker-sort-dropped";
    await drop();
    expect(await within(sheet).findByText(WORDS)).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "$9.99 at Spotify" })).toBeInTheDocument();
    expect(screen.queryByText("Drop this charge?")).not.toBeInTheDocument();

    full = null;
    await drop();
    await waitFor(() => expect(where()).toBe("/"));
    expect(await screen.findByRole("heading", { name: "Waiting · 0" })).toBeInTheDocument();
  });

  it("the whose-phone buttons: says it, and keeps the choice once it is kept", async () => {
    const user = userEvent.setup();
    spotify();
    renderPhone("/", { me: undefined });
    full = "tradetracker-family-me";
    await user.click(await screen.findByRole("button", { name: "Jonathan" }));
    expect(await screen.findByText(WORDS)).toBeInTheDocument();
    expect(screen.getByText("Whose phone is this? Their charges come first.")).toBeInTheDocument();

    full = null;
    await user.click(screen.getByRole("button", { name: "Jonathan" }));
    expect(await screen.findByText(/This is Jonathan's phone\./)).toBeInTheDocument();
    expect(screen.queryByText(WORDS)).not.toBeInTheDocument();

    const remove = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    await user.click(screen.getByRole("button", { name: "Change" }));
    expect(await screen.findByText(WORDS)).toBeInTheDocument();
    remove.mockRestore();
  });
});

describe("what an earlier test's phone writes late does not hide this test's charge (mw-mr4xgrw.317)", () => {
  const NOW = new Date().toISOString();
  /** The first charge of an earlier test, which had a backend of its own. */
  const earlier = () => fakeAlerts().receive({ kind: "charge", amount: "8.50", merchant: "Dunkin'", last4: "1234", when: NOW });

  it.each([
    [
      "the record that it was sorted",
      () => recordSorted([{ id: earlier().id, amount: 8.5, merchant: "Dunkin'", by: "Jonathan", at: Date.now() }]),
    ],
    [
      "the note it owes",
      () =>
        keepNoteOwed({
          charge: { alert: earlier(), amount: 8.5, merchant: "Dunkin'", owner: "Jonathan", mine: true, handed: false, duplicate: false },
          input: null,
          claimed: true,
          sortedInto: null,
          teach: null,
          account: null,
        }),
    ],
  ])("%s", async (_name, writeLate) => {
    backend.receive({ kind: "charge", amount: "9.99", merchant: "Spotify", last4: "1234", when: NOW });
    writeLate();
    renderPhone();
    expect(await screen.findByRole("heading", { name: "Waiting · 1" })).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: /Spotify/ })).toBeInTheDocument();
  });
});
