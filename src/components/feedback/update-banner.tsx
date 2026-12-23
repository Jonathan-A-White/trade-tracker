import { applyUpdate, useUpdateState } from "pwa-kit/app-update";

const BANNER = "flex w-full items-center justify-center bg-amber-400 px-3 py-3 text-base font-medium text-gray-900";

/**
 * 'Update ready, tap to reload' above the content while a newer build waits; the tap goes dead and says 'Updating…' until the
 * page reloads. When the old version would not let go ('stuck') there is nothing to tap: it says to close the app and open it again.
 */
export function UpdateBanner() {
  const state = useUpdateState();
  if (state === "stuck") {
    return (
      <p role="status" className={`${BANNER} text-center`}>
        Close the app and open it again to finish the update.
      </p>
    );
  }
  if (state === "none") return null;
  const updating = state === "updating";
  return (
    <button type="button" onClick={applyUpdate} disabled={updating} className={`${BANNER} disabled:opacity-70`}>
      {updating ? "Updating…" : "Update ready, tap to reload"}
    </button>
  );
}
