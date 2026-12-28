import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { db } from "@/db/database";
import type { Item } from "@/contracts/types";
import ExportPage from "./export-page";

function item(id: string, name: string, barcode: string): Item {
  return { id, name, barcode, currentPrice: 1, unitType: "each", createdAt: 1, updatedAt: 1 };
}

describe("restore backup", () => {
  beforeEach(async () => {
    await db.items.clear();
  });

  it("asks for a yes before anything is written, and Cancel writes nothing", async () => {
    await db.items.add(item("phone", "Oat Milk", "111"));
    const backup = { stores: [], items: [item("a", "Bread", "222")], trips: [], tripItems: [], priceHistory: [] };
    const user = userEvent.setup();
    const { container } = render(
      <MemoryRouter>
        <ExportPage />
      </MemoryRouter>,
    );
    const input = container.querySelectorAll<HTMLInputElement>('input[type="file"]')[1];

    await user.upload(input, new File([JSON.stringify(backup)], "backup.json"));
    expect(await screen.findByRole("button", { name: "Replace Data" })).toBeInTheDocument();
    expect((await db.items.toArray()).map((i) => i.name)).toEqual(["Oat Milk"]);

    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("button", { name: "Replace Data" })).not.toBeInTheDocument();
    expect((await db.items.toArray()).map((i) => i.name)).toEqual(["Oat Milk"]);
  });

  it("says which data a restore replaces, and that the rest is left as it is", async () => {
    const backup = { stores: [], items: [], trips: [], tripItems: [], priceHistory: [] };
    const user = userEvent.setup();
    const { container } = render(
      <MemoryRouter>
        <ExportPage />
      </MemoryRouter>,
    );
    expect(
      screen.getByText(/Importing a backup will replace your stores, items, trips and price history\./),
    ).toBeInTheDocument();
    const input = container.querySelectorAll<HTMLInputElement>('input[type="file"]')[1];

    await user.upload(input, new File([JSON.stringify(backup)], "backup.json"));

    const box = await screen.findByText(/with the contents of the backup file/);
    expect(box).toHaveTextContent("replace your stores, items, trips and price history");
    expect(box).toHaveTextContent("drop any lookups still waiting on the factory");
    expect(box).toHaveTextContent("Everything else, such as your YNAB connection and family cards, is left as it is.");
    expect(screen.queryByText(/all existing data/)).not.toBeInTheDocument();
  });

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

describe("the file names of an export", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("carry his day when he exports in the evening", async () => {
    vi.stubEnv("TZ", "America/New_York");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 26, 20, 0));
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    URL.createObjectURL = vi.fn(() => "blob:x");
    URL.revokeObjectURL = vi.fn();
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <ExportPage />
      </MemoryRouter>,
    );

    await user.click(screen.getByRole("button", { name: "Export Backup (JSON)" }));
    await user.click(screen.getByRole("button", { name: "Export CSV" }));

    await waitFor(() =>
      expect(names).toEqual([
        "tradetracker-backup-2026-12-26.json",
        "tradetracker-items-2026-12-26.csv",
        "tradetracker-trips-2026-12-26.csv",
      ]),
    );
  });
});

/** Picks a backup on the Data page; the trip picker comes first, the backup picker second. */
async function pickBackup(backup: unknown) {
  const user = userEvent.setup();
  const { container } = render(
    <MemoryRouter>
      <ExportPage />
    </MemoryRouter>,
  );
  const input = container.querySelectorAll<HTMLInputElement>('input[type="file"]')[1];
  await user.upload(input, new File([JSON.stringify(backup)], "backup.json"));
  return user;
}

describe("restore a backup with old values", () => {
  beforeEach(async () => {
    await db.items.clear();
  });

  const empty = { stores: [], items: [], trips: [], tripItems: [], priceHistory: [] };

  it.each([
    [1, "1 value in the file could not be read and was left out."],
    [2, "2 values in the file could not be read and were left out."],
  ])("restores, and says in one line that %i were left out", async (count, line) => {
    const items = Array.from({ length: count }, (_, i) => ({ ...item(`i${i}`, `Bread ${i}`, `22${i}`), pricedAt: "abc" }));

    const user = await pickBackup({ ...empty, items });
    await user.click(await screen.findByRole("button", { name: "Replace Data" }));

    expect(await screen.findByText(line)).toBeInTheDocument();
    expect(screen.getByText("Data imported successfully!")).toBeInTheDocument();
    expect(await db.items.count()).toBe(count);
  });

  it("shows the first three of 100 wrong rows and how many more", async () => {
    await pickBackup({ ...empty, trips: Array(100).fill(null) });

    expect(
      await screen.findByText(
        "Invalid file: trips[0]: must be an object, trips[1]: must be an object, trips[2]: must be an object, and 97 more",
      ),
    ).toBeInTheDocument();
  });
});
