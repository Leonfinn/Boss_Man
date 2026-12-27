import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { DockerLine } from "../src/pages/settings/System";

// A rendering check of the Server health box's Docker line (BOS-2919): the four Docker categories with their size, the
// 7-day change and what is reclaimable, folded into a "Docker:" line that stays inside the card at the owner's two
// devices and a phone. Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `docker-disk-${name}.png`) : null);

const GB = 1024 ** 3;
const docker = [
  { key: "images" as const, sizeBytes: 40 * GB, reclaimableBytes: 12 * GB, weekAgoBytes: 38 * GB },
  { key: "buildCache" as const, sizeBytes: 70 * GB, reclaimableBytes: 68 * GB, weekAgoBytes: 30 * GB },
  { key: "volumes" as const, sizeBytes: 5 * GB, reclaimableBytes: 1 * GB, weekAgoBytes: 5 * GB },
  { key: "containers" as const, sizeBytes: 2 * GB, reclaimableBytes: 0, weekAgoBytes: 2 * GB },
];

const html = (rows: typeof docker | undefined) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(
  <section className="card" data-testid="card" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
    <h2 style={{ fontSize: 17, fontWeight: 600 }}>Server health</h2>
    <ul style={{ fontSize: 14, margin: 0, paddingLeft: 18, minWidth: 0 }}>
      <li>Data disk</li>
      <DockerLine docker={rows} />
    </ul>
  </section>,
)}</main></body></html>`;

const read = () => {
  document.querySelectorAll("details").forEach((d) => d.setAttribute("open", ""));
  const line = document.querySelector('[data-testid="health-docker"]') as HTMLElement | null;
  const card = document.querySelector('[data-testid="card"]') as HTMLElement;
  const table = line?.querySelector("table") as HTMLElement | null;
  const cells = [...(table?.querySelectorAll("td") ?? [])].map((td) => {
    const el = td as HTMLElement;
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const lineHeight = parseFloat(style.lineHeight) || 21;
    const verticalPadding = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    return {
      text: el.innerText.trim(),
      lines: Math.max(1, Math.round((box.height - verticalPadding) / lineHeight)),
    };
  });
  return {
    hasLine: !!line,
    text: line?.innerText ?? "",
    tableRight: table?.getBoundingClientRect().right ?? 0,
    cardRight: card.getBoundingClientRect().right,
    pageWidth: document.documentElement.clientWidth,
    innerWidth: window.innerWidth,
    scrollOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    cells,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("server health Docker line in a real browser (BOS-2919)", () => {
  for (const d of devices) {
    it(`${d.name}: every Docker category shows its size, its 7-day change and what is reclaimable, inside the card`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html(docker), { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.innerWidth).toBe(d.viewport.width);
        expect(got.hasLine).toBe(true);
        for (const part of ["Images", "Rebuild leftovers", "Volumes", "Containers"]) expect(got.text).toContain(part);
        expect(got.text).toContain("70.0 GB"); // build cache size
        expect(got.text).toContain("+40.0 GB in 7 days"); // build cache 30 -> 70
        expect(got.text).toContain("68.0 GB that can be freed");
        // Each figure stays readable: a cell may wrap at word boundaries (at most two lines), never into slivers.
        for (const cell of got.cells.filter((c) => c.text)) expect(cell.lines, cell.text).toBeLessThanOrEqual(2);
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

  it("renders nothing when the host has not reported Docker", async () => {
    const page = await browser!.newPage({ viewport: { width: 1667, height: 724 } });
    try {
      await page.setContent(html(undefined), { waitUntil: "load" });
      const got = await page.evaluate(read);
      expect(got.hasLine).toBe(false);
      const path = await shotPath("before-no-docker");
      if (path) await page.screenshot({ path, fullPage: true });
    } finally {
      await page.close();
    }
  });
});
