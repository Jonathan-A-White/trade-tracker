import { useEffect } from "react";

/**
 * For a box that saves when he has finished, not on each keystroke: runs save when the box is taken away (it gets no blur then)
 * and when the page is hidden or closed (a closed app unmounts nothing). The box still calls save itself on blur and on Enter.
 * save must be stable, and do nothing when nothing typed is waiting.
 */
export function useSaveOnLeaving(save: () => void): void {
  useEffect(() => {
    const saveIfHidden = () => {
      if (document.visibilityState === "hidden") save();
    };
    document.addEventListener("visibilitychange", saveIfHidden);
    window.addEventListener("pagehide", save);
    return () => {
      document.removeEventListener("visibilitychange", saveIfHidden);
      window.removeEventListener("pagehide", save);
      save();
    };
  }, [save]);
}
