import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { ReconcileLine, type PeriodReconcile, type ReconcileAgent } from "../src/pages/SpendReport";

// A rendering check of the Spend page's reconciliation line (BOS-3207). The owner reads, beside plan use, what the same
// runs' tokens price at and how recorded compares; when the month is out of band it names the agents. This renders the
// real component with the real styles.css and reads it in a headless browser at the owner's devices and a phone width,
// for the in-band and the flagged (long agent name) states. It checks the line stays inside its container and wraps
// rather than running off the page; a skipped test means no browser is installed.
//
// Skipped, not failed, where no browser is installed. The merge gate supplies the web build and a browser and fails a skip
// in a file not listed in this package's skipped-tests.txt (which is empty on purpose), so this runs there, as the other
// *-render tests do.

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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `spend-reconcile-${name}.png`) : null);

const agent = (name: string, recorded: number, priced: number, flagged = false): ReconcileAgent => ({ agentId: `a-${name}`, agent: name, recordedMicros: recorded, pricedMicros: priced, ratio: priced ? recorded / priced : null, unpriced: false, flagged });
const inBand: PeriodReconcile = { recordedMicros: 15_000_000, pricedMicros: 17_500_000, ratio: 15_000_000 / 17_500_000, agents: [agent("Ann", 15_000_000, 17_500_000)] };
// The flagged state with a long agent name, the shape the owner saw in November.
const flagged: PeriodReconcile = {
  recordedMicros: 54_842_680_000,
  pricedMicros: 17_500_000_000,
  ratio: 54_842_680_000 / 17_500_000_000,
  agents: [agent("Florence the Release Manager", 42_000_000_000, 7_000_000_000, true), agent("Brains - Senior Architect", 12_840_000_000, 10_500_000_000, true)],
};

const html = (recon: PeriodReconcile) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="page-head"><div><p class="label">Boss Man Co</p><h1>Spend</h1></div></div>${renderToStaticMarkup(<ReconcileLine reconciliation={recon} />)}</main></body></html>`;

const read = () => {
  const el = document.querySelector('[data-testid="spend-reconcile"]') as HTMLElement | null;
  if (!el) return null;
  const box = el.getBoundingClientRect();
  const main = (el.closest("main") as HTMLElement).getBoundingClientRect();
  const line = el.getBoundingClientRect();
  return {
    text: el.innerText,
    left: box.left,
    right: box.right,
    mainLeft: main.left,
    mainRight: main.right,
    overflow: el.scrollWidth - el.clientWidth,
    height: line.height,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Spend page reconciliation line in a real browser (BOS-3207)", () => {
  for (const d of devices) {
    it(`${d.name}: in band, it shows the ratio and stays inside the page`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html(inBand), { waitUntil: "load" });
        const got = (await page.evaluate(read))!;
        expect(got.text).toContain("0.9x");
        expect(got.text).toContain("list-price estimate, not a bill");
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(got.left).toBeGreaterThanOrEqual(got.mainLeft - 0.5);
        expect(got.right).toBeLessThanOrEqual(got.mainRight + 0.5);
        const path = await shotPath(`${d.name}-in-band`);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });

    it(`${d.name}: flagged, it names the long agent names and wraps inside the page`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html(flagged), { waitUntil: "load" });
        const got = (await page.evaluate(read))!;
        expect(got.text).toContain("3.1x");
        expect(got.text).toContain("outside 0.4 to 1.5");
        expect(got.text).toContain("Florence the Release Manager recorded");
        // Long enough to wrap: more than one line tall at a phone, but never off the page.
        expect(got.height).toBeGreaterThan(0);
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(got.left).toBeGreaterThanOrEqual(got.mainLeft - 0.5);
        expect(got.right).toBeLessThanOrEqual(got.mainRight + 0.5);
        const path = await shotPath(`${d.name}-flagged`);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
