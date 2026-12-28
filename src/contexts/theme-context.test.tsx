import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ThemeProvider, useTheme } from "./theme-context";

function Screen() {
  const { theme, toggleTheme } = useTheme();
  return <button onClick={toggleTheme}>{theme}</button>;
}

describe("a refused theme write", () => {
  afterEach(() => vi.restoreAllMocks());

  it("still draws the screen, and still changes the theme for this visit", async () => {
    localStorage.setItem("tradetracker-theme", "light");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    const user = userEvent.setup();

    render(
      <ThemeProvider>
        <Screen />
      </ThemeProvider>,
    );
    await user.click(screen.getByRole("button", { name: "light" }));

    expect(screen.getByRole("button", { name: "dark" })).toBeInTheDocument();
    expect(document.documentElement).toHaveClass("dark");
  });
});
