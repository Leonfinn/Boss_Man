import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { breakdown as sharedBreakdown } from "@boss-man/shared";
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
const parts = [
  { key: "images", label: "Docker images", value: 19 * GB, weekAgo: 18 * GB, note: null },
  { key: "buildCache", label: "Rebuild leftovers", value: 20 * GB, weekAgo: 10 * GB, note: "pieces Docker keeps to speed up building a server update; safe to clear" },
  { key: "volumes", label: "Docker volumes", value: 5 * GB, weekAgo: null, note: null },
  { key: "containers", label: "Docker containers", value: 1 * GB, weekAgo: null, note: null },
  { key: "workspaces", label: "Runner workspaces", value: 60 * GB, weekAgo: 55 * GB, ceiling: null, note: "ticket checkouts, shared repositories, kept scratch folders and the package cache" },
  // BOS-3548: a folder with a ceiling it is over (80 GB against 20 GB), and one with none set.
  { key: "opencode", label: "OpenCode run history", value: 80 * GB, weekAgo: 60 * GB, ceiling: 20 * GB, note: "OpenCode's session database" },
  { key: "backups", label: "Daily database backups", value: 3 * GB, weekAgo: null, note: "the newest daily copies of the database the backup service keeps" },
  { key: "reserved", label: "Reserved by the filesystem", value: 12 * GB, weekAgo: null, note: "space the disk keeps back for the system administrator" },
];
const apart = [{ key: "database", label: "Database", value: 6 * GB, note: "inside Docker volumes above" }];
const breakdown = sharedBreakdown(250 * GB, parts, { apart });
// The parts came to more than the total (read at different times): an overlap, not a leftover.
const overlapping = sharedBreakdown(100 * GB, parts, { apart });

const html = (b: typeof breakdown | null) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(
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
  const table = line?.querySelector('[role="table"]') as HTMLElement | null;
  const gbOf = (id: string) => {
    const cell = document.querySelector(`[data-testid="${id}"] [role="cell"]:nth-child(2)`)?.textContent ?? "";
    return Number(cell.replace(/ GB.*/, ""));
  };
  return {
    hasLine: !!line,
    text: line?.innerText ?? "",
    tableRight: table?.getBoundingClientRect().right ?? 0,
    cardRight: card.getBoundingClientRect().right,
    pageWidth: document.documentElement.clientWidth,
    scrollOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ceilingOpencode: document.querySelector('[data-testid="health-ceiling-opencode"]')?.textContent ?? null,
    ceilingWorkspaces: document.querySelector('[data-testid="health-ceiling-workspaces"]')?.textContent ?? null,
    ceilingDocker: document.querySelector('[data-testid="health-ceiling-images"]')?.textContent ?? null,
    ceilingRight: document.querySelector('[data-testid="health-ceiling-opencode"]')?.getBoundingClientRect().right ?? 0,
    counted: ["images", "buildCache", "volumes", "containers", "workspaces", "opencode", "backups", "reserved"].map((k) => gbOf(`health-part-${k}`)),
    remainder: gbOf("health-remainder"),
    hasRemainder: !!document.querySelector('[data-testid="health-remainder"]'),
    overlap: gbOf("health-overlap"),
    hasOverlap: !!document.querySelector('[data-testid="health-overlap"]'),
    total: gbOf("health-total"),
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
        for (const part of ["Docker images", "Rebuild leftovers", "Docker volumes", "Docker containers", "Runner workspaces", "OpenCode run history", "Daily database backups", "Reserved by the filesystem", "Not itemised", "Used on the disk"]) expect(got.text).toContain(part);
        expect(got.text).toContain("+20.0 GB in 7 days"); // OpenCode 60 -> 80
        expect(got.text).toContain("Shown for information, not added above: Database 6.0 GB");
        expect(got.text).not.toContain("Other");
        // BOS-3548: each folder's ceiling sits under its name, inside the card: the one it is over says by how much, and one with none says so.
        expect(got.ceilingOpencode).toBe("Should stay under 20.0 GB: over it by 60.0 GB");
        expect(got.ceilingWorkspaces).toBe("No size limit set yet");
        expect(got.ceilingDocker).toBeNull();
        expect(got.ceilingRight).toBeLessThanOrEqual(got.cardRight + 0.5);
        // The figures on screen add up: the parts plus the leftover are the used figure.
        expect(got.hasRemainder).toBe(true);
        expect(got.hasOverlap).toBe(false);
        expect(got.counted.reduce((a, b) => a + b, 0) + got.remainder).toBeCloseTo(got.total, 1);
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

  it("shows parts that came to more than the total as an overlap, never as a leftover", async () => {
    const page = await browser!.newPage({ viewport: { width: 1667, height: 724 } });
    try {
      await page.setContent(html(overlapping), { waitUntil: "load" });
      const got = await page.evaluate(read);
      expect(got.hasOverlap).toBe(true);
      expect(got.hasRemainder).toBe(false);
      expect(got.text).toContain("Overlap");
      expect(got.text).not.toContain("Not itemised");
      expect(got.overlap).toBeCloseTo(got.counted.reduce((a, b) => a + b, 0) - got.total, 1);
    } finally {
      await page.close();
    }
  });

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
