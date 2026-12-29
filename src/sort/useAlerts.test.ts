import Dexie from "dexie";
import { act, renderHook, waitFor } from "@testing-library/react";
import { makeAlertsClient, type AlertsClient } from "@/family/alerts-client";
import { cardBook } from "@/family/cards";
import { fakeAlerts, type FakeAlerts } from "@/family/fake-alerts";
import type { FamilyCard } from "@/contracts/types";
import { KEPT_FEED_KEY, PENDING_CLAIMS_KEY, useAlerts } from "./useAlerts";
import { waitingCharges } from "./waiting";
import { ASYNC_WAIT_MS } from "pwa-kit/test-preset";

const BACKEND = "https://backend.example.test";
// two phones of one family: two keys on one licence, one backend
const hisKey = new Uint8Array(32).fill(7);
const herKey = new Uint8Array(32).fill(9);

const card = (lastFour: string, owner: string): FamilyCard => ({ id: lastFour, lastFour, owner, createdAt: 0 });
const book = cardBook([card("1234", "Jonathan"), card("5678", "Sarah"), card("9876", "shared")]);

let backend: FakeAlerts;
let his: AlertsClient;
let hers: AlertsClient;

beforeEach(() => {
  localStorage.clear();
  backend = fakeAlerts();
  his = makeAlertsClient(BACKEND, hisKey, backend.fetch);
  hers = makeAlertsClient(BACKEND, herKey, backend.fetch);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useAlerts: the family's feed on two phones", () => {
  it("a shared card's charge shows on both as theirs; the first Done claims it and the other phone drops it on its next poll", async () => {
    backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "9876", when: "2026-10-30T18:14:00Z" });
    const gone = vi.fn();
    const phoneA = renderHook(() => useAlerts(his, { pollMs: 60_000 }));
    const phoneB = renderHook(() => useAlerts(hers, { pollMs: 60_000, onGone: gone }));
    await waitFor(() => expect(phoneA.result.current.phase).toBe("ready"));
    await waitFor(() => expect(phoneB.result.current.phase).toBe("ready"));

    const onHis = waitingCharges(phoneA.result.current.alerts ?? [], book, "Jonathan", new Set());
    const onHers = waitingCharges(phoneB.result.current.alerts ?? [], book, "Sarah", new Set());
    expect(onHis.map((c) => [c.merchant, c.mine])).toEqual([["Trader Joe's", true]]);
    expect(onHers.map((c) => [c.merchant, c.mine])).toEqual([["Trader Joe's", true]]);
    const id = onHis[0]!.alert.id;

    // his Done claims it: gone from his list at once, and from the backend
    await act(() => phoneA.result.current.claim(id));
    expect(phoneA.result.current.alerts).toEqual([]);
    expect(backend.requests.some((r) => r.method === "DELETE" && r.path === `/api/alerts/${id}`)).toBe(true);
    expect(backend.feed).toEqual([]);

    // her phone still shows it until its next poll; that poll drops it and says it was claimed elsewhere
    expect(phoneB.result.current.alerts?.map((a) => a.id)).toEqual([id]);
    act(() => phoneB.result.current.refresh());
    await waitFor(() => expect(phoneB.result.current.alerts).toEqual([]));
    expect(gone).toHaveBeenCalledWith([expect.objectContaining({ id, merchant: "Trader Joe's" })]);
  });

  it("his card's charge is his first on his phone and hers after hers on her phone", async () => {
    backend.receive({ kind: "charge", amount: "12.00", merchant: "Shell", last4: "5678" });
    backend.receive({ kind: "charge", amount: "43.12", merchant: "Trader Joe's", last4: "1234" });
    backend.receive({ kind: "forward-confirm", code: "493827" });
    const { result } = renderHook(() => useAlerts(his, { pollMs: 60_000 }));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    const alerts = result.current.alerts ?? [];
    expect(waitingCharges(alerts, book, "Jonathan", new Set()).map((c) => [c.merchant, c.mine])).toEqual([
      ["Trader Joe's", true],
      ["Shell", false],
    ]);
    expect(waitingCharges(alerts, book, "Sarah", new Set()).map((c) => [c.merchant, c.mine])).toEqual([
      ["Shell", true],
      ["Trader Joe's", false],
    ]);
    // handed to her: on his phone it leaves his own part
    const handed = new Set([alerts.find((a) => a.merchant === "Trader Joe's")!.id]);
    expect(waitingCharges(alerts, book, "Jonathan", handed).map((c) => [c.merchant, c.mine, c.handed])).toEqual([
      ["Trader Joe's", false, true],
      ["Shell", false, false],
    ]);
  });

  it("polls on its own, and keeps the last list for a start without the network", async () => {
    const { result, unmount } = renderHook(() => useAlerts(his, { pollMs: 100 }));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    expect(result.current.alerts).toEqual([]);
    backend.receive({ kind: "charge", amount: "5.00", merchant: "Dunkin'", last4: "1234" });
    await waitFor(() => expect(result.current.alerts?.map((a) => a.merchant)).toEqual(["Dunkin'"]));
    unmount();
    expect(JSON.parse(localStorage.getItem(KEPT_FEED_KEY) ?? "[]")).toHaveLength(1);

    // the backend cannot be reached: the kept list shows, with the reason and nothing lost
    backend.refuse = { status: 503 };
    const offline = renderHook(() => useAlerts(his, { pollMs: 60_000 }));
    expect(offline.result.current.alerts?.map((a) => a.merchant)).toEqual(["Dunkin'"]);
    await waitFor(() => expect(offline.result.current.phase).toBe("failed"));
    expect(offline.result.current.error).toBe("The backend could not answer (503).");
    expect(offline.result.current.alerts?.map((a) => a.merchant)).toEqual(["Dunkin'"]);
  });

  it("a claim the backend did not take is kept and sent again before the next read", async () => {
    const alert = backend.receive({ kind: "charge", amount: "5.00", merchant: "Dunkin'", last4: "1234" });
    const { result } = renderHook(() => useAlerts(his, { pollMs: 60_000 }));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    backend.refuse = { status: 503 };
    await act(() => result.current.claim(alert.id));
    expect(result.current.alerts).toEqual([]);
    expect(JSON.parse(localStorage.getItem(PENDING_CLAIMS_KEY) ?? "[]")).toEqual([alert.id]);

    backend.refuse = null;
    act(() => result.current.refresh());
    await waitFor(() => expect(localStorage.getItem(PENDING_CLAIMS_KEY)).toBeNull());
    expect(backend.feed).toEqual([]);
    expect(result.current.alerts).toEqual([]);
  });

  it("a read that outruns its deadline gives up with the reason, and Try again reads again", async () => {
    let answer = false;
    const slow: AlertsClient = {
      ...his,
      list: (since) => (answer ? his.list(since) : new Promise(() => {})),
    };
    const { result } = renderHook(() => useAlerts(slow, { pollMs: 60_000, timing: { slowAfterMs: 400, tryAgainAfterMs: 1_000, timeoutMs: 1_400 } }));
    await waitFor(() => expect(result.current.phase).toBe("slow"));
    await waitFor(() => expect(result.current.phase).toBe("retryable"), { timeout: ASYNC_WAIT_MS });
    await waitFor(() => expect(result.current.phase).toBe("failed"), { timeout: ASYNC_WAIT_MS });
    expect(result.current.error).toBe("The backend did not answer in 1 second.");
    answer = true;
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.phase).toBe("ready"));
  });
});

