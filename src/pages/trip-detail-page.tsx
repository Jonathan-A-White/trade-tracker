import { useState, useMemo, useRef } from "react";
import { useParams, Link, useNavigate } from "react-router";
import { useAlive } from "pwa-kit/alive";
import { firstErrors } from "@/core/file-errors";
import { localDay } from "@/core/local-day";
import { db } from "@/db/database";
import type { Item, UnitType } from "@/contracts/types";
import { TripRepository } from "@/db/repositories/trip-repository";
import { TripItemRepository } from "@/db/repositories/trip-item-repository";
import { ItemRepository } from "@/db/repositories/item-repository";
import { datePaid, isPrice } from "@/db/repositories/price-history-repository";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { PageHeader } from "@/components/layout/page-header";
import { formatCurrency } from "@/core/pricing";
import { tripTotals } from "@/core/trip-totals";
import { useTripLines } from "@/trips/use-trip-lines";
import { getTaxModule } from "@/core/tax";
import type { TaxEstimate } from "@/core/tax";
import {
  exportTripForAI,
  isManualBarcode,
  reimportTripFromAI,
  TRIP_NOT_IMPORTED,
  snapshotTrip,
  restoreTripSnapshot,
  type TripSnapshot,
  validateTripImportData,
} from "@/services/trip-exchange-service";
import { downloadAsFile } from "@/services/export-service";
import { PendingLineRow } from "@/components/data-display/pending-line-row";
import { ReceiptReconcileCard } from "@/components/data-display/receipt-reconcile-card";
import { FixUnknownItemModal } from "@/components/forms/fix-unknown-item-modal";
import { UndoNotice } from "@/components/undo-notice";
import { useUndo } from "@/hooks/use-undo";
import { SaveError } from "@/components/feedback/save-error";
import { DELETE_FAILED, EXPORT_FAILED, useSave, useSayIfLeft } from "@/hooks/use-save";

const tripRepo = new TripRepository();
const tripItemRepo = new TripItemRepository();
const itemRepo = new ItemRepository();

// the key the trip as it was before the last Replace is kept under
const REPLACED = "trip";

const TOTAL_NOT_SAVED = "The receipt's total was not saved.";

