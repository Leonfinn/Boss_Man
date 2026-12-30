#!/usr/bin/env node
// BOS-3145: how many test files `vitest related <files>` would run, worked out from the import graph without running vitest.
//
// check-quick's broad() used to judge a related-test list by its length (over 15 files) or by name (app.ts, main.ts,
// mcp.ts). But `vitest related` follows imports both ways: a list of 5 files holding db/schema.ts or db/client.ts (each
// imported by about 400 server tests) or any service app.ts reaches ran most of the server suite, 13 to 21 minutes, and
// five queued pre-review checks ran out of their 30 minutes in a day with every step passing (BOS-3020's watch).
// So broad() asks this script for the real count.
//
// Usage: node scripts/related-tests-count.mjs <package dir> <file relative to it>...
// Prints one number: the test files (*.test.* / *.spec.*) under the package's src/ and test/ that are among the given
// files or import one of them, directly or through other files of the package.
// With --near first: what a broad list runs instead (nearTests below): a count line, then the files.
//
// How: every .ts/.tsx/.mts/.js/.mjs file under src/ and test/ is read once; its static imports, re-exports, import() and
// require() with a relative specifier ("./x.js", "../db/schema") are resolved the way TypeScript's bundler/NodeNext
// resolution does for this repo (a .js suffix may name a .ts file; a folder means its index). Then a walk from the given
// files up the "is imported by" edges. Known limits, all on the side of a smaller count: package names (@boss-man/shared)
// and path aliases are not followed (shared changes have their own picker, BOS-2334), and neither is a specifier built at
// run time. A count that is too small only means the list runs as before.
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";

const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST = /\.(test|spec)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const CONFIG = /^(vite|vitest)\.config\.(ts|mts|cts|js|mjs|cjs)$/;
export const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|^\s*import\s+)["'](\.{1,2}\/[^"']*)["']/gm;
// Static value imports/re-exports only (skip `import type` and inline `import("...").Type` annotations) when walking
// Vitest config and setup files, so a type-only import never falsely marks the whole suite as already run (BOS-5015).
const STATIC_IMPORT = /^\s*(?:import(?!\s+type\b)[\s\S]*?\bfrom\s*|export(?!\s+type\b)[\s\S]*?\bfrom\s*|import\s+)["'](\.{1,2}\/[^"']*)["']/gm;
const SETUP_PROP = /\b(?:setupFiles|globalSetup)\s*:\s*(\[[\s\S]*?\]|["'][^"']+["'])/g;
const STR_LIT = /["']([^"']+)["']/g;

const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

function walk(dir, out) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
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
    else if (SOURCE.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
}

const EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
export function resolve(from, spec, known) {
  const base = path.resolve(path.dirname(from), spec);
  const stem = base.replace(/\.(js|jsx|mjs|cjs)$/, "");
  const tries = [base, ...EXTS.map((e) => stem + e), ...EXTS.map((e) => path.join(base, "index" + e))];
  for (const t of tries) if (known.has(t)) return t;
  return null;
}

function rootFiles(root) {
  let names;
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!SOURCE.test(name) || name.endsWith(".d.ts")) continue;
    const p = path.join(root, name);
    try {
      if (statSync(p).isFile()) out.push(p);
    } catch {
      continue;
    }
  }
  return out;
}

/**
 * Package files whose modification causes `vitest related` to run every test file in the package (BOS-5015):
 * package-root `vite.config.*` / `vitest.config.*`, their static local imports, and any `setupFiles` / `globalSetup`
 * entries they configure (plus their static local imports). Mirrors Vitest's `AffectedModulesResolver`.
 */
export function packageWideFiles(pkgDir, knownOverride) {
  const root = path.resolve(pkgDir);
  const top = rootFiles(root);
  let known = knownOverride;
  if (!known) {
    const all = [];
    walk(path.join(root, "src"), all);
    walk(path.join(root, "test"), all);
    known = new Set([...all, ...top]);
  }
  const wide = new Set();
  const configs = new Set();
  const queue = [];
  for (const f of top) {
    if (!CONFIG.test(path.basename(f))) continue;
    wide.add(f);
    configs.add(f);
    queue.push(f);
  }
  while (queue.length) {
    const f = queue.pop();
    let text;
    try {
      text = stripComments(readFileSync(f, "utf8"));
    } catch {
      continue;
    }
    const isCfg = configs.has(f);
    for (const m of text.matchAll(STATIC_IMPORT)) {
      const target = resolve(f, m[1], known);
      if (!target || target === f) continue;
      if (isCfg) configs.add(target);
      if (!wide.has(target)) {
        wide.add(target);
        queue.push(target);
      }
    }
    if (isCfg) {
      for (const m of text.matchAll(SETUP_PROP)) {
        for (const s of m[1].matchAll(STR_LIT)) {
          const target = resolve(path.join(root, "_"), s[1], known);
          if (target && !wide.has(target)) {
            wide.add(target);
            queue.push(target);
          }
        }
      }
    }
  }
  return wide;
}

