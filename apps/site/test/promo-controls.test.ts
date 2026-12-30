import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "../scripts/build.mjs";
import { describeInBrowsers, type Page } from "./site-browser.js";

// BOS-3783: the home page's promo video fixes found by the BOS-3780 accessibility walk.
//   1. WCAG 2.2.2: the silent loop runs for more than 5 seconds with no way to stop it. A visible, named Pause/Play
//      button now stops it. One pattern only (BOS-3783 review): its visible text changes between "Pause" and "Play"
//      with no aria-pressed, so the words on screen, by voice and to a screen reader never disagree. The button ships
//      hidden and promo.js reveals it: with no JavaScript there is no moving loop to stop, so it must not appear.
//   2. WCAG 1.2.1: the full video carries information only in pictures (no audio track), so it has a text version:
//      a "Read what the video shows" details block after it.
//   3. The phone-width roadmap picture scrolls sideways, is reached by Tab, and has no name or role (axe
//      "scrollable-region-focusable"): it gets tabindex="0" role="region" aria-label, as the board close-up has.
//   4. With "reduce motion" on, pressing Enter on the reduced-motion Play button hid it and dropped focus to the page
//      start: focus now moves to the Pause control.
// The static markup cases stay plain `it`; the cases that drive the page run in Chromium and in WebKit through the
// shared harness (BOS-4146), so the loop, the control and the roadmap picture are checked as Safari's engine draws and
// drives them too. The Pause/Play test reads the button's own state (its visible text and what it draws), never
// video.paused after play(): a headless engine may refuse the loop's codec, and that is exactly why the button's state
// is driven by the loop's play/pause events, not hand-set.

let tmp = "";
let out = "";
let server: Server | undefined;
let base = "";
const contentType = (file: string) =>
  ({ ".css": "text/css", ".js": "text/javascript", ".html": "text/html", ".xml": "application/xml", ".mp4": "video/mp4", ".jpg": "image/jpeg", ".webp": "image/webp" })[path.extname(file)] ?? "application/octet-stream";

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "site-promo-"));
  out = path.join(tmp, "dist");
  build({ outDir: out, siteUrl: "", portalUrl: "" });
  server = createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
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

const home = () => readFileSync(path.join(out, "index.html"), "utf8");

describe("Home page promo video and roadmap picture (BOS-3783)", () => {
  it("ships the Pause/Play control hidden, with a visible Pause label that is also its accessible name and no aria-pressed", () => {
    const html = home();
    const button = /<button class="promo-pause"[^>]*>[\s\S]*?<\/button>/.exec(html)?.[0] ?? "";
    expect(button).not.toBe("");
    // Without JavaScript there is no moving loop, so the control must not show.
    expect(button).toMatch(/\shidden(?:[ >])/);
    expect(button).not.toContain("aria-pressed");
    // The visible text says Pause, and it is inside a .promo-pause-text span the script swaps to "Play"; the
    // accessible name mirrors it exactly (WCAG 2.5.3: the visible label is part of the name).
    expect(button).toMatch(/<span class="promo-pause-text"[^>]*>Pause<\/span>/);
    expect(button).toContain('aria-label="Pause the silent loop"');
  });

  it("gives the full video a text version (WCAG 1.2.1): a 'Read what the video shows' details block after it", () => {
    const html = home();
    const start = html.indexOf('<section class="hero dark">');
    const detailsAt = html.indexOf('<details class="promo-transcript">', start);
    const videoAt = html.indexOf('<video class="promo-full"', start);
    expect(videoAt).toBeGreaterThan(start);
    expect(detailsAt).toBeGreaterThan(videoAt); // after the video
    expect(html).toContain("<summary>Read what the video shows</summary>");
  });

  it("names the sideways-scrolling roadmap picture with a role and label, as the board close-up is", () => {
    const html = home();
    expect(html).toMatch(/<div class="window roadmap-shot" tabindex="0" role="region" aria-label="[^"]+">/);
  });
});

