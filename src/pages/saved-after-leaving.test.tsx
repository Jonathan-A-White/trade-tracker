import { Blob } from "node:buffer";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import type { ReactElement } from "react";
import AddItemPage from "./add-item-page";
import { EditStorePage } from "./edit-store-page";
import EndTripPage from "./end-trip-page";
import { NewItemPage } from "./new-item-page";
import { NewStorePage } from "./new-store-page";
import NewTripPage from "./new-trip-page";
import PhotoCapturePage from "./photo-capture-page";
import ScannerPage from "./scanner-page";
import TripDetailPage from "./trip-detail-page";
import TripEditPage from "./trip-edit-page";
import { FixUnknownItemModal } from "@/components/forms/fix-unknown-item-modal";
import { FactoryProvider } from "@/contexts/factory-context";
import { NoticeContext } from "@/contexts/notice-context";
import { ToastProvider } from "@/contexts/toast-context";
import { db } from "@/db/database";
import { ItemRepository } from "@/db/repositories/item-repository";
import { PendingLookupRepository } from "@/db/repositories/pending-lookup-repository";
import { StoreRepository } from "@/db/repositories/store-repository";
import { TripItemRepository } from "@/db/repositories/trip-item-repository";
import { TripRepository } from "@/db/repositories/trip-repository";

vi.mock("@/scanner/capture-still", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/scanner/capture-still")>()),
  captureStill: vi.fn(async () => new Blob(["jpeg"], { type: "image/jpeg" })),
}));

vi.mock("@/hooks/use-receipt-client", () => ({
  useReceiptClient: () => ({ ready: false, door: "no-key", licence: null, unlock: async () => {}, getClient: () => null }),
}));

vi.mock("@/components/scanner/scanner-viewfinder", () => ({
  ScannerViewfinder: ({ onBarcodeDetected }: { onBarcodeDetected: (barcode: string) => void }) => (
    <button type="button" onClick={() => onBarcodeDetected("999")}>
      detect
    </button>
  ),
}));

const itemRepo = new ItemRepository();
const tripRepo = new TripRepository();
const tripItemRepo = new TripItemRepository();

function Where() {
  const loc = useLocation();
  return <p data-testid="where">{loc.pathname}</p>;
}

/** The bottom bar: a way off the page while its write is still going. */
function Leave() {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate("/elsewhere")}>
      leave
    </button>
  );
}

function renderAt(at: string, path: string, page: ReactElement) {
  return render(
    <MemoryRouter initialEntries={[at]}>
      <ToastProvider>
        <FactoryProvider checkLicence={async () => ({ state: "none", checkedAt: "x" })}>
          <Routes>
            <Route path={path} element={page} />
            <Route path="/trips/history" element={<Where />} />
            <Route path="*" element={<Where />} />
          </Routes>
          <Leave />
        </FactoryProvider>
      </ToastProvider>
    </MemoryRouter>,
  );
}

/** Holds the next call of `proto[method]`; `finish` then runs the real one and waits for what follows it. */
function hold<T extends object>(proto: T, method: keyof T & string) {
  const target = proto as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const real = target[method]!;
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let done: Promise<unknown> | undefined;
  const spy = vi.spyOn(target, method).mockImplementationOnce(function (this: unknown, ...args: unknown[]) {
    done = held.then(() => real.apply(this, args));
    return done;
  });
  return {
    called: () => waitFor(() => expect(spy).toHaveBeenCalled()),
    async finish() {
      await act(async () => {
        release();
        await done;
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    },
  };
}

/** He leaves while the write is held, it then succeeds, and he is still where he went. */
async function leaveThenFinish(user: ReturnType<typeof userEvent.setup>, write: ReturnType<typeof hold>) {
  await write.called();
  await user.click(screen.getByRole("button", { name: "leave" }));
  await write.finish();
  expect(screen.getByTestId("where")).toHaveTextContent("/elsewhere");
}

async function seedStore() {
  const now = Date.now();
  await db.stores.put({ id: "s1", name: "Corner Shop", createdAt: now, updatedAt: now });
}

async function seedTrip({ ended = false }: { ended?: boolean } = {}) {
  await seedStore();
  const trip = await tripRepo.create({ storeId: "s1", startedAt: Date.now() });
  const milk = await itemRepo.create({ barcode: "1", name: "Milk", currentPrice: 3, unitType: "each" });
  await tripItemRepo.addToTrip({ tripId: trip.id, itemId: milk.id, price: 3, quantity: 1, onSale: false });
  if (ended) await tripRepo.complete(trip.id);
  return { trip, milk };
}

beforeEach(async () => {
  // the db singleton outlives the per-test IDBFactory, so start each test empty
  await Promise.all(db.tables.map((table) => table.clear()));
  localStorage.clear();
  // jsdom has no media playback and cannot make a URL for a picture
  HTMLMediaElement.prototype.play = vi.fn(async () => {});
  URL.createObjectURL = vi.fn(() => "blob:preview");
  URL.revokeObjectURL = vi.fn();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [] })) },
  });
});

