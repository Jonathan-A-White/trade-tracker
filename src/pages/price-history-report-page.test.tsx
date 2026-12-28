import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import PriceHistoryReportPage from "./price-history-report-page";
import { ThemeProvider } from "@/contexts/theme-context";
import { db } from "@/db/database";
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

const DAY = 24 * 60 * 60_000;

async function seed(prices: { price: number; storeId?: string }[]) {
  const now = Date.now();
  await db.stores.bulkPut([
    { id: "s1", name: "Corner Shop", createdAt: now, updatedAt: now },
    { id: "s2", name: "Old Market", createdAt: now, updatedAt: now },
  ]);
  await db.items.put({
    id: "milk",
    barcode: "111",
    name: "Milk",
    currentPrice: 4,
    unitType: "each",
    createdAt: now,
    updatedAt: now,
  });
  // newest last, as they are paid; what an old import wrote is a row like any other
  await db.priceHistory.bulkPut(
    prices.map(({ price, storeId = "s1" }, i) => ({
      id: `p${i}`,
      itemId: "milk",
      storeId,
      tripItemId: `line${i}`,
      price,
      recordedAt: now - (prices.length - i) * DAY,
    })),
  );
}

function renderReport() {
  return render(
    <MemoryRouter initialEntries={["/reports/price/milk"]}>
      <ThemeProvider>
        <Routes>
          <Route path="/reports/price/:itemId" element={<PriceHistoryReportPage />} />
        </Routes>
      </ThemeProvider>
    </MemoryRouter>,
  );
}

function stat(label: string) {
  return screen.getByText(label).parentElement!.parentElement!;
}

describe("PriceHistoryReportPage a stored price of 0", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
    localStorage.setItem("tradetracker-theme", "light");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is no price: the stats, the chart, the records and the store filter leave it out", async () => {
    // the 0 is the newest entry, and the only one at Old Market
    await seed([{ price: 4 }, { price: 0, storeId: "s2" }]);
    renderReport();

    const table = await screen.findByRole("table");
    expect(await within(table).findByText("Corner Shop")).toBeInTheDocument();
    expect(stat("Lowest")).toHaveTextContent("$4.00");
    expect(stat("Highest")).toHaveTextContent("$4.00");
    expect(stat("Average")).toHaveTextContent("$4.00");
    expect(stat("Current")).toHaveTextContent("$4.00");
    expect(within(screen.getByTestId("chart-points")).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "$4.00",
    ]);
    expect(within(table).queryByText("$0.00")).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Old Market" })).not.toBeInTheDocument();

    // the row itself stays as it was stored
    expect((await db.priceHistory.get("p1"))?.price).toBe(0);
    expect(await db.priceHistory.count()).toBe(2);
  });

  it("is all there is: the report reads as one of an item with no history", async () => {
    await seed([{ price: 0 }]);
    renderReport();

    expect(await screen.findByText("Milk")).toBeInTheDocument();
    // the same read as the page's, asked after it: it answers after the page's own has
    await act(async () => {
      await db.priceHistory.where("itemId").equals("milk").sortBy("recordedAt");
    });
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.getByText("No price records found")).toBeInTheDocument();
    expect(screen.getByText("No price data available")).toBeInTheDocument();
    expect(within(screen.getByTestId("chart-points")).queryAllByRole("listitem")).toHaveLength(0);
    expect(screen.queryByRole("option", { name: "Corner Shop" })).not.toBeInTheDocument();

    expect((await db.priceHistory.get("p0"))?.price).toBe(0);
  });
});

describe("PriceHistoryReportPage with nothing to reckon from", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
    localStorage.setItem("tradetracker-theme", "light");
  });

  function expectNoStats() {
    for (const label of ["Lowest", "Highest", "Average", "Current"]) {
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    }
    expect(document.body).not.toHaveTextContent("$0.00");
    expect(screen.getByText("No price records found")).toBeInTheDocument();
  }

  it.each([
    ["none at all", []],
    ["only a stored 0", [{ price: 0 }]],
  ])("leaves the four cards out of an item with no priced history: %s", async (_name, prices) => {
    await seed(prices);
    renderReport();

    expect(await screen.findByText("Milk")).toBeInTheDocument();
    // the same read as the page's, asked after it: it answers after the page's own has
    await act(async () => {
      await db.priceHistory.where("itemId").equals("milk").sortBy("recordedAt");
    });
    expectNoStats();
  });

  // the filter only offers stores with entries, so it is left with none when the chosen store's go
  it("leaves them out when the store filter leaves no entry, and brings them back for a store with some", async () => {
    await seed([{ price: 4 }, { price: 6, storeId: "s2" }]);
    renderReport();
    const user = userEvent.setup();

    await screen.findByRole("option", { name: "Old Market" });
    const filter = screen.getByLabelText("Filter by Store");
    await user.selectOptions(filter, "Old Market");
    expect(stat("Current")).toHaveTextContent("$6.00");

    await act(async () => {
      await db.priceHistory.delete("p1");
    });
    await waitFor(() => expect(screen.queryByRole("table")).not.toBeInTheDocument());
    expectNoStats();

    await user.selectOptions(filter, "Corner Shop");
    for (const label of ["Lowest", "Highest", "Average", "Current"]) {
      expect(stat(label)).toHaveTextContent("$4.00");
    }
  });
});
