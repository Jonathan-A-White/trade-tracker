import { act, screen, waitFor } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { db } from "@/db/database";
import { YnabRepository } from "@/db/repositories/ynab-repository";
import { holdToRefuse, leaveThenRefuse, renderToLeave, tryAgain } from "@/test/leaving";
import { DangerZoneSection } from "./danger-zone-section";

const DID_NOT_FINISH = "Clear All Data did not finish. Please try again.";
const LEFT = "Clear All Data did not finish. Try again deletes all your data.";
const CLEARED = "All data has been cleared.";

async function clearAll(user: UserEvent) {
  await user.click(screen.getByRole("button", { name: "Clear All Data" }));
  await user.click(screen.getByRole("button", { name: "Delete Everything" }));
}

describe("a refused clear of all data", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
    await db.stores.put({ id: "s1", name: "Corner Shop", createdAt: 1, updatedAt: 1 });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("refused clear by the database: says it did not finish, keeps everything, and can be tapped again", async () => {
    vi.spyOn(db, "transaction").mockImplementationOnce(() => {
      throw new Error("no room");
    });
    const user = userEvent.setup();
    renderToLeave(<DangerZoneSection />);
    await clearAll(user);

    expect(await screen.findByText(DID_NOT_FINISH)).toBeInTheDocument();
    expect(screen.queryByText(CLEARED)).not.toBeInTheDocument();
    expect(screen.queryByText("Clear All Data?")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(await db.stores.count()).toBe(1);

    await clearAll(user);
    expect(await screen.findByText(CLEARED)).toBeInTheDocument();
    expect(screen.queryByText(DID_NOT_FINISH)).not.toBeInTheDocument();
    expect(await db.stores.count()).toBe(0);
  });

  it("refused clear by YNAB's disconnect, the database already cleared: says it did not finish, never that it cleared", async () => {
    vi.spyOn(YnabRepository.prototype, "clearAll").mockRejectedValueOnce(new Error("no room"));
    const user = userEvent.setup();
    renderToLeave(<DangerZoneSection />);
    await clearAll(user);

    expect(await screen.findByText(DID_NOT_FINISH)).toBeInTheDocument();
    expect(screen.queryByText(CLEARED)).not.toBeInTheDocument();
    expect(await db.stores.count()).toBe(0);
  });

  it("refused clear after he has left: the notice says so, and Try again clears", async () => {
    const write = holdToRefuse(db, "transaction");
    const user = userEvent.setup();
    renderToLeave(<DangerZoneSection />);
    await clearAll(user);

    await leaveThenRefuse(user, write, LEFT);
    expect(await db.stores.count()).toBe(1);
    await tryAgain(user, LEFT);
    await act(async () => {});
    await waitFor(async () => expect(await db.stores.count()).toBe(0));
  });
});

/** A row in each of the four tables the clear once left behind. */
async function seedLeftovers() {
  await db.pendingLookups.put({ id: "l1", barcode: "0044", tripId: "t1", itemId: "pending:l1", photos: [new Blob(["tag"])], status: "waiting-to-send", createdAt: 1 });
  await db.familyCards.put({ id: "f1", lastFour: "1234", owner: "Sam", accountId: "a1", createdAt: 1 });
  await db.ynabOutbox.put({ clientId: "w1", payload: { kind: "delete", localId: "w1" }, stage: "waiting", queuedAt: 1, attempts: 0 });
  await db.ynabLinks.put({ localId: "w1", startedAt: 1 });
}

const leftovers = () => Promise.all([db.pendingLookups, db.familyCards, db.ynabOutbox, db.ynabLinks].map((table) => table.count()));

describe("what a clear of all data takes", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("Clear All Data leaves no waiting lookup, family card, queued write or link", async () => {
    await seedLeftovers();
    expect(await leftovers()).toEqual([1, 1, 1, 1]);
    const user = userEvent.setup();
    renderToLeave(<DangerZoneSection />);
    await clearAll(user);

    expect(await screen.findByText(CLEARED)).toBeInTheDocument();
    expect(await leftovers()).toEqual([0, 0, 0, 0]);
  });

  it("leaves no row in any table of the database", async () => {
    // a row of nothing but its key, so a table added later is seeded and must be cleared too
    await Promise.all(db.tables.map((table) => table.put({ [table.schema.primKey.keyPath as string]: "x" })));
    const user = userEvent.setup();
    renderToLeave(<DangerZoneSection />);
    await clearAll(user);

    expect(await screen.findByText(CLEARED)).toBeInTheDocument();
    const left = await Promise.all(db.tables.map(async (table) => ((await table.count()) ? table.name : null)));
    expect(left.filter(Boolean)).toEqual([]);
  });

  it("refused by the database part way: keeps the waiting lookup, family card, queued write and link", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await seedLeftovers();
    const refused = vi.spyOn(db.ynabLinks, "clear").mockRejectedValueOnce(new Error("no room"));
    const user = userEvent.setup();
    renderToLeave(<DangerZoneSection />);
    await clearAll(user);

    expect(await screen.findByText(DID_NOT_FINISH)).toBeInTheDocument();
    expect(refused).toHaveBeenCalled();
    expect(await leftovers()).toEqual([1, 1, 1, 1]);
  });

  it("the note and the question both name the waiting lookups, the family cards and the purchases not yet sent to YNAB", async () => {
    const named = [/waiting lookups/, /family cards/, /purchases not yet sent to YNAB/];
    const user = userEvent.setup();
    renderToLeave(<DangerZoneSection />);
    const note = screen.getByText(/^Permanently delete all/);
    for (const words of named) expect(note).toHaveTextContent(words);

    await user.click(screen.getByRole("button", { name: "Clear All Data" }));
    const question = screen.getByText(/^This will permanently delete all/);
    for (const words of named) expect(question).toHaveTextContent(words);
  });
});
