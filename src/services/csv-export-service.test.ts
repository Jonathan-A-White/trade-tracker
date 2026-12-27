import { db } from "@/db/database";
import { exportTripsAsCsv } from "./csv-export-service";

// his phone's zone, set here so that a gate on a UTC host still proves it
beforeEach(() => {
  vi.stubEnv("TZ", "America/New_York");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the trips CSV", () => {
  it("dates a trip begun in the evening by his day", async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    const startedAt = new Date(2026, 11, 26, 20, 0).getTime();
    await db.stores.put({ id: "s1", name: "Corner Shop", createdAt: startedAt, updatedAt: startedAt });
    await db.trips.put({ id: "t1", storeId: "s1", status: "completed", startedAt, scannedSubtotal: 3, createdAt: startedAt, updatedAt: startedAt });
    await db.items.put({ id: "i1", barcode: "1", name: "Milk", currentPrice: 3, unitType: "each", createdAt: startedAt, updatedAt: startedAt });
    await db.tripItems.put({ id: "l1", tripId: "t1", itemId: "i1", price: 3, quantity: 1, lineTotal: 3, onSale: false, addedAt: startedAt });

    const rows = (await exportTripsAsCsv()).split("\n");

    expect(rows[1].split(",")[0]).toBe("2026-12-26");
  });
});
