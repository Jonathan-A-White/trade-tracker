import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
