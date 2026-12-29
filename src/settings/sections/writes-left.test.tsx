import { Blob as NodeBlob } from "node:buffer";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import type { licence } from "bsv-kit/bsv";
import { FactorySettings } from "@/components/factory/factory-settings";
import { FactoryProvider } from "@/contexts/factory-context";
import { ThemeProvider } from "@/contexts/theme-context";
import { ToastProvider } from "@/contexts/toast-context";
import { db } from "@/db/database";
import { FamilyRepository } from "@/db/repositories/family-repository";
import { YnabRepository } from "@/db/repositories/ynab-repository";
import { fakeAlerts, type FakeAlerts } from "@/family/fake-alerts";
import type { PasskeyPort } from "@/services/passkey";
import { Leaving, holdToRefuse, leaveThenRefuse, renderToLeave, tryAgain } from "@/test/leaving";
import { accountOf, fakeYnab, groupOf, payeeOf } from "@/ynab/fake-ynab";
import { YNAB_TOKEN_KEY } from "@/ynab/token";
import { familyConnection, settingsStore, setFamilyOn, setYnabOn, ynabConnection, SETTING_PREFIX } from "../connections";
import { onDataCleared } from "../data-cleared";
import { SeedListCard } from "../seed-list-card";
import { DangerZoneSection } from "./danger-zone-section";
import { FamilySection } from "./family-section";
import { MoveSection } from "./move-section";
import { YnabSection } from "./ynab-section";

const checkedAt = "2026-10-30T00:00:00.000Z";
const held: licence.LicenceStatus = {
  state: "held",
  outpoint: { txid: "ab".repeat(32), vout: 0 },
  collection: "trade-tracker",
  checkedAt,
};
const noWebAuthn: PasskeyPort = {
  isAvailable: () => false,
  create: async () => {
    throw new Error("no WebAuthn");
  },
  getPrfSecret: async () => null,
};

/** A section that needs the key: the Factory screen beside it stays, as the app's providers do, when he leaves the section. */
function renderWithKey(section: ReactNode) {
  return render(
    <ToastProvider>
      <MemoryRouter>
        <ThemeProvider>
          <FactoryProvider checkLicence={async () => held} passkeyPort={noWebAuthn}>
            <FactorySettings />
            <Leaving>
              <div data-testid="section">{section}</div>
            </Leaving>
          </FactoryProvider>
        </ThemeProvider>
      </MemoryRouter>
    </ToastProvider>,
  );
}

const section = () => within(screen.getByTestId("section"));

async function makeKey(user: UserEvent) {
  await user.click(screen.getByRole("button", { name: "Make key" }));
  await screen.findByText("Held");
}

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
  ];
}

/** Turns YNAB on and checks the token, up to the list of budgets. */
async function toBudgets(user: UserEvent) {
  await makeKey(user);
  await user.click(await section().findByRole("switch", { name: "Connect YNAB" }));
  await user.type(section().getByLabelText("Personal Access Token"), TOKEN);
  await user.click(section().getByRole("button", { name: "Check" }));
  return section().findByRole("button", { name: "Our Budget" });
}

/** Everything the phone keeps, as one string. */
async function wholeStorage(): Promise<string> {
  const local = Object.fromEntries(Array.from({ length: localStorage.length }, (_, i) => [localStorage.key(i)!, localStorage.getItem(localStorage.key(i)!)]));
  const tables = await Promise.all(db.tables.map(async (table) => [table.name, await table.toArray()]));
  return JSON.stringify({ local, tables });
}

const switchKept = (key: string) => localStorage.getItem(SETTING_PREFIX + key);

const card = { id: "c1", lastFour: "1234", owner: "Sam", createdAt: 1 };

let alerts: FakeAlerts;
let ynab: ReturnType<typeof fakeYnab>;

