// How a finished screen (a saved, cancelled or deleted form) is left, so that the phone's Back does not open it again. A generic
// piece: no app imports, so that it can be lifted into pwa-kit.
//
// Pushing the list after a Save leaves the form behind the list. The history cannot be read, so the app's shell keeps its own trail
// of the entries it has shown (useHistoryTrail), and useLeave() goes back to the destination where it is already behind him,
// however many screens the form opened in between (the camera, the Add screen). Where it is not behind him (the form was opened by
// its own address, or the page was reloaded since), the destination takes the form's place.
import { createContext, useCallback, useContext, useEffect, useRef } from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router";

interface Trail {
  entries: { key: string; path: string }[];
  /** The index in `entries` of the screen he is on. */
  at: number;
}

/** How many steps back (a negative number) the last screen at `path` behind him is; 0 when none is known. */
type StepsBack = (path: string) => number;

const TrailContext = createContext<StepsBack>(() => 0);

/** The shell's side: hands the trail to the screens under it. */
export const HistoryTrail = TrailContext.Provider;

/** Records the trail; call it once, in a component that stays mounted while the screens change. */
export function useHistoryTrail(): StepsBack {
  const { key, pathname } = useLocation();
  const action = useNavigationType();
  const trail = useRef<Trail>({ entries: [], at: 0 });

  useEffect(() => {
    const t = trail.current;
    const entry = { key, path: pathname };
    const known = t.entries.findIndex((e) => e.key === key);
    if (known >= 0) {
      t.at = known;
    } else if (action === "PUSH" && t.entries.length > 0) {
      t.at += 1;
      t.entries.splice(t.at, Infinity, entry);
    } else if (action === "REPLACE" && t.entries.length > 0) {
      t.entries[t.at] = entry;
    } else {
      // the first screen, or a Back to one from before a reload: what is behind it is not known
      t.entries = [entry];
      t.at = 0;
    }
  }, [key, pathname, action]);

  return useCallback((path: string) => {
    const { entries, at } = trail.current;
    let behind = at - 1;
    while (behind >= 0 && entries[behind].path !== path) behind -= 1;
    return behind < 0 ? 0 : behind - at;
  }, []);
}

/** `leave(to)`: leave a finished screen for `to`. After an await, call it only while the screen is there (useAlive). */
export function useLeave(): (to: string) => void {
  const navigate = useNavigate();
  const { key } = useLocation();
  const stepsBack = useContext(TrailContext);
  // a second tap before the screen has gone would go back twice
  const leftFrom = useRef<string | null>(null);

  return useCallback(
    (to: string) => {
      if (leftFrom.current === key) return;
      leftFrom.current = key;
      const steps = stepsBack(to);
      if (steps < 0) void navigate(steps);
      else void navigate(to, { replace: true });
    },
    [navigate, key, stepsBack],
  );
}
