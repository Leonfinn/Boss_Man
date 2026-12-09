// BOS-4031: on 8 Dec a timer loop (`setInterval(() => void run())`) awaited the database outside its try/catch;
// one timeout became an unhandled rejection and ended the server for 12 hours. New recurring work goes through
// src/background.ts: safeLoop (every process, or also run on demand) or createBackground's list (leader only),
// which catch every error and back off. A setInterval anywhere else must be listed here with why its callback
// can't reject; this test fails on a new one so the reason gets written down and reviewed.
// (process-guards.ts still logs any rejection a loop misses, but that is the net, not the rule.)
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const src = join(dirname(fileURLToPath(import.meta.url)), "../src");

/** file (relative to src) → [setInterval count, why each callback can't reject]. */
const ALLOWED: Record<string, [number, string]> = {
  "background.ts": [2, "the shared wrappers themselves: createBackground's pass() and safeLoop's pass() catch every error"],
  "leader.ts": [1, "tick(): attempt() is all inside one try, so it never rejects"],
  "app.ts": [1, "sweepCi: void review.sweepCiBranches().catch(...)"],
  "routes/runner-socket.ts": [1, "heartbeat: synchronous ping and terminate, no promise"],
  "routes/check-worker-socket.ts": [1, "heartbeat: synchronous ping and terminate, no promise"],
  "services/lane-watch.ts": [1, "a synchronous log line only"],
  "services/merge-attempt.ts": [2, "activity beats: void touch().catch(() => undefined)"],
  "services/merge-land.ts": [3, "activity beats: void beatNow(id).catch(() => undefined)"],
  "services/memory-sampler.ts": [2, "tick/jumpTick: native().then(ok, () => undefined), log wrapped in try"],
  "services/release-watch.ts": [1, "tick: void due().then(...).catch(log)"],
  "services/stall-monitor.ts": [1, "probe: void finish(...).catch(() => undefined)"],
};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(n) ? [p] : [];
  });
}

/** Code lines only: a comment that mentions setInterval or the busy shape is not a use. */
const codeLines = (text: string) => text.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));

it("every setInterval in apps/server/src is a shared wrapper or listed with why it can't reject (BOS-4031)", () => {
  const found: Record<string, number> = {};
  for (const f of files(src)) {
    const n = codeLines(readFileSync(f, "utf8")).reduce((s, l) => s + (l.match(/\bsetInterval\(/g)?.length ?? 0), 0);
    if (n) found[relative(src, f).split("\\").join("/")] = n;
  }
  const problems = Object.entries(found)
    .filter(([f, n]) => ALLOWED[f]?.[0] !== n)
    .map(([f, n]) => `${f}: ${n} setInterval call(s), ${ALLOWED[f] ? `listed ${ALLOWED[f][0]}` : "not listed"}. Use safeLoop or createBackground from src/background.ts, or list it in this test with why its callback can't reject.`);
  expect(problems).toEqual([]);
  // A listed file that no longer uses setInterval is dropped from the list, so the list stays true.
  expect(Object.keys(ALLOWED).filter((f) => !found[f])).toEqual([]);
});

it("no hand-rolled `busy ??= pass().finally(...)` loop outside background.ts and the leader lock (BOS-4031)", () => {
  // `.finally` passes a rejection on; a timer's `void run()` then leaves it unhandled. That was the 8 Dec crash.
  // leader.ts keeps its own because attempt() never rejects (see ALLOWED above).
  const hits = files(src)
    .map((f) => relative(src, f).split("\\").join("/"))
    .filter((f) => f !== "background.ts" && f !== "leader.ts")
    .filter((f) => codeLines(readFileSync(join(src, f), "utf8")).some((l) => /\?\?=\s*[\w.]+\([^)]*\)\.finally\(/.test(l)));
  expect(hits).toEqual([]);
});
