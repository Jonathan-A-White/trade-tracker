import { Blob as NodeBlob } from "node:buffer";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Dexie from "dexie";
import { db } from "@/db/database";
import { reloadPage } from "@/move/reload";
import { renderToLeave, tryAgain } from "@/test/leaving";
import { MoveSection } from "./move-section";

vi.mock("@/move/reload", () => ({ reloadPage: vi.fn() }));

const unsubscribe = vi.fn(async () => true);
let subscribed = true;
let download: { name: string; blob: Blob } | null = null;

function stubWorker() {
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      getRegistration: async () => ({
        pushManager: { getSubscription: async () => (subscribed ? { unsubscribe } : null) },
      }),
    },
  });
}

describe("MoveSection", () => {
  // fake-indexeddb copies a row with structuredClone, which keeps node's Blob and turns jsdom's into {}
  beforeAll(() => vi.stubGlobal("Blob", NodeBlob));
  afterAll(() => vi.unstubAllGlobals());

  beforeEach(async () => {
    await Promise.all(db.tables.map((t) => t.clear()));
    localStorage.clear();
    unsubscribe.mockClear();
    subscribed = true;
    download = null;
    stubWorker();
    URL.createObjectURL = vi.fn((blob: Blob) => {
      download = { name: "", blob };
      return "blob:pack";
    });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      if (download) download.name = this.download;
    });
    // his phone's zone, set here so that a gate on a UTC host still proves the day
    vi.stubEnv("TZ", "America/New_York");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-05T20:30:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  it("packs the phone into a dated file, says what it holds, and unsubscribes this origin's push", async () => {
    await db.stores.add({ id: "s1", name: "TJ", createdAt: 1, updatedAt: 1 } as never);
    await db.items.bulkAdd([
      { id: "i1", barcode: "1", name: "A", category: "x", createdAt: 1, updatedAt: 1 },
      { id: "i2", barcode: "2", name: "B", category: "x", createdAt: 1, updatedAt: 1 },
    ] as never);
    await db.pendingLookups.add({
      id: "l1",
      barcode: "3",
      tripId: "t",
      itemId: "p",
      photos: [new Blob([new Uint8Array([1])], { type: "image/jpeg" })],
      status: "waiting",
      createdAt: 1,
    } as never);
    localStorage.setItem("tradetracker-theme", "dark");

    render(<MoveSection />);
    const button = screen.getByRole("button", { name: "Pack up this phone" });
    expect(button.className).toMatch(/min-h-\[44px\]/);
    await userEvent.setup({ advanceTimers: () => {} }).click(button);

    expect(
      await screen.findByText(
        "Packed: 1 stores, 2 items, 0 trips, 0 prices, 1 photos. Open https://trade.allmymind.org and Unpack.",
      ),
    ).toBeInTheDocument();
    expect(download?.name).toBe("tradetracker-move-2026-11-05.json");
    expect(download?.blob.type).toBe("application/json");
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    // nothing on the phone is deleted
    expect(await db.stores.count()).toBe(1);
    expect(localStorage.getItem("tradetracker-theme")).toBe("dark");
  });

  it("names the file with the phone's own day, not the UTC day, when packed in the evening", async () => {
    // 8 p.m. in New York on December 26, already December 27 in UTC
    vi.setSystemTime(new Date("2026-12-27T01:00:00Z"));
    render(<MoveSection />);
    await userEvent.setup({ advanceTimers: () => {} }).click(screen.getByRole("button", { name: "Pack up this phone" }));
    expect(await screen.findByText(/^Packed: 0 stores/)).toBeInTheDocument();
    expect(download?.name).toBe("tradetracker-move-2026-12-26.json");
  });

  it("still packs when this phone has no push subscription", async () => {
    subscribed = false;
    render(<MoveSection />);
    await userEvent.setup({ advanceTimers: () => {} }).click(screen.getByRole("button", { name: "Pack up this phone" }));
    expect(await screen.findByText(/^Packed: 0 stores/)).toBeInTheDocument();
    expect(unsubscribe).not.toHaveBeenCalled();
  });

  it("still says it packed when the browser will not unsubscribe", async () => {
    unsubscribe.mockRejectedValueOnce(new Error("no"));
    render(<MoveSection />);
    await userEvent.setup({ advanceTimers: () => {} }).click(screen.getByRole("button", { name: "Pack up this phone" }));
    await waitFor(() => expect(screen.getByText(/^Packed: 0 stores/)).toBeInTheDocument());
    expect(screen.getByText(/could not turn notifications off/i)).toBeInTheDocument();
  });

  describe("notify warning after leaving", () => {
    const PING = "This phone may still ping from the old address: notifications could not be turned off.";
    const click = (user: ReturnType<typeof userEvent.setup>, name: string) => user.click(screen.getByRole("button", { name }));
    const saves = () => vi.mocked(HTMLAnchorElement.prototype.click).mock.calls.length;

    it("a pack that worked says the phone may still ping; Try again only turns notifications off", async () => {
      let refuse!: (err: Error) => void;
      unsubscribe.mockImplementationOnce(() => new Promise<boolean>((_, reject) => (refuse = reject)));
      const user = userEvent.setup({ advanceTimers: () => {} });
      renderToLeave(<MoveSection />);

      await click(user, "Pack up this phone");
      await waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1));
      await click(user, "leave");
      await act(async () => refuse(new Error("no")));
      expect(await screen.findByText(PING)).toBeInTheDocument();
      expect(saves()).toBe(1);
      const transaction = vi.spyOn(db, "transaction");

      unsubscribe.mockRejectedValueOnce(new Error("no"));
      await click(user, "Try again");
      await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled());
      expect(screen.getByText(PING)).toBeInTheDocument();

      await tryAgain(user, PING);
      expect(unsubscribe).toHaveBeenCalledTimes(3);
      expect(saves()).toBe(1);
      expect(transaction).not.toHaveBeenCalled();
    });

    it("says nothing when the phone turned them off", async () => {
      let done!: (ok: boolean) => void;
      unsubscribe.mockImplementationOnce(() => new Promise<boolean>((resolve) => (done = resolve)));
      const user = userEvent.setup({ advanceTimers: () => {} });
      renderToLeave(<MoveSection />);

      await click(user, "Pack up this phone");
      await waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1));
      await click(user, "leave");
      await act(async () => done(true));
      expect(screen.queryByText(PING)).not.toBeInTheDocument();
    });

    it("says it too when the pack was made by the refused pack's Try again", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      let refuse!: (err: Error) => void;
      vi.spyOn(db, "transaction").mockImplementationOnce(() => new Promise<never>((_, reject) => (refuse = reject)) as never);
      const user = userEvent.setup({ advanceTimers: () => {} });
      renderToLeave(<MoveSection />);

      await click(user, "Pack up this phone");
      await waitFor(() => expect(db.transaction).toHaveBeenCalled());
      await click(user, "leave");
      await act(async () => refuse(new Error("no room")));
      unsubscribe.mockRejectedValueOnce(new Error("no"));
      await click(user, "Try again");

      expect(await screen.findByText(PING)).toBeInTheDocument();
      expect(screen.queryByText("This phone was not packed.")).not.toBeInTheDocument();
    });
  });

  describe("pack refused in plain words", () => {
    const INTERNAL = "DatabaseClosedError: Database has been closed";
    const refusal = () => new Dexie.DatabaseClosedError(INTERNAL);
    const otherPack = () =>
      new File(
        [JSON.stringify({ version: 1, app: "trade-tracker", from: "http://old.example", when: "2026-11-05T20:00:00.000Z", db: { schema: db.verno, tables: {} }, storage: {} })],
        "move.json",
        { type: "application/json" },
      );
    const upload = (file: File) => userEvent.setup({ advanceTimers: () => {} }).upload(screen.getByLabelText("Pack file"), file);
    const says = async (words: string) => {
      const line = await screen.findByText(words);
      expect(line).toBeInTheDocument();
      expect(document.body).not.toHaveTextContent("Database");
      expect(console.error).toHaveBeenCalled();
    };

    beforeEach(() => {
      vi.spyOn(console, "error").mockImplementation(() => {});
    });

    it("when the database refuses the pack", async () => {
      vi.spyOn(db, "transaction").mockRejectedValue(refusal());
      render(<MoveSection />);
      await userEvent.setup({ advanceTimers: () => {} }).click(screen.getByRole("button", { name: "Pack up this phone" }));
      await says("This phone could not be packed.");
    });

    it("when the database refuses the look at what the phone holds", async () => {
      vi.spyOn(db.Table.prototype, "count").mockRejectedValue(refusal());
      render(<MoveSection />);
      await upload(otherPack());
      await says("This file could not be read.");
    });

    it("when the database refuses the restore", async () => {
      vi.spyOn(db, "transaction").mockRejectedValue(refusal());
      render(<MoveSection />);
      await upload(otherPack());
      await says("This file could not be unpacked.");
    });

    it("but the pack's own refusal is still said", async () => {
      render(<MoveSection />);
      await upload(new File(["{nope"], "x.json", { type: "application/json" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("This file is not a Trade Tracker pack.");
      expect(console.error).toHaveBeenCalled();
    });
  });

  describe("Unpack from a file", () => {
    const packFile = (over: Record<string, unknown> = {}) =>
      new File(
        [
          JSON.stringify({
            version: 1,
            app: "trade-tracker",
            from: "http://old.example",
            when: "2026-11-05T20:00:00.000Z",
            db: { schema: db.verno, tables: { stores: [{ id: "n1", name: "New", createdAt: 1, updatedAt: 1 }] } },
            storage: { "tradetracker-factory-public": "02aabb" },
            ...over,
          }),
        ],
        "tradetracker-move-2026-11-05.json",
        { type: "application/json" },
      );
    const picker = () => screen.getByLabelText("Pack file") as HTMLInputElement;

    beforeEach(() => {
      vi.mocked(reloadPage).mockClear();
      sessionStorage.clear();
    });

    it("offers a button and a .json picker", () => {
      render(<MoveSection />);
      const button = screen.getByRole("button", { name: "Unpack from a file" });
      expect(button.className).toMatch(/min-h-\[44px\]/);
      expect(picker().type).toBe("file");
      expect(picker().accept).toBe(".json");
    });

    it("asks before it replaces a phone that holds something, then restores, remembers the counts and reloads", async () => {
      await db.stores.add({ id: "old", name: "Old", createdAt: 1, updatedAt: 1 } as never);
      render(<MoveSection />);
      const user = userEvent.setup({ advanceTimers: () => {} });
      await user.upload(picker(), packFile());

      expect(await screen.findByText("Replace everything on this phone?")).toBeInTheDocument();
      expect(reloadPage).not.toHaveBeenCalled();
      expect((await db.stores.toArray()).map((s) => s.id)).toEqual(["old"]);
      await user.click(screen.getByRole("button", { name: "Unpack" }));

      await waitFor(() => expect(reloadPage).toHaveBeenCalledTimes(1));
      expect((await db.stores.toArray()).map((s) => s.id)).toEqual(["n1"]);
      expect(localStorage.getItem("tradetracker-factory-public")).toBe("02aabb");
      expect(sessionStorage.getItem("unpacked-counts")).toBe(
        JSON.stringify({ stores: 1, items: 0, trips: 0, priceHistory: 0, photos: 0 }),
      );
    });

    it("leaves the phone as it was when the person says Cancel", async () => {
      await db.stores.add({ id: "old", name: "Old", createdAt: 1, updatedAt: 1 } as never);
      render(<MoveSection />);
      const user = userEvent.setup({ advanceTimers: () => {} });
      await user.upload(picker(), packFile());
      await user.click(await screen.findByRole("button", { name: "Cancel" }));
      expect(screen.queryByText("Replace everything on this phone?")).not.toBeInTheDocument();
      expect((await db.stores.toArray()).map((s) => s.id)).toEqual(["old"]);
      expect(reloadPage).not.toHaveBeenCalled();
    });

    it("says in a plain sentence that a file packed at this address, a file of another app and a damaged file cannot be unpacked", async () => {
      render(<MoveSection />);
      const user = userEvent.setup({ advanceTimers: () => {} });
      await user.upload(picker(), packFile({ from: location.origin }));
      expect(await screen.findByRole("alert")).toHaveTextContent("This file was packed at this address");
      await user.upload(picker(), packFile({ app: "lampas" }));
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("This file is not a Trade Tracker pack."));
      await user.upload(picker(), new File(["{nope"], "x.json", { type: "application/json" }));
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("This file is not a Trade Tracker pack."));
      expect(reloadPage).not.toHaveBeenCalled();
      expect(await db.stores.count()).toBe(0);
    });

    it("shows what the last unpack brought, once", async () => {
      sessionStorage.setItem("unpacked-counts", JSON.stringify({ stores: 2, items: 3, trips: 1, priceHistory: 4, photos: 1 }));
      const first = render(<MoveSection />);
      expect(screen.getByText(/Unpacked: 2 stores, 3 items, 1 trips, 4 prices, 1 photos\./)).toBeInTheDocument();
      first.unmount();
      render(<MoveSection />);
      expect(screen.queryByText(/Unpacked:/)).not.toBeInTheDocument();
    });
  });

  it.each([
    [1, "1 value in the file could not be read and was left out."],
    [2, "2 values in the file could not be read and were left out."],
  ])("says after an Unpack that %i were left out", async (leftOut, line) => {
    const counts = { stores: 1, items: 0, trips: 1, priceHistory: 0, photos: 0, leftOut };
    sessionStorage.setItem("unpacked-counts", JSON.stringify(counts));

    render(<MoveSection />);

    expect(await screen.findByText(line)).toBeInTheDocument();
  });
});
