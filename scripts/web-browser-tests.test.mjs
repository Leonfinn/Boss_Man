// BOS-4294 (BOS-4291 F1): which of apps/web's browser tests a branch can affect. The merge check ran all of them (60 files on
// 30 Nov, 140 on 11 Dec) whenever apps/web changed at all.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { affectedBrowserTests } from "./web-browser-tests.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));

// A web app with: App.tsx that loads two pages lazily (alpha and beta; a dashboard for the rest) and a hook it uses itself; page A
// uses a component, page B a helper that reads a shared name; a style sheet. Tests: a render test per page that imports it, one that
// reads the style sheet, whole-app tests that open #alpha, #beta, #/alpha in the built app, and one whose route can't be read; a
// pure helper test that is no browser test; a setup file no test imports.
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "web-browser-"));
  const w = (f, text) => {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), text);
  };
  w("apps/web/src/main.tsx", 'import "./styles.css";\nimport { App } from "./App";\n');
  w(
    "apps/web/src/App.tsx",
    [
      'import { lazyPage } from "./lazy-page";',
      'import { useThing } from "./hooks";',
      'const PageA = lazyPage(() => import("./pages/PageA"), "PageA");',
      'const PageB = lazyPage(() => import("./pages/PageB"), "PageB");',
      'const PageG = lazyPage(() => import("./pages/PageG"), "PageG");',
      'const PageD = lazyPage(() => import("./pages/PageD"), "PageD");',
      "export const App = ({ page }) => (",
      '  useThing(), page === "alpha" ? <PageA /> : page === "beta" ? <PageB /> : page === "gamma" ? (',
      "    <PageG />",
      "  ) : (",
      "    <PageD />",
      "  )",
      ");",
      "",
    ].join("\n"),
  );
  // the last route (gamma) is followed by the default branch: its page is the dashboard, not part of gamma
  w("apps/web/src/pages/PageG.tsx", "export const PageG = 1;\n");
  w("apps/web/src/pages/PageD.tsx", "export const PageD = 1;\n");
  w("apps/web/test/walk-g.test.ts", 'import { launch } from "./real-page";\nawait page.goto(`${url}#gamma`);\n');
  w("apps/web/test/walk-d.test.ts", 'import { launch } from "./real-page";\nawait page.goto(`${url}#dashboard`);\n');
  // a whole-app test that starts its own Vite server (no real-page, no dist), as board-wheel.test.ts does
  w("apps/web/test/vite-walk.test.ts", 'import { chromium } from "playwright";\nconst vite = await import("vite");\nconst server = await vite.createServer({});\nawait page.goto(`${server.url}#beta/p1`);\n');
  // the doc comment names a page import; it is no import
  w("apps/web/src/lazy-page.tsx", '/** `lazyPage(() => import("./pages/PageA"), "PageA")` loads the page. */\nexport const lazyPage = 1;\n');
  w("apps/web/src/hooks.ts", "export const useThing = 1;\n");
  w("apps/web/src/pages/PageA.tsx", 'import { Chip } from "../components/Chip";\nexport const PageA = () => Chip;\n');
  w("apps/web/src/pages/PageB.tsx", 'import { hold } from "../hold";\nexport const PageB = hold;\n');
  w("apps/web/src/components/Chip.tsx", "export const Chip = 1;\n");
  w("apps/web/src/hold.ts", 'import { RISK_TIERS } from "@boss-man/shared";\nexport const hold = RISK_TIERS;\n');
  w("apps/web/src/styles.css", "body { margin: 0; }\n");
  w("apps/web/test/page-a-render.test.tsx", 'import { PageA } from "../src/pages/PageA";\nimport { chromium } from "playwright";\n');
  w("apps/web/test/page-b-render.test.tsx", 'import { PageB } from "../src/pages/PageB";\nimport { chromium } from "playwright";\n');
  w("apps/web/test/css-render.test.ts", 'import { chromium } from "playwright";\nreadFileSync(new URL("../src/styles.css", import.meta.url));\n');
  w("apps/web/test/walk-a.test.ts", 'import { launch } from "./real-page";\nawait page.goto(`${url}#alpha/c1`, { waitUntil: "networkidle" });\n');
  w("apps/web/test/walk-b.test.ts", 'import { launch } from "./real-page";\nawait page.goto(`${url}#beta/x`);\n');
  w("apps/web/test/built.test.ts", 'import { chromium } from "playwright";\nconst DIST = "dist";\nawait page.goto(`${base}/#/alpha`);\n');
  w("apps/web/test/blind.test.ts", 'import { launch } from "./real-page";\nawait open(page, route);\n');
  w("apps/web/test/hold-render.test.ts", 'import { hold } from "../src/hold";\nimport { chromium } from "playwright";\n');
  w("apps/web/test/pure.test.ts", 'import { hold } from "../src/hold";\n');
  w("apps/web/test/real-page.ts", 'import { chromium } from "playwright";\nexport const launch = () => chromium;\n');
  w("apps/web/test/browser-setup.ts", "export {};\n");
  w("apps/web/test/fixtures/board.json", "{}\n");
  w("apps/web/test/board-render.test.ts", 'import { chromium } from "playwright";\nreadFileSync("test/fixtures/board.json");\n');
  w("apps/web/vite.config.ts", "export default {};\n");
  w("packages/shared/src/risk.ts", "export const RISK_TIERS = 1;\n");
  w("packages/shared/src/other.ts", "export const OTHER = 1;\n");
  return root;
}

