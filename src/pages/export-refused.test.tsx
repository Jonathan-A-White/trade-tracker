import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import type { ReactElement } from "react";
import ExportPage from "./export-page";
import TripDetailPage from "./trip-detail-page";
import { db } from "@/db/database";
import { ItemRepository } from "@/db/repositories/item-repository";
import { TripItemRepository } from "@/db/repositories/trip-item-repository";
import { TripRepository } from "@/db/repositories/trip-repository";
import { downloadAsFile } from "@/services/export-service";
import { ItemsTransferSection } from "@/settings/sections/items-transfer-section";
import { TripsTransferSection } from "@/settings/sections/trips-transfer-section";

vi.mock("@/services/export-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/export-service")>()),
  downloadAsFile: vi.fn(),
}));

vi.mock("@/hooks/use-receipt-client", () => ({
  useReceiptClient: () => ({ ready: false, door: "no-key", licence: null, unlock: async () => {}, getClient: () => null }),
}));

const NOT_EXPORTED = "Not exported. Please try again.";

/** What the phone's database says when it cannot be read. */
const closed = () => new Error("DatabaseClosedError");

/** Taps `button` while the read is refused: the words show and no file is made. A second tap clears them and makes `files`. */
async function refusedThenExported(button: string, refuseRead: () => void, files: number) {
  const user = userEvent.setup();
  const tap = await screen.findByRole("button", { name: button });
  refuseRead();

  await user.click(tap);
  expect(await screen.findByRole("alert")).toHaveTextContent(NOT_EXPORTED);
  expect(screen.queryByText(/DatabaseClosedError/)).not.toBeInTheDocument();
  expect(downloadAsFile).not.toHaveBeenCalled();

  await user.click(tap);
  await waitFor(() => expect(downloadAsFile).toHaveBeenCalledTimes(files));
  expect(screen.queryByText(NOT_EXPORTED)).not.toBeInTheDocument();
}

const inRouter = (page: ReactElement, at = "/") =>
  render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path={at === "/" ? "/" : "/trips/:id"} element={page} />
      </Routes>
    </MemoryRouter>,
  );

beforeEach(async () => {
  await Promise.all(db.tables.map((table) => table.clear()));
  vi.mocked(downloadAsFile).mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a read the phone refuses is said beside the button", () => {
  it("the backup export is refused", async () => {
    inRouter(<ExportPage />);
    await refusedThenExported("Export Backup (JSON)", () => vi.spyOn(db.items, "toArray").mockRejectedValueOnce(closed()), 1);
  });

  it("the CSV export is refused", async () => {
    inRouter(<ExportPage />);
    await refusedThenExported("Export CSV", () => vi.spyOn(db.items, "toArray").mockRejectedValueOnce(closed()), 2);
  });

  it("the items export is refused", async () => {
    inRouter(<ItemsTransferSection />);
    await refusedThenExported("Export Items", () => vi.spyOn(db.items, "toArray").mockRejectedValueOnce(closed()), 1);
  });

  it("the trips export is refused", async () => {
    inRouter(<TripsTransferSection />);
    await refusedThenExported("Export Trips", () => vi.spyOn(db.trips, "toArray").mockRejectedValueOnce(closed()), 1);
  });

  it("the trip's export is refused", async () => {
    await db.stores.put({ id: "s1", name: "Corner Shop", createdAt: 1, updatedAt: 1 });
    const trip = await new TripRepository().create({ storeId: "s1", startedAt: Date.now() });
    const milk = await new ItemRepository().create({ barcode: "1", name: "Milk", currentPrice: 3, unitType: "each" });
    await new TripItemRepository().addToTrip({ tripId: trip.id, itemId: milk.id, price: 3, quantity: 1, onSale: false });
    await new TripRepository().complete(trip.id);
    inRouter(<TripDetailPage />, `/trips/${trip.id}`);
    await screen.findByText("Milk");

    await refusedThenExported("Export for AI", () => vi.spyOn(db.trips, "get").mockRejectedValueOnce(closed()), 1);
  });
});
