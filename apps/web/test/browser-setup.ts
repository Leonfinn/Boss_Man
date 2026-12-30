// Shared browser start for every web test that drives Chromium (BOS-1784, the class behind BOS-1708 and BOS-1725).
//
// Why: 25 test files each launched their own Chromium inside the test body, so the browser's start was paid out of
// the test's own 60 s budget. On a GitHub runner (4 vCPUs, many test files starting browsers at once, a cold disk
// cache on the first start) the start alone could use most of that budget, and whichever test started its browser
// first (status-tags-feed-render, wrap-up-layout) timed out with a message that said nothing about the browser.
//
// What this does, for a test file that mentions playwright (nothing happens for jsdom-only files):
//  1. Wraps playwright's `chromium.launch`, `webkit.launch` and `firefox.launch` once per process (at setup load time,
//     before top-level `launch()` calls in test files run): Chromium gets its launch deadline (LAUNCH_DEADLINE_MS,
//     separate from the test timeout), retries (a missing executable is not retried: the tests step to the next
//     candidate), Docker/busy-host flags and slow-start logging; every launched browser's `close()` is bounded by
//     CLOSE_LIMIT_MS (45 s, above Playwright's own 30 s force-kill, BOS-5015) so a stalled exit can finish while a
//     hung close fails with a message naming the browser close, before vite.config.ts's hookTimeout.
//  2. Starts and closes one browser in a beforeAll with its own long hook timeout, so the cold start (the slow one)
//     is paid there and not inside a test body. Later starts in the same file reuse the warm binary.
//
// What the limits still catch: a launch that hangs fails after LAUNCH_DEADLINE_MS per attempt with "browser launch",
// not as a bare 60 s test timeout; the tests' own 60 s still catches a page that never draws.
//
// BOSSMAN_TEST_SLOW_FIRST_LAUNCH_MS (a test of this file, never set in CI) delays the first launch in the process by
// that many ms, and BOSSMAN_TEST_NO_WARM_UP skips the warm-up, to show a slow cold start fails the old way and passes
// with the warm-up.
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { beforeAll, expect, vi } from "vitest";
import { testMs } from "./load-scaled-wait";

export const LAUNCH_DEADLINE_MS = 45_000;
export const LAUNCH_ATTEMPTS = 3;
const WARM_UP_HOOK_MS = LAUNCH_DEADLINE_MS * LAUNCH_ATTEMPTS + 15_000;
const SLOW_LOG_MS = 8_000;
// Playwright's close() waits 30 s (DEFAULT_PLAYWRIGHT_TIMEOUT) before force-killing a stalled browser (BOS-5015).
// Keep each browser's close limit above 30 s and below vite.config.ts's hookTimeout (CLOSE_HOOK_LIMIT_MS), so a
// browser that stalls on exit is force-killed cleanly while one that never closes fails with a named error.
export const CLOSE_LIMIT_MS = 45_000;
export const CLOSE_HOOK_LIMIT_MS = 90_000;
const SLOW_CLOSE_LOG_MS = 10_000;
// Intervals inside CLOSE_LIMIT_MS to check for a detached `chrome_crashpad` helper holding our browser's private
// stdout/stderr socketpair open AFTER every Chromium process in `rootPid`'s process group has already exited:
// 10 s and 20 s catch a crashpad stall after a normal Chromium exit; 35 s and 40 s catch one after Playwright's
// 30 s `process.kill(-rootPid, "SIGKILL")` (BOS-5048).
export const DETACHED_REAP_DELAYS_MS = [10_000, 20_000, 35_000, 40_000] as const;

export type ClosableBrowser = { close: () => Promise<void> };
type Launch = (opts?: { executablePath?: string; args?: string[]; timeout?: number }) => Promise<ClosableBrowser>;
type BrowserLauncher = { launch: Launch; __bossmanPatched?: boolean; __bossmanLaunches?: number; __bossmanWarmed?: boolean };
export type PlaywrightLike = {
  chromium?: BrowserLauncher;
  webkit?: BrowserLauncher;
  firefox?: BrowserLauncher;
};
export type ChromiumProcHandle = { rootPid: number; stdioInodes: Set<string> };
export type DetachedCheckResult = { rootAlive: boolean; killed: number; detachedComms: string[] };

const say = (msg: string) => process.stderr.write(`browser-setup: ${msg}\n`);

