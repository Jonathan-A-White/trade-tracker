import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { db } from "@/db/database";
import { localDay } from "@/core/local-day";
import SpendingReportPage from "./spending-report-page";

beforeEach(async () => {
  await db.delete();
  await db.open();
});

/** The number on the "Trips" card. */
const tripCount = () => screen.getByText("Trips").parentElement?.parentElement?.textContent;

const card = (label: string) => screen.getByText(label).parentElement!.parentElement!;

async function addTrip(id: string, status: "active" | "completed", scannedSubtotal: number) {
  const at = Date.now();
  await db.trips.add({ id, storeId: "s1", status, startedAt: at, scannedSubtotal, createdAt: at, updatedAt: at });
}

const renderPage = () =>
  render(
    <MemoryRouter>
      <SpendingReportPage />
    </MemoryRouter>,
  );

it("shows a dash for Avg / Trip, heard as 'none yet', when the dates hold no completed trip", async () => {
  await addTrip("t1", "active", 0);
  renderPage();
  // the empty state is also drawn while the trips are read, so give the read time to answer
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(card("Avg / Trip")).not.toHaveTextContent("$0.00");
  expect(card("Avg / Trip")).toHaveTextContent("none yet");
  expect(within(card("Avg / Trip")).getByText("—")).toHaveAttribute("aria-hidden", "true");
  expect(card("Total Spent")).toHaveTextContent("$0.00");
  expect(tripCount()).toContain("0");
});

it("shows the average of the completed trips on Avg / Trip", async () => {
  await addTrip("t1", "completed", 10);
  await addTrip("t2", "completed", 20);
  renderPage();
  await waitFor(() => expect(card("Avg / Trip")).toHaveTextContent("$15.00"));
});

it("stays drawn, with its range kept, when the 'To' box is cleared", async () => {
  const startedAt = new Date();
  startedAt.setDate(startedAt.getDate() - 2);
  const at = startedAt.getTime();
  await db.trips.add({ id: "t1", storeId: "s1", status: "completed", startedAt: at, scannedSubtotal: 3, createdAt: at, updatedAt: at });
  render(
    <MemoryRouter>
      <SpendingReportPage />
    </MemoryRouter>,
  );
  await waitFor(() => expect(tripCount()).toContain("1"));
  const to = screen.getByLabelText("To");
  const earlier = (to as HTMLInputElement).value;

  fireEvent.change(to, { target: { value: "" } });

  // a later query still answers, so the page is alive and reading its range
  fireEvent.change(screen.getByLabelText("From"), { target: { value: localDay(new Date()) } });
  await waitFor(() => expect(tripCount()).toContain("0"));
  expect(screen.getByRole("heading", { name: "Spending" })).toBeInTheDocument();
  expect(screen.getByLabelText("To")).toHaveValue(earlier);
});
