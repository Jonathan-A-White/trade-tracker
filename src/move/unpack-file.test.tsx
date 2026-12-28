import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { db } from "@/db/database";
import { holdToRefuse, leaveThenRefuse, renderToLeave, tryAgain } from "@/test/leaving";
import { reloadPage } from "./reload";
import { UnpackFile } from "./unpack-file";

vi.mock("@/move/reload", () => ({ reloadPage: vi.fn() }));
vi.mock("./reload", () => ({ reloadPage: vi.fn() }));

const NOT_UNPACKED = "This file was not unpacked.";

const packFile = () =>
  new File(
    [
      JSON.stringify({
        version: 1,
        app: "trade-tracker",
        from: "http://old.example",
        when: "2026-11-05T20:00:00.000Z",
        db: { schema: db.verno, tables: { stores: [{ id: "n1", name: "New", createdAt: 1, updatedAt: 1 }] } },
        storage: {},
      }),
    ],
    "tradetracker-move-2026-11-05.json",
    { type: "application/json" },
  );

const picker = <UnpackFile trigger={(open) => <button onClick={open}>Unpack from a file</button>} />;
const stores = async () => (await db.stores.toArray()).map((s) => s.id);
const oldStore = () => db.stores.add({ id: "old", name: "Old", createdAt: 1, updatedAt: 1 } as never);

describe("Unpack fails after leaving", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((t) => t.clear()));
    localStorage.clear();
    sessionStorage.clear();
    vi.mocked(reloadPage).mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it("after he said Unpack: the notice says so, and Try again restores and reloads", async () => {
    await oldStore();
    const write = holdToRefuse(db, "transaction");
    const user = userEvent.setup();
    renderToLeave(picker);

    await user.upload(screen.getByLabelText("Pack file"), packFile());
    await user.click(await screen.findByRole("button", { name: "Unpack" }));
    await leaveThenRefuse(user, write, NOT_UNPACKED);
    expect(reloadPage).not.toHaveBeenCalled();

    await tryAgain(user, NOT_UNPACKED);
    expect(await stores()).toEqual(["n1"]);
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it("on an empty phone: Try again restores and reloads", async () => {
    const write = holdToRefuse(db, "transaction");
    const user = userEvent.setup();
    renderToLeave(picker);

    await user.upload(screen.getByLabelText("Pack file"), packFile());
    await leaveThenRefuse(user, write, NOT_UNPACKED);

    await tryAgain(user, NOT_UNPACKED);
    expect(await stores()).toEqual(["n1"]);
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it("on a phone that was empty and holds something by then, Try again replaces nothing", async () => {
    const write = holdToRefuse(db, "transaction");
    const user = userEvent.setup();
    renderToLeave(picker);

    await user.upload(screen.getByLabelText("Pack file"), packFile());
    await leaveThenRefuse(user, write, NOT_UNPACKED);
    await oldStore();
    await user.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled());
    expect(screen.getByText(NOT_UNPACKED)).toBeInTheDocument();
    expect(await stores()).toEqual(["old"]);
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it("the look at what the phone holds, refused: the notice says so, and Try again restores", async () => {
    const look = holdToRefuse(db.Table.prototype, "count");
    const user = userEvent.setup();
    renderToLeave(picker);

    await user.upload(screen.getByLabelText("Pack file"), packFile());
    await waitFor(() => expect(look.spy).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "leave" }));
    await act(async () => look.refuse());
    expect(await screen.findByText(NOT_UNPACKED)).toBeInTheDocument();

    await tryAgain(user, NOT_UNPACKED);
    expect(await stores()).toEqual(["n1"]);
  });
});