function readProcStat(pid: number): { comm: string; state: string; ppid: number; pgrp: number } | null {
  try {
    const m = readFileSync(`/proc/${pid}/stat`, "utf8").match(/^\d+ \(([^)]+)\) (\S) (\d+) (\d+)/);
    return m ? { comm: m[1]!, state: m[2]!, ppid: Number(m[3]), pgrp: Number(m[4]) } : null;
  } catch {
    return null;
  }
}

function listDirectChromiumChildren(parentPid: number): Set<number> {
  const pids = new Set<number>();
  if (process.platform !== "linux") return pids;
  try {
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      const pid = Number(d);
      const st = readProcStat(pid);
      if (st && st.ppid === parentPid && /chrom/i.test(st.comm)) pids.add(pid);
    }
  } catch {
    /* /proc unavailable */
  }
  return pids;
}

function captureChromiumHandle(beforePids: Set<number>, parentPid = process.pid): ChromiumProcHandle | null {
  if (process.platform !== "linux") return null;
  const added = [...listDirectChromiumChildren(parentPid)].filter((pid) => !beforePids.has(pid));
  // Never guess if concurrent launches spawned more than one direct Chromium child at once.
  if (added.length !== 1) return null;
  const rootPid = added[0]!;
  const stdioInodes = new Set<string>();
  for (const fd of ["1", "2"]) {
    try {
      const target = readlinkSync(`/proc/${rootPid}/fd/${fd}`);
      if (target.startsWith("socket:") || target.startsWith("pipe:")) stdioInodes.add(target);
    } catch {
      /* fd closed or unreadable */
    }
  }
  return stdioInodes.size > 0 ? { rootPid, stdioInodes } : null;
}

/**
 * Linux defense-in-depth (BOS-5048): Playwright's `launchProcess` awaits `spawnedProcess.once("close")` (EOF on all
 * stdio FDs), while its 30 s force-kill sends `SIGKILL` to `-rootPid` (Chromium's process group). Any detached
 * `chrome_crashpad_handler` (ppid=1, separate PGID/SID) that inherited our browser's private stdout/stderr socketpair
 * survives `-rootPid` SIGKILL and wedges `browser.close()` forever even after Chromium is dead and reaped.
 *
 * Strictly scoped: matches ONLY processes holding `handle.stdioInodes` (kernel-unique socket/pipe inodes created for
 * this child), never reads any command line, and kills ONLY `crashpad` helpers outside `rootPid`'s PGID after
 * `rootPid` itself is confirmed gone (dead or zombie).
 */
export function reapDetachedCrashpad(handle: ChromiumProcHandle, allowKill = true): DetachedCheckResult {
  if (process.platform !== "linux" || handle.stdioInodes.size === 0) {
    return { rootAlive: false, killed: 0, detachedComms: [] };
  }
  const rootStat = readProcStat(handle.rootPid);
  let rootAlive = !!rootStat && rootStat.state !== "Z";
  const detached: Array<{ pid: number; comm: string }> = [];
  try {
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      const pid = Number(d);
      if (pid === process.pid || pid === handle.rootPid) continue;
      const st = readProcStat(pid);
      if (!st) continue;
      // Treat any live Chromium child still inside rootPid's process group as the browser still shutting down.
      if (st.pgrp === handle.rootPid) {
        if (st.state !== "Z") rootAlive = true;
        continue;
      }
      let sharesStdio = false;
      try {
        for (const fd of readdirSync(`/proc/${pid}/fd`)) {
          try {
            if (handle.stdioInodes.has(readlinkSync(`/proc/${pid}/fd/${fd}`))) {
              sharesStdio = true;
              break;
            }
          } catch {
            /* fd gone */
          }
        }
      } catch {
        continue;
      }
      if (sharesStdio) detached.push({ pid, comm: st.comm });
    }
  } catch {
    /* /proc unreadable */
  }
  let killed = 0;
  if (allowKill && !rootAlive) {
    for (const proc of detached) {
      if (!/crashpad/i.test(proc.comm)) continue;
      try {
        process.kill(proc.pid, "SIGKILL");
        killed++;
      } catch {
        /* already exited */
      }
    }
  }
  return { rootAlive, killed, detachedComms: detached.map((p) => p.comm) };
}

