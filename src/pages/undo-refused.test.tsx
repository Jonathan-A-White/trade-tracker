import { Blob } from "node:buffer";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import type { ReactElement } from "react";
import ActiveTripPage from "./active-trip-page";
import { ItemDetailPage } from "./item-detail-page";
import TripEditPage from "./trip-edit-page";
import { db } from "@/db/database";
import { ItemRepository } from "@/db/repositories/item-repository";
import { PendingLookupRepository } from "@/db/repositories/pending-lookup-repository";
import { TripItemRepository } from "@/db/repositories/trip-item-repository";
import { TripRepository } from "@/db/repositories/trip-repository";

const itemRepo = new ItemRepository();
const lookupRepo = new PendingLookupRepository();
const tripRepo = new TripRepository();
const tripItemRepo = new TripItemRepository();

/** What the phone's database says when it cannot write. */
const full = () => new Error("QuotaExceededError");

const NOT_PUT_BACK = "Not put back. Please try again.";
const NOT_SAVED = "Not saved. Please try again.";
const NOT_REMOVED = "Not removed. Please try again.";

function renderAt(at: string, path: string, page: ReactElement) {
  return render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path={path} element={page} />
      </Routes>
    </MemoryRouter>,
  );
}

const renderLiveTrip = () => renderAt("/trips/active", "/trips/active", <ActiveTripPage />);
const renderTripEdit = (id: string) => renderAt(`/trips/${id}/edit`, "/trips/:id/edit", <TripEditPage />);
const renderItem = (id: string) => renderAt(`/items/${id}`, "/items/:id", <ItemDetailPage />);

/** A trip in progress with one line of milk. */
async function seedTrip() {
  const now = Date.now();
  await db.stores.put({ id: "s1", name: "Corner Shop", createdAt: now, updatedAt: now });
  const trip = await tripRepo.create({ storeId: "s1", startedAt: now });
  const milk = await itemRepo.create({ barcode: "1", name: "Milk", currentPrice: 3, unitType: "each" });
  const line = await tripItemRepo.addToTrip({ tripId: trip.id, itemId: milk.id, price: 3, quantity: 1, onSale: false });
  return { trip, milk, line };
}

const photo = () => new Blob(["photo"], { type: "image/jpeg" }) as unknown as globalThis.Blob;

async function seedPhotoLine(tripId: string) {
  return lookupRepo.create({ barcode: "0099887766", tripId, photos: [photo()] });
}

/** The price photo of the milk, which the factory could not read. */
async function seedFailedPriceLookup(tripId: string, itemId: string) {
  const lookup = await lookupRepo.create({ barcode: "1", tripId, photos: [photo()], mode: "price-only", itemId });
  await lookupRepo.markFailed(lookup.id, "Blurry");
  return lookup;
}

/** Everything a write could have changed, to show that a refused one changed nothing. */
async function snapshot() {
  const [lines, lookups] = await Promise.all([db.tripItems.toArray(), db.pendingLookups.toArray()]);
  return {
    lines,
    lookups: lookups.map(({ photos, ...rest }) => ({ ...rest, photos: photos.length })),
  };
}

/** The error is said, and it sits right after the thing holding what he tapped. */
async function expectSaidBeside(message: string, tapped: () => HTMLElement) {
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(message);
  expect(alert.previousElementSibling).toContainElement(tapped());
}

const button = (name: string | RegExp) => () => screen.getByRole("button", { name });

