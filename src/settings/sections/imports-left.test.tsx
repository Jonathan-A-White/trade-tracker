import { screen } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { db } from "@/db/database";
import { holdToRefuse, leaveThenRefuse, renderToLeave, tryAgain } from "@/test/leaving";
import { AiTripSection } from "./ai-trip-section";
import { ItemsTransferSection } from "./items-transfer-section";
import { TripsTransferSection } from "./trips-transfer-section";

// the licence is not under test here
vi.mock("@/factory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/factory")>()),
  useAiAllowed: () => true,
}));

const itemsFile = JSON.stringify({
  type: "items",
  items: [{ id: "a", name: "Bread", barcode: "222", currentPrice: 1, unitType: "each", createdAt: 1, updatedAt: 1 }],
});

const tripsFile = JSON.stringify({
  type: "trips",
  stores: [{ id: "s2", name: "Other Shop", createdAt: 1, updatedAt: 1 }],
  trips: [{ id: "t2", storeId: "s2", status: "completed", startedAt: 1, scannedSubtotal: 0, createdAt: 1, updatedAt: 1 }],
  tripItems: [],
  priceHistory: [],
});

const aiFile = JSON.stringify({
  type: "trip-import",
  store: { name: "Corner Shop" },
  trip: { startedAt: 1 },
  items: [{ name: "Eggs", barcode: "0099", currentPrice: 5.5, unitType: "each" }],
  tripItems: [{ itemIndex: 0, price: 5.5, quantity: 1, onSale: false }],
});

async function choose(user: UserEvent, container: HTMLElement, text: string) {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  await user.upload(input, new File([text], "file.json", { type: "application/json" }));
}

describe("an import under Settings that fails after leaving the page", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fails after leaving: the items import is named, and Try again imports them", async () => {
    const user = userEvent.setup();
    const { container } = renderToLeave(<ItemsTransferSection />);
    await choose(user, container, itemsFile);
    const write = holdToRefuse(db, "transaction");
    await user.click(await screen.findByRole("button", { name: "Import" }));

    const words = "The items were not imported.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(await db.items.count()).toBe(1);
  });

  it("fails after leaving: the trips import is named, and Try again imports them", async () => {
    const user = userEvent.setup();
    const { container } = renderToLeave(<TripsTransferSection />);
    await choose(user, container, tripsFile);
    const write = holdToRefuse(db, "transaction");
    await user.click(await screen.findByRole("button", { name: "Import" }));

    const words = "The trips were not imported.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(await db.trips.count()).toBe(1);
  });

  it("fails after leaving: the AI trip import is named, and Try again imports it", async () => {
    const user = userEvent.setup();
    const { container } = renderToLeave(
      <MemoryRouter>
        <AiTripSection />
      </MemoryRouter>,
    );
    const write = holdToRefuse(db, "transaction");
    await choose(user, container, aiFile);

    const words = "The trip from the AI file was not imported.";
    await leaveThenRefuse(user, write, words);
    await tryAgain(user, words);
    expect(await db.trips.count()).toBe(1);
  });
});
