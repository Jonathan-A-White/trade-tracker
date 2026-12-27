import { localDay } from "./local-day";

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Each zone's own offset from UTC in December, in hours: a proof that the zone set below is the one in force. */
const zones = [
  { zone: "America/New_York", offset: -5 },
  { zone: "UTC", offset: 0 },
  { zone: "Asia/Tokyo", offset: 9 },
];

describe.each(zones)("localDay in $zone", ({ zone, offset }) => {
  beforeEach(() => {
    vi.stubEnv("TZ", zone);
  });

  it("runs in that zone", () => {
    expect(0 - new Date(Date.UTC(2026, 11, 26, 12)).getTimezoneOffset() / 60).toBe(offset);
  });

  it("gives the day on each side of midnight", () => {
    expect(localDay(new Date(2026, 11, 26, 0, 0, 0, 0))).toBe("2026-12-26");
    expect(localDay(new Date(2026, 11, 26, 23, 59, 59, 999))).toBe("2026-12-26");
    expect(localDay(new Date(2026, 11, 27, 0, 0, 0, 0))).toBe("2026-12-27");
    expect(localDay(new Date(new Date(2026, 11, 27).getTime() - 1))).toBe("2026-12-26");
  });

  it("pads the month and the day, and carries the year over", () => {
    expect(localDay(new Date(2026, 0, 5, 12))).toBe("2026-01-05");
    expect(localDay(new Date(2026, 11, 31, 23, 59))).toBe("2026-12-31");
  });

  it("takes epoch milliseconds as well as a Date", () => {
    expect(localDay(new Date(2026, 11, 26, 20).getTime())).toBe("2026-12-26");
  });

  // America/New_York moves its clocks on 2026-03-08 and 2026-11-01; the other two do not, and hold the same days
  it.each([
    [2, 8, "2026-03-08"],
    [10, 1, "2026-11-01"],
  ])("holds a day the clocks change from its first minute to its last (month %i, day %i)", (month, date, expected) => {
    expect(localDay(new Date(2026, month, date, 0, 0))).toBe(expected);
    expect(localDay(new Date(2026, month, date, 2, 30))).toBe(expected);
    expect(localDay(new Date(2026, month, date, 23, 59, 59, 999))).toBe(expected);
    expect(localDay(new Date(new Date(2026, month, date + 1).getTime() - 1))).toBe(expected);
  });
});
