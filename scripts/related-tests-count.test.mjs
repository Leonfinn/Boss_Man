// BOS-3145: check-quick's broad() asks related-tests-count.mjs how many tests `vitest related` would reach, so a short list
// holding a file most of the suite imports (db/schema.ts) is judged broad, and runs its nearest tests instead.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nearTests, packageWideFiles, relatedTestCount, relatedTests } from "./related-tests-count.mjs";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "related-tests-count.mjs");

// A package where db/schema.ts is a hub (imported by 4 tests directly and by app.ts), app.ts is imported by 3 more tests,
// services/a.ts is reached only through app.ts plus one direct test, and leaf.ts by one test.
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "related-count-"));
  const w = (f, text) => {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), text);
  };
  w("src/db/schema.ts", "export const t = 1;\n");
  w("src/services/a.ts", 'import { t } from "../db/schema.js";\nexport const a = t;\n');
  w("src/app.ts", 'import { a } from "./services/a.js";\nexport * from "./db/schema";\nexport const app = a;\n');
  w("src/leaf.ts", "export const leaf = 1;\n");
  w("src/dir/index.ts", "export const idx = 1;\n");
  for (const i of [1, 2, 3, 4]) w(`test/schema${i}.test.ts`, `import { t } from "../src/db/schema.js";\n`);
  for (const i of [1, 2, 3]) w(`test/app${i}.test.ts`, `const { app } = await import("../src/app.js");\n`);
  w("test/a.test.ts", "import { a } from '../src/services/a';\n");
  w("test/leaf.test.ts", 'const leaf = require("../src/leaf.ts");\n');
  w("test/dir.test.ts", 'import { idx } from "../src/dir";\n');
  w("test/helpers/db.ts", 'export { t } from "../../src/db/schema.js";\n');
  w("test/via-helper.test.ts", 'import { t } from "./helpers/db.js";\n');
  // A package import and a missing file are not followed (and don't throw).
  w("test/other.test.ts", 'import { x } from "@boss-man/shared";\nimport { y } from "./gone.js";\n');
  return root;
}