afterEach(() => vi.restoreAllMocks());

describe("saved after leaving the page: he stays on the page he went to", () => {
  it("the camera's photos", async () => {
    await seedTrip();
    const write = hold(PendingLookupRepository.prototype, "create");
    const user = userEvent.setup();
    renderAt("/trips/active/photo?barcode=0099", "/trips/active/photo", <PhotoCapturePage />);

    await user.click(screen.getByRole("button", { name: "Take photo" }));
    await user.click(await screen.findByRole("button", { name: "Use photo" }));
    await user.click(await screen.findByRole("button", { name: "Skip" }));
    await leaveThenFinish(user, write);

    const lookups = await db.pendingLookups.toArray();
    expect(lookups).toHaveLength(1);
    expect(lookups[0]).toMatchObject({ barcode: "0099" });
    expect(lookups[0]!.photos).toHaveLength(1);
  });

  it("Save Changes on a trip", async () => {
    const { trip } = await seedTrip({ ended: true });
    const write = hold(TripRepository.prototype, "updateSubtotal");
    const user = userEvent.setup();
    renderAt(`/trips/${trip.id}/edit`, "/trips/:id/edit", <TripEditPage />);

    await user.click(await screen.findByRole("button", { name: "Save Changes" }));
    await leaveThenFinish(user, write);
  });

  it("ending a trip", async () => {
    const { trip } = await seedTrip();
    const write = hold(TripRepository.prototype, "complete");
    const user = userEvent.setup();
    renderAt("/trips/active/end", "/trips/active/end", <EndTripPage />);

    await user.click(await screen.findByRole("button", { name: "Save Trip" }));
    await leaveThenFinish(user, write);
    expect((await db.trips.get(trip.id))?.status).toBe("completed");
  });

  it("starting a trip", async () => {
    await seedStore();
    const write = hold(TripRepository.prototype, "create");
    const user = userEvent.setup();
    renderAt("/trips/new", "/trips/new", <NewTripPage />);

    await user.click(await screen.findByText("Corner Shop"));
    await user.click(screen.getByRole("button", { name: "Skip & Start" }));
    await leaveThenFinish(user, write);
    expect(await db.trips.count()).toBe(1);
  });

  it("adding a known item to the trip", async () => {
    await seedTrip();
    const write = hold(TripItemRepository.prototype, "addToTrip");
    const user = userEvent.setup();
    renderAt("/trips/active/add", "/trips/active/add", <AddItemPage />);

    await user.type(screen.getByPlaceholderText("Search by item name..."), "Milk");
    await user.click(await screen.findByText("Milk"));
    await user.click(screen.getByRole("button", { name: "Add to Trip" }));
    await leaveThenFinish(user, write);
  });

  it("deleting a trip", async () => {
    const { trip } = await seedTrip({ ended: true });
    const write = hold(TripRepository.prototype, "delete");
    const user = userEvent.setup();
    renderAt(`/trips/${trip.id}`, "/trips/:id", <TripDetailPage />);

    await user.click(await screen.findByRole("button", { name: "Delete Trip" }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await leaveThenFinish(user, write);
    expect(await db.trips.count()).toBe(0);
  });

  it("a new store", async () => {
    const write = hold(StoreRepository.prototype, "create");
    const user = userEvent.setup();
    renderAt("/stores/new", "/stores/new", <NewStorePage />);

    await user.type(screen.getByLabelText("Store Name"), "Aldi");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await leaveThenFinish(user, write);
  });

  it("a changed store", async () => {
    await seedStore();
    const write = hold(StoreRepository.prototype, "update");
    const user = userEvent.setup();
    renderAt("/stores/s1/edit", "/stores/:id/edit", <EditStorePage />);

    await user.type(await screen.findByLabelText("Store Name"), " 2");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await leaveThenFinish(user, write);
  });

  it("a deleted store", async () => {
    await seedStore();
    const write = hold(StoreRepository.prototype, "delete");
    const user = userEvent.setup();
    renderAt("/stores/s1/edit", "/stores/:id/edit", <EditStorePage />);

    await user.click(await screen.findByRole("button", { name: "Delete Store" }));
    await user.click(screen.getByRole("button", { name: "Delete Store" }));
    await leaveThenFinish(user, write);
  });

  it("a new item", async () => {
    const write = hold(ItemRepository.prototype, "create");
    const user = userEvent.setup();
    renderAt("/items/new?barcode=555", "/items/new", <NewItemPage />);

    await user.type(screen.getByLabelText("Name"), "Oat Bars");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await leaveThenFinish(user, write);
  });

  it("a scanned barcode still being looked up", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const where = vi.spyOn(db.items, "where").mockReturnValue({
      equals: () => ({ first: () => held.then(() => undefined) }),
    } as unknown as ReturnType<typeof db.items.where>);
    const user = userEvent.setup();
    renderAt("/trips/active/scan", "/trips/active/scan", <ScannerPage />);

    await user.click(screen.getByRole("button", { name: "detect" }));
    expect(where).toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "leave" }));
    await act(async () => release());

    expect(screen.getByTestId("where")).toHaveTextContent("/elsewhere");
  });
});

