import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { CostRepairPanel } from "../src/pages/settings/Projects";

// A rendering check of the Cost correction panel on Settings → Projects (BOS-3719 restores the screen BOS-3415's merged
// head dropped). It renders the real panel to markup with the real styles.css and reads it in a headless Chromium at the
// owner's devices (the Brave foldable 1667×724 and Safari 1550 wide) and a 390 px phone, for a wide set of months and a
// held-back figure of unusual length. It checks the figures the owner reads are on screen, that nothing runs off the
// page, and that the per-month table sits inside its card by scrolling in its own overflowX wrapper rather than pushing
// the page sideways (the narrow card is the case that matters). Geometry, not class names.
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
  let chromium: { launch: (opts?: { executablePath?: string; args?: string[] }) => Promise<Browser> };
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    process.stderr.write("real-page: playwright not loadable (cost-repair-readout-render)\n");
    return null;
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        // --disable-dev-shm-usage: Docker's default /dev/shm is 64 MB, which parallel Chromium launches exhaust.
        const args = ["--no-sandbox", "--disable-dev-shm-usage", "--disable-crash-reporter"];
        return await chromium.launch(executablePath ? { executablePath, args } : { args });
      } catch (e) {
        process.stderr.write(`real-page: chromium launch failed (${executablePath ?? "playwright default"}, try ${attempt}): ${(e as Error)?.message?.split("\n")[0] ?? e}\n`);
        if (/doesn't exist/.test(String((e as Error)?.message))) break;
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }
  return null;
}

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `cost-repair-readout-${name}.png`) : null);

// Many months, so the table would push a narrow card sideways if it weren't wrapped; a long held-back note, so a line
// would wrap or run off if it weren't contained.
const months = [
  { month: "2026-10", recordedMicros: 1_000_000_000, tokenPricedMicros: 1_500_000_000, correctedMicros: 1_532_800_000, rows: 10 },
  { month: "2026-11", recordedMicros: 16_000_000_000, tokenPricedMicros: 15_690_430_000, correctedMicros: 15_690_430_000, rows: 20 },
  { month: "2026-12", recordedMicros: 2_000_000_000, tokenPricedMicros: 2_100_000_000, correctedMicros: 2_134_000_000, rows: 12 },
];
const readout = {
  report: { dryRun: true, months, runsChanged: 0, rowsChanged: 0 },
  audit: { duplicateRowCount: 3107, orphanRowCount: 0, mismatchedRowCount: 0 },
  figuresAt: "2026-12-03T10:00:00.000Z",
  held: { at: "2026-12-03T09:00:00.000Z", novMicros: 300_000_000 },
};

// The panel inside the same card shape the project page uses (a padded column), so the measurements match the page.
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div id="card" style="max-width: 720px; padding: 10px 0; border-top: 1px solid var(--line)"><section aria-labelledby="cost-repair-p1" style="display:grid;gap:8px;padding-top:12px"><h3 id="cost-repair-p1">Cost correction</h3>${renderToStaticMarkup(<CostRepairPanel r={readout} />)}</section></div></main></body></html>`;

const read = () => {
  const card = document.getElementById("card") as HTMLElement;
  const table = card.querySelector("table") as HTMLElement;
  const wrap = table.parentElement as HTMLElement;
  const cardBox = card.getBoundingClientRect();
  const wrapBox = wrap.getBoundingClientRect();
  return {
    text: card.innerText,
    wrapLeft: wrapBox.left,
    wrapRight: wrapBox.right,
    cardLeft: cardBox.left,
    cardRight: cardBox.right,
    // The wrapper is inside the card; the wider table may scroll inside it (the design), but the wrapper must not run off.
    tableInsideWrap: table.getBoundingClientRect().right <= wrapBox.right + wrap.scrollWidth + 1,
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    docOverflowY: document.documentElement.scrollHeight - document.documentElement.clientHeight,
  };
};

const devices = [
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Cost correction panel in a real browser (BOS-3719)", () => {
  for (const d of devices) {
    it(`${d.name}: the figures are on screen and the table stays inside its card`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = (await page.evaluate(read))!;
        // The figures the owner reads are there, in plain dollars.
        expect(got.text).toContain("2026-11");
        expect(got.text).toContain("$1532.80");
        expect(got.text).toContain("$15690.43");
        expect(got.text).toContain("The correction would change 0 runs (0 cost rows).");
        expect(got.text).toContain("Held back:");
        expect(got.text).toContain("Old cost-row check: 3107 runs");
        // The table's wrapper stays inside the card at every width; on a narrow card the table scrolls in its own box
        // rather than pushing the page sideways.
        expect(got.wrapLeft).toBeGreaterThanOrEqual(got.cardLeft - 1);
        expect(got.wrapRight).toBeLessThanOrEqual(got.cardRight + 1);
        expect(got.tableInsideWrap).toBe(true);
        expect(got.docOverflow).toBeLessThanOrEqual(1);
        const after = await shotPath(d.name);
        if (after) await page.screenshot({ path: after, fullPage: true });
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
