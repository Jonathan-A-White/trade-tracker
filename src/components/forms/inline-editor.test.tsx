import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { InlineEditor } from "./inline-editor";

describe("InlineEditor", () => {
  it("keeps a fractional value typed in a decimal editor, in steps of 0.01", async () => {
    const onSave = vi.fn();
    const user = userEvent.setup();
    render(<InlineEditor label="Weight (lb)" value={1} onSave={onSave} onCancel={() => {}} inputType="decimal" />);

    const input = screen.getByRole("spinbutton");
    expect(input).toHaveAttribute("step", "0.01");
    await user.clear(input);
    await user.type(input, "2.03");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(onSave).toHaveBeenCalledWith(2.03);
  });

  it("keeps whole numbers in an integer editor", async () => {
    const onSave = vi.fn();
    const user = userEvent.setup();
    render(<InlineEditor label="Qty" value={1} onSave={onSave} onCancel={() => {}} inputType="integer" />);

    const input = screen.getByRole("spinbutton");
    await user.clear(input);
    await user.type(input, "3");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(onSave).toHaveBeenCalledWith(3);
  });

  it("names the box from its word, and tapping the word focuses it", async () => {
    const user = userEvent.setup();
    render(<InlineEditor label="Price" value={1} onSave={() => {}} onCancel={() => {}} />);

    const input = screen.getByLabelText("Price");
    // The box takes focus on its own when it opens, so leave it first.
    input.blur();
    expect(input).not.toHaveFocus();
    await user.click(screen.getByText("Price"));

    expect(input).toHaveFocus();
  });

  it.each([
    ["currency", "Price", "Type a price"],
    ["integer", "Qty", "Type a quantity"],
    ["decimal", "Weight (lb)", "Type a weight"],
  ] as const)("stores nothing from an emptied %s box and says what to type", async (inputType, label, line) => {
    const onSave = vi.fn();
    const user = userEvent.setup();
    render(<InlineEditor label={label} value={4} onSave={onSave} onCancel={() => {}} inputType={inputType} />);

    const input = screen.getByRole("spinbutton");
    await user.clear(input);
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(onSave).not.toHaveBeenCalled();
    expect(input).toBeInTheDocument();
    expect(input).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent(line);
    expect(input).toHaveAccessibleDescription(line);
    expect(input).toBeInvalid();

    await user.type(input, "7");
    expect(screen.queryByText(line)).not.toBeInTheDocument();
    expect(input).not.toHaveAccessibleDescription();
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith(7);
  });

  it("says the same line, not the browser's bubble, when the browser cannot read a number", () => {
    const onSave = vi.fn();
    render(<InlineEditor label="Price" value={4} onSave={onSave} onCancel={() => {}} />);

    const input = screen.getByRole<HTMLInputElement>("spinbutton");
    // jsdom never reports badInput, so say it as a browser does for text such as "1e".
    Object.defineProperty(input, "validity", { value: { badInput: true, valid: false } });
    let shown = true;
    act(() => {
      shown = fireEvent.invalid(input);
    });

    expect(shown).toBe(false);
    expect(input).toHaveFocus();
    expect(input).toHaveAccessibleDescription("Type a price");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("saves a 0 he types for a price", async () => {
    const onSave = vi.fn();
    const user = userEvent.setup();
    render(<InlineEditor label="Price" value={4} onSave={onSave} onCancel={() => {}} />);

    const input = screen.getByRole("spinbutton");
    await user.clear(input);
    await user.type(input, "0");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith(0);
  });

  it.each([
    ["currency", "Price", "Type a price"],
    ["integer", "Qty", "Type a quantity"],
    ["decimal", "Weight (lb)", "Type a weight"],
  ] as const)("stores nothing from -5 in a %s box and says what to type", async (inputType, label, line) => {
    const onSave = vi.fn();
    const user = userEvent.setup();
    render(<InlineEditor label={label} value={4} onSave={onSave} onCancel={() => {}} inputType={inputType} />);

    const input = screen.getByRole("spinbutton");
    await user.clear(input);
    await user.type(input, "-5");
    expect(input).toHaveValue(-5);
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(onSave).not.toHaveBeenCalled();
    expect(input).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent(line);
    expect(input).toHaveAccessibleDescription(line);
    expect(input).toBeInvalid();
  });

  it("saves a 0 he types for a weight, which the trip reads as no weight", async () => {
    const onSave = vi.fn();
    const user = userEvent.setup();
    render(<InlineEditor label="Weight (lb)" value={4} onSave={onSave} onCancel={() => {}} inputType="decimal" />);

    const input = screen.getByRole("spinbutton");
    await user.clear(input);
    await user.type(input, "0");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith(0);
  });
});
