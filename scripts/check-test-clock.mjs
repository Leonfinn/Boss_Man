#!/usr/bin/env node
// The clock guard (BOS-3564): on 4 Dec a test's literal future blocked_until date lay in the past and every branch's quick
// check went red, at a gate the whole team shares. This fails when a test file carries a literal YYYY-MM-DD date that is today
// or later while the file reads the real clock (Date.now(), a bare new Date()), because that test stops passing on
// the day the date passes. Fix it the way the ticket says: make the date relative to now (apps/server/test/helpers/today.ts's
// daysFromToday) or pin the clock (vi.setSystemTime, vi.useFakeTimers, or the test's own now/setNow);
// or, when the date cannot reach the clock (a text the test only renders), mark it `test-clock-ok: <why>`.
//
// There is no "within N days" limit (BOS-4896). With one (60 days until then), a date further off passed when it was added and
// turned main red weeks later, with no branch at fault. Without one, a passing day can only take a hit away, never add one: a
// tree that passes today passes every later day, so only the branch that adds a date can fail for it, at its own quick check.
// For a date that means "never", use the year 2090 or later (2099-01-01): the limit is a fixed year, so it does not move either.
//
// A date in a comment, and a `new Date("YYYY-MM-DD…")` (a fixed instant the test means, not "today"), are not counted.
// Usage: check-test-clock.mjs [--root <dir>] [--today YYYY-MM-DD] [--list]
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DOC = "BOS-3564 and apps/server/test/helpers/today.ts";
/** From this year on a literal date means "never". A fixed year, not a distance from today, so no date drifts into the rule. */
export const NEVER_YEAR = 2090;
const DATE_RE = /20\d{2}-\d{2}-\d{2}/g;
const PIN_RE = /setSystemTime|useFakeTimers|fakeTimers\s*\(|vi\.setSystemTime|setNow\(/;
// The real clock, read by a test itself: Date.now(), a bare new Date(). A `now` the test passes in (now: () => clock,
// buildApp({ now }), openPglite()) is not the real clock either, so a file using it may also be listed as pinned above.
const CLOCK_RE = /Date\.now\s*\(|new Date\s*\(\s*\)/;
const MARKER_RE = /test-clock-ok:/;

/** Blanks the insides of // and /* *\/ comments, keeping the newlines, so a date in prose is not read as code. */
export function stripComments(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === "/" && d === "/") {
      let j = src.indexOf("\n", i);
      if (j < 0) j = n;
      out += " ".repeat(j - i);
      i = j;
      continue;
    }
    if (c === "/" && d === "*") {
      let j = src.indexOf("*/", i + 2);
      j = j < 0 ? n : j + 2;
      out += src.slice(i, j).replace(/[^\n]/g, " ");
      i = j;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** True for a day that does not exist (`2027-02-30`, a test's "not a real day" input): it can never pass, so never expires. */
function isImpossibleDay(date) {
  const [y, m, d] = date.split("-").map(Number);
  const at = new Date(Date.UTC(y, m - 1, d));
  return at.getUTCFullYear() !== y || at.getUTCMonth() !== m - 1 || at.getUTCDate() !== d;
}

/** True when the literal at `index` is a `new Date("…")`/`Date.parse("…")` argument closed on the same line: a fixed instant. */
function insideFixedDate(code, index) {
  const lineStart = code.lastIndexOf("\n", index) + 1;
  const before = code.slice(lineStart, index);
  const m = /(new Date|Date\.parse)\s*\(\s*["'`]$/.exec(before);
  if (!m) return false;
  // The literal ends at its closing quote; only whitespace may come between that quote and the ctor's `)`.
  const after = code.slice(index + m[0].length + 10);
  return /^["'`]\s*\)/.test(after);
}

/**
 * True when the literal at `index` is the expected value of an assertion (`expect(x).toBe("…")`, `toEqual`, `toMatch`,
 * `toContain`, `toHaveBeenCalledWith`, or a nested `expect(...).resolves.toBe(...)`). An expected value is compared with
 * the test's output, never fed to code that reads the real clock, so it cannot expire the way a `blocked_until` input can
 * (BOS-3564: `account-used-up` expects a formatted `2026-12-06T14:00:00.000Z` string).
 */
function insideExpectation(code, index) {
  const lineStart = code.lastIndexOf("\n", index) + 1;
  const before = code.slice(lineStart, index);
  // The nearest `(` before the literal on this line; the matcher name just before it takes the literal as its argument.
  const open = before.lastIndexOf("(");
  if (open < 0) return false;
  const beforeOpen = before.slice(0, open);
  const matcher = /(?:\.|\b)(toBe|toEqual|toStrictEqual|toMatch|toContain|toHaveBeenCalledWith|toHaveLength|toBeGreaterThan(?:OrEqual)?|toBeLessThan(?:OrEqual)?)\s*$/.exec(beforeOpen);
  return Boolean(matcher);
}

/** True when the literal at `index` is the `T00:00:00Z` of a `new Date(`${day}T00:00:00Z`)` that is then pinned with `vi.setSystemTime`. */
function insidePinned(systemTime, index) {
  const lineStart = systemTime.lastIndexOf("\n", index) + 1;
  const before = systemTime.slice(lineStart, index);
  const m = /new Date\s*\(\s*String\.raw`$/.exec(before);
  if (!m) return false;
  const after = systemTime.slice(index + 10);
  return /^T00:00:00(?:\.000)?Z`\s*\)/.test(after);
}

/**
 * The line ranges a file passes to `vi.setSystemTime` (or the test's own `setNow`), so a literal date inside one is the
 * test's pinned clock, not "today". Brace-depth aware: `setSystemTime(new Date(`${day}T00:00:00Z`))`, and a date assigned
 * to a `const` the same call uses, are both the pinned instant.
 */
function pinnedRanges(code) {
  const spans = [];
  const re = /vi\.setSystemTime\s*\(|\.setNow\s*\(|setSystemTime\s*\(/g;
  let m;
  while ((m = re.exec(code))) {
    let depth = 0;
    let end = code.length;
    for (let i = m.index + m[0].length - 1; i < code.length; i++) {
      const c = code[i];
      if (c === "(") depth++;
      else if (c === ")") {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    spans.push(code.slice(m.index, end));
  }
  return spans;
}

/**
 * The starts of the file's fake-clock setup and teardown. The guard does not read TypeScript types, so a type-only use
 * (`Date` in a signature, `Promise<void>`) can look like a clock read; between these two a file's dates are the test's own.
 * The window ends at `vi.useRealTimers()` when the file calls it in a teardown, or at the end of the test body otherwise.
 */
function fakeClockRanges(code) {
  const spans = [];
  let from = 0;
  while (from < code.length) {
    const startMatch = /vi\.useFakeTimers\s*\(/.exec(code.slice(from));
    if (!startMatch) break;
    const start = from + startMatch.index;
    const rest = code.slice(start);
    const real = /\bvi\.useRealTimers\s*\(\s*\)/.exec(rest);
    const end = real ? start + real.index + real[0].length : code.length;
    spans.push(code.slice(start, end));
    from = end;
  }
  return spans;
}


/**
 * The hits in one file's source: a literal date today or later (before NEVER_YEAR), in a file that reads the real clock.
 * @returns {Array<{ line: number, date: string }>}
 */
export function scanSource(src, { today }) {
  if (PIN_RE.test(src)) return [];
  if (!CLOCK_RE.test(src)) return [];
  const from = today.getTime();
  const never = Date.UTC(NEVER_YEAR, 0, 1);
  const code = stripComments(src);
  const codeLines = code.split("\n");
  const sourceLines = src.split("\n");
  const pinned = pinnedRanges(code);
  const fake = fakeClockRanges(code);
  const hits = [];
  let offset = 0;
  for (let i = 0; i < codeLines.length; i++) {
    const line = codeLines[i];
    // The marker may sit on the line or above it; read the source's line, since the marker is a comment the code view blanks.
    const marked = MARKER_RE.test(sourceLines[i] ?? "") || (i > 0 && MARKER_RE.test(sourceLines[i - 1] ?? ""));
    if (!marked) {
      DATE_RE.lastIndex = 0;
      let m;
      while ((m = DATE_RE.exec(line))) {
        if (isImpossibleDay(m[0])) continue;
        const at = Date.parse(`${m[0]}T12:00:00Z`);
        if (Number.isNaN(at) || at < from || at >= never) continue;
        if (insideFixedDate(code, offset + m.index)) continue;
        if (insideExpectation(code, offset + m.index)) continue;
        if (pinned.some((span) => insidePinned(span, span.indexOf(m[0])))) continue;
        if (fake.some((span) => span.includes(m[0]))) continue;
        hits.push({ line: i + 1, date: m[0] });
      }
    }
    offset += line.length + 1;
  }
  return hits;
}

/** Every test file under root, relative to root with forward slashes (git ls-files when it is a checkout, else a walk). */
function testFiles(root) {
  try {
    return execFileSync("git", ["-C", root, "ls-files", "apps/*/test/**", "packages/*/test/**", "scripts/*.test.*"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\n")
      .filter((f) => f && /\.(ts|tsx|mjs|js)$/.test(f) && !f.includes("/fixtures/"));
  } catch {
    // Not a git checkout (the guard's test points the root at a temp folder): walk it instead.
    const found = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(root, full).split(path.sep).join("/");
        if (entry.isDirectory()) {
          if (entry.name !== "node_modules" && entry.name !== "fixtures" && !entry.name.startsWith(".")) walk(full);
        } else if (/\.(ts|tsx|mjs|js)$/.test(entry.name) && /(^|\/)test(\/|\.)/.test(rel)) {
          found.push(rel);
        }
      }
    };
    walk(root);
    return found;
  }
}

/**
 * The offending files and lines under root.
 * @returns {Array<{ file: string, hits: Array<{ line: number, date: string }> }>}
 */
export function scanRepo(root, opts) {
  const out = [];
  for (const file of testFiles(root)) {
    let src;
    try {
      src = readFileSync(path.join(root, file), "utf8");
    } catch {
      continue;
    }
    const hits = scanSource(src, opts);
    if (hits.length) out.push({ file, hits });
  }
  return out;
}

function main(argv) {
  const args = argv.slice(2);
  const ri = args.indexOf("--root");
  const root = ri >= 0 ? args[ri + 1] : path.resolve(HERE, "..");
  const ti = args.indexOf("--today");
  const today = ti >= 0 ? new Date(`${args[ti + 1]}T00:00:00Z`) : new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
  const list = args.includes("--list");
  const bad = scanRepo(root, { today });
  if (list) {
    for (const { file, hits } of bad) for (const h of hits) console.log(`${file}:${h.line} ${h.date}`);
    return 0;
  }
  if (bad.length === 0) {
    console.log(`check-test-clock: no test reads the real clock with a literal date on or after ${today.toISOString().slice(0, 10)}`);
    return 0;
  }
  for (const { file, hits } of bad) {
    for (const h of hits) console.error(`${file}:${h.line}: the literal date ${h.date} is today or still to come, and this test reads the real clock.`);
  }
  console.error(
    [
      "",
      "guard: a test holds a literal date it compares with the real clock (BOS-3564): it passes today and fails on the day the date passes.",
      "       Make the date relative to now (import { daysFromToday } from \"./helpers/today.js\" for a server test), or pin the clock",
      "       (vi.useFakeTimers({ toFake: [\"Date\"] }) + vi.setSystemTime(...), or the test's own now/setNow).",
      `       For a date that means "never", use the year ${NEVER_YEAR} or later (2099-01-01).`,
      "       If the date cannot reach the clock (a text the test only renders), put `test-clock-ok: <why>` on its line or above it.",
      `       ${DOC}`,
    ].join("\n"),
  );
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv);
}
