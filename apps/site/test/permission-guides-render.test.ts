import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect } from "vitest";
import {
  ADDRESS_OPEN_ALLOWS,
  ADDRESS_SSH_ALLOWS,
  ADDRESS_WHILE_GUARD_OPEN,
  ASK_FOR_ADDRESS,
  FENCE_OFF_CONSEQUENCE,
  GOOGLE_SIGNIN_COPY_READ,
  GUARD_OFF_LINE,
  KEY_ACCESS_LINE,
  NO_ROUTE_TO_HOST,
  TOOL_SERVER_PRIVATE_WARNING,
} from "../../../packages/shared/src/permission-words.mjs";
import { build } from "../scripts/build.mjs";
import { describeInBrowsers } from "./site-browser.js";

// BOS-4438: verify the updated public guide pages render and scroll cleanly in Chromium and WebKit at laptop and
// phone widths, with the shared permission-words sentences drawn on screen and no sideways overflow.
let tmp = "";
let out = "";
let server: Server | undefined;
let base = "";

const contentType = (file: string) =>
  ({ ".css": "text/css", ".js": "text/javascript", ".html": "text/html", ".xml": "application/xml", ".webp": "image/webp", ".png": "image/png", ".svg": "image/svg+xml", ".jpg": "image/jpeg" })[
    path.extname(file)
  ] ?? "application/octet-stream";

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "site-permission-guides-"));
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

const targets = [
  {
    name: "permissions",
    path: "/guides/permissions.html",
    anchorText: ADDRESS_OPEN_ALLOWS,
    mustContain: [FENCE_OFF_CONSEQUENCE, ADDRESS_OPEN_ALLOWS, ADDRESS_SSH_ALLOWS, KEY_ACCESS_LINE, NO_ROUTE_TO_HOST, ASK_FOR_ADDRESS],
    shot: true,
  },
  {
    name: "what-keeps-agents-fenced-in",
    path: "/guides/what-keeps-agents-fenced-in.html",
    anchorText: ADDRESS_OPEN_ALLOWS,
    mustContain: [FENCE_OFF_CONSEQUENCE, ADDRESS_OPEN_ALLOWS, ADDRESS_WHILE_GUARD_OPEN, GUARD_OFF_LINE, KEY_ACCESS_LINE],
    shot: true,
  },
  {
    name: "add-ons",
    path: "/guides/add-ons.html",
    anchorText: TOOL_SERVER_PRIVATE_WARNING,
    mustContain: [TOOL_SERVER_PRIVATE_WARNING],
    shot: false,
  },
  {
    name: "agents-and-models",
    path: "/guides/agents-and-models.html",
    anchorText: GOOGLE_SIGNIN_COPY_READ,
    mustContain: [GOOGLE_SIGNIN_COPY_READ],
    shot: false,
  },
  {
    name: "glossary",
    path: "/guides/glossary.html",
    anchorText: "A limit on what an agent's commands can touch",
    mustContain: ["A limit on what an agent's commands can touch"],
    shot: false,
  },
] as const;

describeInBrowsers("BOS-4438: updated guide pages render and scroll cleanly", (browserTest) => {
  for (const [size, width, height] of [
    ["laptop", 1440, 900],
    ["phone", 390, 844],
  ] as const) {
    browserTest(
      `${width}px (${size}): shared permission sentences render in view with no sideways scroll`,
      async (browser, engineName) => {
        const page = await browser.newPage({ viewport: { width, height } });
        try {
          for (const target of targets) {
            await page.goto(`${base}${target.path}`, { waitUntil: "load" });
            const state = await page.evaluate((needle: string) => {
              const main = document.querySelector("#main") ?? document.body;
              const match = Array.from(main.querySelectorAll("p, li")).find((el) => (el.textContent ?? "").includes(needle));
              if (match) match.scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior });
              const rect = match?.getBoundingClientRect();
              const cs = match ? getComputedStyle(match) : null;
              return {
                text: main.textContent ?? "",
                overflow: document.documentElement.scrollWidth - window.innerWidth,
                scrollY: window.scrollY,
                scrollable: document.documentElement.scrollHeight > window.innerHeight,
                block: match && rect && cs
                  ? {
                      left: rect.left,
                      right: rect.right,
                      width: rect.width,
                      height: rect.height,
                      drawn: rect.width > 0 && rect.height > 0 && cs.visibility !== "hidden" && cs.display !== "none",
                    }
                  : null,
              };
            }, target.anchorText);

            expect(state.overflow, `${target.path} scrolls sideways at ${width}px`).toBeLessThanOrEqual(1);
            for (const line of target.mustContain) {
              expect(state.text, `${target.path} is missing shared line`).toContain(line);
            }
            expect(state.block, `${target.path}: could not find target block`).not.toBeNull();
            expect(state.block!.drawn, `${target.path}: target block is not drawn`).toBe(true);
            expect(state.block!.left, `${target.path}: target block starts off screen`).toBeGreaterThanOrEqual(-1);
            expect(state.block!.right, `${target.path}: target block overflows right edge`).toBeLessThanOrEqual(width + 1);
            if (state.scrollable && target.name !== "glossary") {
              expect(state.scrollY, `${target.path} did not scroll to the changed section`).toBeGreaterThan(0);
            }

            if (target.shot && process.env.BOSSMAN_SCRATCH) {
              const shotsDir = path.join(process.env.BOSSMAN_SCRATCH, "bos4438-site-shots");
              mkdirSync(shotsDir, { recursive: true });
              await (page as unknown as { screenshot: (opts: { path: string }) => Promise<unknown> }).screenshot({
                path: path.join(shotsDir, `${target.name}-${engineName}-${width}.png`),
              });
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
