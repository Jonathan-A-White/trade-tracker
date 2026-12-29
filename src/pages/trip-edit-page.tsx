import { Fragment, useState, useCallback } from "react";
import { useParams, useNavigate, Outlet } from "react-router";
import { useAlive } from "pwa-kit/alive";
import { TripRepository } from "@/db/repositories/trip-repository";
import { TripItemRepository } from "@/db/repositories/trip-item-repository";
import { PendingLookupRepository, type DiscardedLookup } from "@/db/repositories/pending-lookup-repository";
import { useTripLines } from "@/trips/use-trip-lines";
import { tripTotals } from "@/core/trip-totals";
import { PageHeader } from "@/components/layout/page-header";
import { PendingLineRow } from "@/components/data-display/pending-line-row";
import { TripItemRow } from "@/components/data-display/trip-item-row";
import { InlineEditor } from "@/components/forms/inline-editor";
import { UndoNotice } from "@/components/undo-notice";
import { useUndo } from "@/hooks/use-undo";
import { SaveError } from "@/components/feedback/save-error";
import { PUT_BACK_FAILED, REMOVE_FAILED, useSave } from "@/hooks/use-save";
import { useLeave } from "@/hooks/use-leave";

const tripRepo = new TripRepository();
const tripItemRepo = new TripItemRepository();
const pendingLookupRepo = new PendingLookupRepository();
const DISCARDED = "photo";