describe("useAlerts: a phone list refused (mw-mr4xgrw.283)", () => {
  const refuse = (key: string) => {
    const real = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, name: string, value: string) {
      if (name === key) throw new DOMException("full", "QuotaExceededError");
      real.call(this, name, value);
    });
  };
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("forget() with the kept list refused still takes the charge off, and throws nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const alert = backend.receive({ kind: "charge", amount: "5.00", merchant: "CVS", last4: "1234" });
    const phone = renderHook(() => useAlerts(his, { pollMs: 60_000 }));
    await waitFor(() => expect(phone.result.current.phase).toBe("ready"));
    refuse(KEPT_FEED_KEY);
    act(() => phone.result.current.forget(alert.id));
    expect(phone.result.current.alerts).toEqual([]);
  });

  it("a claim the backend did not take, which the phone cannot keep, is held and sent again before the next read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const alert = backend.receive({ kind: "charge", amount: "5.00", merchant: "CVS", last4: "1234" });
    const phone = renderHook(() => useAlerts(his, { pollMs: 60_000 }));
    await waitFor(() => expect(phone.result.current.phase).toBe("ready"));
    const spy = refuse(PENDING_CLAIMS_KEY);
    const claim = vi.spyOn(his, "claim").mockRejectedValueOnce(new Error("offline"));
    await act(() => phone.result.current.claim(alert.id));
    spy.mockRestore();
    act(() => phone.result.current.refresh());
    await waitFor(() => expect(claim).toHaveBeenCalledTimes(2), { timeout: ASYNC_WAIT_MS });
    await waitFor(() => expect(backend.feed).toEqual([]));
    expect(phone.result.current.alerts).toEqual([]);
  });
});

describe("useAlerts: a refused write of the kept feed", () => {
  afterEach(() => vi.restoreAllMocks());

  it("a claim still drops the charge when the phone refuses to keep the list", async () => {
    backend.receive({ kind: "charge", amount: "12.00", merchant: "Shell", last4: "1234" });
    const { result } = renderHook(() => useAlerts(his, { pollMs: 60_000 }));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    const real = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === KEPT_FEED_KEY) throw new Error("no room");
      real.call(this, key, value);
    });

    await act(() => result.current.claim(result.current.alerts![0]!.id));

    expect(result.current.alerts).toEqual([]);
  });
});

describe("useAlerts: these places in plain words (mw-mr4xgrw.247)", () => {
  const logged = vi.fn();
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(logged);
  });
  afterEach(() => {
    logged.mockReset();
    vi.restoreAllMocks();
  });

  async function readRefusedWith(err: unknown) {
    const client: AlertsClient = { ...his, list: () => Promise.reject(err) };
    const { result } = renderHook(() => useAlerts(client, { pollMs: 60_000 }));
    await waitFor(() => expect(result.current.phase).toBe("failed"));
    return result.current.error;
  }

  it.each([
    ["a database error", new Dexie.DatabaseClosedError("closed under us")],
    ["a browser error", new DOMException("closed under us", "QuotaExceededError")],
    ["a TypeError", new TypeError("closed under us")],
  ])("%s shows plain words", async (_, err) => {
    expect(await readRefusedWith(err)).toBe("The family's alerts could not be read. Please try again.");
    expect(logged).toHaveBeenCalledWith(err);
  });

  it("a dropped fetch still says the backend was not reached, a refusal still says why, and both are logged", async () => {
    expect(await readRefusedWith(new TypeError("Failed to fetch"))).toBe("Could not reach the backend. Check the connection.");
    expect(await readRefusedWith(new Error("This key may not read the family's alerts."))).toBe("This key may not read the family's alerts.");
    expect(logged).toHaveBeenCalledTimes(2);
  });
});
