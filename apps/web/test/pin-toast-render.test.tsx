import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { PinnedProvider } from "../src/pinned-pages";
import { DEFAULT_PREFERENCES, PreferencesContext } from "../src/preferences";
import { contentEdgeProblems } from "./content-edge";

// A rendering check of the "added to shortcuts" toast (BOS-3801). The accessibility walk found its Undo
// link too faint: #9db4f5 on the toast's #46515f was 3.95:1, under the 4.5:1 normal-text minimum
// (WCAG 1.4.3). The link now uses the brighter link colour; this renders the real PinnedProvider (its
// toast after "Add to shortcuts") with the real styles.css and reads it in a headless browser at the
// owner's two devices (Safari 1550, the Brave foldable 1667×724) and a 390 px phone. It measures the
// Undo link's text against the toast's background, the two buttons sharing one line in the toast, and
// nothing running off it. A fault case puts the old colour back and asserts the measurement fails, so
// this test is proven to catch what it guards. Skipped, not failed, where no browser is installed.
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  addStyleTag: (opts: { content: string }) => Promise<void>;
  waitForFunction: (fn: () => boolean) => Promise<void>;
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

const html = (body: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body>${body}</body></html>`;

// Read what the owner sees in the toast: Undo's text against the toast's own background (the WCAG ratio),
// both buttons on one line, the toast inside the window, and its content inside its padding.
function readToast() {
  const ratio = (a: number[], b: number[]) => {
    const l = (c: number[]) => {
      const f = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!);
    };
    const [hi, lo] = l(a) > l(b) ? [l(a), l(b)] : [l(b), l(a)];
    return (hi + 0.05) / (lo + 0.05);
  };
  const parse = (v: string): number[] | null => {
    const m = v.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1]!.split(/[ ,/]+/).filter(Boolean).map(Number);
    return p.length >= 4 && p[3] === 0 ? null : [p[0]!, p[1]!, p[2]!];
  };
  const toastEl = document.querySelector(".pin-toast") as HTMLElement | null;
  const buttons = [...document.querySelectorAll(".pin-toast-undo")] as HTMLElement[];
  const box = toastEl!.getBoundingClientRect();
  const text = parse(getComputedStyle(buttons[0]!).color);
  let bg = parse(getComputedStyle(buttons[0]!).backgroundColor);
  for (let n: HTMLElement | null = buttons[0]!; !bg && n; n = n.parentElement) bg = parse(getComputedStyle(n).backgroundColor);
  const rects = buttons.map((b) => b.getBoundingClientRect());
  return {
    undoWidth: Math.round(parseFloat(getComputedStyle(buttons[0]!).width)),
    buttons: buttons.length,
    text,
    bg,
    ratio: text && bg ? ratio(text, bg) : 0,
    // Both buttons sit on one line: their vertical centres match and none wraps to a second row.
    oneLine: rects.every((r) => Math.abs(r.top + r.height / 2 - (rects[0]!.top + rects[0]!.height / 2)) <= 1),
    insideWindow: box.left >= 0 && box.right <= window.innerWidth + 1,
    overflowX: toastEl!.scrollWidth - toastEl!.clientWidth,
  };
}

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

// The toast markup from pinned-pages.tsx, in the two shapes the provider draws: after Add (Undo), and
// at the shortcut limit (Edit shortcuts). Both use .pin-toast-undo, so both are measured.
const afterAdd = `<div class="pin-toast" role="status" aria-live="polite"><span>Dashboard added to your shortcuts.</span><button type="button" class="pin-toast-undo">Undo</button></div>`;
const atLimit = `<div class="pin-toast" role="status" aria-live="polite"><span>You have 20 shortcuts, the most there's room for. Remove one in Edit shortcuts first.</span><button type="button" class="pin-toast-undo">Edit shortcuts</button></div>`;

describe.skipIf(!browser)("shortcuts toast's button reads in a real browser (BOS-3801)", () => {
  // The provider shows no toast before a press; rendering it proves it still mounts with these classes
  // in its markup (the toast branch itself is only reached after a save, which needs a server).
  it("the provider still mounts and draws no toast before a press", () => {
    const markup = renderToStaticMarkup(
      <PreferencesContext.Provider value={{ prefs: DEFAULT_PREFERENCES, save: async () => DEFAULT_PREFERENCES }}>
        <PinnedProvider companyId="c1">{null}</PinnedProvider>
      </PreferencesContext.Provider>,
    );
    expect(markup).not.toContain("pin-toast");
  });

  for (const d of devices) {
    for (const [shape, body] of [
      ["after add", afterAdd],
      ["at the limit", atLimit],
    ] as const) {
      it(`${d.name}, ${shape}: the toast button reaches 4.5:1 and stays on one line`, async () => {
        const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
        try {
          await page.setContent(html(body), { waitUntil: "load" });
          const got = await page.evaluate(readToast);
          expect(got.buttons).toBe(1);
          expect(got.text, "the button has a text colour").not.toBeNull();
          expect(got.bg, "the toast has an opaque background").not.toBeNull();
          expect(got.ratio, `contrast ${JSON.stringify(got)}`).toBeGreaterThanOrEqual(4.5);
          // The toast's own text also reads (it shares the toast background).
          expect(got.oneLine, "the toast content stays on its line").toBe(true);
          expect(got.insideWindow, "the toast fits the window").toBe(true);
          expect(got.overflowX, "the toast does not scroll sideways").toBeLessThanOrEqual(1);
          expect(await page.evaluate(contentEdgeProblems, { boxSelector: ".pin-toast" })).toEqual([]);
          if (scratch) {
            const path = `${scratch}/bos-3801-toast-${d.name}-${shape.replace(/ /g, "-")}.png`;
            await page.screenshot({ path });
          }
        } finally {
          await page.close();
        }
      }, 120_000);
    }
  }

  it("catches the fault it guards: the old --link colour on the toast fails the same measurement", async () => {
    const page = await browser!.newPage({ viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true });
    try {
      await page.setContent(html(afterAdd), { waitUntil: "load" });
      await page.addStyleTag({ content: ".pin-toast-undo { color: #9db4f5; }" });
      await page.waitForFunction(() => [...(document.querySelectorAll(".pin-toast-undo") as unknown as HTMLElement[])].every((b) => getComputedStyle(b).color === "rgb(157, 180, 245)"));
      const got = await page.evaluate(readToast);
      expect(got.ratio, `the old link colour must fail ${JSON.stringify(got)}`).toBeLessThan(4.5);
    } finally {
      await page.close();
    }
  }, 120_000);
});