export default function TripEditPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const alive = useAlive();
  const leave = useLeave();

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editField, setEditField] = useState<"price" | "quantity" | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const { save: tryRemove, error: removeError, clearError: clearRemoveError } = useSave();
  const { save: trySave, error: saveError } = useSave();
  // the pending line whose tap was refused, so the error is drawn beside what he tapped
  const { save: tryLine, error: lineError } = useSave();
  const [failedLineId, setFailedLineId] = useState<string | null>(null);
  const { save: tryPutBack, error: putBackError, clearError: clearPutBackError } = useSave();

  const {
    trip,
    lines: items,
    itemsById: map,
    pendingByItemId: lookups,
    loading,
  } = useTripLines(id);
  // the pending line he last discarded, with its photos, kept for Undo until he leaves the page
  const { kept: keptDiscarded, keep: keepDiscarded, drop: dropDiscarded } = useUndo<DiscardedLookup>(id);
  const lastDiscarded = keptDiscarded[DISCARDED];

  const writeLine = useCallback(
    async (lineId: string, write: () => unknown, words: { failed?: string; left: string }) => {
      setFailedLineId(null);
      if (!(await tryLine(write, words))) setFailedLineId(lineId);
    },
    [tryLine],
  );

  const handleRetryPending = useCallback(
    (lineId: string, lookupId: string) => writeLine(lineId, () => pendingLookupRepo.retry(lookupId), { left: "The photo was not sent again." }),
    [writeLine],
  );

  const handleDiscardPending = useCallback(
    (lineId: string, lookupId: string) =>
      writeLine(
        lineId,
        async () => {
          const discarded = await pendingLookupRepo.discard(lookupId);
          if (!discarded) return;
          clearPutBackError();
          keepDiscarded(DISCARDED, discarded);
        },
        { failed: REMOVE_FAILED, left: "The photo was not removed." },
      ),
    [writeLine, keepDiscarded, clearPutBackError],
  );

  const handleUndoDiscard = useCallback(async () => {
    if (!lastDiscarded) return;
    // what is kept for Undo goes only once the line is back
    if (await tryPutBack(() => pendingLookupRepo.restoreDiscarded(lastDiscarded), { failed: PUT_BACK_FAILED, left: "The discarded photo was not put back." })) {
      dropDiscarded(DISCARDED);
    }
  }, [lastDiscarded, dropDiscarded, tryPutBack]);

  const handleEditPrice = useCallback((itemId: string) => {
    setEditingId(itemId);
    setEditField("price");
  }, []);

  const handleEditQuantity = useCallback((itemId: string) => {
    setEditingId(itemId);
    setEditField("quantity");
  }, []);

  const handleSaveEdit = useCallback(
    async (value: number, byWeight: boolean) => {
      if (!editingId || !editField) return;
      if (editField === "price") {
        await tripItemRepo.update(editingId, { price: value });
      } else if (byWeight) {
        // a per-pound line is edited by its weight; no weight (0) falls back to price x quantity
        await tripItemRepo.update(editingId, { weightLbs: value > 0 ? value : undefined });
      } else {
        await tripItemRepo.update(editingId, { quantity: value });
      }
      setEditingId(null);
      setEditField(null);
    },
    [editingId, editField],
  );

  const handleCancelEdit = useCallback(() => {
    setEditingId(null);
    setEditField(null);
  }, []);

  const handleRemove = useCallback((itemId: string) => {
    setConfirmRemoveId(itemId);
  }, []);

  const handleConfirmRemove = useCallback(async () => {
    if (!confirmRemoveId) return;
    const name = map[items.find((ti) => ti.id === confirmRemoveId)?.itemId ?? ""]?.name ?? "An item";
    const words = { failed: REMOVE_FAILED, left: `${name} was not removed from the trip.` };
    if (await tryRemove(() => tripItemRepo.remove(confirmRemoveId), words)) setConfirmRemoveId(null);
  }, [confirmRemoveId, items, map, tryRemove]);

  const handleSaveChanges = useCallback(async () => {
    if (!id || saving) return;
    setSaving(true);
    const saved = await trySave(async () => {
      // Subtotal is auto-recalculated by the repository on item changes,
      // but force a recalc to be safe
      const allItems = await tripItemRepo.getByTrip(id);
      const { subtotal } = tripTotals(allItems);
      await tripRepo.updateSubtotal(id, subtotal);
    }, { left: "The changes to your trip were not saved." });
    setSaving(false);
    if (saved && alive()) leave(`/trips/${id}`);
  }, [id, saving, leave, trySave, alive]);

  if (!trip) {
    return (
      <div className="flex flex-col min-h-screen bg-gray-50 dark:bg-gray-900">
        <PageHeader title="Edit Trip" backTo={id ? `/trips/${id}` : "/trips"} />
        <main className="flex-1 flex items-center justify-center p-4">
          <p className="text-gray-500 dark:text-gray-400">
            {loading ? "Loading trip..." : "Trip not found."}
          </p>
        </main>
      </div>
    );
  }

  return (
    <div className="flex flex-col min-h-screen bg-gray-50 dark:bg-gray-900">
      <PageHeader title="Edit Trip" backTo={`/trips/${id}`} />

      <main className="flex-1 pb-[calc(var(--tt-nav-h)+6rem)]">
        {lastDiscarded && (
          <div className="px-4 py-2">
            <UndoNotice
              className="rounded-lg bg-gray-800 px-3 text-base text-white"
              onUndo={() => void handleUndoDiscard()}
            >
              Discarded the photo of {lastDiscarded.lookup.barcode}.
            </UndoNotice>
            <SaveError error={putBackError} className="pt-1" />
          </div>
        )}
        {/* Items list */}
        {items.length === 0 ? (
          <div className="p-4 text-center text-gray-500 dark:text-gray-400 text-sm">
            No items in this trip.
          </div>
        ) : (
          <div>
            {items.map((ti) => {
              if (ti.pending && lookups[ti.itemId]) {
                return (
                  <Fragment key={ti.id}>
                    <PendingLineRow
                      lookup={lookups[ti.itemId]}
                      onDiscard={(lookupId) => void handleDiscardPending(ti.id, lookupId)}
                      onRetry={(lookupId) => void handleRetryPending(ti.id, lookupId)}
                      quantity={ti.quantity}
                    />
                    <SaveError error={failedLineId === ti.id ? lineError : null} className="px-4 py-2" />
                  </Fragment>
                );
              }
              const item = map[ti.itemId];
              if (editingId === ti.id && editField) {
                return (
                  <div key={ti.id} className="bg-white dark:bg-gray-800 border-b dark:border-gray-700 px-4 py-3">
                    <p className="text-sm font-medium text-gray-900 dark:text-gray-100 mb-2">
                      {item?.name ?? "Unknown Item"}
                    </p>
                    <InlineEditor
                      notSaved={`The new ${editField === "price" ? "price" : item?.unitType === "per_lb" ? "weight" : "quantity"} of ${item?.name ?? "an item"} was not saved.`}
                      label={
                        editField === "price" ? "Price" : item?.unitType === "per_lb" ? "Weight (lb)" : "Qty"
                      }
                      value={
                        editField === "price"
                          ? ti.price
                          : item?.unitType === "per_lb"
                            ? (ti.weightLbs ?? ti.quantity)
                            : ti.quantity
                      }
                      onSave={(v) => handleSaveEdit(v, item?.unitType === "per_lb")}
                      onCancel={handleCancelEdit}
                      inputType={
                        editField === "price" ? "currency" : item?.unitType === "per_lb" ? "decimal" : "integer"
                      }
                    />
                  </div>
                );
              }
              return (
                <TripItemRow
                  key={ti.id}
                  tripItem={ti}
                  itemName={item?.name ?? "Unknown Item"}
                  unitType={item?.unitType ?? "each"}
                  editable
                  onEditPrice={handleEditPrice}
                  onEditQuantity={handleEditQuantity}
                  onRemove={handleRemove}
                />
              );
            })}
          </div>
        )}

        {/* Add item button */}
        <div className="flex gap-3 p-4">
          <button
            type="button"
            onClick={() => navigate(`/trips/${id}/edit/scan`)}
            className="flex-1 rounded-lg bg-blue-600 px-4 py-3 text-sm font-medium text-white hover:bg-blue-700 transition-colors cursor-pointer"
          >
            Scan
          </button>
          <button
            type="button"
            onClick={() => navigate(`/trips/${id}/edit/add`)}
            className="flex-1 rounded-lg border-2 border-dashed border-gray-300 dark:border-gray-600 px-4 py-3 text-sm font-medium text-blue-600 dark:text-blue-400 hover:border-blue-400 hover:bg-blue-50 transition-colors cursor-pointer"
          >
            + Add Item
          </button>
        </div>
      </main>

      {/* Save bar */}
      <div className="fixed bottom-(--tt-nav-h) left-0 right-0 z-10 bg-white dark:bg-gray-800 border-t dark:border-gray-700 px-4 py-3">
        <SaveError error={saveError} className="mb-2" />
        <button
          type="button"
          onClick={handleSaveChanges}
          disabled={saving}
          className="w-full rounded-lg bg-blue-600 px-4 py-3 text-sm font-semibold text-white hover:bg-blue-700 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {saving ? "Saving..." : "Save Changes"}
        </button>
      </div>

      {/* the scanner and its photo screen open over this page */}
      <Outlet />

      {/* Confirm remove dialog */}
      {confirmRemoveId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div className="bg-white dark:bg-gray-800 rounded-xl mx-4 p-6 max-w-sm w-full shadow-xl">
            <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100 mb-2">
              Remove Item
            </h2>
            <p className="text-sm text-gray-600 dark:text-gray-400 mb-6">
              Are you sure you want to remove{" "}
              <span className="font-medium">
                {map[
                  items.find((ti) => ti.id === confirmRemoveId)?.itemId ?? ""
                ]?.name ?? "this item"}
              </span>{" "}
              from the trip?
            </p>
            <SaveError error={removeError} className="mb-3" />
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => {
                  clearRemoveError();
                  setConfirmRemoveId(null);
                }}
                className="flex-1 rounded-lg border border-gray-300 dark:border-gray-600 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmRemove}
                className="flex-1 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 transition-colors cursor-pointer"
              >
                Remove
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
