import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FixUnknownItemModal } from "./fix-unknown-item-modal";
import { ItemForm } from "./item-form";
import { db } from "@/db/database";
import { SAVE_FAILED } from "@/hooks/use-save";

describe("FixUnknownItemModal", () => {
  it("shows an inline error and stays open when the barcode is already used by another item", async () => {
    // Seed a pre-existing item that already owns the barcode the user will try to add.
    await db.items.put({
      id: "other-item",
      name: "Existing Coleslaw",
      barcode: "00558242",
      currentPrice: 1.99,
      unitType: "each",
      createdAt: 0,
      updatedAt: 0,
    });

    const onSave = vi.fn();
    const onCancel = vi.fn();

    render(
      <FixUnknownItemModal
        itemId="target-item"
        currentPrice={2.49}
        existingName="Organic coleslaw mix"
        existingBarcode="manual-abc"
        existingUnitType="each"
        existingCategory="Produce"
        onSave={onSave}
        onCancel={onCancel}
      />,
    );

    const user = userEvent.setup();
    const barcodeInput = screen.getByPlaceholderText(/scan or enter barcode/i);
    await user.type(barcodeInput, "00558242");
    await user.click(screen.getByRole("button", { name: /save/i }));

    // The modal must surface a clear error rather than hanging silently.
    await waitFor(() => {
      expect(
        screen.getByText(/already used by "Existing Coleslaw"/i),
      ).toBeInTheDocument();
    });

    // onSave must not have been invoked — the pre-check blocked it.
    expect(onSave).not.toHaveBeenCalled();

    // The Save button is re-enabled so the user can correct the input.
    expect(screen.getByRole("button", { name: /save/i })).toBeEnabled();
  });

  it("says plain words when the save fails, never the error's own text, and does not stay stuck", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onSave = vi.fn().mockRejectedValue(new Error("boom"));
    const onCancel = vi.fn();

    render(
      <FixUnknownItemModal
        itemId="target-item"
        currentPrice={2.49}
        existingName="Organic coleslaw mix"
        existingBarcode="manual-abc"
        existingUnitType="each"
        onSave={onSave}
        onCancel={onCancel}
      />,
    );

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(SAVE_FAILED);
    });
    expect(screen.queryByText(/boom/)).not.toBeInTheDocument();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /save/i })).toBeEnabled();
  });

  it("calls onSave and does not error when the barcode is unique", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn();

    render(
      <FixUnknownItemModal
        itemId="target-item"
        currentPrice={2.49}
        existingName="Organic coleslaw mix"
        existingBarcode="manual-abc"
        existingUnitType="each"
        onSave={onSave}
        onCancel={onCancel}
      />,
    );

    const user = userEvent.setup();
    await user.type(
      screen.getByPlaceholderText(/scan or enter barcode/i),
      "99887766",
    );
    await user.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1);
    });
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        itemId: "target-item",
        name: "Organic coleslaw mix",
        barcode: "99887766",
      }),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the made-up barcode an item has when the box is left empty", async () => {
    const onSave = vi.fn();
    render(
      <FixUnknownItemModal
        itemId="target-item"
        currentPrice={2.49}
        existingName="Organic coleslaw mix"
        existingBarcode="manual-abc"
        onSave={onSave}
        onCancel={vi.fn()}
      />,
    );

    await userEvent.setup().click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ barcode: "manual-abc" })));
  });

  it("names the Category box from its label", async () => {
    render(
      <FixUnknownItemModal
        itemId="target-item"
        currentPrice={2.49}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const user = userEvent.setup();
    const categoryInput = screen.getByLabelText("Category (optional)");
    expect(categoryInput).toHaveAttribute("role", "combobox");

    await user.click(screen.getByText("Category (optional)"));
    expect(categoryInput).toHaveFocus();
  });

  it("leaves the item form's Category label naming its box", () => {
    render(<ItemForm onSubmit={vi.fn()} onCancel={vi.fn()} />);

    expect(screen.getByLabelText("Category (optional)")).toHaveAttribute("role", "combobox");
  });

  it("names the barcode box from its label in Identify Item", async () => {
    render(
      <FixUnknownItemModal
        itemId="target-item"
        currentPrice={2.49}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const user = userEvent.setup();
    const barcodeInput = screen.getByLabelText("Barcode or PLU (optional)");
    expect(barcodeInput).toHaveAttribute("placeholder", "Scan or enter barcode");

    await user.click(screen.getByText("Barcode or PLU (optional)"));
    expect(barcodeInput).toHaveFocus();
  });

  it("names the barcode box from its label in the item form", async () => {
    render(<ItemForm onSubmit={vi.fn()} onCancel={vi.fn()} />);

    const user = userEvent.setup();
    const barcodeInput = screen.getByLabelText("Barcode or PLU Code");
    expect(barcodeInput).toHaveAttribute("placeholder", "e.g. 94011 for organic bananas");

    await user.click(screen.getByText("Barcode or PLU Code"));
    expect(barcodeInput).toHaveFocus();
  });
});