const names = (r) => (r.all ? "ALL" : [...r.tests.keys()].sort());
const pick = (changed, opts) => {
  const root = fixture();
  try {
    return names(affectedBrowserTests(root, changed, opts));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test("a changed component reaches its page's render test and the whole-app tests that open a route showing it", () => {
  assert.deepEqual(pick(["apps/web/src/components/Chip.tsx"]), ["test/blind.test.ts", "test/built.test.ts", "test/page-a-render.test.tsx", "test/walk-a.test.ts"]);
});

test("a changed page leaves the other pages' tests out; a test whose route can't be read always runs", () => {
  const got = pick(["apps/web/src/pages/PageB.tsx"]);
  // vite-walk.test.ts starts its own Vite server and opens #beta: it counts as a whole-app test too (review of BOS-4294)
  assert.deepEqual(got, ["test/blind.test.ts", "test/page-b-render.test.tsx", "test/vite-walk.test.ts", "test/walk-b.test.ts"]);
  assert.ok(!got.includes("test/pure.test.ts"), "a test that is no browser test is never listed here");
});

test("a file the shell imports is shown on every route", () => {
  const every = ["test/blind.test.ts", "test/built.test.ts", "test/vite-walk.test.ts", "test/walk-a.test.ts", "test/walk-b.test.ts", "test/walk-d.test.ts", "test/walk-g.test.ts"];
  assert.deepEqual(pick(["apps/web/src/hooks.ts"]), every);
  assert.deepEqual(pick(["apps/web/src/App.tsx"]), every);
});

test("a change to a style sheet runs every browser test", () => {
  assert.equal(pick(["apps/web/src/styles.css"]), "ALL");
  assert.equal(pick(["apps/web/src/pages/PageA.tsx", "apps/web/src/other.css"]), "ALL");
});

test("the default branch of App.tsx is the dashboard, not part of the last route before it", () => {
  // PageD sits after `) : (` that follows the last `page === "gamma"`: only a test that opens #dashboard (or can't be read) shows it
  assert.deepEqual(pick(["apps/web/src/pages/PageD.tsx"]), ["test/blind.test.ts", "test/walk-d.test.ts"]);
  assert.deepEqual(pick(["apps/web/src/pages/PageG.tsx"]), ["test/blind.test.ts", "test/walk-g.test.ts"]);
});

test("the reasons are explained on stderr, one line per test", () => {
  const root = fixture();
  try {
    mkdirSync(path.join(root, "scripts"), { recursive: true });
    for (const f of ["web-browser-tests.mjs", "related-tests-count.mjs"]) copyFileSync(path.join(scriptDir, f), path.join(root, "scripts", f));
    const run = (...args) => spawnSync(process.execPath, [path.join(root, "scripts/web-browser-tests.mjs"), ...args], { encoding: "utf8", env: { ...process.env, WEB_SHARED_NAMES: "", WEB_BROWSER_TESTS_EXPLAIN: "1" } });
    const r = run("apps/web/src/pages/PageB.tsx");
    assert.match(r.stderr, /^test\/page-b-render\.test\.tsx: imports a changed file/m);
    assert.match(r.stderr, /^test\/walk-b\.test\.ts: opens a route that shows a changed page \(beta\)/m);
    assert.match(run("apps/web/src/styles.css").stderr, /^ALL: apps\/web\/src\/styles\.css changed/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an import written in a comment does not make a page part of the shell", () => {
  // lazy-page.tsx names "./pages/PageA" in its doc comment; PageA would be a shell file if that counted
  assert.ok(!pick(["apps/web/src/pages/PageA.tsx"]).includes("test/walk-b.test.ts"));
});

test("a changed test is itself affected, and a test-only change leaves the whole-app tests out", () => {
  assert.deepEqual(pick(["apps/web/test/page-b-render.test.tsx"]), ["test/page-b-render.test.tsx"]);
  // a changed helper reaches the tests that import it
  assert.deepEqual(pick(["apps/web/test/real-page.ts"]), ["test/blind.test.ts", "test/walk-a.test.ts", "test/walk-b.test.ts", "test/walk-d.test.ts", "test/walk-g.test.ts"]);
  // a fixture the tests read by name
  assert.deepEqual(pick(["apps/web/test/fixtures/board.json"]), ["test/board-render.test.ts"]);
});

test("a change in another package reaches no browser test of the web", () => {
  assert.deepEqual(pick(["apps/server/src/app.ts", "apps/runner/Dockerfile", "docs/x.md"]), []);
});

test("shared code reaches the web files that use a name it exports, and what shows them", () => {
  assert.deepEqual(pick(["packages/shared/src/risk.ts"], { sharedNames: "RISK_TIERS" }), ["test/blind.test.ts", "test/hold-render.test.ts", "test/page-b-render.test.tsx", "test/vite-walk.test.ts", "test/walk-b.test.ts"]);
  // a name no web file uses reaches nothing
  assert.deepEqual(pick(["packages/shared/src/other.ts"], { sharedNames: "OTHER" }), []);
  // a shared change whose names are not known runs everything
  assert.equal(pick(["packages/shared/src/risk.ts"]), "ALL");
});

test("a change it cannot tie to files runs every browser test", () => {
  for (const f of ["apps/web/vite.config.ts", "apps/web/test/browser-setup.ts", "package.json", "pnpm-lock.yaml", "packages/shared/package.json"]) {
    assert.equal(pick([f], { sharedNames: "" }), "ALL", f);
  }
});

test("BOS-5015: a setupFile named in vite.config.ts still runs ALL browser tests even when a unit test imports it", () => {
  const root = fixture();
  try {
    writeFileSync(path.join(root, "apps/web/vite.config.ts"), 'export default { test: { setupFiles: ["./test/browser-setup.ts"] } };\n');
    writeFileSync(path.join(root, "apps/web/test/browser-setup-unit.test.ts"), 'import "./browser-setup";\nimport { chromium } from "playwright";\n');
    assert.equal(names(affectedBrowserTests(root, ["apps/web/test/browser-setup.ts"], { sharedNames: "" })), "ALL");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the command line prints ALL, or one file per line", () => {
  const root = fixture();
  try {
    // the script reads the repo it sits in: put a copy of it and its one import beside the fixture
    mkdirSync(path.join(root, "scripts"), { recursive: true });
    for (const f of ["web-browser-tests.mjs", "related-tests-count.mjs"]) copyFileSync(path.join(scriptDir, f), path.join(root, "scripts", f));
    const run = (...args) => spawnSync(process.execPath, [path.join(root, "scripts/web-browser-tests.mjs"), ...args], { encoding: "utf8", env: { ...process.env, WEB_SHARED_NAMES: "" } });
    assert.equal(run("apps/web/vite.config.ts").stdout, "ALL\n");
    assert.equal(run("apps/web/src/pages/PageB.tsx").stdout, "test/blind.test.ts\ntest/page-b-render.test.tsx\ntest/vite-walk.test.ts\ntest/walk-b.test.ts\n");
    const none = run("apps/server/src/app.ts");
    assert.equal(none.stdout, "");
    assert.equal(none.status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
