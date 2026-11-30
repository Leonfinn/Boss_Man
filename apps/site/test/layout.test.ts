import { createReadStream, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "../scripts/build.mjs";

declare global {
  interface Window {
    layoutCheck: () => { pageScroll: string[]; spills: string[] };
  }
}

// BOS-3068: every built page, opened in a real browser, must not run off the screen. The install guide's step 7
// box spilled 517 px past a phone's right edge and every site check passed, because none of them rendered the page
// (Brains' answer, rule A). This builds the site, finds every `.html` in it by itself (so a new guide or page is
// covered the day it lands) and fails on, at 390, 760 and 1440 px:
//   1. a sideways page scroll (the page is wider than the window);
//   2. an element whose right edge is past the content edge of its nearest boxed ancestor (a visible border or a
//      background: the green "It worked if" box, the amber note, a code block, a table, a figure), unless it sits
//      inside something that scrolls sideways on purpose (overflow-x: auto, e.g. a table on a phone).
//
// The pages link their stylesheet and images from the site root ("/styles.css"), so the build is served over a
// local HTTP server, exactly as a browser would see it; opening the files directly would load no stylesheet at all.
// Needs Chromium and the playwright module, and this package declares playwright itself (apps/site/package.json), so
// the test resolves it from the package on every machine: the check runner, GitHub's runner for a site change, and a
// developer's laptop. Before review the CI run uses main's workflow files, so nothing may depend on a change to
// ci.yml here (that was the BOS-3068 failure: "the playwright module is not installed" before Chromium was tried).
// The runner image has /usr/bin/chromium, and GitHub's ubuntu runner ships Chrome, so no browser download is needed.
// Where they are missing the test fails rather than skipping at the merge gate or on GitHub CI, so a green run there
// always means the pages were really measured.

// Where there is no browser: skip on a developer's machine, but never at the merge gate, on GitHub CI, or when
// BOSSMAN_REQUIRE_BROWSER is set — there a missing browser fails the check, so a green run always measured the pages.
const strict = Boolean(process.env.BOSSMAN_MERGE_CHECK || process.env.BOSSMAN_REQUIRE_BROWSER || process.env.CI);
const WIDTHS = [390, 760, 1440];
// Anything closer than this is rounding, not a spill (fractional CSS pixels at a non-integer device pixel ratio).
const TOLERANCE = 1;
// Every page at one width: about 30 pages × a page load each, on a loaded merge-gate machine. The rule itself is
// instant; this only stops a hung page. A real layout fault fails at once, well inside it.
const TIMEOUT = 120_000;

type Page = {
  goto: (url: string, opts?: { waitUntil?: "load" }) => Promise<unknown>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number } }) => Promise<Page>;
  close: () => Promise<void>;
};

// The same launch flags as apps/web's harness (apps/web/test/real-page.ts): /dev/shm on the runner is small so keep
// Chromium off it, and in the fenced check job its crashpad handler dies without a crash folder it can use, taking the
// browser with it, so say so (that is what turned the launch into a null browser and "newPage" on null, BOS-3068).
const LAUNCH_ARGS = ["--no-sandbox", "--disable-dev-shm-usage", "--disable-crash-reporter", `--crash-dumps-dir=${tmpdir()}`, "--disable-gpu"];

let reason = "";
async function launch(): Promise<Browser | null> {
  let chromium: { launch: (opts?: { executablePath?: string; args?: string[] }) => Promise<Browser> };
  try {
    // The package's own playwright first: the browser CI installs is the one this copy finds. The runner's global
    // install (reachable through NODE_PATH) is the fallback where the package has none, as on a pre-BOS-3068 runner.
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    try {
      chromium = createRequire(path.join(process.cwd(), "package.json"))("playwright").chromium;
    } catch {
      reason = "the playwright module is not installed (the site package has it; a check runner image may need it from the global install)";
      return null;
    }
  }
  // This machine's own Chromium first (an explicit path skips Playwright's version check), then Playwright's own,
  // which only its registry knows where to find.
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

// Where there is no browser: skip on a developer's machine, fail at the merge gate and on GitHub (BOSSMAN_REQUIRE_BROWSER).
// The "has a browser" test comes first, so a missing browser there is one clear failure naming why; the width tests then
// skip only on a developer's machine and fail everywhere else.
const needsBrowser = strict ? it : it.skipIf(!browser);

let tmp = "";
let out = "";
let pages: string[] = [];
let server: Server | undefined;
let base = "";
const contentType = (file: string) =>
  ({ ".css": "text/css", ".js": "text/javascript", ".html": "text/html", ".xml": "application/xml" })[path.extname(file)] ?? "application/octet-stream";

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "site-layout-"));
  out = path.join(tmp, "dist");
  build({ outDir: out, siteUrl: "", portalUrl: "" });
  pages = (readdirSync(out, { recursive: true }) as string[]).map(String).filter((f) => f.endsWith(".html")).sort();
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

