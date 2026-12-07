import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "../scripts/build.mjs";

// BOS-3783: the home page's promo video fixes found by the BOS-3780 accessibility walk.
//   1. WCAG 2.2.2: the silent loop runs for more than 5 seconds with no way to stop it. A visible, named Pause/Play
//      button now stops it and its state is announced (aria-pressed); it is keyboard reachable.
//   2. WCAG 1.2.1: the full video carries information only in pictures (no audio track), so it has a text version:
//      a "Read what the video shows" details block after it.
//   3. The phone-width roadmap picture scrolls sideways, is reached by Tab, and has no name or role (axe
//      "scrollable-region-focusable"): it gets tabindex="0" role="region" aria-label, as the board close-up has.
//   4. With "reduce motion" on, pressing Enter on the reduced-motion Play button hid it and dropped focus to the page
//      start: focus now moves to the Pause control.
// Needs Chromium and the playwright module, exactly as the layout walk does; skip on a laptop's missing browser, fail
// at the merge gate and on CI so a green run always drove the real page.

const strict = Boolean(process.env.BOSSMAN_MERGE_CHECK || process.env.BOSSMAN_REQUIRE_BROWSER || process.env.CI);

type Page = {
  goto: (url: string, opts?: { waitUntil?: "load" }) => Promise<unknown>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  keyboard: { press: (key: string) => Promise<void> };
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number } }) => Promise<Page>;
  newContext: (opts?: { reducedMotion?: "reduce" | "no-preference"; viewport?: { width: number; height: number } }) => Promise<{ newPage: () => Promise<Page>; close: () => Promise<void> }>;
  close: () => Promise<void>;
};

const LAUNCH_ARGS = ["--no-sandbox", "--disable-dev-shm-usage", "--disable-crash-reporter", `--crash-dumps-dir=${tmpdir()}`, "--disable-gpu"];

let reason = "";
async function launch(): Promise<Browser | null> {
  let chromium: { launch: (opts?: { executablePath?: string; args?: string[] }) => Promise<Browser> };
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    try {
      chromium = createRequire(path.join(process.cwd(), "package.json"))("playwright").chromium;
    } catch {
      reason = "the playwright module is not installed (the site package has it; a check runner image may need it from the global install)";
      return null;
    }
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath, args: LAUNCH_ARGS } : { args: LAUNCH_ARGS });
    } catch (error) {
      reason = `no Chromium could be started (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`;
    }
  }
  return null;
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
  ({ ".css": "text/css", ".js": "text/javascript", ".html": "text/html", ".xml": "application/xml" })[path.extname(file)] ?? "application/octet-stream";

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
  needsBrowser("has a browser to drive the home page", () => {
    expect(browser, `rendering needs a browser: ${reason}`).not.toBeNull();
  });

  it("gives the silent loop a visible, named, keyboard-reachable Pause/Play control", () => {
    const html = home();
    expect(html).toMatch(/<button class="promo-pause"[^>]*type="button"[^>]*aria-pressed="true"[^>]*aria-label="Pause the silent loop"[^>]*aria-controls="promo"/);
    // The visible text says Pause, so the control that shows is what the state means.
    expect(html).toMatch(/<button class="promo-pause"[^>]*>[^<]*<span class="promo-pause-glow" aria-hidden="true">[\s\S]*?<\/span>Pause<\/button>/);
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

  needsBrowser("at 380px the roadmap picture really scrolls sideways, has a name and a region role (axe scrollable-region-focusable)", async () => {
    const context = await browser!.newContext({ reducedMotion: "no-preference", viewport: { width: 380, height: 900 } });
    const page = await context.newPage();
    try {
      await page.goto(`${base}/index.html`, { waitUntil: "load" });
      const box = await page.evaluate(() => {
        const el = document.querySelector(".roadmap-shot") as HTMLElement;
        return {
          scrollable: el.scrollWidth > el.clientWidth + 1,
          tabindex: el.getAttribute("tabindex"),
          role: el.getAttribute("role"),
          label: (el.getAttribute("aria-label") ?? "").trim(),
        };
      });
      // axe's scrollable-region-focusable flags a sideways-scrolling region with no tabindex and no name: this has both.
      expect(box.scrollable).toBe(true);
      expect(box.tabindex).toBe("0");
      expect(box.role).toBe("region");
      expect(box.label.length).toBeGreaterThan(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  needsBrowser("the Pause control stops the moving loop on the page and announces its state", async () => {
    const context = await browser!.newContext({ reducedMotion: "no-preference", viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    try {
      await page.goto(`${base}/index.html`, { waitUntil: "load" });
      const state = () =>
        page.evaluate(() => {
          const loop = document.querySelector(".promo-loop") as HTMLVideoElement;
          const pause = document.querySelector(".promo-pause") as HTMLButtonElement;
          return {
            hidden: loop.hidden,
            paused: loop.paused,
            role: loop.getAttribute("role"),
            pressed: pause.getAttribute("aria-pressed"),
            label: pause.getAttribute("aria-label"),
          };
        });
      // The loop carries role="img" so a screen reader reads its label rather than an unlabelled video.
      expect((await state()).role).toBe("img");
      // Keyboard: focus the Pause button and press Enter. It stops the loop and the name flips to Play, with focus
      // kept on the same control.
      await page.evaluate(() => (document.querySelector(".promo-pause") as HTMLButtonElement).focus());
      await page.keyboard.press("Enter");
      let s = await state();
      expect(s.pressed).toBe("true");
      expect(s.label).toBe("Play the silent loop");
      expect(s.hidden || s.paused).toBe(true);
      expect(await page.evaluate(() => document.activeElement?.className ?? "")).toContain("promo-pause");
      // Space starts it again and the state flips back.
      await page.keyboard.press(" ");
      s = await state();
      expect(s.pressed).toBe("false");
      expect(s.label).toBe("Pause the silent loop");
      expect(s.hidden).toBe(false);
      expect(s.paused).toBe(false);
    } finally {
      await context.close();
    }
  }, 60_000);

  needsBrowser("with reduce motion on, Enter on Play moves focus to the Pause control, not the page start", async () => {
    const context = await browser!.newContext({ reducedMotion: "reduce", viewport: { width: 1440, height: 900 } });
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
          activeClass: document.activeElement?.className ?? "",
          pauseHidden: save.hidden,
          loopHidden: loop.hidden,
          loopShown: getComputedStyle(loop).display !== "none",
          loopPaused: loop.paused,
        };
      });
      // The loop really started and is drawn (not hidden by CSS), the Pause control is showing, and focus landed on it
      // (not at the top of the page).
      expect(after.loopHidden).toBe(false);
      expect(after.loopShown).toBe(true);
      expect(after.loopPaused).toBe(false);
      expect(after.pauseHidden).toBe(false);
      expect(after.activeClass).toContain("promo-pause");
    } finally {
      await context.close();
    }
  }, 60_000);
});
