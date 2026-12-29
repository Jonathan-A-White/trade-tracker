// The card's factory notice, with the real FactoryProvider: it says whether the key is missing,
// locked or without a licence, and a locked key is unlocked right on the card.
import { endTheDay } from "@/test/end-the-day";
import { render, screen, waitFor } from "@testing-library/react";
import Dexie from "dexie";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import type { licence } from "bsv-kit/bsv";
import { ReceiptReconcileCard } from "./receipt-reconcile-card";
import { FactoryProvider, useFactory } from "@/contexts/factory-context";
import { db } from "@/db/database";
import type { PasskeyPort } from "@/services/passkey";
import { addReceiptLineAsItem, sendReceipt, type ReceiptClient } from "@/services/receipt-reconcile";
import { holdToRefuse, leaveThenRefuse, renderToLeave, tryAgain } from "@/test/leaving";
import type { TripItem } from "@/contracts/types";

// a test that sends puts a stand-in here; left null, the card has the real factory's door
const door = vi.hoisted(() => ({ getClient: null as null | (() => unknown) }));
vi.mock("@/hooks/use-receipt-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/use-receipt-client")>();
  return {
    useReceiptClient: () => {
      const real = actual.useReceiptClient();
      return door.getClient ? { ...real, ready: true, getClient: door.getClient } : real;
    },
  };
});

// a chosen photo is handed over as it is: there is no canvas here to redraw it on
const still = vi.hoisted(() => ({ blob: null as Blob | null }));
vi.mock("@/scanner/capture-still", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/scanner/capture-still")>()),
  stillFromFile: async () => still.blob,
}));

const PRF_SECRET = new Uint8Array(32).fill(7);
const checkedAt = "2026-10-05T00:00:00.000Z";
const held: licence.LicenceStatus = {
  state: "held",
  outpoint: { txid: "ab".repeat(32), vout: 0 },
  collection: "trade-tracker",
  checkedAt,
};
const none: licence.LicenceStatus = { state: "none", checkedAt };

function fakePort(overrides: Partial<PasskeyPort> = {}): PasskeyPort {
  return {
    isAvailable: () => true,
    create: async () => ({ credentialId: new Uint8Array([1, 2, 3, 4]).buffer, prfSupported: true }),
    getPrfSecret: async () => PRF_SECRET.buffer.slice(0),
    ...overrides,
  };
}

function MakeKeyButton() {
  const { makeKey } = useFactory();
  return <button onClick={() => void makeKey()}>make the key</button>;
}

/** Makes a key (with its fingerprint copy) in localStorage, then forgets the session: the key is locked. */
async function seedLockedKey(port: PasskeyPort) {
  const user = userEvent.setup();
  const first = render(
    <FactoryProvider checkLicence={async () => held} passkeyPort={port}>
      <MakeKeyButton />
    </FactoryProvider>,
  );
  await user.click(screen.getByRole("button", { name: "make the key" }));
  // the public key is the last thing Make key keeps, after the fingerprint copy and the day's unlock
  await waitFor(() => expect(localStorage.getItem("tradetracker-factory-public")).toBeTruthy());
  first.unmount();
  await endTheDay();
}

function renderCard(port: PasskeyPort, checkLicence: () => Promise<licence.LicenceStatus>) {
  return render(
    <MemoryRouter initialEntries={["/trips/t1"]}>
      <FactoryProvider
        checkLicence={checkLicence}
        passkeyPort={port}
      >
        <Routes>
          <Route path="/trips/:id" element={<ReceiptReconcileCard tripId="t1" onTotal={() => {}} />} />
          <Route path="/settings" element={<h1>Settings screen</h1>} />
        </Routes>
      </FactoryProvider>
    </MemoryRouter>,
  );
}