/** Wraps `browser.close()` so a browser that never closes fails naming the engine and close before hookTimeout fires. */
export function wrapBrowserClose<B extends ClosableBrowser>(
  browser: B,
  engineLabel = "Browser",
  limitMs = CLOSE_LIMIT_MS,
  slowLogMs = SLOW_CLOSE_LOG_MS,
  checkDetached?: (allowKill: boolean) => DetachedCheckResult,
  reapDelaysMs: readonly number[] = DETACHED_REAP_DELAYS_MS,
): B {
  const b = browser as B & { __bossmanClosePatched?: boolean };
  if (b.__bossmanClosePatched) return browser;
  b.__bossmanClosePatched = true;
  const originalClose = browser.close.bind(browser);
  browser.close = async () => {
    const from = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reapTimers: ReturnType<typeof setTimeout>[] = [];
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (checkDetached) {
          const d = checkDetached(false);
          say(`${engineLabel} close timed out after ${limitMs / 1000} s (rootAlive=${d.rootAlive}, detachedStdio=${d.detachedComms.length ? d.detachedComms.join(",") : "none"})`);
        }
        reject(new Error(`${engineLabel} browser close did not finish within ${limitMs / 1000} s`));
      }, limitMs);
    });
    if (checkDetached) {
      for (const delay of reapDelaysMs) {
        if (delay <= 0 || delay >= limitMs) continue;
        reapTimers.push(
          setTimeout(() => {
            const d = checkDetached(true);
            if (d.killed > 0) {
              say(`${engineLabel} process group had already exited; killed ${d.killed} detached crashpad helper(s) holding stdio open`);
            }
          }, delay),
        );
      }
    }
    const closing = originalClose();
    // If `late` wins the race, keep a later rejection from `originalClose()` from becoming an unhandled rejection.
    closing.catch(() => {});
    try {
      await Promise.race([closing, late]);
    } finally {
      clearTimeout(timer);
      for (const t of reapTimers) clearTimeout(t);
    }
    const took = Date.now() - from;
    // Not console.warn: Vitest drops it from a file's afterAll.
    if (took > slowLogMs) say(`${engineLabel} took ${Math.round(took / 1000)} s to close`);
  };
  return browser;
}

