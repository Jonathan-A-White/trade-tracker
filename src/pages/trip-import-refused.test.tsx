import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import type { ReactElement } from "react";
import ExportPage from "./export-page";
import TripDetailPage from "./trip-detail-page";
import TripHistoryPage from "./trip-history-page";
import { db } from "@/db/database";
import { ItemRepository } from "@/db/repositories/item-repository";
import { TripItemRepository } from "@/db/repositories/trip-item-repository";
import { TripRepository } from "@/db/repositories/trip-repository";
import { AiTripSection } from "@/settings/sections/ai-trip-section";
import { TripsTransferSection } from "@/settings/sections/trips-transfer-section";

// the factory's door and the licence are not under test here
vi.mock("@/hooks/use-receipt-client", () => ({
  useReceiptClient: () => ({ ready: false, door: "no-key", licence: null, unlock: async () => {}, getClient: () => null }),
}));
vi.mock("@/factory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/factory")>()),
  useAiAllowed: () => true,
}));

const ITS_OWN_WORDS = "QuotaExceededError: the disk said no";
const NOT_IMPORTED = "The trip was not imported. Nothing on this phone was changed.";

const aiFile = JSON.stringify({
  type: "trip-import",
  store: { name: "Corner Shop" },
  trip: { startedAt: Date.now() },
  items: [{ name: "Eggs", barcode: "0099", currentPrice: 5.5, unitType: "each" }],
  tripItems: [{ itemIndex: 0, price: 5.5, quantity: 1, onSale: false }],
});

const refusedAiFile = JSON.stringify({
  type: "trip-import",
  store: { name: "Corner Shop" },
  trip: {},
  items: [{ name: "Eggs", barcode: {}, currentPrice: 5.5, unitType: "each" }],
  tripItems: [],
});
const VALIDATORS_LIST = 'Invalid file: items[0] "Eggs": barcode must be text or a whole number';

const tripsFile = JSON.stringify({
  type: "trips",
  stores: [{ id: "s2", name: "Other Shop", createdAt: 1, updatedAt: 1 }],
  trips: [{ id: "t2", storeId: "s2", status: "completed", startedAt: 1, scannedSubtotal: 0, createdAt: 1, updatedAt: 1 }],
  tripItems: [],
  priceHistory: [],
});

async function seedTrip() {
  const now = Date.now();
  await db.stores.put({ id: "s1", name: "Corner Shop", createdAt: now, updatedAt: now });
  const trip = await new TripRepository().create({ storeId: "s1", startedAt: now });
  const milk = await new ItemRepository().create({ barcode: "1", name: "Milk", currentPrice: 3, unitType: "each" });
  await new TripItemRepository().addToTrip({ tripId: trip.id, itemId: milk.id, price: 3, quantity: 1, onSale: false });
  await new TripRepository().complete(trip.id);
  return trip;
}

async function phone() {
  return Promise.all([db.stores, db.items, db.trips, db.tripItems, db.priceHistory].map((t) => t.toArray()));
}

function renderAt(page: ReactElement, path = "/", at = path) {
  return render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path={path} element={page} />
      </Routes>
    </MemoryRouter>,
  );
}

const jsonFile = (text: string) => new File([text], "file.json", { type: "application/json" });

function inputIn(label: string | RegExp) {
  return screen.getByText(label).closest("label")!.querySelector<HTMLInputElement>('input[type="file"]')!;
}

/** The last write of an import fails, so what was written before it must be rolled back. */
function failWrite(table: object, method: string) {
  vi.spyOn(table as Record<string, () => Promise<unknown>>, method).mockRejectedValue(new Error(ITS_OWN_WORDS));
}

async function expectPlainWords(words: string) {
  expect(await screen.findByText(words)).toBeInTheDocument();
  expect(document.body.textContent).not.toContain("disk said no");
  expect(console.error).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("disk said no") }));
}

