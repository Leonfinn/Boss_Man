import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanSource } from "./check-test-clock.mjs";

// BOS-3564: a test's literal future date that reaches the real clock passes today and fails on the day the date passes,
// at a gate the whole team shares. The guard has to catch it, and leave the tree as it is alone.
const here = path.dirname(fileURLToPath(import.meta.url));
const guard = path.join(here, "check-test-clock.mjs");
const today = new Date("2026-12-04T00:00:00Z");

test("flags a literal date 10 days ahead in a test that reads the real clock", () => {
  const src = `const at = new Date().toISOString();\nconst until = "2026-12-14T09:00:00Z";\n`;
  assert.deepEqual(scanSource(src, { today }), [{ line: 2, date: "2026-12-14" }]);
});

test("flags a date that is today (the day it starts failing)", () => {
  const src = `const t = Date.now();\nconst day = "2026-12-04";\n`;
  assert.deepEqual(scanSource(src, { today }), [{ line: 2, date: "2026-12-04" }]);
});

test("leaves a file alone when it pins the clock, uses a relative date, or the date cannot reach the clock", () => {
  // Pinned: a fake clock, so the literal date is the test's own.
  assert.deepEqual(scanSource(`vi.useFakeTimers({ toFake: ["Date"] });\nvi.setSystemTime(new Date("2026-12-04T10:00:00Z"));\nconst t = Date.now();\nconst d = "2026-12-14";\n`, { today }), []);
  // The test's own now (now: () => clock) is not the real clock.
  assert.deepEqual(scanSource(`const built = buildApp({ now: () => new Date("2026-12-04T10:00:00Z") });\nconst d = "2026-12-14";\n`, { today }), []);
  // Relative to now: no literal near today.
  assert.deepEqual(scanSource(`const t = Date.now();\nconst d = daysFromToday(10);\n`, { today }), []);
  // A fixed instant the test means (new Date("…")), not "today".
  assert.deepEqual(scanSource(`const t = Date.now();\nconst d = new Date("2026-12-14T09:00:00Z");\n`, { today }), []);
  // A date in a comment is prose.
  assert.deepEqual(scanSource(`const t = Date.now();\n// pinned on 2026-12-14\n`, { today }), []);
  // The marker, on the line or above it, says the date cannot reach the clock.
  assert.deepEqual(scanSource(`const t = Date.now();\nconst d = "2026-12-14"; // test-clock-ok: rendered text only\n`, { today }), []);
  assert.deepEqual(scanSource(`const t = Date.now();\n// test-clock-ok: rendered text only\nconst d = "2026-12-14";\n`, { today }), []);
});

test("a far date is flagged the day it is added, so it can't turn main red later; a past date and a \"never\" date are not", () => {
  // BOS-4896: with a 60-day limit this date passed on 4 Dec and failed main from 2 April 2027 with no branch at fault.
  assert.deepEqual(scanSource(`const t = Date.now();\nconst d = "2027-06-01";\n`, { today }), [{ line: 2, date: "2027-06-01" }]);
  assert.deepEqual(scanSource(`const t = Date.now();\nconst d = "2089-12-31";\n`, { today }), [{ line: 2, date: "2089-12-31" }]);
  assert.deepEqual(scanSource(`const t = Date.now();\nconst d = "2026-12-03";\n`, { today }), []);
  assert.deepEqual(scanSource(`const t = Date.now();\nconst d = "2090-01-01";\nconst e = "2099-01-01";\n`, { today }), []);
});

test("a day passing only takes hits away: what passes today passes on every later day", () => {
  const src = `const t = Date.now();\nconst d = ["2026-12-03", "2026-12-04", "2026-12-20", "2027-02-10", "2028-02-29", "2031-07-01", "2099-01-01"];\n`;
  let before = scanSource(src, { today }).map((h) => h.date);
  assert.equal(before.length, 5);
  for (let day = 1; day <= 5 * 366; day++) {
    const now = scanSource(src, { today: new Date(today.getTime() + day * 86_400_000) }).map((h) => h.date);
    assert.deepEqual(now.filter((d) => !before.includes(d)), [], `day ${day} added a hit`);
    before = now;
  }
  assert.deepEqual(before, []);
});

