import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { EditStorePage } from "./edit-store-page";
import { db } from "@/db/database";
import { StoreRepository } from "@/db/repositories/store-repository";
import { TripRepository } from "@/db/repositories/trip-repository";

const tripRepo = new TripRepository();
const ONE_TRIP = "1 trip uses this store, so it cannot be deleted. You can correct its name.";

beforeEach(async () => {
  // the db singleton outlives the per-test IDBFactory, so start each test empty
  await Promise.all(db.tables.map((table) => table.clear()));
  await db.stores.put({ id: "s1", name: "Corner Shop", createdAt: 1, updatedAt: 1 });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const startTrip = () => tripRepo.create({ storeId: "s1", startedAt: Date.now() });

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/stores/s1/edit"]}>
      <Routes>
        <Route path="/stores/:id/edit" element={<EditStorePage />} />
        <Route path="*" element={<p>Left the page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

const noDeleteButton = () => expect(screen.queryByRole("button", { name: "Delete Store" })).not.toBeInTheDocument();

describe("EditStorePage delete", () => {
  it("does not delete a store that trips use: says how many, with no way to delete", async () => {
    for (let n = 0; n < 12; n++) await startTrip();
    renderPage();

    expect(
      await screen.findByText("12 trips use this store, so it cannot be deleted. You can correct its name."),
    ).toBeInTheDocument();
    noDeleteButton();
    expect(await db.stores.get("s1")).toBeDefined();
  });

  it("says '1 trip uses' of one trip", async () => {
    await startTrip();
    renderPage();

    expect(await screen.findByText(ONE_TRIP)).toBeInTheDocument();
    noDeleteButton();
  });

  it("speaks of saved prices when only prices name the store", async () => {
    await db.priceHistory.add({ id: "p1", itemId: "i1", storeId: "s1", tripItemId: "l1", price: 3, recordedAt: 1 });
    renderPage();

    expect(
      await screen.findByText("Saved prices use this store, so it cannot be deleted. You can correct its name."),
    ).toBeInTheDocument();
    noDeleteButton();
  });

  it("deletes a store nothing names, after the question", async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: "Delete Store" }));
    expect(await db.stores.get("s1")).toBeDefined();
    await user.click(screen.getByRole("button", { name: "Delete Store" }));

    expect(await screen.findByText("Left the page")).toBeInTheDocument();
    expect(await db.stores.get("s1")).toBeUndefined();
  });

  it("shows the line in place of the question when a trip is started while it is asked", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Delete Store" }));

    await startTrip();

    expect(await screen.findByText(ONE_TRIP)).toBeInTheDocument();
    noDeleteButton();
    expect(await db.stores.get("s1")).toBeDefined();
  });

  it("stops at the second tap, with the same words, for a trip the page has not seen", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // the page's look stays as it was when drawn, so only the delete itself can see the trip
    vi.spyOn(StoreRepository.prototype, "uses").mockResolvedValue({ trips: 0, prices: 0 });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Delete Store" }));

    await startTrip();
    fireEvent.click(screen.getByRole("button", { name: "Delete Store" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(ONE_TRIP);
    expect(screen.queryByText("Left the page")).not.toBeInTheDocument();
    expect(await db.stores.get("s1")).toBeDefined();
  });
});

describe("EditStorePage with no such store", () => {
  const renderMissing = () =>
    render(
      <MemoryRouter initialEntries={["/stores/gone/edit"]}>
        <Routes>
          <Route path="/stores/:id/edit" element={<EditStorePage />} />
        </Routes>
      </MemoryRouter>,
    );

  it("says a missing store is not found", async () => {
    renderMissing();

    expect(await screen.findByText("Store not found.")).toBeInTheDocument();
    expect(screen.queryByText("Loading...")).not.toBeInTheDocument();
  });

  it("says Loading..., and nothing about not found, while the store is being read", async () => {
    let answer: (row: undefined) => void = () => {};
    const get = vi.spyOn(db.stores, "get").mockImplementation((() => new Promise<undefined>((resolve) => { answer = resolve; })) as never);
    renderMissing();
    await waitFor(() => expect(get).toHaveBeenCalled());

    expect(screen.getByText("Loading...")).toBeInTheDocument();
    expect(screen.queryByText("Store not found.")).not.toBeInTheDocument();

    act(() => answer(undefined));
    expect(await screen.findByText("Store not found.")).toBeInTheDocument();
  });
});
