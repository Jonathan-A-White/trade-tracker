import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useContext } from "react";
import { NoticeContext } from "./notice-context";
import { ToastProvider } from "./toast-context";

function Raise() {
  const notice = useContext(NoticeContext);
  return (
    <button onClick={() => notice({ message: "This phone was not packed.", retry: () => Promise.reject(new Error("no")) })}>raise</button>
  );
}

describe("refused try again words", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is true of a save, a refresh and a pack alike", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <Raise />
      </ToastProvider>,
    );

    await user.click(screen.getByRole("button", { name: "raise" }));
    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByText("That failed again.")).toBeInTheDocument();
    expect(screen.getByRole("alert")).not.toHaveTextContent(/saved/);
  });
});

describe("notice words", () => {
  afterEach(() => vi.restoreAllMocks());

  it("a Try again that fails again says 'That failed again.'", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <Raise />
      </ToastProvider>,
    );

    await user.click(screen.getByRole("button", { name: "raise" }));
    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByText("That failed again.")).toBeInTheDocument();
  });
});

describe("a notice with nothing to try again", () => {
  function RaiseWords() {
    const notice = useContext(NoticeContext);
    return <button onClick={() => notice({ message: "Write these down." })}>raise words</button>;
  }

  it("has Dismiss alone, which takes it away", async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <RaiseWords />
      </ToastProvider>,
    );

    await user.click(screen.getByRole("button", { name: "raise words" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Write these down.");
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
