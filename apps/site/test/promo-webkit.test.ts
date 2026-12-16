import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "../scripts/build.mjs";

// BOS-4135: in Safari the home page's silent loop drew two pictures at once (the owner's screenshot, 11 Dec): the
// still/poster stayed above the playing loop. The site's own `img { display: block }` beat the browser's built-in
// `[hidden] { display: none }`, so `still.hidden = true` in promo.js hid nothing and the 720px Board poster stacked
// on top of the 960px loop. Every earlier test ran in Chromium, where the mp4 loop often cannot play, so the poster
// was what the video drew and the fault looked like a harmless repeat.
//
// This runs in WebKit, which plays the loop (BOS-3846), at the owner's laptop width and at a phone width, and it
// measures the drawn boxes rather than reading CSS text: with the loop playing, exactly one of the loop and the still
// has a box, and the loop fills its frame edge to edge. Any element that carries the `hidden` attribute must have no
// box at all, which is the site-wide rule the fix adds.
//
// Needs WebKit and the playwright module (apps/site/package.json). On a laptop without the browser it skips; at the
// merge gate or when BOSSMAN_REQUIRE_BROWSER is set, a missing browser fails the check, so a green run there always
// measured the real page. GitHub CI's `CI / check` job runs every package's suite on ubuntu-latest, which does not
// install Playwright WebKit, so `CI` alone must not be strict here or this file fails there (BOS-4146 is adding WebKit
// to GitHub's `check` job for all site browser tests).

const strict = Boolean(process.env.BOSSMAN_MERGE_CHECK || process.env.BOSSMAN_REQUIRE_BROWSER);
type Page = {
  goto: (url: string, opts?: { waitUntil?: "load" }) => Promise<unknown>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  waitForFunction: <T>(fn: () => T, arg?: unknown, opts?: { timeout?: number }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Context = { newPage: () => Promise<Page>; close: () => Promise<void> };
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number } }) => Promise<Page>;
  newContext: (opts?: { viewport?: { width: number; height: number }; reducedMotion?: "reduce" | "no-preference" }) => Promise<Context>;
  close: () => Promise<void>;
};

let reason = "";
async function launch(): Promise<Browser | null> {
  let webkit: { launch: () => Promise<Browser> };
  try {
    webkit = createRequire(import.meta.url)("playwright").webkit;
  } catch {
    try {
      webkit = createRequire(path.join(process.cwd(), "package.json"))("playwright").webkit;
    } catch {
      reason = "the playwright module is not installed (the site package has it; a check runner image may need it from the global install)";
      return null;
    }
  }
  try {
    return await webkit.launch();
  } catch (error) {
    reason = `no WebKit could be started (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`;
    return null;
  }
}

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

const needsBrowser = strict ? it : it.skipIf(!browser);

