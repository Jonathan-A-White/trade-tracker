import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation, useNavigate, useRoutes } from "react-router";
import { ActiveTripProvider } from "@/contexts/active-trip-context";
import { FactoryProvider } from "@/contexts/factory-context";
import { ThemeProvider } from "@/contexts/theme-context";
import { ToastProvider } from "@/contexts/toast-context";
import { db } from "@/db/database";
import { ItemRepository } from "@/db/repositories/item-repository";
import { TripItemRepository } from "@/db/repositories/trip-item-repository";
import { TripRepository } from "@/db/repositories/trip-repository";
import { appRoutes } from "@/routes";

vi.mock("@/components/scanner/scanner-viewfinder", () => ({
  ScannerViewfinder: ({ onClose }: { onClose: () => void }) => (
    <button type="button" onClick={onClose}>
      close scanner
    </button>
  ),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

const itemRepo = new ItemRepository();
const tripRepo = new TripRepository();
const tripItemRepo = new TripItemRepository();

beforeEach(async () => {
  // the db singleton outlives the per-test IDBFactory, so start each test empty
  await Promise.all(db.tables.map((table) => table.clear()));
  localStorage.clear();
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  await db.stores.put({ id: "s1", name: "Corner Shop", createdAt: 1, updatedAt: 1 });
});

/** Where the app is, and a button that does what the phone's Back does. */
function Phone() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  return (
    <>
      <button type="button" data-testid="back" data-path={pathname} onClick={() => void navigate(-1)}>
        Phone back
      </button>
      {useRoutes(appRoutes)}
    </>
  );
}

/** The app's own routes, opened at `start`. */
function openApp(start: string) {
  render(
    <ThemeProvider>
      <ActiveTripProvider>
        <ToastProvider>
          <FactoryProvider checkLicence={async () => ({ state: "none", checkedAt: "x" })}>
            <MemoryRouter initialEntries={[start]}>
              <Phone />
            </MemoryRouter>
          </FactoryProvider>
        </ToastProvider>
      </ActiveTripProvider>
    </ThemeProvider>,
  );
  const path = () => screen.getByTestId("back").dataset.path;
  const at = (wanted: string) => waitFor(() => expect(path()).toBe(wanted));
  const back = () => userEvent.click(screen.getByTestId("back"));
  /** Back until `end`: the screens met on the way, `end` last. */
  async function backUntil(end: string) {
    const met: (string | undefined)[] = [];
    while (path() !== end && met.length < 10) {
      await back();
      met.push(path());
    }
    return met;
  }
  return { path, at, back, backUntil };
}

const user = () => userEvent.setup();
const tap = async (role: "button" | "link", name: string | RegExp) => user().click(await screen.findByRole(role, { name }));

/** Settings, then its Stores card. */
async function openStores() {
  const app = openApp("/settings");
  await tap("link", /^Stores/);
  await app.at("/stores");
  return app;
}

async function openStore() {
  const app = await openStores();
  await tap("button", /Corner Shop/);
  await app.at("/stores/s1/edit");
  await screen.findByRole("textbox", { name: "Store Name" });
  return app;
}

describe("Back after saving a store returns to Settings", () => {
  it("after Save", async () => {
    const app = await openStore();
    await tap("button", "Save");
    await app.at("/stores");
    expect(await app.backUntil("/settings")).toEqual(["/settings"]);
  });

  it("after Cancel", async () => {
    const app = await openStore();
    await tap("button", "Cancel");
    await app.at("/stores");
    expect(await app.backUntil("/settings")).toEqual(["/settings"]);
  });

  it("after a new store is saved", async () => {
    const app = await openStores();
    await tap("link", "Add store");
    await user().type(await screen.findByRole("textbox", { name: "Store Name" }), "Big Market");
    await tap("button", "Save");
    await app.at("/stores");
    expect(await app.backUntil("/settings")).toEqual(["/settings"]);
  });

  it("after a new store is cancelled", async () => {
    const app = await openStores();
    await tap("link", "Add store");
    await tap("button", "Cancel");
    await app.at("/stores");
    expect(await app.backUntil("/settings")).toEqual(["/settings"]);
  });

  it("after a store is deleted", async () => {
    const app = await openStore();
    await tap("button", "Delete Store");
    await tap("button", "Delete Store");
    await app.at("/stores");
    expect(await app.backUntil("/settings")).toEqual(["/settings"]);
  });

  it.each(["Save", "Cancel"])("after %s on a new item from Items", async (button) => {
    const app = openApp("/settings");
    await tap("link", "Items");
    await app.at("/items");
    await tap("link", "Add item");
    await user().type(await screen.findByRole("textbox", { name: "Name" }), "Oats");
    await tap("button", button);
    await app.at("/items");
    expect(await app.backUntil("/settings")).toEqual(["/settings"]);
  });
});

describe("a finished form opened by its own address", () => {
  it("ends on the Stores list after Save, with the form not behind it", async () => {
    const app = openApp("/stores/s1/edit");
    await screen.findByRole("textbox", { name: "Store Name" });
    await tap("button", "Save");
    await app.at("/stores");
    await app.back();
    expect(app.path()).toBe("/stores");
  });
});

describe("leaving a finished screen of a trip", () => {
  async function endedTrip() {
    const trip = await tripRepo.create({ storeId: "s1", startedAt: Date.now() });
    const item = await itemRepo.create({ barcode: "111", name: "Oats", currentPrice: 2, unitType: "each" });
    await tripItemRepo.addToTrip({ tripId: trip.id, itemId: item.id, price: 2, quantity: 1, onSale: false });
    await tripRepo.complete(trip.id);
    return trip;
  }

  it("Back after Save Changes never opens the edit page or its scanner again", async () => {
    const trip = await endedTrip();
    const app = openApp("/trips/history");
    await tap("button", /Corner Shop/);
    await tap("link", "Edit");
    await tap("button", "Scan");
    await app.at(`/trips/${trip.id}/edit/scan`);
    await tap("button", "close scanner");
    await app.at(`/trips/${trip.id}/edit`);
    await tap("button", "Save Changes");
    await app.at(`/trips/${trip.id}`);
    expect(await app.backUntil("/trips/history")).toEqual(["/trips/history"]);
  });

  it("Back after Skip on a new trip does not open the form again", async () => {
    const app = openApp("/");
    await tap("link", "Start New Trip");
    await app.at("/trips/new");
    await tap("button", /Corner Shop/);
    await tap("button", /Skip/);
    await app.at("/trips/active");
    expect(await app.backUntil("/")).toEqual(["/"]);
  });

  it("Back after Keep Shopping and after Save Trip does not open End Trip again", async () => {
    const trip = await tripRepo.create({ storeId: "s1", startedAt: 1 });
    const app = openApp("/");
    await tap("link", /Corner Shop|Continue|Resume/);
    await app.at("/trips/active");
    await tap("button", /End Trip/);
    await tap("button", "Keep Shopping");
    await app.at("/trips/active");
    await tap("button", /End Trip/);
    await tap("button", "Save Trip");
    await app.at("/");
    expect((await db.trips.get(trip.id))?.status).toBe("completed");
    await app.back();
    expect(app.path()).toBe("/");
  });
});