describe("Check against the receipt: the factory notice", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
  });

  it("no key yet: says to set up the factory in Settings, with a link", async () => {
    const user = userEvent.setup();
    renderCard(fakePort(), async () => held);

    expect(screen.getByText("Set up the factory in Settings")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Unlock" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Photograph receipt" })).toBeDisabled();
    await user.click(screen.getByRole("link", { name: "Open Settings" }));
    expect(await screen.findByRole("heading", { name: "Settings screen" })).toBeInTheDocument();
  });

  it("locked key: says it is locked and Unlock runs the fingerprint right on the card", async () => {
    const port = fakePort();
    await seedLockedKey(port);
    const getPrfSecret = vi.fn(async () => PRF_SECRET.buffer.slice(0));
    const user = userEvent.setup();
    renderCard(fakePort({ getPrfSecret }), async () => held);

    expect(screen.getByText("Locked. Unlock with your fingerprint to read a receipt.")).toBeInTheDocument();
    expect(screen.queryByText(/needs a licence/)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open Settings" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Photograph receipt" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Choose a photo" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Unlock" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Photograph receipt" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "Choose a photo" })).toBeEnabled();
    expect(getPrfSecret).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Unlock" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Locked/)).not.toBeInTheDocument();
  });

  it("locked key, the fingerprint copy missing: says so plainly and links to Unlock in Settings", async () => {
    await seedLockedKey(fakePort());
    localStorage.removeItem("tradetracker-factory-fingerprint");
    localStorage.removeItem("tradetracker-factory-fingerprint-credential");
    const user = userEvent.setup();
    renderCard(fakePort(), async () => held);

    await user.click(screen.getByRole("button", { name: "Unlock" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("No fingerprint is set up on this device.");
    expect(screen.getByRole("button", { name: "Photograph receipt" })).toBeDisabled();
    await user.click(screen.getByRole("link", { name: "Unlock in Settings" }));
    expect(await screen.findByRole("heading", { name: "Settings screen" })).toBeInTheDocument();
  });

  it("locked key, the fingerprint cancelled: says so and keeps the Unlock button", async () => {
    await seedLockedKey(fakePort());
    const user = userEvent.setup();
    renderCard(
      fakePort({
        getPrfSecret: async () => {
          throw new DOMException("cancelled", "NotAllowedError");
        },
      }),
      async () => held,
    );

    await user.click(screen.getByRole("button", { name: "Unlock" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Fingerprint cancelled");
    expect(screen.getByRole("button", { name: "Unlock" })).toBeEnabled();
    expect(screen.getByRole("link", { name: "Unlock in Settings" })).toBeInTheDocument();
  });

  it("unlocked but no licence for the key: says so with an Open Settings link and no Unlock button", async () => {
    await seedLockedKey(fakePort());
    const user = userEvent.setup();
    renderCard(fakePort(), async () => none);

    await user.click(screen.getByRole("button", { name: "Unlock" }));

    expect(await screen.findByText("This key holds no TradeTracker licence.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Unlock" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Locked/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Photograph receipt" })).toBeDisabled();
    await user.click(screen.getByRole("link", { name: "Open Settings" }));
    expect(await screen.findByRole("heading", { name: "Settings screen" })).toBeInTheDocument();
  });

  it("a receipt already sent, with the licence still being checked: says it is not checking for the answer, and why", async () => {
    await db.trips.put({
      id: "t1",
      storeId: "s1",
      status: "active",
      startedAt: 1,
      createdAt: 1,
      updatedAt: 1,
      receiptPending: {
        txid: "direct:tx9",
        sentAt: Date.now(),
        request: { store: "Trader Joe's", lines: [] },
      },
    } as never);
    await seedLockedKey(fakePort());
    // seeding the key kept a held answer for a day (bsv-kit's grace); this open has none
    localStorage.removeItem("bsv-kit.licence");
    const user = userEvent.setup();
    renderCard(fakePort(), () => new Promise<licence.LicenceStatus>(() => {}));
    await user.click(screen.getByRole("button", { name: "Unlock" }));

    expect(
      await screen.findByText("Not checking for the answer: checking the licence"),
    ).toBeInTheDocument();
  });
});

describe("Check against the receipt: lines still at the factory", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
  });

  async function seedAnswered(stillAtFactoryIds: string[]) {
    await db.trips.put({
      id: "t1",
      storeId: "s1",
      status: "active",
      startedAt: 1,
      createdAt: 1,
      updatedAt: 1,
      receiptReconcile: {
        changes: [],
        unmatched: [
          { text: "HOL VANILLA SUGAR", price: 3.99, quantity: 1, weightLbs: null, tripItemId: null, confidence: "low" },
        ],
        added: [],
        matchedTripItemIds: [],
        stillAtFactoryIds,
        total: 20,
        unreadable: null,
      },
    } as never);
  }

  const pendingLine = (id: string): TripItem => ({
    id,
    tripId: "t1",
    itemId: `pending:${id}`,
    price: 0,
    quantity: 1,
    lineTotal: 0,
    onSale: false,
    pending: true,
    addedAt: 1,
  });

  it("says how many lines are still at the factory while they are", async () => {
    await seedAnswered(["l1", "l2"]);
    await db.tripItems.bulkPut([pendingLine("l1"), pendingLine("l2")]);
    renderCard(fakePort(), async () => held);

    expect(
      await screen.findByText(/2 lines are still at the factory\. When they come back/),
    ).toBeInTheDocument();
  });

  it("says nothing once those lines have come back", async () => {
    await seedAnswered(["l1"]);
    await db.tripItems.put({ ...pendingLine("l1"), pending: undefined });
    renderCard(fakePort(), async () => held);

    expect(await screen.findByText("Not matched: 1")).toBeInTheDocument();
    expect(screen.queryByText(/still at the factory/)).not.toBeInTheDocument();
  });
});

describe("Check against the receipt: a refused Send again", () => {
  const COULD_NOT = "The receipt could not be sent. Please try again.";
  const NOT_SAVED = "Not saved. Please try again.";

  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    door.getClient = null;
    vi.restoreAllMocks();
  });

  function fakeClient() {
    const client: ReceiptClient = {
      send: vi.fn(async () => "direct:tx1"),
      awaitAnswer: vi.fn(() => new Promise<never>(() => {})),
    };
    return client;
  }

  async function seedTrip(id: string) {
    await db.trips.put({ id, storeId: "s1", status: "active", startedAt: 1, scannedSubtotal: 0, createdAt: 1, updatedAt: 1 });
  }

  /** The factory could not read the receipt that was sent, so the card offers Send again. */
  async function markFailed(id: string) {
    const pending = (await db.trips.get(id))?.receiptPending ?? {
      txid: "direct:tx0",
      sentAt: Date.now(),
      request: { store: "Shop", lines: [] },
    };
    await db.trips.update(id, { receiptPending: { ...pending, error: "Too dark." } });
  }

  /** A receipt sent while the app stayed open: its photo is kept for Send again. */
  async function seedSentWithPhoto(id: string) {
    await seedTrip(id);
    await sendReceipt(fakeClient(), id, [{ bytes: new Uint8Array([1]), mime: "image/jpeg" }]);
    await markFailed(id);
  }

  function renderTrip(id: string) {
    render(
      <MemoryRouter>
        <FactoryProvider checkLicence={async () => held} passkeyPort={fakePort()}>
          <ReceiptReconcileCard tripId={id} onTotal={() => {}} />
        </FactoryProvider>
      </MemoryRouter>,
    );
  }

  it("send again is refused when the mark cannot be cleared: says so, and can be tapped again", async () => {
    await seedTrip("t-clear");
    await markFailed("t-clear");
    door.getClient = () => fakeClient();
    vi.spyOn(db.trips, "update").mockImplementationOnce(() =>
      Dexie.Promise.reject(new Error("QuotaExceededError")),
    );
    const user = userEvent.setup();
    renderTrip("t-clear");

    await user.click(await screen.findByRole("button", { name: "Send again" }));

    // nothing was being sent: it is the phone's save that failed (mw-mr4xgrw.192)
    expect(await screen.findByText(NOT_SAVED)).toBeInTheDocument();
    expect(screen.queryByText(COULD_NOT)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send again" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Send again" }));
    expect(await screen.findByText("Photograph the receipt again, then send it.")).toBeInTheDocument();
    expect(screen.queryByText(NOT_SAVED)).not.toBeInTheDocument();
  });

  it("send again is refused when the send throws: says so, and can be tapped again", async () => {
    await seedSentWithPhoto("t-throws");
    door.getClient = () => {
      throw new Error("boom");
    };
    const user = userEvent.setup();
    renderTrip("t-throws");

    await user.click(await screen.findByRole("button", { name: "Send again" }));

    expect(await screen.findByText(COULD_NOT)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send again" })).toBeEnabled();
  });

  it("send again is refused by the post to the factory: says so, and the same photo goes on the next tap", async () => {
    await seedSentWithPhoto("t-post");
    const client = fakeClient();
    vi.mocked(client.send).mockRejectedValueOnce(new Error("offline"));
    door.getClient = () => client;
    const user = userEvent.setup();
    renderTrip("t-post");

    await user.click(await screen.findByRole("button", { name: "Send again" }));

    expect(await screen.findByText("The receipt could not be sent: offline")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Send again" }));
    expect(await screen.findByText(/Sent at/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send again" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(vi.mocked(client.send).mock.calls.map((call) => call[0].photos.length)).toEqual([1, 1]);
    expect((await db.trips.get("t-post"))?.receiptPending?.error).toBeUndefined();
  });
});

describe("Check against the receipt: a write that fails after leaving the page", () => {
  const lines = [
    { text: "BREAD", price: 2.5, quantity: 1, weightLbs: null, tripItemId: null, confidence: "low" as const },
    { text: "JAM", price: 4, quantity: 1, weightLbs: null, tripItemId: null, confidence: "low" as const },
  ];

  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await db.trips.put({
      id: "t-left",
      storeId: "s1",
      status: "completed",
      startedAt: 1,
      scannedSubtotal: 0,
      createdAt: 1,
      updatedAt: 1,
      receiptReconcile: { changes: [], unmatched: lines, matchedTripItemIds: [], added: [], total: 6.5, unreadable: null },
    });
  });
  afterEach(() => {
    door.getClient = null;
    still.blob = null;
    vi.restoreAllMocks();
  });

  function renderLeft() {
    return renderToLeave(
      <MemoryRouter>
        <FactoryProvider checkLicence={async () => held} passkeyPort={fakePort()}>
          <ReceiptReconcileCard tripId="t-left" onTotal={() => {}} />
        </FactoryProvider>
      </MemoryRouter>,
    );
  }

  const unmatched = async () => (await db.trips.get("t-left"))?.receiptReconcile?.unmatched.map((line) => line.text);

  it("fails after leaving: the receipt line is named, and Try again places that line though another moved it", async () => {
    const user = userEvent.setup();
    renderLeft();
    await screen.findByText("JAM");
    const write = holdToRefuse(db, "transaction");
    await user.click(screen.getAllByRole("button", { name: "Add as new item" })[1]!);

    const words = "The receipt line JAM was not placed.";
    await leaveThenRefuse(user, write, words);
    await addReceiptLineAsItem("t-left", 0);
    await tryAgain(user, words);
    expect(await unmatched()).toEqual([]);
    expect((await db.items.toArray()).map((item) => item.name).sort()).toEqual(["BREAD", "JAM"]);
  });

  function fakeClient() {
    return {
      send: vi.fn(async () => "direct:tx1"),
      awaitAnswer: vi.fn(() => new Promise<never>(() => {})),
    } satisfies ReceiptClient;
  }

  it("fails after leaving: a receipt sent again is named, and Try again sends it", async () => {
    const client = fakeClient();
    await sendReceipt(client, "t-left", [{ bytes: new Uint8Array([1]), mime: "image/jpeg" }]);
    const pending = (await db.trips.get("t-left"))!.receiptPending!;
    await db.trips.update("t-left", { receiptPending: { ...pending, error: "Too dark." } });
    door.getClient = () => client;
    const user = userEvent.setup();
    renderLeft();
    const write = holdToRefuse(client, "send");
    await user.click(await screen.findByRole("button", { name: "Send again" }));

    const words = "The receipt could not be sent: no room";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect((await db.trips.get("t-left"))?.receiptPending?.error).toBeUndefined();
  });

  it("fails after leaving: a receipt whose photo cannot be read is named, and Try again sends it", async () => {
    const client = fakeClient();
    door.getClient = () => client;
    still.blob = new Blob([new Uint8Array([1])], { type: "image/jpeg" });
    still.blob.arrayBuffer = async () => new Uint8Array([1]).buffer;
    const user = userEvent.setup();
    renderLeft();
    await user.upload(await screen.findByTestId("receipt-file-input"), new File(["x"], "r.jpg", { type: "image/jpeg" }));
    const write = holdToRefuse(still.blob, "arrayBuffer");
    await user.click(await screen.findByRole("button", { name: "Send receipt" }));

    const words = "The receipt was not sent.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(client.send).toHaveBeenCalledTimes(1);
  });
});

describe("Check against the receipt: these places in plain words (mw-mr4xgrw.247)", () => {
  const logged = vi.fn();
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
    vi.spyOn(console, "error").mockImplementation(logged);
  });
  afterEach(() => {
    logged.mockReset();
    vi.restoreAllMocks();
  });

  async function unlockRefusedWith(err: Error) {
    await seedLockedKey(fakePort());
    const user = userEvent.setup();
    renderCard(fakePort({ getPrfSecret: async () => Promise.reject(err) }), async () => held);
    await user.click(screen.getByRole("button", { name: "Unlock" }));
  }

  it.each([
    ["a database error", new Dexie.DatabaseClosedError("the database was closed under us")],
    ["a browser error", new DOMException("closed under us", "SecurityError")],
    ["a TypeError", new TypeError("closed under us")],
  ])("Unlock refused by %s shows plain words", async (_, err) => {
    await unlockRefusedWith(err);
    expect(await screen.findByRole("alert")).toHaveTextContent("The fingerprint did not work.");
    expect(document.body).not.toHaveTextContent("closed under us");
    expect(logged).toHaveBeenCalled();
  });
});
