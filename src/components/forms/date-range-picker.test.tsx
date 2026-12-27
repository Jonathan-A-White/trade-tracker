import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { DateRangePicker } from "./date-range-picker";

// his phone's zone, set here so that a gate on a UTC host still proves it
beforeEach(() => {
  vi.stubEnv("TZ", "America/New_York");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function Range() {
  const [range, setRange] = useState(() => ({ start: new Date(2026, 11, 1), end: new Date(2026, 11, 26, 23, 59, 59) }));
  return <DateRangePicker startDate={range.start} endDate={range.end} onChange={(start, end) => setRange({ start, end })} />;
}

describe("the days a date range names", () => {
  it("names the last day of the range in 'To', not the next one", () => {
    render(<Range />);

    expect(screen.getByLabelText("To")).toHaveValue("2026-12-26");
    expect(screen.getByLabelText("From")).toHaveValue("2026-12-01");
  });

  it("leaves a chosen day in the field", () => {
    render(<Range />);

    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-12-20" } });
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-12-05" } });

    expect(screen.getByLabelText("To")).toHaveValue("2026-12-20");
    expect(screen.getByLabelText("From")).toHaveValue("2026-12-05");
  });
});
