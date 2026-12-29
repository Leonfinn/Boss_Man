// BOS-5043: CI's web-browser job runs `pnpm install --frozen-lockfile --filter @boss-man/web...`, which installs only
// @boss-man/web and its declared workspace dependencies (@boss-man/shared). Any web source or test file that imports a
// sibling app directly pulls in packages that are not installed in that job and fails only on GitHub CI. Shared logic
// and wording belong in @boss-man/shared.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const webDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appsDir = resolve(webDir, "..");

const pkg = JSON.parse(readFileSync(join(webDir, "package.json"), "utf8")) as {
  name: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const allowedWorkspacePkgs = new Set(
  [pkg.name, ...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})].filter((n) =>
    n.startsWith("@boss-man/"),
  ),
);

function walkCodeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkCodeFiles(full));
    else if (/\.(?:ts|tsx|mts|js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

function extractSpecifiers(source: string): string[] {
  const clean = stripComments(source);
  const specs: string[] = [];
  const patterns = [
    /^[ \t]*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gm,
    /\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    for (const m of clean.matchAll(re)) {
      if (m[1]) specs.push(m[1]);
    }
  }
  return specs;
}

function findCrossAppImports(filePath: string, source: string): string[] {
  const bad: string[] = [];
  const dir = dirname(filePath);
  for (const spec of extractSpecifiers(source)) {
    if (spec.startsWith("@boss-man/")) {
      const pkgName = spec.split("/").slice(0, 2).join("/");
      if (!allowedWorkspacePkgs.has(pkgName)) {
        bad.push(`${relative(webDir, filePath)}: undeclared workspace import "${spec}" (move shared code to @boss-man/shared)`);
      }
      continue;
    }
    if (!spec.startsWith(".")) continue;
    const target = resolve(dir, spec);
    const relToApps = relative(appsDir, target);
    const relToWeb = relative(webDir, target);
    const insideApps = relToApps !== "" && !relToApps.startsWith("..") && !relToApps.startsWith("/");
    const insideWeb = relToWeb === "" || (!relToWeb.startsWith("..") && !relToWeb.startsWith("/"));
    if (insideApps && !insideWeb) {
      bad.push(`${relative(webDir, filePath)}: cross-app import "${spec}" resolves to apps/${relToApps} (move shared code to @boss-man/shared)`);
    }
  }
  return bad;
}

describe("web package stays within its declared dependencies (BOS-5043)", () => {
  it("no file in apps/web/src or apps/web/test imports a sibling app or an undeclared @boss-man/* package", () => {
    const files = [...walkCodeFiles(join(webDir, "src")), ...walkCodeFiles(join(webDir, "test"))];
    const violations = files.flatMap((file) => findCrossAppImports(file, readFileSync(file, "utf8")));
    expect(violations).toEqual([]);
  });

  it("flags both relative sibling-app imports and undeclared workspace imports, while allowing @boss-man/shared and assets", () => {
    const fakeTest = join(webDir, "test", "example.test.tsx");
    const sample = [
      'import { ok } from "@boss-man/shared";',
      'import { x } from "../src/App";',
      'import logo from "../../../assets/brand/boss-logo.webp";',
      ["import", '{ leaked } from "../../other-app/src/service";'].join(" "),
      ["import", '{ undeclared } from "@boss-man/other-app";'].join(" "),
      '// import { commented } from "../../commented-app/src/x";',
    ].join("\n");
    const found = findCrossAppImports(fakeTest, sample);
    expect(found).toHaveLength(2);
    expect(found[0]).toContain("../../other-app/src/service");
    expect(found[1]).toContain("@boss-man/other-app");
  });
});
