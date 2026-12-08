import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { menuPathProblems, walkingMenuRoot } from "../src/services/owner-screens.js";

// BOS-3760: every Boss Man menu path a website guide names ("Settings → Server and runner → Updates") is walked with the
// same screen map owner cards use (owner-screens.ts, DR-065), so a renamed or moved page is caught in the guide before a
// new owner follows it to a page that isn't there. Both arrows the guides use ("→" and ">") are read.

const GUIDES = join(import.meta.dirname, "../../site/src/guides");

/**
 * Lines that start a path with a Boss Man menu word but name a screen in another product, so the map can't judge them.
 * One reason per entry; `has` is a piece of the line, so a Boss Man path on the same line still isn't skipped by it
 * (the check below insists the line holds the other product's words).
 */
const OTHER_PRODUCTS: Array<{ file: string; has: string; reason: string }> = [
  { file: "outgoing-email.md", has: "In Proton Mail, open **Settings → All settings", reason: "Proton Mail's own settings menu" },
  { file: "first-company-and-ticket.md", has: "On Gitea, open **Settings > Applications", reason: "Gitea's own settings menu" },
  { file: "checks-and-check-workers.md", has: "**On Gitea:** open **Settings → Applications", reason: "Gitea's own settings menu" },
  { file: "phone-notifications.md", has: "auth key (Settings → Keys)", reason: "the Tailscale admin console's Settings → Keys page" },
  { file: "phone-notifications.md", has: "Open **Settings → Focus**", reason: "the iPhone's own Settings → Focus" },
  { file: "troubleshooting.md", has: "Open **Settings → Focus**", reason: "the iPhone's own Settings → Focus" },
  { file: "what-agents-cost.md", has: "claude.ai under **Settings → Usage**", reason: "claude.ai's own Settings → Usage" },
];

const guideFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? guideFiles(join(dir, e.name)).map((f) => join(e.name, f)) : e.name.endsWith(".md") ? [e.name] : []));

const FILES = guideFiles(GUIDES);

/** The refusals the screen map gives for each line of a guide that holds a path. */
function refusals(file: string, text: string): string[] {
  const out: string[] = [];
  text.split("\n").forEach((line, i) => {
    if (!/→|->|\s>\s/.test(line)) return;
    if (OTHER_PRODUCTS.some((o) => o.file === file && line.includes(o.has))) return;
    for (const problem of menuPathProblems(line)) out.push(`${file}:${i + 1}: ${problem}\n    ${line.trim().slice(0, 200)}`);
  });
  return out;
}

describe("website guides: Boss Man menu paths", () => {
  it("finds the guides and a real number of paths in them (a broken reader would pass an empty set)", () => {
    expect(FILES.length).toBeGreaterThanOrEqual(40);
    const walking = FILES.reduce(
      (n, f) => n + readFileSync(join(GUIDES, f), "utf8").split("\n").filter((l) => walkingMenuRoot(l) !== null).length,
      0,
    );
    expect(walking).toBeGreaterThanOrEqual(80);
  });

  it("refuses a path to a page that isn't there, with either arrow", () => {
    expect(refusals("x.md", "Open **Settings → Nonsense page** and save.")).toHaveLength(1);
    expect(refusals("x.md", "Open **Settings > Nonsense page** and save.")).toHaveLength(1);
    expect(refusals("x.md", "Open **Settings > Server and runner > Updates** and save.")).toEqual([]);
    // The Settings menu's last group is "Company", with the one page "Purpose and toggles" (Settings.tsx, BOS-3256).
    expect(refusals("x.md", "Turn it on in **Settings → Company → Purpose and toggles**.")).toEqual([]);
    expect(refusals("x.md", "Turn it on in **Settings → Company → Nonsense page**.")).toHaveLength(1);
  });

  it("keeps the other-products list to lines that really are about the other product", () => {
    for (const o of OTHER_PRODUCTS) {
      const text = readFileSync(join(GUIDES, o.file), "utf8");
      expect(text, `${o.file}: ${o.reason}`).toContain(o.has);
    }
  });

  it("every guide's Boss Man menu path walks to a page the app has", () => {
    const problems = FILES.flatMap((f) => refusals(f, readFileSync(join(GUIDES, f), "utf8")));
    expect(problems.join("\n")).toBe("");
  });
});
