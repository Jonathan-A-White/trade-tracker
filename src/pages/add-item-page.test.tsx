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
});