export default function TripDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const alive = useAlive();
  const sayIfLeft = useSayIfLeft();
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [fixingItem, setFixingItem] = useState<{
    lineId: string;
    itemId: string;
    price: number;
    item?: Item;
  } | null>(null);
  const [reimporting, setReimporting] = useState(false);
  const [reimportError, setReimportError] = useState<string | null>(null);
  const [reimportSuccess, setReimportSuccess] = useState<string | null>(null);
  const [pendingReimport, setPendingReimport] = useState<string | null>(null);
  // the trip as it was before the last "Replace", kept here for Undo and gone when he leaves the page
  const replaced = useUndo<TripSnapshot>(id);
  const replacedTrip = replaced.kept[REPLACED] ?? null;
  const reimportFileRef = useRef<HTMLInputElement>(null);

  const {
    trip,
    store,
    lines: items,
    itemsById: map,
    pendingByItemId: lookups,
    loading,
  } = useTripLines(id);

  const storeName = store?.name ?? "Unknown Store";

  const storeState = store?.state;
  const taxEstimate = useMemo((): TaxEstimate | null => {
    if (!storeState || loading) return null;
    const taxModule = getTaxModule(storeState);
    if (!taxModule) return null;

    const lineItems = items.map((ti) => {
      const item = map[ti.itemId];
      return {
        name: item?.name ?? "Unknown Item",
        lineTotal: ti.lineTotal,
        category: item?.category,
        taxOverride: ti.taxOverride,
      };
    });

    return taxModule.calculate(lineItems);
  }, [storeState, loading, items, map]);

  // Build a map from tripItem index to its tax line result
  const taxLineByIndex = useMemo(() => {
    if (!taxEstimate) return null;
    return taxEstimate.lines;
  }, [taxEstimate]);

  // the line whose tax tap was refused, so the error is drawn beside the button he tapped
  const { save: trySaveTax, error: taxError } = useSave();
  const [taxFailedId, setTaxFailedId] = useState<string | null>(null);
  const { save: tryDelete, error: deleteError, clearError: clearDeleteError } = useSave();
  // the receipt card gives the total once, so a refused one is kept here for him to save again
  const { save: trySaveTotal, error: totalError } = useSave();
  const [unsavedTotal, setUnsavedTotal] = useState<{ tripId: string; total: number } | null>(null);
  const { save: tryExport, error: exportError } = useSave();

  // a refusal is nothing to say when the trip holds that total: the receipt runner writes it with the answer
  const writeTotal = async (tripId: string, total: number) => {
    try {
      await tripRepo.setActualTotal(tripId, total);
    } catch (err) {
      if ((await db.trips.get(tripId))?.actualTotal !== total) throw err;
    }
  };

  const saveTotal = async (tripId: string, total: number) => {
    if (!(await trySaveTotal(() => writeTotal(tripId, total), { failed: TOTAL_NOT_SAVED, left: TOTAL_NOT_SAVED }))) setUnsavedTotal({ tripId, total });
  };

  const writeTax = async (tripItemId: string, currentTaxOverride: boolean | undefined, currentlyTaxable: boolean) => {
    if (currentTaxOverride !== undefined) {
      // Currently overridden — clear back to heuristic
      // Dexie ignores undefined in update(), so we modify the record directly
      const record = await db.tripItems.get(tripItemId);
      if (record) {
        delete record.taxOverride;
        await db.tripItems.put(record);
      }
    } else {
      // Currently using heuristic — flip to explicit override
      await tripItemRepo.update(tripItemId, { taxOverride: !currentlyTaxable });
    }
  };

  const handleToggleTax = async (tripItemId: string, currentTaxOverride: boolean | undefined, currentlyTaxable: boolean) => {
    setTaxFailedId(null);
    if (!(await trySaveTax(() => writeTax(tripItemId, currentTaxOverride, currentlyTaxable), { left: "The tax setting was not saved." }))) setTaxFailedId(tripItemId);
  };

  function handleReimportFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    setReimportError(null);
    setReimportSuccess(null);
    replaced.drop(REPLACED);
    const file = e.target.files?.[0];
    if (!file || !id) return;

    const reader = new FileReader();
    reader.onload = async (event) => {
      const text = event.target?.result as string;
      try {
        const parsed = JSON.parse(text);
        const validation = validateTripImportData(parsed);
        if (!validation.valid) {
          setReimportError(`Invalid file: ${firstErrors(validation.errors)}`);
          return;
        }
        // the file is good; the trip's items are replaced only after he says so
        setPendingReimport(text);
      } catch {
        setReimportError("Could not parse file. Make sure it is valid JSON.");
      }
    };
    reader.readAsText(file);
  }

  function cancelReimport() {
    setPendingReimport(null);
    if (reimportFileRef.current) reimportFileRef.current.value = "";
  }

  async function undoReimport() {
    const snapshot = replacedTrip;
    if (!snapshot) return;
    setReimportError(null);
    setReimporting(true);
    const write = () => restoreTripSnapshot(snapshot);
    try {
      await write();
      replaced.drop(REPLACED);
      setReimportSuccess("Trip put back as it was.");
    } catch (err) {
      console.error(err);
      if (sayIfLeft(err, "The trip was not put back as it was.", write)) return;
      // the put back is one transaction, so a refusal leaves the phone as it was
      setReimportError("The trip was not put back as it was. Nothing on this phone was changed.");
    } finally {
      setReimporting(false);
    }
  }

  async function confirmReimport() {
    const text = pendingReimport;
    setPendingReimport(null);
    if (text === null || !id) return;
    setReimporting(true);
    const write = () => reimportTripFromAI(id, text);
    try {
      const before = await snapshotTrip(id);
      const result = await write();
      replaced.keep(REPLACED, { ...before, itemChanges: result.itemChanges });
      const parts: string[] = [];
      if (result.itemsMatched > 0) parts.push(`${result.itemsMatched} matched`);
      if (result.itemsCreated > 0) parts.push(`${result.itemsCreated} created`);
      if (result.itemsMissingBarcode > 0) parts.push(`${result.itemsMissingBarcode} need barcodes`);
      setReimportSuccess(`Trip reimported! ${parts.join(", ")}`);
    } catch (err) {
      console.error(err);
      if (sayIfLeft(err, "The trip was not reimported.", write)) return;
      setReimportError(TRIP_NOT_IMPORTED);
    } finally {
      setReimporting(false);
      if (reimportFileRef.current) reimportFileRef.current.value = "";
    }
  }

  if (!trip) {
    return (
      <div className="flex flex-col min-h-screen bg-gray-50 dark:bg-gray-900">
        <PageHeader title="Trip Details" backTo="/trips/history" />
        <main className="flex-1 flex items-center justify-center p-4">
          <p className="text-gray-500 dark:text-gray-400">
            {loading ? "Loading trip..." : "Trip not found."}
          </p>
        </main>
      </div>
    );
  }

  const scannedSubtotal = trip.scannedSubtotal;
  const actualTotal = trip.actualTotal;
  const { bottleDeposits } = tripTotals(items);
  const estimatedTotal =
    (taxEstimate ? scannedSubtotal + taxEstimate.totalTax : scannedSubtotal) +
    bottleDeposits;
  const difference =
    actualTotal !== undefined ? actualTotal - estimatedTotal : undefined;

  const tripDate = new Date(trip.startedAt).toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  return (
    <div className="flex flex-col min-h-screen bg-gray-50 dark:bg-gray-900">
      <PageHeader
        title={loading ? "Loading..." : storeName}
        backTo="/trips/history"
        rightAction={
          <Link
            to={`/trips/${id}/edit`}
            className="text-sm font-medium text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300"
          >
            Edit
          </Link>
        }
      />

      <main className="flex-1 p-4 space-y-4">
        {/* The live trip reached by its address: say so, and lead back to it */}
        {trip.status === "active" && (
          <div className="rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-900/30 p-4 space-y-3">
            <p className="text-sm font-semibold text-blue-800 dark:text-blue-200">
              In progress: this trip has not ended
            </p>
            <Link
              to="/trips/active"
              className="block w-full rounded-lg bg-blue-600 px-4 py-3 text-center text-sm font-medium text-white hover:bg-blue-700 transition-colors"
            >
              Back to the trip
            </Link>
          </div>
        )}

        {/* Summary */}
        <div className="bg-white dark:bg-gray-800 rounded-lg border dark:border-gray-700 p-4 space-y-3">
          <p className="text-sm text-gray-500 dark:text-gray-400">{tripDate}</p>

          <div className="grid grid-cols-2 gap-4 pt-2">
            <div>
              <p className="text-xs text-gray-500 dark:text-gray-400">Scanned Subtotal</p>
              <p className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                {formatCurrency(scannedSubtotal)}
              </p>
            </div>
            <div>
              <p className="text-xs text-gray-500 dark:text-gray-400">Actual Total</p>
              <p className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                {actualTotal !== undefined ? formatCurrency(actualTotal) : "--"}
              </p>
            </div>
          </div>

          {(taxEstimate || bottleDeposits > 0) && (
            <div className="space-y-2 text-sm border-t dark:border-gray-700 pt-3">
              {taxEstimate && (
                <>
                  <div className="flex justify-between">
                    <span className="text-gray-500 dark:text-gray-400">Tax-exempt items</span>
                    <span className="text-gray-900 dark:text-gray-100">{formatCurrency(taxEstimate.exemptAmount)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500 dark:text-gray-400">Taxable items</span>
                    <span className="text-gray-900 dark:text-gray-100">{formatCurrency(taxEstimate.taxableAmount)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500 dark:text-gray-400">
                      Est. tax ({(taxEstimate.lines.find((l) => l.taxable)?.taxRate ?? 0) * 100}%)
                    </span>
                    <span className="font-medium text-gray-900 dark:text-gray-100">{formatCurrency(taxEstimate.totalTax)}</span>
                  </div>
                </>
              )}
              {bottleDeposits > 0 && (
                <div className="flex justify-between">
                  <span className="text-gray-500 dark:text-gray-400">Bottle deposits</span>
                  <span className="font-medium text-gray-900 dark:text-gray-100">{formatCurrency(bottleDeposits)}</span>
                </div>
              )}
              <div className="flex justify-between font-medium">
                <span className="text-gray-700 dark:text-gray-300">Estimated Total</span>
                <span className="text-gray-900 dark:text-gray-100">{formatCurrency(estimatedTotal)}</span>
              </div>
            </div>
          )}

          {difference !== undefined && (
            <div
              className={`rounded-lg px-3 py-2 ${
                Math.abs(difference) < 1
                  ? "bg-green-50 dark:bg-green-900/30"
                  : Math.abs(difference) < 5
                    ? "bg-yellow-50 dark:bg-yellow-900/30"
                    : "bg-red-50 dark:bg-red-900/30"
              }`}
            >
              <div className="flex items-center justify-between">
                <p className="text-sm font-medium text-gray-700 dark:text-gray-300">Difference</p>
                <p
                  className={`text-sm font-bold ${
                    Math.abs(difference) < 1
                      ? "text-green-600 dark:text-green-400"
                      : Math.abs(difference) < 5
                        ? "text-yellow-600"
                        : "text-red-600 dark:text-red-400"
                  }`}
                >
                  {difference >= 0 ? "+" : ""}
                  {formatCurrency(difference)}
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Items list */}
        <div className="bg-white dark:bg-gray-800 rounded-lg border dark:border-gray-700 overflow-hidden">
          <div className="px-4 py-3 border-b dark:border-gray-700">
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
              Items ({items.length})
            </h2>
          </div>

          {items.length === 0 ? (
            <div className="px-4 py-6 text-center text-sm text-gray-500 dark:text-gray-400">
              No items in this trip.
            </div>
          ) : (
            <ul className="divide-y dark:divide-gray-700">
              {items.map((ti, idx) => {
                if (ti.pending && lookups[ti.itemId]) {
                  return (
                    <li key={ti.id}>
                      <PendingLineRow lookup={lookups[ti.itemId]} quantity={ti.quantity} />
                    </li>
                  );
                }
                const item = map[ti.itemId];
                const quantityDisplay =
                  item?.unitType === "per_lb" && ti.weightLbs !== undefined
                    ? `${ti.weightLbs.toFixed(2)} lbs`
                    : `x${ti.quantity}`;

                const isUnknown = !item;
                const hasManualBarcode = item && isManualBarcode(item.barcode);
                const needsFix = isUnknown || hasManualBarcode;

                const taxLine = taxLineByIndex?.[idx];
                const isTaxable = taxLine?.taxable ?? false;
                const hasOverride = ti.taxOverride !== undefined;

                return (
                  <li key={ti.id} className="px-4 py-3">
                    <div className="flex items-center justify-between">
                      <div className="flex-1 min-w-0">
                        {needsFix ? (
                          <button
                            type="button"
                            onClick={() =>
                              setFixingItem({
                                lineId: ti.id,
                                itemId: ti.itemId,
                                price: ti.price,
                                item: item ?? undefined,
                              })
                            }
                            className="text-sm font-medium text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300 hover:underline truncate block text-left cursor-pointer"
                          >
                            {item?.name ?? "Unknown Item"}
                          </button>
                        ) : (
                          <Link
                            to={`/items/${ti.itemId}`}
                            className="text-sm font-medium text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300 hover:underline truncate block"
                          >
                            {item.name}
                          </Link>
                        )}
                        <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                          {isPrice(ti.price)
                            ? `${formatCurrency(ti.price)} / ${item?.unitType === "per_lb" ? "lb" : "each"}`
                            : "Not priced yet"}{" "}
                          {quantityDisplay}
                          {ti.bottleDeposit !== undefined && ti.bottleDeposit > 0 && (
                            <span className="ml-1 text-teal-600 dark:text-teal-400 font-medium">
                              +DEP {formatCurrency(ti.bottleDeposit)}
                            </span>
                          )}
                          {ti.onSale && (
                            <span className="ml-1 text-orange-600 dark:text-orange-400 font-medium">
                              SALE
                            </span>
                          )}
                          {isUnknown && (
                            <span className="ml-1 text-yellow-600 dark:text-yellow-400 font-medium">
                              TAP TO FIX
                            </span>
                          )}
                          {hasManualBarcode && (
                            <span className="ml-1 text-purple-600 dark:text-purple-400 font-medium">
                              NO BARCODE
                            </span>
                          )}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 ml-3">
                        {taxLine && (
                          <button
                            type="button"
                            onClick={() => handleToggleTax(ti.id, ti.taxOverride, taxLine.taxable)}
                            className={`px-1.5 py-0.5 rounded text-[10px] font-bold leading-tight cursor-pointer border ${
                              isTaxable
                                ? hasOverride
                                  ? "bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300 border-red-300 dark:border-red-700 ring-1 ring-red-400 dark:ring-red-600"
                                  : "bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300 border-red-300 dark:border-red-700"
                                : hasOverride
                                  ? "bg-gray-100 dark:bg-gray-700 text-gray-400 dark:text-gray-500 border-gray-300 dark:border-gray-600 ring-1 ring-gray-400 dark:ring-gray-500"
                                  : "bg-gray-100 dark:bg-gray-700 text-gray-400 dark:text-gray-500 border-gray-200 dark:border-gray-600"
                            }`}
                            title={
                              isTaxable
                                ? hasOverride ? "Taxable (manual) — tap to reset" : "Taxable — tap to mark exempt"
                                : hasOverride ? "Exempt (manual) — tap to reset" : "Exempt — tap to mark taxable"
                            }
                          >
                            {isTaxable ? "TAX" : "EX"}
                          </button>
                        )}
                        <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
                          {isPrice(ti.price) ? formatCurrency(ti.lineTotal) : "–"}
                        </p>
                      </div>
                    </div>
                    {taxFailedId === ti.id && <SaveError error={taxError} className="mt-1" />}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* A finished trip takes a receipt too: the same factory read as End Trip */}
        {trip.status === "completed" && (
          <ReceiptReconcileCard
            tripId={trip.id}
            onTotal={(total) => void saveTotal(trip.id, total)}
          />
        )}
        {totalError && unsavedTotal?.tripId === trip.id && (
          <div className="space-y-2">
            <SaveError error={totalError} />
            <button
              type="button"
              onClick={() => void saveTotal(unsavedTotal.tripId, unsavedTotal.total)}
              className="w-full rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 px-4 py-3 text-sm font-medium"
            >
              Save the total
            </button>
          </div>
        )}

        {/* Export for AI */}
        <button
          type="button"
          onClick={() => {
            if (!id) return;
            void tryExport(
              async () => {
                const json = await exportTripForAI(id);
                const timestamp = localDay(new Date());
                downloadAsFile(
                  json,
                  `trip-export-${timestamp}.json`,
                  "application/json",
                );
              },
              { failed: EXPORT_FAILED, left: "The trip was not exported." },
            );
          }}
          className="w-full flex items-center justify-center gap-2 rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 px-4 py-3 text-sm font-medium hover:bg-gray-50 dark:hover:bg-gray-700 active:bg-gray-100 transition-colors cursor-pointer"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
          </svg>
          Export for AI
        </button>
        <SaveError error={exportError} />

        {/* Import from AI */}
        <label
          className={`w-full flex items-center justify-center gap-2 rounded-lg border border-purple-300 dark:border-purple-600 text-purple-700 dark:text-purple-300 px-4 py-3 text-sm font-medium hover:bg-purple-50 dark:hover:bg-purple-900/20 active:bg-purple-100 transition-colors cursor-pointer ${reimporting ? "opacity-50 pointer-events-none" : ""}`}
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="17 8 12 3 7 8" />
            <line x1="12" y1="3" x2="12" y2="15" />
          </svg>
          {reimporting ? "Importing..." : "Import from AI"}
          <input
            ref={reimportFileRef}
            type="file"
            accept=".json"
            onChange={handleReimportFileSelect}
            disabled={reimporting}
            className="hidden"
          />
        </label>

        <ConfirmDialog
          open={pendingReimport !== null}
          title="Replace this trip's items?"
          message="The items on this trip are replaced by the ones in the file."
          confirmLabel="Replace"
          cancelLabel="Cancel"
          variant="danger"
          onConfirm={() => void confirmReimport()}
          onCancel={cancelReimport}
        />

        {reimportError && (
          <p className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/30 rounded-lg p-3">
            {reimportError}
          </p>
        )}
        {reimportSuccess && (
          <UndoNotice
            className="text-sm text-green-600 dark:text-green-400 bg-green-50 dark:bg-green-900/30 rounded-lg p-3"
            disabled={reimporting}
            onUndo={replacedTrip ? () => void undoReimport() : undefined}
          >
            {reimportSuccess}
          </UndoNotice>
        )}

        {/* Delete Trip */}
        <div className="pt-2">
          {!showDeleteConfirm ? (
            <button
              onClick={() => setShowDeleteConfirm(true)}
              className="w-full rounded-lg border border-red-300 dark:border-red-700 px-4 py-3 text-sm font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors"
            >
              Delete Trip
            </button>
          ) : (
            <div className="rounded-lg border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-900/20 p-4 space-y-3">
              <p className="text-sm text-red-700 dark:text-red-300">
                Delete this trip and all its items? This cannot be undone.
              </p>
              <SaveError error={deleteError} />
              <div className="flex gap-3">
                <button
                  onClick={() => {
                    clearDeleteError();
                    setShowDeleteConfirm(false);
                  }}
                  className="flex-1 rounded-lg border border-gray-300 dark:border-gray-600 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={async () => {
                    if (id && (await tryDelete(() => tripRepo.delete(id), { failed: DELETE_FAILED, left: store ? `The trip at ${store.name} was not deleted.` : "The trip was not deleted." })) && alive()) {
                      navigate("/trips/history", { replace: true });
                    }
                  }}
                  className="flex-1 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 transition-colors"
                >
                  Delete
                </button>
              </div>
            </div>
          )}
        </div>
      </main>

      {fixingItem && (
        <FixUnknownItemModal
          itemId={fixingItem.itemId}
          currentPrice={fixingItem.price}
          existingName={fixingItem.item?.name}
          existingBarcode={fixingItem.item?.barcode}
          existingUnitType={fixingItem.item?.unitType}
          existingCategory={fixingItem.item?.category}
          onCancel={() => setFixingItem(null)}
          onSave={async (data) => {
            if (fixingItem.item) {
              // the price is this trip's line's, not one he typed: it is the item's only if nothing priced it since
              const { isCurrent } = await datePaid(data.itemId, trip ?? undefined, Date.now(), fixingItem.lineId);
              await itemRepo.update(data.itemId, {
                name: data.name,
                barcode: data.barcode,
                ...(isCurrent && isPrice(data.currentPrice) ? { currentPrice: data.currentPrice } : {}),
                unitType: data.unitType as UnitType,
                category: data.category || undefined,
              });
            } else {
              await db.items.put({
                id: data.itemId,
                name: data.name,
                barcode: data.barcode,
                currentPrice: data.currentPrice,
                unitType: data.unitType as UnitType,
                category: data.category || undefined,
                createdAt: Date.now(),
                updatedAt: Date.now(),
              });
            }
            setFixingItem(null);
          }}
        />
      )}
    </div>
  );
}
