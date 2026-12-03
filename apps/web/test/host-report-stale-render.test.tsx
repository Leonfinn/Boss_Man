// @vitest-environment jsdom
// BOS-2890: Settings → This host gains a "Worth a look" line and a "Not updating" tag when the host's report goes quiet.
// Rendered from the real component with the real styles.css and read in a headless browser at the owner's two devices
// (Safari 1550 wide, the Brave foldable 1667×724) and a phone width: the line stays inside the page, it takes one block
// of text (it wraps, never overflows), and the tag sits on the toggle row without pushing it off the edge. A real-browser
// check, not a CSS-text one (BOS-2511, DR-075). Skipped, not failed, where no browser is installed.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ThisHost } from "../src/pages/Settings";

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

const at = "2026-11-10T09:00:00Z";
// A long host name and many facts, so the toggle row is under pressure when the tag joins it.
const view = {
  hostName: "a-very-long-production-host-name-for-the-stale-report-check",
  reportedAt: at,
  reportAge: { ageMs: 42 * 60_000, stale: true, reportedAt: at },
  ownerFacts: [],
  deployerScript: { state: "current" },
  facts: Object.fromEntries(
    Array.from({ length: 14 }, (_, i) => [`fact.key.number.${i}`, { value: `the reported value for fact ${i}`, source: "host", at }]),
  ),
};

let html = "";
beforeAll(async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(view), { status: 200 })));
  const { container, findByTestId } = (await import("@testing-library/react")).render(<ThisHost />);
  // Wait for the panel to actually draw (the poll resolves after mount), not a fixed sleep.
  await findByTestId("host-report-stale");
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `host-report-stale-${name}.png`) : null);

const doc = () => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body { margin: 0; } main { padding: 16px; }
</style></head><body><main>${html}</main></body></html>`;

/** Boxes of the stale line, the tag and the toggle it sits on, and whether anything crosses or leaves the page. */
const read = () => {
  const line = document.querySelector('[data-testid="host-report-stale"]') as HTMLElement | null;
  const tag = document.querySelector('[data-testid="host-report-stale-tag"]') as HTMLElement | null;
  const toggle = document.querySelector(".host-facts-toggle") as HTMLElement | null;
  const lb = line?.getBoundingClientRect();
  const tb = tag?.getBoundingClientRect();
  const gb = toggle?.getBoundingClientRect();
  const inside = (outer: DOMRect | undefined, inner: DOMRect | undefined) => {
    if (!outer || !inner) return false;
    return inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5 && inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5;
  };
  const overlapping = (a: DOMRect | undefined, b: DOMRect | undefined) => {
    if (!a || !b) return false;
    return a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
  };
  return {
    lineShown: !!lb && lb.height > 0 && lb.width > 0,
    tagShown: !!tb && tb.height > 0 && tb.width > 0,
    // The line and the tag stay inside the page.
    lineInsidePage: !!lb && lb.left >= -0.5 && lb.right <= window.innerWidth + 1,
    tagInsidePage: !!tb && tb.left >= -0.5 && tb.right <= window.innerWidth + 1,
    // The tag sits on the toggle row, not somewhere stray, and doesn't overlap the fact count text.
    tagInsideToggle: inside(gb, tb),
    lineOverlapsTag: overlapping(lb, tb),
    text: line?.textContent ?? "",
    pageScroll: document.documentElement.scrollWidth - window.innerWidth,
  };
};

const devices = [
  { name: "brave-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("the stale report line renders on the real panel (BOS-2890)", () => {
  it("built the panel with the line and the tag", () => {
    expect(html).toContain("Worth a look:");
    expect(html).toContain("Not updating");
    expect(html).toContain("The host stopped updating this report 42 minutes ago");
  });

  for (const d of devices) {
    it(`${d.name}: the line and tag fit without overlap or overflow`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(doc(), { waitUntil: "load" });
        const m = (await page.evaluate(read)) as ReturnType<typeof read>;
        expect(m.lineShown).toBe(true);
        expect(m.tagShown).toBe(true);
        expect(m.lineInsidePage).toBe(true);
        expect(m.tagInsidePage).toBe(true);
        expect(m.tagInsideToggle).toBe(true);
        expect(m.lineOverlapsTag).toBe(false);
        expect(m.pageScroll).toBeLessThanOrEqual(1);
        expect(m.text).toContain("The host stopped updating this report 42 minutes ago");
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    }, 30_000);
  }
});
