import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import type { ReactElement } from "react";
import { ItemDetailPage } from "./item-detail-page";
import { NewItemPage } from "./new-item-page";
import { db } from "@/db/database";
import { ItemRepository } from "@/db/repositories/item-repository";
import { ItemCard } from "@/components/data-display/item-card";
import { exportItemsAsCsv } from "@/services/csv-export-service";

const itemRepo = new ItemRepository();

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

async function saveNewItem(name: string) {
  const user = userEvent.setup();
  const page = renderAt("/items/new", "/items/new", <NewItemPage />);
  await user.type(screen.getByLabelText("Name"), name);
  await user.click(screen.getByRole("button", { name: "Save" }));
  // the page leaves once the item is kept
  expect(await screen.findByTestId("left")).toBeInTheDocument();
  page.unmount();
}

async function openEdit(id: string) {
  const user = userEvent.setup();
  renderAt(`/items/${id}`, "/items/:id", <ItemDetailPage />);
  await user.click(await screen.findByRole("button", { name: "Edit" }));
  return { user, barcode: screen.getByLabelText("Barcode or PLU Code") };
}

const saved = async () => {
  await waitFor(() => expect(screen.queryByRole("button", { name: "Update" })).not.toBeInTheDocument());
};

beforeEach(async () => {
  // the db singleton outlives the per-test IDBFactory, so start each test empty
  await Promise.all(db.tables.map((table) => table.clear()));
  vi.spyOn(console, "error").mockImplementation(() => {});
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

describe("second item with no barcode", () => {
  it("New Item keeps both, each under its own made-up barcode", async () => {
    await saveNewItem("Loose Apples");
    await saveNewItem("Loose Pears");

    const items = await db.items.toArray();
    expect(items.map((item) => item.name).sort()).toEqual(["Loose Apples", "Loose Pears"]);
    for (const item of items) expect(item.barcode).toMatch(/^manual-./);
    expect(new Set(items.map((item) => item.barcode)).size).toBe(2);
  });

  it("Edit keeps an item whose barcode box he cleared while another has none", async () => {
    await itemRepo.create({ barcode: "", name: "Loose Apples", currentPrice: 1, unitType: "each" });
    const eggs = await itemRepo.create({ barcode: "222", name: "Eggs", currentPrice: 4, unitType: "each" });

    const { user, barcode } = await openEdit(eggs.id);
    await user.clear(barcode);
    await user.click(screen.getByRole("button", { name: "Update" }));

    await saved();
    expect((await db.items.get(eggs.id))?.barcode).toMatch(/^manual-./);
    expect(screen.queryByText(/manual-/)).not.toBeInTheDocument();
  });

  it("Edit shows an empty box for a made-up barcode and keeps it when saved untouched", async () => {
    const apples = await itemRepo.create({ barcode: "", name: "Loose Apples", currentPrice: 1, unitType: "each" });

    const { user, barcode } = await openEdit(apples.id);
    expect(barcode).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "Update" }));

    await saved();
    expect(apples.barcode).toMatch(/^manual-./);
    expect((await db.items.get(apples.id))?.barcode).toBe(apples.barcode);
  });

  it("never shows him the made-up number on the item, its card or the CSV", async () => {
    const apples = await itemRepo.create({ barcode: "", name: "Loose Apples", currentPrice: 1, unitType: "each" });

    renderAt(`/items/${apples.id}`, "/items/:id", <ItemDetailPage />);
    expect(await screen.findByText("None")).toBeInTheDocument();
    render(<ItemCard item={apples} />);

    expect(screen.queryByText(/manual-/)).not.toBeInTheDocument();
    expect(await exportItemsAsCsv()).not.toContain("manual-");
  });
});
