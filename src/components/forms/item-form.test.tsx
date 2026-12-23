import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ItemForm } from "./item-form";

const INITIAL = { name: "Kale", currentPrice: 2.5 };

describe("ItemForm price", () => {
  it("leaves an emptied price box empty and saves no 0 from it", async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<ItemForm initialValues={INITIAL} onSubmit={onSubmit} onCancel={() => {}} />);

    const price = screen.getByLabelText("Price");
    await user.clear(price);
    expect(price).toHaveValue(null);
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("saves a 0 he types", async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<ItemForm initialValues={INITIAL} onSubmit={onSubmit} onCancel={() => {}} />);

    const price = screen.getByLabelText("Price");
    await user.clear(price);
    await user.type(price, "0");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ currentPrice: 0 }));
  });
});