test("relatedTestCount follows imports at any depth, through .js suffixes, folders, import() and require()", () => {
  const root = fixture();
  try {
    assert.equal(relatedTestCount(root, ["src/leaf.ts"]), 1);
    assert.equal(relatedTestCount(root, ["src/dir/index.ts"]), 1);
    // a.ts: its own test, and the three app tests through app.ts.
    assert.equal(relatedTestCount(root, ["src/services/a.ts"]), 4);
    // schema.ts: 4 direct, 1 through a test helper, 1 through a.ts, 3 through app.ts.
    assert.equal(relatedTestCount(root, ["src/db/schema.ts"]), 9);
    // A changed test counts itself; a file that is not there counts nothing.
    assert.equal(relatedTestCount(root, ["test/other.test.ts", "src/gone.ts"]), 1);
    assert.equal(relatedTestCount(root, ["src/leaf.ts", "test/leaf.test.ts"]), 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("nearTests: the branch's own tests first, then direct importers, never a hub's, capped", () => {
  const root = fixture();
  try {
    // schema.ts has 4 direct test importers: over a hub limit of 3 they are left out; a.ts's one direct test stays.
    assert.deepEqual(nearTests(root, ["src/db/schema.ts", "src/services/a.ts", "test/other.test.ts"], { hubTests: 3 }), {
      files: ["test/other.test.ts", "test/a.test.ts"],
      total: 2,
    });
    // Under the hub limit its direct tests are near (the one through a helper is not direct).
    assert.deepEqual(nearTests(root, ["src/db/schema.ts"], { hubTests: 50 }).files, ["test/schema1.test.ts", "test/schema2.test.ts", "test/schema3.test.ts", "test/schema4.test.ts"]);
    assert.deepEqual(nearTests(root, ["src/db/schema.ts", "test/leaf.test.ts"], { max: 2 }), { files: ["test/leaf.test.ts", "test/schema1.test.ts"], total: 5 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("relatedTests and --list name the files the count counts (BOS-3878: later steps of a check leave them out)", () => {
  const root = fixture();
  try {
    // a.ts: its own test, and the three app tests through app.ts; paths are relative to the package, sorted, tests only.
    assert.deepEqual(relatedTests(root, ["src/services/a.ts"]), ["test/a.test.ts", "test/app1.test.ts", "test/app2.test.ts", "test/app3.test.ts"]);
    assert.equal(relatedTests(root, ["src/db/schema.ts"]).length, relatedTestCount(root, ["src/db/schema.ts"]));
    assert.deepEqual(relatedTests(root, ["src/gone.ts"]), []);
    const listed = spawnSync("node", [script, "--list", root, "src/leaf.ts", "src/dir/index.ts"], { encoding: "utf8" });
    assert.equal(listed.status, 0);
    assert.equal(listed.stdout, "test/dir.test.ts\ntest/leaf.test.ts\n");
    // Nothing reached: no output, still exit 0, so the caller's list is simply empty.
    const none = spawnSync("node", [script, "--list", root, "src/gone.ts"], { encoding: "utf8" });
    assert.deepEqual([none.status, none.stdout], [0, ""]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the command line prints the count, or with --near the uncapped count then the files", () => {
  const root = fixture();
  try {
    const run = (args, env = {}) => spawnSync("node", [script, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
    assert.equal(run([root, "src/services/a.ts"]).stdout, "4\n");
    const near = run(["--near", root, "src/db/schema.ts", "src/leaf.ts"], { CHECK_QUICK_HUB_TESTS: "3", CHECK_QUICK_NEAR_MAX: "1" });
    assert.equal(near.status, 0);
    assert.equal(near.stdout, "1\ntest/leaf.test.ts\n");
    // No package dir: usage, exit 2.
    assert.equal(run([]).status, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("BOS-5015: vite/vitest config and configured setupFiles/globalSetup count every test in the package", () => {
  const root = fixture();
  const w = (f, text) => {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), text);
  };
  try {
    w("vite.config.ts", 'import { helper } from "./build-helper";\nexport default { test: { setupFiles: ["./test/setup.ts"], globalSetup: ["test/global.ts"] }, helper };\n');
    w("vitest.config.ts", 'import viteConfig from "./vite.config";\nexport default viteConfig;\n');
    w("build-helper.ts", "export const helper = 1;\n");
    w("test/setup-dep.ts", "export const dep = 1;\n");
    w("test/setup.ts", 'import { dep } from "./setup-dep";\nimport type { leaf } from "../src/leaf";\nexport const s = dep;\n');
    w("test/global.ts", "export default function () {}\n");
    w("test/setup-unit.test.ts", 'import { s } from "./setup";\nexport const x = s;\n');

    const total = relatedTests(root, ["vite.config.ts"]).length;
    assert.equal(total, 13, "all 13 test files in the fixture");
    assert.equal(relatedTestCount(root, ["vitest.config.ts"]), total);
    assert.equal(relatedTestCount(root, ["build-helper.ts"]), total);
    assert.equal(relatedTestCount(root, ["test/setup.ts"]), total);
    assert.equal(relatedTestCount(root, ["test/setup-dep.ts"]), total);
    assert.equal(relatedTestCount(root, ["test/global.ts"]), total);
    // Type-only import in setup.ts does not pull src/leaf.ts into packageWideFiles (so it stays well under the whole suite).
    assert.ok(!packageWideFiles(root).has(path.resolve(root, "src/leaf.ts")));
    assert.ok(relatedTestCount(root, ["src/leaf.ts"]) < total);
    // nearTests still picks only the branch's own test and direct importers, never the whole suite.
    assert.deepEqual(nearTests(root, ["vite.config.ts", "test/setup.ts", "test/setup-unit.test.ts"]), {
      files: ["test/setup-unit.test.ts"],
      total: 1,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
