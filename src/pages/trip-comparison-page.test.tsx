import { render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { db } from "@/db/database";
import TripComparisonPage from "./trip-comparison-page";

beforeEach(async () => {
  await db.delete();
  await db.open();
});

async function addTrip(id: string, scannedSubtotal: number, actualTotal?: number) {
  const at = Date.now();
  await db.trips.add({ id, storeId: "s1", status: "completed", startedAt: at, scannedSubtotal, actualTotal, createdAt: at, updatedAt: at });
}

const renderPage = () =>
  render(
    <MemoryRouter>
      <TripComparisonPage />
    </MemoryRouter>,
  );

const card = (label: string) => screen.getByText(label).parentElement!.parentElement!;

it("leaves both cards out when no trip has an actual total", async () => {
  await addTrip("t1", 10);
  renderPage();
  // the empty words are also drawn while the trips are read, so give the read time to answer
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.getByText("No completed trips with actual totals")).toBeInTheDocument();
  expect(screen.queryByText("Avg Difference")).not.toBeInTheDocument();
  expect(screen.queryByText("Accuracy")).not.toBeInTheDocument();
});

it("shows a dash for Accuracy, heard as 'none yet', when the actual totals add up to $0.00", async () => {
  await addTrip("t1", 5, 0);
  renderPage();
  await screen.findByText("Actual: $0.00");
  expect(card("Avg Difference")).toHaveTextContent("$5.00");
  expect(card("Accuracy")).not.toHaveTextContent("100.0%");
  expect(card("Accuracy")).toHaveTextContent("none yet");
  expect(within(card("Accuracy")).getByText("—")).toHaveAttribute("aria-hidden", "true");
});

it("shows the average difference and the accuracy of the trips that have an actual total", async () => {
  await addTrip("t1", 10, 12);
  await addTrip("t2", 28, 28);
  await addTrip("t3", 99);
  renderPage();
  await waitFor(() => expect(card("Avg Difference")).toHaveTextContent("$1.00"));
  expect(card("Accuracy")).toHaveTextContent("95.0%");
});
