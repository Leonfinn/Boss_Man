// BOS-3411: check-quick runs the server tests that call a route the branch changes. route-tests.mjs picks them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { callsRoute, changedLines, exportDecls, importsFile, routeDecls } from "./route-tests.mjs";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "route-tests.mjs");

const ROUTES = `import { setPay } from "../services/pay.js";
export function agentRoutes(owner) {
  owner.get("/api/agents", async () => list());
  owner.patch("/api/agents/:id", async (req) => {
    const b = req.body;
    return setPay(b);
  });
  owner.get("/api/agents/:id/runs", async () => []);
  owner.post(\`/api/\${kind}/x\`, async () => 1);
}

function helperBelow() {
  return 2;
}
`;

test("routeDecls: each route runs to the next one or the end of the registering function; a built path is left out", () => {
  const r = routeDecls(ROUTES);
  assert.deepEqual(
    r.map((x) => [x.method, x.path, x.start, x.end]),
    [
      ["GET", "/api/agents", 3, 3],
      ["PATCH", "/api/agents/:id", 4, 7],
      ["GET", "/api/agents/:id/runs", 8, 10],
    ],
  );
});

test("exportDecls: top-level exported values with their lines; types and private helpers left out", () => {
  const text = `import x from "y";
export async function setPay(b) {
  return b;
}
function inner() {}
export const RATE = 2;
export type T = number;
`;
  assert.deepEqual(
    exportDecls(text).map((d) => [d.name, d.start, d.end]),
    [
      ["setPay", 2, 4],
      ["RATE", 6, 6],
    ],
  );
});

test("changedLines: both sides of each hunk; a pure add or delete marks only the side that has lines", () => {
  const diff = `diff --git a/apps/server/src/a.ts b/apps/server/src/a.ts
--- a/apps/server/src/a.ts
+++ b/apps/server/src/a.ts
@@ -5 +5,2 @@ x
@@ -9,2 +10,0 @@ y
@@ -20,0 +21 @@ z
`;
  const m = changedLines(diff).get("apps/server/src/a.ts");
  assert.deepEqual([...m.old].sort((a, b) => a - b), [5, 9, 10]);
  assert.deepEqual([...m.new].sort((a, b) => a - b), [5, 6, 21]);
});

test("callsRoute: method and path, a :param as a template, literal or concatenation; a longer path or another method does not match", () => {
  const p = "/api/agents/:id";
  assert.ok(callsRoute('await c.req("PATCH", `/api/agents/${c.worker.id}`, {});', "PATCH", p));
  assert.ok(callsRoute('app.inject({\n  method: "PATCH",\n  url: "/api/agents/" + id,\n});', "PATCH", p));
  assert.ok(callsRoute('await request(app).patch("/api/agents/abc?x=1")', "PATCH", p));
  assert.ok(!callsRoute('await c.req("PATCH", `/api/agents/${id}/runs`, {});', "PATCH", p), "a longer path");
  assert.ok(!callsRoute('await c.req("POST", `/api/agents/${id}`, {});', "PATCH", p), "another method");
  assert.ok(!callsRoute("// PATCH /api/agents/:id in a comment", "PATCH", p), "no quoted path");
  // inject's method defaults to GET: a path with no method on its line is a GET.
  assert.ok(callsRoute("const r = await app.inject({ url: `/api/agents/${id}/runs` });", "GET", "/api/agents/:id/runs"));
  assert.ok(!callsRoute('app.inject({ method: "DELETE", url: `/api/agents/${id}/runs` });', "GET", "/api/agents/:id/runs"));
});

test("importsFile: a relative import by base name, with or without a .js suffix", () => {
  assert.ok(importsFile('import { setPay } from "../services/pay.js";', "apps/server/src/services/pay.ts"));
  assert.ok(!importsFile('import { setPay } from "../services/payroll.js";', "apps/server/src/services/pay.ts"));
});

// A repo: one route file, one service, and tests calling the routes. Each case changes one thing on a branch.
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "route-tests-"));
  const w = (f, text) => {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), text);
  };
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root, encoding: "utf8" });
  w("apps/server/src/routes/agents.ts", ROUTES);
  w("apps/server/src/services/pay.ts", "export function setPay(b) {\n  return b;\n}\n\nexport function other() {\n  return 1;\n}\n");
  w("apps/server/test/dashboard.test.ts", 'it("x", async () => {\n  await c.req("PATCH", `/api/agents/${id}`, { pay: 1 });\n});\n');
  w("apps/server/test/runs.test.ts", "it(\"x\", async () => {\n  await app.inject({ url: `/api/agents/${id}/runs` });\n});\n");
  w("apps/server/test/list.test.ts", 'it("x", async () => {\n  await app.inject({ method: "GET", url: "/api/agents" });\n});\n');
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  git("checkout", "-q", "-b", "feature");
  const run = () => {
    const r = spawnSync(process.execPath, [script, "main"], { cwd: root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  return { root, w, git, run };
}

test("a changed handler picks the tests calling that route, and only those", () => {
  const f = fixture();
  try {
    f.w("apps/server/src/routes/agents.ts", ROUTES.replace("const b = req.body;", "const b = confirm(req.body);"));
    f.git("commit", "-qam", "confirm");
    assert.equal(f.run(), "test/dashboard.test.ts\tPATCH /api/agents/:id\tits handler changed in apps/server/src/routes/agents.ts\n");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a deleted route counts by its old path; a change above the first route picks nothing", () => {
  const f = fixture();
  try {
    f.w("apps/server/src/routes/agents.ts", ROUTES.replace('  owner.get("/api/agents/:id/runs", async () => []);\n', "").replace("import {", "// x\nimport {"));
    f.git("commit", "-qam", "drop runs");
    assert.equal(f.run(), "test/runs.test.ts\tGET /api/agents/:id/runs\tits handler changed in apps/server/src/routes/agents.ts\n");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a changed service export picks the routes calling it in a file importing the service; an unused export picks none", () => {
  const f = fixture();
  try {
    f.w("apps/server/src/services/pay.ts", "export function setPay(b) {\n  return { ...b, ok: true };\n}\n\nexport function other() {\n  return 1;\n}\n");
    f.git("commit", "-qam", "pay");
    assert.equal(f.run(), "test/dashboard.test.ts\tPATCH /api/agents/:id\tits handler calls setPay, changed in apps/server/src/services/pay.ts\n");
    f.w("apps/server/src/services/pay.ts", "export function setPay(b) {\n  return b;\n}\n\nexport function other() {\n  return 2;\n}\n");
    f.git("commit", "-qam", "back, and other");
    assert.equal(f.run(), "");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
