import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { menuPathProblems, walkingMenuRoot } from "../src/services/owner-screens.js";

// BOS-3760: every Boss Man menu path a website guide names ("Settings → Server and runner → Updates") is walked with the
// same screen map owner cards use (owner-screens.ts, DR-065), so a renamed or moved page is caught in the guide before a
// new owner follows it to a page that isn't there. Both arrows ("→" and ">") are read, and a Boss Man path written with
// ">" is refused (BOS-3977), so the guides keep the app's one style.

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

/** The refusals the screen map gives for each line of a guide that holds a path. Fenced code blocks are shell scripts, not prose, so a redirect like `config > boss-man-app.yaml` is not a menu path (BOS-3680). */
function refusals(file: string, text: string): string[] {
  const out: string[] = [];
  let fenced = false;
  text.split("\n").forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) return;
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
    // A shell redirect in a fenced code block is not a menu path (BOS-3680).
    expect(refusals("x.md", "```sh\nconfig > boss-man-app.yaml\n```")).toEqual([]);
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

  // BOS-3977: the app and the owner cards write a path with "→", so the guides do too. In a guide's prose (code blocks
  // and `inline code` left out, where ">" is a shell redirect) a " > " is a path step, so it is refused. That covers the
  // sidebar groups the walker doesn't read ("Activity > Runs", "Team > Agents") as well as Settings. The other products'
  // paths above keep their own style.
  const angleBracketPaths = (file: string, text: string): string[] => {
    let fenced = false;
    return text.split("\n").flatMap((line, i) => {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      if (fenced || OTHER_PRODUCTS.some((o) => o.file === file && line.includes(o.has))) return [];
      if (!/\s>\s/.test(line.replace(/`[^`]*`/g, ""))) return [];
      return [`${file}:${i + 1}: write the menu path with "→", as the app does, not ">"\n    ${line.trim().slice(0, 200)}`];
    });
  };

  it("finds a Boss Man path written with \">\" and passes one written with \"→\" or a shell redirect", () => {
    expect(angleBracketPaths("x.md", "Open **Settings > Server and runner > Updates**.")).toHaveLength(1);
    expect(angleBracketPaths("x.md", "Open **Activity > Runs** in the sidebar.")).toHaveLength(1);
    expect(angleBracketPaths("x.md", "Open **Settings → Server and runner → Updates**.")).toEqual([]);
    expect(angleBracketPaths("x.md", "`pg_dump bossman > ../before-restore.sql`, then open **Settings → Funding**.")).toEqual([]);
    expect(angleBracketPaths("x.md", "Run:\n\n```sh\ncat > notes.sql <<'SQL'\n```\n\nThen open **Team > Agents**.")).toHaveLength(1);
    expect(angleBracketPaths("first-company-and-ticket.md", "- On Gitea, open **Settings > Applications > Generate New Token**.")).toEqual([]);
  });

  it("every guide writes its Boss Man menu paths with \"→\", as the app does", () => {
    const problems = FILES.flatMap((f) => angleBracketPaths(f, readFileSync(join(GUIDES, f), "utf8")));
    expect(problems.join("\n")).toBe("");
  });
});
