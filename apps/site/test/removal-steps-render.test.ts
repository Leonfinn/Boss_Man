import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect } from "vitest";
import { build } from "../scripts/build.mjs";
import { describeInBrowsers } from "./site-browser.js";

// BOS-4533: the "Start again from nothing" removal steps on the Linux and Proxmox install host pages (the ones that
// include the shared install guide; TrueNAS points to docs/35 instead) must render as one ordered list numbered 1 to 5,
// with each step's command blocks inside its own item (not five one-item lists restarting at 1), in Chromium and WebKit
// at laptop and phone size, with no sideways scroll and every code box inside the window.
let tmp = "";
let out = "";
let server: Server | undefined;
let base = "";
const contentType = (file: string) =>
  ({ ".css": "text/css", ".js": "text/javascript", ".html": "text/html", ".xml": "application/xml", ".svg": "image/svg+xml" })[path.extname(file)] ??
  "application/octet-stream";

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "site-removal-steps-"));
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

const pages = ["/guides/install-on-linux.html", "/guides/install-on-proxmox.html"];
const expectedCodes = [2, 4, 2, 3, 4];
const expectedStarts = [
  "Remove every container this install owns",
  "Remove this install's runners",
  "Remove what Compose knows",
  "Remove the storage that holds Claude Code",
  "Check nothing is left",
];

