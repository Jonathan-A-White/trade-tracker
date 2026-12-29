import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TripItemRow } from "./trip-item-row";

const line = { id: "l1", price: 0, quantity: 1, lineTotal: 0, onSale: false };

describe("TripItemRow: a line with no price yet", () => {
  it("reads 'Not priced yet' with its quantity and a dash for its total, not $0.00 each", () => {
    const { container } = render(<TripItemRow tripItem={line} itemName="Milk" unitType="each" />);

    expect(screen.getByText("Not priced yet x1")).toBeInTheDocument();
    expect(screen.getByText("–")).toBeInTheDocument();
    expect(container).not.toHaveTextContent("$0.00");
    expect(container).not.toHaveTextContent("each");
  });

  it("says the same of a weighed line, with its weight and no unit", () => {
    const { container } = render(
      <TripItemRow tripItem={{ ...line, weightLbs: 1.5 }} itemName="Apples" unitType="per_lb" />,
    );

    expect(screen.getByText("Not priced yet 1.50 lbs")).toBeInTheDocument();
    expect(container).not.toHaveTextContent("per_lb");
  });

  it("still shows SALE and its badge", () => {
    render(<TripItemRow tripItem={{ ...line, onSale: true, priceFlag: "add" }} itemName="Milk" unitType="each" />);

    expect(screen.getByText("SALE")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add price" })).toBeInTheDocument();
  });

  it("can still be pressed and held to edit the price", async () => {
    const onEditPrice = vi.fn();
    const user = userEvent.setup();
    render(<TripItemRow tripItem={line} itemName="Milk" unitType="each" editable onEditPrice={onEditPrice} />);

    fireEvent.touchStart(screen.getByText("Milk"), { touches: [{ clientX: 0, clientY: 0 }] });
    await user.click(await screen.findByRole("button", { name: "Edit Price" }));

    expect(onEditPrice).toHaveBeenCalledWith("l1");
  });

  it("shows a priced line's amount, unit and total as before", () => {
    render(
      <TripItemRow tripItem={{ ...line, price: 3, quantity: 2, lineTotal: 6 }} itemName="Milk" unitType="each" />,
    );

    expect(screen.getByText("$3.00 / each x2")).toBeInTheDocument();
    expect(screen.getByText("$6.00")).toBeInTheDocument();
  });
});
