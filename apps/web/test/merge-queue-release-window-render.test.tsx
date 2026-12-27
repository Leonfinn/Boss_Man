import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { ReleaseWindowLines, type ReleaseWindow } from "../src/pages/MergeQueue";

// BOS-3211: while a release window is open, the Merges tab says so above the line: workflow-file changes wait, why (the
// docs check on main) and when it closes. This renders the real component with the real styles.css in a headless browser at
// the owner's two devices and a phone width, with one window and with two (a second project), and checks the words are on
// screen, each line sits inside the page and nothing runs off sideways.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>;
  close: () => Promise<void>;
};

async function launch(): Promise<Browser | null> {
  let chromium: { launch: (opts?: { executablePath?: string }) => Promise<Browser> };
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath } : {});
    } catch {
      // try the next one
    }
  }
  return null;
}

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `merge-queue-release-window-${name}.png`) : null);

const one: ReleaseWindow = {
  projectId: "p1",
  project: "Development",
  label: "release window (closes when a Release run releases or is refused, or at 3 Dec 22:00 UTC)",
  closes: "It closes when a Release run releases or is refused, or at 3 Dec 22:00 UTC.",
  why: "The docs check up to 0123456789ab reached main at 2 Dec 10:00 UTC. A Release can only use it while main's workflow files and the docs-check line in CHANGELOG.md stay as they are, so approved changes to .github/workflows/ and that line wait until a Release run releases or is refused.",
  closesBy: "2026-12-03T22:00:00.000Z",
};
const two: ReleaseWindow = { ...one, projectId: "p2", project: "Website", closes: "It closes when the Release run going now releases or is refused, or at 3 Dec 22:00 UTC." };
// BOS-4881: the two half-made cases, with and without a Release run going now.
const halfWhy = "A half-made release of 0.1.0-beta.5 is waiting to be finished: its Release run failed after adding the version tags to the images, so approved changes to .github/workflows/ and the docs-check line in CHANGELOG.md wait until a Release run finishes the release (record 0123456789ab).";
const half: ReleaseWindow = { ...one, projectId: "p3", project: "Half", why: halfWhy, closes: "It closes when a Release run finishes the release, or at 3 Dec 22:00 UTC." };
const halfGoing: ReleaseWindow = { ...half, projectId: "p4", project: "Half going", closes: "A Release run is going now. It closes when a Release run finishes the release, or at 3 Dec 22:00 UTC." };

const page = (windows: ReleaseWindow[]) => `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<ReleaseWindowLines windows={windows} />)}<p id="after">next</p></main></body></html>`;

const read = () => {
  const main = document.querySelector("main")!.getBoundingClientRect();
  const after = document.getElementById("after")!.getBoundingClientRect();
  return [...document.querySelectorAll('[data-release-window="true"]')].map((p) => {
    const r = p.getBoundingClientRect();
    return {
      text: (p as HTMLElement).innerText,
      role: p.getAttribute("role"),
      inside: r.left >= main.left - 0.5 && r.right <= main.right + 0.5,
      height: r.height,
      overflow: p.scrollWidth - p.clientWidth,
      aboveNext: r.bottom <= after.top + 0.5,
    };
  });
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("merge queue release window line in a real browser (BOS-3211)", () => {
  for (const d of devices) {
    it(`${d.name}: the open window is named with why and when it closes, inside the page`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await p.setContent(page([one]), { waitUntil: "load" });
        const [line, ...rest] = await p.evaluate(read);
        expect(rest).toHaveLength(0);
        expect(line!.text).toMatch(/^Release window open: changes to workflow files or the docs-check line wait\. The docs check up to 0123456789ab reached main/);
        expect(line!.text).toContain("It closes when a Release run releases or is refused, or at 3 Dec 22:00 UTC.");
        expect(line!.role).toBe("status");
        expect(line!.inside).toBe(true);
        expect(line!.overflow).toBeLessThanOrEqual(1);
        expect(line!.height).toBeGreaterThan(0);
        expect(line!.aboveNext).toBe(true);
        const shot = await shotPath(`${d.name}-one`);
        if (shot) await p.screenshot({ path: shot, fullPage: true });

        // Two projects: each line names its project.
        await p.setContent(page([one, two]), { waitUntil: "load" });
        const both = await p.evaluate(read);
        expect(both.map((l) => l.text.split(":")[0])).toEqual(["Release window open in Development", "Release window open in Website"]);
        expect(both[1]!.text).toContain("It closes when the Release run going now releases or is refused, or at 3 Dec 22:00 UTC.");
        for (const l of both) {
          expect(l.inside).toBe(true);
          expect(l.overflow).toBeLessThanOrEqual(1);
        }

        // Half-made release, with and without a Release run going now (BOS-4881): proper sentences, no repeated opening.
        await p.setContent(page([half, halfGoing]), { waitUntil: "load" });
        const halves = await p.evaluate(read);
        expect(halves).toHaveLength(2);
        for (const l of halves) {
          expect(l.text).not.toContain("It a half-made");
          expect(l.text.match(/half-made release/g)).toHaveLength(1);
          expect(l.text).toContain("It closes when a Release run finishes the release, or at 3 Dec 22:00 UTC.");
          expect(l.inside).toBe(true);
          expect(l.overflow).toBeLessThanOrEqual(1);
        }
        expect(halves[0]!.text).not.toContain("A Release run is going now.");
        expect(halves[1]!.text).toContain("A Release run is going now. It closes when a Release run finishes the release, or at 3 Dec 22:00 UTC.");

        // None open: nothing at all.
        await p.setContent(page([]), { waitUntil: "load" });
        expect(await p.evaluate(read)).toHaveLength(0);
      } finally {
        await p.close();
      }
    });
  }
});
