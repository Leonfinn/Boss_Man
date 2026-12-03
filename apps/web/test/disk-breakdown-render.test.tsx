import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { BiggestTables, DiskBreakdown } from "../src/pages/settings/System";

// BOS-3455: the Server health box's "where the used space goes" list in a real browser, with the real styles.css: every
// part, the "Other" line and the used figure sit inside the card at the owner's two devices and a phone, and the figures
// shown add up. Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `disk-breakdown-${name}.png`) : null);

const GB = 1024 ** 3;
// Made-up figures in the proportions of the reported case: a fifth of the used space is in Docker's parts.
const breakdown = {
  usedBytes: 250 * GB,
  rows: [
    { key: "images", label: "Docker images", bytes: 19 * GB, weekAgoBytes: 18 * GB, counted: true, note: null },
    { key: "buildCache", label: "Rebuild leftovers", bytes: 20 * GB, weekAgoBytes: 10 * GB, counted: true, note: "pieces Docker keeps to speed up building a server update; safe to clear" },
    { key: "volumes", label: "Docker volumes", bytes: 5 * GB, weekAgoBytes: null, counted: true, note: null },
    { key: "containers", label: "Docker containers", bytes: 1 * GB, weekAgoBytes: null, counted: true, note: null },
    { key: "workspaces", label: "Runner workspaces", bytes: 60 * GB, weekAgoBytes: 55 * GB, counted: true, note: "ticket checkouts, shared repositories, kept scratch folders and the package cache" },
    { key: "opencode", label: "OpenCode run history", bytes: 80 * GB, weekAgoBytes: 60 * GB, counted: true, note: "OpenCode's session database" },
    { key: "backups", label: "Daily database backups", bytes: 3 * GB, weekAgoBytes: null, counted: true, note: "the newest daily copies of the database the backup service keeps" },
    { key: "database", label: "Database", bytes: 6 * GB, weekAgoBytes: null, counted: false, note: "not added again" },
  ],
  listedBytes: 188 * GB,
  otherBytes: 62 * GB,
  listedOverUsed: false,
};

const html = (b: typeof breakdown | null) => `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(
  <section className="card" data-testid="card" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
    <h2 style={{ fontSize: 17, fontWeight: 600 }}>Server health</h2>
    <ul style={{ fontSize: 14, margin: 0, paddingLeft: 18, minWidth: 0 }}>
      <li>Data disk: 250.0 GB free of 500.0 GB (50% free)</li>
      <DiskBreakdown breakdown={b} />
      <li>
        Database: 6.0 GB.
        <BiggestTables tables={[{ name: "run_events", bytes: 3 * GB }, { name: "tickets", bytes: 1 * GB }]} />
      </li>
    </ul>
  </section>,
)}</main></body></html>`;

const read = () => {
  const line = document.querySelector('[data-testid="health-breakdown"]') as HTMLElement | null;
  const card = document.querySelector('[data-testid="card"]') as HTMLElement;
  const table = line?.querySelector("table") as HTMLElement | null;
  const gbOf = (id: string) => {
    const cell = document.querySelector(`[data-testid="${id}"] td:nth-child(2)`)?.textContent ?? "";
    return Number(cell.replace(/ GB.*/, ""));
  };
  return {
    hasLine: !!line,
    text: line?.innerText ?? "",
    tableRight: table?.getBoundingClientRect().right ?? 0,
    cardRight: card.getBoundingClientRect().right,
    pageWidth: document.documentElement.clientWidth,
    scrollOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    counted: ["images", "buildCache", "volumes", "containers", "workspaces", "opencode", "backups"].map((k) => gbOf(`health-part-${k}`)),
    other: gbOf("health-part-other"),
    total: gbOf("health-part-total"),
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("server health 'where the used space goes' in a real browser (BOS-3455)", () => {
  for (const d of devices) {
    it(`${d.name}: every part, Other and the used figure show, add up, and stay inside the card`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html(breakdown), { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.hasLine).toBe(true);
        for (const part of ["Docker images", "Rebuild leftovers", "Docker volumes", "Docker containers", "Runner workspaces", "OpenCode run history", "Daily database backups", "Other (not measured by Boss Man)", "Used on the disk"]) expect(got.text).toContain(part);
        expect(got.text).toContain("+20.0 GB in 7 days"); // OpenCode 60 -> 80
        expect(got.text).toContain("Already inside the lines above, so not added again: Database 6.0 GB");
        // The figures on screen add up: the counted parts plus Other are the used figure.
        expect(got.counted.reduce((a, b) => a + b, 0) + got.other).toBeCloseTo(got.total, 1);
        expect(got.total).toBe(250);
        expect(got.tableRight).toBeLessThanOrEqual(got.cardRight + 0.5);
        expect(got.cardRight).toBeLessThanOrEqual(got.pageWidth + 0.5);
        expect(got.scrollOverflow).toBeLessThanOrEqual(1);
        const path = await shotPath(`after-${d.name}`);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }

  it("renders nothing when the server sent no breakdown (an older server, or an unreadable disk)", async () => {
    const page = await browser!.newPage({ viewport: { width: 1667, height: 724 } });
    try {
      await page.setContent(html(null), { waitUntil: "load" });
      expect((await page.evaluate(read)).hasLine).toBe(false);
    } finally {
      await page.close();
    }
  });
});
