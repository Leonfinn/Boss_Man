// The shared site browser harness (BOS-4146). Before this each site browser test launched its own Chromium, so a page
// that draws wrongly only in Safari's engine (WebKit) passed. Every site browser test now runs each case in both
// Chromium and WebKit through `describeInBrowsers`, launching each engine once per file.
//
// The engines are Playwright's own. This machine's Chromium is tried first, as before, because the runner image and
// GitHub's runner ship one; Playwright's WebKit is its own build, pinned with the playwright package. A missing browser
// skips on a developer's machine (and on GitHub's "check" job before this branch's ci.yml is on main) and fails at the
// merge gate, when BOSSMAN_REQUIRE_BROWSER is set, or (GitHub's "check" job after this merge) when
// BOSSMAN_REQUIRE_SITE_BROWSER is set, so a green gate run always drove a real page.
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";

export type Box = { x: number; y: number; width: number; height: number };
export type Page = {
  goto: (url: string, opts?: { waitUntil?: "load" }) => Promise<unknown>;
  evaluate: <T, A = undefined>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  waitForFunction: <T>(fn: () => T, arg?: unknown, opts?: { timeout?: number }) => Promise<unknown>;
  keyboard: { press: (key: string) => Promise<void> };
  viewportSize: () => { width: number; height: number } | null;
  emulateMedia: (opts: { forcedColors?: "active" | "none"; reducedMotion?: "reduce" | "no-preference" }) => Promise<void>;
  addInitScript: (opts: { content: string }) => Promise<unknown>;
  close: () => Promise<void>;
};
export type Context = {
  newPage: () => Promise<Page>;
  close: () => Promise<void>;
};
export type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number } }) => Promise<Page>;
  newContext: (opts?: { reducedMotion?: "reduce" | "no-preference"; viewport?: { width: number; height: number } }) => Promise<Context>;
  close: () => Promise<void>;
};

// Chromium wants these (the runner's /dev/shm is small, and its crashpad handler dies in the fenced check job without a
// crash folder it can use, BOS-3068). WebKit does NOT ignore flags it does not know: it refuses to start with "Cannot
// parse arguments: Unknown option --no-sandbox" (the first run of this helper proved it), so these go to Chromium only.
const CHROMIUM_ARGS = ["--no-sandbox", "--disable-dev-shm-usage", "--disable-crash-reporter", `--crash-dumps-dir=${tmpdir()}`, "--disable-gpu"];
// This machine's own Chromium first (an explicit path skips Playwright's version check), then Playwright's own, which
// only its registry knows where to find. WebKit has no system build Playwright can drive, so only its own is tried.
const CHROMIUM_PATHS: (string | undefined)[] = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined];

// A missing browser: skip on a developer's machine, but never at the merge gate or when BOSSMAN_REQUIRE_BROWSER is
// set, so a green gate run always measured the pages.
//
// `CI` on its own is NOT strict (BOS-4146). GitHub's own "check" job before review runs the checkouts' workflows from
// main (BOS-2300), so a branch's ci.yml that installs WebKit has not run yet; on main that job ships Chromium only, and
// requiring WebKit there failed every branch that touched the site tests. The merge gate runs on the runner image, which
// has WebKit at /ms-playwright, so it carries BOSSMAN_MERGE_CHECK and stays strict. Once this branch's ci.yml is on main,
// its step that installs both engines exports BOSSMAN_REQUIRE_SITE_BROWSER, so the WebKit cases run there too (and fail,
// not skip, if a launch breaks). It is site-specific because apps/web's tests also read BOSSMAN_REQUIRE_BROWSER, before
// its build, and would then fail on a missing apps/web/dist in the same check job (BOS-4146 round 2).
export function isStrict(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.BOSSMAN_MERGE_CHECK || env.BOSSMAN_REQUIRE_BROWSER || env.BOSSMAN_REQUIRE_SITE_BROWSER);
}
export const strict = isStrict(process.env);

type Launcher = { launch: (opts?: { executablePath?: string; args?: string[] }) => Promise<Browser> };

function engine(name: "chromium" | "webkit"): Launcher | null {
  try {
    return (createRequire(import.meta.url)("playwright") as Record<string, Launcher>)[name];
  } catch {
    try {
      return (createRequire(path.join(process.cwd(), "package.json"))("playwright") as Record<string, Launcher>)[name];
    } catch {
      return null;
    }
  }
}

export type Engine = { name: "chromium" | "webkit"; browser: Browser | null; reason: string };

async function launchOne(name: "chromium" | "webkit"): Promise<Engine> {
  const launcher = engine(name);
  if (!launcher) return { name, browser: null, reason: "the playwright module is not installed (the site package has it; a check runner image may need it from the global install)" };
  let reason = "";
  for (const executablePath of name === "chromium" ? CHROMIUM_PATHS : [undefined]) {
    try {
      // Chromium needs CHROMIUM_ARGS whether it is this machine's build (an explicit path) or Playwright's own, so the
      // fallback (no executablePath) must keep them too; WebKit takes no flags at all.
      const browser = await launcher.launch(name === "chromium" ? (executablePath ? { executablePath, args: CHROMIUM_ARGS } : { args: CHROMIUM_ARGS }) : undefined);
      return { name, browser, reason: "" };
    } catch (error) {
      reason = `no ${name === "webkit" ? "WebKit" : "Chromium"} could be started (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`;
    }
  }
  return { name, browser: null, reason };
}

