import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { MemoryByPart } from "../src/pages/settings/System";

// A rendering check of the Server health memory-by-part line (BOS-4108): what each part of Boss Man is using memory for
// now, with the total, and any container whose log has no size limit. It must stay a single line inside the card at the
// owner's two devices and a phone, never widening the page. Skipped, not failed, where no browser is installed (CI's
// web-browser job fails on a skip).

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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `memory-by-part-${name}.png`) : null);

const GB = 1024 ** 3;
const MB = 1024 ** 2;
type Memory = { totalBytes: number; parts: { key: string; label: string; kind: "server" | "database" | "runner" | "other"; memoryBytes: number; memoryLimitBytes: number | null }[]; noLogLimit: string[]; missingMemory?: string[]; logSizeNotMeasured?: boolean; readAt?: string | null };
const memory: Memory = {
  totalBytes: 5 * GB,
  parts: [
    { key: "server", label: "Server", kind: "server", memoryBytes: 900 * MB, memoryLimitBytes: 2 * GB },
    { key: "db", label: "Database", kind: "database", memoryBytes: 300 * MB, memoryLimitBytes: 1 * GB },
    { key: "runner:bm-runner-main", label: "Runner bm-runner-main", kind: "runner", memoryBytes: 3 * GB, memoryLimitBytes: 6 * GB },
    { key: "runner:bm-runner-app", label: "Runner bm-runner-app", kind: "runner", memoryBytes: 400 * MB, memoryLimitBytes: 2 * GB },
    { key: "other", label: "Other containers", kind: "other", memoryBytes: 200 * MB, memoryLimitBytes: null },
  ],
  noLogLimit: ["bm-runner-main", "penpot-frontend"],
};

const html = (m: Memory | null | undefined, missing?: "image-install" | "host-report" | null, staleSince?: string | null) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(
  <section className="card" data-testid="card" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
    <h2 style={{ fontSize: 17, fontWeight: 600 }}>Server health</h2>
    <ul style={{ fontSize: 14, margin: 0, paddingLeft: 18, minWidth: 0 }}>
      <li>Data disk: 100.00 GB in all, 60.00 GB free (60% free).</li>
      <li>Database: 3.00 GB. 1 day ago 2.90 GB, 7 days ago 1.50 GB (growth: +100% in 7 days).</li>
      <li>Database parts: tickets 800 MB, runs 700 MB, other records 500 MB.</li>
      <li>Slow queries: No query is running over 60 seconds.</li>
      <MemoryByPart memory={m} missing={missing} staleSince={staleSince} />
    </ul>
  </section>,
)}</main></body></html>`;

const read = () => {
  const line = (document.querySelector('[data-testid="health-memory"]') ?? document.querySelector('[data-testid="health-memory-stale"]')) as HTMLElement | null;
  const card = document.querySelector('[data-testid="card"]') as HTMLElement;
  const noLimit = document.querySelector('[data-testid="health-log-no-limit"]') as HTMLElement | null;
  const noLogSize = document.querySelector('[data-testid="health-log-size-not-measured"]') as HTMLElement | null;
  return {
    hasLine: !!line,
    text: line?.innerText ?? "",
    noLimitText: noLimit?.innerText ?? "",
    noLogSizeText: noLogSize?.innerText ?? "",
    lineRight: line?.getBoundingClientRect().right ?? 0,
    cardRight: card.getBoundingClientRect().right,
    pageWidth: document.documentElement.clientWidth,
    scrollOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("server health memory by part in a real browser (BOS-4108)", () => {
  for (const d of devices) {
    it(`${d.name}: every part shows its memory with the total, the log with no limit is named, and the line stays inside the card`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html(memory), { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.hasLine).toBe(true);
        for (const part of ["Server", "Database", "Runner bm-runner-main", "Runner bm-runner-app", "Other containers"]) expect(got.text).toContain(part);
        expect(got.text).toContain("3.00 GB");
        expect(got.text).toContain("5.00 GB in all");
        expect(got.noLimitText).toContain("bm-runner-main");
        expect(got.noLimitText).toContain("penpot-frontend");
        expect(got.lineRight).toBeLessThanOrEqual(got.cardRight + 0.5);
        expect(got.cardRight).toBeLessThanOrEqual(got.pageWidth + 0.5);
        expect(got.scrollOverflow).toBeLessThanOrEqual(1);
        const path = await shotPath(`after-${d.name}`);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }

  it("BOS-4655: on an image install, shows memory by part with reading time, uncapped logs and that log size is not measured, staying inside the card on all devices", async () => {
    const imageMemory: Memory = { ...memory, noLogLimit: ["boss-man-db-1"], logSizeNotMeasured: true, readAt: new Date(Date.now() - 60_000).toISOString() };
    for (const d of devices) {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html(imageMemory), { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.hasLine).toBe(true);
        expect(got.text).toContain("as last read");
        expect(got.text).toContain("5.00 GB in all");
        expect(got.noLimitText).toContain("boss-man-db-1");
        expect(got.noLogSizeText).toContain("Log size is not measured on this install.");
        expect(got.lineRight).toBeLessThanOrEqual(got.cardRight + 0.5);
        expect(got.cardRight).toBeLessThanOrEqual(got.pageWidth + 0.5);
        expect(got.scrollOverflow).toBeLessThanOrEqual(1);
        const path = await shotPath(`image-after-${d.name}`);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    }
  });

  it("BOS-4655: when container readings are stale, shows not read since inside the card on all devices", async () => {
    const staleAt = new Date(Date.now() - 2 * 24 * 3_600_000).toISOString();
    for (const d of devices) {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html(null, "image-install", staleAt), { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.hasLine).toBe(true);
        expect(got.text).toContain("not read since");
        expect(got.text).toContain("Log size is not measured on this install.");
        expect(got.lineRight).toBeLessThanOrEqual(got.cardRight + 0.5);
        expect(got.cardRight).toBeLessThanOrEqual(got.pageWidth + 0.5);
        expect(got.scrollOverflow).toBeLessThanOrEqual(1);
        const path = await shotPath(`image-stale-${d.name}`);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    }
  });

  it("renders nothing when the host reported no per-container readings", async () => {
    const page = await browser!.newPage({ viewport: { width: 1667, height: 724 } });
    try {
      await page.setContent(html(null), { waitUntil: "load" });
      const got = await page.evaluate(read);
      expect(got.hasLine).toBe(false);
      const path = await shotPath("before-no-memory");
      if (path) await page.screenshot({ path, fullPage: true });
    } finally {
      await page.close();
    }
  });
});
