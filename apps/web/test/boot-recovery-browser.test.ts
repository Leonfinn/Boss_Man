// @vitest-environment node
// BOS-4808: boot.js recovers when the entry script or stylesheet fails to load while #root is still empty
// (HTML fetched just before a swap, hashed asset just after), without violating the strict CSP or fast-looping.
// Runs in Chromium and in WebKit where installed.
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { testMs, waitMs } from "./load-scaled-wait";
import { API, launch, startVite, stubApi, type Browser } from "./real-page";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BOOT_JS = readFileSync(path.join(WEB_ROOT, "public/boot.js"), "utf8");
const STRICT_CSP =
  "default-src 'self'; img-src 'self' data:; font-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";

const chromium = await launch();
const webkit = await launch({ engine: "webkit" });
const vite = chromium ? await startVite() : null;

afterAll(async () => {
  await chromium?.close();
  await webkit?.close();
  await vite?.close();
});

async function startFixtureServer(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (srv.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections();
        srv.close(() => resolve());
      }),
  };
}

describe("boot.js HTML wiring and storage isolation (BOS-4808)", () => {
  it("index.html, portal.html and confirm.html each load /boot.js before their module entry script", () => {
    for (const name of ["index.html", "portal.html", "confirm.html"]) {
      const html = readFileSync(path.join(WEB_ROOT, name), "utf8");
      const bootAt = html.indexOf('<script src="/boot.js"></script>');
      const entryAt = html.indexOf('<script type="module"');
      expect(bootAt, `${name} must include <script src="/boot.js"></script>`).toBeGreaterThan(-1);
      expect(entryAt, `${name} must include its module entry script`).toBeGreaterThan(bootAt);
    }
  });

  it("uses its own sessionStorage key, separate from lazy-page.tsx", () => {
    const lazy = readFileSync(path.join(WEB_ROOT, "src/lazy-page.tsx"), "utf8");
    const lazyKey = /const RELOADED\s*=\s*"([^"]+)"/.exec(lazy)?.[1];
    const bootKey = /var KEY\s*=\s*"([^"]+)"/.exec(BOOT_JS)?.[1];
    expect(lazyKey).toBeTruthy();
    expect(bootKey).toBeTruthy();
    expect(bootKey).not.toBe(lazyKey);
  });
});

const engines: Array<["chromium" | "webkit", Browser]> = [
  ...(chromium ? ([["chromium", chromium]] as Array<["chromium" | "webkit", Browser]>) : []),
  ...(webkit ? ([["webkit", webkit]] as Array<["chromium" | "webkit", Browser]>) : []),
];