beforeEach(async () => {
  await Promise.all(db.tables.map((table) => table.clear()));
  localStorage.clear();
  localStorage.setItem("tradetracker-theme", "light");
  alerts = fakeAlerts();
  ynab = fakeYnab(TOKEN, budgets());
  vi.stubGlobal("fetch", ((input, init) => (String(input instanceof Request ? input.url : input).includes("ynab.com") ? ynab.fetch(input, init) : alerts.fetch(input, init))) as typeof fetch);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a write under Family that fails after leaving the page", () => {
  it("fails after leaving: Add card is named, and Try again adds it", async () => {
    await setFamilyOn(true);
    const user = userEvent.setup();
    renderWithKey(<FamilySection />);
    await user.type(await section().findByLabelText("Last four"), "1234");
    await user.type(section().getByLabelText("Whose card"), "Sam");
    const write = holdToRefuse(FamilyRepository.prototype, "addCard");
    await user.click(section().getByRole("button", { name: "Add card" }));

    const words = "The card was not added.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(await db.familyCards.toArray()).toMatchObject([{ lastFour: "1234", owner: "Sam" }]);
  });

  it("fails after leaving: Remove card is named, and Try again removes it", async () => {
    await setFamilyOn(true);
    await db.familyCards.put(card);
    const user = userEvent.setup();
    renderWithKey(<FamilySection />);
    const write = holdToRefuse(FamilyRepository.prototype, "removeCard");
    await user.click(await section().findByRole("button", { name: "Remove card 1234" }));

    const words = "Card 1234 was not removed.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(await db.familyCards.count()).toBe(0);
  });

  it("fails after leaving: turning Family on is named, and Try again asks for the address again and turns it on", async () => {
    const user = userEvent.setup();
    renderWithKey(<FamilySection />);
    await makeKey(user);
    const write = holdToRefuse(settingsStore, "set");
    await user.click(section().getByRole("switch", { name: "Family alerts" }));

    const words = "Family was not turned on.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(switchKept(familyConnection.switch.key)).toBe("on");
    expect(alerts.requests.filter((r) => r.path === "/api/alerts/address")).toHaveLength(2);
  });

  it("fails after leaving: turning Family off is named, and Try again turns it off", async () => {
    await setFamilyOn(true);
    const user = userEvent.setup();
    renderWithKey(<FamilySection />);
    await waitFor(() => expect(section().getByRole("switch", { name: "Family alerts" })).toHaveAttribute("aria-checked", "true"));
    const write = holdToRefuse(settingsStore, "set");
    await user.click(section().getByRole("switch", { name: "Family alerts" }));

    const words = "Family was not turned off.";
    await leaveThenRefuse(user, write, words);
    expect(switchKept(familyConnection.switch.key)).toBe("on");
    await tryAgain(user, words);
    expect(switchKept(familyConnection.switch.key)).toBe("off");
  });
});

