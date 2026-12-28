import { useCallback, useContext, useState } from "react";
import { useAlive } from "pwa-kit/alive";
import { NoticeContext } from "@/contexts/notice-context";
import { BarcodeUsedError } from "@/db/repositories/item-repository";
import { StoreInUseError } from "@/db/repositories/store-repository";

export const SAVE_FAILED = "Not saved. Please try again.";
export const DELETE_FAILED = "Not deleted. Please try again.";
export const REMOVE_FAILED = "Not removed. Please try again.";
export const PUT_BACK_FAILED = "Not put back. Please try again.";
export const EXPORT_FAILED = "Not exported. Please try again.";

/** A refusal of the app's own, whose message says why. */
const saysWhy = (err: unknown): err is Error => err instanceof BarcodeUsedError || err instanceof StoreInUseError;

/** The words for a refused write: a refusal that says why is said as it is, any other as `failed`. */
export function saveFailedWords(err: unknown, failed: string = SAVE_FAILED): string {
  return saysWhy(err) ? err.message : failed;
}

/**
 * For a write whose refusal may land after its page is gone, where there is no page left to say so. The function returned, called
 * in the catch, is false while the page is there (say it on the page). Once he has left, it shows the app-wide notice with
 * `message`, which names what was not saved, and whose Try again runs `retry`; it then returns true, and the caller must not set
 * the page's state or move him. `retry` rejects to keep the notice, so it is the write itself, not the page's handler that
 * catches it. It may resolve with a NoticeSays when there is something he must still read.
 */
export function useSayIfLeft() {
  const alive = useAlive();
  const showNotice = useContext(NoticeContext);
  return useCallback(
    (err: unknown, message: string, retry: () => unknown): boolean => {
      if (alive()) return false;
      showNotice({
        message: saysWhy(err) ? `${message} ${err.message}` : message,
        retry: async () => retry(),
      });
      return true;
    },
    [alive, showNotice],
  );
}

interface SaveWords {
  /** the line on the page */
  failed?: string;
  /** the app's notice once he has left the page: it names what was not saved */
  left: string;
  /** what the notice's Try again runs, when running the write again would not be enough */
  retry?: () => unknown;
}

/**
 * A write to the phone's database that can be refused (storage full, the database closed by the phone), or an export's read of it
 * (`failed` is then EXPORT_FAILED). `save` runs it and resolves
 * with false when it failed, with `error` saying so in plain words (drawn by SaveError) until the next try. What he typed is the
 * caller's: it is cleared only after a true, so he can press the same button again. A refusal that lands after the page is gone is
 * said by the app's notice instead (useSayIfLeft).
 */
export function useSave() {
  const [error, setError] = useState<string | null>(null);
  const sayIfLeft = useSayIfLeft();

  const save = useCallback(
    async (write: () => unknown, { failed = SAVE_FAILED, left, retry = write }: SaveWords): Promise<boolean> => {
      setError(null);
      try {
        await write();
        return true;
      } catch (err) {
        console.error(failed, err);
        if (!sayIfLeft(err, left, retry)) setError(saveFailedWords(err, failed));
        return false;
      }
    },
    [sayIfLeft],
  );

  const clearError = useCallback(() => setError(null), []);

  return { save, error, clearError };
}
