import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { NoticeContext, type Notice } from "@/contexts/notice-context";
import { BarcodeUsedError } from "@/db/repositories/item-repository";
import { SAVE_FAILED, useSave } from "./use-save";

const WORDS = "The trip was not saved.";

function setup() {
  const notice = vi.fn<(n: Notice) => void>();
  const hook = renderHook(() => useSave(), {
    wrapper: ({ children }: { children: ReactNode }) => <NoticeContext value={notice}>{children}</NoticeContext>,
  });
  return { notice, hook };
}

/** A write that is held until `refuse`. */
function held(error: Error = new Error("no room")) {
  let refuse = () => {};
  const promise = new Promise<void>((_, reject) => (refuse = () => reject(error)));
  return { write: vi.fn().mockImplementationOnce(() => promise).mockResolvedValue(undefined), refuse: () => refuse() };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

describe("useSave", () => {
  it("says a refused write on the page while it is there, with no notice", async () => {
    const { notice, hook } = setup();
    let saved: boolean | undefined;
    await act(async () => {
      saved = await hook.result.current.save(() => Promise.reject(new Error("no room")), { left: WORDS });
    });

    expect(saved).toBe(false);
    expect(hook.result.current.error).toBe(SAVE_FAILED);
    expect(notice).not.toHaveBeenCalled();
  });

  it("fails after leaving: shows the app's notice, whose retry makes the same write", async () => {
    const { notice, hook } = setup();
    const { write, refuse } = held();
    const saved = hook.result.current.save(write, { left: WORDS });
    hook.unmount();
    refuse();

    expect(await saved).toBe(false);
    expect(notice).toHaveBeenCalledWith(expect.objectContaining({ message: WORDS }));
    await notice.mock.calls[0]![0].retry!();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("fails after leaving: a refusal that says why keeps its words", async () => {
    const { notice, hook } = setup();
    const refusal = new BarcodeUsedError("Milk");
    const { write, refuse } = held(refusal);
    const saved = hook.result.current.save(write, { left: WORDS });
    hook.unmount();
    refuse();
    await saved;

    expect(notice.mock.calls[0]![0].message).toBe(`${WORDS} ${refusal.message}`);
  });

  it("fails after leaving: runs the retry it was given in the write's place", async () => {
    const { notice, hook } = setup();
    const { write, refuse } = held();
    const retry = vi.fn();
    const saved = hook.result.current.save(write, { left: WORDS, retry });
    hook.unmount();
    refuse();
    await saved;

    await notice.mock.calls[0]![0].retry!();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
  });
});
