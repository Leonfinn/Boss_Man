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
import type { SettingsPageId } from "@boss-man/shared";

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

const LABELS: Record<string, string> = {
  team: "Team and CEO", company: "Purpose and toggles", reviews: "Reviews", tools: "Tools and deploys",
  email: "Email", watchdog: "Watchdog", notifications: "Notifications", limits: "Limits and checks",
  funding: "Funding", secrets: "Secrets",
};
const labelOf = (id: SettingsPageId) => LABELS[id] ?? id;

let reviews = "";
let secrets = "";
beforeAll(async () => {
  const { render } = await import("@testing-library/react");
  reviews = render(<SeeAlso page="reviews" companyId="c1" labelOf={labelOf} />).container.innerHTML;
  secrets = render(<SeeAlso page="secrets" companyId="c1" labelOf={labelOf} />).container.innerHTML;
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `settings-see-also-${name}.png`) : null);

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

describe.skipIf(!browser)("the See also line renders on the real page (BOS-3725)", () => {
  it("builds the Reviews line with its section links and screen, and an empty line for Secrets", () => {
    expect(reviews).toContain("See also:");
    expect(reviews).toContain("Team and CEO → What the CEO can do without asking");
    expect(reviews).toContain("Purpose and toggles → Toggles");
    expect(reviews).toContain("#/projects");
    expect(secrets).toBe("");
  });

  for (const d of devices) {
    it(`${d.name}: the line and its links fit the page without overflow`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(doc(reviews), { waitUntil: "load" });
        const m = (await page.evaluate(read)) as ReturnType<typeof read>;
        expect(m.shown).toBe(true);
        expect(m.insidePage).toBe(true);
        expect(m.linksInside).toBe(true);
        expect(m.linkCount).toBeGreaterThanOrEqual(2);
        expect(m.pageScroll).toBeLessThanOrEqual(1);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    }, 30_000);
  }
});
