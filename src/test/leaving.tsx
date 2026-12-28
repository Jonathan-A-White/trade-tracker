// For a write that is refused after he has left its page: the page under the app's notices, a button that takes him off it, and a
// write held open until the test refuses it.
/* eslint-disable react-refresh/only-export-components -- a test helper, never hot reloaded */
import { act, render, screen, waitFor } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { ToastProvider } from "@/contexts/toast-context";

/** A button that takes its children off the screen; for a test whose providers must stay, as the app's do. */
export function Leaving({ children }: { children: ReactNode }) {
  const [here, setHere] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setHere(false)}>
        leave
      </button>
      {here ? children : <p>elsewhere</p>}
    </>
  );
}

export function renderToLeave(page: ReactNode) {
  return render(
    <ToastProvider>
      <Leaving>{page}</Leaving>
    </ToastProvider>,
  );
}

/** The next call of `target[method]` stays open until `refuse`; the calls after it are the real ones. */
export function holdToRefuse<T extends object>(target: T, method: keyof T & string) {
  let no: (err: Error) => void = () => {};
  const held = new Promise<never>((_, reject) => (no = reject));
  const spy = vi.spyOn(target as unknown as Record<string, (...args: unknown[]) => unknown>, method).mockImplementationOnce(() => held);
  return { spy, refuse: () => no(new Error("no room")) };
}

/** Leaves while the write is open, refuses it, and waits for the notice saying `words`. */
export async function leaveThenRefuse(user: UserEvent, write: ReturnType<typeof holdToRefuse>, words: string) {
  await waitFor(() => expect(write.spy).toHaveBeenCalled());
  await user.click(screen.getByRole("button", { name: "leave" }));
  await act(async () => write.refuse());
  expect(await screen.findByText(words)).toBeInTheDocument();
}

/** Try again makes the write: the notice goes. */
export async function tryAgain(user: UserEvent, words: string) {
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(screen.queryByText(words)).not.toBeInTheDocument());
}
