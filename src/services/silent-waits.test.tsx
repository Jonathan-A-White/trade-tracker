// A server or a phone that stays silent must not leave a wait standing for ever (mw-c400u20). Each case goes the way the app
// itself asks pwa-kit or bsv-kit, with the other side saying nothing, and fails on a pin that waits for ever.
import { act, cleanup, render, screen } from "@testing-library/react";
import { door, licence, vault } from "bsv-kit/bsv";
import { startAppUpdates } from "pwa-kit/app-update";
import { UpdateBanner } from "@/components/feedback/update-banner";
import { openMill } from "@/factory/mill";
import { makeNotify } from "@/push/notify";
import { appUpdateOptions, readServedChangelog } from "@/services/app-update-options";
import { POSTERN_ISSUER } from "@/services/factory-service";
import { fakeSetup, fakeWorker } from "@/test/fake-registration";

/** Longer than the longest limit either kit sets (30 s). */
const PAST_EVERY_LIMIT_MS = 31_000;

const never = () => new Promise<never>(() => {});

/** A response whose headers have come and whose JSON body never finishes. */
function stalledBody(status: number): Response {
  return new Response(new ReadableStream(), { status, headers: { "Content-Type": "application/json" } });
}

const realTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * What `work` has come to once every limit has passed: 'waiting' when it is still unsettled. The clock moves a second at a
 * time with a real turn between, so the signing's crypto, which is no timer, can finish on the way.
 */
async function after(work: Promise<unknown>): Promise<unknown> {
  let outcome: unknown = "waiting";
  work.then(
    (value) => (outcome = value),
    (error: unknown) => (outcome = error),
  );
  for (let passed = 0; passed < 3 * PAST_EVERY_LIMIT_MS && outcome === "waiting"; passed += 1000) {
    for (let turn = 0; turn < 5; turn += 1) await realTurn();
    await vi.advanceTimersByTimeAsync(1000);
  }
  return outcome;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "serviceWorker");
});

describe("a silent server or phone", () => {
  it("does not keep 'Update ready' from a waiting build when the changelog never comes", async () => {
    const silent = vi.fn(never) as unknown as typeof fetch;
    const setup = fakeSetup({ waiting: fakeWorker() });
    const updates = startAppUpdates(
      { container: setup.container, registration: setup.registration, reload: setup.reload },
      appUpdateOptions(readServedChangelog(silent), "0.1.100"),
    );
    render(<UpdateBanner />);
    await act(() => vi.advanceTimersByTimeAsync(PAST_EVERY_LIMIT_MS));
    expect(silent).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Update ready, tap to reload" })).not.toBeNull();
    updates.stop();
  });

  it.each([
    ["no headers ever come", (signal?: AbortSignal | null) =>
      new Promise<Response>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason)))],
    ["its body stalls", async (signal?: AbortSignal | null) =>
      new Response(new ReadableStream({ start: (body) => signal?.addEventListener("abort", () => body.error(signal.reason)) }))],
  ])("aborts the changelog read's request after 30 s when %s", async (_what, answer) => {
    let signal: AbortSignal | null | undefined;
    const fetcher: typeof fetch = (_input, init) => {
      signal = init?.signal;
      return answer(signal);
    };
    let outcome: unknown = "waiting";
    readServedChangelog(fetcher, "/changelog.md")().then(
      (value) => (outcome = value),
      (error: unknown) => (outcome = error),
    );
    await vi.advanceTimersByTimeAsync(29_000);
    expect(outcome).toBe("waiting");
    await vi.advanceTimersByTimeAsync(2_000);
    for (let turn = 0; turn < 5; turn += 1) await realTurn();
    expect(signal?.aborted).toBe(true);
    expect(outcome).toMatchObject({ name: "AbortError" });
  });

  it("does not leave Notify me unread on a phone whose service worker never registers", async () => {
    vi.stubGlobal("Notification", { permission: "granted" });
    vi.stubGlobal("PushManager", class {});
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { ready: never() } });
    const key = new Uint8Array(32).fill(7);
    const push = makeNotify("https://backend.test", key, vault.publicKeyHexFromKey(key));
    expect(await after(push.status())).toMatchObject({ state: "off" });
  });

  it("ends the licence check when WhatsOnChain never answers", async () => {
    vi.stubGlobal("fetch", vi.fn(never));
    const key = new Uint8Array(32).fill(7);
    const check = licence.licenceStatus(vault.publicKeyHexFromKey(key), "trade-tracker", { issuers: [POSTERN_ISSUER] });
    expect(await after(check)).toMatchObject({ message: "WhatsOnChain did not answer within 30 seconds." });
  });

  it.each([
    ["the sign-in code", "/api/challenge", 200, door.ApiTimeoutError],
    ["a refusal", "/api/messages", 400, door.RefusedError],
  ])("ends a factory send when the body of %s never finishes", async (_what, stalled, status, ending) => {
    const key = new Uint8Array(32).fill(7);
    const millKey = vault.publicKeyHexFromKey(new Uint8Array(32).fill(9));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const path = new URL(input).pathname;
        if (path === stalled) return stalledBody(status);
        if (path === "/api/challenge") return Response.json({ nonce: "ab".repeat(16) });
        if (path === "/api/me") return Response.json({ mill: millKey });
        throw new Error(`unexpected ${path}`);
      }),
    );
    const mill = openMill("https://backend.test", key, () => "licensed");
    const sent = await after(mill.send({ kind: "item-lookup", v: "1.0", input: {} }));
    expect(sent).toBeInstanceOf(ending);
  });
});
