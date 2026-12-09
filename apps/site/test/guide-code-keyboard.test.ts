import { createReadStream, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "../scripts/build.mjs";

// BOS-3782: on a phone-width screen the install guide's code blocks scroll sideways. This opens the built guide in a
// real browser at 390 px and checks that a keyboard reaches every code block, and that each is a named region (the
// accessible name comes from its aria-label, so a screen reader announces it). It also checks that no two Copy
// buttons on any page share an accessible name. The static rules in check.mjs cover the same markup without a browser;
// this test is the rendering proof. Contrast, focus rings and keyboard order need a person or an axe run and are not
// checked here (see the BOS-3780 page).
const strict = Boolean(process.env.BOSSMAN_MERGE_CHECK || process.env.BOSSMAN_REQUIRE_BROWSER || process.env.CI);

type Page = {
  goto: (url: string, opts?: { waitUntil?: "load" }) => Promise<unknown>;
  evaluate: <T>(fn: () => T) => Promise<T>;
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
const contentType = (file: string) => ({ ".css": "text/css", ".js": "text/javascript", ".html": "text/html", ".xml": "application/xml" })[path.extname(file)] ?? "application/octet-stream";

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "site-a11y-tab-"));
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

describe("Guide code blocks and Copy buttons work by keyboard and name (BOS-3782)", () => {
  needsBrowser("has a browser to open the guide", () => {
    expect(browser, `rendering needs a browser: ${reason}`).not.toBeNull();
  });

  needsBrowser(
    "390px: every code block on install-on-linux is a focusable, named region",
    async () => {
      const page = await browser!.newPage({ viewport: { width: 390, height: 844 } });
      try {
        await page.goto(`${base}/guides/install-on-linux.html`, { waitUntil: "load" });
        const result = await page.evaluate(() => {
          const pres = Array.from(document.querySelectorAll("pre"));
          const blocks = document.querySelectorAll(".g-code").length;
          const focusable = pres.map((pre) => {
            pre.focus();
            return document.activeElement === pre;
          });
          return {
            blocks,
            pres: pres.map((pre) => ({ label: pre.getAttribute("aria-label"), tab: pre.getAttribute("tabindex"), role: pre.getAttribute("role") })),
            focusable,
          };
        });
        expect(result.pres.length).toBe(result.blocks);
        expect(result.pres.length).toBeGreaterThan(10);
        for (const pre of result.pres) {
          expect(pre.tab).toBe("0");
          expect(pre.role).toBe("region");
          expect(pre.label).toBeTruthy();
        }
        expect(result.focusable.every(Boolean)).toBe(true);
      } finally {
        await page.close();
      }
    },
    120_000,
  );

  needsBrowser(
    "no two Copy buttons on one page share a name, and each says which block it copies",
    async () => {
      const pages = (readdirSync(out, { recursive: true }) as string[]).map(String).filter((f) => f.endsWith(".html")).sort();
      const page = await browser!.newPage({ viewport: { width: 390, height: 844 } });
      try {
        for (const file of pages) {
          await page.goto(`${base}/${file.split(path.sep).join("/")}`, { waitUntil: "load" });
          const names = await page.evaluate(() => Array.from(document.querySelectorAll("[data-copy]")).map((b) => b.getAttribute("aria-label")));
          expect(names.length).toBe(new Set(names).size, `${file} has two Copy buttons with the same name`);
          for (const name of names) expect(name, `${file} has an unnamed Copy button`).toMatch(/^Copy: \S/);
        }
      } finally {
        await page.close();
      }
    },
    120_000,
  );
});
