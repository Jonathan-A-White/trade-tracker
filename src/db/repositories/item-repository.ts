import { db } from "../database";
import type { Item, CreateItemInput } from "../../contracts/types";
import { isManualBarcode, newManualBarcode } from "../../services/trip-exchange-service";

/** A barcode is one item's only; the message is what the forms say of it. */
export function barcodeUsedMessage(holderName: string): string {
  return `Barcode already used by "${holderName}". Remove it from that item first or enter a different barcode.`;
}

/** A save refused because another item holds the barcode: pressing again cannot mend it. */
export class BarcodeUsedError extends Error {
  constructor(holderName: string) {
    super(barcodeUsedMessage(holderName));
    this.name = "BarcodeUsedError";
  }
}

export class ItemRepository {
  async create(input: CreateItemInput): Promise<Item> {
    await this.refuseTakenBarcode(input.barcode);
    const now = Date.now();
    const item: Item = {
      id: crypto.randomUUID(),
      ...input,
      barcode: input.barcode.trim() ? input.barcode : newManualBarcode(),
      createdAt: now,
      updatedAt: now,
    };
    await db.items.put(item);
    return item;
  }

  async getById(id: string): Promise<Item | undefined> {
    return db.items.get(id);
  }

  async update(
    id: string,
    changes: Partial<Omit<Item, "id" | "createdAt">>
  ): Promise<void> {
    let { barcode } = changes;
    if (barcode !== undefined) {
      if (barcode.trim()) await this.refuseTakenBarcode(barcode, id);
      else barcode = await this.madeUpBarcodeFor(id);
    }
    await db.items.update(id, {
      ...changes,
      ...(barcode !== undefined ? { barcode } : {}),
      updatedAt: Date.now(),
    });
  }

  async delete(id: string): Promise<void> {
    await db.items.delete(id);
  }

  async searchByName(query: string): Promise<Item[]> {
    const lowerQuery = query.toLowerCase();
    return db.items
      .filter((item) => item.name.toLowerCase().includes(lowerQuery))
      .toArray();
  }

  async findByBarcode(barcode: string): Promise<Item | undefined> {
    return db.items.where("barcode").equals(barcode).first();
  }

  /** The item holding this barcode, other than `exceptId`; an empty barcode is nobody's. */
  async holderOfBarcode(barcode: string, exceptId?: string): Promise<Item | undefined> {
    if (!barcode) return undefined;
    const holder = await this.findByBarcode(barcode);
    return holder?.id === exceptId ? undefined : holder;
  }

  /** For an item saved with no barcode: the made-up one it already has, else a new one. */
  private async madeUpBarcodeFor(id: string): Promise<string> {
    const current = (await db.items.get(id))?.barcode;
    return current && isManualBarcode(current) ? current : newManualBarcode();
  }

  private async refuseTakenBarcode(barcode: string, exceptId?: string): Promise<void> {
    const holder = await this.holderOfBarcode(barcode, exceptId);
    if (holder) throw new BarcodeUsedError(holder.name);
  }

  async listByCategory(category: string): Promise<Item[]> {
    return db.items.where("category").equals(category).toArray();
  }

  async listAll(): Promise<Item[]> {
    return db.items.orderBy("name").toArray();
  }
}