describe("a write under YNAB that fails after leaving the page", () => {
  async function connected() {
    await setYnabOn(true);
    await new YnabRepository().saveConnection({ budgetId: "b1", budgetName: "Our Budget" });
  }

  it("fails after leaving: turning YNAB off is named, and Try again turns it off", async () => {
    await connected();
    const user = userEvent.setup();
    renderWithKey(<YnabSection />);
    await section().findByText("Connected as Our Budget");
    const write = holdToRefuse(YnabRepository.prototype, "clearAll");
    await user.click(section().getByRole("switch", { name: "Connect YNAB" }));

    const words = "YNAB was not turned off.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(switchKept(ynabConnection.switch.key)).toBe("off");
    expect(await db.ynabConnection.count()).toBe(0);
  });

  it("fails after leaving: the budget choice is named, leaves no token in storage, and Try again connects", async () => {
    const user = userEvent.setup();
    renderWithKey(<YnabSection />);
    const budget = await toBudgets(user);
    // the last write of the choice: the budget is cached and the token sealed by then
    const write = holdToRefuse(settingsStore, "set");
    await user.click(budget);

    const words = "YNAB was not connected to Our Budget.";
    await leaveThenRefuse(user, write, words);
    await waitFor(async () => expect(await db.ynabConnection.count()).toBe(0));
    const kept = await wholeStorage();
    expect(kept).not.toContain(TOKEN);
    expect(localStorage.getItem(YNAB_TOKEN_KEY)).toBeNull();
    expect(screen.getByText(words).closest('[role="alert"]')).not.toHaveTextContent(TOKEN);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls.map((call) => call.map(String)))).not.toContain(TOKEN);

    await tryAgain(user, words);
    expect(switchKept(ynabConnection.switch.key)).toBe("on");
    expect(localStorage.getItem(YNAB_TOKEN_KEY)).not.toBeNull();
    expect(await db.ynabConnection.toArray()).toMatchObject([{ budgetName: "Our Budget" }]);
    expect(await wholeStorage()).not.toContain(TOKEN);
  });

  it("fails after leaving: a Try again that YNAB cannot answer leaves a connection made since as it is", async () => {
    const user = userEvent.setup();
    renderWithKey(<YnabSection />);
    const budget = await toBudgets(user);
    const write = holdToRefuse(settingsStore, "set");
    await user.click(budget);
    const words = "YNAB was not connected to Our Budget.";
    await leaveThenRefuse(user, write, words);
    // he has connected since, and now the network is gone
    await connected();
    localStorage.setItem(YNAB_TOKEN_KEY, "sealed since");
    ynab.rateLimited = {};

    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("That failed again.")).toBeInTheDocument();
    expect(await db.ynabConnection.count()).toBe(1);
    expect(localStorage.getItem(YNAB_TOKEN_KEY)).toBe("sealed since");
  });

  it("fails after leaving: Refresh is named, and Try again refreshes", async () => {
    const user = userEvent.setup();
    renderWithKey(<YnabSection />);
    await user.click(await toBudgets(user));
    await section().findByText("Connected as Our Budget");
    ynab.budgets[0]!.categoryGroups = [groupOf("g1", "Food", [["c1", "Food shopping", 10000]])];
    const write = holdToRefuse(YnabRepository.prototype, "applyCategories");
    await user.click(section().getByRole("button", { name: "Refresh" }));

    const words = "YNAB was not refreshed.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect((await db.ynabCategories.get("c1"))?.name).toBe("Food shopping");
  });
});

describe("Pack up this phone that fails after leaving the page", () => {
  const saved = vi.fn();
  beforeEach(() => {
    saved.mockClear();
    // jsdom's Blob does not survive fake-indexeddb's copy of a row
    vi.stubGlobal("Blob", NodeBlob);
    URL.createObjectURL = vi.fn(() => "blob:pack");
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(saved);
  });

  it("fails after leaving: the pack is named, and Try again saves the file once", async () => {
    const user = userEvent.setup();
    renderToLeave(<MoveSection />);
    const write = holdToRefuse(db, "transaction");
    await user.click(screen.getByRole("button", { name: "Pack up this phone" }));

    const words = "This phone was not packed.";
    await leaveThenRefuse(user, write, words);
    expect(saved).not.toHaveBeenCalled();
    await tryAgain(user, words);
    expect(saved).toHaveBeenCalledTimes(1);
  });
});

const list = {
  id: "x",
  title: "Some List",
  items: [{ name: "Bread", barcode: "222", category: "Bakery", currentPrice: 1, unitType: "each" as const }],
};
const seedCard = <SeedListCard list={list} description="A list." buttonLabel="Load Some" />;

describe("a price-list load that fails after leaving the page", () => {
  it("fails after leaving: the list is named, and Try again loads it", async () => {
    const user = userEvent.setup();
    renderToLeave(seedCard);
    const write = holdToRefuse(db.items, "bulkPut");
    await user.click(screen.getByRole("button", { name: "Load Some" }));

    const words = "Some List was not loaded.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(await db.items.count()).toBe(1);
  });
});