beforeEach(async () => {
  // the db singleton outlives the per-test IDBFactory, so start each test empty
  await Promise.all(db.tables.map((table) => table.clear()));
  localStorage.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  URL.createObjectURL = vi.fn(() => "blob:thumb");
  URL.revokeObjectURL = vi.fn();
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

describe("when the undo is refused, it is said and Undo stays", () => {
  it("live trip, a removed line: undo is refused, a second tap puts the line back", async () => {
    const { line } = await seedTrip();
    vi.spyOn(TripItemRepository.prototype, "restore").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderLiveTrip();

    await user.click(await screen.findByRole("button", { name: "Delete" }));
    await user.click(await screen.findByRole("button", { name: "Undo" }));

    await expectSaidBeside(NOT_PUT_BACK, button("Undo"));
    expect(await db.tripItems.count()).toBe(0);

    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument());
    expect(await db.tripItems.toArray()).toEqual([line]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("live trip, a discarded photo line: undo is refused, a second tap puts the photos back", async () => {
    const { trip } = await seedTrip();
    await seedPhotoLine(trip.id);
    const before = await snapshot();
    vi.spyOn(PendingLookupRepository.prototype, "restoreDiscarded").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderLiveTrip();

    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await user.click(await screen.findByRole("button", { name: "Undo" }));

    await expectSaidBeside(NOT_PUT_BACK, button("Undo"));
    expect(await db.pendingLookups.count()).toBe(0);

    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument());
    expect(await snapshot()).toEqual(before);
    expect(await (await db.pendingLookups.toArray())[0].photos[0].text()).toBe("photo");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("Edit trip page: undo is refused, a second tap puts the photos back", async () => {
    const { trip } = await seedTrip();
    await seedPhotoLine(trip.id);
    await tripRepo.complete(trip.id);
    const before = await snapshot();
    vi.spyOn(PendingLookupRepository.prototype, "restoreDiscarded").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderTripEdit(trip.id);

    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await user.click(await screen.findByRole("button", { name: "Undo" }));

    await expectSaidBeside(NOT_PUT_BACK, button("Undo"));

    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument());
    expect(await snapshot()).toEqual(before);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("item page: undo is refused, a second tap puts the price photo back", async () => {
    const { trip, milk } = await seedTrip();
    await seedFailedPriceLookup(trip.id, milk.id);
    const before = await snapshot();
    vi.spyOn(PendingLookupRepository.prototype, "restoreDiscarded").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderItem(milk.id);

    await user.click(await screen.findByRole("button", { name: "Dismiss" }));
    await user.click(await screen.findByRole("button", { name: "Undo" }));

    await expectSaidBeside(NOT_PUT_BACK, button("Undo"));

    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument());
    expect(await snapshot()).toEqual(before);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("a tap whose write is refused says so beside what he tapped and changes nothing", () => {
  it("live trip: Retry on a photo line is refused", async () => {
    const { trip } = await seedTrip();
    const lookup = await seedPhotoLine(trip.id);
    await lookupRepo.markFailed(lookup.id, "Blurry");
    const before = await snapshot();
    vi.spyOn(PendingLookupRepository.prototype, "retry").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderLiveTrip();

    await user.click(await screen.findByRole("button", { name: "Retry" }));

    await expectSaidBeside(NOT_SAVED, button("Retry"));
    expect(await snapshot()).toEqual(before);

    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(await lookupRepo.getById(lookup.id)).toMatchObject({ status: "waiting-to-send" });
  });

  it("live trip: Discard on a photo line is refused", async () => {
    const { trip } = await seedTrip();
    await seedPhotoLine(trip.id);
    const before = await snapshot();
    vi.spyOn(PendingLookupRepository.prototype, "discard").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderLiveTrip();

    await user.click(await screen.findByRole("button", { name: "Discard" }));

    await expectSaidBeside(NOT_REMOVED, button("Discard"));
    expect(await snapshot()).toEqual(before);
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  });

  it("live trip: Retry on a line's price photo is refused", async () => {
    const { trip, milk } = await seedTrip();
    await seedFailedPriceLookup(trip.id, milk.id);
    const before = await snapshot();
    vi.spyOn(PendingLookupRepository.prototype, "retry").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderLiveTrip();

    await user.click(await screen.findByRole("button", { name: "Retry" }));

    // the line's row holds the button
    await expectSaidBeside(NOT_SAVED, button("Retry"));
    expect(await snapshot()).toEqual(before);
  });

  it("live trip: Dismiss on a line's price photo is refused", async () => {
    const { trip, milk } = await seedTrip();
    await seedFailedPriceLookup(trip.id, milk.id);
    const before = await snapshot();
    vi.spyOn(PendingLookupRepository.prototype, "discard").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderLiveTrip();

    await user.click(await screen.findByRole("button", { name: "Dismiss" }));

    await expectSaidBeside(NOT_REMOVED, button("Dismiss"));
    expect(await snapshot()).toEqual(before);
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  });

  it("live trip: a photo line's quantity is refused", async () => {
    const { trip } = await seedTrip();
    await seedPhotoLine(trip.id);
    const before = await snapshot();
    vi.spyOn(PendingLookupRepository.prototype, "setQuantity").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderLiveTrip();

    await user.click(await screen.findByRole("button", { name: "Increase quantity" }));

    await expectSaidBeside(NOT_SAVED, button("Increase quantity"));
    expect(screen.getByTestId("pending-quantity")).toHaveTextContent("1");
    expect(await snapshot()).toEqual(before);

    await user.click(screen.getByRole("button", { name: "Increase quantity" }));
    await waitFor(() => expect(screen.getByTestId("pending-quantity")).toHaveTextContent("2"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("live trip: clearing the price flag is refused", async () => {
    const { line } = await seedTrip();
    await tripItemRepo.update(line.id, { priceFlag: "check" });
    const before = await snapshot();
    vi.spyOn(TripItemRepository.prototype, "clearPriceFlag").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderLiveTrip();

    await user.click(await screen.findByRole("button", { name: /Price read by the factory/ }));
    await user.click(screen.getByRole("button", { name: /Price read by the factory/ }));

    await expectSaidBeside(NOT_SAVED, button(/Price read by the factory/));
    expect(await snapshot()).toEqual(before);
  });

  it("live trip: Use estimate is refused", async () => {
    await seedTrip();
    const before = await snapshot();
    vi.spyOn(PendingLookupRepository.prototype, "askForEstimate").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderLiveTrip();

    fireEvent.touchStart(await screen.findByText("Milk"), { touches: [{ clientX: 0, clientY: 0 }] });
    await user.click(await screen.findByRole("button", { name: "Edit Price" }));
    await user.click(screen.getByRole("button", { name: "Use an estimate" }));

    await expectSaidBeside(NOT_SAVED, button("Use an estimate"));
    // the editor is still open, so he can press it again
    expect(screen.getByLabelText("Price")).toBeInTheDocument();
    expect(await snapshot()).toEqual(before);

    await user.click(screen.getByRole("button", { name: "Use an estimate" }));
    await waitFor(() => expect(screen.queryByLabelText("Price")).not.toBeInTheDocument());
    expect(await db.pendingLookups.count()).toBe(1);
  });

  it("Edit trip page: Retry is refused", async () => {
    const { trip } = await seedTrip();
    const lookup = await seedPhotoLine(trip.id);
    await lookupRepo.markFailed(lookup.id, "Blurry");
    await tripRepo.complete(trip.id);
    const before = await snapshot();
    vi.spyOn(PendingLookupRepository.prototype, "retry").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderTripEdit(trip.id);

    await user.click(await screen.findByRole("button", { name: "Retry" }));

    await expectSaidBeside(NOT_SAVED, button("Retry"));
    expect(await snapshot()).toEqual(before);
  });

  it("Edit trip page: Discard is refused", async () => {
    const { trip } = await seedTrip();
    await seedPhotoLine(trip.id);
    await tripRepo.complete(trip.id);
    const before = await snapshot();
    vi.spyOn(PendingLookupRepository.prototype, "discard").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderTripEdit(trip.id);

    await user.click(await screen.findByRole("button", { name: "Discard" }));

    await expectSaidBeside(NOT_REMOVED, button("Discard"));
    expect(await snapshot()).toEqual(before);
  });

  it("item page: Retry is refused", async () => {
    const { trip, milk } = await seedTrip();
    await seedFailedPriceLookup(trip.id, milk.id);
    const before = await snapshot();
    vi.spyOn(PendingLookupRepository.prototype, "retry").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderItem(milk.id);

    await user.click(await screen.findByRole("button", { name: "Retry" }));

    await expectSaidBeside(NOT_SAVED, button("Retry"));
    expect(await snapshot()).toEqual(before);
  });

  it("item page: Dismiss is refused", async () => {
    const { trip, milk } = await seedTrip();
    await seedFailedPriceLookup(trip.id, milk.id);
    const before = await snapshot();
    vi.spyOn(PendingLookupRepository.prototype, "discard").mockRejectedValueOnce(full());
    const user = userEvent.setup();
    renderItem(milk.id);

    await user.click(await screen.findByRole("button", { name: "Dismiss" }));

    await expectSaidBeside(NOT_REMOVED, button("Dismiss"));
    expect(await snapshot()).toEqual(before);
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  });
});
