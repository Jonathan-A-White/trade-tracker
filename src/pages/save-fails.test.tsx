import { Blob } from "node:buffer";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import type { ReactElement } from "react";
import ActiveTripPage from "./active-trip-page";
import AddItemPage from "./add-item-page";
import { EditStorePage } from "./edit-store-page";
import { ItemDetailPage } from "./item-detail-page";
import { NewItemPage } from "./new-item-page";
import { NewStorePage } from "./new-store-page";
import NewTripPage from "./new-trip-page";
import PhotoCapturePage from "./photo-capture-page";
import TripDetailPage from "./trip-detail-page";
import TripEditPage from "./trip-edit-page";
import { FactoryProvider } from "@/contexts/factory-context";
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

const itemRepo = new ItemRepository();
const tripRepo = new TripRepository();
const tripItemRepo = new TripItemRepository();

/** What the phone's database says when it cannot write. */
const full = () => new Error("QuotaExceededError");

function Where() {
  const loc = useLocation();
  return <p data-testid="where">{loc.pathname}</p>;
}

/** The page at `at`; any other path draws Where, so leaving the page is seen. */
function renderAt(at: string, path: string, page: ReactElement) {
  return render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path={path} element={page} />
        <Route path="/trips/history" element={<Where />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

async function expectStillHere(message: RegExp) {
  expect(await screen.findByText(message)).toHaveAttribute("role", "alert");
  expect(screen.queryByTestId("where")).not.toBeInTheDocument();
}

async function seedStore(state?: string) {
  const now = Date.now();
  await db.stores.put({ id: "s1", name: "Corner Shop", state, createdAt: now, updatedAt: now });
}

async function seedTrip({ ended = false, state }: { ended?: boolean; state?: string } = {}) {
  await seedStore(state);
  const trip = await tripRepo.create({ storeId: "s1", startedAt: Date.now() });
  const milk = await itemRepo.create({ barcode: "1", name: "Milk", currentPrice: 3, unitType: "each" });
  const line = await tripItemRepo.addToTrip({ tripId: trip.id, itemId: milk.id, price: 3, quantity: 1, onSale: false });
  if (ended) await tripRepo.complete(trip.id);
  return { trip, milk, line };
}

/** Press and hold the line, then pick 'Edit Price', and type a new one. */
async function editPrice(user: ReturnType<typeof userEvent.setup>) {
  fireEvent.touchStart(await screen.findByText("Milk"), { touches: [{ clientX: 0, clientY: 0 }] });
  await user.click(await screen.findByRole("button", { name: "Edit Price" }));
  const input = screen.getByLabelText("Price");
  await user.clear(input);
  await user.type(input, "4.5");
  await user.click(screen.getByRole("button", { name: "Save" }));
}

beforeEach(async () => {
  // the db singleton outlives the per-test IDBFactory, so start each test empty
  await Promise.all(db.tables.map((table) => table.clear()));
  localStorage.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  // the price chart of an item measures itself, which jsdom cannot
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a write the phone refuses is said on the page, and pressing again works", () => {
  it("new item save fails from Add Item: the typed name stays and a second press saves it", async () => {
    await seedTrip();
    const create = vi.spyOn(ItemRepository.prototype, "create").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderAt("/trips/active/add?barcode=555", "/trips/active/add", <AddItemPage />);

    await user.type(screen.getByLabelText("Name"), "Oat Bars");
    await user.click(screen.getByRole("button", { name: "Create & Add" }));

    await expectStillHere(/not saved/i);
    expect(screen.getByLabelText("Name")).toHaveValue("Oat Bars");

    await user.click(screen.getByRole("button", { name: "Create & Add" }));
    // saved: the quantity question of the new item is up
    expect(await screen.findByRole("button", { name: "Add to Trip" })).toBeInTheDocument();
    expect(create).toHaveBeenCalledTimes(2);
    expect(await itemRepo.findByBarcode("555")).toMatchObject({ name: "Oat Bars" });
    expect(screen.queryByText(/not saved/i)).not.toBeInTheDocument();
  });

  it("new item save fails from New Item", async () => {
    vi.spyOn(ItemRepository.prototype, "create").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderAt("/items/new?barcode=555", "/items/new", <NewItemPage />);

    await user.type(screen.getByLabelText("Name"), "Oat Bars");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await expectStillHere(/not saved/i);
    expect(screen.getByLabelText("Name")).toHaveValue("Oat Bars");
  });

  it("item edit save fails", async () => {
    const { milk } = await seedTrip();
    vi.spyOn(ItemRepository.prototype, "update").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderAt(`/items/${milk.id}`, "/items/:id", <ItemDetailPage />);

    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.type(screen.getByLabelText("Name"), " 2%");
    await user.click(screen.getByRole("button", { name: "Update" }));

    await expectStillHere(/not saved/i);
    expect(screen.getByLabelText("Name")).toHaveValue("Milk 2%");
  });

  it("new store save fails", async () => {
    vi.spyOn(StoreRepository.prototype, "create").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderAt("/stores/new", "/stores/new", <NewStorePage />);

    await user.type(screen.getByLabelText("Store Name"), "Aldi");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await expectStillHere(/not saved/i);
    expect(screen.getByLabelText("Store Name")).toHaveValue("Aldi");
  });

  it("store edit save fails", async () => {
    await seedStore();
    vi.spyOn(StoreRepository.prototype, "update").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderAt("/stores/s1/edit", "/stores/:id/edit", <EditStorePage />);

    await user.type(await screen.findByLabelText("Store Name"), " 2");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await expectStillHere(/not saved/i);
    expect(screen.getByLabelText("Store Name")).toHaveValue("Corner Shop 2");
  });

  it("store delete save fails", async () => {
    await seedStore();
    vi.spyOn(StoreRepository.prototype, "delete").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderAt("/stores/s1/edit", "/stores/:id/edit", <EditStorePage />);

    await user.click(await screen.findByRole("button", { name: "Delete Store" }));
    await user.click(screen.getByRole("button", { name: "Delete Store" }));

    await expectStillHere(/not deleted/i);
    // the same button again
    await user.click(screen.getByRole("button", { name: "Delete Store" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/stores"));
    expect(await db.stores.count()).toBe(0);
  });

  it("Start Trip's new store save fails", async () => {
    vi.spyOn(StoreRepository.prototype, "create").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderAt("/trips/new", "/trips/new", <NewTripPage />);

    await user.click(screen.getByRole("button", { name: "+ Create New Store" }));
    await user.type(screen.getByLabelText("Store Name"), "Aldi");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await expectStillHere(/not saved/i);
    expect(screen.getByLabelText("Store Name")).toHaveValue("Aldi");
  });

  it("active trip edit save fails: the editor keeps the price typed", async () => {
    const { line } = await seedTrip();
    vi.spyOn(TripItemRepository.prototype, "update").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderAt("/trips/active", "/trips/active", <ActiveTripPage />);

    await editPrice(user);

    await expectStillHere(/not saved/i);
    expect(screen.getByLabelText("Price")).toHaveValue(4.5);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(async () => expect((await db.tripItems.get(line.id))?.price).toBe(4.5));
    expect(screen.queryByText(/not saved/i)).not.toBeInTheDocument();
  });

  it("trip edit save fails: the editor keeps the price typed", async () => {
    const { trip } = await seedTrip({ ended: true });
    vi.spyOn(TripItemRepository.prototype, "update").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderAt(`/trips/${trip.id}/edit`, "/trips/:id/edit", <TripEditPage />);

    await editPrice(user);

    await expectStillHere(/not saved/i);
    expect(screen.getByLabelText("Price")).toHaveValue(4.5);
  });

  it("trip line remove save fails: the question stays and Remove works again", async () => {
    const { trip } = await seedTrip({ ended: true });
    vi.spyOn(TripItemRepository.prototype, "remove").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderAt(`/trips/${trip.id}/edit`, "/trips/:id/edit", <TripEditPage />);

    await user.click(await screen.findByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Remove" }));

    await expectStillHere(/not removed/i);
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(async () => expect(await db.tripItems.count()).toBe(0));
  });

  it("Save Changes save fails", async () => {
    const { trip } = await seedTrip({ ended: true });
    vi.spyOn(TripRepository.prototype, "updateSubtotal").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderAt(`/trips/${trip.id}/edit`, "/trips/:id/edit", <TripEditPage />);

    await user.click(await screen.findByRole("button", { name: "Save Changes" }));

    await expectStillHere(/not saved/i);
    await user.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(`/trips/${trip.id}`));
  });

  it("active trip line remove save fails", async () => {
    await seedTrip();
    vi.spyOn(TripItemRepository.prototype, "remove").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderAt("/trips/active", "/trips/active", <ActiveTripPage />);

    await user.click(await screen.findByRole("button", { name: "Delete" }));

    await expectStillHere(/not removed/i);
    expect(screen.getByText("Milk")).toBeInTheDocument();
  });

  it("budget save fails: the box keeps the amount", async () => {
    await seedTrip();
    vi.spyOn(TripRepository.prototype, "updateBudget").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderAt("/trips/active", "/trips/active", <ActiveTripPage />);

    await user.click(await screen.findByRole("button", { name: "+ Budget" }));
    await user.type(screen.getByPlaceholderText("0.00"), "25");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await expectStillHere(/not saved/i);
    expect(screen.getByPlaceholderText("0.00")).toHaveValue(25);
  });

  it("tax toggle save fails", async () => {
    const { trip } = await seedTrip({ ended: true, state: "CT" });
    vi.spyOn(TripItemRepository.prototype, "update").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderAt(`/trips/${trip.id}`, "/trips/:id", <TripDetailPage />);

    await user.click(await screen.findByTitle(/tap to/i));

    await expectStillHere(/not saved/i);
  });

  it("trip delete save fails", async () => {
    const { trip } = await seedTrip({ ended: true });
    vi.spyOn(TripRepository.prototype, "delete").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderAt(`/trips/${trip.id}`, "/trips/:id", <TripDetailPage />);

    await user.click(await screen.findByRole("button", { name: "Delete Trip" }));
    await user.click(screen.getByRole("button", { name: "Delete" }));

    await expectStillHere(/not deleted/i);
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/trips/history"));
  });
});

describe("a box whose value is being written is closed until the write ends", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("alert", vi.fn());
  });
  afterEach(() => vi.unstubAllGlobals());

  /** Holds the next call of `method` until the returned refuse() is called. */
  function hold<T extends object>(target: T, method: keyof T) {
    let refuse!: () => void;
    vi.spyOn(target, method as never).mockImplementation(
      (() => new Promise((_, reject) => (refuse = () => reject(full())))) as never,
    );
    return () => act(async () => refuse());
  }

  it("the quantity prompt's weight box refuses typing while Add to Trip is running", async () => {
    await seedStore();
    await tripRepo.create({ storeId: "s1", startedAt: Date.now() });
    await itemRepo.create({ barcode: "4011", name: "Bananas", currentPrice: 1, unitType: "per_lb" });
    const refuse = hold(TripItemRepository.prototype, "addToTrip");
    const user = userEvent.setup();
    renderAt("/trips/active/add", "/trips/active/add", <AddItemPage />);
    await user.type(await screen.findByPlaceholderText(/Search/), "Banan");
    await user.click(await screen.findByText("Bananas"));
    const box = screen.getByLabelText(/Weight/);
    await user.type(box, "2");
    await user.click(screen.getByRole("button", { name: "Add to Trip" }));

    await user.type(box, "5");
    expect(box).toHaveValue(2);
    expect(box).toBeDisabled();

    await refuse();
    expect(box).toBeEnabled();
    expect(box).toHaveValue(2);
  });

  it("the quantity buttons refuse a tap while Add to Trip is running", async () => {
    await seedStore();
    await tripRepo.create({ storeId: "s1", startedAt: Date.now() });
    await itemRepo.create({ barcode: "1", name: "Milk", currentPrice: 3, unitType: "each" });
    const refuse = hold(TripItemRepository.prototype, "addToTrip");
    const user = userEvent.setup();
    renderAt("/trips/active/add", "/trips/active/add", <AddItemPage />);
    await user.type(await screen.findByPlaceholderText(/Search/), "Milk");
    await user.click(await screen.findByText("Milk"));
    await user.click(screen.getByRole("button", { name: "+" }));
    await user.click(screen.getByRole("button", { name: "Add to Trip" }));

    expect(screen.getByRole("button", { name: "+" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "-" })).toBeDisabled();

    await refuse();
    expect(screen.getByRole("button", { name: "+" })).toBeEnabled();
  });

  it("the trip budget box refuses typing while Start Trip is running", async () => {
    await seedStore();
    const refuse = hold(TripRepository.prototype, "create");
    const user = userEvent.setup();
    renderAt("/trips/new", "/trips/new", <NewTripPage />);
    await user.click(await screen.findByRole("button", { name: /Corner Shop/ }));
    const box = screen.getByPlaceholderText("0.00");
    await user.type(box, "40");
    await user.click(screen.getByRole("button", { name: "Start Trip" }));

    await user.type(box, "5");
    expect(box).toHaveValue(40);
    expect(box).toBeDisabled();

    await refuse();
    expect(await screen.findByText("Failed to start trip. Please try again.")).toBeInTheDocument();
    expect(box).toBeEnabled();
    expect(box).toHaveValue(40);
  });
});

describe("photos whose save fails after leaving the camera page", () => {
  beforeEach(async () => {
    // the 10 s the notice must outlast is on the fake clock; it also runs by itself for the waits
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"], shouldAdvanceTime: true });
    await seedStore();
    await tripRepo.create({ storeId: "s1", startedAt: Date.now() });
    // jsdom has no media playback
    HTMLMediaElement.prototype.play = vi.fn(async () => {});
    URL.createObjectURL = vi.fn(() => "blob:preview");
    URL.revokeObjectURL = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [] })) },
    });
  });

  afterEach(() => vi.useRealTimers());

  it("save fails after leaving the camera page: the notice stays on the page he is on and saves the same photos", async () => {
    let fail = () => {};
    const create = vi
      .spyOn(PendingLookupRepository.prototype, "create")
      .mockImplementationOnce(() => new Promise((_, reject) => (fail = () => reject(full()))));
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={["/trips/active/photo?barcode=0099"]}>
          <FactoryProvider checkLicence={async () => ({ state: "none", checkedAt: "x" })}>
            <Routes>
              <Route path="/trips/active/photo" element={<PhotoCapturePage />} />
              <Route path="*" element={<Where />} />
            </Routes>
          </FactoryProvider>
        </MemoryRouter>
      </ToastProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Take photo" }));
    await user.click(await screen.findByRole("button", { name: "Use photo" }));
    await user.click(await screen.findByRole("button", { name: "Skip" }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/trips/active/scan");

    await act(async () => fail());

    expect(await screen.findByText(/photo of 0099 was not saved/i)).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.getByText(/photo of 0099 was not saved/i)).toBeInTheDocument();

    // refused once more: the notice stays
    create.mockRejectedValueOnce(full());
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/still not saved/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText(/was not saved/i)).not.toBeInTheDocument());
    const lookups = await db.pendingLookups.toArray();
    expect(lookups).toHaveLength(1);
    expect(lookups[0]).toMatchObject({ barcode: "0099", status: "waiting-to-send" });
    expect(lookups[0].photos).toHaveLength(1);
    expect(await lookups[0].photos[0].text()).toBe("jpeg");
    expect(screen.getByTestId("where")).toHaveTextContent("/trips/active/scan");
  });
});
