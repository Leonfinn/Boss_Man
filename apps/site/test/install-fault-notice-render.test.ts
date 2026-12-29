import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect } from "vitest";
import { build } from "../scripts/build.mjs";
import { describeInBrowsers } from "./site-browser.js";

// BOS-5084: the install fault notice stands above the install command on every page that gives it (the install
// guides and the home page), in Chromium and WebKit at laptop and phone size. It is a stopgap until a release with
// the BOS-5082 fix is out.
let tmp = "";
let out = "";
let server: Server | undefined;
let base = "";
const contentType = (file: string) =>
  ({ ".css": "text/css", ".js": "text/javascript", ".html": "text/html", ".xml": "application/xml", ".webp": "image/webp", ".png": "image/png", ".svg": "image/svg+xml", ".jpg": "image/jpeg" })[path.extname(file)] ?? "application/octet-stream";

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "site-fault-notice-"));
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

const pages = [
  { path: "/guides/install-boss-man.html", name: "install-boss-man", above: "heading:Which machine are you installing on?" },
  { path: "/guides/install-on-linux.html", name: "install-on-linux", above: "code:install-images.sh" },
  { path: "/guides/install-on-proxmox.html", name: "install-on-proxmox", above: "code:install-images.sh" },
  { path: "/guides/install-on-truenas.html", name: "install-on-truenas", above: "heading:Copy the file" },
  { path: "/index.html", name: "home", above: "install-button" },
] as const;

describeInBrowsers("Install fault notice on the install guides and home page (BOS-5084)", (browserTest) => {
  for (const [size, width, height] of [
    ["laptop", 1440, 900],
    ["phone", 390, 844],
  ] as const) {
    browserTest(
      `${width}px (${size}): the notice is drawn above the install action on every install page, with no sideways scroll`,
      async (browser, engineName) => {
        const page = await browser.newPage({ viewport: { width, height } });
        try {
          for (const target of pages) {
            await page.goto(`${base}${target.path}`, { waitUntil: "load" });
            const state = await page.evaluate((above: string) => {
              const notice = Array.from(document.querySelectorAll("aside.note")).find((el) =>
                (el.textContent ?? "").includes("New installs: agents may not start yet"),
              );
              const rect = notice?.getBoundingClientRect();
              const cs = notice ? getComputedStyle(notice) : null;
              const [kind, text] = above.split(":");
              let anchor: Element | null = null;
              if (kind === "heading") {
                anchor = Array.from(document.querySelectorAll("h2, h3")).find((el) => (el.textContent ?? "").includes(text)) ?? null;
              } else if (kind === "code") {
                anchor = Array.from(document.querySelectorAll("pre")).find((el) => (el.textContent ?? "").includes(text)) ?? null;
              } else {
                anchor = document.querySelector('#main a.btn[href="/guides/install-boss-man"]');
              }
              const anchorRect = anchor?.getBoundingClientRect();
              return {
                overflow: document.documentElement.scrollWidth - window.innerWidth,
                notice: notice && rect && cs
                  ? {
                      text: notice.textContent ?? "",
                      left: rect.left,
                      right: rect.right,
                      top: rect.top,
                      bottom: rect.bottom,
                      width: rect.width,
                      height: rect.height,
                      drawn: rect.width > 0 && rect.height > 0 && cs.visibility !== "hidden" && cs.display !== "none",
                      color: cs.color,
                      background: cs.backgroundColor,
                    }
                  : null,
                anchor: anchorRect ? { top: anchorRect.top, bottom: anchorRect.bottom, height: anchorRect.height } : null,
              };
            }, target.above);
            expect(state.overflow, `${target.path} scrolls sideways at ${width}px`).toBeLessThanOrEqual(1);
            expect(state.notice, `${target.path}: the install fault notice was not found`).not.toBeNull();
            expect(state.notice!.drawn, `${target.path}: the notice is not drawn`).toBe(true);
            expect(state.notice!.left, `${target.path}: the notice starts off screen`).toBeGreaterThanOrEqual(-1);
            expect(state.notice!.right, `${target.path}: the notice runs off screen`).toBeLessThanOrEqual(width + 1);
            expect(state.notice!.text).toContain("0.1.0-beta.3 to beta.7");
            expect(state.notice!.text).toContain("built from source are not affected");
            expect(state.notice!.text).toContain("Claude Code isn't installed on this runner");
            expect(state.notice!.text).toContain("It isn't something you did");
            expect(state.notice!.text).toContain("If you haven't installed yet");
            expect(state.notice!.text).toContain("If you have already installed");
            // The notice text is dark on the light amber box, not the dark hero's light text.
            const rgb = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(state.notice!.color)?.slice(1).map(Number) ?? [];
            const luminance = rgb.length === 3 ? (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255 : 1;
            expect(luminance, `${target.path}: the notice text is too light on its amber box (${state.notice!.color})`).toBeLessThan(0.4);
            expect(state.anchor, `${target.path}: could not find the install action or command`).not.toBeNull();
            expect(
              state.notice!.bottom,
              `${target.path}: the notice is not above the install action at ${width}px (notice bottom ${state.notice!.bottom}, action top ${state.anchor!.top})`,
            ).toBeLessThanOrEqual(state.anchor!.top + 1);

            if (process.env.BOSSMAN_SCRATCH) {
              const shotsDir = path.join(process.env.BOSSMAN_SCRATCH, "shots");
              mkdirSync(shotsDir, { recursive: true });
              await page.evaluate(() => window.scrollTo(0, 0));
              const clip = await page.evaluate(() => {
                const notice = Array.from(document.querySelectorAll("aside.note")).find((el) =>
                  (el.textContent ?? "").includes("New installs: agents may not start yet"),
                );
                if (!notice) return null;
                const r = notice.getBoundingClientRect();
                const top = Math.max(0, r.top - 16);
                return { x: 0, y: top, width: window.innerWidth, height: Math.min(window.innerHeight, r.bottom + 16) - top };
              });
              if (!clip) throw new Error(`${target.path}: no notice for screenshot`);
              await (
                page as unknown as { screenshot: (opts: { path: string; clip: typeof clip }) => Promise<unknown> }
              ).screenshot({ path: path.join(shotsDir, `${target.name}-${engineName}-${width}.png`), clip });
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
