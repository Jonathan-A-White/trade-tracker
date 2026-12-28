import { useState } from "react";
import { SaveError } from "@/components/feedback/save-error";
import { db } from "@/db/database";
import { useSave } from "@/hooks/use-save";
import { browserStorage } from "@/services/factory-service";
import { disconnectYnab } from "@/ynab/disconnect";
import { announceDataCleared } from "../data-cleared";
import { forgetDeviceData } from "../forget-device-data";
import { ConfirmModal, SectionCard, SectionNote, SuccessNote } from "../parts";

// true whichever step was refused: the database, or YNAB's disconnect after the database was cleared
const CLEAR_FAILED = "Clear All Data did not finish. Please try again.";
// the notice's button deletes without asking again, so its words say so
const CLEAR_FAILED_LEFT = "Clear All Data did not finish. Try again deletes all your data.";

async function clearAllData(): Promise<void> {
  await db.transaction(
    "rw",
    [db.stores, db.items, db.trips, db.tripItems, db.priceHistory, db.ynabPayeeRules, db.ynabRuleApprovals, db.checkImages],
    async () => {
      await db.stores.clear();
      await db.items.clear();
      await db.trips.clear();
      await db.tripItems.clear();
      await db.priceHistory.clear();
      // his payee rules (Clean up's "Always") go with the rest of his data
      await db.ynabPayeeRules.clear();
      await db.ynabRuleApprovals.clear();
      // and the check images kept for Clean up
      await db.checkImages.clear();
    },
  );
  forgetDeviceData();
  try {
    // YNAB goes Off with its sealed token and cached lists, so nothing of it outlives the data
    await disconnectYnab(browserStorage());
  } finally {
    // the data is gone whatever YNAB's disconnect did, so the other sections read again
    announceDataCleared();
  }
}

export function DangerZoneSection() {
  const [showConfirm, setShowConfirm] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [cleared, setCleared] = useState(false);
  const { save, error } = useSave();

  async function handleClearData() {
    setClearing(true);
    const done = await save(clearAllData, { failed: CLEAR_FAILED, left: CLEAR_FAILED_LEFT });
    setClearing(false);
    // closed either way, so a refusal is read on the page and not behind the question
    setShowConfirm(false);
    if (done) setCleared(true);
  }

  return (
    <>
      <SectionCard title="Danger Zone">
        <SectionNote>
          Permanently delete all stores, items, trips, and price history.
          This cannot be undone.
        </SectionNote>
        {cleared ? (
          <SuccessNote>All data has been cleared.</SuccessNote>
        ) : (
          <button
            type="button"
            onClick={() => setShowConfirm(true)}
            className="w-full rounded-lg border border-red-300 dark:border-red-600 text-red-600 dark:text-red-400 px-4 py-2.5 text-sm font-medium hover:bg-red-50 dark:hover:bg-red-900/30 active:bg-red-100 transition-colors cursor-pointer"
          >
            Clear All Data
          </button>
        )}
        <SaveError error={error} />
      </SectionCard>

      {showConfirm && (
        <ConfirmModal
          title="Clear All Data?"
          message="This will permanently delete all your stores, items, trips, and price history. Consider exporting a backup first."
          confirmLabel={clearing ? "Clearing..." : "Delete Everything"}
          confirmClass="bg-red-600 hover:bg-red-700 disabled:opacity-50"
          confirmDisabled={clearing}
          onCancel={() => setShowConfirm(false)}
          onConfirm={handleClearData}
        />
      )}
    </>
  );
}
