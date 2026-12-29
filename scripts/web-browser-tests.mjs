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
//   2. its text names a changed file of apps/web by file name: a page or fixture read by path (a style sheet is no case of this:
//      any change to one under src/ runs every browser test, below);
//   3. it mounts the whole app (it imports ./real-page, opens the built app in dist/, or starts a Vite server with
//      vite.createServer) and a file under src/ changed that it can
//      show. Pages are loaded lazily (App.tsx: lazyPage(() => import("./pages/X"))) and a route renders one page, so:
//        - a changed file that only pages use (the page itself, a component, a helper, found by walking the static imports up to
//          files nothing imports) is shown only by the routes that render those pages (App.tsx's `page === "route"` branches);
//          the test is affected when a route it opens (page.goto(".../#route/...")) is one of them;
//        - a test whose route cannot be read (a goto without a literal #route, a route built at run time, no goto at all) is
//          affected by any such change;
//        - a changed file the shell also uses (App.tsx itself, a hook or style the App imports, a file nothing imports) is shown by
//          every route: every whole-app test is affected;
//   4. it scans the source folder or the repo file list (readdirSync of src, git ls-files): those tests stay in whatever changes;
//   5. a shared change exports a name that a web file uses (check-quick's rule for shared code, BOS-2334): that file counts as
//      changed, so rules 1 to 4 apply to it.
// A change to a style sheet under src/ (styles.css) runs every browser test: it shapes every screen.
// Everything that cannot be tied to a file runs: a change to the root config, to a shared file that is not source, to apps/web
// outside src/ and test/ (vite.config.ts, index.html, package.json, public/), or to a file of test/ that no test imports (a
// setup file) gives `ALL`.
// What this still catches: a render test whose page, component or style sheet the branch changed. What it leaves to GitHub CI and
// the full check, which run every browser test: a browser test that reaches a changed file only by a path the graph cannot follow
// (a package name, a path built at run time) and whose text does not name the file.
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { IMPORT, packageWideFiles, relatedTests, resolve } from "./related-tests-count.mjs";

const WEB = "apps/web";
const BROWSER = /real-page|playwright|chromium/;
const TEST = /\.(test|spec)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TS_SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
// A test that mounts the whole app: through ./real-page, on the built app in dist/, or on a Vite dev server it starts itself
// (vite.createServer, board-wheel.test.ts and others).
const WHOLE_APP = /from\s+["']\.\/real-page["']|\bdist\b|\bcreateServer\s*\(|import\(\s*["']vite["']\s*\)|from\s+["']vite["']/;
const NEVER_A_NAME =new Set(["index", "main", "api", "types", "util", "utils"]);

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