describeInBrowsers("Linux and Proxmox install removal steps render as one numbered list 1 to 5 (BOS-4533)", (browserTest) => {
  for (const [size, width, height] of [
    ["laptop", 1440, 900],
    ["phone", 390, 844],
  ] as const) {
    browserTest(
      `${width}px (${size}): one ordered list, five steps, code blocks inside, badges drawn, no sideways scroll`,
      async (browser, engineName) => {
        const page = await browser.newPage({ viewport: { width, height } });
        try {
          for (const target of pages) {
            await page.goto(`${base}${target}`, { waitUntil: "load" });
            const result = await page.evaluate(() => {
              const heading = Array.from(document.querySelectorAll(".g-main h3")).find(
                (el) => (el.textContent ?? "").trim() === "Start again from nothing",
              );
              if (!heading) return null;
              const section: Element[] = [];
              let next = heading.nextElementSibling;
              while (next && !/^H[23]$/.test(next.tagName)) {
                section.push(next);
                next = next.nextElementSibling;
              }
              const lists = section.filter((el) => el.matches("ol.g-steps"));
              const list = lists[0];
              if (!list) return { lists: lists.length };
              const steps = Array.from(list.children).filter((el) => el.tagName === "LI");
              const codes = Array.from(list.querySelectorAll(".g-code"));
              const outsideCodes = section
                .filter((el) => !list.contains(el))
                .reduce((n, el) => n + (el.matches(".g-code") ? 1 : 0) + el.querySelectorAll(".g-code").length, 0);
              const codePerStep = steps.map((li) => li.querySelectorAll(".g-code").length);
              const badgesDrawn = steps.map((li) => {
                const cs = getComputedStyle(li, "::before");
                return {
                  width: parseFloat(cs.width) || 0,
                  height: parseFloat(cs.height) || 0,
                  display: cs.display,
                  position: cs.position,
                };
              });
              const boxes = codes.map((code) => {
                const r = code.getBoundingClientRect();
                return { left: r.left, right: r.right, width: r.width, height: r.height };
              });
              const codeTexts = codes.map((code) => (code.querySelector("pre")?.textContent ?? code.textContent ?? "").trim());
              return {
                lists: lists.length,
                steps: steps.length,
                stepsText: steps.map((li) => (li.textContent ?? "").slice(0, 80)),
                codeTexts,
                codes: codes.length,
                outsideCodes,
                codePerStep,
                badgesDrawn,
                boxes,
                scrollOverflow: document.documentElement.scrollWidth - window.innerWidth,
              };
            });
            expect(result, `${target}: no "Start again from nothing" section`).not.toBeNull();
            expect(result!.lists, `${target}: expected one ordered list in the section`).toBe(1);
            expect(result!.steps, `${target}: expected five steps`).toBe(5);
            for (const [i, start] of expectedStarts.entries()) {
              expect(result!.stepsText[i], `${target}: step ${i + 1} is out of order`).toContain(start);
            }
            expect(result!.codes, `${target}: expected 15 code blocks inside the list`).toBe(15);
            expect(result!.outsideCodes, `${target}: code blocks must not sit outside the list`).toBe(0);
            expect(result!.codePerStep, `${target}: code blocks per step`).toEqual(expectedCodes);
            // BOS-4502: the project-label container removal, network removal and two checks from docs/35 are drawn on the page.
            for (const command of [
              "docker ps -aq --filter label=com.docker.compose.project=boss-man | xargs -r docker rm -f -v",
              "docker network ls -q --filter label=com.docker.compose.project=boss-man | xargs -r docker network rm",
              "docker ps -a --format '{{.Names}}' --filter label=com.docker.compose.project=boss-man",
              "docker network ls -q --filter label=com.docker.compose.project=boss-man",
            ]) {
              expect(result!.codeTexts, `${target}: missing removal command ${command}`).toContain(command);
            }
            for (const [i, badge] of result!.badgesDrawn.entries()) {
              expect(badge.display, `${target}: step ${i + 1} number badge is not drawn`).not.toBe("none");
              expect(badge.width, `${target}: step ${i + 1} number badge has no width`).toBeGreaterThan(0);
              expect(badge.height, `${target}: step ${i + 1} number badge has no height`).toBeGreaterThan(0);
            }
            expect(result!.scrollOverflow, `${target}: the page scrolls sideways at ${width}px`).toBeLessThanOrEqual(1);
            for (const box of result!.boxes) {
              expect(box.width, `${target}: a code box has no width`).toBeGreaterThan(0);
              expect(box.height, `${target}: a code box has no height`).toBeGreaterThan(0);
              expect(box.left, `${target}: a code box starts off screen`).toBeGreaterThanOrEqual(-1);
              expect(box.right, `${target}: a code box runs off screen`).toBeLessThanOrEqual(width + 1);
            }
            if (process.env.BOSSMAN_SCRATCH) {
              const shotsDir = path.join(process.env.BOSSMAN_SCRATCH, "shots");
              mkdirSync(shotsDir, { recursive: true });
              await page.evaluate(() => {
                const heading = Array.from(document.querySelectorAll(".g-main h3")).find(
                  (el) => (el.textContent ?? "").trim() === "Start again from nothing",
                );
                if (heading) window.scrollTo(0, Math.max(0, heading.getBoundingClientRect().top + window.scrollY - 16));
              });
              const clip = await page.evaluate(() => {
                const heading = Array.from(document.querySelectorAll(".g-main h3")).find(
                  (el) => (el.textContent ?? "").trim() === "Start again from nothing",
                );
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
              });
              const shot = page as unknown as { screenshot: (opts: { path: string; clip: typeof clip }) => Promise<unknown> };
              const pageName = target.replace(/^\/guides\//, "").replace(/\.html$/, "");
              await shot.screenshot({ path: path.join(shotsDir, `removal-${pageName}-${engineName}-${width}.png`), clip });
            }
          }
          // BOS-4492: TrueNAS has its own removal section ("Remove Boss Man completely"); check its layout and code boxes too.
          await page.goto(`${base}/guides/install-on-truenas.html`, { waitUntil: "load" });
          const truenas = await page.evaluate(() => {
            const heading = Array.from(document.querySelectorAll(".g-main h2")).find(
              (el) => (el.textContent ?? "").trim() === "Remove Boss Man completely",
            );
            if (!heading) return null;
            const section: Element[] = [];
            let next = heading.nextElementSibling;
            while (next && next.tagName !== "H2") {
              section.push(next);
              next = next.nextElementSibling;
            }
            const codes = section.flatMap((el) => (el.matches(".g-code") ? [el] : Array.from(el.querySelectorAll(".g-code"))));
            return {
              codes: codes.length,
              text: codes.map((c) => c.textContent ?? "").join("\n"),
              boxes: codes.map((code) => {
                const r = code.getBoundingClientRect();
                return { left: r.left, right: r.right, width: r.width, height: r.height };
              }),
              scrollOverflow: document.documentElement.scrollWidth - window.innerWidth,
            };
          });
          expect(truenas, "install-on-truenas: no 'Remove Boss Man completely' section").not.toBeNull();
          expect(truenas!.codes, "install-on-truenas: expected 3 code blocks in removal section").toBe(3);
          expect(truenas!.text, "install-on-truenas: removal must pass -v to docker rm -f").toContain("docker rm -f -v");
          expect(truenas!.scrollOverflow, `install-on-truenas: the page scrolls sideways at ${width}px`).toBeLessThanOrEqual(1);
          for (const box of truenas!.boxes) {
            expect(box.width, "install-on-truenas: a code box has no width").toBeGreaterThan(0);
            expect(box.height, "install-on-truenas: a code box has no height").toBeGreaterThan(0);
            expect(box.left, "install-on-truenas: a code box starts off screen").toBeGreaterThanOrEqual(-1);
            expect(box.right, "install-on-truenas: a code box runs off screen").toBeLessThanOrEqual(width + 1);
          }
          if (process.env.BOSSMAN_SCRATCH) {
            const shotsDir = path.join(process.env.BOSSMAN_SCRATCH, "shots");
            mkdirSync(shotsDir, { recursive: true });
            await page.evaluate(() => {
              const heading = Array.from(document.querySelectorAll(".g-main h2")).find(
                (el) => (el.textContent ?? "").trim() === "Remove Boss Man completely",
              );
              if (heading) window.scrollTo(0, Math.max(0, heading.getBoundingClientRect().top + window.scrollY - 16));
            });
            const clip = await page.evaluate(() => {
              const heading = Array.from(document.querySelectorAll(".g-main h2")).find(
                (el) => (el.textContent ?? "").trim() === "Remove Boss Man completely",
              );
              if (!heading) return null;
              const section: Element[] = [heading];
              let next = heading.nextElementSibling;
              while (next && next.tagName !== "H2") {
                section.push(next);
                next = next.nextElementSibling;
              }
              const rects = section.map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0 || r.height > 0);
              const top = Math.max(0, Math.min(...rects.map((r) => r.top)) - 8);
              const bottom = Math.min(window.innerHeight, Math.max(...rects.map((r) => r.bottom)) + 8);
              return { x: 0, y: top, width: window.innerWidth, height: bottom - top };
            });
            const shot = page as unknown as { screenshot: (opts: { path: string; clip: typeof clip }) => Promise<unknown> };
            await shot.screenshot({ path: path.join(shotsDir, `removal-install-on-truenas-${engineName}-${width}.png`), clip });
          }
        } finally {
          await page.close();
        }
      },
      120_000,
    );
  }
});
