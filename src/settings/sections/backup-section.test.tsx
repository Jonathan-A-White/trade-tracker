import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useNavigate, useRoutes } from "react-router";
import { ActiveTripProvider } from "@/contexts/active-trip-context";
import { FactoryProvider } from "@/contexts/factory-context";
import { ThemeProvider } from "@/contexts/theme-context";
import { ToastProvider } from "@/contexts/toast-context";
import { appRoutes } from "@/routes";
import { GROUPS, SECTIONS } from "../registry";

// The Data screen (/export) holds the only full backup and its restore, so it has to be reachable by tapping (mw-mr4xgrw.208).

/** The app's own routes, with a button that does what the phone's Back does. */
function Routes() {
  const navigate = useNavigate();
  return (
    <>
      <button type="button" onClick={() => void navigate(-1)}>
        Phone back
      </button>
      {useRoutes(appRoutes)}
    </>
  );
}

function renderApp() {
  return render(
    <ThemeProvider>
      <ActiveTripProvider>
        <ToastProvider>
          <FactoryProvider checkLicence={async () => ({ state: "none", checkedAt: "x" })}>
            <MemoryRouter initialEntries={["/"]}>
              <Routes />
            </MemoryRouter>
          </FactoryProvider>
        </ToastProvider>
      </ActiveTripProvider>
    </ThemeProvider>,
  );
}

describe("Settings, Backup and CSV", () => {
  beforeEach(() => {
    localStorage.setItem("tradetracker-theme", "light");
  });

  it("is tapped to from Settings, among Your data, and Back returns to it", async () => {
    const user = userEvent.setup();
    const { container } = renderApp();

    await user.click(within(screen.getByRole("navigation")).getByRole("link", { name: "Settings" }));
    await user.click(screen.getByRole("link", { name: /^Backup and CSV/ }));

    expect(await screen.findByRole("heading", { level: 1, name: "Data" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Export Backup (JSON)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Export CSV" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Phone back" }));

    expect(await screen.findByRole("heading", { level: 1, name: "Settings" })).toBeInTheDocument();
    expect(container.querySelector('[data-setting="backup"]')).toHaveAttribute("aria-current", "location");

    const group = GROUPS.find((g) => g.title === "Your data");
    const section = SECTIONS.find((s) => s.title === "Backup and CSV");
    expect(group?.sections).toContain(section?.id);
  });
});