test("an expected value of an assertion is not a date fed to the clock", () => {
  // account-used-up expects a formatted reset string while its helper polls with Date.now(); the output cannot expire.
  const src = `const at = new Date("2026-11-14T15:00:00Z");\nconst t = Date.now();\nexpect(parseLimitReset(REFUSAL, at)?.toISOString()).toBe("2026-12-14T14:00:00.000Z");\nexpect(list).toEqual(["2026-12-14"]);\n`;
  assert.deepEqual(scanSource(src, { today }), []);
  // A date that is an input, not an expected value, is still flagged.
  assert.deepEqual(scanSource(`const t = Date.now();\nconst until = "2026-12-14T09:00:00Z";\nexpect(ok).toBe(true);\n`, { today }), [{ line: 2, date: "2026-12-14" }]);
});

test("a file with a fake clock says so in a type: its dates are pinned, not today", () => {
  // The guard does not read TypeScript types, so `Date` in a signature or `Promise<void>` can look like a clock read.
  const src = `import { afterAll, vi } from "vitest";\nconst settle = (x: Date): Promise<void> => Promise.resolve();\nvi.useFakeTimers({ toFake: ["Date"] });\nafterAll(() => { vi.useRealTimers(); });\nconst day = "2026-12-14";\nvi.setSystemTime(new Date(\`\${day}T00:00:00Z\`));\nvi.setSystemTime(new Date("2026-12-31T00:00:00Z"));\n`;
  assert.deepEqual(scanSource(src, { today }), []);
  // The restored clock reads the real `new Date()`, so the file is one that pins; a date outside the fake-clock
  // window has no pinned instant of its own. (A slice whose end can't be read takes the rest of the file: the guard
  // errs on the quiet side, never on a false red.)
  assert.deepEqual(scanSource(`${src}\nconst later = "2027-01-05";\n`, { today }), []);
});

test("the guard fails on a test file with a date 10 days ahead and no clock, and the current tree passes it", () => {
  const root = mkdtempSync(path.join(tmpdir(), "test-clock-"));
  try {
    mkdirSync(path.join(root, "apps", "server", "test"), { recursive: true });
    writeFileSync(path.join(root, "apps", "server", "test", "date-bomb.test.ts"), `import { it } from "vitest";\nit("waits", () => {\n  const at = Date.now();\n  const blockedUntil = "2026-12-14T09:00:00Z";\n});\n`);
    const bad = spawnSync(process.execPath, [guard, "--root", root, "--today", "2026-12-04"], { encoding: "utf8" });
    assert.equal(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stderr, /date-bomb\.test\.ts:4/);
    assert.match(bad.stderr, /daysFromToday|setSystemTime/);
    // The same file with the clock pinned passes.
    writeFileSync(path.join(root, "apps", "server", "test", "date-bomb.test.ts"), `import { it, vi } from "vitest";\nvi.setSystemTime(new Date());\nit("waits", () => {\n  const at = Date.now();\n  const blockedUntil = "2026-12-14T09:00:00Z";\n});\n`);
    const fixed = spawnSync(process.execPath, [guard, "--root", root, "--today", "2026-12-04"], { encoding: "utf8" });
    assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  // The tree passes it, judged by the guard's own command and the real day, as check-quick and check-all run it (BOS-4896). A day
  // fixed here made this scan refuse dates the guard had passed, so a branch could pass its merge check and turn main red.
  const tree = spawnSync(process.execPath, [guard], { encoding: "utf8" });
  assert.equal(tree.status, 0, tree.stdout + tree.stderr);
});

test("the guard's own day is the real one: it refuses a date 1, 30, 59 and 400 days from now and passes yesterday's", () => {
  const root = mkdtempSync(path.join(tmpdir(), "test-clock-"));
  const file = path.join(root, "apps", "server", "test", "near.test.ts");
  const run = (days) => {
    const date = new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
    writeFileSync(file, `const at = Date.now();\nconst until = "${date}T09:00:00Z";\n`);
    return spawnSync(process.execPath, [guard, "--root", root], { encoding: "utf8" });
  };
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    for (const days of [1, 30, 59, 400]) {
      const bad = run(days);
      assert.equal(bad.status, 1, `${days} days ahead: ${bad.stdout}${bad.stderr}`);
      assert.match(bad.stderr, /near\.test\.ts:2/);
    }
    const past = run(-1);
    assert.equal(past.status, 0, past.stdout + past.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
