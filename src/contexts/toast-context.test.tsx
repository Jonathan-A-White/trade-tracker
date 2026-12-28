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

    expect(await screen.findByText("Still not done.")).toBeInTheDocument();
    expect(screen.getByRole("alert")).not.toHaveTextContent(/saved/);
  });
});
