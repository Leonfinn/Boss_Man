#!/usr/bin/env node
// BOS-3411: the server test files that call a route whose handler the branch changes, for check-quick.
//
// BOS-3335 added a confirm step to PATCH /api/agents/:id. dashboard.test.ts, an older test that PATCHes an agent straight to
// pay-as-you-go, imports neither the route file nor the service (it goes through app.ts, a hub the related run skips), so the
// quick check never ran it and GitHub failed it after three approvals. So check-quick also runs every server test that calls
// a changed route by method and path.
//
// Usage: node scripts/route-tests.mjs <base ref>
// Prints one line per (test file, route): "<test file relative to apps/server>\t<METHOD /path>\t<why>", sorted.
//
// Which routes count as changed:
//   1. a route declared in a server source file (`<x>.get|post|put|patch|delete("/path", ...)`) whose handler holds a line
//      the branch added, changed or removed. A handler runs from its declaration to the next declaration or to the first
//      line starting with "}" (the end of the function registering the routes), whichever is first. Both sides are read:
//      the branch's file for added lines, main's file for removed ones (so a renamed or deleted route counts by its old path);
//   2. a route whose handler uses, as a word, an exported function, const or class of a changed file under src/services/
//      whose definition the branch changed, when the route's file imports that service file (by name, as check-quick's
//      whole_repo_imports). "The service it calls directly": a service reached through another service is not followed.
// Lines above a file's first route (imports, helpers) pick no route: the related run covers those through imports.
//
// Which tests call a route: a test file under apps/server (src/ or test/) with a line naming the route's path, where a
// ":param" is any text without a slash or quote (`${id}`, a literal id, or a string ended for "+ id"), and the path ends there
// (a quote, "?" or "#"), so /api/agents/:id does not match /api/agents/:id/runs. The method must be named within 3 lines
// above to 1 below ("PATCH" in quotes, or .patch( ); a GET route also matches a line naming no method (inject's default).
// Known limits: a path built from pieces or held in a variable, and a route declared with a built path (`${base}/x`).
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const SERVER = "apps/server";
const METHODS = ["get", "post", "put", "patch", "delete"];
const DECL = /\b[A-Za-z_$][\w$]*\.(get|post|put|patch|delete)\(\s*(["'`])(\/[^"'`]*)\2/;
const TEST = /\.(test|spec)\.(ts|tsx|mts)$/;
const SOURCE = /\.(ts|tsx|mts)$/;

/** The routes a file declares: [{ method: "PATCH", path, start, end }], lines 1-based and inclusive. */
export function routeDecls(text) {
  const lines = text.split("\n");
  const out = [];
  lines.forEach((l, i) => {
    const m = DECL.exec(l);
    if (m && !m[3].includes("${")) out.push({ method: m[1].toUpperCase(), path: m[3], start: i + 1, end: lines.length });
  });
  for (let k = 0; k < out.length; k++) {
    const next = k + 1 < out.length ? out[k + 1].start - 1 : lines.length;
    let end = next;
    for (let i = out[k].start; i < next; i++) {
      if (/^\}/.test(lines[i])) {
        end = i + 1;
        break;
      }
    }
    out[k].end = end;
  }
  return out;
}

/** The top-level exported names a file defines, with the lines their definition covers (to the next top-level line). */
export function exportDecls(text) {
  const lines = text.split("\n");
  const top = /^(export\s+)?(default\s+)?(declare\s+)?(async\s+)?(function\*?|const|let|var|class|abstract\s+class|enum|interface|type)\s+([A-Za-z_$][\w$]*)/;
  const starts = [];
  lines.forEach((l, i) => {
    const m = top.exec(l);
    if (m) starts.push({ exported: !!m[1], kind: m[5], name: m[6], start: i + 1 });
  });
  return starts
    .map((s, k) => ({ ...s, end: k + 1 < starts.length ? starts[k + 1].start - 1 : lines.length }))
    .filter((s) => s.exported && s.kind !== "interface" && s.kind !== "type");
}

/** A unified diff (-U0) → Map<file, { old: Set<line>, new: Set<line> }>: the lines removed (old) and added (new). */
export function changedLines(diff) {
  const out = new Map();
  let cur = null;
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git ")) {
      const f = l.split(" ")[3]?.replace(/^b\//, "");
      cur = { old: new Set(), new: new Set() };
      out.set(f, cur);
      continue;
    }
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (!h || !cur) continue;
    // A side with no lines (a pure add or delete) marks nothing there: the other side holds the change, and marking the line
    // it sits after would pick the route above it.
    const add = (set, start, count) => {
      for (let i = 0; i < count; i++) set.add(start + i);
    };
    add(cur.old, Number(h[1]), h[2] === undefined ? 1 : Number(h[2]));
    add(cur.new, Number(h[3]), h[4] === undefined ? 1 : Number(h[4]));
  }
  return out;
}

const hits = (span, lines) => [...lines].some((n) => n >= span.start && n <= span.end);

/** A RegExp matching a route path in test code; ":param" is any text without a slash or quote. */
export function pathPattern(p) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = p
    .split("/")
    .map((seg) => (seg.startsWith(":") ? "[^/\"'`?#\\s]*" : seg === "*" ? "[^\"'`]*" : esc(seg)))
    .join("/");
  return new RegExp(`["'\`]${body}(["'\`?#]|$)`);
}

