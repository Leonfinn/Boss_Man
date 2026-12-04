import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { breakdown as sharedBreakdown } from "@boss-man/shared";
import { DiskBreakdown } from "../src/pages/settings/System";

// BOS-3544: the "where the used space goes" list inside the real Settings shell (the app rail, `main`'s padding,
// `.set-layout`'s grid and `.set-page`), at the owner's two devices: every figure keeps its whole value and unit.
// The earlier BOS-3455 test rendered the card on its own, so it could not see the column being cut by the shell.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A = undefined>(fn: (arg: A) => T, arg?: A) => Promise<T>;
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

const GB = 1024 ** 3;
// Made-up figures in the shapes the live card had: a megabyte part, long notes, a total above the used figure.
const parts = [
  { key: "images", label: "Docker images", value: 15.2 * GB, weekAgo: 14 * GB, note: null },
  { key: "buildCache", label: "Rebuild leftovers", value: 21.4 * GB, weekAgo: 10 * GB, note: "pieces Docker keeps to speed up building a server update; safe to clear" },
  { key: "volumes", label: "Docker volumes", value: 6.1 * GB, weekAgo: null, note: null },
  { key: "containers", label: "Docker containers", value: 15 * 1024 ** 2, weekAgo: null, note: null },
  { key: "workspaces", label: "Runner workspaces", value: 89.7 * GB, weekAgo: 85 * GB, note: "ticket checkouts, shared repositories, kept scratch folders and the package cache" },
  { key: "runnerData", label: "Runner working data", value: 87.4 * GB, weekAgo: 80 * GB, note: "each agent's home folder and the OpenCode clean-up backups" },
  { key: "opencode", label: "OpenCode run history", value: 75.3 * GB, weekAgo: 60 * GB, note: "OpenCode's session database" },
  { key: "claude", label: "Claude run history", value: 5.1 * GB, weekAgo: 4 * GB, note: "transcripts of Claude runs" },
  { key: "backups", label: "Daily database backups", value: 2.9 * GB, weekAgo: null, note: "the newest daily copies of the database the backup service keeps" },
  { key: "reserved", label: "Reserved by the filesystem", value: 25.6 * GB, weekAgo: null, note: "space the disk keeps back for the system administrator; no file uses it, but it is not available, so it counts as used here" },
];
const breakdown = sharedBreakdown(253.2 * GB, parts);

const html = (b: typeof breakdown) => `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>
<div class="app">
  <nav class="side" aria-label="Main"><div class="brand"><span>Boss Man</span></div></nav>
  <main class="main">
    <header class="page-head"><div><a class="set-back" href="#">‹ Settings</a><h1>Updates</h1><p class="sub">Ship the server and runner to the live host.</p></div></header>
    <div class="set-layout">
      <nav class="set-nav" aria-label="Settings pages"><div class="set-group"><ul><li><a href="#" aria-current="page">Updates</a></li></ul></div></nav>
      <div class="set-page" data-testid="set-page">
        <section class="card" data-testid="card" style="display:flex;flex-direction:column;gap:14px">
          <h2 style="font-size:17px;font-weight:600">Server health</h2>
          <ul style="font-size:14px;margin:0;padding-left:18px;min-width:0">
            <li>Data disk: 237.8 GB free of 491.1 GB (48% free)</li>
            ${renderToStaticMarkup(<DiskBreakdown breakdown={b} />)}
          </ul>
        </section>
      </div>
    </div>
  </main>
</div>
</body></html>`;

const read = () => {
  const card = document.querySelector('[data-testid="card"]') as HTMLElement;
  const cardRight = card.getBoundingClientRect().right;
  const rows = Array.from(document.querySelectorAll('[data-testid^="health-part-"], [data-testid="health-remainder"], [data-testid="health-overlap"], [data-testid="health-total"]'));
  const figures = rows.map((row) => {
    const cell = row.querySelector('[role="cell"]:nth-child(2), td:nth-child(2)') as HTMLElement;
    const r = cell.getBoundingClientRect();
    // The figure's own text, measured by a range, so a cell wider than its text can't hide a cut.
    const range = document.createRange();
    range.selectNodeContents(cell);
    const textRight = range.getBoundingClientRect().right;
    return {
      testid: row.getAttribute("data-testid"),
      text: (cell.firstChild?.textContent ?? "").trim(),
      cellRight: r.right,
      textRight,
      clipped: cell.scrollWidth > cell.clientWidth + 1,
    };
  });
  return {
    cardRight,
    scrollOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    figures,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667", viewport: { width: 1667, height: 1668 }, deviceScaleFactor: 3, hasTouch: true },
  // A narrower window than the owner's, where the old table's minimum width clipped the figures.
  { name: "narrow-1200", viewport: { width: 1200, height: 1200 }, deviceScaleFactor: 2 },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true },
  // Large text / browser zoom: the 1667 px window laid out as 833 px wide. The old table failed this one (its minimum
  // width was wider than the card); the grid passes.
  { name: "brave-1667-zoom-200", viewport: { width: 1667, height: 1668 }, deviceScaleFactor: 3, hasTouch: true, zoom: 2 },
];

describe.skipIf(!browser)("server health 'where the used space goes' stays readable in the Settings shell (BOS-3544)", () => {
  for (const d of devices) {
    it(`${d.name}: every figure shows its whole value and unit inside the card`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch });
      try {
        await page.setContent(html(breakdown), { waitUntil: "load" });
        if ("zoom" in d) await page.evaluate((z) => { document.documentElement.style.zoom = String(z); }, d.zoom);
        const got = await page.evaluate(read);
        expect(got.figures.length).toBe(parts.length + 2); // the parts, the "Not itemised" line and the used total
        for (const f of got.figures) {
          expect(f.text, `${f.testid} figure text`).toMatch(/^\d+(\.\d)? (MB|GB)$/);
          expect(f.clipped, `${f.testid} clipped its figure`).toBe(false);
          expect(f.textRight, `${f.testid} figure runs past the card's right edge`).toBeLessThanOrEqual(got.cardRight + 0.5);
        }
        // Long descriptions wrap; they never push the page wider.
        expect(got.scrollOverflow).toBeLessThanOrEqual(1);
        if (scratch) await page.screenshot({ path: join(scratch, `disk-breakdown-shell-after-${d.name}.png`), fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
