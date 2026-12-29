import { useLiveQuery } from "dexie-react-hooks";
import { Link, Outlet } from "react-router";
import { db } from "@/db/database";
import { formatCurrency } from "@/core/pricing";
import { UnpackFile, UnpackedNote } from "@/move/unpack-file";
import { storedPublicKeyHex } from "@/services/factory-service";
import { StatCard } from "@/components/data-display/stat-card";
import { TripCard } from "@/components/data-display/trip-card";
import { useYnabOn } from "@/settings/connections";
import { useFamilyFeed } from "@/sort/sort-context";
import { ApprovedForYou } from "@/sort/ApprovedForYou";
import { WaitingCard } from "@/sort/WaitingCard";
import { FailedWrites } from "@/sort/FailedWrites";
import { UnsavedCharges } from "@/sort/UnsavedCharges";
import { BudgetIdeas } from "@/ynab/BudgetIdeas";

export function HomePage() {
  const family = useFamilyFeed();
  const ynabOn = useYnabOn();
  const now = new Date();
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

  const activeTrip = useLiveQuery(() =>
    db.trips.where("status").equals("active").first()
  );

  const tripsThisMonth = useLiveQuery(
    () =>
      db.trips
        .where("startedAt")
        .aboveOrEqual(startOfMonth)
        .toArray(),
    [startOfMonth]
  );

  const completedTrips = useLiveQuery(() =>
    db.trips
      .where("status")
      .equals("completed")
      .reverse()
      .sortBy("startedAt")
  );

  const totalItems = useLiveQuery(() => db.items.count());

  const stores = useLiveQuery(() => db.stores.toArray());

  const storeMap = new Map(stores?.map((s) => [s.id, s.name]) ?? []);

  const monthTrips = tripsThisMonth ?? [];
  const tripsCount = monthTrips.length;
  const spentThisMonth = monthTrips.reduce(
    (sum, t) => sum + (t.actualTotal ?? t.scannedSubtotal),
    0
  );
  const completedMonthTrips = monthTrips.filter(
    (t) => t.status === "completed"
  );
  const averageTripTotal =
    completedMonthTrips.length > 0
      ? completedMonthTrips.reduce(
          (sum, t) => sum + (t.actualTotal ?? t.scannedSubtotal),
          0
        ) / completedMonthTrips.length
      : null;

  const recentTrips = (completedTrips ?? []).slice(0, 3);
  // a phone with no key yet may be a phone that has just moved here: offer the file the old address packed
  const noKeyYet = storedPublicKeyHex() === null;

  return (
    <div className="flex flex-col min-h-full">
      <header className="bg-blue-600 text-white px-4 py-6">
        <h1 className="text-2xl font-bold">TradeTracker</h1>
        <p className="text-blue-100 text-sm mt-1">
          Track what you spend
        </p>
      </header>

      <div className="flex-1 px-4 py-4 space-y-6">
        <UnpackedNote />
        {noKeyYet && (
          <UnpackFile
            trigger={(open, busy) => (
              <button
                type="button"
                disabled={busy}
                onClick={open}
                className="block w-full min-h-[44px] rounded-lg border border-dashed border-blue-300 dark:border-blue-600 px-4 py-2 text-center text-sm font-medium text-blue-600 dark:text-blue-400 disabled:opacity-50"
              >
                {busy ? "Unpacking…" : "Moving from the old address? Unpack"}
              </button>
            )}
          />
        )}
        <UnsavedCharges family={family} />
        <WaitingCard family={family} />
        <ApprovedForYou />
        <FailedWrites />
        {ynabOn && (
          <Link
            to="/cleanup"
            className="block w-full min-h-[44px] rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-4 py-3 text-center text-sm font-medium text-gray-800 dark:text-gray-100"
          >
            Clean up
          </Link>
        )}

        <BudgetIdeas />

        {activeTrip ? (
          <Link
            to="/trips/active"
            className="block w-full rounded-lg bg-green-600 px-4 py-3 text-center text-sm font-medium text-white hover:bg-green-700 transition-colors"
          >
            Resume Trip
          </Link>
        ) : (
          <Link
            to="/trips/new"
            className="block w-full rounded-lg bg-blue-600 px-4 py-3 text-center text-sm font-medium text-white hover:bg-blue-700 transition-colors"
          >
            Start New Trip
          </Link>
        )}

        <div className="grid grid-cols-2 gap-3">
          <StatCard label="Trips This Month" value={tripsCount} to="/trips/history" />
          <StatCard
            label="Spent on Trips"
            value={formatCurrency(spentThisMonth)}
            to="/reports/spending"
          />
          <StatCard label="Items Tracked" value={totalItems ?? 0} to="/items" />
          <StatCard
            label="Avg Trip Total"
            value={averageTripTotal === null ? null : formatCurrency(averageTripTotal)}
            to="/reports/spending"
          />
        </div>

        <section>
          <Link to="/trips/history" className="flex items-center justify-between mb-3 group">
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100 group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors">
              Recent Trips
            </h2>
            <span className="text-sm text-blue-600 dark:text-blue-400 group-hover:text-blue-700 dark:group-hover:text-blue-300">
              View all
            </span>
          </Link>

          {recentTrips.length === 0 ? (
            <Link
              to="/trips/new"
              className="block rounded-lg border border-dashed border-gray-300 dark:border-gray-600 p-6 text-center hover:border-blue-400 dark:hover:border-blue-500 transition-colors"
            >
              <p className="text-sm text-gray-500 dark:text-gray-400">
                No completed trips yet. Start your first trip!
              </p>
            </Link>
          ) : (
            <div className="space-y-3">
              {recentTrips.map((trip) => (
                <Link key={trip.id} to={`/trips/${trip.id}`}>
                  <TripCard
                    trip={trip}
                    storeName={storeMap.get(trip.storeId) ?? "Unknown Store"}
                  />
                </Link>
              ))}
            </div>
          )}
        </section>
      </div>
      <Outlet context={family} />
    </div>
  );
}
