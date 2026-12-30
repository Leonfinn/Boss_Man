import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { ClaudeInstallLine } from "../src/pages/settings/Runner";
import { Section } from "../src/pages/settings/shared";
import { contentEdgeProblems } from "./content-edge";

// BOS-3777: a rendering check of the line Settings → Server and runner shows when Claude Code couldn't be installed on the runner.
// It renders the real component inside the real Settings section with the real styles.css and reads it in a headless browser at the
// owner's two devices (Safari 1550 wide, the Brave foldable 1667×724) and a phone width: the whole sentence is on screen (the
// reason, who is affected, the button to press), it sits inside its section's padding, and it neither scrolls sideways nor
// overlaps what follows it.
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

// Opt-in proof: with BOSSMAN_SCRATCH set, a full-page screenshot per device. Never a repo file.
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `runner-claude-install-line-${name}.png`) : null);

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(
  <Section id="runner-h" title="Runner">
    <ClaudeInstallLine reason="the install didn't finish in 15 minutes" kind="timeout" nextTryAt={new Date(Date.now() + 5 * 60_000).toISOString()} companyId="c1" />
    <p data-testid="after">Next thing on the page.</p>
  </Section>,
)}</main></body></html>`;

const read = () => {
  const line = document.querySelector('[data-testid="runner-pack-fault"]') as HTMLElement;
  const after = document.querySelector('[data-testid="after"]') as HTMLElement;
  const section = line.closest("section") as HTMLElement;
  const sentence = line.querySelector("span") as HTMLElement;
  const button = line.querySelector('[data-testid="claude-pack-retry"]') as HTMLElement;
  const r = line.getBoundingClientRect();
  const s = section.getBoundingClientRect();
  const rects = [...sentence.getClientRects()];
  const last = rects[rects.length - 1] ?? sentence.getBoundingClientRect();
  const br = button.getBoundingClientRect();
  const sameLine = br.top < last.bottom - 1 && last.top < br.bottom - 1;
  return {
    text: line.innerText,
    visible: r.width > 0 && r.height > 0,
    inside: r.left >= s.left - 0.5 && r.right <= s.right + 0.5,
    overflow: line.scrollWidth - line.clientWidth,
    // The next line starts below this one: the sentence doesn't run over it.
    above: r.bottom <= after.getBoundingClientRect().top + 0.5,
    pageScroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    buttonText: button?.innerText ?? "",
    buttonVisible: !!button && br.width > 0 && br.height > 0,
    buttonInside: !!button && br.left >= s.left - 0.5 && br.right <= s.right + 0.5,
    // When the button sits on the sentence's last line it must leave a clear gap after the full stop.
    buttonGap: sameLine ? br.left - last.right : 8,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("the Claude Code install line in a real browser (BOS-3777)", () => {
  for (const d of devices) {
    it(`${d.name}: the whole sentence shows, inside its section, clear of the next line`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.visible).toBe(true);
        expect(got.text).toContain("Claude Code isn't installed on this runner.");
        expect(got.text).toContain("The install didn't finish in 15 minutes. A slow internet connection can cause this.");
        expect(got.text).toMatch(/Boss Man tries again in [45] minutes\./);
        expect(got.text).toContain("Claude agents wait until it is installed. Agents on other programs carry on.");
        expect(got.inside).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(got.above).toBe(true);
        expect(got.pageScroll).toBeLessThanOrEqual(1);
        expect(got.buttonText).toBe("Try again");
        expect(got.buttonVisible).toBe(true);
        expect(got.buttonInside).toBe(true);
        expect(got.buttonGap).toBeGreaterThanOrEqual(4);
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: '[data-testid="runner-pack-fault"]' })).toEqual([]);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
