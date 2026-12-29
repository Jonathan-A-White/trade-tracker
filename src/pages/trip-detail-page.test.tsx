import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import TripDetailPage from "./trip-detail-page";
import { db } from "@/db/database";
import { ItemRepository } from "@/db/repositories/item-repository";
import { TripItemRepository } from "@/db/repositories/trip-item-repository";
import { TripRepository } from "@/db/repositories/trip-repository";

// the factory's door is not under test here
vi.mock("@/hooks/use-receipt-client", () => ({
  useReceiptClient: () => ({ ready: false, door: "no-key", licence: null, unlock: async () => {}, getClient: () => null }),
}));

const itemRepo = new ItemRepository();
const tripRepo = new TripRepository();
const tripItemRepo = new TripItemRepository();

async function seedTrip() {
  const now = Date.now();
  await db.stores.put({ id: "s1", name: "Trader Joe's", createdAt: now, updatedAt: now });
  const trip = await tripRepo.create({ storeId: "s1", startedAt: now });
  const item = await itemRepo.create({ barcode: "0001", name: "Milk", currentPrice: 3.99, unitType: "each" });
  await tripItemRepo.addToTrip({ tripId: trip.id, itemId: item.id, price: 3.99, quantity: 1, onSale: false });
  await tripRepo.complete(trip.id);
  return trip;
}

const aiFile = JSON.stringify({
  type: "trip-import",
  store: { name: "Trader Joe's" },
  trip: { startedAt: Date.now() },
  items: [{ name: "Eggs", barcode: "0099", currentPrice: 5.5, unitType: "each" }],
  tripItems: [{ itemIndex: 0, price: 5.5, quantity: 1, onSale: false }],
});

async function renderPage(tripId: string) {
  render(
    <MemoryRouter initialEntries={[`/trips/${tripId}`]}>
      <Routes>
        <Route path="/trips/:id" element={<TripDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByText("Milk");
}

async function pickFile(user: ReturnType<typeof userEvent.setup>) {
  const input = screen.getByText("Import from AI").querySelector("input[type=file]") as HTMLInputElement;
  await user.upload(input, new File([aiFile], "trip.json", { type: "application/json" }));
}

async function tripItemNames(tripId: string) {
  const lines = await db.tripItems.where("tripId").equals(tripId).toArray();
  return (await Promise.all(lines.map((l) => db.items.get(l.itemId)))).map((i) => i?.name).sort();
}

describe("Trip detail: Import from AI", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
  });

  it("asks before replacing the trip's items, and Cancel leaves them unchanged", async () => {
    const trip = await seedTrip();
    const user = userEvent.setup();
    await renderPage(trip.id);

    await pickFile(user);

    expect(await screen.findByRole("heading", { name: "Replace this trip's items?" })).toBeInTheDocument();
    expect(await tripItemNames(trip.id)).toEqual(["Milk"]);

    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("heading", { name: "Replace this trip's items?" })).not.toBeInTheDocument();
    expect(await tripItemNames(trip.id)).toEqual(["Milk"]);
    expect(screen.queryByText(/Trip reimported/)).not.toBeInTheDocument();
  });

  it("Replace swaps the trip's items for the file's", async () => {
    const trip = await seedTrip();
    const user = userEvent.setup();
    await renderPage(trip.id);

    await pickFile(user);
    await user.click(await screen.findByRole("button", { name: "Replace" }));

    expect(await screen.findByText(/Trip reimported/)).toBeInTheDocument();
    await waitFor(async () => expect(await tripItemNames(trip.id)).toEqual(["Eggs"]));
  });
});

