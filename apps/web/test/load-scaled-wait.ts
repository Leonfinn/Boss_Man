// One deadline for every "wait for the page" in web tests, scaled by how busy this machine is (BOS-3508).
//
// Why: a fixed `{ timeout: 4000 }` on a wait is tuned to an idle dev machine. BOS-3467's quick check failed on
// wrap-up-layout.test.ts when the runner had a load of 37 on 12 CPUs and the page took longer than 4 s to appear
// (wiki: "Runner CPU overload: what the measurements say (BOS-3507)"). The tests wait for an event (a selector, a
// text, a hash), so a longer deadline costs nothing when the event comes at once: it only matters when it does not.
//
// How: `loadScale()` times a small fixed piece of CPU work once per test file, compares it with the time it takes
// on an idle machine (BASELINE_MS) and also reads the load average per CPU. The larger of the two, between 1 and
// MAX_SCALE, multiplies the floor deadline. So an idle machine waits FLOOR_MS and a machine 5 times slower waits
// 5 times as long. Still catches: an event that never comes (a page that never renders) fails after the deadline.
//
//   await page.waitForSelector(".x", { timeout: waitMs() });
//   await screen.findByText(/Loading/, {}, { timeout: waitMs() });
//   await waitFor(() => expect(...), { timeout: waitMs() });
import os from "node:os";

/** What the probe below takes on an idle machine, in ms. Measured on a quiet runner (a Boss Man runner container, 2026-12-04, about 12 ms); a slower probe raises the scale. */
const BASELINE_MS = 12;
/** The deadline on an idle machine. Long enough for a cold browser or a cold jsdom render, short enough to fail a hang. */
export const FLOOR_MS = 20_000;
const MAX_SCALE = 8;

let cached: number | undefined;

function probeMs(): number {
  const t0 = performance.now();
  let x = 0;
  for (let i = 0; i < 3_000_000; i++) x = (x + i * 7) % 1_000_003;
  // Keep the result alive so the loop is not removed.
  if (x < 0) throw new Error("unreachable");
  return performance.now() - t0;
}

/** How many times slower than idle this machine is right now (1 to 8), measured once per test file. */
export function loadScale(): number {
  if (cached !== undefined) return cached;
  const probe = Math.min(probeMs(), probeMs(), probeMs());
  const fromProbe = probe / BASELINE_MS;
  const fromLoad = os.loadavg()[0]! / Math.max(1, os.cpus().length);
  cached = Math.max(1, Math.min(MAX_SCALE, Math.max(fromProbe, fromLoad)));
  return cached;
}

/** The deadline for one wait, in ms: `base` (at least FLOOR_MS) times the machine's scale. */
export function waitMs(base: number = FLOOR_MS): number {
  return Math.round(Math.max(base, FLOOR_MS) * loadScale());
}

/**
 * The timeout for a whole test, in ms: the test's own budget plus one floor wait, times the same scale as waitMs().
 * Always above waitMs(), so a wait that never comes fails with its own message, not vitest's generic timeout.
 * browser-setup.ts uses it for the default test timeout; tests with their own budget pass it: `it(..., testMs(15_000))`.
 */
export function testMs(base: number): number {
  return Math.round((base + FLOOR_MS) * loadScale());
}
