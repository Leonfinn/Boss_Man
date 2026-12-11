import { createReadStream, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect } from "vitest";
import { build } from "../scripts/build.mjs";
import { describeInBrowsers } from "./site-browser.js";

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
// Every case runs in Chromium and in WebKit (BOS-4146): the shared harness in ./site-browser.ts launches each engine's
// own real browser and reads each page's drawn boxes, so a fault Safari's engine draws (and Chromium does not) fails
// here. The runner image's webkit add-on (apps/runner/Dockerfile) and GitHub's chromium job both provide them.
const WIDTHS = [390, 760, 1440];
// Anything closer than this is rounding, not a spill (fractional CSS pixels at a non-integer device pixel ratio).
const TOLERANCE = 1;
// Every page at one width, in one engine: about 30 pages × a page load each, on a loaded merge-gate machine. The rule
// itself is instant; this only stops a hung page. A real layout fault fails at once, well inside it.
const TIMEOUT = 120_000;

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

describeInBrowsers("Every site page fits its window and its boxes (BOS-3068)", (browserTest) => {
  for (const width of WIDTHS) {
    browserTest(`${width}px: no page scrolls sideways, no element sticks out of its box`, async (browser) => {
      if (!pages.length) throw new Error("the build wrote no pages");
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await page.addInitScript({ content: RULE });
      try {
        for (const file of pages) {
          await page.goto(`${base}/${file.split(path.sep).join("/")}`, { waitUntil: "load" });
          const { pageScroll, spills } = await page.evaluate(() => window.layoutCheck());
          expect([...pageScroll, ...spills], `${file} at ${width}px`).toEqual([]);
        }
        // On the gate and on CI this line says how many pages were really measured, so a green run shows the test
        // did its work rather than passing on nothing (a stray empty build, or a skipped page).
        console.log(`site layout: ${pages.length} pages fit the ${width}px window and their boxes`);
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
