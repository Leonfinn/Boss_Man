import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "../scripts/build.mjs";
import { CLOSE_HOOK_LIMIT_MS, closeEngines } from "./site-browser.js";

// The public known-issues page and its links on the install guide render in both engines at laptop and phone size.
// Like promo-webkit.test.ts, a missing browser skips on a laptop but fails at the merge gate or when
// BOSSMAN_REQUIRE_BROWSER is set, so a green run there always measured the real pages.

const strict = Boolean(process.env.BOSSMAN_MERGE_CHECK || process.env.BOSSMAN_REQUIRE_BROWSER);
const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const checkedSource = readFileSync(path.join(__dirname, "..", "src", "guides", "known-issues.md"), "utf8");
const checkedMatch = /^checked: (\d{4})-(\d{2})-(\d{2})$/m.exec(checkedSource);
const checkedDate = checkedMatch ? `${Number(checkedMatch[3])} ${months[Number(checkedMatch[2]) - 1]} ${checkedMatch[1]}` : "";
if (!checkedMatch || !checkedDate) throw new Error("known-issues.md has no checked: YYYY-MM-DD front matter");
type Page = {
  goto: (url: string, opts?: { waitUntil?: "load" }) => Promise<unknown>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  close: () => Promise<void>;
};
type Browser = {
  newContext: (opts?: { viewport?: { width: number; height: number } }) => Promise<{ newPage: () => Promise<Page>; close: () => Promise<void> }>;
  close: () => Promise<void>;
};
type Engine = "chromium" | "webkit";

const LAUNCH_ARGS = ["--no-sandbox", "--disable-dev-shm-usage", "--disable-crash-reporter", `--crash-dumps-dir=${tmpdir()}`, "--disable-gpu"];

let reason: Record<Engine, string> = { chromium: "", webkit: "" };
async function launch(engine: Engine): Promise<Browser | null> {
  let type: { launch: (opts?: { executablePath?: string; args?: string[] }) => Promise<Browser> };
  try {
    type = createRequire(import.meta.url)("playwright")[engine];
  } catch {
    try {
      type = createRequire(path.join(process.cwd(), "package.json"))("playwright")[engine];
    } catch {
      reason[engine] = "the playwright module is not installed (the site package has it; a check runner image may need it from the global install)";
      return null;
    }
  }
  const paths = engine === "chromium" ? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined] : [undefined];
  for (const executablePath of paths) {
    try {
      return await (executablePath ? type.launch({ executablePath, args: LAUNCH_ARGS }) : type.launch(engine === "chromium" ? { args: LAUNCH_ARGS } : undefined));
    } catch (error) {
      reason[engine] = `no ${engine} browser could be started (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`;
    }
  }
  return null;
}

const browsers = { chromium: await launch("chromium"), webkit: await launch("webkit") };
afterAll(
  () => closeEngines((["chromium", "webkit"] as const).map((name) => ({ name, browser: browsers[name] }))),
  CLOSE_HOOK_LIMIT_MS,
);

const needsBrowser = (engine: Engine) => (strict ? it : it.skipIf(!browsers[engine]));

let tmp = "";
let out = "";
let server: Server | undefined;
let base = "";
const contentType = (file: string) =>
  ({ ".css": "text/css", ".js": "text/javascript", ".html": "text/html", ".xml": "application/xml", ".webp": "image/webp", ".png": "image/png", ".svg": "image/svg+xml" })[path.extname(file)] ?? "application/octet-stream";

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "site-known-issues-"));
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

describe("Known issues page renders in Chromium and WebKit at laptop and phone size", () => {
  for (const engine of ["chromium", "webkit"] as const) {
    needsBrowser(engine)(`${engine}: has a browser to render the known issues page and install guide`, () => {
      expect(browsers[engine], `rendering needs ${engine}: ${reason[engine]}`).not.toBeNull();
    });

    for (const [size, width, height] of [["laptop", 1440, 900], ["phone", 390, 844]] as const) {
      needsBrowser(engine)(`${engine} at ${size} (${width}px): the page, its checked date and its footer and install-guide links are visible and fit`, async () => {
        const context = await browsers[engine]!.newContext({ viewport: { width, height } });
        const page = await context.newPage();
        try {
          await page.goto(`${base}/known-issues.html`, { waitUntil: "load" });
          const pageState = await page.evaluate(() => {
            const box = (el: Element | null) => {
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0 ? { w: Math.round(r.width), h: Math.round(r.height) } : null;
            };
            const h1 = document.querySelector("h1");
            const headings = Array.from(document.querySelectorAll("#main h2")).map((h) => h.textContent ?? "");
            const footerLink = document.querySelector('footer a[href="/known-issues"]');
            return {
              overflow: document.documentElement.scrollWidth - window.innerWidth,
              h1: box(h1),
              h1Text: h1?.textContent ?? "",
              headings,
              bodyText: document.body.textContent ?? "",
              footerLink: box(footerLink),
              main: box(document.querySelector("#main")),
            };
          });
          expect(pageState.overflow, "the page must not scroll sideways").toBeLessThanOrEqual(1);
          expect(pageState.h1, "the h1 must be drawn").not.toBeNull();
          expect(pageState.h1Text).toContain("Known issues");
          expect(pageState.bodyText, "the checked date must be on the page, matching the front matter").toContain(
            `Checked against Boss Man's code on ${checkedDate}.`,
          );
          expect(pageState.headings.length).toBeGreaterThanOrEqual(1);
          expect(pageState.footerLink, "the footer link to /known-issues must be visible").not.toBeNull();
          expect(pageState.main, "the main content must be drawn").not.toBeNull();

          await page.goto(`${base}/guides/install-boss-man.html`, { waitUntil: "load" });
          const installState = await page.evaluate(() => {
            const link = document.querySelector('#main a[href="/known-issues"]');
            const footerLink = document.querySelector('footer a[href="/known-issues"]');
            const box = (el: Element | null) => {
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0 ? { w: Math.round(r.width), h: Math.round(r.height) } : null;
            };
            return { overflow: document.documentElement.scrollWidth - window.innerWidth, link: box(link), footerLink: box(footerLink), href: link?.getAttribute("href") ?? "" };
          });
          expect(installState.overflow, "the install guide must not scroll sideways").toBeLessThanOrEqual(1);
          expect(installState.link, "the install guide must show its link to Known issues").not.toBeNull();
          expect(installState.href).toBe("/known-issues");
          expect(installState.footerLink, "the install guide footer must link to /known-issues").not.toBeNull();
        } finally {
          await context.close();
        }
      });
    }
  }
});