describe.skipIf(engines.length === 0)("boot.js real-browser recovery under strict CSP (BOS-4808)", () => {
  for (const [engine, browser] of engines) {
    it(`${engine}: missing script and stylesheet once recovers with one reload and zero CSP violations`, async () => {
      let htmlHits = 0;
      const srv = await startFixtureServer((req, res) => {
        res.setHeader("content-security-policy", STRICT_CSP);
        if (req.url === "/boot.js") {
          res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-cache" });
          res.end(BOOT_JS);
          return;
        }
        if (req.url === "/" || req.url === "/index.html") {
          htmlHits++;
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
          if (htmlHits === 1) {
            // Simulate HTML from old version whose hashed CSS and JS 404 on the new server.
            res.end(
              '<!doctype html><html><head><script src="/boot.js"></script><link rel="stylesheet" href="/assets/main-old.css"><script type="module" src="/assets/main-old.js"></script></head><body><div id="root"></div></body></html>',
            );
          } else {
            res.end(
              '<!doctype html><html><head><script src="/boot.js"></script><link rel="stylesheet" href="/assets/main-new.css"><script type="module" src="/assets/main-new.js"></script></head><body><div id="root"></div></body></html>',
            );
          }
          return;
        }
        if (req.url === "/assets/main-new.css") {
          res.writeHead(200, { "content-type": "text/css; charset=utf-8" });
          res.end("body { margin: 0; }");
          return;
        }
        if (req.url === "/assets/main-new.js") {
          res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
          res.end('document.getElementById("root").textContent = "App mounted on new version";');
          return;
        }
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not found");
      });

      const page = await browser.newPage();
      const cspViolations: string[] = [];
      page.on("console", (msg: { text: () => string }) => {
        if (/content security policy/i.test(msg.text())) cspViolations.push(msg.text());
      });
      try {
        await page.goto(`${srv.url}/`, { waitUntil: "domcontentloaded", timeout: waitMs() });
        await page.waitForFunction(() => document.getElementById("root")?.textContent === "App mounted on new version", undefined, { timeout: waitMs() });
        expect(htmlHits).toBe(2);
        expect(cspViolations).toEqual([]);
      } finally {
        await page.close();
        await srv.close();
      }
    }, testMs(60_000));

    it(`${engine}: missing script every time reloads once, shows the retry message, and waits 15 s before retrying`, async () => {
      let htmlHits = 0;
      const srv = await startFixtureServer((req, res) => {
        res.setHeader("content-security-policy", STRICT_CSP);
        if (req.url === "/boot.js") {
          res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-cache" });
          res.end(BOOT_JS);
          return;
        }
        if (req.url === "/" || req.url === "/index.html") {
          htmlHits++;
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
          res.end(
            '<!doctype html><html><head><script src="/boot.js"></script><script type="module" src="/assets/main-missing.js"></script></head><body><div id="root"></div></body></html>',
          );
          return;
        }
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not found");
      });

      const page = await browser.newPage();
      const cspViolations: string[] = [];
      page.on("console", (msg: { text: () => string }) => {
        if (/content security policy/i.test(msg.text())) cspViolations.push(msg.text());
      });
      // Capture every setTimeout delay and callback without auto-firing, so assertions never race a reload
      // on a slow CPU and any fast retry loop is caught directly via the recorded delays.
      await page.addInitScript(() => {
        const orig = window.setTimeout.bind(window);
        const delays: number[] = [];
        const callbacks: Array<() => void> = [];
        (window as unknown as { __bootRetry: { delays: number[]; callbacks: Array<() => void>; trigger: () => void } }).__bootRetry = {
          delays,
          callbacks,
          trigger: () => {
            const cb = callbacks.shift();
            if (cb) orig(cb, 0);
          },
        };
        window.setTimeout = ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
          if (typeof fn === "function") {
            delays.push(ms ?? 0);
            callbacks.push(() => fn(...rest));
            return callbacks.length;
          }
          return orig(fn, ms, ...rest);
        }) as typeof window.setTimeout;
      });
      try {
        await page.goto(`${srv.url}/`, { waitUntil: "domcontentloaded", timeout: waitMs() });
        await page.waitForFunction(
          () =>
            document.querySelector('#root p[role="alert"]') !== null &&
            (((window as unknown as { __bootRetry?: { callbacks: unknown[] } }).__bootRetry?.callbacks.length ?? 0) > 0),
          undefined,
          { timeout: waitMs() },
        );
        expect(htmlHits).toBe(2);
        const text = (await page.textContent('#root p[role="alert"]'))?.trim();
        expect(text).toBe("This page could not load. Trying again in 15 seconds.");
        const delays = await page.evaluate(() => (window as unknown as { __bootRetry: { delays: number[] } }).__bootRetry.delays);
        expect(delays).toEqual([15000]);
        // Trigger the captured 15 s retry callback once and verify a 3rd page load fires, shows the alert again,
        // and schedules another 15 s retry without ever fast-looping.
        await Promise.all([
          page.waitForEvent("domcontentloaded", { timeout: waitMs() }),
          page.evaluate(() => (window as unknown as { __bootRetry: { trigger: () => void } }).__bootRetry.trigger()),
        ]);
        await page.waitForFunction(
          () =>
            document.querySelector('#root p[role="alert"]') !== null &&
            (((window as unknown as { __bootRetry?: { callbacks: unknown[] } }).__bootRetry?.callbacks.length ?? 0) > 0),
          undefined,
          { timeout: waitMs() },
        );
        expect(htmlHits).toBe(3);
        const retryDelays = await page.evaluate(() => (window as unknown as { __bootRetry: { delays: number[] } }).__bootRetry.delays);
        expect(retryDelays).toEqual([15000]);
        expect(cspViolations).toEqual([]);
      } finally {
        await page.close();
        await srv.close();
      }
    }, testMs(60_000));
  }
});

describe.skipIf(!chromium || !vite)("boot.js on the real Vite app (BOS-4808)", () => {
  it("recovers the real Boss Man page when /src/main.tsx fails once", async () => {
    const page = await chromium!.newPage({ viewport: { width: 1280, height: 800 } });
    await stubApi(page, API);
    let mainRequests = 0;
    await page.route("**/src/main.tsx*", (route: any) => {
      mainRequests++;
      if (mainRequests === 1) return route.fulfill({ status: 404, contentType: "text/plain", body: "Not found" });
      return route.continue();
    });
    try {
      await page.goto(`${vite!.resolvedUrls.local[0]}#board/p1`, { waitUntil: "domcontentloaded", timeout: waitMs() });
      await page.waitForSelector(".board-scroll .ticket h3", { timeout: waitMs() });
      expect(mainRequests).toBe(2);
    } finally {
      await page.close();
    }
  }, testMs(60_000));
});