/** Holds the next call of `proto[method]`; `refuse` then rejects it. The calls after it are the real ones. */
function holdToRefuse<T extends object>(proto: T, method: keyof T & string) {
  const target = proto as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  let reject = () => {};
  const held = new Promise<never>((_, no) => (reject = () => no(new Error("no room"))));
  const spy = vi.spyOn(target, method).mockImplementationOnce(() => held);
  return {
    called: () => waitFor(() => expect(spy).toHaveBeenCalled()),
    async refuse() {
      await act(async () => {
        reject();
        await held.catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    },
  };
}

/** He leaves while the write is held, it is then refused: the app says `words` where he now is. */
async function leaveThenRefuse(user: ReturnType<typeof userEvent.setup>, write: ReturnType<typeof holdToRefuse>, words: string) {
  await write.called();
  await user.click(screen.getByRole("button", { name: "leave" }));
  await write.refuse();
  expect(screen.getByText(words)).toBeInTheDocument();
  expect(screen.getByTestId("where")).toHaveTextContent("/elsewhere");
}

/** Try again makes the write: the notice goes and he is not moved. */
async function tryAgain(user: ReturnType<typeof userEvent.setup>, words: string) {
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(screen.queryByText(words)).not.toBeInTheDocument());
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(screen.getByTestId("where")).toHaveTextContent("/elsewhere");
}

describe("a write that fails after leaving the page: the app says what was not saved, and Try again makes it", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("ending a trip", async () => {
    const { trip } = await seedTrip();
    const write = holdToRefuse(TripRepository.prototype, "complete");
    const user = userEvent.setup();
    renderAt("/trips/active/end", "/trips/active/end", <EndTripPage />);

    await screen.findByText("Corner Shop");
    await user.click(screen.getByRole("button", { name: "Save Trip" }));
    const words = "The trip at Corner Shop was not saved.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect((await db.trips.get(trip.id))?.status).toBe("completed");
  });

  it("Save Changes on a trip", async () => {
    const { trip } = await seedTrip({ ended: true });
    await db.trips.update(trip.id, { scannedSubtotal: 0 });
    const write = holdToRefuse(TripRepository.prototype, "updateSubtotal");
    const user = userEvent.setup();
    renderAt(`/trips/${trip.id}/edit`, "/trips/:id/edit", <TripEditPage />);

    await user.click(await screen.findByRole("button", { name: "Save Changes" }));
    const words = "The changes to your trip were not saved.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect((await db.trips.get(trip.id))?.scannedSubtotal).toBe(3);
  });

  it("a deleted store", async () => {
    await seedStore();
    const write = holdToRefuse(StoreRepository.prototype, "delete");
    const user = userEvent.setup();
    renderAt("/stores/s1/edit", "/stores/:id/edit", <EditStorePage />);

    await user.click(await screen.findByRole("button", { name: "Delete Store" }));
    await user.click(screen.getByRole("button", { name: "Delete Store" }));
    const words = "The store Corner Shop was not deleted.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(await db.stores.count()).toBe(0);
  });

  it("a new item", async () => {
    const write = holdToRefuse(ItemRepository.prototype, "create");
    const user = userEvent.setup();
    renderAt("/items/new?barcode=555", "/items/new", <NewItemPage />);

    await user.type(screen.getByLabelText("Name"), "Oat Bars");
    await user.click(screen.getByRole("button", { name: "Save" }));
    const words = "Oat Bars was not saved.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(await db.items.count()).toBe(1);
  });

  it("a new item whose barcode another item has: the notice says why", async () => {
    await itemRepo.create({ barcode: "555", name: "Milk", currentPrice: 3, unitType: "each" });
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const real = ItemRepository.prototype.create;
    const spy = vi.spyOn(ItemRepository.prototype, "create").mockImplementationOnce(async function (this: ItemRepository, input) {
      await held;
      return real.call(this, input);
    });
    const user = userEvent.setup();
    renderAt("/items/new?barcode=555", "/items/new", <NewItemPage />);

    await user.type(screen.getByLabelText("Name"), "Oat Bars");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(spy).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "leave" }));
    await act(async () => release());

    expect(
      await screen.findByText(/^Oat Bars was not saved\. Barcode already used by "Milk"\./),
    ).toBeInTheDocument();
  });

  it("a new store", async () => {
    const write = holdToRefuse(StoreRepository.prototype, "create");
    const user = userEvent.setup();
    renderAt("/stores/new", "/stores/new", <NewStorePage />);

    await user.type(screen.getByLabelText("Store Name"), "Aldi");
    await user.click(screen.getByRole("button", { name: "Save" }));
    const words = "The store Aldi was not saved.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(await db.stores.count()).toBe(1);
  });

  it("starting a trip", async () => {
    await seedStore();
    const write = holdToRefuse(TripRepository.prototype, "create");
    const user = userEvent.setup();
    renderAt("/trips/new", "/trips/new", <NewTripPage />);

    await user.click(await screen.findByText("Corner Shop"));
    await user.click(screen.getByRole("button", { name: "Skip & Start" }));
    const words = "The trip at Corner Shop was not started.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(await db.trips.count()).toBe(1);
  });

  it("starting a trip: Try again does not start a second trip beside one he has started since", async () => {
    await seedStore();
    const write = holdToRefuse(TripRepository.prototype, "create");
    const user = userEvent.setup();
    renderAt("/trips/new", "/trips/new", <NewTripPage />);

    await user.click(await screen.findByText("Corner Shop"));
    await user.click(screen.getByRole("button", { name: "Skip & Start" }));
    await leaveThenRefuse(user, write, "The trip at Corner Shop was not started.");
    await tripRepo.create({ storeId: "s1", startedAt: Date.now() });
    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByText("That failed again.")).toBeInTheDocument();
    expect(await db.trips.count()).toBe(1);
  });

  it("deleting a trip", async () => {
    const { trip } = await seedTrip({ ended: true });
    const write = holdToRefuse(TripRepository.prototype, "delete");
    const user = userEvent.setup();
    renderAt(`/trips/${trip.id}`, "/trips/:id", <TripDetailPage />);

    await screen.findByText("Corner Shop");
    await user.click(screen.getByRole("button", { name: "Delete Trip" }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const words = "The trip at Corner Shop was not deleted.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(await db.trips.count()).toBe(0);
  });

  it("naming an unknown item, its box closed while the save is held", async () => {
    let reject = () => {};
    const held = new Promise<void>((_, no) => (reject = () => no(new Error("no room"))));
    const onSave = vi.fn().mockImplementationOnce(() => held).mockResolvedValue(undefined);
    const notice = vi.fn();
    const user = userEvent.setup();
    const { unmount } = render(
      <NoticeContext value={notice}>
        <FixUnknownItemModal itemId="i1" currentPrice={2} onSave={onSave} onCancel={() => {}} />
      </NoticeContext>,
    );

    await user.type(screen.getByLabelText("Name"), "Oat Bars");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    unmount();
    await act(async () => reject());

    expect(notice).toHaveBeenCalledWith(expect.objectContaining({ message: "Oat Bars was not saved." }));
    await notice.mock.calls[0]![0].retry();
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave.mock.calls[1]).toEqual(onSave.mock.calls[0]);
  });

  it("while he is still on the page, the page says so and no notice shows", async () => {
    await seedStore();
    vi.spyOn(StoreRepository.prototype, "delete").mockRejectedValueOnce(new Error("no room"));
    const user = userEvent.setup();
    renderAt("/stores/s1/edit", "/stores/:id/edit", <EditStorePage />);

    await user.click(await screen.findByRole("button", { name: "Delete Store" }));
    await user.click(screen.getByRole("button", { name: "Delete Store" }));

    expect(await screen.findByText("Not deleted. Please try again.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(screen.queryByText("The store Corner Shop was not deleted.")).not.toBeInTheDocument();
  });
});
