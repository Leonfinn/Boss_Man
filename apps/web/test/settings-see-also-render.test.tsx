// @vitest-environment jsdom
// BOS-3725: the "See also" line on Settings pages that share a subject. Rendered from the real component with the
// real styles.css and read in a headless browser at the owner's two devices (Safari 1550 wide, the Brave foldable
// 1667×724) and a phone width: the line stays inside the page and wraps rather than overflowing, and a page that
// shares nothing draws nothing. A real-browser check, not a CSS-text one (BOS-2511, DR-075). Skipped, not failed,
// where no browser is installed; screenshots go to $BOSSMAN_SCRATCH when it is set.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SeeAlso } from "../src/components/SeeAlso";
import { SETTINGS_SUBJECTS, type SettingsPageId } from "@boss-man/shared";
import { contentEdgeProblems } from "./content-edge";

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

const LABELS: Record<string, string> = {
  team: "Team and CEO", company: "Purpose and toggles", reviews: "Reviews", tools: "Tools and deploys",
  email: "Email", watchdog: "Watchdog", notifications: "Notifications", limits: "Limits and checks",
  funding: "Funding", secrets: "Secrets",
};
const labelOf = (id: SettingsPageId) => LABELS[id] ?? id;

// Every Settings page that holds a subject, built once. `team` has five links and is the longest line, so the phone
// loop over all of them is what proves the wrap holds for the hardest case (BOS-3552).
const pageIds = [...new Set(
  SETTINGS_SUBJECTS.flatMap((s) => s.places.filter((p) => "page" in p).map((p) => p.page)),
)] as SettingsPageId[];

const built = new Map<SettingsPageId, string>();
beforeAll(async () => {
  const { render } = await import("@testing-library/react");
  for (const id of pageIds) built.set(id, render(<SeeAlso page={id} companyId="c1" labelOf={labelOf} />).container.innerHTML);
});

