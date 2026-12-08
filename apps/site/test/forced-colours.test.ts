import { createReadStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "../scripts/build.mjs";

// BOS-3800: the website accessibility walk (BOS-3798, part 2) found that with forced colours on (Windows High
// Contrast) the header "Install" button and the home page "Install Boss Man" and "Read the install guide" buttons
// drew as plain text. Their amber fill is dropped by forced colours, and `.btn { border: 0 }` left no border either,
// so nothing marked them as buttons. The fix is a `@media (forced-colors: active)` rule giving `.btn` a 2px solid
// ButtonText border. This builds the site, emulates forced colours in a real browser and reads each named button's
// computed border. A missing browser skips on a developer's machine and fails at the merge gate and on GitHub CI,
// like keyboard.test.ts, so a green run there always measured the pages.

const strict = Boolean(process.env.BOSSMAN_MERGE_CHECK || process.env.BOSSMAN_REQUIRE_BROWSER || process.env.CI);

type Page = {
  goto: (url: string, opts?: { waitUntil?: "load" }) => Promise<unknown>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  emulateMedia: (opts: { forcedColors?: "active" | "none" }) => Promise<void>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number } }) => Promise<Page>;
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
      reason = "the playwright module is not installed";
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
  tmp = mkdtempSync(path.join(tmpdir(), "site-forced-colours-"));
  out = path.join(tmp, "dist");
  build({ outDir: out, siteUrl: "", portalUrl: "" });
  server = createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    const clean = path.normalize(p).replace(/^(\.\.[/\\])+/, "");
    const page = clean === "/" || clean === path.sep ? "index.html" : clean.endsWith("/") ? path.join(clean, "index.html") : clean;
    const file = path.join(out, existsSync(path.join(out, page)) || path.extname(page) ? page : `${page}.html`);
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

// The border a visitor sees for one element: the width (px), whether it is a real line, and the colour so a failure
// says whether forced colours painted it (ButtonText) or left it alone.
type Border = { width: string; style: string; colour: string };

const probe = async (page: Page, route: string, selector: string): Promise<Border | null> => {
  await page.goto(`${base}${route}`, { waitUntil: "load" });
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { width: cs.borderTopWidth, style: cs.borderTopStyle, colour: cs.borderTopColor };
  }, selector);
};

describe("Buttons keep an outline in forced colours (BOS-3800)", () => {
  needsBrowser("has a browser to measure the pages", () => {
    expect(browser, `rendering needs a browser: ${reason}`).not.toBeNull();
  });

  // The three buttons the walk named: the header Install link, the hero "Install Boss Man" and the install
  // section's "Read the install guide". Each must draw a 2px solid border under forced colours.
  needsBrowser("the header Install, Install Boss Man and Read the install guide buttons draw a 2px border", async () => {
    const page = await browser!.newPage({ viewport: { width: 1667, height: 1100 } });
    try {
      await page.emulateMedia({ forcedColors: "active" });
      const buttons = [
        { route: "/", selector: ".top nav a.btn", label: "header Install" },
        { route: "/", selector: ".hero .actions .btn", label: '"Install Boss Man"' },
        { route: "/", selector: ".install .actions .btn", label: '"Read the install guide"' },
      ];
      for (const button of buttons) {
        const border = await probe(page, button.route, button.selector);
        expect(border, `${button.label} is on ${button.route}`).not.toBeNull();
        expect(border!.style, button.label).toBe("solid");
        expect(parseFloat(border!.width), `${button.label} border width (${border!.width})`).toBeGreaterThanOrEqual(2);
      }
    } finally {
      await page.close();
    }
  }, 120_000);

  // The guide page's "Read the install guide" button and the guide page's own buttons too: the rule is on `.btn`,
  // so a rendering check runs on a guide page as well as the home page.
  needsBrowser("on a guide page the buttons draw the same 2px border", async () => {
    const page = await browser!.newPage({ viewport: { width: 1667, height: 1100 } });
    try {
      await page.emulateMedia({ forcedColors: "active" });
      const buttons = [
        { route: "/guides/install-boss-man", selector: ".top nav a.btn", label: "guide page header Install" },
        { route: "/guides/install-boss-man", selector: ".btn", label: "guide page .btn" },
      ];
      for (const button of buttons) {
        const border = await probe(page, button.route, button.selector);
        expect(border, `${button.label} is on ${button.route}`).not.toBeNull();
        expect(border!.style, button.label).toBe("solid");
        expect(parseFloat(border!.width), `${button.label} border width (${border!.width})`).toBeGreaterThanOrEqual(2);
      }
    } finally {
      await page.close();
    }
  }, 120_000);

  // Without forced colours the amber fill is the button's shape, so the border stays off: this is a forced-colours
  // fix, not a change to the normal design. (The rule is inside the media query, so this proves it did not leak.)
  needsBrowser("with forced colours off the amber button is unchanged, its border still 0", async () => {
    const page = await browser!.newPage({ viewport: { width: 1667, height: 1100 } });
    try {
      await page.emulateMedia({ forcedColors: "none" });
      const border = await probe(page, "/", ".install .actions .btn");
      expect(border).not.toBeNull();
      const width = parseFloat(border!.width) || 0;
      expect(width, `border ${border!.width}`).toBe(0);
    } finally {
      await page.close();
    }
  }, 60_000);
});