describe("Trip detail: Undo after Import from AI", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
  });

  async function tripRows(tripId: string) {
    const tripItems = await db.tripItems.where("tripId").equals(tripId).toArray();
    const ids = tripItems.map((t) => t.id);
    return {
      trip: await db.trips.get(tripId),
      tripItems: tripItems.sort((a, b) => a.id.localeCompare(b.id)),
      pendingLookups: (await db.pendingLookups.where("tripId").equals(tripId).toArray()).sort((a, b) => a.id.localeCompare(b.id)),
      priceHistory: (await db.priceHistory.where("tripItemId").anyOf(ids).toArray()).sort((a, b) => a.id.localeCompare(b.id)),
    };
  }

  async function seedWithPending() {
    const trip = await seedTrip();
    const line = (await db.tripItems.where("tripId").equals(trip.id).toArray())[0];
    await db.priceHistory.put({ id: "ph1", itemId: line.itemId, storeId: "s1", tripItemId: line.id, price: 3.99, recordedAt: Date.now() });
    await db.pendingLookups.put({
      id: "pl1",
      barcode: "0555",
      tripId: trip.id,
      itemId: "pending:pl1",
      photos: [],
      status: "waiting-to-send",
      createdAt: Date.now(),
    });
    return trip;
  }

  it("shows Undo beside 'Trip reimported!' and puts the trip back as it was", async () => {
    const trip = await seedWithPending();
    const before = await tripRows(trip.id);
    expect(before.tripItems).toHaveLength(1);
    expect(before.pendingLookups).toHaveLength(1);
    expect(before.priceHistory.length).toBeGreaterThan(0);

    const user = userEvent.setup();
    await renderPage(trip.id);
    await pickFile(user);
    await user.click(await screen.findByRole("button", { name: "Replace" }));
    expect(await screen.findByText(/Trip reimported!/)).toBeInTheDocument();
    await waitFor(async () => expect(await tripItemNames(trip.id)).toEqual(["Eggs"]));

    await user.click(await screen.findByRole("button", { name: "Undo" }));

    expect(await screen.findByText("Trip put back as it was.")).toBeInTheDocument();
    await waitFor(async () => expect(await tripItemNames(trip.id)).toEqual(["Milk"]));
    expect(await tripRows(trip.id)).toEqual(before);
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  });

  it("shows no Undo before a Replace, and none after leaving the page and coming back", async () => {
    const trip = await seedWithPending();
    const user = userEvent.setup();
    await renderPage(trip.id);
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();

    await pickFile(user);
    await user.click(await screen.findByRole("button", { name: "Replace" }));
    expect(await screen.findByRole("button", { name: "Undo" })).toBeInTheDocument();

    cleanup();
    render(
      <MemoryRouter initialEntries={[`/trips/${trip.id}`]}>
        <Routes>
          <Route path="/trips/:id" element={<TripDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText("Eggs");
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Trip reimported/)).not.toBeInTheDocument();
  });

  it("the confirm box no longer says it cannot be undone", async () => {
    const trip = await seedTrip();
    const user = userEvent.setup();
    await renderPage(trip.id);
    await pickFile(user);
    await screen.findByRole("heading", { name: "Replace this trip's items?" });
    expect(screen.queryByText(/cannot be undone/)).not.toBeInTheDocument();
  });
});

describe("Trip detail: Undo after Import from AI puts the matched items back", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
  });

  // Milk is matched by its barcode and priced anew; Butter by name and price, its made-up barcode replaced
  // and its missing category filled in
  const matchingFile = JSON.stringify({
    type: "trip-import",
    store: { name: "Trader Joe's" },
    trip: { startedAt: Date.now() },
    items: [
      { name: "Milk", barcode: "0001", currentPrice: 5.5, unitType: "each" },
      { name: "Butter", barcode: "0077", currentPrice: 2.5, unitType: "each", category: "dairy" },
    ],
    tripItems: [
      { itemIndex: 0, price: 5.5, quantity: 1, onSale: false },
      { itemIndex: 1, price: 2.5, quantity: 1, onSale: false },
    ],
  });

  async function replaceWithMatches() {
    const trip = await seedTrip();
    const milk = (await db.items.where("barcode").equals("0001").first())!;
    await db.items.update(milk.id, { pricedAt: 1000, updatedAt: 2000 });
    const butter = await itemRepo.create({ barcode: "manual-9", name: "Butter", currentPrice: 2.5, unitType: "each" });
    const before = { milk: (await db.items.get(milk.id))!, butter };

    const user = userEvent.setup();
    await renderPage(trip.id);
    const input = screen.getByText("Import from AI").querySelector("input[type=file]") as HTMLInputElement;
    await user.upload(input, new File([matchingFile], "trip.json", { type: "application/json" }));
    await user.click(await screen.findByRole("button", { name: "Replace" }));
    await screen.findByText(/Trip reimported!/);
    expect((await db.items.get(milk.id))?.currentPrice).toBe(5.5);
    expect(await db.items.get(butter.id)).toMatchObject({ barcode: "0077", category: "dairy" });
    return { before, user };
  }

  async function undo(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await screen.findByText("Trip put back as it was.");
  }

  it("gives each matched item its old price and barcode again", async () => {
    const { before, user } = await replaceWithMatches();

    await undo(user);

    expect(await db.items.get(before.milk.id)).toEqual(before.milk);
    expect(await db.items.get(before.butter.id)).toEqual(before.butter);
  });

  it("leaves a matched item that had no category with none", async () => {
    const { before, user } = await replaceWithMatches();

    await undo(user);

    expect((await db.items.get(before.butter.id))?.category).toBeUndefined();
  });

  it("keeps a category chosen between the import and the Undo", async () => {
    const { before, user } = await replaceWithMatches();
    await db.items.update(before.butter.id, { category: "frozen" });

    await undo(user);

    expect((await db.items.get(before.butter.id))?.category).toBe("frozen");
  });

  it("keeps a price given between the import and the Undo, and still puts the barcode back", async () => {
    const { before, user } = await replaceWithMatches();
    await db.items.update(before.milk.id, { currentPrice: 6.25, pricedAt: 3000 });
    await db.items.update(before.butter.id, { currentPrice: 2.75 });

    await undo(user);

    expect(await db.items.get(before.milk.id)).toMatchObject({ currentPrice: 6.25, pricedAt: 3000 });
    expect(await db.items.get(before.butter.id)).toMatchObject({ currentPrice: 2.75, barcode: "manual-9" });
  });
});

