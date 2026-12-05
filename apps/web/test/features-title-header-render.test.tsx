// @vitest-environment jsdom
// BOS-3584: the real Features page with a 150-character feature title and a driver called "Helps sign-ups" (and a longer
// one). Rendered to markup with the real styles.css and read in a headless browser at the owner's 1667 and 1550 px
// windows: the whole title must be readable in the Feature column (no "…" cut), the driver's name must show in full in its
// column header, and the Status and Effort dropdowns must sit inside their row with room above and below the text.
// A real-browser check, not a CSS-text one. Skipped, not failed, where no browser is installed.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Company, Driver, Feature, ScoredFeatures } from "../src/api";
import { Features } from "../src/pages/Features";
import { stubFetchByUrl } from "./stub-fetch";

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const drivers = [
  { id: "d1", name: "Helps sign-ups", weight: 2 },
  { id: "d2", name: "Helps first-time visitors finish setting up an account", weight: 1 },
] as Driver[];

const LONG_TITLE =
  "Let a customer who has already paid for a gift card on the web shop send it to a friend by email, text message or printed letter on a date they pick, with a note";

const feature = (i: number, over: Record<string, unknown> = {}): Feature =>
  ({
    id: `f${i}`, companyId: "c1", areaId: null, parentId: null, title: `Feature number ${i}`, description: null, status: "in_progress",
    effort: 3, driverScores: { d1: 2, d2: 3 }, objectiveId: "o1", milestoneId: null, portalVisible: true, keepOffPortal: false,
    createdAt: "2026-10-19T09:00:00Z", demand: 2, value: 2.4, priority: 2.4, tickets: { total: 0, done: 0, items: [] },
    ...over,
  }) as unknown as Feature;

const rows: Feature[] = [feature(0, { title: LONG_TITLE }), feature(1), feature(2, { status: "planned", effort: null })];
const payload: ScoredFeatures = { settings: { demandWeight: 1, ceoTriage: false }, drivers, maxDemand: 12, features: rows };

let html = "";
beforeAll(async () => {
  stubFetchByUrl({
    "/api/companies/c1/features": payload,
    "/api/companies/c1/feedback-settings": { drivers: [], areas: [] },
    "/api/companies/c1/features/*": [],
  });
  const { container, findByText } = (await import("@testing-library/react")).render(
    <Features companies={[company]} companyId="c1" featureId={undefined} go={() => {}} />,
  );
  // Wait for the list to draw (the poll resolves after mount), not a fixed sleep.
  await findByText(LONG_TITLE);
  html = container.innerHTML;
});

afterAll(async () => {
  const { cleanup } = await import("@testing-library/react");
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
});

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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `features-title-header-${name}.png`) : null);

const doc = () => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body { margin: 0; } main { padding: 16px; }
</style></head><body><main>${html}</main></body></html>`;

/** Is every line of the element's text on screen? A clamped box (line-clamp, which scrollHeight does not see through)
 * shows fewer lines than the same text laid out in full, so compare with a copy of it at the same width, clamp off. */
const readAll = (longName: string) => {
  const showsAll = (el: HTMLElement) => {
    const copy = el.cloneNode(true) as HTMLElement;
    const w = el.getBoundingClientRect().width;
    copy.setAttribute("style", `display: block; position: absolute; visibility: hidden; -webkit-line-clamp: none; overflow: visible; max-width: none; width: ${w}px;`);
    el.parentElement!.appendChild(copy);
    const natural = copy.getBoundingClientRect().height;
    copy.remove();
    return el.getBoundingClientRect().height >= natural - 1 && el.scrollWidth <= el.clientWidth + 1;
  };
  const titleLink = [...document.querySelectorAll("td.feature-name a")].find((a) => a.textContent?.startsWith("Let a customer")) as HTMLElement;
  const heads = [...document.querySelectorAll("th .th-clamp")] as HTMLElement[];
  const head = (text: string) => heads.find((h) => h.textContent === text);
  const sel = (label: string) => document.querySelector(`select[aria-label="${label}"]`) as HTMLElement;
  const cellOf = (s: HTMLElement) => s.parentElement as HTMLElement;
  const gaps = (s: HTMLElement) => {
    const cell = cellOf(s).getBoundingClientRect();
    const text = (cellOf(s).querySelector(".cell-text") as HTMLElement).getBoundingClientRect();
    const td = (cellOf(s).closest("td") as HTMLElement).getBoundingClientRect();
    return { cellH: cell.height, selH: s.getBoundingClientRect().height, above: text.top - td.top, below: td.bottom - text.bottom, selInsideCell: s.getBoundingClientRect().height <= cell.height + 0.5 };
  };
  const statusSel = sel(`Status of ${"Feature number 1"}`);
  const effortSel = sel("Effort of Feature number 1");
  return {
    titleShowsAll: showsAll(titleLink),
    titleLines: Math.round(titleLink.getBoundingClientRect().height / parseFloat(getComputedStyle(titleLink).lineHeight || "20")),
    headShort: head("Helps sign-ups") ? showsAll(head("Helps sign-ups")!) : null,
    headLong: head(longName) ? showsAll(head(longName)!) : null,
    // Lines the names take: a name squeezed to a letter or two per line (a column crushed to nothing) is as unreadable as a cut one.
    headShortLines: head("Helps sign-ups") ? Math.round(head("Helps sign-ups")!.getBoundingClientRect().height / parseFloat(getComputedStyle(head("Helps sign-ups")!).lineHeight)) : 99,
    headLongLines: head(longName) ? Math.round(head(longName)!.getBoundingClientRect().height / parseFloat(getComputedStyle(head(longName)!).lineHeight)) : 99,
    status: gaps(statusSel),
    effort: gaps(effortSel),
    pageScroll: document.documentElement.scrollWidth - window.innerWidth,
  };
};

const devices = [
  { name: "brave-1667", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
];

describe.skipIf(!browser)("Features list: long title and long driver names show in full (BOS-3584)", () => {
  it("built the page with the long title and both drivers", () => {
    expect(html).toContain(LONG_TITLE);
    expect(LONG_TITLE.length).toBeGreaterThanOrEqual(150);
    expect(html).toContain("Helps sign-ups");
  });

  for (const d of devices) {
    it(`${d.name}: the whole title and whole driver names show, and the dropdowns have room`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch });
      try {
        await page.setContent(doc(), { waitUntil: "load" });
        const m = (await page.evaluate(readAll, drivers[1]!.name)) as ReturnType<typeof readAll>;
        expect(m.titleShowsAll).toBe(true);
        expect(m.titleLines).toBeGreaterThanOrEqual(1);
        expect(m.headShort).toBe(true);
        expect(m.headLong).toBe(true);
        expect(m.headShortLines).toBeLessThanOrEqual(2);
        expect(m.headLongLines).toBeLessThanOrEqual(6);
        for (const g of [m.status, m.effort]) {
          // The invisible dropdown laid over the value is never taller than the value's own box.
          expect(g.selInsideCell).toBe(true);
          // The value's text keeps at least 4 px above and below it inside the row.
          expect(g.above).toBeGreaterThanOrEqual(4);
          expect(g.below).toBeGreaterThanOrEqual(4);
        }
        expect(m.pageScroll).toBeLessThanOrEqual(1);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    }, 30_000);
  }
});
