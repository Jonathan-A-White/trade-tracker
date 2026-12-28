import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { db } from "@/db/database";
import type { Item } from "@/contracts/types";
import { ItemsTransferSection } from "./items-transfer-section";

function item(id: string, name: string, barcode: string): Item {
  return { id, name, barcode, currentPrice: 1, unitType: "each", createdAt: 1, updatedAt: 1 };
}

async function importFile(items: unknown[]) {
  const user = userEvent.setup();
  const { container } = render(<ItemsTransferSection />);
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  await user.upload(input, new File([JSON.stringify({ type: "items", items })], "items.json"));
  await user.click(await screen.findByRole("button", { name: "Import" }));
}

describe("import barcode clash", () => {
  beforeEach(async () => {
    await db.items.clear();
  });

  it("says how many were added and what was left out and why", async () => {
    await db.items.add(item("phone", "Oat Milk", "111"));

    await importFile([item("a", "Bread", "222"), item("b", "Milk", "111")]);

    expect(await screen.findByText(/Added 1 item\./)).toBeInTheDocument();
    expect(
      screen.getByText('Left out "Milk": "Oat Milk" already has its barcode.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Constraint|Bulk|key|index/i)).not.toBeInTheDocument();
  });

  it("says any other refused import in plain words, not the database's", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    // a good file, and the database refuses the write with its own error text
    const add = vi.spyOn(db.items, "add").mockRejectedValue(new Error("ConstraintError: key already exists"));

    await importFile([item("a", "Bread", "222")]);

    expect(await screen.findByText("Not imported. Nothing on this phone was changed.")).toBeInTheDocument();
    expect(screen.queryByText(/Constraint|key/i)).not.toBeInTheDocument();
    add.mockRestore();
  });
});