/** Whether a test's text calls the route: the path on a line, its method named within 3 lines above to 1 below. */
export function callsRoute(text, method, p) {
  const re = pathPattern(p);
  const lines = text.split("\n");
  const named = new RegExp(`["'\`]${method}["'\`]|\\.${method.toLowerCase()}\\(`);
  const any = new RegExp(`["'\`](${METHODS.join("|").toUpperCase()})["'\`]|\\.(${METHODS.join("|")})\\(`);
  for (let i = 0; i < lines.length; i++) {
    if (!re.test(lines[i])) continue;
    const near = lines.slice(Math.max(0, i - 3), i + 2).join("\n");
    if (named.test(near)) return true;
    if (method === "GET" && !any.test(lines[i])) return true;
  }
  return false;
}

/** The changed routes: Map<"METHOD /path", why>. files: [{ file, oldText, newText, lines: { old, new } }], repo paths. */
export function changedRoutes(files) {
  const routes = new Map();
  const add = (key, why) => {
    if (!routes.has(key)) routes.set(key, why);
  };
  // 1. handlers changed in place.
  for (const f of files) {
    for (const [text, lines] of [
      [f.newText, f.lines.new],
      [f.oldText, f.lines.old],
    ]) {
      if (!text) continue;
      for (const r of routeDecls(text)) if (hits(r, lines)) add(`${r.method} ${r.path}`, `its handler changed in ${f.file}`);
    }
  }
  // 2. a changed export of a service, used by a route of a file importing that service.
  const svc = files.filter((f) => f.file.startsWith(`${SERVER}/src/services/`) && !TEST.test(f.file));
  const names = [];
  for (const f of svc) {
    const seen = new Set();
    for (const [text, lines] of [
      [f.newText, f.lines.new],
      [f.oldText, f.lines.old],
    ]) {
      if (!text) continue;
      for (const d of exportDecls(text)) {
        if (!hits(d, lines) || seen.has(d.name)) continue;
        seen.add(d.name);
        names.push({ name: d.name, file: f.file });
      }
    }
  }
  return { routes, serviceNames: names };
}

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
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
  return out;
}

/** Whether a file's text imports a file by its base name (relative, .js suffix, import() or require()), as check-quick does. */
export function importsFile(text, file) {
  const b = path.basename(file).replace(/\.[^.]+$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(from|import|require)[\\s(]*["']([^"']*[/#])?${b}(\\.(js|jsx|ts|tsx|mjs|mts))?["']`).test(text);
}

/** The whole pick, over a server tree at `root` (repo root): [{ test, route, why }]. */
export function pick(root, files) {
  const { routes, serviceNames } = changedRoutes(files);
  const all = walk(path.join(root, SERVER, "src"), []).concat(walk(path.join(root, SERVER, "test"), []));
  const read = (f) => {
    try {
      return readFileSync(f, "utf8");
    } catch {
      return "";
    }
  };
  if (serviceNames.length) {
    for (const f of all) {
      if (TEST.test(f)) continue;
      const text = read(f);
      const decls = routeDecls(text);
      if (!decls.length) continue;
      const lines = text.split("\n");
      for (const s of serviceNames) {
        if (!importsFile(text, s.file)) continue;
        const word = new RegExp(`\\b${s.name.replace(/\$/g, "\\$")}\\b`);
        for (const r of decls) {
          if (lines.slice(r.start - 1, r.end).some((l) => word.test(l))) {
            const key = `${r.method} ${r.path}`;
            if (!routes.has(key)) routes.set(key, `its handler calls ${s.name}, changed in ${s.file}`);
          }
        }
      }
    }
  }
  const out = [];
  if (!routes.size) return out;
  for (const f of all) {
    if (!TEST.test(f)) continue;
    const text = read(f);
    for (const [key, why] of routes) {
      const [method, p] = key.split(" ");
      if (callsRoute(text, method, p)) out.push({ test: path.relative(path.join(root, SERVER), f), route: key, why });
    }
  }
  return out.sort((a, b) => (a.test === b.test ? a.route.localeCompare(b.route) : a.test.localeCompare(b.test)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const base = process.argv[2] || "origin/main";
  const git = (...a) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  const show = (ref, f) => {
    try {
      return git("show", `${ref}:${f}`);
    } catch {
      return "";
    }
  };
  const mergeBase = git("merge-base", base, "HEAD").trim();
  const diff = git("diff", "-U0", "--no-color", "--no-ext-diff", `${base}...HEAD`, "--", `${SERVER}/src`);
  const files = [...changedLines(diff)]
    .filter(([f]) => SOURCE.test(f) && !TEST.test(f))
    .map(([file, lines]) => ({ file, lines, oldText: show(mergeBase, file), newText: show("HEAD", file) }));
  for (const r of pick(process.cwd(), files)) process.stdout.write(`${r.test}\t${r.route}\t${r.why}\n`);
}
