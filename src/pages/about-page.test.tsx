import { readFileSync } from "node:fs";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import AboutPage from "@/pages/about-page";
import { CREDITS, NEWTON_QUOTE } from "@/content/credits";
import { setYnabOn } from "@/settings/connections";

function renderAbout() {
  return render(
    <MemoryRouter>
      <AboutPage />
    </MemoryRouter>,
  );
}

describe("credits list", () => {
  it("lists every credit in the README's Credits section", () => {
    const readme = readFileSync("./README.md", "utf-8");
    const section = readme.slice(readme.indexOf("\n## Credits"));
    for (const c of CREDITS) {
      expect(section).toContain(`[${c.name}](${c.url})`);
      expect(section).toContain(`[${c.licence}](${c.licenceUrl})`);
    }
  });

  it("gives every credit a name, use, link, licence link and changes", () => {
    for (const c of CREDITS) {
      expect(c.name).not.toBe("");
      expect(c.use).not.toBe("");
      expect(c.url).toMatch(/^https:\/\//);
      expect(c.licence).not.toBe("");
      expect(c.licenceUrl).toMatch(/^https:\/\//);
      expect(c.changes).not.toBe("");
    }
  });
});

describe("What's new", () => {
  it("shows the newest version of CHANGELOG.md that has a line, under a What's new heading", () => {
    const changelog = readFileSync("./CHANGELOG.md", "utf-8");
    const newest = changelog
      .split(/^## /m)
      .slice(1)
      .map((s) => ({ version: s.split("\n")[0].trim(), body: s }))
      // YNAB is Off here, so a line that names it is not shown.
      .find((s) => s.body.split("\n").some((l) => /^- (New|Fixed): /.test(l) && !/ynab/i.test(l)));
    expect(newest).toBeDefined();
    renderAbout();
    expect(screen.getByRole("heading", { name: "What's new" })).toBeInTheDocument();
    expect(screen.getByText(newest!.version)).toBeInTheDocument();
  });

  // mw-mr4xgrw.82: the list stopped at 0.1.32. Versions landed after 0.1.158 go above it, so only those up to it are read.
  it("shows 0.1.158 first of the versions up to it", () => {
    renderAbout();
    const shown = screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent ?? "");
    const upTo = shown.filter((v) => Number(v.split(".")[2]) <= 158);
    expect(upTo[0]).toBe("0.1.158");
  });

  it("shows the lines that name YNAB only while YNAB is On", async () => {
    const line = "Refresh YNAB now fills in category balances that were saved before the app kept them.";
    const off = renderAbout();
    expect(screen.queryByText(line)).not.toBeInTheDocument();
    off.unmount();

    await setYnabOn(true);
    renderAbout();
    expect(await screen.findByText(line)).toBeInTheDocument();
    await setYnabOn(false);
  });
});

describe("Address", () => {
  it("names trade.allmymind.org as the app's address and the old one as retired", () => {
    renderAbout();
    expect(screen.getByRole("heading", { name: "Address" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "trade.allmymind.org" })).toHaveAttribute("href", "https://trade.allmymind.org");
    expect(screen.getByText(/The old address, https:\/\/jonathan-a-white\.github\.io\/trade-tracker\/, is retired after the move/)).toBeInTheDocument();
  });
});

describe("AboutPage", () => {
  it("opens with Newton's line, attributed, before the credits", () => {
    renderAbout();
    const quote = screen.getByText(/standing on the shoulders of Giants/);
    expect(quote).toHaveTextContent(NEWTON_QUOTE.text);
    expect(screen.getByText(/Isaac Newton, letter to Robert Hooke, 1675/)).toBeInTheDocument();
    const firstCredit = screen.getByRole("link", { name: CREDITS[0].name });
    expect(
      quote.compareDocumentPosition(firstCredit) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("lists each credit with its name as link text, licence link and changes", () => {
    renderAbout();
    for (const c of CREDITS) {
      const link = screen.getByRole("link", { name: c.name });
      expect(link).toHaveAttribute("href", c.url);
      const item = link.closest("li");
      expect(item).not.toBeNull();
      const licence = within(item as HTMLElement).getByRole("link", { name: c.licence });
      expect(licence).toHaveAttribute("href", c.licenceUrl);
      expect(item).toHaveTextContent(c.changes);
    }
  });

  it("never shows a raw URL as link text", () => {
    renderAbout();
    for (const a of screen.getAllByRole("link")) {
      expect(a.textContent).not.toMatch(/https?:\/\//);
    }
  });
});
