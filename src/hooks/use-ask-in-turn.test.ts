import { act, renderHook } from "@testing-library/react";
import { useAskInTurn, type AskOne } from "./use-ask-in-turn";

/** Asks that the test ends when it likes, each with its key and signal. */
function held() {
  const sent: { key: string; signal: AbortSignal; answer: () => Promise<void> }[] = [];
  const written: string[] = [];
  const ask: AskOne = (key, signal) =>
    new Promise((resolve) => {
      sent.push({ key, signal, answer: () => act(async () => resolve(() => written.push(key))) });
    });
  return { sent, written, ask };
}

function draw(ask: AskOne, keys: string[]) {
  const asked = { current: new Set<string>() };
  const hook = renderHook((list: string[]) => useAskInTurn(list, ask, { asked, timeoutMs: 60_000 }), { initialProps: keys });
  return { ...hook, asked };
}

describe("useAskInTurn (mw-mr4xgrw.84)", () => {
  it("cuts nothing when the list changes around the key in flight", () => {
    const { sent, ask } = held();
    const { rerender } = draw(ask, ["a", "b", "c"]);
    rerender(["b", "a"]);
    expect(sent.map((s) => s.key)).toEqual(["a"]);
    expect(sent[0]!.signal.aborted).toBe(false);
  });

  it("cuts the request of a key that leaves the list, drops its answer, and asks it again when it comes back", async () => {
    const { sent, written, ask } = held();
    const { rerender } = draw(ask, ["a", "b"]);
    rerender(["b"]);
    expect(sent.map((s) => s.key)).toEqual(["a", "b"]);
    expect(sent[0]!.signal.aborted).toBe(true);
    await sent[0]!.answer();
    expect(written).toEqual([]);
    rerender(["a", "b"]);
    await sent[1]!.answer();
    expect(sent.map((s) => s.key)).toEqual(["a", "b", "a"]);
    expect(written).toEqual(["b"]);
  });

  it("cuts the request in flight when the page is left", () => {
    const { sent, ask } = held();
    const { unmount, asked } = draw(ask, ["a"]);
    unmount();
    expect(sent[0]!.signal.aborted).toBe(true);
    expect(asked.current.size).toBe(0);
  });
});
