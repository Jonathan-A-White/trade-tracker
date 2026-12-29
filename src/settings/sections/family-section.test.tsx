import Dexie from "dexie";
import { endTheDay } from "@/test/end-the-day";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import type { licence } from "bsv-kit/bsv";
import { ASYNC_WAIT_MS } from "pwa-kit/test-preset";
import { installMic } from "voice-kit/testing/mic";
import { FactoryProvider } from "@/contexts/factory-context";
import { ThemeProvider } from "@/contexts/theme-context";
import { db } from "@/db/database";
import { FamilyRepository } from "@/db/repositories/family-repository";
import SettingsPage from "@/pages/settings-page";
import type { PasskeyPort } from "@/services/passkey";
import { ALERT_POLL_MS } from "@/family/alerts-client";
import { fakeAlerts } from "@/family/fake-alerts";
import type { FakeAlerts } from "@/family/fake-alerts";
import * as connections from "../connections";
import { setFamilyOn, setYnabOn } from "../connections";

const checkedAt = "2026-10-30T00:00:00.000Z";
const held: licence.LicenceStatus = {
  state: "held",
  outpoint: { txid: "ab".repeat(32), vout: 0 },
  collection: "trade-tracker",
  checkedAt,
};
const none: licence.LicenceStatus = { state: "none", checkedAt };

const noWebAuthn: PasskeyPort = {
  isAvailable: () => false,
  create: async () => {
    throw new Error("no WebAuthn");
  },
  getPrfSecret: async () => null,
};

const ADDRESS = "abcdefg234567@alerts.example.test";

function renderSettings(status: licence.LicenceStatus = held) {
  return render(
    <MemoryRouter>
      <ThemeProvider>
        <FactoryProvider checkLicence={async () => status} passkeyPort={noWebAuthn}>
          <SettingsPage />
        </FactoryProvider>
      </ThemeProvider>
    </MemoryRouter>,
  );
}

function family(container: HTMLElement): HTMLElement {
  return container.querySelector('[data-setting="family"]') as HTMLElement;
}

async function makeKeyAndTurnOn(user: ReturnType<typeof userEvent.setup>, container: HTMLElement) {
  await user.click(screen.getByRole("button", { name: "Make key" }));
  await screen.findByText("Held");
  await user.click(within(family(container)).getByRole("switch", { name: "Family alerts" }));
}

