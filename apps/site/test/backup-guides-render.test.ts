import { createReadStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect } from "vitest";
import { build } from "../scripts/build.mjs";
import { describeInBrowsers } from "./site-browser.js";

// BOS-4375: the changed backup commands in both public guides must really draw in Chromium and WebKit at laptop and
// phone widths. This builds the real site, loads the two changed pages and measures the drawn boxes of the commands
// that make files private, so a hidden, clipped or pushed-off command fails in either engine.
let tmp = "";
let out = "";
let server: Server | undefined;
let base = "";
const contentType = (file: string) =>
  ({ ".css": "text/css", ".js": "text/javascript", ".html": "text/html", ".xml": "application/xml" })[path.extname(file)] ?? "application/octet-stream";

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "site-backup-render-"));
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

const pages = [
  {
    path: "/guides/updates-and-backups.html",
    commands: [
      { snippet: "boss-man-backups.tgz", must: "umask 077 &&" },
      { snippet: "boss-man-keys.tgz", must: "umask 077 &&" },
      { snippet: "before-restore-", must: "umask 077;" },
    ],
  },
  {
    path: "/guides/troubleshooting.html",
    commands: [
      { snippet: "opencode-data-backup-*.tar.gz", must: "-perm /077 -print" },
      { snippet: "db-backup-before-*.sql.gz", must: "before-*.sql.gz" },
    ],
  },
];

describeInBrowsers("Backup guide commands render on laptop and phone (BOS-4375)", (browserTest) => {
  for (const [size, width, height] of [
    ["laptop", 1440, 900],
    ["phone", 390, 844],
  ] as const) {
    browserTest(
      `${width}px (${size}): every changed backup command is drawn inside the window`,
      async (browser) => {
        const page = await browser.newPage({ viewport: { width, height } });
        try {
          for (const target of pages) {
            await page.goto(`${base}${target.path}`, { waitUntil: "load" });
            const result = await page.evaluate((commands: { snippet: string; must: string }[]) => {
              const measure = (snippet: string) => {
                const pres = Array.from(document.querySelectorAll("pre")).filter((el) => (el.textContent ?? "").includes(snippet));
                const container = pres[0] ?? Array.from(document.querySelectorAll("p, li")).find((el) => (el.textContent ?? "").includes(snippet));
                if (!container) return null;
                const box = container.getBoundingClientRect();
                const cs = getComputedStyle(container);
                return {
                  text: container.textContent ?? "",
                  left: box.left,
                  right: box.right,
                  width: box.width,
                  height: box.height,
                  drawn: box.width > 0 && box.height > 0 && cs.visibility !== "hidden" && cs.display !== "none",
                };
              };
              return {
                scrollOverflow: document.documentElement.scrollWidth - window.innerWidth,
                found: commands.map((c) => ({ ...c, measured: measure(c.snippet) })),
              };
            }, target.commands);
            expect(result.scrollOverflow, `${target.path} scrolls sideways at ${width}px`).toBeLessThanOrEqual(1);
            for (const item of result.found) {
              expect(item.measured, `${target.path}: ${item.snippet} was not found`).not.toBeNull();
              expect(item.measured!.drawn, `${target.path}: ${item.snippet} is not drawn`).toBe(true);
              expect(item.measured!.text, `${target.path}: ${item.snippet}`).toContain(item.must);
              expect(item.measured!.left, `${target.path}: ${item.snippet} starts off screen`).toBeGreaterThanOrEqual(-1);
              expect(item.measured!.right, `${target.path}: ${item.snippet} runs off screen`).toBeLessThanOrEqual(width + 1);
            }
          }
        } finally {
          await page.close();
        }
      },
      120_000,
    );
  }
});