afterAll(async () => {
  const { cleanup } = await import("@testing-library/react");
  cleanup();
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

async function launch(engine: "chromium" | "webkit"): Promise<Browser | null> {
  let pw: { chromium: { launch: (opts?: { executablePath?: string }) => Promise<Browser> }; webkit: { launch: (opts?: { executablePath?: string }) => Promise<Browser> } };
  try {
    pw = createRequire(import.meta.url)("playwright");
  } catch {
    return null;
  }
  if (engine === "webkit") {
    try {
      return await pw.webkit.launch();
    } catch {
      return null;
    }
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await pw.chromium.launch(executablePath ? { executablePath } : {});
    } catch {
      // try the next one
    }
  }
  return null;
}

// The public website changes are checked in Safari's engine as well as Chrome (standing rule), so every device run is
// repeated on WebKit. Each engine is skipped, not failed, when it is not installed.
const engines = [
  { id: "chromium" as const, browser: await launch("chromium") },
  { id: "webkit" as const, browser: await launch("webkit") },
];
afterAll(async () => {
  for (const e of engines) await e.browser?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `settings-see-also-${name}.png`) : null);

// Two Settings pages that hold a subject, captured at the owner's two widths. "before" is the page's top without the
// See also line (as it was); "after" is the same top with the line, so the pair shows what the owner gains. Read the
// line inside the test body, after beforeAll has built it.
const pageHtml = (pageId: SettingsPageId) => built.get(pageId) ?? "";
const twoPageIds = ["reviews", "watchdog"] as const;

const doc = (inner: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body { margin: 0; } main { padding: 16px; max-width: 760px; }
</style></head><body><main>${inner}</main></body></html>`;

const read = () => {
  const nav = document.querySelector('[data-testid="see-also"]') as HTMLElement | null;
  const b = nav?.getBoundingClientRect();
  const links = nav ? [...nav.querySelectorAll("a")] : [];
  const linkRects = links.map((a) => a.getBoundingClientRect());
  return {
    shown: !!b && b.height > 0 && b.width > 0,
    insidePage: !!b && b.left >= -0.5 && b.right <= window.innerWidth + 1,
    linksInside: linkRects.every((r) => r.left >= -0.5 && r.right <= window.innerWidth + 1),
    linkCount: links.length,
    text: nav?.textContent ?? "",
    pageScroll: document.documentElement.scrollWidth - window.innerWidth,
  };
};

const devices = [
  { name: "brave-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

const running = engines.filter((e) => e.browser);

describe.skipIf(running.length === 0)("the See also line renders on the real page (BOS-3725)", () => {
  it("builds the Reviews line with its section links and screen, and an empty line for Secrets", () => {
    expect(pageHtml("reviews")).toContain("See also:");
    expect(pageHtml("reviews")).toContain("Team and CEO → What the CEO can do without asking");
    expect(pageHtml("reviews")).toContain("Purpose and toggles → Toggles");
    expect(pageHtml("reviews")).toContain("#/projects");
    expect(pageHtml("secrets")).toBe("");
    // The Watchdog page shares stalled runs and alerts with Team and Notifications.
    expect(pageHtml("watchdog")).toContain("See also:");
    expect(pageHtml("watchdog")).toContain("Team and CEO → Run time limit");
    expect(pageHtml("watchdog")).toContain("Notifications");
  });

  for (const d of devices) {
    it(`${d.name}: the line and its links fit the page without overflow (Chromium and WebKit)`, async () => {
      for (const e of running) {
        const page = await e.browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
        try {
          await page.setContent(doc(pageHtml("reviews")), { waitUntil: "load" });
          const m = (await page.evaluate(read)) as ReturnType<typeof read>;
          expect(m.shown, `${e.id} shows a line`).toBe(true);
          expect(m.insidePage, `${e.id} line inside page`).toBe(true);
          expect(m.linksInside, `${e.id} links inside page`).toBe(true);
          expect(m.linkCount).toBeGreaterThanOrEqual(2);
          expect(m.pageScroll, `${e.id} page not scrolling sideways`).toBeLessThanOrEqual(1);
          const path = await shotPath(`${d.name}-${e.id}`);
          if (path) await page.screenshot({ path, fullPage: true });
        } finally {
          await page.close();
        }
      }
    }, 60_000);
  }

  // Every Settings page that holds a subject, at phone width: the line wraps inside the page's content edge rather
  // than touching or crossing its padding (BOS-3552, DR-075). "team" has 5 links, the worst case for wrapping.
  it("every Settings page's line sits inside its content edge at 390px (Chromium and WebKit)", async () => {
    for (const e of running) {
      const page = await e.browser!.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
      try {
        for (const id of pageIds) {
          const html = pageHtml(id);
          if (!html) continue;
          await page.setContent(doc(`<h1 class="set-title">${LABELS[id] ?? id}</h1>${html}`), { waitUntil: "load" });
          expect(await page.evaluate(contentEdgeProblems, { boxSelector: '[data-testid="see-also"]' }), `${id} at 390px on ${e.id}`).toEqual([]);
          const m = (await page.evaluate(read)) as ReturnType<typeof read>;
          expect(m.shown, `${id} shows a line on ${e.id}`).toBe(true);
          expect(m.pageScroll, `${id} page does not scroll sideways on ${e.id}`).toBeLessThanOrEqual(1);
          const path = await shotPath(`${id}-phone-390-${e.id}`);
          if (path) await page.screenshot({ path, fullPage: true });
        }
      } finally {
        await page.close();
      }
    }
  }, 120_000);

  for (const pageId of twoPageIds) {
    for (const d of devices.filter((x) => ["safari-1550", "phone-390"].includes(x.name))) {
      it(`${pageId} at ${d.name}: before (no line) and after (with the line)`, async () => {
        for (const e of running) {
          const html = pageHtml(pageId);
          const page = await e.browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
          try {
            const heading = `<h1 class="set-title">${LABELS[pageId] ?? pageId}</h1><p class="muted">Settings</p>`;
            const before = await shotPath(`${pageId}-${d.name}-before-chromium`);
            if (before && e.id === "chromium") {
              await page.setContent(doc(heading), { waitUntil: "load" });
              await page.screenshot({ path: before, fullPage: true });
            }
            await page.setContent(doc(heading + html), { waitUntil: "load" });
            const m = (await page.evaluate(read)) as ReturnType<typeof read>;
            expect(m.shown).toBe(true);
            expect(m.insidePage).toBe(true);
            expect(m.linksInside).toBe(true);
            expect(m.pageScroll).toBeLessThanOrEqual(1);
            const after = await shotPath(`${pageId}-${d.name}-after-${e.id}`);
            if (after) await page.screenshot({ path: after, fullPage: true });
          } finally {
            await page.close();
          }
        }
      }, 60_000);
    }
  }
});
