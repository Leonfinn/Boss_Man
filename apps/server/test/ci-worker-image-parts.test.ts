// BOS-4826: ci.yml's check-worker-image job runs the project's typecheck and tests in two parts on two machines, because the
// whole suite no longer fits one machine's time limit. A split can lose tests without anyone noticing (a package in neither
// part is simply not run, and the job is green), so this test holds the parts to: one named package, and everything else.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = fileURLToPath(new URL("../../../", import.meta.url));
type Step = { name?: string; run?: string; env?: Record<string, string> };
type Job = { strategy?: { "fail-fast"?: boolean; matrix?: { include?: Array<{ part: string; packages: string }> } }; steps?: Step[] };

const job = (parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, Job> }).jobs["check-worker-image"]!;
const testStep = (job.steps ?? []).find((s) => /docker run[\s\S]*pnpm -r/.test(s.run ?? ""))!;

/** Every workspace package's name, from the folders pnpm-workspace.yaml lists (each is `<folder>/*`). */
function workspacePackages(): string[] {
  const { packages } = parse(readFileSync(join(root, "pnpm-workspace.yaml"), "utf8")) as { packages: string[] };
  return packages
    .flatMap((glob) => {
      if (!/^[\w-]+\/\*$/.test(glob)) throw new Error(`pnpm-workspace.yaml has "${glob}", which this test can't list: teach it the new shape`);
      const folder = join(root, glob.slice(0, -2));
      return readdirSync(folder).map((d) => join(folder, d, "package.json"));
    })
    .filter((f) => existsSync(f))
    .map((f) => (JSON.parse(readFileSync(f, "utf8")) as { name: string }).name)
    .sort();
}

/** The packages one part runs: `name` is that package, `!name` is every other one. Any other filter is refused. */
function selected(filter: string, all: string[]): string[] {
  const m = /^(!?)(@[\w-]+\/[\w-]+)$/.exec(filter);
  if (!m) throw new Error(`the filter "${filter}" is neither a package name nor !<a package name>`);
  return m[1] ? all.filter((n) => n !== m[2]) : all.filter((n) => n === m[2]);
}

/** What is wrong with a set of parts: a package run by none of them, or by more than one, or a part that runs nothing. */
function faults(filters: string[], all: string[]): string[] {
  const parts = filters.map((f) => selected(f, all));
  return [
    ...all.map((n) => [n, parts.filter((p) => p.includes(n)).length] as const).filter(([, times]) => times !== 1).map(([n, times]) => `${n} runs in ${times} parts`),
    ...filters.filter((_, i) => parts[i]!.length === 0).map((f) => `the part "${f}" runs nothing`),
  ];
}

describe("the check worker image job's two parts (BOS-4826)", () => {
  const all = workspacePackages();
  const filters = (job.strategy?.matrix?.include ?? []).map((p) => p.packages);

  it("run every workspace package once between them, and one part's failure doesn't stop the other", () => {
    expect(all).toContain("@boss-man/server");
    expect(filters.length).toBeGreaterThan(1);
    expect(faults(filters, all)).toEqual([]);
    expect(job.strategy?.["fail-fast"]).toBe(false);
  });

  it("a new package is run without editing the workflow", () => {
    expect(faults(filters, [...all, "@boss-man/brand-new"])).toEqual([]);
  });

  it("catches a package left out, one run twice and a renamed one", () => {
    expect(faults(["@boss-man/a", "@boss-man/b"], ["@boss-man/a", "@boss-man/b", "@boss-man/c"])).toEqual(["@boss-man/c runs in 0 parts"]);
    expect(faults(["@boss-man/a", "!@boss-man/b"], ["@boss-man/a", "@boss-man/b"])).toEqual(["@boss-man/a runs in 2 parts", "@boss-man/b runs in 0 parts"]);
    expect(faults(["@boss-man/old", "!@boss-man/old"], ["@boss-man/a"])).toEqual(['the part "@boss-man/old" runs nothing']);
  });

  it("the typecheck and the tests both run the part's own packages, and a filter that matches nothing fails", () => {
    expect(testStep.env?.PACKAGES).toBe("${{ matrix.packages }}");
    expect(testStep.run).toContain('-e "PACKAGES=$PACKAGES"');
    const commands = testStep.run!.split("\n").filter((l) => /^\s*pnpm -r /.test(l));
    expect(commands.map((l) => / (typecheck|test);/.exec(l)?.[1])).toEqual(["typecheck", "test"]);
    for (const c of commands) {
      expect(c).toContain('--filter="$PACKAGES"');
      expect(c).toContain("--fail-if-no-match");
      expect(c).toContain("--no-bail");
    }
  });

  it("writes each package's minutes as one note, slowest first, and stays silent when there is no summary", () => {
    const script = /node -e '\n([\s\S]*?)\n\s*' "\$work\/repo\/pnpm-exec-summary\.json" \|\| true/.exec(testStep.run!)?.[1];
    expect(script).toBeTruthy();
    // A ' inside the script would end bash's quote early, which node alone never sees.
    expect(script).not.toContain("'");
    expect(() => execFileSync("bash", ["-n"], { input: testStep.run!, stdio: ["pipe", "pipe", "pipe"] })).not.toThrow();
    const ws = mkdtempSync(join(tmpdir(), "ci-worker-parts-"));
    try {
      const run = (file: string) => execFileSync("node", ["-e", script!, join(ws, file)], { encoding: "utf8" });
      writeFileSync(
        join(ws, "summary.json"),
        JSON.stringify({
          executionStatus: {
            "/w/repo/apps/site": { status: "passed", duration: 90_000 },
            "/w/repo/apps/web": { status: "failure", duration: 1_080_000 },
            "/w/repo/packages/shared": { status: "queued" },
          },
        }),
      );
      expect(run("summary.json")).toBe("::notice title=check worker image: test minutes by package::apps/web 18.0 | apps/site 1.5 | packages/shared 0.0\n");
      expect(run("missing.json")).toBe("");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
