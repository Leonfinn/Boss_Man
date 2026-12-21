import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect } from "vitest";
import { build } from "../scripts/build.mjs";
import { describeInBrowsers } from "./site-browser.js";

// The removal guide's Compose project-label commands must really draw in Chromium and WebKit at laptop and phone
// widths on every install page that shares the block, so a hidden, clipped or pushed-off command fails in either engine.
let tmp = "";
let out = "";
let server: Server | undefined;
let base = "";
const contentType = (file: string) =>
  ({ ".css": "text/css", ".js": "text/javascript", ".html": "text/html", ".xml": "application/xml" })[path.extname(file)] ?? "application/octet-stream";

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "site-removal-render-"));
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

const commands = [
  "docker ps -aq --filter label=com.docker.compose.project=boss-man | xargs -r docker rm -f",
  "docker network ls -q --filter label=com.docker.compose.project=boss-man | xargs -r docker network rm",
  "docker ps -a --format '{{.Names}}' --filter label=com.docker.compose.project=boss-man",
  "docker network ls -q --filter label=com.docker.compose.project=boss-man",
];

const pages = [
  "/guides/install-on-linux.html",
  "/guides/install-on-proxmox.html",
  "/guides/install-on-truenas.html",
];

const shots = [
  { name: "removal-containers", start: "The database's daily backup container", end: "com.docker.compose.project=boss-man | xargs -r docker rm -f" },
  { name: "removal-networks", start: "Compose removes its four private networks", end: "com.docker.compose.project=boss-man | xargs -r docker network rm" },
  { name: "removal-checks", start: "Check nothing is left.", end: "Not yet confirmed on a real host after this change" },
];

