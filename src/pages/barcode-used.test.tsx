import { Blob } from "node:buffer";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import type { ReactElement } from "react";
import ActiveTripPage from "./active-trip-page";
import AddItemPage from "./add-item-page";
import { ItemDetailPage } from "./item-detail-page";
import { NewItemPage } from "./new-item-page";
import { ItemForm } from "@/components/forms/item-form";
import { db } from "@/db/database";
import { ItemRepository } from "@/db/repositories/item-repository";
import { PendingLookupRepository } from "@/db/repositories/pending-lookup-repository";
import { TripItemRepository } from "@/db/repositories/trip-item-repository";
import { TripRepository } from "@/db/repositories/trip-repository";
import { FormTutorContext } from "@/tutor/tutor-context";
import type { FormTalkAsk } from "@/tutor/form-talk";

const itemRepo = new ItemRepository();
const tripRepo = new TripRepository();
const tripItemRepo = new TripItemRepository();

const TAKEN =
  'Barcode already used by "Milk". Remove it from that item first or enter a different barcode.';

function renderAt(at: string, path: string, page: ReactElement) {
  return render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path={path} element={page} />
        <Route path="*" element={<p data-testid="left" />} />
      </Routes>
    </MemoryRouter>,
  );
}

async function expectNamed() {
  expect(await screen.findByText(TAKEN)).toHaveAttribute("role", "alert");
  expect(screen.queryByText(/not saved/i)).not.toBeInTheDocument();
  expect(screen.queryByTestId("left")).not.toBeInTheDocument();
}

const seedMilk = () =>
  itemRepo.create({ barcode: "111", name: "Milk", currentPrice: 3, unitType: "each" });

async function seedTrip() {
  const now = Date.now();
  await db.stores.put({ id: "s1", name: "Corner Shop", createdAt: now, updatedAt: now });
  return tripRepo.create({ storeId: "s1", startedAt: now });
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
  URL.createObjectURL = vi.fn(() => "blob:thumb");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("barcode already used", () => {
  it("Add Item names the item that has it, and keeps what he typed", async () => {
    await seedMilk();
    await seedTrip();
    const user = userEvent.setup();
    renderAt("/trips/active/add?barcode=111", "/trips/active/add", <AddItemPage />);

    await user.type(screen.getByLabelText("Name"), "Oat Bars");
    await user.click(screen.getByRole("button", { name: "Create & Add" }));

    await expectNamed();
    expect(screen.getByLabelText("Name")).toHaveValue("Oat Bars");
    expect(screen.getByLabelText("Barcode or PLU Code")).toHaveValue("111");
    expect(await db.items.count()).toBe(1);
  });

  it("New Item names the item that has it, and keeps what he typed", async () => {
    await seedMilk();
    const user = userEvent.setup();
    renderAt("/items/new?barcode=111", "/items/new", <NewItemPage />);

    await user.type(screen.getByLabelText("Name"), "Oat Bars");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await expectNamed();
    expect(screen.getByLabelText("Name")).toHaveValue("Oat Bars");
    expect(screen.getByLabelText("Barcode or PLU Code")).toHaveValue("111");
    expect(await db.items.count()).toBe(1);
  });

  it("item edit names the item that has it, and keeps what he typed", async () => {
    await seedMilk();
    const eggs = await itemRepo.create({ barcode: "222", name: "Eggs", currentPrice: 4, unitType: "each" });
    const user = userEvent.setup();
    renderAt(`/items/${eggs.id}`, "/items/:id", <ItemDetailPage />);

    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const barcode = screen.getByLabelText("Barcode or PLU Code");
    await user.clear(barcode);
    await user.type(barcode, "111");
    await user.click(screen.getByRole("button", { name: "Update" }));

    await expectNamed();
    expect(barcode).toHaveValue("111");
    expect((await db.items.get(eggs.id))?.barcode).toBe("222");
  });

  it("Fill by hand takes the item that has it, with no error", async () => {
    const milk = await seedMilk();
    const trip = await seedTrip();
    await new PendingLookupRepository().create({
      barcode: "111",
      tripId: trip.id,
      photos: [new Blob(["photo"], { type: "image/jpeg" }) as unknown as globalThis.Blob],
    });
    const asked = vi.spyOn(ItemRepository.prototype, "holderOfBarcode");
    const user = userEvent.setup();
    renderAt("/trips/active", "/trips/active", <ActiveTripPage />);

    await user.click(await screen.findByRole("button", { name: "Fill by hand" }));
    await user.type(screen.getByLabelText("Name"), "Oat Bars");
    await user.click(screen.getByRole("button", { name: "Save Item" }));

    await waitFor(() => expect(screen.queryByRole("button", { name: "Save Item" })).not.toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(asked).toHaveBeenCalledWith("111");
    expect(await db.items.count()).toBe(1);
    const lines = await tripItemRepo.getByTrip(trip.id);
    expect(lines.map((line) => line.itemId)).toEqual([milk.id]);
  });

  it("the tutor's Send says the same words, not to try again", async () => {
    await seedMilk();
    const ask: FormTalkAsk = async () => ({
      answer: "Ready to send.",
      form_values: [{ field: "name", value: "Oat Bars" }],
    });
    const user = userEvent.setup();
    render(
      <FormTutorContext value={ask}>
        <ItemForm
          initialValues={{ barcode: "111", currentPrice: 2 }}
          onSubmit={async (values) => {
            await itemRepo.create({ ...values, unitType: "each" });
          }}
          onCancel={() => {}}
        />
      </FormTutorContext>,
    );

    await user.click(screen.getByRole("button", { name: "Let the tutor do it" }));
    await user.click(await screen.findByRole("button", { name: "Send" }));

    // once under the form, once in the tutor's own panel
    await waitFor(() => expect(screen.getAllByText(/already used by "Milk"/)).toHaveLength(2));
    expect(screen.queryByText(/not saved/i)).not.toBeInTheDocument();
  });

  it("an item's own barcode is no clash, and an empty barcode is none", async () => {
    const milk = await seedMilk();
    await itemRepo.create({ barcode: "", name: "Loose", currentPrice: 1, unitType: "each" });

    expect(await itemRepo.holderOfBarcode("111")).toMatchObject({ id: milk.id });
    expect(await itemRepo.holderOfBarcode("111", milk.id)).toBeUndefined();
    expect(await itemRepo.holderOfBarcode("")).toBeUndefined();
    await itemRepo.update(milk.id, { barcode: "111", name: "Milk 2%" });
    expect(await db.items.get(milk.id)).toMatchObject({ name: "Milk 2%" });
  });
});
