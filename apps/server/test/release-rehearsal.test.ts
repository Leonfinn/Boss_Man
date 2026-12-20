// BOS-4148: the Release rehearsal is release.yml itself with its writes switched off, so the owner's press never meets a step
// that no run has tried. These checks keep it that way: which runs are rehearsals (and that a mistake can only ever rehearse),
// that the rehearsal skips exactly the steps that publish and nothing else, that every step that could write is guarded, and
// that the watcher and the install test treat a rehearsal as its own thing.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { AGENT_TEMPLATES } from "@boss-man/shared";
import { REHEARSAL_RUN_NAME } from "../src/services/git-hosts.js";

const read = (p: string) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
const text = read(".github/workflows/release.yml");

type Step = { name?: string; if?: string; run?: string; uses?: string; env?: Record<string, string> };
type Job = { if?: string; needs?: string | string[]; env?: Record<string, string>; steps?: Step[]; outputs?: Record<string, string> };
type Workflow = {
  "run-name": string;
  on: { schedule: Array<{ cron: string }>; push: { branches: string[]; paths: string[] }; workflow_dispatch: { inputs: Record<string, { type: string; default: unknown }> } };
  concurrency: { group: string; "cancel-in-progress": string };
  jobs: Record<string, Job>;
};
const wf = parse(text) as Workflow;
const expr = (s: string) => s.replace(/^\s*\$\{\{\s*/, "").replace(/\s*\}\}\s*$/, "");

/** The same `a == 'x' && ...` condition, run in JavaScript: GitHub's operators used here are JavaScript's too. */
function evaluate(expression: string, ctx: { event: string; schedule?: string; rehearsal?: boolean }): unknown {
  const js = expr(expression)
    .replace(/contains\(fromJSON\('(\[[^']*\])'\),\s*github\.event\.schedule\)/g, "JSON.parse('$1').includes(ctx.schedule ?? '')")
    .replace(/github\.event_name/g, "ctx.event")
    .replace(/github\.event\.schedule/g, "(ctx.schedule ?? '')")
    .replace(/inputs\.rehearsal/g, "(ctx.rehearsal ?? false)")
    .replace(/==/g, "===")
    .replace(/!=/g, "!==");
  return new Function("ctx", `return (${js});`)(ctx);
}

const DAILY = "17 5 * * *";
const WEEKLY = ["23 10 * * 2", "41 3 * * 3,4,5"];
const cases: Array<[string, { event: string; schedule?: string; rehearsal?: boolean }, boolean]> = [
  ["a push to main", { event: "push" }, true],
  ["the daily line", { event: "schedule", schedule: DAILY }, true],
  ["Run workflow with the rehearsal ticked", { event: "workflow_dispatch", rehearsal: true }, true],
  ["Run workflow without the tick (the owner's press)", { event: "workflow_dispatch", rehearsal: false }, false],
  ["the Tuesday line", { event: "schedule", schedule: WEEKLY[0] }, false],
  ["the Wednesday to Friday line", { event: "schedule", schedule: WEEKLY[1] }, false],
  ["an event nobody planned for", { event: "repository_dispatch" }, true],
  // A new schedule line can only rehearse until its text is put in the REHEARSAL expression on purpose.
  ["a schedule line nobody planned for", { event: "schedule", schedule: "1 2 * * *" }, true],
];

