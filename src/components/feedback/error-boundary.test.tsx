import { render, screen } from "@testing-library/react";
import { ErrorBoundary } from "./error-boundary";

function Broken(): never {
  throw new TypeError("Cannot read properties of undefined (reading 'name')");
}

describe("the error boundary in plain words (mw-mr4xgrw.209)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows the heading and the button, and none of the render error's text", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <ErrorBoundary>
        <Broken />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("heading", { name: "Something went wrong" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try Again" })).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("Cannot read properties");
    expect(logged).toHaveBeenCalledWith("ErrorBoundary caught an error:", expect.any(TypeError), expect.anything());
  });
});