// `const Board = lazyPage(() => import("./pages/Board"), "Board");` in App.tsx: the component and the file its chunk holds.
const LAZY = /const\s+(\w+)\s*=\s*lazyPage\(\s*\(\)\s*=>\s*import\(\s*["'](\.{1,2}\/[^"']+)["']/g;

/**
 * What the pages are, read from App.tsx and the static imports of src/: { lazyFiles, routes (page file -> routes that render it),
 * importers (file -> files that import it statically, tests and App's lazy imports left out) } or null when App.tsx is not
 * the shape this reads (then every whole-app test is affected by any src change).
 */
function pageMap(web, texts) {
  const appText = texts.get("src/App.tsx");
  if (!appText) return null;
  const abs = (rel) => path.join(web, rel);
  const known = new Set([...texts.keys()].map(abs));
  const comps = new Map();
  const lazySpecs = new Set();
  for (const m of appText.matchAll(LAZY)) {
    lazySpecs.add(m[2]);
    const file = resolve(abs("src/App.tsx"), m[2], known);
    if (file) comps.set(m[1], path.relative(web, file));
  }
  if (comps.size === 0) return null;
  const routes = new Map([...comps.values()].map((f) => [f, new Set()]));
  // `page === "board" ? (<Board ...` : the route and the lazy components in the JSX up to the next `page ===` (at most 3000 characters).
  const marks = [...appText.matchAll(/page === "([a-z0-9-]+)"/g)];
  // The last route's window must stop where the default branch starts (`) : (` on a line of its own, then the dashboard): that
  // branch is no part of the last route (BOS-4294 review: Dashboard.tsx was filed under "decisions").
  const last = marks[marks.length - 1];
  const fallbackAt = last ? appText.slice(last.index).search(/\n\s*\)\s*:\s*\(\s*\n/) : -1;
  const fallbackStart = fallbackAt === -1 ? Infinity : last.index + fallbackAt;
  marks.forEach((m, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].index : fallbackStart;
    const window = appText.slice(m.index, Math.min(m.index + 3000, end));
    for (const c of window.matchAll(/<([A-Z]\w*)/g)) {
      const file = comps.get(c[1]);
      if (file) routes.get(file).add(m[1]);
    }
  });
  // The default branch is the dashboard, the screen of the empty route.
  if (fallbackStart !== Infinity) {
    for (const c of appText.slice(fallbackStart, fallbackStart + 3000).matchAll(/<([A-Z]\w*)/g)) {
      const file = comps.get(c[1]);
      if (file) routes.get(file).add("dashboard");
    }
  }
  // A page no route names at all is the dashboard too.
  for (const set of routes.values()) if (set.size === 0) set.add("dashboard");
  const importers = new Map();
  for (const [rel, text] of texts) {
    if (!rel.startsWith("src/") || TEST.test(rel)) continue;
    // An import written in a comment (lazy-page.tsx shows `import("./pages/Board")` in its doc) is no import.
    const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
    for (const m of code.matchAll(IMPORT)) {
      if (rel === "src/App.tsx" && lazySpecs.has(m[1])) continue;
      const target = resolve(abs(rel), m[1], known);
      if (!target) continue;
      const key = path.relative(web, target);
      if (key === rel) continue;
      if (!importers.has(key)) importers.set(key, new Set());
      importers.get(key).add(rel);
    }
  }
  return { lazyFiles: new Set(comps.values()), routes, importers };
}

/** The routes whose screens a changed src file shows, or null when the shell shows it too (every route). */
function routesShowing(map, file) {
  const via = new Map([[file, null]]); // file -> the file it was reached from, for the explanation
  const todo = [file];
  const out = new Set();
  while (todo.length) {
    const f = todo.pop();
    const up = map.importers.get(f);
    if (map.lazyFiles.has(f)) for (const r of map.routes.get(f)) out.add(r);
    if (!up || up.size === 0) {
      if (!map.lazyFiles.has(f)) {
        // a root that is not a page: App.tsx, an entry file, a file nothing imports
        if (process.env.WEB_BROWSER_TESTS_EXPLAIN) {
          const chain = [];
          for (let x = f; x; x = via.get(x)) chain.push(x);
          process.stderr.write(`shell: ${file} is imported by the shell: ${chain.reverse().join(" <- ")}\n`);
        }
        return null;
      }
      continue;
    }
    for (const i of up) {
      if (via.has(i)) continue;
      via.set(i, f);
      todo.push(i);
    }
  }
  return out;
}

/** The routes a whole-app test opens (`page.goto(".../#board/p1")`), or null when they can't be read from its text. */
function routesOpened(text) {
  const lines = text.split("\n");
  const gotos = lines.filter((l) => /\bgoto\(/.test(l));
  if (gotos.length === 0) return null;
  const routes = new Set();
  for (const l of gotos) {
    const m = l.match(/#\/?([a-z][a-z0-9-]*)/);
    if (!m) return null;
    routes.add(m[1]);
  }
  // a route set by hand later (location.hash = "#settings/...") counts too
  for (const l of lines) if (/\bhash\b|location\.|href\s*=/.test(l)) for (const m of l.matchAll(/#\/?([a-z][a-z0-9-]*)/g)) routes.add(m[1]);
  return routes;
}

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
  // A style sheet shapes every screen: any change to one runs every browser test (acceptance criterion 1 of BOS-4294).
  const sheet = inWeb.find((f) => f.startsWith("src/") && /\.(css|scss|sass|less)$/.test(f));
  if (sheet) return { all: true, why: `${WEB}/${sheet} changed (a style sheet shapes every screen)` };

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

  // A setup file configured by vite/vitest config (e.g. browser-setup.ts, even when unit-tested directly) or a helper
  // in test/ that nothing imports affects every test (BOS-5015).
  const wide = packageWideFiles(web);
  for (const f of inWeb.filter((x) => x.startsWith("test/") && !TEST.test(x) && TS_SOURCE.test(x))) {
    if (wide.has(path.resolve(web, f))) return { all: true, why: `${WEB}/${f} is loaded by Vitest for every test (setup file)` };
    if (relatedTests(web, [f]).length === 0) return { all: true, why: `${WEB}/${f} is a test helper no test imports (a setup file)` };
  }

  // 1. the import graph, both ways.
  for (const t of relatedTests(web, changedWeb)) add(t, "imports a changed file, or is one");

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

  // 3. the whole-app tests: which routes show the changed files.
  let shown = new Set(); // the routes whose screens a changed src file shows; null: the shell shows one, so every route does
  if (src.length) {
    const map = pageMap(web, texts);
    if (!map) shown = null;
    else {
      for (const f of src) {
        const routes = routesShowing(map, f);
        if (!routes) {
          shown = null;
          break;
        }
        for (const r of routes) shown.add(r);
      }
    }
  }
  // 4. and the tests that scan the source folder.
  for (const [rel, text] of texts) {
    if (!isBrowser.has(rel)) continue;
    if (src.length && WHOLE_APP.test(text)) {
      if (shown === null) add(rel, "mounts the whole app and a file the shell shows changed");
      else {
        const opened = routesOpened(text);
        if (opened === null) add(rel, "mounts the whole app, its route is not readable, and a file under src/ changed");
        else if ([...opened].some((r) => shown.has(r))) add(rel, `opens a route that shows a changed page (${[...opened].filter((r) => shown.has(r)).join(", ")})`);
      }
    }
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
