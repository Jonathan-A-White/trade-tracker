import { db } from "../database";
import { StoreRepository } from "./store-repository";

const repo = new StoreRepository();

beforeEach(async () => {
  // the db singleton outlives the per-test IDBFactory, so start each test empty
  await Promise.all(db.tables.map((table) => table.clear()));
  await db.stores.put({ id: "s1", name: "Corner Shop", createdAt: 1, updatedAt: 1 });
});

describe("StoreRepository.delete", () => {
  it("refuses a store a trip names", async () => {
    await db.trips.add({ id: "t1", storeId: "s1", status: "completed", startedAt: 1, scannedSubtotal: 0, createdAt: 1, updatedAt: 1 });

    await expect(repo.delete("s1")).rejects.toThrow("1 trip uses this store");
    expect(await db.stores.get("s1")).toBeDefined();
  });

  it("refuses a store only a price-history row names", async () => {
    await db.priceHistory.add({ id: "p1", itemId: "i1", storeId: "s1", tripItemId: "l1", price: 3, recordedAt: 1 });

    await expect(repo.delete("s1")).rejects.toThrow("Saved prices use this store");
    expect(await db.stores.get("s1")).toBeDefined();
  });

  it("deletes a store nothing names", async () => {
    await db.stores.put({ id: "s2", name: "Other Shop", createdAt: 1, updatedAt: 1 });
    await db.trips.add({ id: "t1", storeId: "s2", status: "active", startedAt: 1, scannedSubtotal: 0, createdAt: 1, updatedAt: 1 });

    await repo.delete("s1");

    expect(await db.stores.get("s1")).toBeUndefined();
  });
});