describe("which runs are rehearsals", () => {
  it("keeps the daily line, and the weekly lines, in the schedule", () => {
    const crons = wf.on.schedule.map((s) => s.cron);
    expect(crons).toContain(DAILY);
    for (const w of WEEKLY) expect(crons).toContain(w);
  });

  it("uses one condition for the run name, the concurrency group and the REHEARSAL setting", () => {
    const resolve = wf.jobs.resolve!;
    for (const [what, ctx, rehearsal] of cases) {
      const fromEnv = evaluate(resolve.env!.REHEARSAL!, ctx);
      const name = evaluate(wf["run-name"], ctx);
      const group = evaluate(wf.concurrency.group, ctx);
      expect({ what, fromEnv }, what).toEqual({ what, fromEnv: rehearsal ? "1" : "0" });
      expect({ what, name }, what).toEqual({ what, name: rehearsal ? REHEARSAL_RUN_NAME : "Release" });
      expect({ what, group }, what).toEqual({ what, group: rehearsal ? "release-rehearsal" : "release-images" });
    }
  });

  it("releases for exactly the weekly lines the schedule holds, and rehearses for every other line in it", () => {
    for (const { cron } of wf.on.schedule) {
      const real = evaluate(wf.jobs.resolve!.env!.REHEARSAL!, { event: "schedule", schedule: cron }) === "0";
      expect(real, cron).toBe(WEEKLY.includes(cron));
    }
  });

  it("only a push replaces a running rehearsal, and a rehearsal never joins the group a press waits in", () => {
    expect(expr(wf.concurrency["cancel-in-progress"])).toBe("github.event_name == 'push'");
    expect(wf.concurrency.group).toContain("'release-images'");
    expect(wf.concurrency.group).toContain("'release-rehearsal'");
  });

  it("starts on a push to main that touches the Release workflow, its scripts or its files, and on the CHANGELOG", () => {
    expect(wf.on.push.branches).toEqual(["main"]);
    const paths = wf.on.push.paths;
    for (const p of [".github/workflows/release.yml", "scripts/release-*.sh", "scripts/publish-images.sh", "scripts/install-images.sh", "scripts/render-image-env.sh", "scripts/changelog-label*.sh", "docker-compose.images.yml", "deploy/penpot.yml", "CHANGELOG.md"]) {
      expect(paths, p).toContain(p);
    }
    // Every script and file the Release steps name must be a start path, so a change to one of them is rehearsed.
    const used = new Set<string>();
    for (const m of text.matchAll(/scripts\/[a-z0-9-]+\.sh/g)) used.add(m[0]);
    const covered = (file: string) => paths.some((p) => (p.includes("*") ? new RegExp(`^${p.replace(/\./g, "\\.").replace(/\*/g, "[^/]*")}$`).test(file) : p === file));
    expect([...used].filter((f) => !covered(f)).sort()).toEqual([]);
  });

  it("is never started from a branch other than main", () => {
    expect(wf.jobs.resolve!.if).toContain("github.ref == 'refs/heads/main'");
  });

  it("offers an unticked 'rehearsal' box on Run workflow", () => {
    expect(wf.on.workflow_dispatch.inputs.rehearsal).toMatchObject({ type: "boolean", default: false });
  });
});