beforeEach(async () => {
  await Promise.all(db.tables.map((table) => table.clear()));
  localStorage.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

const aiScreens = [
  { where: "Settings", page: () => <AiTripSection />, label: "Import AI Trip JSON" },
  { where: "the Data page", page: () => <ExportPage />, label: "Select an AI-generated trip JSON file" },
  { where: "Trip History", page: () => <TripHistoryPage />, label: "Import Trip from AI" },
];

describe("import refused in plain words", () => {
  it.each(aiScreens)("$where: import refused in plain words, nothing changed", async ({ page, label }) => {
    await seedTrip();
    const before = await phone();
    const user = userEvent.setup();
    renderAt(page());
    failWrite(db.priceHistory, "bulkPut");

    await user.upload(inputIn(label), jsonFile(aiFile));

    await expectPlainWords(NOT_IMPORTED);
    expect(await phone()).toEqual(before);
  });

  it("the trips file in Settings: import refused in plain words, nothing changed", async () => {
    await seedTrip();
    const before = await phone();
    const user = userEvent.setup();
    renderAt(<TripsTransferSection />);
    failWrite(db.trips, "add");

    await user.upload(inputIn("Import Trips"), jsonFile(tripsFile));
    await user.click(await screen.findByRole("button", { name: "Import" }));

    await expectPlainWords("The trips were not imported. Nothing on this phone was changed.");
    expect(await phone()).toEqual(before);
  });

  it("Trip details, Import from AI: import refused in plain words, nothing changed", async () => {
    const trip = await seedTrip();
    const before = await phone();
    const user = userEvent.setup();
    renderAt(<TripDetailPage />, "/trips/:id", `/trips/${trip.id}`);
    await screen.findByText("Milk");
    failWrite(db.priceHistory, "bulkPut");

    await user.upload(inputIn("Import from AI"), jsonFile(aiFile));
    await user.click(await screen.findByRole("button", { name: "Replace" }));

    await expectPlainWords(NOT_IMPORTED);
    expect(await phone()).toEqual(before);
  });

  it("Trip details, Undo: import refused in plain words for the put back, nothing changed, and a second Undo clears it", async () => {
    const trip = await seedTrip();
    const user = userEvent.setup();
    renderAt(<TripDetailPage />, "/trips/:id", `/trips/${trip.id}`);
    await screen.findByText("Milk");
    await user.upload(inputIn("Import from AI"), jsonFile(aiFile));
    await user.click(await screen.findByRole("button", { name: "Replace" }));
    const undo = await screen.findByRole("button", { name: "Undo" });
    const imported = await phone();
    failWrite(db.priceHistory, "bulkPut");

    await user.click(undo);

    const words = "The trip was not put back as it was. Nothing on this phone was changed.";
    await expectPlainWords(words);
    expect(await phone()).toEqual(imported);

    vi.mocked(db.priceHistory.bulkPut).mockRestore();
    await user.click(screen.getByRole("button", { name: "Undo" }));

    expect(await screen.findByText("Trip put back as it was.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(words)).not.toBeInTheDocument());
  });
});

describe("a file the validator refuses still shows the validator's own list", () => {
  it.each(aiScreens)("$where", async ({ page, label }) => {
    const user = userEvent.setup();
    renderAt(page());

    await user.upload(inputIn(label), jsonFile(refusedAiFile));

    expect(await screen.findByText(VALIDATORS_LIST)).toBeInTheDocument();
  });

  it("Trip details", async () => {
    const trip = await seedTrip();
    const user = userEvent.setup();
    renderAt(<TripDetailPage />, "/trips/:id", `/trips/${trip.id}`);
    await screen.findByText("Milk");

    await user.upload(inputIn("Import from AI"), jsonFile(refusedAiFile));

    expect(await screen.findByText(VALIDATORS_LIST)).toBeInTheDocument();
  });

  it("the trips file in Settings", async () => {
    const user = userEvent.setup();
    renderAt(<TripsTransferSection />);

    await user.upload(inputIn("Import Trips"), jsonFile(JSON.stringify({ type: "items" })));

    expect(await screen.findByText(/^Invalid file: File type must be "trips"/)).toBeInTheDocument();
  });
});
