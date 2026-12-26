// BOS-1661: CI reports every failing package in one run, so a fix isn't found out one fault per GitHub round.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
// pnpm's own flags may sit between "pnpm" and the script name (--reporter-hide-prefix, BOS-1721), some with a value
// (--filter="$PACKAGES", BOS-4826).
const run = /pnpm (-r |--filter \S+ )?((?:--[\w-]+(?:=\S+)? )*)(typecheck|test)\b/;

test("every pnpm typecheck/test run in ci.yml is recursive with --no-bail", () => {
  // Only a run of one named package (pnpm --filter <package> test) is left out: it has no other package to stop. A recursive
  // run over a filtered share of the packages, as each part of the worker-image job does, is checked like the others (BOS-4865).
  const lines = ci.split("\n").filter((l) => !/^\s*#/.test(l) && run.test(l) && !l.match(run)[1]?.startsWith("--filter "));
  for (const script of ["typecheck", "test"]) {
    const n = lines.filter((l) => l.match(run)[3] === script).length;
    assert.ok(n >= 2, `expected a ${script} run in the check job and one in the worker-image job, found ${n}`);
  }
  for (const l of lines) {
    const m = l.match(run);
    assert.equal(m[1], "-r ", `not recursive: ${l.trim()}`);
    assert.match(m[2], /--no-bail /, `missing --no-bail: ${l.trim()}`);
  }
});

test("the check job's test step still runs after a failed typecheck", () => {
  const i = ci.indexOf("run: pnpm -r --no-bail --reporter-hide-prefix test");
  assert.ok(i > 0);
  // The step's own header (id, if, env) sits above its run line; 200 chars covers it without reaching the previous step.
  assert.match(ci.slice(Math.max(0, i - 200), i), /if: \$\{\{ !cancelled\(\) \}\}/);
});