describe("Settings > Family", () => {
  let backend: FakeAlerts;
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
    localStorage.setItem("tradetracker-theme", "light");
    backend = fakeAlerts(ADDRESS);
    vi.stubGlobal("fetch", backend.fetch);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("Off draws only its one switch: no address, recipe, cards or people, and asks the backend nothing", async () => {
    const { container } = renderSettings();
    const row = family(container);
    const toggle = await within(row).findByRole("switch", { name: "Family alerts" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(within(row).queryByText(ADDRESS)).not.toBeInTheDocument();
    expect(within(row).queryByText(/Gmail/)).not.toBeInTheDocument();
    expect(within(row).queryByText("My cards")).not.toBeInTheDocument();
    expect(within(row).queryByText("People")).not.toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: /Copy/ })).not.toBeInTheDocument();
    expect(backend.requests).toEqual([]);
  });

  it("with no key, turning it on says to make the key first and stays Off", async () => {
    const user = userEvent.setup();
    const { container } = renderSettings();
    await user.click(await within(family(container)).findByRole("switch", { name: "Family alerts" }));
    expect(within(family(container)).getByText(/Make the key under/)).toBeInTheDocument();
    expect(within(family(container)).getByRole("switch", { name: "Family alerts" })).toHaveAttribute("aria-checked", "false");
    expect(backend.requests).toEqual([]);
  });

  it("On shows the address from POST /api/alerts/address with Copy, and the recipe in five lines", async () => {
    const user = userEvent.setup();
    const { container } = renderSettings();
    await makeKeyAndTurnOn(user, container);
    const row = family(container);

    expect(await within(row).findByText(ADDRESS)).toBeInTheDocument();
    expect(backend.requests.some((r) => r.method === "POST" && r.path === "/api/alerts/address")).toBe(true);
    expect(within(row).getByRole("switch", { name: "Family alerts" })).toHaveAttribute("aria-checked", "true");

    const recipe = within(row).getByRole("list", { name: "Gmail filter recipe" });
    expect(within(recipe).getAllByRole("listitem")).toHaveLength(5);
    expect(recipe).toHaveTextContent("Filters and Blocked Addresses");
    expect(recipe).toHaveTextContent("Chase and Citi");

    await user.click(within(row).getByRole("button", { name: "Copy address" }));
    expect(await navigator.clipboard.readText()).toBe(ADDRESS);
  });

  it("starts with no mail, then shows the code with Copy when the forward-confirm alert arrives", async () => {
    // only the poll's interval is a fake clock; the door's timeouts and the user's typing run on real ones
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const user = userEvent.setup();
    const { container } = renderSettings();
    await makeKeyAndTurnOn(user, container);
    const row = family(container);
    expect(await within(row).findByText(/No mail has come yet/)).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: "Copy code" })).not.toBeInTheDocument();

    backend.receive({ kind: "charge", amount: "9.99", merchant: "Somewhere", last4: "1234" });
    backend.receive({ kind: "forward-confirm", code: "493827" });
    await vi.advanceTimersByTimeAsync(ALERT_POLL_MS);

    expect(await within(row).findByText("493827")).toBeInTheDocument();
    expect(within(row).queryByText("Waiting for Gmail's confirmation")).not.toBeInTheDocument();
    await user.click(within(row).getByRole("button", { name: "Copy code" }));
    expect(await navigator.clipboard.readText()).toBe("493827");
    // reading the feed claims nothing: the other phones see the code too
    expect(backend.requests.some((r) => r.method === "DELETE")).toBe(false);
    expect(backend.feed).toHaveLength(2);
  });

  it("shows the code at once when the feed already holds a forward-confirm alert", async () => {
    backend.receive({ kind: "forward-confirm", code: "112233" });
    const user = userEvent.setup();
    const { container } = renderSettings();
    await makeKeyAndTurnOn(user, container);
    expect(await within(family(container)).findByText("112233")).toBeInTheDocument();
    expect(within(family(container)).getByRole("button", { name: "Copy code" })).toBeInTheDocument();
  });

  const LINK = "https://mail.google.com/mail/vf-%5BANGjdJ%5D-abc123";

  it("shows Gmail's link as a link to tap, in a new tab, under Gmail's confirmation; no code to type", async () => {
    backend.receive({ kind: "forward-confirm", link: LINK });
    const user = userEvent.setup();
    const { container } = renderSettings();
    await makeKeyAndTurnOn(user, container);
    const row = family(container);
    const link = await within(row).findByRole("link", { name: /Confirm/ });
    expect(link).toHaveAttribute("href", LINK);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(within(row).queryByRole("button", { name: "Copy code" })).not.toBeInTheDocument();
    expect(within(row).queryByText(/Waiting for Gmail's confirmation/)).not.toBeInTheDocument();
    // step 4 speaks of the link, not of a code or of typing
    const recipe = within(row).getByRole("list", { name: "Gmail filter recipe" });
    expect(recipe).not.toHaveTextContent(/code/i);
    expect(recipe).not.toHaveTextContent(/type it/i);
    expect(recipe).toHaveTextContent("Forwarding and POP/IMAP");
    expect(recipe).toHaveTextContent("Chase and Citi");
    expect(within(recipe).getAllByRole("listitem")[3]).toHaveTextContent(/link/i);
  });

  it("a link that is not Gmail's confirm link is not drawn as a link", async () => {
    backend.receive({ kind: "forward-confirm", link: "https://evil.example.test/mail/vf-x" });
    const user = userEvent.setup();
    const { container } = renderSettings();
    await makeKeyAndTurnOn(user, container);
    const row = family(container);
    await within(row).findByText(/no mail has come yet/i);
    expect(within(row).queryByRole("link", { name: /Confirm/ })).not.toBeInTheDocument();
  });

  it("does not wait forever: a card alert in the feed and no confirmation says forwarding works and when the last came", async () => {
    backend.receive({ kind: "charge", amount: "9.99", merchant: "Somewhere", last4: "1234", when: "2026-10-30T18:14:00Z" });
    backend.receive({ kind: "unread", subject: "Gmail Forwarding Confirmation" });
    const user = userEvent.setup();
    const { container } = renderSettings();
    await makeKeyAndTurnOn(user, container);
    const row = family(container);
    expect(await within(row).findByText(/Forwarding works/)).toBeInTheDocument();
    expect(row).toHaveTextContent(/the last one came Oct 30/);
    expect(within(row).queryByText(/Waiting for Gmail's confirmation/)).not.toBeInTheDocument();
  });

  it("an order alert counts as proof that forwarding works too", async () => {
    backend.receive({ kind: "amazon", when: "2026-10-31T12:00:00Z" });
    const user = userEvent.setup();
    const { container } = renderSettings();
    await makeKeyAndTurnOn(user, container);
    expect(await within(family(container)).findByText(/Forwarding works/)).toBeInTheDocument();
  });

  it("a hold alert counts as proof that forwarding works too", async () => {
    backend.receive({ kind: "hold", amount: "1.00", merchant: "GOOGLE*GPAY TEMP", last4: "1234", when: "2026-10-31T12:00:00Z" });
    const user = userEvent.setup();
    const { container } = renderSettings();
    await makeKeyAndTurnOn(user, container);
    expect(await within(family(container)).findByText(/Forwarding works/)).toBeInTheDocument();
  });

  it("does not wait forever: an empty feed says no mail has come yet, and that nothing more is needed if Gmail said confirmed", async () => {
    const user = userEvent.setup();
    const { container } = renderSettings();
    await makeKeyAndTurnOn(user, container);
    const row = family(container);
    expect(await within(row).findByText(/No mail has come yet/)).toBeInTheDocument();
    expect(row).toHaveTextContent(/if Gmail already said confirmed, there is nothing more to do/i);
    expect(within(row).queryByText(/Waiting for Gmail's confirmation/)).not.toBeInTheDocument();
  });

  it("an unread alert alone is not proof that forwarding works", async () => {
    backend.receive({ kind: "unread", subject: "(Gmail Forwarding Confirmation - Receive Mail from someone@gmail.com" });
    const user = userEvent.setup();
    const { container } = renderSettings();
    await makeKeyAndTurnOn(user, container);
    const row = family(container);
    expect(await within(row).findByText(/No mail has come yet/)).toBeInTheDocument();
    expect(within(row).queryByText(/Forwarding works/)).not.toBeInTheDocument();
  });

  it("a card alert seen once and then sorted away still says forwarding works, with its time, also after the switch goes off and on", async () => {
    const seen = backend.receive({ kind: "charge", amount: "9.99", merchant: "Somewhere", last4: "1234", when: "2026-10-30T18:14:00Z" });
    const user = userEvent.setup();
    const { container } = renderSettings();
    await makeKeyAndTurnOn(user, container);
    const row = family(container);
    expect(await within(row).findByText(/Forwarding works/)).toBeInTheDocument();

    // the Sort sheet claims the alert: the feed no longer holds it
    backend.feed.splice(backend.feed.indexOf(seen), 1);
    await user.click(within(row).getByRole("switch", { name: "Family alerts" }));
    await user.click(within(row).getByRole("switch", { name: "Family alerts" }));

    expect(await within(row).findByText(/Forwarding works/)).toBeInTheDocument();
    expect(row).toHaveTextContent(/the last one came Oct 30/);
    expect(within(row).queryByText(/No mail has come yet/)).not.toBeInTheDocument();
  });

  it("an order alert seen once and gone from the feed is remembered too, and after a reload and unlock", async () => {
    const seen = backend.receive({ kind: "amazon", when: "2026-10-31T12:00:00Z" });
    const user = userEvent.setup();
    const first = renderSettings();
    await user.click(screen.getByRole("button", { name: "Make key" }));
    await screen.findByText(/Key made/);
    const words = screen.getByTestId("recovery-phrase").textContent ?? "";
    await screen.findByText("Held");
    await user.click(within(family(first.container)).getByRole("switch", { name: "Family alerts" }));
    await within(family(first.container)).findByText(/Forwarding works/);
    backend.feed.splice(backend.feed.indexOf(seen), 1);
    first.unmount();
    await endTheDay();

    // a reload: Family stays On, the key is locked until the 12 words open it, and the feed is empty
    const second = renderSettings();
    const row = family(second.container);
    await user.type(await screen.findByLabelText("12 words"), words);
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    expect(await within(row).findByText(/Forwarding works/)).toBeInTheDocument();
    expect(row).toHaveTextContent(/the last one came Oct 31/);
    expect(within(row).queryByText(/No mail has come yet/)).not.toBeInTheDocument();
  });

  it("Clear All Data forgets the last alert: an empty feed then says no mail has come yet", async () => {
    const seen = backend.receive({ kind: "charge", amount: "9.99", merchant: "Somewhere", last4: "1234", when: "2026-10-30T18:14:00Z" });
    const user = userEvent.setup();
    const { container } = renderSettings();
    await makeKeyAndTurnOn(user, container);
    const row = family(container);
    await within(row).findByText(/Forwarding works/);

    // sorted away, so the feed is empty; then the Governor clears all data
    backend.feed.splice(backend.feed.indexOf(seen), 1);
    await user.click(screen.getByRole("button", { name: "Clear All Data" }));
    await user.click(screen.getByRole("button", { name: "Delete Everything" }));
    await screen.findByText("All data has been cleared.");

    expect(await within(row).findByText(/No mail has come yet/)).toBeInTheDocument();
    expect(within(row).queryByText(/Forwarding works/)).not.toBeInTheDocument();
    expect(localStorage.getItem("tradetracker.family-last-mail")).toBeNull();
  });

  it("a newer alert replaces the remembered time; an older one does not", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    backend.receive({ kind: "charge", when: "2026-10-30T18:14:00Z" });
    const user = userEvent.setup();
    const { container } = renderSettings();
    await makeKeyAndTurnOn(user, container);
    const row = family(container);
    await within(row).findByText(/the last one came Oct 30/);

    backend.receive({ kind: "charge", when: "2026-10-31T09:00:00Z" });
    await vi.advanceTimersByTimeAsync(ALERT_POLL_MS);
    await waitFor(() => expect(row).toHaveTextContent(/the last one came Oct 31/));

    backend.receive({ kind: "charge", when: "2026-10-29T09:00:00Z" });
    await vi.advanceTimersByTimeAsync(ALERT_POLL_MS);
    expect(row).toHaveTextContent(/the last one came Oct 31/);
  });

  it("an unread alert seen and gone leaves no record: the neutral line stays", async () => {
    const seen = backend.receive({ kind: "unread", subject: "Gmail Forwarding Confirmation" });
    const user = userEvent.setup();
    const { container } = renderSettings();
    await makeKeyAndTurnOn(user, container);
    const row = family(container);
    await within(row).findByText(/No mail has come yet/);

    backend.feed.splice(backend.feed.indexOf(seen), 1);
    await user.click(within(row).getByRole("switch", { name: "Family alerts" }));
    await user.click(within(row).getByRole("switch", { name: "Family alerts" }));

    expect(await within(row).findByText(/No mail has come yet/)).toBeInTheDocument();
    expect(within(row).queryByText(/Forwarding works/)).not.toBeInTheDocument();
  });

  it("a code that comes is still shown with Copy, and step 4 then speaks of the code", async () => {
    backend.receive({ kind: "forward-confirm", code: "112233" });
    const user = userEvent.setup();
    const { container } = renderSettings();
    await makeKeyAndTurnOn(user, container);
    const row = family(container);
    expect(await within(row).findByText("112233")).toBeInTheDocument();
    expect(within(row).getByRole("list", { name: "Gmail filter recipe" })).toHaveTextContent(/code/i);
  });

  it("stays On after a reload; with the key locked it still shows the cards and says to unlock for the address", async () => {
    await setFamilyOn(true);
    await new FamilyRepository().addCard({ lastFour: "1234", owner: "Jonathan" });
    const { container } = renderSettings(none);
    const row = family(container);
    expect(await within(row).findByText("Jonathan")).toBeInTheDocument();
    expect(row).toHaveTextContent(/under Factory to see the address and Gmail's confirmation/);
    expect(within(row).getByRole("link", { name: "Factory" })).toBeInTheDocument();
    expect(within(row).getByRole("switch", { name: "Family alerts" })).toHaveAttribute("aria-checked", "true");
    expect(backend.requests).toEqual([]);
  });

  it("turning it Off draws nothing again but keeps the cards", async () => {
    await setFamilyOn(true);
    await new FamilyRepository().addCard({ lastFour: "1234", owner: "Jonathan" });
    const user = userEvent.setup();
    const { container } = renderSettings(none);
    const row = family(container);
    await user.click(await within(row).findByRole("switch", { name: "Family alerts" }));
    await waitFor(() => expect(within(row).queryByText("My cards")).not.toBeInTheDocument());
    expect(await db.familyCards.count()).toBe(1);
  });

  describe("My cards", () => {
    async function openCards() {
      await setFamilyOn(true);
      const user = userEvent.setup();
      const rendered = renderSettings(none);
      const row = family(rendered.container);
      await within(row).findByRole("heading", { name: "My cards" });
      return { user, row };
    }

    it("adds a card by its last four and whose it is, lists it, and removes it", async () => {
      const { user, row } = await openCards();
      await user.type(within(row).getByLabelText("Last four"), "1234");
      await user.type(within(row).getByLabelText("Whose card"), "Jonathan");
      await user.click(within(row).getByRole("button", { name: "Add card" }));

      const list = await within(row).findByRole("list", { name: "Cards" });
      expect(within(list).getByText("Jonathan")).toBeInTheDocument();
      expect(within(list).getByText(/1234/)).toBeInTheDocument();
      expect(within(row).getByLabelText("Last four")).toHaveValue("");
      expect((await new FamilyRepository().listCards()).map((c) => [c.lastFour, c.owner])).toEqual([["1234", "Jonathan"]]);

      await user.click(within(list).getByRole("button", { name: "Remove card 1234" }));
      await waitFor(() => expect(within(row).queryByRole("list", { name: "Cards" })).not.toBeInTheDocument());
      expect(await db.familyCards.count()).toBe(0);
    });

    it("has a mic for Whose card and none anywhere else on Settings, and adds the dictated name only on Add card (mw-mr4xgrw.76)", async () => {
      const mic = installMic(window, { openMs: 10 });
      try {
        const { user, row } = await openCards();
        const mics = screen.getAllByRole("button", { name: /^Hold to talk/ });
        expect(mics.map((b) => b.getAttribute("aria-label"))).toEqual(["Hold to talk: Whose card"]);

        const owner = within(row).getByLabelText("Whose card") as HTMLInputElement;
        await user.type(within(row).getByLabelText("Last four"), "1234");
        fireEvent.pointerDown(mics[0]!);
        await waitFor(() => expect(owner.value).toContain("Please"), { timeout: ASYNC_WAIT_MS });
        fireEvent.pointerUp(mics[0]!);
        await waitFor(() => expect(mics[0]).toHaveAttribute("data-state", "idle"), { timeout: ASYNC_WAIT_MS });
        expect(await db.familyCards.count()).toBe(0);

        const said = owner.value.trim();
        await user.click(within(row).getByRole("button", { name: "Add card" }));
        await waitFor(async () => expect((await new FamilyRepository().listCards()).map((c) => c.owner)).toEqual([said]));
      } finally {
        mic.uninstall();
      }
    });

    it("says what is wrong with a last four that is not four digits", async () => {
      const { user, row } = await openCards();
      await user.type(within(row).getByLabelText("Last four"), "12");
      await user.type(within(row).getByLabelText("Whose card"), "Jonathan");
      await user.click(within(row).getByRole("button", { name: "Add card" }));
      expect(await within(row).findByText("The last four is four digits.")).toBeInTheDocument();
      expect(await db.familyCards.count()).toBe(0);
    });

    it("offers no account to map to while YNAB is Off", async () => {
      const { row } = await openCards();
      expect(within(row).queryByLabelText("YNAB account")).not.toBeInTheDocument();
    });

    it("maps a card to one of YNAB's cached accounts when YNAB is On", async () => {
      await db.ynabAccounts.bulkPut([
        { id: "a-chase", name: "Chase Freedom", type: "creditCard", onBudget: true, closed: false },
        { id: "a-old", name: "Old Card", type: "creditCard", onBudget: true, closed: true },
        { id: "a-chk", name: "Checking", type: "checking", onBudget: true, closed: false },
      ]);
      await setYnabOn(true);
      const { user, row } = await openCards();
      const select = await within(row).findByLabelText("YNAB account");
      // closed accounts are not offered; the rest by name
      expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual(["No account", "Chase Freedom", "Checking"]);

      await user.type(within(row).getByLabelText("Last four"), "1234");
      await user.type(within(row).getByLabelText("Whose card"), "Jonathan");
      await user.selectOptions(select, "Chase Freedom");
      await user.click(within(row).getByRole("button", { name: "Add card" }));

      const list = await within(row).findByRole("list", { name: "Cards" });
      expect(within(list).getByText("Chase Freedom")).toBeInTheDocument();
      expect((await new FamilyRepository().listCards())[0]).toMatchObject({ lastFour: "1234", owner: "Jonathan", accountId: "a-chase" });
    });
  });

  it("People lists this phone's key", async () => {
    const user = userEvent.setup();
    const { container } = renderSettings();
    await makeKeyAndTurnOn(user, container);
    const row = family(container);
    const people = await within(row).findByRole("heading", { name: "People" });
    expect(people).toBeInTheDocument();
    expect(within(row).getByText("This phone")).toBeInTheDocument();
  });

  it("says in plain words when the backend refuses, and stays Off", async () => {
    backend.refuse = { status: 501 };
    const user = userEvent.setup();
    const { container } = renderSettings();
    await makeKeyAndTurnOn(user, container);
    expect(await within(family(container)).findByText("This backend does not keep alerts yet.")).toBeInTheDocument();
    expect(within(family(container)).getByRole("switch", { name: "Family alerts" })).toHaveAttribute("aria-checked", "false");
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

    /** The fake backend, but the calls `fails` picks are dropped with `err`. */
    function drop(fails: (url: string) => boolean, err: Error) {
      vi.stubGlobal("fetch", ((input, init) => (fails(String(input)) ? Promise.reject(err) : backend.fetch(input, init))) as typeof fetch);
    }

    it("turning Family on: a refused write says it was not turned on", async () => {
      const err = new Dexie.DatabaseClosedError("the database was closed under us");
      vi.spyOn(connections, "setFamilyOn").mockRejectedValueOnce(err);
      const user = userEvent.setup();
      const { container } = renderSettings();
      await makeKeyAndTurnOn(user, container);
      expect(await within(family(container)).findByText("Family was not turned on. Please try again.")).toBeInTheDocument();
      expect(family(container)).not.toHaveTextContent("closed under us");
      expect(logged).toHaveBeenCalledWith(err);
    });

    it("turning Family on: the backend's own refusal still says why", async () => {
      vi.stubGlobal("fetch", ((input, init) =>
        String(input).endsWith("/alerts/address") ? Promise.resolve(new Response("", { status: 501 })) : backend.fetch(input, init)) as typeof fetch);
      const user = userEvent.setup();
      const { container } = renderSettings();
      await makeKeyAndTurnOn(user, container);
      expect(await within(family(container)).findByText("This backend does not keep alerts yet.")).toBeInTheDocument();
    });

    it("reading the family's mail: a phone failure shows none of its own text", async () => {
      const err = new DOMException("QuotaExceededError: the disk is full", "QuotaExceededError");
      drop((url) => url.includes("/alerts?since="), err as unknown as Error);
      const user = userEvent.setup();
      const { container } = renderSettings();
      await makeKeyAndTurnOn(user, container);
      expect(await within(family(container)).findByText("Could not read the family's mail. Please try again.")).toBeInTheDocument();
      expect(family(container)).not.toHaveTextContent("disk is full");
      expect(logged).toHaveBeenCalledWith(err);
    });

    it("asking for the address again: a phone failure shows none of its own text", async () => {
      const err = new DOMException("cannot read properties of undefined", "UnknownError");
      let asked = 0;
      // the first ask is the switch's; the second is the open row's. The feed is left unanswered, as its answer would clear the line.
      vi.stubGlobal("fetch", ((input, init) => {
        if (String(input).includes("/alerts?since=")) return new Promise<Response>(() => {});
        if (String(input).endsWith("/alerts/address") && ++asked > 1) return Promise.reject(err);
        return backend.fetch(input, init);
      }) as typeof fetch);
      const user = userEvent.setup();
      const { container } = renderSettings();
      await makeKeyAndTurnOn(user, container);
      expect(await within(family(container)).findByText("Could not get the family's address. Please try again.")).toBeInTheDocument();
      expect(family(container)).not.toHaveTextContent("cannot read properties");
      expect(logged).toHaveBeenCalledWith(err);
    });

    it("adding a card: a database refusal says it was not added, the app's own refusal still says why", async () => {
      const user = userEvent.setup();
      const { container } = renderSettings();
      await makeKeyAndTurnOn(user, container);
      const row = family(container);
      await user.click(await within(row).findByRole("button", { name: "Add card" }));
      expect(await within(row).findByText("The last four is four digits.")).toBeInTheDocument();

      const err = new Dexie.DatabaseClosedError("the database was closed under us");
      vi.spyOn(FamilyRepository.prototype, "addCard").mockRejectedValueOnce(err);
      await user.click(within(row).getByRole("button", { name: "Add card" }));
      expect(await within(row).findByText("The card was not added.")).toBeInTheDocument();
      expect(row).not.toHaveTextContent("closed under us");
      expect(logged).toHaveBeenCalledWith(err);
    });
  });
});