function graph(root) {
  const all = [];
  walk(path.join(root, "src"), all);
  walk(path.join(root, "test"), all);
  const known = new Set([...all, ...rootFiles(root)]);
  const importers = new Map(); // file -> files that import it
  for (const f of all) {
    let text;
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const m of text.matchAll(IMPORT)) {
      const target = resolve(f, m[1], known);
      if (!target || target === f) continue;
      let set = importers.get(target);
      if (!set) importers.set(target, (set = new Set()));
      set.add(f);
    }
  }
  return { all, known, importers };
}

function given(root, files) {
  return [...new Set(files.map((f) => path.resolve(root, f)).filter((p) => existsSync(p)))];
}

/** The test files `vitest related <files>` reaches, relative to the package, sorted: the given ones and everything that imports them, at any depth. */
export function relatedTests(pkgDir, files) {
  const root = path.resolve(pkgDir);
  const { all, known, importers } = graph(root);
  const start = given(root, files);
  const wide = packageWideFiles(root, known);
  if (start.some((f) => wide.has(f))) {
    return all.filter((f) => TEST.test(f)).map((f) => path.relative(root, f)).sort();
  }
  const seen = new Set(start);
  const todo = [...seen];
  while (todo.length) {
    const f = todo.pop();
    for (const i of importers.get(f) ?? []) {
      if (seen.has(i)) continue;
      seen.add(i);
      todo.push(i);
    }
  }
  return [...seen].filter((f) => TEST.test(f)).map((f) => path.relative(root, f)).sort();
}

/** The number of test files `vitest related <files>` reaches (see relatedTests). */
export function relatedTestCount(pkgDir, files) {
  return relatedTests(pkgDir, files).length;
}

/**
 * When the related list is too broad to run before review, the tests nearest the change: the given files that are tests, then
 * the tests that import a given file directly, except a hub's (a file more than `hubTests` tests import, such as db/schema.ts:
 * its importers are most of the suite, which is what made the list broad). At most `max`, the branch's own tests first, then
 * by path. Paths relative to the package. Returns { files, total } so the caller can say how many were left out.
 */
export function nearTests(pkgDir, files, { hubTests = 50, max = 30 } = {}) {
  const root = path.resolve(pkgDir);
  const { importers } = graph(root);
  const own = [];
  const direct = new Set();
  for (const f of given(root, files)) {
    if (TEST.test(f)) {
      own.push(f);
      continue;
    }
    const tests = [...(importers.get(f) ?? [])].filter((i) => TEST.test(i));
    if (tests.length > hubTests) continue;
    for (const t of tests) direct.add(t);
  }
  const ownSet = new Set(own);
  const all = [...own.sort(), ...[...direct].filter((t) => !ownSet.has(t)).sort()].map((p) => path.relative(root, p));
  return { files: all.slice(0, max), total: all.length };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const near = args[0] === "--near";
  const list = args[0] === "--list";
  if (near || list) args.shift();
  const [pkgDir, ...files] = args;
  if (!pkgDir) {
    console.error("usage: related-tests-count.mjs [--near | --list] <package dir> <file>...");
    process.exit(2);
  }
  if (list) {
    // BOS-3878: the files `vitest related` runs, one per line, so a later step of the same check can leave them out.
    for (const f of relatedTests(pkgDir, files)) console.log(f);
    process.exit(0);
  }
  if (near) {
    const num = (v, d) => (/^[0-9]+$/.test(v ?? "") ? Number(v) : d);
    const r = nearTests(pkgDir, files, { hubTests: num(process.env.CHECK_QUICK_HUB_TESTS, 50), max: num(process.env.CHECK_QUICK_NEAR_MAX, 30) });
    // First line: how many there were before the cap; then one file per line.
    console.log(r.total);
    for (const f of r.files) console.log(f);
  } else console.log(relatedTestCount(pkgDir, files));
}
