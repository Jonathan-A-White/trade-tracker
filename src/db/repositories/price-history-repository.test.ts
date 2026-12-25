import { db } from "@/db/database";
import type { Item, PriceHistoryEntry } from "@/contracts/types";
import { datePaid, recordPaid } from "./price-history-repository";

const ENDED = 10_000;
const NOW = 50_000;
const completed = { status: "completed" as const, endedAt: ENDED };

async function seed(pricedAt?: number) {
  const item: Item = {
    id: "i1",
    barcode: "1",
    name: "Milk",
    currentPrice: 3,
    unitType: "each",
    pricedAt,
    createdAt: 1,
    updatedAt: 1,
  };
  await db.items.put(item);
}

function entry(extra: Partial<PriceHistoryEntry>): PriceHistoryEntry {
  return { id: crypto.randomUUID(), itemId: "i1", storeId: "s1", tripItemId: "other", price: 4, recordedAt: ENDED + 1, ...extra };
}

beforeEach(async () => {
  await Promise.all(db.tables.map((table) => table.clear()));
});

describe("datePaid", () => {
  it("dates a completed trip's price at its end, current when nothing priced the item since", async () => {
    await seed(ENDED - 1);
    await db.priceHistory.bulkAdd([
      entry({ recordedAt: ENDED - 1 }),
      entry({ price: 0 }),
      entry({ tripItemId: "mine" }),
      entry({ itemId: "i2" }),
    ]);
    expect(await datePaid("i1", completed, NOW, "mine")).toEqual({ paidAt: ENDED, isCurrent: true });
  });

  it("is not current after a later purchase", async () => {
    await seed();
    await db.priceHistory.add(entry({}));
    expect(await datePaid("i1", completed, NOW, "mine")).toEqual({ paidAt: ENDED, isCurrent: false });
  });

  it("is not current after a price he typed since", async () => {
    await seed(ENDED + 1);
    expect(await datePaid("i1", completed, NOW)).toEqual({ paidAt: ENDED, isCurrent: false });
  });

  it.each([
    ["a trip still going", { status: "active" as const }],
    ["a completed trip with no end date", { status: "completed" as const }],
    ["no trip", undefined],
  ])("prices %s now, as current", async (_name, trip) => {
    await seed(NOW + 1);
    await db.priceHistory.add(entry({ recordedAt: NOW + 1 }));
    expect(await datePaid("i1", trip, NOW)).toEqual({ paidAt: NOW, isCurrent: true });
  });
});

describe("recordPaid", () => {
  it("replaces the same line's entry of the same instant, so the later price is the one read", async () => {
    await recordPaid(entry({ id: "a", tripItemId: "mine", price: 4, recordedAt: ENDED }));
    await recordPaid(entry({ id: "b", tripItemId: "mine", price: 5, recordedAt: ENDED }));
    expect((await db.priceHistory.toArray()).map((e) => e.price)).toEqual([5]);
  });

  it("keeps another line's entry, another instant's and one with no line", async () => {
    await recordPaid(entry({ tripItemId: "mine", recordedAt: ENDED - 1 }));
    await recordPaid(entry({ tripItemId: "mine", recordedAt: ENDED }));
    await recordPaid(entry({ tripItemId: "theirs", recordedAt: ENDED }));
    await recordPaid(entry({ tripItemId: "", recordedAt: ENDED }));
    await recordPaid(entry({ tripItemId: "", recordedAt: ENDED }));
    expect(await db.priceHistory.count()).toBe(5);
  });
});
