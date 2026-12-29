import Dexie from "dexie";
import * as apiModule from "@/ynab/api";
import * as cacheModule from "@/ynab/cache";
import * as disconnectModule from "@/ynab/disconnect";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { FactoryProvider } from "@/contexts/factory-context";
import { ThemeProvider } from "@/contexts/theme-context";
import { db } from "@/db/database";
import { YnabRepository } from "@/db/repositories/ynab-repository";
import SettingsPage from "@/pages/settings-page";
import type { PasskeyPort } from "@/services/passkey";
import { TALLY_KEY, readTally } from "@/ynab/tally";
import * as tokenModule from "@/ynab/token";
import { YNAB_TOKEN_KEY } from "@/ynab/token";
import { accountOf, fakeYnab, groupOf, payeeOf } from "@/ynab/fake-ynab";

const noWebAuthn: PasskeyPort = {
  isAvailable: () => false,
  create: async () => {
    throw new Error("no WebAuthn");
  },
  getPrfSecret: async () => null,
};

const TOKEN = "good-token-123";

function budgets() {
  return [
    {
      id: "b1",
      name: "Our Budget",
      categoryGroups: [groupOf("g1", "Food", [["c1", "Groceries", 10000]])],
      accounts: [accountOf("a1", "Checking")],
      payees: [payeeOf("p1", "Trader Joe's")],
    },
    {
      id: "b2",
      name: "Side Budget",
      categoryGroups: [groupOf("g9", "Fun", [["c9", "Movies", 5000]])],
      accounts: [accountOf("a9", "Savings")],
      payees: [payeeOf("p9", "Cinema")],
    },
  ];
}

function renderSettings() {
  return render(
    <MemoryRouter>
      <ThemeProvider>
        <FactoryProvider checkLicence={async () => ({ state: "none", checkedAt: "x" })} passkeyPort={noWebAuthn}>
          <SettingsPage />
        </FactoryProvider>
      </ThemeProvider>
    </MemoryRouter>,
  );
}

async function turnOn(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("switch", { name: "Connect YNAB" }));
}