describe("the steps are one list for both", () => {
  const stepsOf = (job: string) => wf.jobs[job]!.steps ?? [];
  const all = [...stepsOf("resolve").map((s) => ({ job: "resolve", ...s })), ...stepsOf("release").map((s) => ({ job: "release", ...s }))];
  const skipsInRehearsal = (s: Step) => /REHEARSAL != '1'|rehearsal != '1'/.test(s.if ?? "");
  const onlyInRehearsal = (s: Step) => /REHEARSAL == '1'/.test(s.if ?? "");

  it("skips in a rehearsal only the two steps that publish or warn about publishing, and the add-ons build", () => {
    expect(all.filter(skipsInRehearsal).map((s) => s.name)).toEqual([
      "Say plainly when the release has no add-ons runner image",
      "Publish release.json as a pre-release (beta)",
    ]);
    expect(wf.jobs.addons!.if).toContain("needs.resolve.outputs.rehearsal != '1'");
    // The release job must go on without the add-ons job (it does not run in a rehearsal).
    expect(wf.jobs.release!.if).toContain("!cancelled()");
    expect(wf.jobs.release!.if).not.toContain("needs.addons.result == 'success'");
  });

  it("adds in a rehearsal only the publication rehearsal and the line that says it passed", () => {
    expect(all.filter(onlyInRehearsal).map((s) => s.name)).toEqual([
      "Rehearse the publication (a throwaway draft release with the same files, deleted again; no tag, no public release)",
      "Say what the rehearsal proved",
    ]);
  });

  it("changes what a step does for a rehearsal inside only these steps", () => {
    const inside = all.filter((s) => /REHEARSAL/.test(s.run ?? "")).map((s) => s.name);
    expect(inside).toEqual([
      "Pick the commit and the version (weekly runs and rehearsals started by a push or the daily line; a weekly skip ends the run green with its reason)",
      "Hand what was decided to the next jobs",
      "Check every image in every registry (identical digest, signature, SBOM, provenance)",
      "Add the version and beta tags (the same digests, nothing is rebuilt)",
    ]);
  });

  it("writes to a registry only where a rehearsal is switched off or dry", () => {
    const registryWrite = /imagetools create|docker push|docker tag|cosign (copy|attest)|crane (copy|push|tag)/;
    for (const s of all) {
      if (!registryWrite.test(s.run ?? "")) continue;
      expect(s.name, "the only step that writes a tag").toMatch(/^Add the version and beta tags/);
      // The same command, made a dry run in a rehearsal.
      expect(s.run).toContain('dry=(); [ "$REHEARSAL" != 1 ] || dry=(--dry-run)');
      expect(s.run).toMatch(/imagetools create "\$\{dry\[@\]\}" -t/);
    }
    const copy = all.find((s) => /publish-images\.sh copy/.test(s.run ?? ""))!;
    expect(copy.run).toContain('[ "$REHEARSAL" = 1 ] || scripts/publish-images.sh copy');
  });

  it("makes a GitHub release, a tag or a push only through the guarded script", () => {
    const githubWrite = /gh release (create|edit|upload|delete)|gh api[^\n]*(-X|--method)[ =](POST|PUT|PATCH|DELETE)|git (push|tag)\b/;
    for (const s of all) {
      expect(githubWrite.test(s.run ?? ""), `${s.name} must not write to GitHub itself`).toBe(false);
    }
    const publish = all.find((s) => s.name === "Publish release.json as a pre-release (beta)")!;
    expect(publish.run).toBe("scripts/release-publish.sh public");
    expect(publish.if).toContain("env.REHEARSAL != '1'");
    const rehearse = all.find((s) => s.name?.startsWith("Rehearse the publication"))!;
    expect(rehearse.run).toBe("scripts/release-publish.sh rehearse");
  });

  it("passes its rehearsal setting to the release job, which cannot be a rehearsal by accident", () => {
    expect(wf.jobs.release!.env!.REHEARSAL).toBe("${{ needs.resolve.outputs.rehearsal }}");
    expect(wf.jobs.resolve!.outputs!.rehearsal).toBe("${{ steps.out.outputs.rehearsal }}");
  });

  it("signs and checks release.json and the install files under the real identity (release.yml on main)", () => {
    const identity = '--certificate-identity "https://github.com/$GITHUB_REPOSITORY/.github/workflows/release.yml@refs/heads/main"';
    const signing = all.filter((s) => /cosign-sign\.sh sign-blob/.test(s.run ?? ""));
    expect(signing.length).toBe(2);
    for (const s of signing) {
      expect(s.if ?? "", `${s.name} must run in a rehearsal`).not.toMatch(/REHEARSAL/);
      expect(s.run).toContain(identity);
    }
  });

  it("builds the install files in a rehearsal too, and names every file in one list for both runs", () => {
    const files = all.find((s) => s.name?.startsWith("Make the image install files"))!;
    expect(files.if ?? "").not.toMatch(/REHEARSAL/);
    expect(files.run).toContain("install-images.sh");
    const script = read("scripts/release-publish.sh");
    expect(script).toContain("install-images.sh install-images.sh.sigstore.json");
    expect(script).toContain("penpot.yml penpot.yml.sigstore.json");
  });
});

describe("the rule before a Release card", () => {
  it("is in the runbook, the Release Manager's steps and the infrastructure engineer's steps", () => {
    expect(read("docs/25-published-images.md")).toContain("quotes the newest green rehearsal for that exact commit and version");
    expect(read("docs/25-published-images.md")).toContain("Release rehearsal PASSED: version <v>, commit <sha>");
    for (const id of ["release-manager", "senior-infra"]) {
      const t = AGENT_TEMPLATES.find((x) => x.id === id)!;
      expect(t.instructions, id).toContain("newest green rehearsal for that exact commit and version");
    }
  });

  it("is a line the last step prints, in the same words the runbook quotes", () => {
    const last = wf.jobs.release!.steps!.at(-1)!;
    expect(last.name).toBe("Say what the rehearsal proved");
    expect(last.run).toContain("Release rehearsal PASSED: version $VERSION, commit $RELEASE_SHA, run ");
  });
});

describe("what reads a rehearsal run", () => {
  it("the install test starts for a Release run only when it is not a rehearsal", () => {
    const install = read(".github/workflows/install-test.yml");
    expect(install).toContain("!startsWith(github.event.workflow_run.display_title, 'Release rehearsal')");
  });

  it("the run name is the one the watcher reads", () => {
    expect(REHEARSAL_RUN_NAME).toBe("Release rehearsal");
  });
});
