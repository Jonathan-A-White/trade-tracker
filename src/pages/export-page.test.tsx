import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { db } from "@/db/database";
import type { Item } from "@/contracts/types";
import ExportPage from "./export-page";

function item(id: string, name: string, barcode: string): Item {
  return { id, name, barcode, currentPrice: 1, unitType: "each", createdAt: 1, updatedAt: 1 };
}

describe("restore backup", () => {
  it("says a refused restore in plain words and changes nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await db.items.add(item("phone", "Oat Milk", "111"));
    const backup = {
      stores: [],
      items: [item("a", "Bread", "222"), item("b", "Rye Bread", "222")],
      trips: [],
      tripItems: [],
      priceHistory: [],
    };
    const user = userEvent.setup();
    const { container } = render(
      <MemoryRouter>
        <ExportPage />
      </MemoryRouter>,
    );
    // the trip picker comes first, the backup picker second
    const input = container.querySelectorAll<HTMLInputElement>('input[type="file"]')[1];

    await user.upload(input, new File([JSON.stringify(backup)], "backup.json"));
    await user.click(await screen.findByRole("button", { name: "Replace Data" }));

    expect(await screen.findByText("Not restored. Nothing on this phone was changed.")).toBeInTheDocument();
    expect(await db.items.toArray()).toHaveLength(1);
  });
});