function patchChromiumLauncher(chromium: BrowserLauncher, closeLimitMs = CLOSE_LIMIT_MS): BrowserLauncher {
  if (chromium.__bossmanPatched) return chromium;
  chromium.__bossmanPatched = true;
  chromium.__bossmanLaunches = 0;
  chromium.__bossmanWarmed = false;
  const original = chromium.launch.bind(chromium);
  chromium.launch = async (opts = {}) => {
    const slowFirst = Number(process.env.BOSSMAN_TEST_SLOW_FIRST_LAUNCH_MS ?? 0);
    const first = (chromium.__bossmanLaunches = (chromium.__bossmanLaunches ?? 0) + 1) === 1;
    // Note: `--disable-crashpad-for-testing` is intentionally NOT passed here because on Chromium 156+ Linux it breaks
    // the NetworkService utility process (`page.goto` fails with `net::ERR_ABORTED`). Instead, `reapDetachedCrashpad`
    // reaps any detached `chrome_crashpad` daemon holding our browser's private stdio sockets after Chromium exits.
    const args = [...new Set(["--no-sandbox", "--disable-dev-shm-usage", "--disable-crash-reporter", `--crash-dumps-dir=${tmpdir()}`, ...(opts.args ?? [])])];
    for (let attempt = 1; ; attempt++) {
      const t0 = Date.now();
      try {
        if (first && attempt === 1 && slowFirst > 0) await new Promise((r) => setTimeout(r, slowFirst));
        const beforePids = listDirectChromiumChildren(process.pid);
        const browser = await original({ ...opts, args, timeout: opts.timeout ?? LAUNCH_DEADLINE_MS });
        chromium.__bossmanWarmed = true;
        const took = Date.now() - t0;
        if (took >= SLOW_LOG_MS) say(`chromium launch took ${(took / 1000).toFixed(1)} s (try ${attempt}, launch ${chromium.__bossmanLaunches})`);
        const handle = captureChromiumHandle(beforePids);
        return wrapBrowserClose(
          browser,
          "Chromium",
          closeLimitMs,
          SLOW_CLOSE_LOG_MS,
          handle ? (allowKill) => reapDetachedCrashpad(handle, allowKill) : undefined,
        );
      } catch (e) {
        // A path that is not there never works later: let the caller try the next candidate.
        if (attempt >= LAUNCH_ATTEMPTS || /doesn't exist|Executable/i.test(String((e as Error)?.message))) throw e;
        say(`chromium launch failed after ${((Date.now() - t0) / 1000).toFixed(1)} s (try ${attempt}): ${String((e as Error)?.message).split("\n")[0]?.slice(0, 200)}`);
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  };
  return chromium;
}

function patchPlainLauncher(launcher: BrowserLauncher, engineLabel: string, closeLimitMs = CLOSE_LIMIT_MS): BrowserLauncher {
  if (launcher.__bossmanPatched) return launcher;
  launcher.__bossmanPatched = true;
  const original = launcher.launch.bind(launcher);
  // WebKit refuses unknown Chromium flags, so pass launch options through unchanged and only wrap browser.close().
  launcher.launch = async (...args: Parameters<Launch>) => {
    const browser = await original(...args);
    return wrapBrowserClose(browser, engineLabel, closeLimitMs);
  };
  return launcher;
}

export function patchPlaywright(pwOverride?: PlaywrightLike, closeLimitMs = CLOSE_LIMIT_MS): PlaywrightLike | null {
  let pw = pwOverride;
  if (!pw) {
    try {
      pw = createRequire(import.meta.url)("playwright") as PlaywrightLike;
    } catch {
      return null;
    }
  }
  if (pw.chromium) patchChromiumLauncher(pw.chromium, closeLimitMs);
  if (pw.webkit) patchPlainLauncher(pw.webkit, "WebKit", closeLimitMs);
  if (pw.firefox) patchPlainLauncher(pw.firefox, "Firefox", closeLimitMs);
  return pw;
}

export function patchedChromium(): BrowserLauncher | null {
  return patchPlaywright()?.chromium ?? null;
}

// Only files that drive a browser pay to load playwright and warm it up.
const wantsBrowser = (file: string | undefined) => {
  if (!file || /browser-setup/.test(file)) return false;
  try {
    const text = readFileSync(file, "utf8");
    return /playwright/.test(text) || /from ["']\.\/real-page(?:\.[jt]s)?["']/.test(text);
  } catch {
    return false;
  }
};

export function browserTestTimeout(isBrowser: boolean): number {
  return testMs(30_000) + (isBrowser ? CLOSE_LIMIT_MS : 0);
}

// BOS-3508: the default test timeout (30 s in vite.config.ts) grows with the machine's load, so a load-scaled wait
// (waitMs) is never cut short by vitest's own limit. Browser test files also add CLOSE_LIMIT_MS (BOS-5015) so a
// browser closed inside a test body can outlast Playwright's 30 s force-kill and still fail with browser-setup's
// named 45 s close error before Vitest's bare test timeout fires.
const browserFile = wantsBrowser(expect.getState().testPath);
vi.setConfig({ testTimeout: browserTestTimeout(browserFile) });

// Patch playwright before Vitest imports the test file: most web browser tests call `launch()` at module top level,
// before any `beforeAll` hook runs (BOS-5015).
if (browserFile) {
  patchPlaywright();
}

// One shared default wait for every findBy* and waitFor (BOS-2298). Testing Library's own default is 1 s, and 1,060
// calls in 140 test files used it; GitHub's runners are 2.5 to 5 times slower than a dev machine, so a screen that
// draws in 300 ms here could miss 1 s there (BOS-2168, BOS-2234). A passing test is no slower: these calls return as
// soon as the thing shows up, the limit is only the longest they will wait. 5 s is 5 times the old default, and still
// well under the 30 s test timeout, so a screen that never draws still fails with Testing Library's message
// (what was missing and the page's HTML), not a bare timeout. A call that passes its own `timeout` keeps it.
export const ASYNC_UTIL_TIMEOUT_MS = 5_000;
try {
  const { configure } = await import("@testing-library/react");
  configure({ asyncUtilTimeout: ASYNC_UTIL_TIMEOUT_MS });
} catch {
  /* a file that doesn't use Testing Library needs no wait */
}

beforeAll(async () => {
  const file = expect.getState().testPath;
  if (!wantsBrowser(file)) return;
  const chromium = patchedChromium();
  if (!chromium) return;
  // Test knob for the slow-start proof only: the old behaviour (the cold start lands inside the first test).
  if (process.env.BOSSMAN_TEST_NO_WARM_UP) return;
  // BOS-5048: most web browser test files (234 of 258) already launch Chromium at module top level before beforeAll
  // runs. Skip the redundant throwaway launch+close when a browser has already launched in this process.
  if (chromium.__bossmanWarmed) return;
  // Same candidates the tests try, first one that starts wins; none starting is the tests' own business (skip or fail there).
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    let browser: ClosableBrowser | undefined;
    try {
      browser = await chromium.launch(executablePath ? { executablePath } : {});
    } catch {
      /* next candidate */
      continue;
    }
    try {
      await browser.close();
    } catch {
      /* warm-up already started the binary; don't retry other candidates on a close fault */
    }
    return;
  }
}, WARM_UP_HOOK_MS);
