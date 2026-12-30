import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect } from "vitest";
import { build } from "../scripts/build.mjs";
import { describeInBrowsers } from "./site-browser.js";

// BOS-5068: the Claude plan setup steps in the public guide must draw and stay inside the page in Chromium and WebKit,
// at laptop and phone widths. This builds the real site and loads the changed guide.
let tmp = "";
let out = "";
let server: Server | undefined;
let base = "";
const contentType = (file: string) =>
  ({ ".css": "text/css", ".js": "text/javascript", ".html": "text/html", ".xml": "application/xml" })[path.extname(file)] ?? "application/octet-stream";

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "site-connect-guide-"));
  out = path.join(tmp, "dist");
  build({ outDir: out, siteUrl: "", portalUrl: "" });
  server = createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    if (p.startsWith("/api/")) {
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

describeInBrowsers("Connect a Claude account guide renders the Claude plan steps (BOS-5068)", (browserTest) => {
  for (const [size, width, height] of [
    ["laptop", 1440, 900],
    ["phone", 390, 844],
  ] as const) {
    browserTest(
      `${width}px (${size}): the Claude plan steps are drawn inside the window`,
      async (browser, engineName) => {
        const page = await browser.newPage({ viewport: { width, height } });
        try {
          await page.goto(`${base}/guides/connect-a-claude-account.html`, { waitUntil: "load" });
          const result = await page.evaluate(() => {
            const heading = document.getElementById("connect-a-claude-plan-with-a-setup-token");
            if (!heading) return null;
            const section: Element[] = [heading];
            let next = heading.nextElementSibling;
            while (next && next.tagName !== "H2") {
              section.push(next);
              next = next.nextElementSibling;
            }
            const boxes = section.map((el) => {
              const r = el.getBoundingClientRect();
              const cs = getComputedStyle(el);
              return {
                tag: el.tagName,
                left: r.left,
                right: r.right,
                top: r.top,
                width: r.width,
                height: r.height,
                drawn: cs.visibility !== "hidden" && cs.display !== "none",
              };
            });
            const top = Math.min(...boxes.map((b) => b.top));
            const bottom = Math.max(...boxes.map((b) => b.top + b.height));
            return {
              text: section.map((el) => el.textContent ?? "").join("\n"),
              boxes,
              scrollOverflow: document.documentElement.scrollWidth - window.innerWidth,
              clip: { x: 0, y: Math.max(0, top + window.scrollY - 12), width: window.innerWidth, height: bottom - top + 24 },
            };
          });
          expect(result, "the Claude plan section was not found").not.toBeNull();
          const r = result!;
          expect(r.scrollOverflow, `guide scrolls sideways at ${width}px`).toBeLessThanOrEqual(1);
          expect(r.text).toContain("any computer with a web browser");
          expect(r.text).toContain("doesn't have to be the one running Boss Man");
          expect(r.text).toContain("paste it into the terminal window that is waiting");
          expect(r.text).toContain("That code is not the setup token");
          expect(r.text).toContain("sk-ant-oat01-");
          expect(r.text).toContain("as of 28 December 2026");
          for (const [i, box] of r.boxes.entries()) {
            expect(box.drawn, `section element ${i} (${box.tag}) is not drawn`).toBe(true);
            expect(box.width, `section element ${i} (${box.tag}) has no width`).toBeGreaterThan(0);
            expect(box.left, `section element ${i} (${box.tag}) starts off screen`).toBeGreaterThanOrEqual(-1);
            expect(box.right, `section element ${i} (${box.tag}) runs off screen`).toBeLessThanOrEqual(width + 1);
          }
          if (process.env.BOSSMAN_SCRATCH) {
            const shotsDir = path.join(process.env.BOSSMAN_SCRATCH, "shots");
            mkdirSync(shotsDir, { recursive: true });
            await (
              page as unknown as {
                screenshot: (opts: { path: string; clip: typeof r.clip; fullPage: boolean }) => Promise<unknown>;
              }
            ).screenshot({
              path: path.join(shotsDir, `connect-guide-${engineName}-${width}.png`),
              clip: r.clip,
              fullPage: true,
            });
          }
        } finally {
          await page.close();
        }
      },
      120_000,
    );
  }
});