describe("Settings > YNAB", () => {
  let ynab: ReturnType<typeof fakeYnab>;
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
    localStorage.setItem("tradetracker-theme", "light");
    ynab = fakeYnab(TOKEN, budgets());
    vi.stubGlobal("fetch", ynab.fetch);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the two Budget ideas thresholds as typed, starting at 150 dollars and 3 charges", async () => {
    const user = userEvent.setup();
    renderSettings();
    const spend = await screen.findByLabelText("Budget ideas: dollars a year");
    const charges = screen.getByLabelText("Budget ideas: charges");
    expect(spend).toHaveValue(150);
    expect(charges).toHaveValue(3);
    await user.clear(spend);
    await user.type(spend, "200");
    await user.clear(charges);
    await user.type(charges, "5");
    await user.tab();
    expect(JSON.parse(localStorage.getItem("tradetracker-budget-ideas-settings")!)).toEqual({ minSpend: 200, minCharges: 5 });
  });

  it("says the old number of charges is kept while the box is empty or 0, until a good one is typed", async () => {
    const user = userEvent.setup();
    renderSettings();
    const charges = await screen.findByLabelText("Budget ideas: charges");
    expect(screen.queryByText(/^Still /)).not.toBeInTheDocument();
    await user.clear(charges);
    expect(screen.getByText("Still 3: type 1 or more")).toBeInTheDocument();
    await user.type(charges, "0");
    expect(screen.getByText("Still 3: type 1 or more")).toBeInTheDocument();
    await user.clear(charges);
    await user.type(charges, "5");
    expect(screen.queryByText(/^Still /)).not.toBeInTheDocument();
  });

  it("says the old dollar amount is kept while the box is empty, unreadable or 0, until a good one is typed", async () => {
    const user = userEvent.setup();
    renderSettings();
    const spend = await screen.findByLabelText("Budget ideas: dollars a year");
    await user.clear(spend);
    expect(screen.getByText("Still 150: type more than 0")).toBeInTheDocument();
    await user.type(spend, "0");
    expect(screen.getByText("Still 150: type more than 0")).toBeInTheDocument();
    await user.clear(spend);
    await user.type(spend, "2");
    expect(screen.queryByText(/^Still /)).not.toBeInTheDocument();
    await user.tab();
    // text the browser cannot read reaches the app as an empty box: the 2 already kept stays in use
    await user.type(spend, "e");
    expect(spend).toHaveValue(null);
    expect(screen.getByText("Still 2: type more than 0")).toBeInTheDocument();
  });

  const keptIdeas = () => JSON.parse(localStorage.getItem("tradetracker-budget-ideas-settings") ?? "null");

  it.each([
    { label: "Budget ideas: dollars a year", stored: 150, line: "Still 150: type more than 0" },
    { label: "Budget ideas: charges", stored: 12, line: "Still 12: type 1 or more" },
  ])("saves nothing while $label is deleted one digit at a time, and names the stored number", async ({ label, stored, line }) => {
    const user = userEvent.setup();
    localStorage.setItem("tradetracker-budget-ideas-settings", JSON.stringify({ minSpend: 150, minCharges: 12 }));
    renderSettings();
    const box = await screen.findByLabelText(label);
    expect(box).toHaveValue(stored);
    await user.type(box, "{Backspace}".repeat(String(stored).length));
    expect(box).toHaveValue(null);
    expect(screen.getByText(line)).toBeInTheDocument();
    await user.tab();
    expect(screen.getByText(line)).toBeInTheDocument();
    expect(keptIdeas()).toEqual({ minSpend: 150, minCharges: 12 });
  });

  const leavings = [
    { way: "on leaving the box", leave: async (user: ReturnType<typeof userEvent.setup>) => user.tab() },
    { way: "on Enter", leave: async (user: ReturnType<typeof userEvent.setup>) => user.keyboard("{Enter}") },
    { way: "when the section is taken away", leave: async (_: unknown, unmount: () => void) => unmount() },
    {
      way: "when the page is hidden",
      leave: async () => {
        vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
        fireEvent(document, new Event("visibilitychange"));
      },
    },
    { way: "when the page is closed", leave: async () => void fireEvent(window, new Event("pagehide")) },
  ];
  const boxes = [
    { label: "Budget ideas: dollars a year", typed: "200", kept: { minSpend: 200, minCharges: 3 } },
    { label: "Budget ideas: charges", typed: "5", kept: { minSpend: 150, minCharges: 5 } },
  ];

  it.each(boxes.flatMap((box) => leavings.map((leaving) => ({ ...box, ...leaving }))))(
    "stores what is typed in $label $way, and nothing before",
    async ({ label, typed, kept, leave }) => {
      const user = userEvent.setup();
      const { unmount } = renderSettings();
      const box = await screen.findByLabelText(label);
      await user.clear(box);
      await user.type(box, typed);
      expect(box).toHaveFocus();
      expect(keptIdeas()).toBeNull();
      await leave(user, unmount);
      expect(keptIdeas()).toEqual(kept);
      vi.restoreAllMocks();
    },
  );

  it("lists the reasons he gave to Budget ideas, and Remove forgets one", async () => {
    const user = userEvent.setup();
    localStorage.setItem(
      "tradetracker-budget-ideas-reasons",
      JSON.stringify([
        { id: "r1", words: "We moved our tithe to Brookfield First.", payees: ["New Apostolic Church"], at: 1 },
        { id: "r2", words: "No more Hulu.", payees: [], at: 2 },
      ]),
    );
    renderSettings();
    const list = await screen.findByRole("list", { name: "Your reasons" });
    expect(list).toHaveTextContent("We moved our tithe to Brookfield First.");
    expect(list).toHaveTextContent("Not proposed again: New Apostolic Church");
    await user.click(screen.getByRole("button", { name: "Remove reason: We moved our tithe to Brookfield First." }));
    expect(screen.queryByText("We moved our tithe to Brookfield First.")).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("tradetracker-budget-ideas-reasons")!)).toHaveLength(1);
  });

  /** localStorage refuses `key` (a full phone) until the returned spy is restored. */
  function refuseKey(key: string) {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const real = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === key) throw new DOMException("no room", "QuotaExceededError");
      real.call(this, k, v);
    });
  }

  it("answer refused: Remove of a reason says it was not removed and keeps it listed", async () => {
    const user = userEvent.setup();
    localStorage.setItem("tradetracker-budget-ideas-reasons", JSON.stringify([{ id: "r1", words: "No more Hulu.", payees: [], at: 2 }]));
    renderSettings();
    await screen.findByRole("list", { name: "Your reasons" });
    const full = refuseKey("tradetracker-budget-ideas-reasons");
    await user.click(screen.getByRole("button", { name: "Remove reason: No more Hulu." }));
    expect(await screen.findByText("Not removed. Please try again.")).toBeInTheDocument();
    expect(screen.getByText("No more Hulu.")).toBeInTheDocument();
    full.mockRestore();
    await user.click(screen.getByRole("button", { name: "Remove reason: No more Hulu." }));
    expect(screen.queryByText("No more Hulu.")).not.toBeInTheDocument();
    expect(screen.queryByText("Not removed. Please try again.")).not.toBeInTheDocument();
    vi.restoreAllMocks();
  });

  it("answer refused: a threshold that cannot be kept says so, and is kept at the next try", async () => {
    const user = userEvent.setup();
    renderSettings();
    const charges = await screen.findByLabelText("Budget ideas: charges");
    const full = refuseKey("tradetracker-budget-ideas-settings");
    await user.clear(charges);
    await user.type(charges, "5{Enter}");
    expect(await screen.findByText("Not saved. Please try again.")).toBeInTheDocument();
    expect(keptIdeas()).toBeNull();
    full.mockRestore();
    await user.type(charges, "{Enter}");
    expect(keptIdeas()).toEqual({ minSpend: 150, minCharges: 5 });
    expect(screen.queryByText("Not saved. Please try again.")).not.toBeInTheDocument();
    vi.restoreAllMocks();
  });

  it("says none are kept when he has given no reason", async () => {
    renderSettings();
    expect(await screen.findByText("None kept. Reply to a Budget idea on Home to give one.")).toBeInTheDocument();
  });

  it("keeps the Strict or Cleanup mode choice for a short category, starting on Strict", async () => {
    const user = userEvent.setup();
    renderSettings();
    const choice = await screen.findByLabelText("When a category is short");
    expect(choice).toHaveValue("strict");
    await user.selectOptions(choice, "Cleanup mode");
    expect(localStorage.getItem("tradetracker-short-rule")).toBe("cleanup");
    await user.selectOptions(choice, "Strict");
    expect(localStorage.getItem("tradetracker-short-rule")).toBe("strict");
  });

  it("with no key yet, turning it on says to make the key first, and Check waits", async () => {
    const user = userEvent.setup();
    renderSettings();
    await turnOn(user);
    expect(screen.getByText(/Make the key under/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check" })).toBeDisabled();
    expect(ynab.calls).toEqual([]);
  });

  it("tells where to get a token, takes it, lists the budgets, and connects the chosen one", async () => {
    const user = userEvent.setup();
    renderSettings();
    await user.click(screen.getByRole("button", { name: "Make key" }));
    await screen.findByText("Key unlocked for today.");
    await turnOn(user);
    expect(screen.getByText(/app\.ynab\.com > Account Settings > Developer Settings > New Token/)).toBeInTheDocument();

    await user.type(screen.getByLabelText("Personal Access Token"), TOKEN);
    await user.click(screen.getByRole("button", { name: "Check" }));
    const list = await screen.findByRole("list", { name: "Your budgets" });
    expect(within(list).getAllByRole("button").map((b) => b.textContent)).toEqual(["Our Budget", "Side Budget"]);
    expect(ynab.calls.every((c) => c.authorization === `Bearer ${TOKEN}`)).toBe(true);

    await user.click(within(list).getByRole("button", { name: "Side Budget" }));
    expect(await screen.findByText("Connected as Side Budget")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Connect YNAB" })).toHaveAttribute("aria-checked", "true");

    const repo = new YnabRepository();
    expect((await repo.listCategories()).map((c) => c.name)).toEqual(["Movies"]);
    expect((await repo.listAccounts()).map((a) => a.name)).toEqual(["Savings"]);
    expect((await repo.listPayees()).map((p) => p.name)).toEqual(["Cinema"]);

    // the token is sealed: nowhere in localStorage in the clear
    expect(localStorage.getItem(YNAB_TOKEN_KEY)).not.toBeNull();
    const everything = Object.keys(localStorage).map((k) => localStorage.getItem(k)).join("\n");
    expect(everything).not.toContain(TOKEN);
    expect(JSON.stringify(await db.ynabConnection.toArray())).not.toContain(TOKEN);
  });

  /** Holds what is asked of YNAB until release(); release(err) fails it as a lost network does. */
  function holdYnab() {
    let release!: (err?: Error) => void;
    const gate = new Promise<void>((resolve, reject) => {
      release = (err) => (err ? reject(err) : resolve());
    });
    vi.stubGlobal("fetch", async (...args: Parameters<typeof ynab.fetch>) => {
      await gate;
      return ynab.fetch(...args);
    });
    return release;
  }

  async function typeTokenAndCheck(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole("button", { name: "Make key" }));
    await screen.findByText(/Key made/);
    await turnOn(user);
    await user.type(screen.getByLabelText("Personal Access Token"), TOKEN);
    const release = holdYnab();
    await user.click(screen.getByRole("button", { name: "Check" }));
    return release;
  }

  it("the token box refuses typing while Check is running, and the token sealed is the one that was checked", async () => {
    const user = userEvent.setup();
    renderSettings();
    const seal = vi.spyOn(tokenModule, "sealToken");
    const release = await typeTokenAndCheck(user);
    const box = screen.getByLabelText("Personal Access Token");

    await user.type(box, "-other");
    expect(box).toHaveValue(TOKEN);
    expect(box).toBeDisabled();
    expect(box).toHaveClass("disabled:opacity-50");

    release();
    await user.click(await screen.findByRole("button", { name: "Our Budget" }));
    await screen.findByText("Connected as Our Budget");
    expect(seal.mock.calls.map((call) => call[2])).toEqual([TOKEN]);
    seal.mockRestore();
  });

  it("the token box opens with its text when the network fails while Check is running", async () => {
    const user = userEvent.setup();
    renderSettings();
    const release = await typeTokenAndCheck(user);

    release(new TypeError("Failed to fetch"));
    const box = screen.getByLabelText("Personal Access Token");
    await waitFor(() => expect(box).toBeEnabled());
    expect(box).toHaveValue(TOKEN);
  });

  it("answers 'YNAB did not accept this token' to a 401, stays Off and keeps no token", async () => {
    const user = userEvent.setup();
    renderSettings();
    await user.click(screen.getByRole("button", { name: "Make key" }));
    await screen.findByText("Key unlocked for today.");
    await turnOn(user);
    await user.type(screen.getByLabelText("Personal Access Token"), "wrong-token");
    await user.click(screen.getByRole("button", { name: "Check" }));
    expect(await screen.findByText("YNAB did not accept this token.")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Connect YNAB" })).toHaveAttribute("aria-checked", "false");
    expect(localStorage.getItem(YNAB_TOKEN_KEY)).toBeNull();
    expect(await db.ynabConnection.count()).toBe(0);
    expect(screen.queryByRole("list", { name: "Your budgets" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Personal Access Token")).not.toBeInTheDocument();
  });

  it("stays connected after a reload, shows the budget, and turning it off forgets token and cache", async () => {
    const user = userEvent.setup();
    const first = renderSettings();
    await user.click(screen.getByRole("button", { name: "Make key" }));
    await screen.findByText("Key unlocked for today.");
    await turnOn(user);
    await user.type(screen.getByLabelText("Personal Access Token"), TOKEN);
    await user.click(screen.getByRole("button", { name: "Check" }));
    await user.click(await screen.findByRole("button", { name: "Our Budget" }));
    await screen.findByText("Connected as Our Budget");
    first.unmount();

    renderSettings();
    expect(await screen.findByText("Connected as Our Budget")).toBeInTheDocument();
    expect(screen.queryByLabelText("Personal Access Token")).not.toBeInTheDocument();

    await user.click(screen.getByRole("switch", { name: "Connect YNAB" }));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Connect YNAB" })).toHaveAttribute("aria-checked", "false"));
    expect(screen.queryByText(/Connected as/)).not.toBeInTheDocument();
    expect(localStorage.getItem(YNAB_TOKEN_KEY)).toBeNull();
    expect(await db.ynabPayees.count()).toBe(0);
    expect(await db.ynabConnection.count()).toBe(0);
  });

  it("refreshes the cache with a delta once connected", async () => {
    const user = userEvent.setup();
    renderSettings();
    await user.click(screen.getByRole("button", { name: "Make key" }));
    await screen.findByText("Key unlocked for today.");
    await turnOn(user);
    await user.type(screen.getByLabelText("Personal Access Token"), TOKEN);
    await user.click(screen.getByRole("button", { name: "Check" }));
    await user.click(await screen.findByRole("button", { name: "Our Budget" }));
    await screen.findByText("Connected as Our Budget");
    ynab.calls.length = 0;
    ynab.knowledge = 130;
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(ynab.calls.length).toBe(3));
    expect(ynab.calls.every((c) => c.path.endsWith("last_knowledge_of_server=100"))).toBe(true);
    await waitFor(async () => expect((await new YnabRepository().getConnection())?.payeesKnowledge).toBe(130));
  });

  it("Refresh also has the next Sort sheet read the transactions again (the transfers YNAB holds), keeping the tally until then (mw-6ww.148.66)", async () => {
    const user = userEvent.setup();
    renderSettings();
    await user.click(screen.getByRole("button", { name: "Make key" }));
    await screen.findByText("Key unlocked for today.");
    await turnOn(user);
    await user.type(screen.getByLabelText("Personal Access Token"), TOKEN);
    await user.click(screen.getByRole("button", { name: "Check" }));
    await user.click(await screen.findByRole("button", { name: "Our Budget" }));
    await screen.findByText("Connected as Our Budget");
    localStorage.setItem(TALLY_KEY, JSON.stringify({ budgetId: "b1", since: "2024-11-01", readAt: Date.now(), payees: { Costco: { c1: 2 } }, transfers: [] }));
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(readTally()?.readAt).toBe(0));
    expect(readTally()?.payees).toEqual({ Costco: { c1: 2 } });
  });

  it("Clear All Data turns it Off and forgets the token, the cache and the payee rules", async () => {
    const user = userEvent.setup();
    renderSettings();
    await user.click(screen.getByRole("button", { name: "Make key" }));
    await screen.findByText("Key unlocked for today.");
    await turnOn(user);
    await user.type(screen.getByLabelText("Personal Access Token"), TOKEN);
    await user.click(screen.getByRole("button", { name: "Check" }));
    await user.click(await screen.findByRole("button", { name: "Our Budget" }));
    await screen.findByText("Connected as Our Budget");
    await db.ynabPayeeRules.put({ key: "chewy", budgetId: "b1", payee: "Chewy", categoryId: "c1", createdAt: 1, approved: 3 });

    await user.click(screen.getByRole("button", { name: "Clear All Data" }));
    await user.click(screen.getByRole("button", { name: "Delete Everything" }));
    await screen.findByText("All data has been cleared.");
    await waitFor(() => expect(screen.getByRole("switch", { name: "Connect YNAB" })).toHaveAttribute("aria-checked", "false"));
    expect(localStorage.getItem(YNAB_TOKEN_KEY)).toBeNull();
    expect(await db.ynabCategories.count()).toBe(0);
    expect(await db.ynabPayeeRules.count()).toBe(0);
  });

  describe("these places in plain words (mw-mr4xgrw.247)", () => {
    const logged = vi.fn();
    const closed = () => new Dexie.DatabaseClosedError("the database was closed under us");
    beforeEach(() => {
      vi.spyOn(console, "error").mockImplementation(logged);
    });
    afterEach(() => {
      logged.mockReset();
      vi.restoreAllMocks();
    });

    async function shows(words: string, err: unknown) {
      expect(await screen.findByText(words)).toBeInTheDocument();
      expect(document.body).not.toHaveTextContent("closed under us");
      expect(logged).toHaveBeenCalledWith(err);
    }

    async function upToTheBudgets(user: ReturnType<typeof userEvent.setup>) {
      renderSettings();
      await user.click(await screen.findByRole("button", { name: "Make key" }));
      await turnOn(user);
      await user.type(await screen.findByLabelText("Personal Access Token"), TOKEN);
      await user.click(screen.getByRole("button", { name: "Check" }));
    }

    async function connect(user: ReturnType<typeof userEvent.setup>) {
      await upToTheBudgets(user);
      await user.click(await screen.findByRole("button", { name: "Our Budget" }));
      await screen.findByText("Connected as Our Budget");
    }

    it("Check", async () => {
      const err = closed();
      const client = apiModule.createYnabClient(TOKEN);
      vi.spyOn(apiModule, "createYnabClient").mockReturnValue({ ...client, budgets: () => Promise.reject(err) });
      await upToTheBudgets(userEvent.setup());
      await shows("The token was not checked. Please try again.", err);
    });

    it("choosing a budget", async () => {
      const err = closed();
      vi.spyOn(cacheModule, "connectBudget").mockRejectedValueOnce(err);
      const user = userEvent.setup();
      await upToTheBudgets(user);
      await user.click(await screen.findByRole("button", { name: "Our Budget" }));
      await shows("YNAB was not connected to Our Budget.", err);
    });

    it("Refresh, and the app's own refusal still says why", async () => {
      const user = userEvent.setup();
      await connect(user);
      vi.spyOn(tokenModule, "openToken").mockResolvedValueOnce(null);
      await user.click(screen.getByRole("button", { name: "Refresh" }));
      expect(await screen.findByText(/The token could not be opened/)).toBeInTheDocument();

      const err = closed();
      vi.spyOn(tokenModule, "openToken").mockRejectedValueOnce(err);
      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await shows("YNAB was not refreshed.", err);
    });

    it("turning it off", async () => {
      const user = userEvent.setup();
      await connect(user);
      const err = closed();
      vi.spyOn(disconnectModule, "disconnectYnab").mockRejectedValueOnce(err);
      await user.click(screen.getByRole("switch", { name: "Connect YNAB" }));
      await shows("YNAB was not turned off.", err);
    });
  });
});
