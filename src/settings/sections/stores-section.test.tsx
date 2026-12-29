import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useNavigate, useRoutes } from "react-router";
import { ActiveTripProvider } from "@/contexts/active-trip-context";
import { FactoryProvider } from "@/contexts/factory-context";
import { ThemeProvider } from "@/contexts/theme-context";
import { ToastProvider } from "@/contexts/toast-context";
import { StoreRepository } from "@/db/repositories/store-repository";
import { appRoutes } from "@/routes";
import { GROUPS, SECTIONS } from "../registry";

// The Stores screen (/stores) is the only place to correct or delete a store, so it has to be reachable by tapping (mw-mr4xgrw.241).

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

async function tapToSettings(user: ReturnType<typeof userEvent.setup>) {
  await user.click(within(screen.getByRole("navigation")).getByRole("link", { name: "Settings" }));
}

describe("Settings, Stores", () => {
  beforeEach(() => {
    localStorage.setItem("tradetracker-theme", "light");
  });

  it("opens the Stores screen from Settings, among Your data, and Back returns to the row", async () => {
    const user = userEvent.setup();
    const { container } = renderApp();

    await tapToSettings(user);
    await user.click(screen.getByRole("link", { name: /^Stores/ }));

    expect(await screen.findByRole("heading", { level: 1, name: "Stores" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Phone back" }));

    expect(await screen.findByRole("heading", { level: 1, name: "Settings" })).toBeInTheDocument();
    expect(container.querySelector('[data-setting="stores"]')).toHaveAttribute("aria-current", "location");

    const group = GROUPS.find((g) => g.title === "Your data");
    const section = SECTIONS.find((s) => s.title === "Stores");
    expect(group?.sections).toContain(section?.id);
  });

  it.each(["stores", "shop"])("is found by searching Settings for '%s'", async (word) => {
    const user = userEvent.setup();
    renderApp();

    await tapToSettings(user);
    await user.type(screen.getByRole("searchbox"), word);

    expect(screen.getByRole("button", { name: /^Stores/ })).toBeInTheDocument();
  });

  it("reaches the edit form of a store from Home by tapping only", async () => {
    await new StoreRepository().create({ name: "Stop & Shpo" });
    const user = userEvent.setup();
    renderApp();

    await tapToSettings(user);
    await user.click(screen.getByRole("link", { name: /^Stores/ }));
    await user.click(await screen.findByRole("button", { name: /^Stop & Shpo/ }));

    expect(await screen.findByRole("heading", { level: 1, name: "Edit Store" })).toBeInTheDocument();
    expect(await screen.findByLabelText("Store Name")).toHaveValue("Stop & Shpo");
    // drawn only once the trips and prices that name the store have been counted
    expect(await screen.findByRole("button", { name: "Delete Store" })).toBeInTheDocument();
  });
});
