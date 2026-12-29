import { Blob } from "node:buffer";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation, useRoutes } from "react-router";
import { ItemDetailPage } from "./item-detail-page";
import { ActiveTripProvider } from "@/contexts/active-trip-context";
import { FactoryProvider } from "@/contexts/factory-context";
import { ThemeProvider } from "@/contexts/theme-context";
import { ToastProvider } from "@/contexts/toast-context";
import { appRoutes } from "@/routes";
import { db } from "@/db/database";
import { ItemRepository } from "@/db/repositories/item-repository";
import { PendingLookupRepository } from "@/db/repositories/pending-lookup-repository";
import { TripRepository } from "@/db/repositories/trip-repository";
import { TripItemRepository } from "@/db/repositories/trip-item-repository";
import { applyReceiptAnswer } from "@/services/receipt-reconcile";
import { exportAllData, exportItemsData } from "@/services/export-service";
import { importAllData, importItemsData } from "@/services/import-service";
import type * as PriceChartModule from "@/components/data-display/price-chart";

// jsdom gives the chart no size, so it draws no points: the points the page hands it are listed beside it
vi.mock("@/components/data-display/price-chart", async (importOriginal) => {
  const { PriceChart } = await importOriginal<typeof PriceChartModule>();
  return {
    PriceChart: (props: Parameters<typeof PriceChart>[0]) => (
      <>
        <ul data-testid="chart-points">
          {props.data.map((point, i) => (
            <li key={i}>{`$${point.price.toFixed(2)}`}</li>
          ))}
        </ul>
        <PriceChart {...props} />
      </>
    ),
  };
});

const itemRepo = new ItemRepository();
const lookups = new PendingLookupRepository();
const tripRepo = new TripRepository();

function Where() {
  const loc = useLocation();
  return <p data-testid="where">{loc.pathname + loc.search}</p>;
}

function AppRoutes() {
  return useRoutes(appRoutes);
}

