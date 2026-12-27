import { createReadStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, vi } from "vitest";
import { build } from "../scripts/build.mjs";
import { describeInOneBrowser, type Page } from "./site-browser.js";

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
// This runs in WebKit only (BOS-3846: WebKit plays the mp4 loop where headless Chromium often cannot), so it uses the
// shared harness's single-engine form (BOS-4146). The harness starts the browser, shares the missing-browser skip/fail
// rule (skip on a laptop, fail at the merge gate and on GitHub CI), and gives each case the settled WebKit browser.

let tmp = "";
let out = "";
let server: Server | undefined;
let base = "";
const contentType = (file: string) =>
  ({ ".css": "text/css", ".js": "text/javascript", ".html": "text/html", ".xml": "application/xml", ".mp4": "video/mp4", ".jpg": "image/jpeg", ".webp": "image/webp", ".png": "image/png" })[path.extname(file)] ?? "application/octet-stream";

// BOS-4829: Playwright's waitForFunction polls through requestAnimationFrame by default. Under a starved check machine
// a headless WebKit page can go many seconds without an animation frame, so the predicate never runs even when the
// state it reads is already true (reproduced with the loop playing and readyState 4: rAF polling timed out after 20 s).
// Poll from Node with vi.waitFor instead, so the state is actually read, and report the video's real state if it never
// becomes playing. That way a future failure tells "slow first start" from "never starts" (autoplay refused / load
// stalled / media error) instead of only saying a timeout expired.
const readLoopState = (page: Page) =>
  page.evaluate(() => {
    const loop = document.querySelector(".promo-loop") as HTMLVideoElement | null;
    if (!loop) return { present: false };
    const pause = document.querySelector(".promo-pause") as HTMLElement | null;
    const still = document.querySelector(".promo-still") as HTMLElement | null;
    return {
      present: true,
      paused: loop.paused,
      ended: loop.ended,
      readyState: loop.readyState,
      networkState: loop.networkState,
      currentTime: Math.round(loop.currentTime * 1000) / 1000,
      duration: Number.isFinite(loop.duration) ? loop.duration : String(loop.duration),
      error: loop.error ? { code: loop.error.code, message: loop.error.message } : null,
      hidden: loop.hidden,
      pauseHidden: pause ? pause.hidden : null,
      stillHidden: still ? still.hidden : null,
      reducedMotion: Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches),
    };
  });

async function waitForLoopPlaying(page: Page, width: number, timeout = 30_000) {
  try {
    await vi.waitFor(
      async () => {
        const state = await readLoopState(page);
        if (!state.present || state.paused || state.readyState < 2) {
          throw new Error(`the loop is not playing at ${width}px yet: ${JSON.stringify(state)}`);
        }
      },
      { timeout, interval: 100 },
    );
  } catch (error) {
    let state: unknown;
    try {
      state = await readLoopState(page);
    } catch (readError) {
      state = `could not read the loop state: ${readError instanceof Error ? readError.message : String(readError)}`;
    }
    throw new Error(`the loop did not start playing at ${width}px within ${timeout} ms; last loop state: ${JSON.stringify(state)}`, { cause: error });
  }
}

async function waitForPageState(page: Page, check: () => boolean, description: string, timeout = 30_000) {
  await vi.waitFor(
    async () => {
      if (!(await page.evaluate(check))) throw new Error(`waiting for ${description} after ${timeout} ms`);
    },
    { timeout, interval: 100 },
  );
}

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

describeInOneBrowser("webkit", "Home page promo loop draws one picture in WebKit (BOS-4135)", (browserTest) => {
  for (const [size, width, height] of [["laptop", 1720, 1000], ["phone", 390, 844]] as const) {
    browserTest(`at ${width}px (${size}) with the loop playing, only the loop is drawn and it fills the frame edge to edge`, async (browser) => {
      const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "no-preference" });
      const page = await context.newPage();
      try {
        await page.goto(`${base}/`, { waitUntil: "load" });
        // Wait for the state, not for time: GitHub's cold WebKit can take several seconds to start the mp4 loop (the
        // "GitHub runners" rule). The deadline only bounds the wait; the assertion below reads the real state.
        await waitForLoopPlaying(page, width);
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
    }, 60_000);
  }

  browserTest("draws no box for any element that carries the hidden attribute", async (browser) => {
    const context = await browser.newContext({ viewport: { width: 1720, height: 1000 }, reducedMotion: "no-preference" });
    const page = await context.newPage();
    try {
      await page.goto(`${base}/`, { waitUntil: "load" });
      // Wait until the promo script has run (it has decided the still's and the loop's hidden state) rather than for a
      // fixed time: DOMContentLoaded fires the handler that toggles these.
      await waitForPageState(
        page,
        () => {
          const pause = document.querySelector(".promo-pause") as HTMLElement | null;
          return Boolean(pause && !pause.hidden);
        },
        "the promo script to reveal the pause control",
      );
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

  browserTest("still shows the still and its Play button when reduced motion is on, with the loop not drawn", async (browser) => {
    const context = await browser.newContext({ viewport: { width: 1720, height: 1000 }, reducedMotion: "reduce" });
    const page = await context.newPage();
    try {
      await page.goto(`${base}/`, { waitUntil: "load" });
      // Wait for the state (reduced motion shows the still and its Play button), not for time.
      await waitForPageState(
        page,
        () => {
          const still = document.querySelector(".promo-still") as HTMLElement | null;
          const play = document.querySelector(".promo-play") as HTMLElement | null;
          return Boolean(still && !still.hidden && play && !play.hidden);
        },
        "reduced motion to show the still and its Play button",
      );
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

  browserTest("waiting for the loop to play fails with the video's real state when the loop never plays", async (browser) => {
    // A failure edge for the wait: when the loop really is not playing (here reduced motion leaves it paused), the
    // wait must fail and say why in the video's own terms, not just that a timeout expired.
    const context = await browser.newContext({ viewport: { width: 1720, height: 1000 }, reducedMotion: "reduce" });
    const page = await context.newPage();
    try {
      await page.goto(`${base}/`, { waitUntil: "load" });
      await expect(waitForLoopPlaying(page, 1720, 500)).rejects.toThrow(
        /did not start playing at 1720px within 500 ms; last loop state: .*"paused":true.*"readyState":\d+.*"networkState":\d+/,
      );
    } finally {
      await context.close();
    }
  });
});
