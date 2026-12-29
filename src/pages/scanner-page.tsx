import { useState, useCallback, useRef } from "react";
import { useNavigate, useParams } from "react-router";
import { useAlive } from "pwa-kit/alive";
import { db } from "@/db/database";
import type { Item } from "@/contracts/types";
import { TripItemRepository } from "@/db/repositories/trip-item-repository";
import { isPrice } from "@/db/repositories/price-history-repository";
import { ScannerViewfinder } from "@/components/scanner/scanner-viewfinder";
import { formatCurrency } from "@/core/pricing";
import { useLeave } from "@/hooks/use-leave";

const tripItemRepo = new TripItemRepository();

export default function ScannerPage() {
  const navigate = useNavigate();
  const alive = useAlive();
  const leave = useLeave();
  // on an ended trip's Edit page the route names the trip; on the live trip it does not
  const { id: tripIdParam } = useParams<{ id: string }>();
  const basePath = tripIdParam ? `/trips/${tripIdParam}/edit` : "/trips/active";
  const [scannerActive, setScannerActive] = useState(true);
  const [foundItem, setFoundItem] = useState<Item | null>(null);
  const [quantity, setQuantity] = useState(1);
  const [weightLbs, setWeightLbs] = useState("");
  const [adding, setAdding] = useState(false);
  const savingRef = useRef(false);

  const handleBarcodeDetected = useCallback(
    async (barcode: string) => {
      if (foundItem) return; // already showing a result
      setScannerActive(false);

      const item = await db.items.where("barcode").equals(barcode).first();
      if (item) {
        setFoundItem(item);
      } else if (alive()) {
        navigate(`${basePath}/photo?barcode=${encodeURIComponent(barcode)}`);
      }
    },
    [foundItem, navigate, basePath, alive],
  );

  const handleAddToTrip = useCallback(async () => {
    if (!foundItem || adding || savingRef.current) return;
    savingRef.current = true;
    setAdding(true);

    try {
      const trip = tripIdParam
        ? await db.trips.get(tripIdParam)
        : await db.trips.where("status").equals("active").first();
      if (!trip) throw new Error(tripIdParam ? "Trip not found" : "No active trip");

      await tripItemRepo.addToTrip({
        tripId: trip.id,
        itemId: foundItem.id,
        price: foundItem.currentPrice,
        quantity,
        weightLbs:
          foundItem.unitType === "per_lb" && weightLbs
            ? parseFloat(weightLbs)
            : undefined,
        onSale: false,
      });

      setFoundItem(null);
      setQuantity(1);
      setWeightLbs("");
      setScannerActive(true);
    } catch (err) {
      console.error("Failed to add item to trip:", err);
      alert("Failed to add item. Please try again.");
    } finally {
      savingRef.current = false;
      setAdding(false);
    }
  }, [foundItem, quantity, weightLbs, adding, tripIdParam]);

  const handleClose = useCallback(() => {
    leave(basePath);
  }, [leave, basePath]);

  const handleScanAgain = useCallback(() => {
    setFoundItem(null);
    setQuantity(1);
    setWeightLbs("");
    setScannerActive(true);
  }, []);

  return (
    <div className="fixed inset-0 z-50 bg-black">
      <ScannerViewfinder
        onBarcodeDetected={handleBarcodeDetected}
        onClose={handleClose}
        isActive={scannerActive}
      />

      {/* Item found confirmation overlay */}
      {foundItem && (
        <div className="fixed inset-0 z-[60] flex items-end justify-center bg-black/50">
          <div className="bg-white dark:bg-gray-800 w-full max-w-lg rounded-t-2xl p-6 pb-[calc(var(--tt-bar-inset)+1.5rem)] space-y-4 animate-slide-up">
            <div className="flex items-start justify-between">
              <div>
                <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                  {foundItem.name}
                </h2>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
                  Barcode: {foundItem.barcode}
                </p>
              </div>
              <p className="text-xl font-bold text-green-600">
                {isPrice(foundItem.currentPrice)
                  ? formatCurrency(foundItem.currentPrice)
                  : "Not priced yet"}
              </p>
            </div>

            {isPrice(foundItem.currentPrice) && (
              <div className="text-xs text-gray-500 dark:text-gray-400">
                Last price: {formatCurrency(foundItem.currentPrice)} /{" "}
                {foundItem.unitType === "per_lb" ? "lb" : "each"}
              </div>
            )}

            {foundItem.unitType === "per_lb" ? (
              <div>
                <label
                  htmlFor="scanner-weight"
                  className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
                >
                  Weight (lbs)
                </label>
                <input
                  id="scanner-weight"
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={weightLbs}
                  onChange={(e) => setWeightLbs(e.target.value)}
                  placeholder="0.00"
                  className="w-full rounded-lg border border-gray-300 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                  autoFocus
                />
              </div>
            ) : (
              <div>
                <span
                  id="scanner-qty-label"
                  className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
                >
                  Quantity
                </span>
                <div
                  role="group"
                  aria-labelledby="scanner-qty-label"
                  className="flex items-center gap-3"
                >
                  <button
                    type="button"
                    onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                    className="w-10 h-10 rounded-lg border border-gray-300 dark:border-gray-600 flex items-center justify-center text-lg font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 cursor-pointer"
                  >
                    -
                  </button>
                  <span className="text-lg font-semibold text-gray-900 dark:text-gray-100 w-10 text-center">
                    {quantity}
                  </span>
                  <button
                    type="button"
                    onClick={() => setQuantity((q) => q + 1)}
                    className="w-10 h-10 rounded-lg border border-gray-300 dark:border-gray-600 flex items-center justify-center text-lg font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 cursor-pointer"
                  >
                    +
                  </button>
                </div>
              </div>
            )}

            <div className="flex gap-3 pt-2">
              <button
                type="button"
                onClick={handleScanAgain}
                className="flex-1 rounded-lg border border-gray-300 dark:border-gray-600 px-4 py-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors cursor-pointer"
              >
                Scan Again
              </button>
              <button
                type="button"
                onClick={handleAddToTrip}
                disabled={
                  adding ||
                  (foundItem.unitType === "per_lb" &&
                    (!weightLbs || parseFloat(weightLbs) <= 0))
                }
                className="flex-1 rounded-lg bg-green-600 px-4 py-3 text-sm font-medium text-white hover:bg-green-700 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {adding ? "Adding..." : "Add to Trip"}
              </button>
            </div>

            <button
              type="button"
              onClick={handleClose}
              className="w-full text-center text-sm text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300 py-1 cursor-pointer"
            >
              Close Scanner
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
