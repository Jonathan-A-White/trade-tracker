import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { db } from "@/db/database";
import { TripsTransferSection } from "./trips-transfer-section";

const bread = { id: "a", name: "Bread", barcode: "222", currentPrice: 1, unitType: "each", createdAt: 1, updatedAt: 1 };
const line = (id: string) => ({
  id, tripId: "t", itemId: "a", price: 2, quantity: 1, lineTotal: 2, onSale: false, addedAt: 1,
});

const file = (...lineIds: string[]) =>
  JSON.stringify({
    type: "trips",
    stores: [],
    items: [bread],
    trips: [],
    tripItems: lineIds.map(line),
    priceHistory: [],
  });

async function chooseFile(contents: string) {
  const user = userEvent.setup();
  const { container } = render(<TripsTransferSection />);
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  await user.upload(input, new File([contents], "trips.json"));
  return user;
}

async function importFile(contents: string) {
  const user = await chooseFile(contents);
  await user.click(await screen.findByRole("button", { name: "Import" }));
}

describe("trips import", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
  });

  it("says a trips import can add items, and overwrites nothing", async () => {
    await chooseFile(file("one"));

    expect(
      screen.getByText(/Importing adds the trips, stores and items this phone lacks, and overwrites nothing you already have\./),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("Trips, stores and items this phone lacks will be added, and nothing you already have will be overwritten."),
    ).toBeInTheDocument();
  });

  it("says one line got its item back", async () => {
    await db.tripItems.add(line("one"));

    await importFile(file("one"));

    expect(await screen.findByText("1 line already on this phone got its item back.")).toBeInTheDocument();
  });

  it("says how many lines got their item back", async () => {
    await db.tripItems.bulkAdd([line("one"), line("two")]);

    await importFile(file("one", "two"));

    expect(await screen.findByText("2 lines already on this phone got their item back.")).toBeInTheDocument();
  });

  it("says nothing of mended lines when there were none", async () => {
    await importFile(file("one"));

    expect(await screen.findByText(/Added 0 trips\./)).toBeInTheDocument();
    expect(screen.queryByText(/item back/)).not.toBeInTheDocument();
  });
});