describe("a refused load, card removal and Family off while he is on the page", () => {
  const noNotice = () => expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();

  it("refused load: the price list says so in plain words, and can be tapped again", async () => {
    vi.spyOn(db.items, "bulkPut").mockRejectedValueOnce(new Error("QuotaExceededError"));
    const user = userEvent.setup();
    renderToLeave(seedCard);
    await user.click(screen.getByRole("button", { name: "Load Some" }));

    expect(await screen.findByText("The list was not loaded. Please try again.")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("Quota");
    noNotice();
    await user.click(screen.getByRole("button", { name: "Load Some" }));
    await waitFor(async () => expect(await db.items.count()).toBe(1));
    expect(screen.queryByText("The list was not loaded. Please try again.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load Some" })).not.toBeInTheDocument();
  });

  it("refused load: Remove card says so, keeps the card, and can be tapped again", async () => {
    await setFamilyOn(true);
    await db.familyCards.put(card);
    vi.spyOn(FamilyRepository.prototype, "removeCard").mockRejectedValueOnce(new Error("no room"));
    const user = userEvent.setup();
    renderWithKey(<FamilySection />);
    await user.click(await section().findByRole("button", { name: "Remove card 1234" }));

    expect(await section().findByText("Not removed. Please try again.")).toBeInTheDocument();
    expect(await db.familyCards.count()).toBe(1);
    noNotice();
    await user.click(section().getByRole("button", { name: "Remove card 1234" }));
    await waitFor(async () => expect(await db.familyCards.count()).toBe(0));
    expect(section().queryByText("Not removed. Please try again.")).not.toBeInTheDocument();
  });

  it("refused load: Family off says so, stays On with its address, and can be tapped again", async () => {
    await setFamilyOn(true);
    const user = userEvent.setup();
    renderWithKey(<FamilySection />);
    await makeKey(user);
    await section().findByText("abcdefg234567@alerts.example.test");
    vi.spyOn(settingsStore, "set").mockRejectedValueOnce(new Error("no room"));
    await user.click(section().getByRole("switch", { name: "Family alerts" }));

    const words = "Family was not turned off. Please try again.";
    expect(await section().findByText(words)).toBeInTheDocument();
    expect(section().getByRole("switch", { name: "Family alerts" })).toHaveAttribute("aria-checked", "true");
    expect(section().getByText("abcdefg234567@alerts.example.test")).toBeInTheDocument();
    noNotice();
    await user.click(section().getByRole("switch", { name: "Family alerts" }));
    await waitFor(() => expect(switchKept(familyConnection.switch.key)).toBe("off"));
    expect(section().queryByText(words)).not.toBeInTheDocument();
  });
});

describe("the storage counts after a refused clear", () => {
  beforeEach(async () => {
    await db.stores.put({ id: "s1", name: "Corner Shop", createdAt: 1, updatedAt: 1 });
  });

  async function clearAll(user: UserEvent) {
    await user.click(screen.getByRole("button", { name: "Clear All Data" }));
    await user.click(screen.getByRole("button", { name: "Delete Everything" }));
    await act(async () => {});
  }

  it("storage counts after refused clear: YNAB's disconnect refuses with the database cleared, and the listeners are told once", async () => {
    vi.spyOn(YnabRepository.prototype, "clearAll").mockRejectedValueOnce(new Error("no room"));
    const told = vi.fn();
    const stop = onDataCleared(told);
    const user = userEvent.setup();
    renderToLeave(<DangerZoneSection />);
    await clearAll(user);

    expect(await screen.findByText("Clear All Data did not finish. Please try again.")).toBeInTheDocument();
    expect(told).toHaveBeenCalledTimes(1);
    stop();
  });

  it("storage counts after refused clear: the database itself refuses, and the listeners are not told", async () => {
    vi.spyOn(db, "transaction").mockImplementationOnce(() => {
      throw new Error("no room");
    });
    const told = vi.fn();
    const stop = onDataCleared(told);
    const user = userEvent.setup();
    renderToLeave(<DangerZoneSection />);
    await clearAll(user);

    expect(await screen.findByText("Clear All Data did not finish. Please try again.")).toBeInTheDocument();
    expect(told).not.toHaveBeenCalled();
    stop();
  });
});
