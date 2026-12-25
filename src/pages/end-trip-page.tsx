import { useState, useMemo, useCallback, useRef } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useNavigate } from "react-router";
import { useAlive } from "pwa-kit/alive";
import { useSayIfLeft } from "@/hooks/use-save";
import { TripRepository } from "@/db/repositories/trip-repository";
import { PageHeader } from "@/components/layout/page-header";
import { PendingLineRow } from "@/components/data-display/pending-line-row";
import { ReceiptReconcileCard } from "@/components/data-display/receipt-reconcile-card";
import { useTripLines } from "@/trips/use-trip-lines";
import { useUnreadableNumber } from "@/hooks/use-unreadable-number";
import { formatCurrency } from "@/core/pricing";
import { countsTowardTotal, tripTotals } from "@/core/trip-totals";
import { getTaxModule } from "@/core/tax";
import type { TaxEstimate } from "@/core/tax";

const tripRepo = new TripRepository();

export default function EndTripPage() {
  const navigate = useNavigate();
  const alive = useAlive();
  const sayIfLeft = useSayIfLeft();
  const [typedTotal, setReceiptTotal] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const savingRef = useRef(false);
  const {
    boxRef: totalRef,
    lineId: totalLineId,
    refused: totalRefused,
    refuses: refusesTotal,
    clear: clearTotalLine,
  } = useUnreadableNumber();

  const trip = useLiveQuery(() => tripRepo.getActive(), []);
  const {
    store,
    lines: tripItems,
    itemsById,
    pendingByItemId: lookups,
    loading,
  } = useTripLines(trip?.id);

  // coming back to End Trip: until he types one, the Receipt Total is the one the last receipt read
  const savedReceiptTotal = trip?.receiptReconcile?.total ?? null;
  const receiptTotal =
    typedTotal ?? (savedReceiptTotal !== null ? savedReceiptTotal.toFixed(2) : "");

  const storeName = store?.name ?? "Unknown Store";

  // Calculate tax estimate if a tax module is available for this store's state
  const storeState = store?.state;
  const taxEstimate = useMemo((): TaxEstimate | null => {
    if (!storeState || loading) return null;
    const taxModule = getTaxModule(storeState);
    if (!taxModule) return null;

    const lineItems = tripItems.map((ti) => {
      const item = itemsById[ti.itemId];
      return {
        name: item?.name ?? "Unknown Item",
        lineTotal: ti.lineTotal,
        category: item?.category,
        taxOverride: ti.taxOverride,
      };
    });

    return taxModule.calculate(lineItems);
  }, [storeState, loading, tripItems, itemsById]);

  const receiptValue = parseFloat(receiptTotal) || 0;
  const scannedSubtotal = trip?.scannedSubtotal ?? 0;
  const { bottleDeposits } = tripTotals(tripItems);
  const estimatedTotal =
    (taxEstimate ? scannedSubtotal + taxEstimate.totalTax : scannedSubtotal) +
    bottleDeposits;
  const difference = receiptValue - estimatedTotal;
  const absDifference = Math.abs(difference);

  const diffColorClass = useMemo(() => {
    if (!receiptTotal) return "text-gray-400 dark:text-gray-500";
    if (absDifference < 1) return "text-green-600 dark:text-green-400";
    if (absDifference < 5) return "text-yellow-600";
    return "text-red-600 dark:text-red-400";
  }, [receiptTotal, absDifference]);

  const diffBgClass = useMemo(() => {
    if (!receiptTotal) return "bg-gray-50 dark:bg-gray-800";
    if (absDifference < 1) return "bg-green-50 dark:bg-green-900/30";
    if (absDifference < 5) return "bg-yellow-50 dark:bg-yellow-900/30";
    return "bg-red-50 dark:bg-red-900/30";
  }, [receiptTotal, absDifference]);

  const handleSaveTrip = useCallback(async () => {
    if (!trip || savingRef.current || refusesTotal()) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    // what is being saved stays in the box, even when the receipt's total lands in the trip meanwhile
    setReceiptTotal(receiptTotal);
    const write = () => tripRepo.complete(trip.id, receiptTotal ? receiptValue : undefined);
    try {
      await write();
      if (alive()) navigate("/");
    } catch (error) {
      console.error("Failed to save trip:", error);
      const words = store ? `The trip at ${store.name} was not saved.` : "Your trip was not saved.";
      if (sayIfLeft(error, words, write)) return;
      setSaveError("Failed to save trip. Please try again.");
      savingRef.current = false;
      setSaving(false);
    }
  }, [trip, receiptTotal, receiptValue, store, navigate, alive, sayIfLeft, refusesTotal]);

  if (!trip) {
    return (
      <div className="flex flex-col min-h-screen bg-gray-50 dark:bg-gray-900">
        <PageHeader title="End Trip" backTo="/trips/active" />
        <main className="flex-1 flex items-center justify-center p-4">
          <p className="text-gray-500 dark:text-gray-400">No active trip found.</p>
        </main>
      </div>
    );
  }

  const itemCount = tripItems.filter(countsTowardTotal).length;
  const pendingLines = tripItems.filter(
    (ti) => ti.pending && lookups[ti.itemId],
  );
  const tripDate = new Date(trip.startedAt).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });

  return (
    <div className="flex flex-col min-h-screen bg-gray-50 dark:bg-gray-900">
      <PageHeader title="End Trip" backTo="/trips/active" />

      <main className="flex-1 p-4 space-y-6">
        {/* Trip summary */}
        <div className="bg-white dark:bg-gray-800 rounded-lg border dark:border-gray-700 p-4 space-y-3">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Trip Summary</h2>
          <div className="grid grid-cols-2 gap-3 text-sm">
            <div>
              <p className="text-gray-500 dark:text-gray-400">Store</p>
              <p className="font-medium text-gray-900 dark:text-gray-100">{storeName}</p>
            </div>
            <div>
              <p className="text-gray-500 dark:text-gray-400">Date</p>
              <p className="font-medium text-gray-900 dark:text-gray-100">{tripDate}</p>
            </div>
            <div>
              <p className="text-gray-500 dark:text-gray-400">Items</p>
              <p className="font-medium text-gray-900 dark:text-gray-100">{itemCount}</p>
            </div>
            <div>
              <p className="text-gray-500 dark:text-gray-400">Scanned Subtotal</p>
              <p className="font-medium text-gray-900 dark:text-gray-100">
                {formatCurrency(scannedSubtotal)}
              </p>
            </div>
          </div>
        </div>

        {/* Lines still waiting on a lookup: not in the totals until they have a price */}
        {pendingLines.length > 0 && (
          <div className="bg-white dark:bg-gray-800 rounded-lg border dark:border-gray-700 overflow-hidden">
            <h2 className="px-4 pt-4 pb-2 text-sm font-semibold text-gray-900 dark:text-gray-100">
              Not priced yet
            </h2>
            {pendingLines.map((ti) => (
              <PendingLineRow key={ti.id} lookup={lookups[ti.itemId]} quantity={ti.quantity} />
            ))}
          </div>
        )}

        {/* Tax estimate */}
        {taxEstimate && (
          <div className="bg-white dark:bg-gray-800 rounded-lg border dark:border-gray-700 p-4 space-y-3">
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
              Estimated Tax ({taxEstimate.moduleName})
            </h2>
            <div className="space-y-2 text-sm">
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
                  Tax ({(taxEstimate.lines.find((l) => l.taxable)?.taxRate ?? 0) * 100}%)
                </span>
                <span className="font-medium text-gray-900 dark:text-gray-100">{formatCurrency(taxEstimate.totalTax)}</span>
              </div>
              {bottleDeposits > 0 && (
                <div className="flex justify-between">
                  <span className="text-gray-500 dark:text-gray-400">Bottle deposits</span>
                  <span className="font-medium text-gray-900 dark:text-gray-100">{formatCurrency(bottleDeposits)}</span>
                </div>
              )}
              <div className="border-t dark:border-gray-700 pt-2 flex justify-between font-medium">
                <span className="text-gray-700 dark:text-gray-300">Estimated Total</span>
                <span className="text-gray-900 dark:text-gray-100">{formatCurrency(estimatedTotal)}</span>
              </div>
            </div>
          </div>
        )}

        {/* Photograph the receipt: the factory updates the lines' prices and the total */}
        <ReceiptReconcileCard
          tripId={trip.id}
          onTotal={(total) => {
            if (savingRef.current) return;
            clearTotalLine();
            setReceiptTotal(total.toFixed(2));
          }}
        />

        {/* Receipt total input */}
        <div className="bg-white dark:bg-gray-800 rounded-lg border dark:border-gray-700 p-4 space-y-3">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
            Receipt Total
          </h2>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            Enter the total from your receipt to compare with {taxEstimate ? "estimated" : "scanned"} total.
          </p>
          <div className="relative">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xl text-gray-400 dark:text-gray-500">
              $
            </span>
            <input
              ref={totalRef}
              onInput={clearTotalLine}
              aria-invalid={totalRefused || undefined}
              aria-describedby={totalRefused ? totalLineId : undefined}
              type="number"
              step="0.01"
              min="0"
              value={receiptTotal}
              disabled={saving}
              onChange={(e) => setReceiptTotal(e.target.value)}
              placeholder="0.00"
              className="w-full rounded-lg border border-gray-300 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100 pl-8 pr-3 py-4 text-3xl font-bold text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent text-right disabled:opacity-50"
              autoFocus
            />
          </div>
          {totalRefused && (
            <p id={totalLineId} role="alert" className="text-sm text-red-600 dark:text-red-400">
              Type a total
            </p>
          )}
        </div>

        {/* Live difference */}
        <div className={`rounded-lg border dark:border-gray-700 p-4 ${diffBgClass}`}>
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium text-gray-700 dark:text-gray-300">Difference</p>
            <p className={`text-xl font-bold ${diffColorClass}`}>
              {receiptTotal
                ? `${difference >= 0 ? "+" : ""}${formatCurrency(difference)}`
                : "--"}
            </p>
          </div>
          {receiptTotal && (
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
              {absDifference < 1
                ? "Great match! Receipt and scanned totals are very close."
                : absDifference < 5
                  ? "Slight difference. You may have missed an item or a price changed."
                  : "Large difference. Review your items for missing or incorrect prices."}
            </p>
          )}
        </div>

        {/* Error message */}
        {saveError && (
          <div className="rounded-lg border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-900/30 p-3">
            <p className="text-sm text-red-700 dark:text-red-300">{saveError}</p>
          </div>
        )}

        {/* Action buttons */}
        <div className="space-y-3 pt-2">
          <button
            type="button"
            onClick={handleSaveTrip}
            disabled={saving}
            className="w-full rounded-lg bg-green-600 px-4 py-3 text-sm font-semibold text-white hover:bg-green-700 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {saving ? "Saving..." : "Save Trip"}
          </button>
          <button
            type="button"
            onClick={() => navigate("/trips/active")}
            className="w-full rounded-lg border border-gray-300 dark:border-gray-600 px-4 py-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors cursor-pointer"
          >
            Keep Shopping
          </button>
        </div>
      </main>
    </div>
  );
}
