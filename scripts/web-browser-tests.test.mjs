// BOS-4294 (BOS-4291 F1): which of apps/web's browser tests a branch can affect. The merge check ran all of them (60 files on
// 30 Nov, 140 on 11 Dec) whenever apps/web changed at all.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { affectedBrowserTests } from "./web-browser-tests.mjs";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "web-browser-tests.mjs");

// A web app with: two pages (A imports a component, B does not), a component, a style sheet; a render test per page that imports it,
// a render test that reads the style sheet, a whole-app test (real-page), a test that opens the built app (dist), a test of a
// pure helper that is no browser test, a render test that imports a shared name, and a setup file no test imports.
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "web-browser-"));
  const w = (f, text) => {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), text);
  };
  w("apps/web/src/pages/PageA.tsx", 'import { Chip } from "../components/Chip";\nexport const PageA = () => Chip;\n');
  w("apps/web/src/pages/PageB.tsx", "export const PageB = 1;\n");
  w("apps/web/src/components/Chip.tsx", "export const Chip = 1;\n");
  w("apps/web/src/hold.ts", 'import { RISK_TIERS } from "@boss-man/shared";\nexport const hold = RISK_TIERS;\n');
  w("apps/web/src/styles.css", "body { margin: 0; }\n");
  w("apps/web/src/App.tsx", 'export const App = () => import("./pages/PageA");\n');
  w("apps/web/test/page-a-render.test.tsx", 'import { PageA } from "../src/pages/PageA";\nimport { chromium } from "playwright";\n');
  w("apps/web/test/page-b-render.test.tsx", 'import { PageB } from "../src/pages/PageB";\nimport { chromium } from "playwright";\n');
  w("apps/web/test/css-render.test.ts", 'import { chromium } from "playwright";\nreadFileSync(new URL("../src/styles.css", import.meta.url));\n');
  w("apps/web/test/walk.test.ts", 'import { launch } from "./real-page";\n');
  w("apps/web/test/built.test.ts", 'import { chromium } from "playwright";\nconst DIST = "dist";\n');
  w("apps/web/test/hold-render.test.ts", 'import { hold } from "../src/hold";\nimport { chromium } from "playwright";\n');
  w("apps/web/test/pure.test.ts", 'import { PageB } from "../src/pages/PageB";\n');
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

test("a changed component reaches the render tests of the pages that import it, and the whole-app tests", () => {
  const root = fixture();
  try {
    assert.deepEqual(names(affectedBrowserTests(root, ["apps/web/src/components/Chip.tsx"])), ["test/built.test.ts", "test/page-a-render.test.tsx", "test/walk.test.ts"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a changed page leaves the render tests of other pages and the style sheet test out", () => {
  const root = fixture();
  try {
    const got = names(affectedBrowserTests(root, ["apps/web/src/pages/PageB.tsx"]));
    assert.deepEqual(got, ["test/built.test.ts", "test/page-b-render.test.tsx", "test/walk.test.ts"]);
    assert.ok(!got.includes("test/pure.test.ts"), "a test that is no browser test is never listed here");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the style sheet reaches the test that reads it by path, not the ones that never name it", () => {
  const root = fixture();
  try {
    assert.deepEqual(names(affectedBrowserTests(root, ["apps/web/src/styles.css"])), ["test/built.test.ts", "test/css-render.test.ts", "test/walk.test.ts"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a changed test is itself affected, and a test-only change leaves the whole-app tests out", () => {
  const root = fixture();
  try {
    assert.deepEqual(names(affectedBrowserTests(root, ["apps/web/test/page-b-render.test.tsx"])), ["test/page-b-render.test.tsx"]);
    // a changed helper reaches the tests that import it
    assert.deepEqual(names(affectedBrowserTests(root, ["apps/web/test/real-page.ts"])), ["test/walk.test.ts"]);
    // a fixture the tests read by name
    assert.deepEqual(names(affectedBrowserTests(root, ["apps/web/test/fixtures/board.json"])), ["test/board-render.test.ts"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a change in another package reaches no browser test of the web", () => {
  const root = fixture();
  try {
    assert.deepEqual(names(affectedBrowserTests(root, ["apps/server/src/app.ts", "apps/runner/Dockerfile", "docs/x.md"])), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("shared code reaches the web files that use a name it exports, and their render tests", () => {
  const root = fixture();
  try {
    const got = names(affectedBrowserTests(root, ["packages/shared/src/risk.ts"], { sharedNames: "RISK_TIERS" }));
    assert.deepEqual(got, ["test/built.test.ts", "test/hold-render.test.ts", "test/walk.test.ts"]);
    // a name no web file uses reaches nothing
    assert.deepEqual(names(affectedBrowserTests(root, ["packages/shared/src/other.ts"], { sharedNames: "OTHER" })), []);
    // a shared change whose names are not known runs everything
    assert.equal(names(affectedBrowserTests(root, ["packages/shared/src/risk.ts"])), "ALL");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a change it cannot tie to files runs every browser test", () => {
  const root = fixture();
  try {
    for (const f of ["apps/web/vite.config.ts", "apps/web/test/browser-setup.ts", "package.json", "pnpm-lock.yaml", "packages/shared/package.json"]) {
      assert.equal(names(affectedBrowserTests(root, [f], { sharedNames: "" })), "ALL", f);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the command line prints ALL, or one file per line", () => {
  const root = fixture();
  try {
    // the script reads the repo it sits in, so run a copy of it and its one import beside the fixture
    mkdirSync(path.join(root, "scripts"), { recursive: true });
    for (const f of ["web-browser-tests.mjs", "related-tests-count.mjs"]) {
      writeFileSync(path.join(root, "scripts", f), spawnSync("cat", [path.join(path.dirname(script), f)], { encoding: "utf8" }).stdout);
    }
    const run = (...args) => spawnSync(process.execPath, [path.join(root, "scripts/web-browser-tests.mjs"), ...args], { encoding: "utf8", env: { ...process.env, WEB_SHARED_NAMES: "" } });
    assert.equal(run("apps/web/vite.config.ts").stdout, "ALL\n");
    assert.equal(run("apps/web/src/pages/PageB.tsx").stdout, "test/built.test.ts\ntest/page-b-render.test.tsx\ntest/walk.test.ts\n");
    assert.equal(run("apps/server/src/app.ts").stdout, "");
    assert.equal(run("apps/server/src/app.ts").status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
