import { db } from "@/db/database";
import type { Item } from "@/contracts/types";
import { importItemsData } from "@/services/import-service";

function item(id: string, name: string, barcode: string): Item {
  return { id, name, barcode, currentPrice: 1, unitType: "each", createdAt: 1, updatedAt: 1 };
}

const itemsFile = (...items: Item[]) => JSON.stringify({ type: "items", items });

const names = async () => (await db.items.toArray()).map((i) => i.name).sort();

describe("import barcode clash", () => {
  beforeEach(async () => {
    await db.items.clear();
  });

  it("adds the others, keeps the phone's item and names the one left out", async () => {
    const mine = item("phone", "Oat Milk", "111");
    await db.items.add(mine);

    const result = await importItemsData(
      itemsFile(item("a", "Bread", "222"), item("b", "Milk", "111"), item("c", "Eggs", "333")),
    );

    expect(result).toEqual({ added: 2, skipped: 0, leftOut: [{ name: "Milk", holderName: "Oat Milk" }] });
    expect(await names()).toEqual(["Bread", "Eggs", "Oat Milk"]);
    expect(await db.items.get("phone")).toEqual(mine);
  });

  it("adds the first of two items in the file that share a barcode", async () => {
    const result = await importItemsData(
      itemsFile(item("a", "Bread", "222"), item("b", "Rye Bread", "222")),
    );

    expect(result).toEqual({ added: 1, skipped: 0, leftOut: [{ name: "Rye Bread", holderName: "Bread" }] });
    expect(await names()).toEqual(["Bread"]);
  });

  it("still skips an item already on the phone by its id", async () => {
    await db.items.add(item("a", "Bread", "222"));

    const result = await importItemsData(itemsFile(item("a", "Bread", "222")));

    expect(result).toEqual({ added: 0, skipped: 1, leftOut: [] });
  });

  it("gives an item with an empty barcode a made-up one, so two of them do not clash", async () => {
    await db.items.add(item("phone", "Loose Kale", ""));

    const result = await importItemsData(itemsFile(item("a", "Plums", ""), item("b", "Figs", "  ")));

    expect(result).toEqual({ added: 2, skipped: 0, leftOut: [] });
    for (const id of ["a", "b"]) {
      expect((await db.items.get(id))?.barcode).toMatch(/^manual-/);
    }
  });
});
