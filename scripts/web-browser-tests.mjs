#!/usr/bin/env node
// BOS-4294 (from BOS-4291, fix F1): which of apps/web's browser tests a branch can affect.
//
// The merge check ran every web browser test (a test file that names real-page, playwright or chromium) as a "whole-repo" test
// whenever the branch touched apps/web at all. Those tests grew from 60 to 140 files between 30 Nov and 11 Dec and the step went
// from 3.9 to 8.2 minutes. A one-line change to a server file, or to one page, then paid for all of them.
//
// Usage: node scripts/web-browser-tests.mjs <changed file, relative to the repo root>...
// Prints either one line `ALL` (the change cannot be narrowed: run every browser test, as before) or the browser test files to
// run, relative to apps/web, one per line (possibly none). With WEB_BROWSER_TESTS_EXPLAIN=1 the reason for each file goes to
// stderr. WEB_SHARED_NAMES (set by check-quick, "a|b|c") is the value names the branch's shared change exports.
//
// A browser test is affected when:
//   1. it is a changed file, or it imports a changed file directly or through other files (the import graph of
//      scripts/related-tests-count.mjs: the pages and components it renders, and the helpers in test/ it uses);
//   2. its text names a changed file of apps/web by file name: styles.css, which the render tests read with readFileSync and so
//      never import, or a page or fixture read by path;
//   3. it mounts the whole app (it imports ./real-page, or opens the built app in dist/) and any file under src/ changed: such a
//      test reaches every page through App.tsx, so a change to any one of them may show in it;
//   4. it scans the source folder or the repo file list (readdirSync of src, git ls-files): those tests stay in whatever changes;
//   5. a shared change exports a name that a web file uses (check-quick's rule for shared code, BOS-2334): that file counts as
//      changed, so rules 1 to 4 apply to it.
// Everything that cannot be tied to a file runs: a change to the root config, to a shared file that is not source, to apps/web
// outside src/ and test/ (vite.config.ts, index.html, package.json, public/), or to a file of test/ that no test imports (a
// setup file) gives `ALL`.
// What this still catches: a render test whose page, component or style sheet the branch changed. What it leaves to GitHub CI and
// the full check, which run every browser test: a browser test that reaches a changed file only by a path the graph cannot follow
// (a package name, a path built at run time) and whose text does not name the file.
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { relatedTests } from "./related-tests-count.mjs";

const WEB = "apps/web";
const BROWSER = /real-page|playwright|chromium/;
const TEST = /\.(test|spec)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TS_SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const NEVER_A_NAME = new Set(["index", "main", "api", "types", "util", "utils"]);

function walk(dir, out) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const p = path.join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(p, out);
    else if (TS_SOURCE.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * `{ all: true, why }` or `{ tests: Map<file relative to apps/web, why> }`. repoRoot is where apps/web lives; sharedNames is
 * "a|b|c" (the value names a shared change exports; "" for none) or undefined when unknown.
 */
export function affectedBrowserTests(repoRoot, changed, { sharedNames } = {}) {
  const web = path.join(repoRoot, WEB);
  const files = [...new Set(changed.map((f) => f.trim()).filter(Boolean))];
  const inWeb = files.filter((f) => f.startsWith(`${WEB}/`)).map((f) => f.slice(WEB.length + 1));
  const outside = files.filter((f) => !f.startsWith(`${WEB}/`));
  if (outside.some((f) => /^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig[^/]*\.json)$/.test(f))) {
    return { all: true, why: "the root config changed" };
  }
  const shared = outside.filter((f) => f.startsWith("packages/shared/"));
  const sharedOther = shared.find((f) => !/^packages\/shared\/src\/.*\.tsx?$/.test(f) && !TEST.test(f));
  if (sharedOther) return { all: true, why: `${sharedOther} changed (shared code that is not source)` };
  const sharedSrc = shared.filter((f) => !TEST.test(f) && !f.endsWith(".d.ts") && f !== "packages/shared/src/index.ts");
  if (sharedSrc.length && sharedNames === undefined) return { all: true, why: "shared code changed and its exported names are not known" };
  if (inWeb.length === 0 && !sharedSrc.length) return { tests: new Map() };

  const other = inWeb.filter((f) => !f.startsWith("src/") && !f.startsWith("test/"));
  if (other.length) return { all: true, why: `${WEB}/${other[0]} changed (build or page config)` };

  const tests = new Map();
  const all = walk(path.join(web, "test"), []).concat(walk(path.join(web, "src"), []));
  const texts = new Map();
  for (const f of all) {
    try {
      texts.set(path.relative(web, f), readFileSync(f, "utf8"));
    } catch {
      // unreadable: left out, like a deleted file
    }
  }
  const isBrowser = new Set([...texts].filter(([f, t]) => TEST.test(f) && BROWSER.test(t)).map(([f]) => f));
  const add = (t, why) => {
    if (isBrowser.has(t) && !tests.has(t)) tests.set(t, why);
  };

  // 5. the web files that use a name the shared change exports count as changed.
  const changedWeb = [...inWeb];
  if (sharedSrc.length && sharedNames) {
    const users = new RegExp(`\\b(${sharedNames})\\b`);
    for (const [f, text] of texts) {
      if (/["']@boss-man\/shared(\/[^"']*)?["']/.test(text) && users.test(text)) {
        changedWeb.push(f);
        add(f, "uses a name the shared change exports");
      }
    }
  }

  // 1. the import graph, both ways.
  for (const t of relatedTests(web, changedWeb)) add(t, "imports a changed file, or is one");

  // A changed helper in test/ that nothing imports is a setup file (browser-setup.ts, a vitest config): it affects every test.
  for (const f of inWeb.filter((x) => x.startsWith("test/") && !TEST.test(x) && TS_SOURCE.test(x))) {
    if (relatedTests(web, [f]).length === 0) return { all: true, why: `${WEB}/${f} is a test helper no test imports (a setup file)` };
  }

  // 2. the text names a changed file (a style sheet, a page read by path, a fixture the graph does not read).
  const src = changedWeb.filter((f) => f.startsWith("src/") && !TEST.test(f));
  for (const f of changedWeb.filter((x) => !TEST.test(x))) {
    const base = path.basename(f);
    const stem = base.replace(/\.[^.]+$/, "");
    if (NEVER_A_NAME.has(stem)) continue;
    const re = TS_SOURCE.test(base) ? new RegExp(`[/"'\`]${escape(stem)}(\\.(tsx?|js)|["'\`])`) : new RegExp(escape(base));
    for (const [rel, text] of texts) {
      if (isBrowser.has(rel) && re.test(text)) add(rel, `names ${f}`);
    }
  }

  // 3 and 4.
  for (const [rel, text] of texts) {
    if (!isBrowser.has(rel)) continue;
    if (src.length && (/from\s+["']\.\/real-page["']/.test(text) || /\bdist\b/.test(text))) add(rel, "mounts the whole app and a file under src/ changed");
    if (/readdirSync\([^)]*src|git ls-files/.test(text)) add(rel, "scans the source folder or the file list");
  }
  return { tests };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const changed = process.argv.slice(2);
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const r = affectedBrowserTests(repoRoot, changed, { sharedNames: process.env.WEB_SHARED_NAMES });
  if (r.all) {
    if (process.env.WEB_BROWSER_TESTS_EXPLAIN) process.stderr.write(`ALL: ${r.why}\n`);
    console.log("ALL");
  } else {
    for (const [t, why] of [...r.tests].sort()) {
      if (process.env.WEB_BROWSER_TESTS_EXPLAIN) process.stderr.write(`${t}: ${why}\n`);
      console.log(t);
    }
  }
}
