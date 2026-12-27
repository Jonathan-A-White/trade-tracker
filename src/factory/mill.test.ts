import { door } from "bsv-kit/bsv";
import { AwaitAbortedError, NotAllowed, openMill } from "./mill";
import type { MillLicence } from "./mill";

const key = new Uint8Array(32).fill(3);

describe("the gated mill", () => {
  const fetchSpy = vi.fn();

  beforeEach(() => {
    fetchSpy.mockReset();
    vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each<[MillLicence, "checking" | "unlicensed"]>([
    ["checking", "checking"],
    ["unlicensed", "unlicensed"],
  ])("refuses a send while the licence is %s, before anything goes out", async (state, reason) => {
    const mill = openMill("https://backend.example", key, () => state);
    const refused = await mill.send({ kind: "item-from-photos", v: "1.0", input: {} }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(NotAllowed);
    expect((refused as InstanceType<typeof NotAllowed>).reason).toBe(reason);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses to wait for an answer while the licence is not licensed", async () => {
    const mill = openMill("https://backend.example", key, () => "checking");
    await expect(mill.awaitAnswer("direct:abc")).rejects.toBeInstanceOf(NotAllowed);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("reads the licence at each call: one that goes after the client is built stops the next send", async () => {
    let state: MillLicence = "licensed";
    const mill = openMill("https://backend.example", key, () => state);
    state = "unlicensed";
    await expect(mill.send({ kind: "form-talk", v: "1.0", input: {} })).rejects.toBeInstanceOf(NotAllowed);
  });
});

describe("an answer of the backend's that begins and then stalls (mw-x5xxa3a)", () => {
  /** Headers arrive and the body never ends; aborting the request errors it, as a browser's fetch does. */
  const stalled = (signal: AbortSignal | null | undefined) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener("abort", () => controller.error(new DOMException("Aborted.", "AbortError")), { once: true });
        },
      }),
    );

  /** A backend that stalls the body of `path`'s answer; `reached` resolves with that request's signal. */
  function backendStallingAt(path: "/api/me" | "/api/messages") {
    let reach: (signal: AbortSignal) => void = () => {};
    const reached = new Promise<AbortSignal>((resolve) => {
      reach = resolve;
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/api/challenge") return new Response(JSON.stringify({ nonce: "ab".repeat(16) }));
      if (pathname === path) {
        reach(init!.signal!);
        return stalled(init?.signal);
      }
      return new Response(JSON.stringify({ mill: "02".repeat(33) }));
    });
    return reached;
  }

  /** What the call has come to so far: still "waiting", or the error it rejected with. */
  function watch(call: Promise<unknown>) {
    const seen: { now: unknown } = { now: "waiting" };
    void call.then(
      (value) => (seen.now = value),
      (err: unknown) => (seen.now = err),
    );
    return seen;
  }

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(["/api/me", "/api/messages"] as const)("gives up on the body of %s after 30 s and aborts its request", async (path) => {
    const reached = backendStallingAt(path);
    const seen = watch(openMill("https://backend.example", key, () => "licensed").findAnswer("direct:abc"));
    const signal = await reached;

    await vi.advanceTimersByTimeAsync(29_999);
    expect(seen.now).toBe("waiting");
    expect(signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(seen.now).toBeInstanceOf(door.ApiTimeoutError);
    expect(signal.aborted).toBe(true);
  });

  it.each(["/api/me", "/api/messages"] as const)("ends at once when the caller aborts while the body of %s stalls", async (path) => {
    const reached = backendStallingAt(path);
    const caller = new AbortController();
    const seen = watch(openMill("https://backend.example", key, () => "licensed").findAnswer("direct:abc", caller.signal));
    const signal = await reached;
    await vi.advanceTimersByTimeAsync(0);

    caller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.now).toBeInstanceOf(AwaitAbortedError);
    expect(signal.aborted).toBe(true);
  });
});