// The rule, run inside the page. addInitScript runs this same text in every page, where it sets window.layoutCheck.
// An element may not stick out of the page's right edge, or past the right (content) edge of the nearest boxed
// ancestor it sits in. <body> is boxed on every page, so every element is measured against the page edge or a box.
function setup(tolerance: number) {
  const name = (el: Element) =>
    el.tagName.toLowerCase() + (typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\s+/).join(".") : "");
  // An ancestor whose overflow is not visible holds what is inside it: it scrolls (a wide table on a phone) or clips
  // a drawing that overhangs on purpose. Either way its content can't push the page sideways, so it is left alone.
  const scrollsSideways = (el: Element) => /^(auto|scroll|hidden|clip)$/.test(getComputedStyle(el).overflowX);
  // A visible border, or a background that is not transparent (a colour or an image): the boxed ancestors the rule means.
  const boxed = (el: Element) => {
    const cs = getComputedStyle(el);
    const width = (side: string) => parseFloat(cs.getPropertyValue(`border-${side}-width`)) || 0;
    if (["top", "right", "bottom", "left"].some((side) => cs.getPropertyValue(`border-${side}-style`) !== "none" && width(side) > 0)) return true;
    return (cs.backgroundColor && cs.backgroundColor !== "transparent" && cs.backgroundColor !== "rgba(0, 0, 0, 0)") || cs.backgroundImage !== "none";
  };
  const measure = () => {
    const pageScroll: string[] = [];
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    if (overflow > tolerance) pageScroll.push(`the page is ${Math.round(overflow)}px wider than the ${window.innerWidth}px window`);
    const spills: string[] = [];
    for (const el of [document.body, ...document.body.querySelectorAll("*")]) {
      const box = el.getBoundingClientRect();
      if (!box.width && !box.height) continue; // empty or not rendered
      let ancestor = el.parentElement;
      let edge = window.innerWidth; // no boxed ancestor: the page's own right edge
      let where = "the page edge";
      let confined = false;
      let boxedAncestor: Element | null = null;
      while (ancestor) {
        if (scrollsSideways(ancestor)) {
          confined = true;
          break;
        }
        if (!boxedAncestor && boxed(ancestor)) {
          const a = ancestor.getBoundingClientRect();
          const acs = getComputedStyle(ancestor);
          // The content edge: inside the box's own border, so an absolutely-positioned child (the Copy button) that
          // sits against the padding edge by design still counts as inside. Padding is part of the box it must stay in.
          edge = a.right - (parseFloat(acs.borderRightWidth) || 0);
          where = `the edge of ${name(ancestor)}`;
          boxedAncestor = ancestor;
        }
        ancestor = ancestor.parentElement;
      }
      if (confined || !boxedAncestor) continue;
      const past = Math.round(box.right - edge);
      if (past > tolerance) spills.push(`${name(el)} sticks ${past}px past ${where}`);
    }
    return { pageScroll, spills };
  };
  window.layoutCheck = measure;
}

// Each page gets window.layoutCheck in every new document: addInitScript with code (not a function, whose arguments
// Playwright would fill in) and the rule as it was set up.
const RULE = `(${setup.toString()})(${TOLERANCE});`;
const newPage = async (width: number) => {
  const page = await browser!.newPage({ viewport: { width, height: 900 } });
  await page.addInitScript({ content: RULE });
  return page;
};

describe("Every site page fits its window and its boxes (BOS-3068)", () => {
  needsBrowser("has a browser to measure the pages", () => {
    expect(browser, `rendering needs a browser: ${reason}`).not.toBeNull();
  });

  for (const width of WIDTHS) {
    needsBrowser(`${width}px: no page scrolls sideways, no element sticks out of its box`, async () => {
      if (!pages.length) throw new Error(`the build wrote no pages: rendering needs a browser (${reason})`);
      const page = await newPage(width);
      try {
        for (const file of pages) {
          await page.goto(`${base}/${file.split(path.sep).join("/")}`, { waitUntil: "load" });
          const { pageScroll, spills } = await page.evaluate(() => window.layoutCheck());
          expect([...pageScroll, ...spills], `${file} at ${width}px`).toEqual([]);
        }
        // On the gate and on CI this line says how many pages were really measured, so a green run shows the test
        // did its work rather than passing on nothing (a stray empty build, or a skipped page).
        if (strict) console.log(`site layout: ${pages.length} pages fit the ${width}px window and their boxes`);
      } finally {
        await page.close();
      }
    }, TIMEOUT);
  }
});

afterAll(() => {
  server?.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});
