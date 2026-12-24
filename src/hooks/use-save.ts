import { useCallback, useState } from "react";
import { BarcodeUsedError } from "@/db/repositories/item-repository";

export const SAVE_FAILED = "Not saved. Please try again.";
export const DELETE_FAILED = "Not deleted. Please try again.";
export const REMOVE_FAILED = "Not removed. Please try again.";
export const PUT_BACK_FAILED = "Not put back. Please try again.";

/** The words for a refused write: a refusal that says why is said as it is, any other as `failed`. */
export function saveFailedWords(err: unknown, failed: string = SAVE_FAILED): string {
  return err instanceof BarcodeUsedError ? err.message : failed;
}

/**
 * A write to the phone's database that can be refused (storage full, the database closed by the phone). `save` runs it and resolves
 * with false when it failed, with `error` saying so in plain words (drawn by SaveError) until the next try. What he typed is the
 * caller's: it is cleared only after a true, so he can press the same button again.
 */
export function useSave() {
  const [error, setError] = useState<string | null>(null);

  const save = useCallback(async (write: () => unknown, failed: string = SAVE_FAILED): Promise<boolean> => {
    setError(null);
    try {
      await write();
      return true;
    } catch (err) {
      console.error(failed, err);
      setError(saveFailedWords(err, failed));
      return false;
    }
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return { save, error, clearError };
}
