import { useCallback, useId, useRef, useState } from "react";

/**
 * A number box outside a form, holding an amount of 0 or more. Text the browser cannot read (1e) reaches the app
 * as "", like an emptied box, and nothing stops a number below 0: ask refuses() before acting on the value,
 * and say your own line (with lineId) while refused.
 */
export function useUnreadableNumber() {
  const boxRef = useRef<HTMLInputElement>(null);
  const lineId = useId();
  const [refused, setRefused] = useState(false);

  const clear = useCallback(() => setRefused(false), []);

  const refuses = useCallback(() => {
    const box = boxRef.current;
    if (!box || !(box.validity.badInput || box.valueAsNumber < 0)) return false;
    setRefused(true);
    box.focus();
    return true;
  }, []);

  return { boxRef, lineId, refused, refuses, clear };
}
