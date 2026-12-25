import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import ActiveTripPage from "./active-trip-page";
import EndTripPage from "./end-trip-page";
import NewTripPage from "./new-trip-page";
import { db } from "@/db/database";
import { TripRepository } from "@/db/repositories/trip-repository";

// the factory's door is not under test here
vi.mock("@/hooks/use-receipt-client", () => ({
  useReceiptClient: () => ({ ready: false, door: "no-key", licence: null, unlock: async () => {}, getClient: () => null }),
}));

const tripRepo = new TripRepository();

async function seedStore() {
  const now = Date.now();
  await db.stores.put({ id: "s1", name: "Corner Shop", createdAt: now, updatedAt: now });
}

async function seedTrip(budget?: number) {
  await seedStore();
  return tripRepo.create({ storeId: "s1", startedAt: Date.now(), budget });
}

function renderPage(page: React.ReactNode) {
  return render(<MemoryRouter>{page}</MemoryRouter>);
}

/** The box as a browser leaves it when he types "1e": value "" and validity.badInput, which jsdom never reports. */
function typeUnreadable(box: HTMLElement) {
  fireEvent.change(box, { target: { value: "" } });
  Object.defineProperty(box, "validity", { configurable: true, value: { badInput: true, valid: false } });
}

/** He puts a number the browser can read in the same box. */
async function typeNumber(box: HTMLElement, text: string) {
  Reflect.deleteProperty(box, "validity");
  const user = userEvent.setup();
  await user.clear(box);
  await user.type(box, text);
}

function expectRefused(box: HTMLElement, line: string) {
  expect(screen.getByRole("alert")).toHaveTextContent(line);
  expect(box).toHaveAccessibleDescription(line);
  expect(box).toHaveAttribute("aria-invalid", "true");
  expect(box).toHaveFocus();
}

beforeEach(async () => {
  // the db singleton outlives the per-test IDBFactory, so start each test empty
  await Promise.all(db.tables.map((table) => table.clear()));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a number box holding text the browser cannot read", () => {
  it("Trip Budget on the active trip: Save keeps the budget and asks for a number", async () => {
    const trip = await seedTrip(50);
    const update = vi.spyOn(TripRepository.prototype, "updateBudget");
    const user = userEvent.setup();
    renderPage(<ActiveTripPage />);

    await user.click(await screen.findByRole("button", { name: "$50.00 budget" }));
    const box = screen.getByRole("spinbutton");
    typeUnreadable(box);
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(update).not.toHaveBeenCalled();
    expect(box).toBeInTheDocument();
    expectRefused(box, "Type a budget");
    expect((await tripRepo.getById(trip.id))?.budget).toBe(50);

    await typeNumber(box, "40");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument());
    expect((await tripRepo.getById(trip.id))?.budget).toBe(40);
  });

  it("Trip Budget on the active trip: the line is gone when the box is opened again", async () => {
    await seedTrip(50);
    const user = userEvent.setup();
    renderPage(<ActiveTripPage />);

    const open = await screen.findByRole("button", { name: "$50.00 budget" });
    await user.click(open);
    typeUnreadable(screen.getByRole("spinbutton"));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(open);

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("Trip Budget on the active trip: an emptied box still removes the budget", async () => {
    const trip = await seedTrip(50);
    const user = userEvent.setup();
    renderPage(<ActiveTripPage />);

    await user.click(await screen.findByRole("button", { name: "$50.00 budget" }));
    await user.clear(screen.getByRole("spinbutton"));
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(async () => expect((await tripRepo.getById(trip.id))?.budget).toBeUndefined());
  });

  it("Trip Budget on Start Trip: no trip is started and it asks for a number", async () => {
    await seedStore();
    const create = vi.spyOn(TripRepository.prototype, "create");
    const user = userEvent.setup();
    renderPage(<NewTripPage />);

    await user.click(await screen.findByRole("button", { name: /Corner Shop/ }));
    const box = screen.getByLabelText("Trip Budget");
    typeUnreadable(box);
    await user.click(screen.getByRole("button", { name: "Skip & Start" }));

    expect(create).not.toHaveBeenCalled();
    expectRefused(box, "Type a budget");

    await typeNumber(box, "40");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Start Trip" }));
    await waitFor(async () => expect((await tripRepo.getActive())?.budget).toBe(40));
  });

  it("Receipt Total on End Trip: the trip is not saved and it asks for a number", async () => {
    const trip = await seedTrip();
    const complete = vi.spyOn(TripRepository.prototype, "complete");
    const user = userEvent.setup();
    renderPage(<EndTripPage />);

    const box = await screen.findByRole("spinbutton");
    typeUnreadable(box);
    await user.click(screen.getByRole("button", { name: "Save Trip" }));

    expect(complete).not.toHaveBeenCalled();
    expectRefused(box, "Type a total");

    await typeNumber(box, "12.50");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save Trip" }));
    await waitFor(async () => expect((await tripRepo.getById(trip.id))?.actualTotal).toBe(12.5));
  });
});

describe("a number box holding a number below 0", () => {
  it("Trip Budget on the active trip: Save keeps the budget and asks for a number", async () => {
    const trip = await seedTrip(50);
    const update = vi.spyOn(TripRepository.prototype, "updateBudget");
    const user = userEvent.setup();
    renderPage(<ActiveTripPage />);

    await user.click(await screen.findByRole("button", { name: "$50.00 budget" }));
    const box = screen.getByRole("spinbutton");
    await typeNumber(box, "-5");
    expect(box).toHaveValue(-5);
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(update).not.toHaveBeenCalled();
    expect(box).toBeInTheDocument();
    expectRefused(box, "Type a budget");
    expect((await tripRepo.getById(trip.id))?.budget).toBe(50);

    await typeNumber(box, "40");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(async () => expect((await tripRepo.getById(trip.id))?.budget).toBe(40));
  });

  it("Trip Budget on the active trip: 0 still removes the budget", async () => {
    const trip = await seedTrip(50);
    const user = userEvent.setup();
    renderPage(<ActiveTripPage />);

    await user.click(await screen.findByRole("button", { name: "$50.00 budget" }));
    await typeNumber(screen.getByRole("spinbutton"), "0");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(async () => expect((await tripRepo.getById(trip.id))?.budget).toBeUndefined());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("Trip Budget on Start Trip: no trip is started and it asks for a number", async () => {
    await seedStore();
    const create = vi.spyOn(TripRepository.prototype, "create");
    const user = userEvent.setup();
    renderPage(<NewTripPage />);

    await user.click(await screen.findByRole("button", { name: /Corner Shop/ }));
    const box = screen.getByLabelText("Trip Budget");
    await typeNumber(box, "-5");
    expect(box).toHaveValue(-5);
    await user.click(screen.getByRole("button", { name: "Start Trip" }));

    expect(create).not.toHaveBeenCalled();
    expectRefused(box, "Type a budget");
  });

  it("Receipt Total on End Trip: the trip is not saved and it asks for a number", async () => {
    await seedTrip();
    const complete = vi.spyOn(TripRepository.prototype, "complete");
    const user = userEvent.setup();
    renderPage(<EndTripPage />);

    const box = await screen.findByRole("spinbutton");
    await typeNumber(box, "-5");
    expect(box).toHaveValue(-5);
    await user.click(screen.getByRole("button", { name: "Save Trip" }));

    expect(complete).not.toHaveBeenCalled();
    expectRefused(box, "Type a total");
  });
});
