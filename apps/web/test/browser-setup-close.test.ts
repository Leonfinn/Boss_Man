// BOS-5015: closing web test browsers. Playwright's close() waits 30 s before force-killing a stalled browser, so
// vite.config.ts's old 30 s hookTimeout raced it and failed a merge check where all 4,393 tests had passed.
// Fake browsers keep these unit tests fast; no real engine is needed here.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import viteConfig from "../vite.config";
import { browserTestTimeout, CLOSE_HOOK_LIMIT_MS, CLOSE_LIMIT_MS, DETACHED_REAP_DELAYS_MS, patchPlaywright, wrapBrowserClose, type PlaywrightLike } from "./browser-setup";

const PLAYWRIGHT_FORCE_KILL_MS = 30_000;

describe("web browser close limits (BOS-5015)", () => {
  it("gives browser close room above Playwright's 30 s force-kill, and gives hookTimeout and browser testTimeout room above that", () => {
    expect(CLOSE_LIMIT_MS).toBeGreaterThan(PLAYWRIGHT_FORCE_KILL_MS);
    expect(DETACHED_REAP_DELAYS_MS.some((d) => d > PLAYWRIGHT_FORCE_KILL_MS && d < CLOSE_LIMIT_MS)).toBe(true);
    const hookTimeout = (viteConfig as { test?: { hookTimeout?: number } }).test?.hookTimeout;
    expect(hookTimeout).toBe(CLOSE_HOOK_LIMIT_MS);
    expect(hookTimeout).toBeGreaterThan(CLOSE_LIMIT_MS);
    expect(browserTestTimeout(true) - browserTestTimeout(false)).toBe(CLOSE_LIMIT_MS);
  });

  it("lets a slow browser close finish within the limit and logs slow closes to stderr", async () => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      const browser = wrapBrowserClose(
        { close: () => new Promise<void>((resolve) => setTimeout(resolve, 25)) },
        "Chromium",
        500,
        10,
      );
      await browser.close();
      expect(writes.some((line) => line.includes("browser-setup: Chromium took"))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("fails, naming the engine and browser close, for a browser that never closes", async () => {
    const browser = wrapBrowserClose({ close: () => new Promise<void>(() => {}) }, "Chromium", 50);
    await expect(browser.close()).rejects.toThrow("Chromium browser close did not finish within 0.05 s");
  });

  it("does not double-wrap a browser or swallow a real close error before the deadline", async () => {
    let calls = 0;
    const browser = wrapBrowserClose(
      wrapBrowserClose(
        {
          close: async () => {
            calls++;
            throw new Error("transport broken");
          },
        },
        "WebKit",
        500,
      ),
      "WebKit",
      500,
    );
    await expect(browser.close()).rejects.toThrow("transport broken");
    expect(calls).toBe(1);
  });

  it("patches chromium, webkit and firefox launches so every engine gets the named close limit without leaking Chromium flags to WebKit", async () => {
    const chromiumArgs: string[][] = [];
    const webkitArgs: unknown[] = [];
    const firefoxArgs: unknown[] = [];
    const pw: PlaywrightLike = {
      chromium: {
        launch: async (opts) => {
          chromiumArgs.push(opts?.args ?? []);
          return { close: () => new Promise<void>(() => {}) };
        },
      },
      webkit: {
        launch: async (...args) => {
          webkitArgs.push(...args);
          return { close: () => new Promise<void>(() => {}) };
        },
      },
      firefox: {
        launch: async (...args) => {
          firefoxArgs.push(...args);
          return { close: () => new Promise<void>(() => {}) };
        },
      },
    };
    patchPlaywright(pw, 50);
    // Idempotent when called again on the same playwright module.
    patchPlaywright(pw, 50);

    const c = await pw.chromium!.launch({});
    const w = await pw.webkit!.launch();
    const f = await pw.firefox!.launch();
    expect(chromiumArgs[0]).not.toContain("--disable-crashpad-for-testing");
    expect(pw.chromium!.__bossmanWarmed).toBe(true);
    expect(webkitArgs).toEqual([]);
    expect(firefoxArgs).toEqual([]);
    await expect(c.close()).rejects.toThrow("Chromium browser close did not finish within 0.05 s");
    await expect(w.close()).rejects.toThrow("WebKit browser close did not finish within 0.05 s");
    await expect(f.close()).rejects.toThrow("Firefox browser close did not finish within 0.05 s");
  });

  it("reaps a detached crashpad helper after Playwright's force-kill mark while still failing a genuinely stuck browser (BOS-5048)", async () => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      // Case 1: root Chromium is already gone; reaping the detached crashpad helper lets close() finish.
      let releaseClose!: () => void;
      const unblockable = wrapBrowserClose(
        { close: () => new Promise<void>((r) => { releaseClose = r; }) },
        "Chromium",
        500,
        10_000,
        (allowKill) => {
          if (allowKill) {
            releaseClose();
            return { rootAlive: false, killed: 1, detachedComms: ["chrome_crashpad"] };
          }
          return { rootAlive: false, killed: 0, detachedComms: [] };
        },
        [20],
      );
      await unblockable.close();
      expect(writes.some((line) => line.includes("killed 1 detached crashpad helper(s)"))).toBe(true);

      // Case 2: root Chromium is still alive; reaper kills nothing and close() still fails by name with diagnostics.
      const stuck = wrapBrowserClose(
        { close: () => new Promise<void>(() => {}) },
        "Chromium",
        60,
        10_000,
        () => ({ rootAlive: true, killed: 0, detachedComms: [] }),
        [20],
      );
      await expect(stuck.close()).rejects.toThrow("Chromium browser close did not finish within 0.06 s");
      expect(writes.some((line) => line.includes("rootAlive=true, detachedStdio=none"))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps __bossmanWarmed false when a candidate launch fails before a real browser starts (BOS-5048)", async () => {
    const pw: PlaywrightLike = {
      chromium: {
        launch: async (opts) => {
          if (opts?.executablePath === "/missing") throw new Error("Executable doesn't exist");
          return { close: async () => {} };
        },
      },
    };
    patchPlaywright(pw, 50);
    await expect(pw.chromium!.launch({ executablePath: "/missing" })).rejects.toThrow("Executable doesn't exist");
    expect(pw.chromium!.__bossmanWarmed).toBe(false);
    await pw.chromium!.launch({ executablePath: "/real" });
    expect(pw.chromium!.__bossmanWarmed).toBe(true);
  });

  it("no apps/web test file sets its own afterAll or afterEach timeout at or below 30 s", () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const shortHooks: string[] = [];
    for (const entry of readdirSync(testDir)) {
      if (!/\.test\.[jt]sx?$/.test(entry)) continue;
      const txt = readFileSync(path.join(testDir, entry), "utf8");
      for (const m of txt.matchAll(/\b(afterAll|afterEach)\s*\(/g)) {
        let i = m.index! + m[0].length;
        let depth = 1;
        let inStr: string | null = null;
        let esc = false;
        while (i < txt.length && depth > 0) {
          const c = txt[i++];
          if (esc) { esc = false; continue; }
          if (inStr) { if (c === "\\") esc = true; else if (c === inStr) inStr = null; continue; }
          if (c === "\"" || c === "'" || c === "`") inStr = c;
          else if (c === "(") depth++;
          else if (c === ")") depth--;
        }
        const call = txt.slice(m.index!, i);
        let d2 = 0;
        let inS2: string | null = null;
        let esc2 = false;
        const args: string[] = [];
        let start = m[0].length;
        for (let j = m[0].length; j < call.length - 1; j++) {
          const c = call[j];
          if (esc2) { esc2 = false; continue; }
          if (inS2) { if (c === "\\") esc2 = true; else if (c === inS2) inS2 = null; continue; }
          if (c === "\"" || c === "'" || c === "`") inS2 = c;
          else if (c === "(" || c === "{" || c === "[") d2++;
          else if (c === ")" || c === "}" || c === "]") d2--;
          else if (c === "," && d2 === 0) { args.push(call.slice(start, j).trim()); start = j + 1; }
        }
        const last = call.slice(start, -1).trim();
        if (last) args.push(last);
        if (args.length >= 2) {
          const raw = args[1]!.replace(/_/g, "");
          const n = Number(raw);
          if (!Number.isNaN(n) && n <= PLAYWRIGHT_FORCE_KILL_MS) {
            shortHooks.push(`${entry}: ${m[1]}(..., ${args[1]})`);
          }
        }
      }
    }
    expect(shortHooks).toEqual([]);
  });
});
