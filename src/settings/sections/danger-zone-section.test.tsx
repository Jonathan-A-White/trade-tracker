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
