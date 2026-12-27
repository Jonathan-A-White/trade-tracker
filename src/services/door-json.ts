// One call of the door's, its JSON read within a limit. The door's own limit (30 s) stops at a response's headers and leaves the
// body to the caller, so an answer that begins and then stalls would be waited for for ever (mw-x5xxa3a).
import { door } from "bsv-kit/bsv";

/**
 * Calls `path` through `gate` and resolves with the JSON of its answer. A status that is not ok throws what `refused` makes of it,
 * before any body is read. A body not read within door.API_TIMEOUT_MS is a door.ApiTimeoutError: no answer, as a dropped
 * connection is, and no refusal. A request whose body is given up on is aborted, so its connection is not left open. The abort of
 * `init.signal` still ends the call at once, with the browser's AbortError.
 */
export async function doorJson(
  gate: door.Door,
  path: string,
  init: RequestInit,
  refused: (status: number) => Error,
): Promise<unknown> {
  const request = new AbortController();
  const caller = init.signal;
  const stop = () => request.abort(caller?.reason);
  if (caller?.aborted) stop();
  caller?.addEventListener("abort", stop, { once: true });
  try {
    const response = await gate.fetch(path, { ...init, signal: request.signal });
    if (!response.ok) {
      request.abort();
      throw refused(response.status);
    }
    const sent = (init.method ?? "GET").toUpperCase() !== "GET";
    return await door.withTimeout<unknown>(response.json(), sent, door.API_TIMEOUT_MS, () => request.abort());
  } finally {
    caller?.removeEventListener("abort", stop);
  }
}