function renderPage(id: string) {
  return render(
    <MemoryRouter initialEntries={[`/items/${id}`]}>
      <ThemeProvider>
        <Routes>
          <Route path="/items/:id" element={<ItemDetailPage />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </ThemeProvider>
    </MemoryRouter>,
  );
}

async function seedItem() {
  return itemRepo.create({ barcode: "111", name: "Milk", currentPrice: 3, unitType: "each" });
}

async function startTrip() {
  const now = Date.now();
  await db.stores.put({ id: "s1", name: "Corner Shop", createdAt: now, updatedAt: now });
  return tripRepo.create({ storeId: "s1", startedAt: now });
}

describe("ItemDetailPage Photo price", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
    localStorage.setItem("tradetracker-theme", "light");
  });

  it("offers no Photo price without an active trip", async () => {
    const milk = await seedItem();
    renderPage(milk.id);
    expect(await screen.findByText("Barcode")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Photo price" })).not.toBeInTheDocument();
  });

  it("Photo price opens the tag-only capture screen and comes back to the item", async () => {
    const milk = await seedItem();
    await startTrip();
    const user = userEvent.setup();
    renderPage(milk.id);

    await user.click(await screen.findByRole("button", { name: "Photo price" }));

    await waitFor(() => {
      const where = screen.getByTestId("where").textContent ?? "";
      expect(where).toContain("/trips/active/photo?barcode=111&mode=price-only&itemId=" + milk.id);
      expect(where).toContain("from=" + encodeURIComponent(`/items/${milk.id}`));
    });
  });

  it("shows 'Sending to the factory' while the price lookup is out, and hides the button", async () => {
    const milk = await seedItem();
    const trip = await startTrip();
    await lookups.create({
      barcode: "111",
      tripId: trip.id,
      photos: [new Blob(["tag"], { type: "image/jpeg" }) as unknown as globalThis.Blob],
      mode: "price-only",
      itemId: milk.id,
    });
    renderPage(milk.id);

    expect(await screen.findByText("Sending to the factory")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Photo price" })).not.toBeInTheDocument();
  });

  it("says 'No price found on that photo' and offers Retake price photo when the tag gave no price", async () => {
    const milk = await seedItem();
    const trip = await startTrip();
    const lookup = await lookups.create({
      barcode: "111",
      tripId: trip.id,
      photos: [new Blob(["tag"], { type: "image/jpeg" }) as unknown as globalThis.Blob],
      mode: "price-only",
      itemId: milk.id,
    });
    await lookups.applyAnswer(lookup.id, {
      name: "x",
      category: "other",
      unitType: "each",
      price: null,
      confidence: "low",
    });
    renderPage(milk.id);

    expect(await screen.findByText("No price found on that photo")).toBeInTheDocument();
    expect(screen.getByText("$3.00")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retake price photo" })).toBeInTheDocument();
  });

  it("Dismiss offers Undo, which puts the failed price photo back", async () => {
    const milk = await seedItem();
    const trip = await startTrip();
    const photo = new Blob(["tag"], { type: "image/jpeg" }) as unknown as globalThis.Blob;
    const lookup = await lookups.create({
      barcode: "111",
      tripId: trip.id,
      mode: "price-only",
      itemId: milk.id,
      photos: [photo],
    });
    await lookups.markFailed(lookup.id, "no luck");
    const user = userEvent.setup();
    renderPage(milk.id);

    await user.click(await screen.findByRole("button", { name: "Dismiss" }));
    expect(await screen.findByText("Dismissed the price photo.")).toBeInTheDocument();
    expect(await lookups.getById(lookup.id)).toBeUndefined();

    await user.click(screen.getByRole("button", { name: "Undo" }));

    expect(await screen.findByRole("button", { name: "Dismiss" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    const back = await lookups.getById(lookup.id);
    expect(back?.photos).toHaveLength(1);
    expect(back?.status).toBe("failed");
  });
});

describe("ItemDetailPage a typed price", () => {
  const DAY = 24 * 60 * 60_000;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
    localStorage.setItem("tradetracker-theme", "light");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Milk at 3.00 on a trip that ended a week ago. */
  async function shopped() {
    const today = Date.now();
    vi.setSystemTime(today - 7 * DAY);
    const trip = await startTrip();
    const milk = await seedItem();
    const line = await new TripItemRepository().addToTrip({
      tripId: trip.id,
      itemId: milk.id,
      price: 3,
      quantity: 1,
      onSale: false,
    });
    await tripRepo.complete(trip.id);
    vi.setSystemTime(today);
    return { trip, milk, line };
  }

  async function edit(id: string, label: string, value: string) {
    const user = userEvent.setup();
    const { unmount } = renderPage(id);
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const box = screen.getByLabelText(label);
    await user.clear(box);
    await user.type(box, value);
    await user.click(screen.getByRole("button", { name: "Update" }));
    await screen.findByRole("button", { name: "Edit" });
    unmount();
  }

  async function receipt(tripId: string, lineId: string, price: number) {
    await applyReceiptAnswer(tripId, {
      store: "Corner Shop",
      date: null,
      subtotal: null,
      tax: null,
      total: null,
      unreadable: null,
      lines: [{ text: "MILK", price, quantity: 1, weightLbs: null, tripItemId: lineId, confidence: "high" }],
    });
  }

  it("is kept when an older trip's receipt line is matched, and goes out in an export", async () => {
    const { trip, milk, line } = await shopped();
    await edit(milk.id, "Price", "4.5");

    await receipt(trip.id, line.id, 3.29);

    expect((await db.items.get(milk.id))?.currentPrice).toBe(4.5);
    expect((await db.items.get(milk.id))?.pricedAt).toBe(Date.now());

    const file = await exportItemsData();
    await db.items.clear();
    await importItemsData(file);
    expect((await db.items.get(milk.id))?.pricedAt).toBe(Date.now());

    const all = await exportAllData();
    await db.items.clear();
    await importAllData(all);
    expect((await db.items.get(milk.id))?.pricedAt).toBe(Date.now());
  });

  it("is not noted by a new name alone, so the receipt's price is taken", async () => {
    const { trip, milk, line } = await shopped();
    await edit(milk.id, "Name", "Whole Milk");

    await receipt(trip.id, line.id, 3.29);

    expect((await db.items.get(milk.id))?.currentPrice).toBe(3.29);
    expect((await db.items.get(milk.id))?.pricedAt).toBeUndefined();
  });

  it("an items file from before the field imports", async () => {
    const milk = await seedItem();
    const file = await exportItemsData();
    expect(file).not.toContain("pricedAt");
    await db.items.clear();

    expect((await importItemsData(file)).added).toBe(1);
    expect((await db.items.get(milk.id))?.currentPrice).toBe(3);
  });
});

describe("ItemDetailPage a stored price of 0", () => {
  const DAY = 24 * 60 * 60_000;

  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
    localStorage.setItem("tradetracker-theme", "light");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Milk with these entries, oldest first: what an old import wrote is a row like any other. */
  async function withHistory(prices: { price: number; storeId: string }[]) {
    const now = Date.now();
    await db.stores.bulkPut([
      { id: "s1", name: "Corner Shop", createdAt: now, updatedAt: now },
      { id: "s2", name: "Old Market", createdAt: now, updatedAt: now },
    ]);
    const milk = await seedItem();
    await db.priceHistory.bulkPut(
      prices.map(({ price, storeId }, i) => ({
        id: `p${i}`,
        itemId: milk.id,
        storeId,
        tripItemId: `line${i}`,
        price,
        recordedAt: now - (prices.length - i) * DAY,
      })),
    );
    return milk;
  }

  it("leaves it out of the chart, the store filter and Price History", async () => {
    const milk = await withHistory([
      { price: 4, storeId: "s1" },
      { price: 0, storeId: "s2" },
    ]);
    renderPage(milk.id);

    expect(await screen.findByRole("option", { name: "Corner Shop" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Old Market" })).not.toBeInTheDocument();
    expect(within(screen.getByTestId("chart-points")).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "$4.00",
    ]);
    expect(screen.queryByText("$0.00")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "View Full Price History Report" })).toBeInTheDocument();

    // the row itself stays as it was stored
    expect((await db.priceHistory.get("p1"))?.price).toBe(0);
    expect(await db.priceHistory.count()).toBe(2);
  });

  it("shows no Price History section when that is the only entry", async () => {
    const milk = await withHistory([{ price: 0, storeId: "s1" }]);
    renderPage(milk.id);

    expect(await screen.findByText("Barcode")).toBeInTheDocument();
    // the same read as the page's, asked after it: it answers after the page's own has
    await act(async () => {
      await db.priceHistory.where("itemId").equals(milk.id).sortBy("recordedAt");
    });
    expect(screen.queryByRole("heading", { name: "Price History" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "View Full Price History Report" })).not.toBeInTheDocument();
    expect((await db.priceHistory.get("p0"))?.price).toBe(0);
  });

  it("says 'Not priced yet' at the top when the item's current price is that 0, and Edit still holds it", async () => {
    const milk = await itemRepo.create({ barcode: "111", name: "Milk", currentPrice: 0, unitType: "each" });
    const user = userEvent.setup();
    renderPage(milk.id);

    expect(await screen.findByText("Not priced yet")).toBeInTheDocument();
    expect(screen.queryByText(/\$0\.00/)).not.toBeInTheDocument();
    expect(screen.queryByText("/ea")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByLabelText("Price")).toHaveValue(0);
    expect((await db.items.get(milk.id))?.currentPrice).toBe(0);
  });
});

describe("ItemDetailPage View Full Price History Report", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
    localStorage.setItem("tradetracker-theme", "light");
  });

  async function withOnePrice() {
    const now = Date.now();
    await db.stores.put({ id: "s1", name: "Corner Shop", createdAt: now, updatedAt: now });
    const milk = await seedItem();
    await db.priceHistory.put({ id: "p0", itemId: milk.id, storeId: "s1", tripItemId: "line0", price: 4, recordedAt: now });
    return milk;
  }

  it("opens the item's price report", async () => {
    const milk = await withOnePrice();
    const user = userEvent.setup();
    renderPage(milk.id);

    await user.click(await screen.findByRole("button", { name: "View Full Price History Report" }));

    expect(screen.getByTestId("where")).toHaveTextContent(`/reports/price/${milk.id}`);
  });

  it("lands on the price report in the app's own routes, not the not-found page", async () => {
    const milk = await withOnePrice();
    const user = userEvent.setup();
    render(
      <ThemeProvider>
        <ActiveTripProvider>
          <ToastProvider>
            <FactoryProvider checkLicence={async () => ({ state: "none", checkedAt: "x" })}>
              <MemoryRouter initialEntries={[`/items/${milk.id}`]}>
                <AppRoutes />
              </MemoryRouter>
            </FactoryProvider>
          </ToastProvider>
        </ActiveTripProvider>
      </ThemeProvider>,
    );

    await user.click(await screen.findByRole("button", { name: "View Full Price History Report" }));

    expect(await screen.findByRole("heading", { name: "All Price Records" })).toBeInTheDocument();
    expect(screen.queryByText("This page doesn't exist.")).not.toBeInTheDocument();
  });
});

describe("ItemDetailPage with no such item", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
    localStorage.setItem("tradetracker-theme", "light");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("says a missing item is not found", async () => {
    renderPage("gone");

    expect(await screen.findByText("Item not found.")).toBeInTheDocument();
    expect(screen.queryByText("Loading...")).not.toBeInTheDocument();
  });

  it("says Loading..., and nothing about not found, while the item is being read", async () => {
    let answer: (row: undefined) => void = () => {};
    const get = vi.spyOn(db.items, "get").mockImplementation((() => new Promise<undefined>((resolve) => { answer = resolve; })) as never);
    renderPage("gone");
    await waitFor(() => expect(get).toHaveBeenCalled());

    expect(screen.getByText("Loading...")).toBeInTheDocument();
    expect(screen.queryByText("Item not found.")).not.toBeInTheDocument();

    act(() => answer(undefined));
    expect(await screen.findByText("Item not found.")).toBeInTheDocument();
  });
});