describeInBrowsers("Install removal guide renders on laptop and phone", (browserTest) => {
  for (const [size, width, height] of [
    ["laptop", 1440, 900],
    ["phone", 390, 844],
  ] as const) {
    browserTest(
      `${width}px (${size}): every new removal command is drawn inside the window`,
      async (browser, engineName) => {
        const page = await browser.newPage({ viewport: { width, height } });
        try {
          for (const target of pages) {
            await page.goto(`${base}${target}`, { waitUntil: "load" });
            const result = await page.evaluate((wanted: string[]) => {
              const pres = Array.from(document.querySelectorAll("pre"));
              const measure = (snippet: string) => {
                const matches = pres.filter((el) => (el.textContent ?? "").trim() === snippet);
                if (matches.length !== 1) return { count: matches.length, text: "", left: 0, right: 0, drawn: false, copy: null, hasLabel: false, copyOverText: true };
                const pre = matches[0];
                const box = pre.getBoundingClientRect();
                const cs = getComputedStyle(pre);
                const block = pre.closest(".g-code");
                const copy = block?.querySelector(".copy")?.getBoundingClientRect();
                const codeEl = pre.querySelector("code");
                const codeStyle = codeEl ? getComputedStyle(codeEl) : null;
                const fontSize = codeStyle ? parseFloat(codeStyle.fontSize) || 0 : 0;
                const lineHeight = codeStyle ? parseFloat(codeStyle.lineHeight) || fontSize : 0;
                const halfLeading = Math.max(0, (lineHeight - fontSize) / 2);
                const textRects = codeEl
                  ? (() => {
                      const range = document.createRange();
                      range.selectNodeContents(codeEl);
                      return Array.from(range.getClientRects()).map((r) => ({
                        left: r.left,
                        right: r.right,
                        top: r.top + halfLeading,
                        bottom: r.bottom - halfLeading,
                      }));
                    })()
                  : [];
                const overlaps = (r: { left: number; right: number; top: number; bottom: number }, c: { left: number; right: number; top: number; bottom: number }) =>
                  Math.min(r.right, c.right) - Math.max(r.left, c.left) > 2 &&
                  Math.min(r.bottom, c.bottom) - Math.max(r.top, c.top) > 2;
                return {
                  count: matches.length,
                  text: pre.textContent ?? "",
                  left: box.left,
                  right: box.right,
                  width: box.width,
                  height: box.height,
                  drawn: box.width > 0 && box.height > 0 && cs.visibility !== "hidden" && cs.display !== "none",
                  copy: copy ? { left: copy.left, right: copy.right, top: copy.top, bottom: copy.bottom } : null,
                  hasLabel: Boolean(block?.querySelector(".g-code-label")),
                  copyOverText: copy ? textRects.some((r) => overlaps(r, copy)) : false,
                };
              };
              return {
                scrollOverflow: document.documentElement.scrollWidth - window.innerWidth,
                found: wanted.map((c) => ({ snippet: c, measured: measure(c) })),
                text: document.body.textContent ?? "",
              };
            }, commands);
            expect(result.scrollOverflow, `${target} scrolls sideways at ${width}px`).toBeLessThanOrEqual(1);
            expect(result.text, `${target} mentions the backups and db-secret volumes`).toContain("the backups and db-secret volumes");
            expect(result.text, `${target} explains the networks are removed`).toContain("four private networks");
            expect(result.text, `${target} says every check must print nothing`).toContain("every one must print nothing");
            for (const item of result.found) {
              expect(item.measured, `${target}: ${item.snippet} was not found once`).not.toBeNull();
              expect(item.measured!.count, `${target}: ${item.snippet} was not found exactly once`).toBe(1);
              expect(item.measured!.drawn, `${target}: ${item.snippet} is not drawn`).toBe(true);
              expect(item.measured!.left, `${target}: ${item.snippet} starts off screen`).toBeGreaterThanOrEqual(-1);
              expect(item.measured!.right, `${target}: ${item.snippet} runs off screen`).toBeLessThanOrEqual(width + 1);
              expect(item.measured!.copy, `${target}: ${item.snippet} has no Copy button`).not.toBeNull();
              expect(item.measured!.hasLabel, `${target}: ${item.snippet} has no code label above the Copy button`).toBe(true);
              expect(item.measured!.copyOverText, `${target}: the Copy button covers ${item.snippet}`).toBe(false);
            }
            if (process.env.BOSSMAN_SCRATCH && target === "/guides/install-on-linux.html") {
              const shotsDir = path.join(process.env.BOSSMAN_SCRATCH, "shots");
              mkdirSync(shotsDir, { recursive: true });
              for (const shot of shots) {
                const clip = await page.evaluate(
                  ({ startText, endText }: { startText: string; endText: string }) => {
                    const candidates = Array.from(document.querySelectorAll(".g-main p, .g-main li"));
                    const start = candidates.find((el) => (el.textContent ?? "").includes(startText));
                    const endCandidates = Array.from(document.querySelectorAll(".g-main p, .g-main li, .g-main pre"));
                    const ends = endCandidates.filter((el) => (el.textContent ?? "").includes(endText));
                    const end = ends[ends.length - 1];
                    if (!start || !end) return null;
                    window.scrollTo(0, Math.max(0, start.getBoundingClientRect().top + window.scrollY - 16));
                    const top = Math.max(0, Math.min(start.getBoundingClientRect().top, end.getBoundingClientRect().top) - 8);
                    const bottom = Math.min(window.innerHeight, Math.max(start.getBoundingClientRect().bottom, end.getBoundingClientRect().bottom) + 8);
                    return { x: 0, y: top, width: window.innerWidth, height: bottom - top };
                  },
                  { startText: shot.start, endText: shot.end },
                );
                if (!clip) throw new Error(`${target}: could not find screenshot bounds for ${shot.name}`);
                await (
                  page as unknown as { screenshot: (opts: { path: string; clip: typeof clip }) => Promise<unknown> }
                ).screenshot({ path: path.join(shotsDir, `${shot.name}-${engineName}-${width}.png`), clip });
              }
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