// One launch per engine, shared by every `describeInBrowsers` in the file that imports this. A case that never asks for
// a page costs one browser start per engine. The browsers close when the file's tests end.
const engines = new Map<string, Promise<Engine>>();
function engineOnce(name: "chromium" | "webkit"): Promise<Engine> {
  let started = engines.get(name);
  if (!started) {
    started = launchOne(name);
    engines.set(name, started);
  }
  return started;
}
const label = (name: "chromium" | "webkit") => (name === "webkit" ? "WebKit" : "Chromium");

// Playwright's close() gives a browser 30 s to exit politely and only then kills it (BOS-4779). Both limits here must
// stay above that, or a browser that stalls on exit fails a file whose tests all passed, just before it is killed.
const CLOSE_LIMIT_MS = 45_000;
export const CLOSE_HOOK_LIMIT_MS = 60_000;

type Closing = { name: Engine["name"]; browser: Pick<Browser, "close"> | null };

/** Closes the engines at once. One still open after `limitMs` fails, named; a slow one is logged. */
export async function closeEngines(launches: Iterable<Closing | Promise<Closing>>, limitMs = CLOSE_LIMIT_MS) {
  await Promise.all(
    Array.from(launches, async (launch) => {
      const { name, browser } = await launch;
      if (!browser) return;
      const from = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label(name)} did not close within ${limitMs / 1000} s`)), limitMs);
      });
      try {
        await Promise.race([browser.close(), late]);
      } finally {
        clearTimeout(timer);
      }
      const took = Date.now() - from;
      // Not console.warn: Vitest drops it from a file's afterAll.
      if (took > 10_000) process.stderr.write(`site-browser: ${label(name)} took ${Math.round(took / 1000)} s to close\n`);
    }),
  );
}
afterAll(() => closeEngines(engines.values()), CLOSE_HOOK_LIMIT_MS);

export type BrowserTestBody = (browser: Browser, engineName: "chromium" | "webkit") => unknown | Promise<unknown>;
export type BrowserTest = (name: string, body: BrowserTestBody, timeout?: number) => void;

/**
 * Declares a describe whose every case runs in Chromium and then in WebKit: `describeInBrowsers("…", (browserTest) =>
 * browserTest("…", async (browser) => { … }))`. The case's name is prefixed with the engine ("Chromium: …"), so the
 * test report names the engine that failed. Each case first makes sure its engine can start: a missing browser skips
 * except at the merge gate and when BOSSMAN_REQUIRE_BROWSER or BOSSMAN_REQUIRE_SITE_BROWSER is set (strict), where it
 * fails with the reason, so a green gate run always drove the engine's real pages.
 */
export function describeInBrowsers(name: string, body: (browserTest: BrowserTest) => void) {
  describeInEach(["chromium", "webkit"], name, body);
}

/**
 * Like `describeInBrowsers`, but for one engine only. Use it for a test that can only run in one engine: the home
 * page's promo loop plays an mp4 that headless Chromium often refuses, so its "loop is playing" assertions belong in
 * WebKit alone (BOS-4135's guard). It still launches through the shared harness, so it never starts its own browser and
 * shares the missing-browser skip/fail rule.
 */
export function describeInOneBrowser(engineName: "chromium" | "webkit", name: string, body: (browserTest: BrowserTest) => void) {
  describeInEach([engineName], name, body);
}

function describeInEach(engineNames: ("chromium" | "webkit")[], name: string, body: (browserTest: BrowserTest) => void) {
  for (const engineName of engineNames) {
    describe(`${label(engineName)}: ${name}`, () => {
      // Start the launch at the group and let it finish before any case runs. Awaiting it only inside each case let the
      // second and third cases of a group read a launch still in flight (the WebKit race: the first case's launch was
      // still starting, so it saw no browser and failed the two cases after it). beforeAll runs before the first case,
      // so every case begins with the engine settled.
      let started: Engine | null = null;
      beforeAll(async () => {
        started = await engineOnce(engineName);
        if (!started.browser && !strict) console.warn(`site-browser: rendering in ${label(engineName)} skips on this machine: ${started.reason}`);
        // A cold WebKit launch on a slow GitHub runner can run past Vitest's default 10s hook timeout.
      }, 60_000);
      const browserTest: BrowserTest = (caseName, fn, timeout) =>
        it(
          `${label(engineName)}: ${caseName}`,
          async (ctx) => {
            // A missing browser fails at the merge gate and when BOSSMAN_REQUIRE_BROWSER is set (strict), so a green run
            // there always drove a real page; everywhere else (a developer's machine, GitHub's "check" job before this
            // branch's ci.yml is on main) a missing browser SKIPS every case in the group, never passes it as if it had
            // run, so the report truthfully shows the engine did not render anything here.
            if (!started?.browser) {
              if (!strict) {
                ctx.skip();
                return;
              }
              throw new Error(`rendering in ${label(engineName)} needs a browser: ${started?.reason}`);
            }
            await fn(started.browser, engineName);
          },
          timeout,
        );
      body(browserTest);
    });
  }
}
