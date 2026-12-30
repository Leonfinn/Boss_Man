import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { Auth } from "../src/pages/Auth";

// Rendering check for the first-run Setup code field in Auth.tsx (BOS-4208).
// Renders with the real styles.css at the owner's devices (Safari 1550×1611, Brave foldable 1667×724) and phone (390×844).
// Verifies geometry (inside form, no horizontal overflow, ordered below password-again and above submit) and writes screenshots to BOSSMAN_SCRATCH.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const LAUNCH_ARGS = ["--no-sandbox", "--disable-dev-shm-usage", "--disable-crash-reporter", `--crash-dumps-dir=${tmpdir()}`, "--disable-gpu"];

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
  let chromium: { launch: (opts?: { executablePath?: string; args?: string[] }) => Promise<Browser> };
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch({ ...(executablePath ? { executablePath } : {}), args: LAUNCH_ARGS });
    } catch {
      /* try the next one */
    }
  }
  return null;
}

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = (name: string) => (scratch ? path.join(scratch, `auth-setup-code-${name}.png`) : null);

const pageHtml = (firstRun: boolean) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body>${renderToStaticMarkup(<Auth firstRun={firstRun} onDone={() => {}} />)}</body></html>`;

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390x844", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Auth first-run Setup code layout (BOS-4208)", () => {
  for (const d of devices) {
    it(`fits cleanly on ${d.name} without horizontal overflow`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(pageHtml(true), { waitUntil: "load" });
        // Without the viewport line above a phone lays the page out 980 px wide, and every check below passes on the wrong page.
        expect(await page.evaluate(() => window.innerWidth)).toBe(d.viewport.width);
        const measure = () => {
          const form = document.querySelector("form") as HTMLElement;
          const again = document.getElementById("password-again") as HTMLElement;
          const code = document.getElementById("setup-code") as HTMLElement;
          const hint = document.getElementById("setup-code-hint") as HTMLElement;
          const btn = document.querySelector('button[type="submit"]') as HTMLElement;
          const fBox = form.getBoundingClientRect();
          const cBox = code.getBoundingClientRect();
          const hBox = hint.getBoundingClientRect();
          const aBox = again.getBoundingClientRect();
          const bBox = btn.getBoundingClientRect();
          const truenas = [...document.querySelectorAll("details p")].find((p) => p.textContent!.includes("View Logs")) as HTMLElement;
          const tBox = truenas.getBoundingClientRect();
          return {
            truenas: { shown: truenas.checkVisibility(), fits: tBox.left >= fBox.left - 0.5 && tBox.right <= fBox.right + 0.5 && truenas.scrollWidth <= truenas.clientWidth, above: tBox.bottom < bBox.top },
            overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            codeHeight: cBox.height,
            codeInsideForm: cBox.left >= fBox.left - 0.5 && cBox.right <= fBox.right + 0.5,
            hintInsideForm: hBox.left >= fBox.left - 0.5 && hBox.right <= fBox.right + 0.5,
            belowAgain: cBox.top > aBox.bottom,
            aboveSubmit: hBox.bottom < bBox.top,
            // The "Can't find the code?" commands: shown or not, each inside the form and wrapped, not cut off or scrolling sideways.
            commands: [...document.querySelectorAll("details pre")].map((el) => {
              const p = el as HTMLElement;
              const b = p.getBoundingClientRect();
              return { shown: p.checkVisibility(), fits: b.left >= fBox.left - 0.5 && b.right <= fBox.right + 0.5 && p.scrollWidth <= p.clientWidth && p.scrollHeight <= p.clientHeight + 1, above: b.bottom < bBox.top };
            }),
          };
        };
        const metrics = await page.evaluate(measure);
        expect(metrics.overflowX).toBe(false);
        expect(metrics.codeHeight).toBeGreaterThanOrEqual(30);
        expect(metrics.codeInsideForm).toBe(true);
        expect(metrics.hintInsideForm).toBe(true);
        expect(metrics.belowAgain).toBe(true);
        expect(metrics.aboveSubmit).toBe(true);
        expect(metrics.commands.map((c) => c.shown)).toEqual([false, false]);
        expect(metrics.truenas.shown).toBe(false);

        const out = shotPath(d.name);
        if (out) await page.screenshot({ path: out, fullPage: true });

        await page.evaluate(() => document.querySelector("details")!.setAttribute("open", ""));
        const opened = await page.evaluate(measure);
        expect(opened.overflowX).toBe(false);
        expect(opened.truenas).toEqual({ shown: true, fits: true, above: true });
        expect(opened.commands).toEqual([
          { shown: true, fits: true, above: true },
          { shown: true, fits: true, above: true },
        ]);
        const openOut = shotPath(`${d.name}-open`);
        if (openOut) await page.screenshot({ path: openOut, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }

  it("hides the Setup code field on sign-in", async () => {
    const page = await browser!.newPage({ viewport: { width: 1550, height: 1611 } });
    try {
      await page.setContent(pageHtml(false), { waitUntil: "load" });
      const hasCode = await page.evaluate(() => !!document.getElementById("setup-code"));
      expect(hasCode).toBe(false);
    } finally {
      await page.close();
    }
  });
});

describe.skipIf(!browser)("Auth sign-in Forgot your password layout (BOS-4985)", () => {
  for (const d of devices) {
    it(`fits cleanly on ${d.name} closed and open without horizontal overflow`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(pageHtml(false), { waitUntil: "load" });
        expect(await page.evaluate(() => window.innerWidth)).toBe(d.viewport.width);
        const measure = () => {
          const form = document.querySelector("form") as HTMLElement;
          const pw = document.getElementById("password") as HTMLElement;
          const btn = document.querySelector('button[type="submit"]') as HTMLElement;
          const details = document.querySelector("details") as HTMLElement;
          const summary = details.querySelector("summary") as HTMLElement;
          const fBox = form.getBoundingClientRect();
          const pBox = pw.getBoundingClientRect();
          const bBox = btn.getBoundingClientRect();
          const sBox = summary.getBoundingClientRect();
          return {
            overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            summaryText: summary.textContent,
            summaryInsideForm: sBox.left >= fBox.left - 0.5 && sBox.right <= fBox.right + 0.5,
            belowPassword: sBox.top >= pBox.bottom - 0.5,
            aboveSubmit: sBox.bottom < bBox.top,
            commands: [...details.querySelectorAll("pre")].map((el) => {
              const p = el as HTMLElement;
              const b = p.getBoundingClientRect();
              return {
                shown: p.checkVisibility(),
                fits: b.left >= fBox.left - 0.5 && b.right <= fBox.right + 0.5 && p.scrollWidth <= p.clientWidth && p.scrollHeight <= p.clientHeight + 1,
                above: b.bottom < bBox.top,
              };
            }),
          };
        };
        const closed = await page.evaluate(measure);
        expect(closed.overflowX).toBe(false);
        expect(closed.summaryText).toBe("Forgot your password?");
        expect(closed.summaryInsideForm).toBe(true);
        expect(closed.belowPassword).toBe(true);
        expect(closed.aboveSubmit).toBe(true);
        expect(closed.commands.map((c) => c.shown)).toEqual([false, false, false]);

        const out = shotPath(`signin-${d.name}`);
        if (out) await page.screenshot({ path: out, fullPage: true });

        await page.evaluate(() => document.querySelector("details")!.setAttribute("open", ""));
        const opened = await page.evaluate(measure);
        expect(opened.overflowX).toBe(false);
        expect(opened.commands).toEqual([
          { shown: true, fits: true, above: true },
          { shown: true, fits: true, above: true },
          { shown: true, fits: true, above: true },
        ]);

        const openOut = shotPath(`signin-${d.name}-open`);
        if (openOut) await page.screenshot({ path: openOut, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