let tmp = "";
let out = "";
let server: Server | undefined;
let base = "";
const contentType = (file: string) =>
  ({ ".css": "text/css", ".js": "text/javascript", ".html": "text/html", ".xml": "application/xml", ".mp4": "video/mp4", ".jpg": "image/jpeg", ".webp": "image/webp", ".png": "image/png" })[path.extname(file)] ?? "application/octet-stream";

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "site-promo-webkit-"));
  out = path.join(tmp, "dist");
  build({ outDir: out, siteUrl: "", portalUrl: "" });
  server = createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    if (p === "/api/ticket-images" || p.startsWith("/api/")) {
      res.writeHead(404).end();
      return;
    }
    const clean = path.normalize(p).replace(/^(\.\.[/\\])+/, "");
    const file = path.join(out, clean === "/" || clean === path.sep ? "index.html" : clean);
    if (!existsSync(file) || file.endsWith(path.sep)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": contentType(file) });
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server!.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterAll(() => {
  server?.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

describe("Home page promo loop draws one picture in WebKit (BOS-4135)", () => {
  needsBrowser("has WebKit to drive the home page", () => {
    expect(browser, `rendering needs WebKit: ${reason}`).not.toBeNull();
  });

  for (const [size, width, height] of [["laptop", 1720, 1000], ["phone", 390, 844]] as const) {
    needsBrowser(`at ${width}px with the loop playing, only the loop is drawn and it fills the frame edge to edge`, async () => {
      const context = await browser!.newContext({ viewport: { width, height }, reducedMotion: "no-preference" });
      const page = await context.newPage();
      try {
        await page.goto(`${base}/`, { waitUntil: "load" });
        // Wait for the state, not for time: GitHub's cold WebKit can take several seconds to start the mp4 loop (the
        // "GitHub runners" rule). The deadline only bounds the wait; the assertion below reads the real state.
        await page.waitForFunction(() => {
          const loop = document.querySelector(".promo-loop") as HTMLVideoElement | null;
          return Boolean(loop && !loop.paused && loop.readyState >= 2);
        }, undefined, { timeout: 20000 });
        const measured = await page.evaluate(() => {
          const q = (s: string) => document.querySelector(s);
          const box = (el: Element | null) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            const display = getComputedStyle(el).display;
            // "Drawn" means a real box: display:none or a zero-sized element is not drawn at all.
            if (display === "none" || r.width === 0 || r.height === 0) return null;
            return { w: Math.round(r.width), h: Math.round(r.height), display };
          };
          const loop = q(".promo-loop") as HTMLVideoElement | null;
          return { loop: box(loop), still: box(q(".promo-still")), full: box(q(".promo-full")), frame: box(q(".promo-frame")), paused: loop ? loop.paused : null };
        });
        // WebKit on the runner really plays the mp4 loop: the state below is "playing", not a poster fallback.
        expect(measured.paused, `the loop should be playing at ${width}px (got paused=${measured.paused})`).toBe(false);
        expect(measured.frame, "the frame must be drawn").not.toBeNull();
        expect(measured.loop, "the loop must be drawn").not.toBeNull();
        // Only one picture: the still has no box while the loop plays.
        expect(measured.still, `the still must not be drawn while the loop plays at ${width}px: ${JSON.stringify(measured.still)}`).toBeNull();
        // The full video waits behind its hidden attribute and must not be drawn either.
        expect(measured.full, `the full video must stay hidden at ${width}px: ${JSON.stringify(measured.full)}`).toBeNull();
        // The loop fills the frame edge to edge: no smaller picture boxed inside it.
        expect(Math.abs(measured.loop!.w - measured.frame!.w)).toBeLessThanOrEqual(1);
        expect(Math.abs(measured.loop!.h - measured.frame!.h)).toBeLessThanOrEqual(1);
      } finally {
        await context.close();
      }
    });
  }

  needsBrowser("draws no box for any element that carries the hidden attribute", async () => {
    const context = await browser!.newContext({ viewport: { width: 1720, height: 1000 }, reducedMotion: "no-preference" });
    const page = await context.newPage();
    try {
      await page.goto(`${base}/`, { waitUntil: "load" });
      // Wait until the promo script has run (it has decided the still's and the loop's hidden state) rather than for a
      // fixed time: DOMContentLoaded fires the handler that toggles these.
      await page.waitForFunction(() => {
        const pause = document.querySelector(".promo-pause");
        return Boolean(pause && !(pause as HTMLElement).hidden);
      }, undefined, { timeout: 20000 });
      const drawn = await page.evaluate(() =>
        Array.from(document.querySelectorAll("[hidden]"))
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          })
          .map((el) => `${el.tagName.toLowerCase()}.${el.className || "(no class)"}`),
      );
      expect(drawn, "a hidden element is still drawn by the page's own CSS").toEqual([]);
    } finally {
      await context.close();
    }
  });

  needsBrowser("still shows the still and its Play button when reduced motion is on, with the loop not drawn", async () => {
    const context = await browser!.newContext({ viewport: { width: 1720, height: 1000 }, reducedMotion: "reduce" });
    const page = await context.newPage();
    try {
      await page.goto(`${base}/`, { waitUntil: "load" });
      // Wait for the state (reduced motion shows the still and its Play button), not for time.
      await page.waitForFunction(() => {
        const still = document.querySelector(".promo-still") as HTMLElement | null;
        const play = document.querySelector(".promo-play") as HTMLElement | null;
        return Boolean(still && !still.hidden && play && !play.hidden);
      }, undefined, { timeout: 20000 });
      const measured = await page.evaluate(() => {
        const q = (s: string) => document.querySelector(s);
        const box = (el: Element | null) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          const display = getComputedStyle(el).display;
          // "Drawn" means a real box: display:none or a zero-sized element is not drawn at all.
          if (display === "none" || r.width === 0 || r.height === 0) return null;
          return { w: Math.round(r.width), h: Math.round(r.height), display };
        };
        return { loop: box(q(".promo-loop")), still: box(q(".promo-still")), play: box(q(".promo-play")) };
      });
      expect(measured.loop, "the loop must not be drawn with reduced motion").toBeNull();
      expect(measured.still, "the still stands in for the loop with reduced motion").not.toBeNull();
      expect(measured.play, "the Play button is drawn over the still with reduced motion").not.toBeNull();
    } finally {
      await context.close();
    }
  });
});
