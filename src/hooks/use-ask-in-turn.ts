// Asks about a list of keys one at a time, where each answer changes the list (Clean up's and Home's asks of the guesser).
import { useEffect, useRef, useState, type RefObject } from "react";

/** One key's request. It resolves to what writes the answer, or "stop": nothing more is asked until the list changes. */
export type AskOne = (key: string, signal: AbortSignal) => Promise<(() => void) | "stop">;

interface Flight {
  key: string;
  run: AbortController;
}

/** Cuts the request in flight; its key counts as not asked, and its answer, if one comes, is dropped. */
function cut(flight: RefObject<Flight | null>, asked: RefObject<Set<string>>) {
  if (!flight.current) return;
  flight.current.run.abort();
  asked.current.delete(flight.current.key);
  flight.current = null;
}

/**
 * Asks about each of `keys` not yet in `asked`, in the list's order, one request at a time, no more than `limit` in all. A change of the
 * list cuts nothing while the key in flight is still in it; a key that leaves has its request cut and is asked again if it comes back.
 * A request that failed, or ran past `timeoutMs` (which cuts that request alone), stays asked. `ask` null asks nothing.
 */
export function useAskInTurn(keys: readonly string[], ask: AskOne | null, { asked, timeoutMs, limit = Infinity }: { asked: RefObject<Set<string>>; timeoutMs: number; limit?: number }) {
  const latest = useRef(ask);
  useEffect(() => {
    latest.current = ask;
  });
  const flight = useRef<Flight | null>(null);
  // counted up when a request ends, so that the next one starts even when the list did not change
  const [ended, setEnded] = useState(0);
  const listKey = keys.join("\u0000");
  const on = ask !== null;

  useEffect(() => {
    const list = listKey === "" ? [] : listKey.split("\u0000");
    if (flight.current && !list.includes(flight.current.key)) cut(flight, asked);
    const send = latest.current;
    if (!on || !send || flight.current || asked.current.size >= limit) return;
    const key = list.find((k) => !asked.current.has(k));
    if (key === undefined) return;
    const mine: Flight = { key, run: new AbortController() };
    flight.current = mine;
    asked.current.add(key);
    const deadline = setTimeout(() => mine.run.abort(), timeoutMs);
    const end = (write?: () => void) => {
      clearTimeout(deadline);
      if (flight.current !== mine) return;
      flight.current = null;
      write?.();
      setEnded((n) => n + 1);
    };
    send(key, mine.run.signal).then(
      (answer) => {
        if (answer !== "stop") return end(answer);
        clearTimeout(deadline);
        if (flight.current === mine) flight.current = null;
      },
      () => end(),
    );
  }, [listKey, on, asked, timeoutMs, limit, ended]);

  // leaving the page, or nothing to ask with any more, cuts the request in flight
  useEffect(() => () => cut(flight, asked), [on, asked]);
}
