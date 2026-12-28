import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import AddItemPage from "./add-item-page";
import { db } from "@/db/database";
import { ItemRepository } from "@/db/repositories/item-repository";

describe("AddItemPage", () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    await new ItemRepository().create({
      barcode: "111",
      name: "Milk",
      currentPrice: 3,
      unitType: "each",
    });
  });

  it("names the minus and plus buttons as the Quantity group", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/trips/active/add"]}>
        <AddItemPage />
      </MemoryRouter>,
    );
    await user.type(screen.getByPlaceholderText("Search by item name..."), "Mil");
    await user.click(await screen.findByRole("button", { name: /Milk/ }));

    const quantity = screen.getByRole("group", { name: "Quantity" });
    expect(within(quantity).getByRole("button", { name: "-" })).toBeInTheDocument();
    expect(within(quantity).getByRole("button", { name: "+" })).toBeInTheDocument();
  });

  it("says 'Not priced yet' in the list and the quantity prompt for a stored price of 0", async () => {
    await new ItemRepository().create({ barcode: "222", name: "Mint", currentPrice: 0, unitType: "per_lb" });
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/trips/active/add"]}>
        <AddItemPage />
      </MemoryRouter>,
    );
    await user.type(screen.getByPlaceholderText("Search by item name..."), "Mi");

    const mint = await screen.findByRole("button", { name: /Mint/ });
    expect(within(mint).getByText("Not priced yet")).toBeInTheDocument();
    expect(screen.queryByText(/\$0\.00/)).not.toBeInTheDocument();
    expect(within(screen.getByRole("button", { name: /Milk/ })).getByText("$3.00")).toBeInTheDocument();

    await user.click(mint);
    const prompt = screen.getByRole("heading", { name: "Mint" }).parentElement as HTMLElement;
    expect(within(prompt).getByText("Not priced yet")).toBeInTheDocument();
    expect(within(prompt).queryByText(/\$0\.00|\/ lb/)).not.toBeInTheDocument();
  });

  it("reads a priced item's quantity prompt with its price and unit", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/trips/active/add"]}>
        <AddItemPage />
      </MemoryRouter>,
    );
    await user.type(screen.getByPlaceholderText("Search by item name..."), "Mil");
    await user.click(await screen.findByRole("button", { name: /Milk/ }));

    expect(screen.getByText("$3.00 / each")).toBeInTheDocument();
  });
});
