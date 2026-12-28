import { db } from "../database";
import type { Store, CreateStoreInput } from "../../contracts/types";

/** How many rows name a store: its trips, and the saved prices seen at it. */
export interface StoreUses {
  trips: number;
  prices: number;
}

/** Why a store cannot be deleted, in the words the screen says; null when nothing names it. */
export function storeInUseMessage({ trips, prices }: StoreUses): string | null {
  if (!trips && !prices) return null;
  const who = trips === 1 ? "1 trip uses" : trips ? `${trips} trips use` : "Saved prices use";
  return `${who} this store, so it cannot be deleted. You can correct its name.`;
}

/** A delete refused because trips or prices name the store: pressing again cannot mend it. */
export class StoreInUseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreInUseError";
  }
}

async function countUses(id: string): Promise<StoreUses> {
  return {
    trips: await db.trips.where("storeId").equals(id).count(),
    prices: await db.priceHistory.where("storeId").equals(id).count(),
  };
}

export class StoreRepository {
  async create(input: CreateStoreInput): Promise<Store> {
    const now = Date.now();
    const store: Store = {
      id: crypto.randomUUID(),
      ...input,
      createdAt: now,
      updatedAt: now,
    };
    await db.stores.put(store);
    return store;
  }

  async getById(id: string): Promise<Store | undefined> {
    return db.stores.get(id);
  }

  async update(
    id: string,
    changes: Partial<Omit<Store, "id" | "createdAt">>
  ): Promise<void> {
    await db.stores.update(id, {
      ...changes,
      updatedAt: Date.now(),
    });
  }

  async uses(id: string): Promise<StoreUses> {
    return countUses(id);
  }

  /** Deletes a store nothing names; else throws StoreInUseError, for its trips and prices would be left naming no shop. */
  async delete(id: string): Promise<void> {
    // one transaction, so a trip started meanwhile cannot slip between the look and the delete
    await db.transaction("rw", [db.stores, db.trips, db.priceHistory], async () => {
      const refusal = storeInUseMessage(await countUses(id));
      if (refusal) throw new StoreInUseError(refusal);
      await db.stores.delete(id);
    });
  }

  async listAll(): Promise<Store[]> {
    return db.stores.orderBy("name").toArray();
  }
}
