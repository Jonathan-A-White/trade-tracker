import { door, vault } from "bsv-kit/bsv";
import { fakeAlerts } from "./fake-alerts";
import { isRefusal, makeAlertsClient } from "./alerts-client";

const BACKEND = "https://backend.example.test";
const key = new Uint8Array(32).fill(7);

describe("makeAlertsClient", () => {
  it("asks for the family's address with a signed POST /api/alerts/address", async () => {
    const backend = fakeAlerts("tok234tok234@alerts.example.test");
    const client = makeAlertsClient(BACKEND, key, backend.fetch);
    expect(await client.address()).toBe("tok234tok234@alerts.example.test");
    const call = backend.requests.find((r) => r.path === "/api/alerts/address");
    expect(call?.method).toBe("POST");
    expect(call?.authorization).toMatch(new RegExp(`^Postern2 ${vault.publicKeyHexFromKey(key)}:`));
  });

  it("lists the alerts after a cursor and returns the cursor to ask from next", async () => {
    const backend = fakeAlerts();
    const first = backend.receive({ kind: "charge", amount: "42.17", merchant: "Stop & Shop", last4: "1234" });
    const second = backend.receive({ kind: "forward-confirm", code: "123456" });
    const client = makeAlertsClient(BACKEND, key, backend.fetch);

    const all = await client.list(0);
    expect(all.alerts.map((a) => a.id)).toEqual([first.id, second.id]);
    expect(all.next).toBe(second.seq);

    const none = await client.list(all.next);
    expect(none).toEqual({ alerts: [], next: second.seq });
    expect(backend.requests.some((r) => r.path === `/api/alerts?since=${second.seq}`)).toBe(true);
  });

  it("reads an amazon alert's items", async () => {
    const backend = fakeAlerts();
    backend.receive({ kind: "amazon", merchant: "Amazon", amount: "92.05", items: "2 Widgets, 1 Kitchen Gadgets" });
    const client = makeAlertsClient(BACKEND, key, backend.fetch);
    const { alerts } = await client.list(0);
    expect(alerts[0]?.items).toBe("2 Widgets, 1 Kitchen Gadgets");
  });

  it("claims one alert with DELETE /api/alerts/{id}", async () => {
    const backend = fakeAlerts();
    const alert = backend.receive({ kind: "amazon", merchant: "Amazon" });
    const client = makeAlertsClient(BACKEND, key, backend.fetch);
    expect(await client.claim(alert.id)).toBe(true);
    expect(backend.feed).toEqual([]);
    expect(backend.requests.some((r) => r.method === "DELETE" && r.path === `/api/alerts/${alert.id}`)).toBe(true);
    // a second claim (another phone's, after the first) finds it gone
    expect(await client.claim(alert.id)).toBe(false);
  });

  it("says in plain words when there is no licence, when the backend has no alerts, and when it fails", async () => {
    const backend = fakeAlerts();
    const client = makeAlertsClient(BACKEND, key, backend.fetch);
    backend.refuse = { status: 401, reason: "no_licence" };
    await expect(client.address()).rejects.toThrow("Licence required");
    backend.refuse = { status: 501 };
    await expect(client.address()).rejects.toThrow("This backend does not keep alerts yet.");
    backend.refuse = { status: 500 };
    await expect(client.list(0)).rejects.toThrow("The backend could not answer (500).");
  });

  it("refuses an answer that is not an address", async () => {
    const odd: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/challenge")) return new Response(JSON.stringify({ nonce: "ab".repeat(16) }));
      return new Response(JSON.stringify({ address: 5 }));
    };
    await expect(makeAlertsClient(BACKEND, key, odd).address()).rejects.toThrow("The backend sent an address this app cannot read.");
  });

  it("tells a claim the backend refused with a status from one that got no response (mw-mr4xgrw.124)", async () => {
    const backend = fakeAlerts();
    const alert = backend.receive({ kind: "amazon", merchant: "Amazon" });
    const failureOf = (fetchImpl: typeof fetch) => makeAlertsClient(BACKEND, key, fetchImpl).claim(alert.id).then(() => null, (err: unknown) => err);
    for (const refused of [{ status: 503 }, { status: 401, reason: "no_licence" }]) {
      backend.refuse = refused;
      expect(isRefusal(await failureOf(backend.fetch))).toBe(true);
    }
    backend.refuse = null;
    // the sign-in code is answered with a status
    expect(isRefusal(await failureOf(async () => new Response(null, { status: 502 })))).toBe(true);
    // the connection drops, at the sign-in code or after the claim has gone
    expect(isRefusal(await failureOf(() => Promise.reject(new TypeError("Failed to fetch"))))).toBe(false);
    const dropped: typeof fetch = (input, init) => (init?.method === "DELETE" ? Promise.reject(new TypeError("Failed to fetch")) : backend.fetch(input, init));
    expect(isRefusal(await failureOf(dropped))).toBe(false);
  });
});

describe("an answer of the backend's that begins and then stalls (mw-x5xxa3a)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([
    ["address()", (client: ReturnType<typeof makeAlertsClient>) => client.address()],
    ["list()", (client: ReturnType<typeof makeAlertsClient>) => client.list(0)],
  ])("%s gives up on the body after 30 s, as no answer and not a refusal", async (_name, call) => {
    let reach: (signal: AbortSignal) => void = () => {};
    const reached = new Promise<AbortSignal>((resolve) => {
      reach = resolve;
    });
    // Headers arrive and the body never ends; aborting the request errors it, as a browser's fetch does.
    const stalls: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/api/challenge")) return new Response(JSON.stringify({ nonce: "ab".repeat(16) }));
      const signal = init!.signal!;
      reach(signal);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            signal.addEventListener("abort", () => controller.error(new DOMException("Aborted.", "AbortError")), { once: true });
          },
        }),
      );
    };
    let seen: unknown = "waiting";
    void call(makeAlertsClient(BACKEND, key, stalls)).then(
      (value) => (seen = value),
      (err: unknown) => (seen = err),
    );
    const signal = await reached;

    await vi.advanceTimersByTimeAsync(29_999);
    expect(seen).toBe("waiting");
    expect(signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toBeInstanceOf(door.ApiTimeoutError);
    expect(isRefusal(seen)).toBe(false);
    expect(signal.aborted).toBe(true);
  });
});
