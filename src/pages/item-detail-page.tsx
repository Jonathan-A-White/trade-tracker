import { useState } from "react";
import { useParams, useNavigate } from "react-router";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "@/db/database";
import { isPrice } from "@/db/repositories/price-history-repository";
import { formatCurrency } from "@/core/pricing";
import { PageHeader } from "@/components/layout/page-header";
import { PriceChart } from "@/components/data-display/price-chart";
import { ItemForm } from "@/components/forms/item-form";
import { ItemRepository } from "@/db/repositories/item-repository";
import { PendingLookupRepository, type DiscardedLookup } from "@/db/repositories/pending-lookup-repository";
import { photoPricePath, priceLookupNote } from "@/core/photo-price";
import { shownBarcode } from "@/services/trip-exchange-service";
import type { UnitType } from "@/contracts/types";
import { sendHoldText, useSendHold } from "@/factory/send-hold";
import { UndoNotice } from "@/components/undo-notice";
import { useUndo } from "@/hooks/use-undo";
import { SaveError } from "@/components/feedback/save-error";
import { PUT_BACK_FAILED, REMOVE_FAILED, useSave } from "@/hooks/use-save";

const pendingLookupRepo = new PendingLookupRepository();
const DISMISSED = "photo";

export function ItemDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const itemRepo = new ItemRepository();
  const [isEditing, setIsEditing] = useState(false);
  const [storeFilter, setStoreFilter] = useState<string>("");

  const item = useLiveQuery(() => {
    if (!id) return undefined;
    return db.items.get(id);
  }, [id]);

  // a stored 0 (an old import wrote some) is no price: the row stays, the screen leaves it out
  const priceHistory = useLiveQuery(async () => {
    if (!id) return [];
    const rows = await db.priceHistory
      .where("itemId")
      .equals(id)
      .sortBy("recordedAt");
    return rows.filter((entry) => isPrice(entry.price));
  }, [id]);

  const stores = useLiveQuery(() => db.stores.toArray());

  // 'Photo price' needs a trip in progress: the tag is read at that trip's store.
  const activeTripId = useLiveQuery(
    async () => (await db.trips.where("status").equals("active").first())?.id ?? null,
    [],
  );
  const priceLookup = useLiveQuery(async () => {
    if (!id || !activeTripId) return undefined;
    const lookups = await pendingLookupRepo.listPriceOnlyByTrip(activeTripId);
    return lookups.filter((l) => l.itemId === id).at(-1);
  }, [id, activeTripId]);
  const hold = useSendHold();
  const note = priceLookupNote(priceLookup, hold ? sendHoldText(hold) : null);
  // the price photo he last dismissed, kept for Undo until he leaves the page
  const { kept: keptDismissed, keep: keepDismissed, drop: dropDismissed } = useUndo<DiscardedLookup>(id);
  const lastDismissed = keptDismissed[DISMISSED];

  // one for the price photo's Retry and Dismiss, one for Undo: each is said beside its own button
  const { save: tryLookup, error: lookupError } = useSave();
  const { save: tryPutBack, error: putBackError, clearError: clearPutBackError } = useSave();

  async function handleRetry(lookupId: string) {
    await tryLookup(() => pendingLookupRepo.retry(lookupId), { left: "The price photo was not sent again." });
  }

  async function handleDismiss(lookupId: string) {
    await tryLookup(async () => {
      const discarded = await pendingLookupRepo.discard(lookupId);
      if (!discarded) return;
      clearPutBackError();
      keepDismissed(DISMISSED, discarded);
    }, { failed: REMOVE_FAILED, left: "The price photo was not removed." });
  }

  async function handleUndoDismiss() {
    if (!lastDismissed) return;
    // what is kept for Undo goes only once the price photo is back
    if (await tryPutBack(() => pendingLookupRepo.restoreDiscarded(lastDismissed), { failed: PUT_BACK_FAILED, left: "The price photo was not put back." })) {
      dropDismissed(DISMISSED);
    }
  }

  const storeMap = new Map(stores?.map((s) => [s.id, s.name]) ?? []);

  const chartData = (priceHistory ?? []).map((entry) => ({
    date: new Date(entry.recordedAt),
    price: entry.price,
    storeName: storeMap.get(entry.storeId) ?? "Unknown Store",
  }));

  const relevantStoreIds = new Set(
    (priceHistory ?? []).map((entry) => entry.storeId)
  );
  const relevantStores = (stores ?? []).filter((s) =>
    relevantStoreIds.has(s.id)
  );

  async function handleUpdate(values: {
    barcode: string;
    name: string;
    currentPrice: number;
    unitType: string;
    category: string;
  }) {
    if (!id) return;
    // a price he changes is noted, so an older trip's receipt or lookup leaves it alone
    const kept = (await itemRepo.getById(id))?.currentPrice;
    await itemRepo.update(id, {
      ...(values.currentPrice !== kept ? { pricedAt: Date.now() } : {}),
      barcode: values.barcode,
      name: values.name,
      currentPrice: values.currentPrice,
      unitType: values.unitType as UnitType,
      category: values.category || undefined,
    });
    setIsEditing(false);
  }

  if (item === undefined) {
    return (
      <div className="flex flex-col min-h-full">
        <PageHeader title="Item" backTo="/items" />
        <div className="flex-1 flex items-center justify-center">
          <p className="text-sm text-gray-400 dark:text-gray-500">Loading...</p>
        </div>
      </div>
    );
  }

  if (item === null) {
    return (
      <div className="flex flex-col min-h-full">
        <PageHeader title="Item" backTo="/items" />
        <div className="flex-1 flex items-center justify-center">
          <p className="text-sm text-gray-500 dark:text-gray-400">Item not found.</p>
        </div>
      </div>
    );
  }

  const unitLabel = item.unitType === "per_lb" ? "/lb" : "/ea";

  return (
    <div className="flex flex-col min-h-full">
      <PageHeader
        title={item.name}
        backTo="/items"
        rightAction={
          !isEditing ? (
            <button
              type="button"
              onClick={() => setIsEditing(true)}
              className="text-sm font-medium text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300 transition-colors cursor-pointer"
            >
              Edit
            </button>
          ) : undefined
        }
      />

      <div className="flex-1 px-4 py-4 space-y-6">
        {isEditing ? (
          <ItemForm
            initialValues={{
              barcode: item.barcode,
              name: item.name,
              currentPrice: item.currentPrice,
              unitType: item.unitType,
              category: item.category ?? "",
            }}
            onSubmit={handleUpdate}
            onCancel={() => setIsEditing(false)}
            submitLabel="Update"
          />
        ) : (
          <>
            <div className="bg-white dark:bg-gray-800 rounded-lg border dark:border-gray-700 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-2xl font-bold text-gray-900 dark:text-gray-100">
                  {isPrice(item.currentPrice) ? (
                    <>
                      {formatCurrency(item.currentPrice)}
                      <span className="text-sm font-normal text-gray-500 dark:text-gray-400 ml-1">
                        {unitLabel}
                      </span>
                    </>
                  ) : (
                    "Not priced yet"
                  )}
                </span>
                {item.category && (
                  <span className="inline-flex items-center rounded-full bg-gray-100 dark:bg-gray-700 px-2.5 py-0.5 text-xs font-medium text-gray-700 dark:text-gray-300">
                    {item.category}
                  </span>
                )}
              </div>

              {activeTripId && (
                <div className="flex flex-wrap items-center gap-3 text-sm">
                  {note && (
                    <span
                      className={
                        note.kind === "failed" || note.kind === "not-back"
                          ? "text-red-600 dark:text-red-400"
                          : "text-amber-600 dark:text-amber-400"
                      }
                    >
                      {note.text}
                    </span>
                  )}
                  {(note?.kind === "failed" || note?.kind === "not-back") && priceLookup && (
                    <button
                      type="button"
                      onClick={() => void handleRetry(priceLookup.id)}
                      className="font-medium text-blue-600 dark:text-blue-400 cursor-pointer"
                    >
                      {note.kind === "not-back" ? "Try again" : "Retry"}
                    </button>
                  )}
                  {(note?.kind === "failed" || note?.kind === "not-back" || note?.kind === "no-price") &&
                    priceLookup && (
                    <button
                      type="button"
                      onClick={() => void handleDismiss(priceLookup.id)}
                      className="font-medium text-blue-600 dark:text-blue-400 cursor-pointer"
                    >
                      Dismiss
                    </button>
                  )}
                  {note?.kind !== "waiting" && (
                    <button
                      type="button"
                      onClick={() => navigate(photoPricePath(item, `/items/${item.id}`))}
                      className="font-medium text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300 cursor-pointer"
                    >
                      {note?.kind === "no-price" ? "Retake price photo" : "Photo price"}
                    </button>
                  )}
                </div>
              )}
              {activeTripId && <SaveError error={lookupError} />}
              {activeTripId && lastDismissed && (
                <div>
                  <UndoNotice onUndo={() => void handleUndoDismiss()}>
                    Dismissed the price photo.
                  </UndoNotice>
                  <SaveError error={putBackError} />
                </div>
              )}

              <div className="grid grid-cols-2 gap-3 text-sm">
                <div>
                  <span className="text-gray-500 dark:text-gray-400">Barcode</span>
                  <p className="font-medium text-gray-900 dark:text-gray-100 mt-0.5">
                    {shownBarcode(item.barcode) || "None"}
                  </p>
                </div>
                <div>
                  <span className="text-gray-500 dark:text-gray-400">Unit Type</span>
                  <p className="font-medium text-gray-900 dark:text-gray-100 mt-0.5 capitalize">
                    {item.unitType === "per_lb" ? "Per Pound" : "Each"}
                  </p>
                </div>
              </div>
            </div>

            {chartData.length > 0 && (
              <>
                <section>
                  <div className="flex items-center justify-between mb-3">
                    <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
                      Price History
                    </h2>
                    {relevantStores.length > 0 && (
                      <select
                        value={storeFilter}
                        onChange={(e) => setStoreFilter(e.target.value)}
                        className="rounded-lg border border-gray-300 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100 px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                      >
                        <option value="">All Stores</option>
                        {relevantStores.map((store) => (
                          <option key={store.id} value={store.name}>
                            {store.name}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>

                  <div className="bg-white dark:bg-gray-800 rounded-lg border dark:border-gray-700 p-4">
                    <PriceChart
                      data={chartData}
                      storeFilter={storeFilter || undefined}
                    />
                  </div>
                </section>

                <div className="text-center">
                  <button
                    type="button"
                    onClick={() => navigate(`/reports/price/${id}`)}
                    className="text-sm text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300 font-medium cursor-pointer"
                  >
                    View Full Price History Report
                  </button>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
