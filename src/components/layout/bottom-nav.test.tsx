import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { BottomNav } from "./bottom-nav";

/** The names of the tabs that are lit on the screen at `path`. */
function litAt(path: string): string[] {
  render(
    <MemoryRouter initialEntries={[path]}>
      <BottomNav />
    </MemoryRouter>,
  );
  return screen
    .getAllByRole("link")
    .filter((tab) => tab.classList.contains("text-blue-600"))
    .map((tab) => tab.textContent ?? "");
}

describe("BottomNav lights Settings on the Stores screen", () => {
  it.each(["/stores", "/stores/new", "/stores/s1/edit"])("%s", (path) => {
    expect(litAt(path)).toEqual(["Settings"]);
  });
});

// one path for each route of src/routes.tsx, and the tab it belongs to ('*' belongs to none)
describe("BottomNav lights the tab a screen belongs to", () => {
  it.each([
    ["/", "Home"],
    ["/sort/a1", "Home"],
    ["/sort/a1/receipt", "Home"],
    ["/cleanup", "Home"],
    ["/trips/new", "Trips"],
    ["/trips/active", "Trips"],
    ["/trips/active/scan", "Trips"],
    ["/trips/active/photo", "Trips"],
    ["/trips/active/add", "Trips"],
    ["/trips/active/end", "Trips"],
    ["/trips/history", "Trips"],
    ["/trips/t1", "Trips"],
    ["/trips/t1/edit", "Trips"],
    ["/trips/t1/edit/scan", "Trips"],
    ["/trips/t1/edit/photo", "Trips"],
    ["/trips/t1/edit/add", "Trips"],
    ["/items", "Items"],
    ["/items/new", "Items"],
    ["/items/i1", "Items"],
    ["/reports", "Reports"],
    ["/reports/spending", "Reports"],
    ["/reports/frequency", "Reports"],
    ["/reports/price/i1", "Reports"],
    ["/reports/comparison", "Reports"],
    ["/export", "Settings"],
    ["/settings", "Settings"],
    ["/about", "Settings"],
  ])("%s lights %s", (path, tab) => {
    expect(litAt(path)).toEqual([tab]);
  });
});