describeInBrowsers("Home page promo video and roadmap picture, drawn and driven (BOS-3783)", (browserTest) => {
  browserTest("at 390px the roadmap picture really scrolls sideways, has a name and a region role, and axe reports no scrollable-region-focusable", async (browser) => {
    // 390px is the width the ticket names for the scroll (the walk found it at 390). axe's scrollable-region-focusable
    // rule is exactly "a region that scrolls must be keyboard-focusable and have a name"; the direct checks below are
    // that rule's condition, so they catch the regression even where axe-core is not installed (it is not a project
    // dependency). When axe-core is present the real rule runs too.
    const context = await browser.newContext({ reducedMotion: "no-preference", viewport: { width: 390, height: 900 } });
    const page = await context.newPage();
    try {
      await page.goto(`${base}/index.html`, { waitUntil: "load" });
      const box = await page.evaluate(() => {
        const el = document.querySelector(".roadmap-shot") as HTMLElement;
        const rect = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
          scrollable: el.scrollWidth > el.clientWidth + 1,
          tabindex: el.getAttribute("tabindex"),
          role: el.getAttribute("role"),
          label: (el.getAttribute("aria-label") ?? "").trim(),
          // Drawn: the picture has a real box on screen and is not hidden, so the sideways scroll is one a user sees.
          drawn: rect.width > 0 && rect.height > 0 && cs.visibility !== "hidden" && cs.display !== "none",
        };
      });
      // It really scrolls sideways on a phone, so the axe rule below applies to it; it is reachable and named, and the
      // scroll happens in a box the page really draws.
      expect(box.drawn, "the roadmap picture draws a box").toBe(true);
      expect(box.scrollable).toBe(true);
      expect(box.tabindex).toBe("0");
      expect(box.role).toBe("region");
      expect(box.label.length).toBeGreaterThan(0);
      // axe core over the page: the scrollable-region-focusable rule must report no violations, which is what the
      // ticket's walk flagged. Skip axe alone if its package is not on this machine; the attribute checks above still
      // catch the regression, and the merge gate's image carries axe-core.
      const axe = await loadAxe(page);
      if (axe === null) {
        console.warn("axe-core is not installed here; attribute checks above still cover the named scope-able region");
      } else {
        const result = await page.evaluate(async () => {
          const r = await (window as unknown as { axe: { run: (ctx: unknown, opts: unknown) => Promise<{ violations: { id: string }[] }> } }).axe.run(document, {
            runOnly: { type: "rule", values: ["scrollable-region-focusable"] },
          });
          return { ids: r.violations.map((v) => v.id) };
        });
        expect(result.ids).toEqual([]);
      }
    } finally {
      await context.close();
    }
  }, 60_000);

  browserTest("the Pause control stops the moving loop and its visible text and name become Play, with focus kept on it", async (browser) => {
    const context = await browser.newContext({ reducedMotion: "no-preference", viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    try {
      await page.goto(`${base}/index.html`, { waitUntil: "load" });
      const state = () =>
        page.evaluate(() => {
          const loop = document.querySelector(".promo-loop") as HTMLVideoElement;
          const still = document.querySelector(".promo-still") as HTMLImageElement | null;
          const pause = document.querySelector(".promo-pause") as HTMLButtonElement;
          const text = pause.querySelector(".promo-pause-text") as HTMLElement | null;
          const rect = pause.getBoundingClientRect();
          const cs = getComputedStyle(pause);
          // Drawn boxes, not the hidden attribute: the ticket's bug was a poster that was never hidden yet still
          // passed because the test read .hidden. What matters is what is painted — the loop shows, the still does not.
          const drawn = (el: Element | null) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            const s = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
          };
          return {
            hidden: loop.hidden,
            role: loop.getAttribute("role"),
            loopDrawn: drawn(loop),
            stillDrawn: drawn(still),
            pauseHidden: pause.hidden,
            buttonHiddenAttr: pause.hasAttribute("hidden"),
            // Drawn: the control is really on screen (a real box, not hidden or collapsed), so it can be seen and pressed.
            pauseDrawn: rect.width > 0 && rect.height > 0 && cs.visibility !== "hidden" && cs.display !== "none",
            visibleText: (text?.textContent ?? "").trim(),
            label: pause.getAttribute("aria-label"),
            pressed: pause.getAttribute("aria-pressed"),
            pausedMarker: pause.getAttribute("data-paused"),
            loopPaused: loop.paused,
            hasFocus: document.activeElement === pause,
          };
        });
      // The loop carries role="img" so a screen reader reads its label rather than an unlabelled video; the pause
      // control is shown by the script (it shipped hidden). Its state must match the loop's own: headless Chromium
      // may refuse the loop's codec, so autoplay not starting means the loop is paused and the button truthfully
      // reads "Play" (never a lie). Assert agreement with loop.paused, not a fixed "Pause" at load.
      let s = await state();
      expect(s.role).toBe("img");
      expect(s.pauseHidden).toBe(false);
      expect(s.buttonHiddenAttr).toBe(false);
      expect(s.pauseDrawn, "the Pause/Play control draws a box").toBe(true);
      // What is painted: the loop draws a box and the still poster underneath it does not. A poster that was never
      // hidden would draw over the loop here — the fault attribute-only tests missed (BOS-4146; the [hidden] fix is
      // BOS-4135's, not this ticket's).
      expect(s.loopDrawn, "the loop draws a box").toBe(true);
      expect(s.stillDrawn, "the still poster is not drawn over the loop").toBe(false);
      expect(s.pressed).toBeNull();
      const expectAgrees = (st: typeof s) => {
        if (st.loopPaused) {
          expect(st.visibleText).toBe("Play");
          expect(st.label).toBe("Play the silent loop");
          expect(st.pausedMarker).toBe("true");
        } else {
          expect(st.visibleText).toBe("Pause");
          expect(st.label).toBe("Pause the silent loop");
          expect(st.pausedMarker).toBeNull();
        }
      };
      // After a key, the loop's own play/pause event drives the button, so re-read until the two agree. The limit counts
      // the page's answers, not seconds (BOS-5165): on a busy machine WebKit's page thread stands still for a moment
      // after a pause (0.6 s measured, over 1 s on GitHub), so a 1 s limit ran out with no answer read at all. A button
      // still wrong after 20 answers, 50 ms apart, fails with what the page said; a page that never answers fails at the
      // test's own limit.
      const agrees = (st: typeof s) =>
        st.loopPaused
          ? st.visibleText === "Play" && st.label === "Play the silent loop"
          : st.visibleText === "Pause" && st.label === "Pause the silent loop";
      const waitUntilAgrees = async () => {
        let last = await state();
        for (let answers = 1; answers < 20 && !agrees(last); answers++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          last = await state();
        }
        if (!agrees(last)) throw new Error(`the button and the loop still disagree after 20 answers: ${JSON.stringify(last)}`);
        return last;
      };
      s = await waitUntilAgrees();
      expectAgrees(s);
      // Keyboard: focus the pause control and press Enter. It asks the loop to move the other way and the visible text
      // and accessible name follow the loop's real state, with focus kept on the control. Headless Chromium may
      // refuse the loop's codec, so a paused loop cannot always be started: in that case Enter leaves it paused and
      // the button truthfully still reads "Play". So don't require a flip; require the button to agree with the loop
      // and focus to stay. When the codec does play, Enter stops the running loop (the WCAG 2.2.2 case) and the
      // button becomes "Play"; a stopped loop that can play starts again and the button becomes "Pause".
      await page.evaluate(() => (document.querySelector(".promo-pause") as HTMLButtonElement).focus());
      const before = s.loopPaused;
      await page.keyboard.press("Enter");
      s = await waitUntilAgrees();
      if (!before) {
        // It was moving: stopping never needs a codec, so the loop must now be paused and the button must say "Play".
        expect(s.loopPaused).toBe(true);
      }
      expectAgrees(s);
      expect(s.hasFocus).toBe(true);
      // Space flips it back the other way when the loop can play; the button always agrees with the loop, focus stays.
      await page.keyboard.press(" ");
      s = await waitUntilAgrees();
      expectAgrees(s);
      expect(s.hasFocus).toBe(true);
    } finally {
      await context.close();
    }
  }, 60_000);

  browserTest("with reduce motion on, Enter on Play moves focus to the Pause control, not the page start", async (browser) => {
    const context = await browser.newContext({ reducedMotion: "reduce", viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    try {
      await page.goto(`${base}/index.html`, { waitUntil: "load" });
      const playFocused = await page.evaluate(() => {
        const play = document.querySelector(".promo-play") as HTMLButtonElement;
        if (play.hidden) return false;
        play.focus();
        return document.activeElement === play;
      });
      expect(playFocused).toBe(true);
      await page.keyboard.press("Enter");
      const after = await page.evaluate(() => {
        const save = document.querySelector(".promo-pause") as HTMLButtonElement;
        const loop = document.querySelector(".promo-loop") as HTMLVideoElement;
        return {
          activeClass: (document.activeElement as HTMLElement | null)?.className ?? "",
          pauseHidden: save.hidden,
          pauseText: (save.querySelector(".promo-pause-text") as HTMLElement | null)?.textContent?.trim() ?? "",
          loopPaused: loop.paused,
          loopHidden: loop.hidden,
          loopShown: getComputedStyle(loop).display !== "none",
        };
      });
      // The loop is drawn (not hidden by CSS), the Pause control shows, and focus landed on it (not at the top of the
      // page). The control's text follows the loop's real state: headless Chromium may refuse the loop's codec, so a
      // loop that could not start truthfully reads "Play", never a false "Pause".
      expect(after.loopHidden).toBe(false);
      expect(after.loopShown).toBe(true);
      expect(after.pauseHidden).toBe(false);
      expect(after.pauseText).toBe(after.loopPaused ? "Play" : "Pause");
      expect(after.activeClass).toContain("promo-pause");
    } finally {
      await context.close();
    }
  }, 60_000);
});

// Loads axe-core into the page from the copy installed on this machine, if there is one. Playwright's own package
// does not ship it; the merge gate's image may add it. Returns null when it cannot be found so a laptop run still
// checks the attributes.
async function loadAxe(page: Page): Promise<boolean | null> {
  const createRequireLocal = createRequire(import.meta.url);
  const candidates = ["axe-core", path.join(process.cwd(), "axe-core"), path.join(process.cwd(), "node_modules", "axe-core")];
  let file: string | null = null;
  for (const name of candidates) {
    try {
      const resolved = createRequireLocal.resolve(`${name}/axe.min.js`);
      file = resolved;
      break;
    } catch {
      // try the next place
    }
  }
  if (!file) return null;
  const source = readFileSync(file, "utf8");
  await page.evaluate((src: string) => {
    const script = document.createElement("script");
    script.textContent = src;
    document.head.appendChild(script);
  }, source);
  return true;
}
