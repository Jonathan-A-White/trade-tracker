import { useState } from "react";
import { useParams } from "react-router";
import { useAlive } from "pwa-kit/alive";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "@/db/database";
import { PageHeader } from "@/components/layout/page-header";
import { StoreForm } from "@/components/forms/store-form";
import { StoreRepository, storeInUseMessage } from "@/db/repositories/store-repository";
import { SaveError } from "@/components/feedback/save-error";
import { DELETE_FAILED, useSave } from "@/hooks/use-save";
import { useLeave } from "@/hooks/use-leave";

const storeRepo = new StoreRepository();

export function EditStorePage() {
  const { id } = useParams<{ id: string }>();
  const leave = useLeave();
  const alive = useAlive();
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const { save: tryDelete, error: deleteError, clearError: clearDeleteError } = useSave();

  const store = useLiveQuery(() => {
    if (!id) return undefined;
    return db.stores.get(id);
  }, [id]);
  // undefined while it is being counted, when neither the line nor the button is drawn
  const uses = useLiveQuery(() => (id ? storeRepo.uses(id) : undefined), [id]);
  const inUse = uses && storeInUseMessage(uses);

  async function handleSubmit(values: { name: string; city: string; state: string; notes: string }) {
    if (!id) return;
    await storeRepo.update(id, {
      name: values.name,
      city: values.city || undefined,
      state: values.state || undefined,
      notes: values.notes || undefined,
    });
    if (alive()) leave("/stores");
  }

  async function handleDelete() {
    if (!id) return;
    const words = { failed: DELETE_FAILED, left: `The store ${store?.name ?? ""} was not deleted.` };
    if ((await tryDelete(() => storeRepo.delete(id), words)) && alive()) leave("/stores");
  }

  if (store === undefined) {
    return (
      <div className="flex flex-col min-h-full">
        <PageHeader title="Edit Store" backTo="/stores" />
        <div className="flex-1 flex items-center justify-center">
          <p className="text-sm text-gray-400 dark:text-gray-500">Loading...</p>
        </div>
      </div>
    );
  }

  if (store === null) {
    return (
      <div className="flex flex-col min-h-full">
        <PageHeader title="Edit Store" backTo="/stores" />
        <div className="flex-1 flex items-center justify-center">
          <p className="text-sm text-gray-500 dark:text-gray-400">Store not found.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col min-h-full">
      <PageHeader title="Edit Store" backTo="/stores" />
      <div className="flex-1 px-4 py-4 space-y-6">
        <StoreForm
          initialValues={{ name: store.name, city: store.city ?? "", state: store.state ?? "", notes: store.notes ?? "" }}
          onSubmit={handleSubmit}
          onCancel={() => leave("/stores")}
        />

        <div className="border-t dark:border-gray-700 pt-6">
          {uses === undefined ? null : inUse ? (
            <p className="text-sm text-gray-600 dark:text-gray-400">{inUse}</p>
          ) : showDeleteConfirm ? (
            <div className="rounded-lg border border-red-200 dark:border-red-700 bg-red-50 dark:bg-red-900/30 p-4">
              <p className="text-sm text-red-800 dark:text-red-300 mb-3">
                Are you sure you want to delete this store? This action cannot
                be undone.
              </p>
              <SaveError error={deleteError} className="mb-3" />
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => {
                    clearDeleteError();
                    setShowDeleteConfirm(false);
                  }}
                  className="flex-1 rounded-lg border border-gray-300 dark:border-gray-600 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleDelete}
                  className="flex-1 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 transition-colors cursor-pointer"
                >
                  Delete Store
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setShowDeleteConfirm(true)}
              className="w-full rounded-lg border border-red-300 dark:border-red-600 px-4 py-2 text-sm font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 transition-colors cursor-pointer"
            >
              Delete Store
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
