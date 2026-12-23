import { readFileSync } from "node:fs";
import { appUpdateOptions, readServedChangelog } from "@/services/app-update-options";

// CHANGELOG.md is what mw next writes a What's new line into at each landing with news (rigs/trade-tracker.toml names it in
// changelog_files). Format as in Lampas: "# What's new", then per version "## 0.1.N", "_date_", one "- New:" /
// "- Fixed:" sentence, newest first (mw-yo44a6). A landing whose What's new is none writes nothing, so versions after
// 0.1.32 may be missing; older ones say "- No visible change".
const text = readFileSync("CHANGELOG.md", "utf-8");

const sections = text
  .split(/^## /m)
  .slice(1)
  .map((s) => {
    const [heading, ...rest] = s.split("\n");
    return { version: heading.trim(), body: rest.join("\n") };
  })
  .filter((s) => /^0\.1\.\d+$/.test(s.version));

describe("CHANGELOG.md", () => {
  it("opens with the What's new heading", () => {
    expect(text.startsWith("# What's new\n")).toBe(true);
  });

  it("has its versions strictly down, none twice, and every one from 0.1.1 to 0.1.32", () => {
    const patches = sections.map((s) => Number(s.version.split(".")[2])).filter((n) => n !== 0);
    patches.slice(1).forEach((n, i) => expect(n, `0.1.${n} under 0.1.${patches[i]}`).toBeLessThan(patches[i]));
    expect(patches.filter((n) => n <= 32)).toEqual(Array.from({ length: 32 }, (_, i) => 32 - i));
  });

  it("gives each entry a date and a New:, Fixed: or No visible change line", () => {
    for (const s of sections.filter((s) => s.version !== "0.1.0")) {
      const lines = s.body.split("\n").filter((l) => l.trim() !== "");
      expect(lines[0], s.version).toMatch(/^_\d{4}-\d{2}-\d{2}_$/);
      expect(lines[1], s.version).toMatch(/^- (New: .+|Fixed: .+|No visible change)$/);
    }
  });

  // mw-mr4xgrw.82: with no line after 0.1.32, every new build was taken quietly and his phone never said "Update ready".
  it("has news for a phone running 0.1.157, so a waiting build is offered with Update ready", async () => {
    const served = vi.fn<typeof fetch>(async () => new Response(text));
    const { hasNewsSince } = appUpdateOptions(readServedChangelog(served, "/changelog.md"), "0.1.157");
    await expect(hasNewsSince?.("0.1.157")).resolves.toBe(true);
  });

  it("keeps the notes written before 0.1.1", () => {
    expect(text).toContain("### Photo lookups through the factory");
    expect(text).toContain("### Credits and thanks");
  });
});