describe("Trip detail: identifying an item on an older trip", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
  });

  /** A trip that ended with the item at 3.99; the item is 4.99 now. */
  async function seedOldLine(newer: boolean) {
    const trip = await seedTrip();
    const item = (await db.items.where("barcode").equals("0001").first())!;
    const endedAt = (await db.trips.get(trip.id))!.endedAt!;
    await db.items.update(item.id, { barcode: "manual-1", currentPrice: 4.99 });
    if (newer) {
      await db.priceHistory.add({
        id: "newer",
        itemId: item.id,
        storeId: "s1",
        tripItemId: "other",
        price: 4.99,
        recordedAt: endedAt + 1000,
      });
    }
    return { trip, item };
  }

  async function saveName(tripId: string, itemId: string) {
    const user = userEvent.setup();
    await renderPage(tripId);
    await user.click(screen.getByRole("button", { name: "Milk" }));
    const box = screen.getByLabelText("Name");
    await user.clear(box);
    await user.type(box, "Whole Milk");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(async () => expect((await db.items.get(itemId))?.name).toBe("Whole Milk"));
  }

  it("leaves a newer price alone", async () => {
    const { trip, item } = await seedOldLine(true);

    await saveName(trip.id, item.id);

    expect((await db.items.get(item.id))?.currentPrice).toBe(4.99);
  });

  it("takes the line's price when nothing priced the item since", async () => {
    const { trip, item } = await seedOldLine(false);

    await saveName(trip.id, item.id);

    expect((await db.items.get(item.id))?.currentPrice).toBe(3.99);
  });

  it("a $0.00 line's name is saved and the item's price is left as it was", async () => {
    const { trip, item } = await seedOldLine(false);
    const line = (await db.tripItems.where("tripId").equals(trip.id).first())!;
    await db.tripItems.update(line.id, { price: 0, lineTotal: 0, priceFlag: "add" });

    await saveName(trip.id, item.id);

    expect((await db.items.get(item.id))?.currentPrice).toBe(4.99);
  });
});

describe("Trip detail: a line with no price yet", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
  });

  it("reads 'Not priced yet' with a dash and keeps its deposit, and the priced line and total are as before", async () => {
    const now = Date.now();
    await db.stores.put({ id: "s1", name: "Trader Joe's", createdAt: now, updatedAt: now });
    const trip = await tripRepo.create({ storeId: "s1", startedAt: now });
    const soda = await itemRepo.create({ barcode: "0002", name: "Soda", currentPrice: 0, unitType: "each" });
    const milk = await itemRepo.create({ barcode: "0001", name: "Milk", currentPrice: 3, unitType: "each" });
    await tripItemRepo.addToTrip({ tripId: trip.id, itemId: soda.id, price: 0, quantity: 1, onSale: false, bottleDeposit: 0.1 });
    await tripItemRepo.addToTrip({ tripId: trip.id, itemId: milk.id, price: 3, quantity: 1, onSale: false });
    await tripRepo.complete(trip.id);

    await renderPage(trip.id);
    const rowOf = (name: string) => screen.getByRole("link", { name }).closest("li")!;

    expect(rowOf("Soda")).toHaveTextContent("Not priced yet x1");
    expect(rowOf("Soda")).toHaveTextContent("+DEP $0.10");
    expect(within(rowOf("Soda")).getByText("–")).toBeInTheDocument();
    expect(rowOf("Soda")).not.toHaveTextContent("$0.00");
    expect(rowOf("Soda")).not.toHaveTextContent("each");

    expect(rowOf("Milk")).toHaveTextContent("$3.00 / each x1");
    expect(within(rowOf("Milk")).getByText("$3.00")).toBeInTheDocument();
    expect(screen.getByText("Scanned Subtotal").nextElementSibling).toHaveTextContent("$3.00");
    expect((await db.tripItems.where("tripId").equals(trip.id).toArray()).map((l) => l.price).sort()).toEqual([0, 3]);
  });
});

describe("Trip detail: a row that is not there", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    localStorage.clear();
  });

  const renderAt = (tripId: string) =>
    render(
      <MemoryRouter initialEntries={[`/trips/${tripId}`]}>
        <Routes>
          <Route path="/trips/:id" element={<TripDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );

  it("says a missing trip is not found", async () => {
    renderAt("gone");

    expect(await screen.findByText("Trip not found.")).toBeInTheDocument();
    expect(screen.queryByText("Loading trip...")).not.toBeInTheDocument();
  });

  it("titles a trip whose store is missing 'Unknown Store', not 'Loading...'", async () => {
    const trip = await seedTrip();
    await db.stores.delete("s1");
    renderAt(trip.id);

    expect(await screen.findByRole("heading", { name: "Unknown Store" })).toBeInTheDocument();
    expect(screen.queryByText("Loading...")).not.toBeInTheDocument();
  });
});
