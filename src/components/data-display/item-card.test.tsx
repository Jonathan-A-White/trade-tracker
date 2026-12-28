import { render, screen } from "@testing-library/react";
import { ItemCard } from "./item-card";

const milk = { id: "i1", name: "Milk", barcode: "111", currentPrice: 3, unitType: "each" };

describe("ItemCard", () => {
  it("reads a price with its unit", () => {
    render(<ItemCard item={milk} />);
    expect(screen.getByText("$3.00")).toBeInTheDocument();
    expect(screen.getByText("/each")).toBeInTheDocument();
  });

  it("says 'Not priced yet' for a stored price of 0, with no unit", () => {
    render(<ItemCard item={{ ...milk, currentPrice: 0 }} />);
    expect(screen.getByText("Not priced yet")).toBeInTheDocument();
    expect(screen.queryByText(/\$0\.00/)).not.toBeInTheDocument();
    expect(screen.queryByText("/each")).not.toBeInTheDocument();
  });
});
