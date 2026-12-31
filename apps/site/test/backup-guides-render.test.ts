import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
      // BOS-4805: the one-paste update for an install whose Install button cannot work.
      { snippet: "files-before-update", must: "/tmp:size=16m" },
      { snippet: "boss-man-backups.tgz", must: "umask 077 &&" },
      { snippet: "boss-man-keys.tgz", must: "umask 077 &&" },
      { snippet: "before-restore-", must: "umask 077;" },
    ],
    shots: [
      { name: "button-fails", title: "Updating when the Install button fails" },
      { name: "backups", title:"Backups made before each update" },
      { name: "keys", title: "Copy the two keys" },
      { name: "going-back-image", title: "Image install" },
      { name: "going-back-source", title: "Build from source" },
      { name: "restore", title: "Restore the live database" },
    ],
  },
  {
    path: "/guides/troubleshooting.html",
    commands: [
      { snippet: "opencode-data-backup-*.tar.gz", must: "-perm /077 -print" },
      { snippet: "db-backup-before-*.sql.gz", must: "before-*.sql.gz" },
    ],
    shots: [
      { name: "damaged-data", title: "An update damaged my data." },
      { name: "older-backups", title: "Older backups can be read by every user on the machine" },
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
      async (browser, engineName) => {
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
                const block = container.closest(".g-code");
                const copy = block?.querySelector(".copy")?.getBoundingClientRect();
                const codeEl = container.tagName === "PRE" ? container.querySelector("code") : null;
                // A Range rect spans the whole line box, including its half-leading; the glyphs sit in the middle.
                // Shrink each line box to the font's height so a button that touches only the empty leading is not
                // called a collision, while one drawn over the command text is. Collisions within 2px are rounding.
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
                  text: container.textContent ?? "",
                  left: box.left,
                  right: box.right,
                  width: box.width,
                  height: box.height,
                  drawn: box.width > 0 && box.height > 0 && cs.visibility !== "hidden" && cs.display !== "none",
                  isBlock: container.tagName === "PRE",
                  copy: copy ? { left: copy.left, right: copy.right, top: copy.top, bottom: copy.bottom } : null,
                  hasLabel: Boolean(block?.querySelector(".g-code-label")),
                  preBox: { left: box.left, right: box.right, top: box.top, bottom: box.bottom },
                  copyOverText: copy ? textRects.some((r) => overlaps(r, copy)) : false,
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
              if (item.measured!.isBlock) {
                expect(item.measured!.copy, `${target.path}: ${item.snippet} has no Copy button`).not.toBeNull();
                expect(item.measured!.hasLabel, `${target.path}: ${item.snippet} has no code label above the Copy button`).toBe(true);
                expect(
                  item.measured!.copyOverText,
                  `${target.path}: the Copy button covers ${item.snippet} at ${width}px: ${JSON.stringify({ copy: item.measured!.copy, pre: item.measured!.preBox })}`,
                ).toBe(false);
              }
            }
            if (process.env.BOSSMAN_SCRATCH) {
              const shotsDir = path.join(process.env.BOSSMAN_SCRATCH, "shots");
              mkdirSync(shotsDir, { recursive: true });
              for (const shot of target.shots) {
                await page.evaluate((title: string) => {
                  const heading = Array.from(document.querySelectorAll(".g-main h2, .g-main h3")).find((el) => (el.textContent ?? "").includes(title));
                  if (heading) window.scrollTo(0, Math.max(0, heading.getBoundingClientRect().top + window.scrollY - 16));
                }, shot.title);
                const clip = await page.evaluate((title: string) => {
                  const heading = Array.from(document.querySelectorAll(".g-main h2, .g-main h3")).find((el) => (el.textContent ?? "").includes(title));
                  if (!heading) return null;
                  const section: Element[] = [heading];
                  let next = heading.nextElementSibling;
                  while (next && !/^H[23]$/.test(next.tagName)) {
                    section.push(next);
                    next = next.nextElementSibling;
                  }
                  const rects = section.map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0 || r.height > 0);
                  const top = Math.max(0, Math.min(...rects.map((r) => r.top)) - 8);
                  const bottom = Math.min(window.innerHeight, Math.max(...rects.map((r) => r.bottom)) + 8);
                  return { x: 0, y: top, width: window.innerWidth, height: bottom - top };
                }, shot.title);
                if (!clip) throw new Error(`${target.path}: no heading "${shot.title}" for screenshot ${shot.name}`);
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

    browserTest(
      `${width}px (${size}): the same-disk warning and confirmed restore link are drawn inside the window`,
      async (browser, engineName) => {
        const page = await browser.newPage({ viewport: { width, height } });
        try {
          await page.goto(`${base}/guides/updates-and-backups.html`, { waitUntil: "load" });
          const result = await page.evaluate(() => {
            const warning = Array.from(document.querySelectorAll("p")).find((el) =>
              (el.textContent ?? "").includes("Backups sit on the same disk as your data."),
            );
            const link = Array.from(document.querySelectorAll("p a")).find((el) =>
              /\/docs\/35-install-from-images\.md$/.test((el as HTMLAnchorElement).href),
            );
            const measure = (el: Element | undefined) => {
              if (!el) return null;
              el.scrollIntoView({ block: "center" });
              const box = el.getBoundingClientRect();
              const cs = getComputedStyle(el);
              return {
                text: el.textContent ?? "",
                href: el instanceof HTMLAnchorElement ? el.href : "",
                left: box.left,
                right: box.right,
                width: box.width,
                height: box.height,
                drawn: box.width > 0 && box.height > 0 && cs.visibility !== "hidden" && cs.display !== "none",
              };
            };
            return {
              warning: measure(warning),
              link: measure(link),
              restoreText: Array.from(document.querySelectorAll("p"))
                .map((el) => el.textContent ?? "")
                .find((text) => text.includes("Move the file off the machine.")),
            };
          });
          expect(result.warning, "the same-disk warning was not found").not.toBeNull();
          expect(result.warning!.drawn, "the same-disk warning is not drawn").toBe(true);
          expect(result.warning!.text).toContain("Copying them off the machine is a step you do yourself for now.");
          expect(result.warning!.left).toBeGreaterThanOrEqual(-1);
          expect(result.warning!.right).toBeLessThanOrEqual(width + 1);
          expect(result.link, "the confirmed restore link was not found").not.toBeNull();
          expect(result.link!.drawn, "the confirmed restore link is not drawn").toBe(true);
          expect(result.link!.left).toBeGreaterThanOrEqual(-1);
          expect(result.link!.right).toBeLessThanOrEqual(width + 1);
          expect(result.restoreText).toContain("confirmed on a Debian 12 machine with Docker on 20 December 2026");
          if (process.env.BOSSMAN_SCRATCH) {
            const shotsDir = path.join(process.env.BOSSMAN_SCRATCH, "shots");
            mkdirSync(shotsDir, { recursive: true });
            const screenshot = (opts: { path: string; fullPage?: boolean }) =>
              (page as unknown as { screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown> }).screenshot(opts);
            for (const [name, snippet] of [
              ["same-disk", "Backups sit on the same disk as your data."],
              ["restore-link", "Move the file off the machine."],
            ] as const) {
              await page.evaluate((text: string) => {
                const paragraph = Array.from(document.querySelectorAll("p")).find((el) => (el.textContent ?? "").includes(text));
                if (!paragraph) throw new Error(`no paragraph containing ${text}`);
                paragraph.scrollIntoView({ block: "start" });
                window.scrollBy(0, -90);
              }, snippet);
              await screenshot({ path: path.join(shotsDir, `${name}-${engineName}-${width}.png`) });
            }
            await page.evaluate(() => window.scrollTo(0, 0));
            await screenshot({ path: path.join(shotsDir, `updates-and-backups-full-${engineName}-${width}.png`), fullPage: true });
          }
        } finally {
          await page.close();
        }
      },
      120_000,
    );

    browserTest(
      `${width}px (${size}): "Go back to an earlier version" and the damaged-data note draw with their links (BOS-4811)`,
      async (browser) => {
        const page = await browser.newPage({ viewport: { width, height } });
        try {
          await page.goto(`${base}/guides/updates-and-backups.html`, { waitUntil: "load" });
          const goBack = await page.evaluate(() => {
            const heading = document.getElementById("go-back-to-an-earlier-version") as HTMLElement | null;
            const section: Element[] = [];
            if (heading) {
              let el: Element | null = heading.nextElementSibling;
              while (el && el.tagName !== "H2") {
                section.push(el);
                el = el.nextElementSibling;
              }
            }
            const els = heading ? [heading, ...section] : [];
            const boxes = els.map((el) => {
              const box = el.getBoundingClientRect();
              const cs = getComputedStyle(el);
              return { left: box.left, right: box.right, width: box.width, height: box.height, drawn: box.width > 0 && box.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" };
            });
            const links = els.flatMap((el) => Array.from(el.querySelectorAll("a"))).map((a) => ({ text: a.textContent ?? "", href: (a as HTMLAnchorElement).href }));
            return {
              heading: heading?.textContent ?? null,
              text: els.map((el) => el.textContent ?? "").join("\n"),
              boxes,
              links,
              scrollOverflow: document.documentElement.scrollWidth - window.innerWidth,
            };
          });
          expect(goBack.heading).toBe("Go back to an earlier version");
          expect(goBack.text).toContain("For 15 minutes after a server update");
          expect(goBack.text).toContain("After those 15 minutes there is no switch back in the app");
          expect(goBack.text).toContain("The backup holds the database only.");
          expect(goBack.text).toContain("Agents' working files");
          expect(goBack.text).toContain("scripts/deploy.sh --rollback");
          expect(goBack.text).toContain("Go back to the previous release after the 15 minutes");
          expect(goBack.text).toContain("run them there as root");
          expect(goBack.text).not.toContain("$D/host-deployer.sh");
          expect(goBack.text).toContain("stopping an old 0.1.0-beta.7 install with the four commands");
          expect(goBack.text).toContain("throwaway Debian 12 container");
          expect(goBack.text).toContain("signing in through a browser with the old owner password worked");
          expect(goBack.text).toContain("not yet confirmed");
          expect(goBack.links).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ href: expect.stringMatching(/\/docs\/35-install-from-images\.md$/) }),
              expect.objectContaining({ href: expect.stringMatching(/\/docs\/06-install-truenas\.md$/) }),
            ]),
          );
          expect(goBack.boxes.length).toBeGreaterThan(2);
          for (const box of goBack.boxes) {
            expect(box.drawn).toBe(true);
            expect(box.left).toBeGreaterThanOrEqual(-1);
            expect(box.right).toBeLessThanOrEqual(width + 1);
          }
          expect(goBack.scrollOverflow).toBeLessThanOrEqual(1);

          await page.goto(`${base}/guides/troubleshooting.html`, { waitUntil: "load" });
          const damaged = await page.evaluate(() => {
            const heading = document.getElementById("an-update-damaged-my-data") as HTMLElement | null;
            const section: Element[] = [];
            if (heading) {
              let el: Element | null = heading.nextElementSibling;
              while (el && !/^H[23]$/.test(el.tagName)) {
                section.push(el);
                el = el.nextElementSibling;
              }
            }
            const els = heading ? [heading, ...section] : [];
            const boxes = els.map((el) => {
              const box = el.getBoundingClientRect();
              const cs = getComputedStyle(el);
              return { left: box.left, right: box.right, width: box.width, height: box.height, drawn: box.width > 0 && box.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" };
            });
            const links = els.flatMap((el) => Array.from(el.querySelectorAll("a"))).map((a) => ({ text: a.textContent ?? "", href: (a as HTMLAnchorElement).href }));
            return {
              text: els.map((el) => el.textContent ?? "").join("\n"),
              boxes,
              links,
              scrollOverflow: document.documentElement.scrollWidth - window.innerWidth,
            };
          });
          expect(damaged.text).not.toContain("not written yet");
          expect(damaged.text).toContain("Daily database backup, copy-off and restore");
          expect(damaged.text).toContain("confirmed on a Debian 12 machine with Docker on 20 December 2026");
          expect(damaged.text).toContain("loses everything Boss Man recorded after the backup");
          expect(damaged.text).toContain("holds only the database");
          expect(damaged.text).toContain("throwaway Debian 12 container");
          expect(damaged.text).toContain("not yet confirmed");
          expect(damaged.links).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ href: expect.stringMatching(/\/docs\/35-install-from-images\.md$/) }),
              expect.objectContaining({ href: expect.stringMatching(/\/guides\/updates-and-backups#go-back-to-an-earlier-version$/) }),
            ]),
          );
          expect(damaged.boxes.length).toBeGreaterThan(1);
          for (const box of damaged.boxes) {
            expect(box.drawn).toBe(true);
            expect(box.left).toBeGreaterThanOrEqual(-1);
            expect(box.right).toBeLessThanOrEqual(width + 1);
          }
          expect(damaged.scrollOverflow).toBeLessThanOrEqual(1);
        } finally {
          await page.close();
        }
      },
      120_000,
    );
  }
});
