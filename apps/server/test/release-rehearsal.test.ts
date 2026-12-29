// BOS-4148: the Release rehearsal is release.yml itself with its writes switched off, so the owner's press never meets a step
// that no run has tried. These checks keep it that way: which runs are rehearsals (and that a mistake can only ever rehearse),
// that the rehearsal skips exactly the steps that publish and nothing else, that every step that could write is guarded, and
// that the watcher and the install test treat a rehearsal as its own thing.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { parse } from "yaml";
import { AGENT_TEMPLATES } from "@boss-man/shared";
import { REHEARSAL_RUN_NAME } from "../src/services/git-hosts.js";

const read = (p: string) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
const text = read(".github/workflows/release.yml");

type Step = { name?: string; if?: string; run?: string; uses?: string; env?: Record<string, string> };
type Job = { if?: string; needs?: string | string[]; env?: Record<string, string>; steps?: Step[]; outputs?: Record<string, string> };
type Workflow = {
  "run-name": string;
  on: { schedule: Array<{ cron: string }>; push: { branches: string[]; paths: string[] }; workflow_run: { workflows: string[]; types: string[]; branches: string[] }; workflow_dispatch: { inputs: Record<string, { type: string; default: unknown }> } };
  concurrency: { group: string; "cancel-in-progress": string };
  jobs: Record<string, Job>;
};
const wf = parse(text) as Workflow;
const expr = (s: string) => s.replace(/^\s*\$\{\{\s*/, "").replace(/\s*\}\}\s*$/, "");

const PUBLISH_RUN = 4242;
/** The same `a == 'x' && ...` condition, run in JavaScript: GitHub's operators used here are JavaScript's too. */
function evaluate(expression: string, ctx: { event: string; schedule?: string; rehearsal?: boolean }): unknown {
  const js = expr(expression)
    .replace(/contains\(fromJSON\('(\[[^']*\])'\),\s*github\.event\.schedule\)/g, "JSON.parse('$1').includes(ctx.schedule ?? '')")
    .replace(/format\('([^'{]*)\{0\}',\s*github\.event\.workflow_run\.id\)/g, `('$1' + ${PUBLISH_RUN})`)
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
  ["a finished Publish images run", { event: "workflow_run" }, true],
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
      const own = ctx.event === "workflow_run" ? `release-rehearsal-${PUBLISH_RUN}` : "release-rehearsal";
      expect({ what, group }, what).toEqual({ what, group: rehearsal ? own : "release-images" });
    }
  });

  it("a run started by a finished publish can never release: it is a rehearsal, so the publishing step is off", () => {
    expect(wf.on.workflow_run).toEqual({ workflows: [(parse(read(".github/workflows/publish.yml")) as { name: string }).name], types: ["completed"], branches: ["main"] });
    expect(evaluate(wf.jobs.resolve!.env!.REHEARSAL!, { event: "workflow_run" })).toBe("1");
    expect(evaluate(wf["run-name"], { event: "workflow_run" })).toBe(REHEARSAL_RUN_NAME);
    expect(wf.jobs.release!.steps!.find((s) => s.run === "scripts/release-publish.sh public")!.if).toContain("env.REHEARSAL != '1'");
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
    for (const p of [".github/workflows/release.yml", "scripts/release-*.sh", "scripts/publish-images.sh", "scripts/install-images.sh", "scripts/render-image-env.sh", "scripts/render-truenas-compose.sh", "scripts/changelog-label*.sh", "docker-compose.images.yml", "deploy/penpot.yml", "deploy/truenas-apps.yml", "CHANGELOG.md"]) {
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

  it("skips in a rehearsal only the two steps that publish or warn about publishing", () => {
    expect(all.filter(skipsInRehearsal).map((s) => s.name)).toEqual([
      "Say plainly when the release has no add-ons runner image",
      "Publish release.json as a pre-release (beta)",
    ]);
    // The release job must go on without the add-ons image, as a real release does.
    expect(wf.jobs.release!.if).toContain("!cancelled()");
    expect(wf.jobs.release!.if).not.toContain("needs.addons.result == 'success'");
  });

  it("adds in a rehearsal only the publication rehearsal, QA's candidate files and the line that says it passed", () => {
    expect(all.filter(onlyInRehearsal).map((s) => s.name)).toEqual([
      "Rehearse the publication (a throwaway draft release with the same files, deleted again; no tag, no public release)",
      "Keep the candidate's signed files where QA can fetch them (an image tagged candidate-, never a release tag)",
      "Say what the rehearsal proved",
    ]);
  });

  it("changes what a step does for a rehearsal inside only these steps", () => {
    const inside = all.filter((s) => /REHEARSAL/.test(s.run ?? "")).map((s) => s.name);
    expect(inside).toEqual([
      "Pick the commit and the version (weekly runs and rehearsals nobody pressed; a weekly skip ends the run green with its reason)",
      "Pick the commit to release (a half-finished release of this version resumes on its own commit)",
      "Docs gate (BOS-2666; stage wording, What's new, a recorded docs check; before any tag or release, both ways of starting)",
      'Image label gate (BOS-2841; the What\'s new entries of this release say "In image <version>" in the commit being released)',
      "QA gate (BOS-5090; QA's recorded walk of this exact version and commit, before any tag or release)",
      "Hand what was decided to the next jobs",
      "Check every image in every registry (identical digest, signature, SBOM, provenance)",
      "Add the version and beta tags (the same digests, nothing is rebuilt)",
      "Write release.json from what the registries now hold, and sign it",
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
    expect(script).toContain("docker-compose.truenas.yml docker-compose.truenas.yml.sigstore.json");
  });
});

/** Runs one step's own `run` block as GitHub would, in a folder that holds `scripts` and fake docker and cosign commands. */
function runStep(dir: string, name: string, env: Record<string, string>) {
  const all = [...(wf.jobs.published!.steps ?? []), ...(wf.jobs.resolve!.steps ?? []), ...(wf.jobs.release!.steps ?? [])];
  const step = all.find((s) => s.name?.startsWith(name));
  if (!step?.run) throw new Error(`no step "${name}"`);
  writeFileSync(join(dir, "github-env"), "");
  writeFileSync(join(dir, "github-output"), "");
  writeFileSync(join(dir, "summary"), "");
  const r = spawnSync("bash", ["-c", step.run], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: `${join(dir, "bin")}:${process.env.PATH}`, HOME: dir, TMPDIR: dir, RUNNER_TEMP: dir, GITHUB_ENV: join(dir, "github-env"), GITHUB_OUTPUT: join(dir, "github-output"), GITHUB_STEP_SUMMARY: join(dir, "summary"), ...env },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}`, githubEnv: readFileSync(join(dir, "github-env"), "utf8"), githubOutput: readFileSync(join(dir, "github-output"), "utf8") };
}

const QA_GATE = fileURLToPath(new URL("../../../scripts/release-qa-gate.sh", import.meta.url));
const passedWalk = (version: string, sha: string) => execFileSync(QA_GATE, ["template", version, sha], { encoding: "utf8" }).replaceAll("- [ ] ", "- [pass] ");

function sandbox(commands: Record<string, string[]>) {
  const dir = mkdtempSync(join(tmpdir(), "rehearsal-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "bin"));
  for (const [path, lines] of Object.entries(commands)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), ["#!/usr/bin/env bash", ...lines, ""].join("\n"), { mode: 0o755 });
  }
  return dir;
}

describe("a rehearsal's steps, run", () => {
  const D = `sha256:${"a".repeat(64)}`;
  // A registry that holds the commit's own tag and nothing else until a tag is really written; --dry-run writes none.
  const docker = [
    "shift 2",
    'case "$1" in',
    "create)",
    '  case " $* " in *" --dry-run "*) exit 0 ;; esac',
    '  while [ $# -gt 0 ]; do [ "$1" != -t ] || echo "$2" >> "$HOME/tags"; shift; done ;;',
    "inspect)",
    '  case "$2" in *@* | *:sha-*) ;; *) grep -qxF "$2" "$HOME/tags" || { echo "ERROR: $2: not found" >&2; exit 1; } ;; esac',
    '  case "$*" in',
    `  *--raw*) echo '{"manifests":[{"digest":"${D}","platform":{"os":"linux","architecture":"amd64"}},{"digest":"${D}","platform":{"os":"linux","architecture":"arm64"}}]}' ;;`,
    `  *) echo '{"digest":"${D}"}' ;;`,
    "  esac ;;",
    "esac",
  ];
  const cosign = ['while [ $# -gt 0 ]; do [ "$1" != --bundle ] || [ -e "$2" ] || echo bundle > "$2"; shift; done'];

  // Many short processes: a minute is for GitHub's slower machines, and still catches a step left retrying a missing tag.
  it.each(["1", "0"])("tags and then signs release.json with REHEARSAL=%s, writing tags only in a real run", { timeout: 60_000 }, (rehearsal) => {
    const dir = sandbox({ "bin/docker": docker, "bin/cosign": cosign });
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    symlinkSync(join(root, "scripts"), join(dir, "scripts"));
    writeFileSync(join(dir, "tags"), "");
    const names = ["boss-man-server", "boss-man-launcher", "boss-man-netguard"];
    writeFileSync(join(dir, "verified-digests"), names.map((n) => `${n} ${D}\n`).join(""));
    const env = {
      REHEARSAL: rehearsal,
      VERSION: "0.1.0-beta.9",
      TAG: "sha-0123456789ab",
      RELEASE_TAG: "sha-0123456789ab",
      SHA: "HEAD",
      GIT_DIR: execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: root, encoding: "utf8" }).trim(),
      GITHUB_REPOSITORY: "acme/boss-man",
      IMAGE_PREFIXES: "ghcr.io/me",
      RETRY_PAUSE: "0",
      PUBLISH_READ_TRIES: "1",
      COSIGN_SIGN_PAUSE: "0",
    };
    const tagged = runStep(dir, "Add the version and beta tags", env);
    expect(tagged.status, tagged.out).toBe(0);
    const signed = runStep(dir, "Write release.json", env);
    expect(signed.status, signed.out).toBe(0);
    const json = JSON.parse(readFileSync(join(dir, "release.json"), "utf8")) as { version: string; images: Array<{ name: string }> };
    expect(json.version).toBe("0.1.0-beta.9");
    expect(json.images.map((i) => i.name)).toEqual(names);
    const written = readFileSync(join(dir, "tags"), "utf8");
    if (rehearsal === "1") expect(written).toBe("");
    else expect(written).toContain("ghcr.io/me/boss-man-server:0.1.0-beta.9\n");
  });

  const decided = { VERSION: "0.1.0-beta.9", SHA: "0".repeat(40), RELEASE_SHA: "0".repeat(40), RELEASE_PREV_SHA: "" };
  const refusing = ['[ "$1" != prev ] || exit 0', 'echo "CHANGELOG.md: no new entry" >&2', "exit 1"];

  it.each([
    ["Docs gate", "scripts/release-docs-gate.sh"],
    ["Image label gate", "scripts/changelog-label.sh"],
  ])("%s: a push or daily rehearsal goes on as not ready, anything someone asked for stops", (gate, script) => {
    const dir = sandbox({ [script]: refusing });
    const run = (REHEARSAL: string, GITHUB_EVENT_NAME: string) => runStep(dir, gate, { ...decided, REHEARSAL, GITHUB_EVENT_NAME });
    for (const event of ["push", "schedule"]) {
      const r = run("1", event);
      expect(r.status, r.out).toBe(0);
      expect(r.githubEnv).toContain("NOT_READY=CHANGELOG.md: no new entry\n");
      expect(r.out).toContain("::warning ");
    }
    for (const [rehearsal, event] of [["1", "workflow_dispatch"], ["0", "workflow_dispatch"], ["0", "schedule"]] as const) {
      const r = run(rehearsal, event);
      expect(r.status, `${rehearsal} ${event}: ${r.out}`).toBe(1);
    }
  });

  // BOS-5090: the step's own text and the real gate script, against a repository whose main may or may not hold the pass.
  describe("the QA gate", () => {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const version = "0.1.0-beta.9";

    function walk(record?: (walked: string) => string) {
      const dir = sandbox({});
      symlinkSync(join(root, "scripts"), join(dir, "scripts"));
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir } }).trim();
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "the candidate");
      const sha = git("rev-parse", "HEAD");
      if (record) {
        mkdirSync(join(dir, "docs/qa-passes"), { recursive: true });
        writeFileSync(join(dir, "docs/qa-passes", `${version}.md`), record(sha));
        git("add", "docs");
        git("commit", "-q", "--author=Quinn - QA <qa@example.com>", "-m", "the walk");
      }
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      const run = (REHEARSAL: string, GITHUB_EVENT_NAME: string) => runStep(dir, "QA gate", { VERSION: version, SHA: sha, REHEARSAL, GITHUB_EVENT_NAME });
      return { run, sha };
    }

    const template = (sha: string) => execFileSync(QA_GATE, ["template", version, sha], { encoding: "utf8" });
    const passed = (sha: string) => passedWalk(version, sha);

    it.each([["schedule", "the weekly timed run"], ["workflow_dispatch", "a run started by hand or by Boss Man"]])("refuses %s (%s) without a pass", (event) => {
      const r = walk().run("0", event);
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain(`::error title=Release blocked: no QA pass::Release blocked: QA has not passed version ${version}`);
      expect(r.githubEnv).toBe("");
    });

    it("lets a rehearsal go on, so that QA can walk what it rehearsed", () => {
      const r = walk().run("1", "schedule");
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain(`::notice title=A real release of ${version} still needs QA's pass::`);
      expect(r.githubEnv).toBe("");
    });

    it("lets the release go on with a pass for this commit and version, and says so in the log", () => {
      const w = walk(passed);
      const r = w.run("0", "schedule");
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain(`QA pass read for version ${version} at commit ${w.sha}, recorded by Quinn - QA`);
    });

    it("refuses an unfinished walk", () => {
      const r = walk(template).run("0", "workflow_dispatch");
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain("not passed: - [ ] install");
    });

    it("runs before the release job can tag anything", () => {
      expect(wf.jobs.resolve!.steps!.some((s) => s.name?.startsWith("QA gate"))).toBe(true);
      expect(wf.jobs.release!.if).toContain("needs.resolve.result == 'success'");
    });
  });

  // BOS-5090: the one other thing a rehearsal puts in a registry.
  it.each([["1", true], ["0", false]] as const)("with REHEARSAL=%s keeps the listed files for QA under a candidate- tag: %s", (rehearsal, pushes) => {
    const dir = sandbox({ "bin/docker": ['printf "%s\\n" "$*" >> "$HOME/docker-args"', 'ls "${@: -1}/files" > "$HOME/pushed"'] });
    symlinkSync(fileURLToPath(new URL("../../../scripts", import.meta.url)), join(dir, "scripts"));
    for (const f of ["images.env", "release.json", "not-listed"]) writeFileSync(join(dir, f), "x\n");
    writeFileSync(join(dir, "release-assets.txt"), "release.json\nimages.env\n");
    const r = runStep(dir, "Keep the candidate's signed files", { REHEARSAL: rehearsal, VERSION: "0.1.0-beta.9", RELEASE_SHA: "0123456789ab".padEnd(40, "0"), IMAGE_PREFIXES: "ghcr.io/me\ndocker.io/me", GITHUB_REPOSITORY_OWNER: "me", RETRY_PAUSE: "0" });
    expect(r.status === 0, r.out).toBe(pushes);
    expect(existsSync(join(dir, "docker-args"))).toBe(pushes);
    if (!pushes) return;
    expect(readFileSync(join(dir, "docker-args"), "utf8")).toMatch(/^buildx build --push --platform linux\/amd64,linux\/arm64 --provenance=false -t ghcr\.io\/me\/boss-man-updater:candidate-0\.1\.0-beta\.9-0123456789ab \S+\n$/);
    expect(readFileSync(join(dir, "pushed"), "utf8")).toBe("images.env\nrelease.json\n");
    expect(r.out).toContain("::notice title=Candidate 0.1.0-beta.9 for QA::");
  });

  it.each(["refuse", "skip"])("a pick that says %s ends a rehearsal green as not run", (word) => {
    const dir = sandbox({ "scripts/release-pick.sh": [`echo '${word}=no commit has images yet'`] });
    const r = runStep(dir, "Pick the commit and the version", { REHEARSAL: "1", GITHUB_EVENT_NAME: "push" });
    expect(r.status, r.out).toBe(0);
    expect(r.githubEnv).toBe("RELEASE_SKIP=no commit has images yet\n");
    expect(r.out).toContain("::warning title=Release rehearsal not run");
    const real = runStep(dir, "Pick the commit and the version", { REHEARSAL: "0", GITHUB_EVENT_NAME: "schedule" });
    expect(real.status, real.out).toBe(word === "refuse" ? 1 : 0);
  });

  it("never prints the PASSED line for a commit a Release is not ready for", () => {
    const dir = sandbox({});
    const env = { ...decided, GITHUB_REPOSITORY: "acme/boss-man", GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "7", ADDONS_RESULT: "success" };
    const noAddons = runStep(dir, "Say what the rehearsal proved", { ...env, ADDONS_RESULT: "failure", NOT_READY: "" });
    expect(noAddons.status, noAddons.out).toBe(0);
    expect(noAddons.out).toContain("add-ons runner image build ended 'failure'");
    expect(noAddons.out).not.toContain("PASSED");
    const notReady = runStep(dir, "Say what the rehearsal proved", { ...env, NOT_READY: "no docs check" });
    expect(notReady.status, notReady.out).toBe(0);
    expect(notReady.out).toContain("not ready: no docs check");
    expect(notReady.out).not.toContain("PASSED");
    const ready = runStep(dir, "Say what the rehearsal proved", { ...env, NOT_READY: "" });
    expect(ready.out).toContain(`Release rehearsal PASSED: version 0.1.0-beta.9, commit ${"0".repeat(40)}`);
  });
});

// BOS-4846: GitHub calls a CI run that skipped its test jobs a success, so a press on such a commit has to look at the job's
// last real run. The step's own text and the real scripts run here; only GitHub (scripts/fake-github-ci.sh) and docker are fake.
describe("a pressed Release on a commit whose CI run skipped its tests", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const skipped = '{"jobs":{"changes":"success","check":"skipped"}}';

  /** With `walked`, main also holds a docs check and QA's pass for the commit, one commit later, and the box is blank. */
  function press(earlier: string, own = skipped, walked = false) {
    const dir = sandbox({
      "bin/curl": ["cat > /dev/null", 'url="${@: -1}"', 'exec "$HOME/scripts/fake-github-ci.sh" "${url#*/repos/acme/boss-man}"'],
      "bin/docker": ['echo "$*" >> "$HOME/docker-calls"', 'echo "ERROR: not found" >&2', "exit 1"],
    });
    symlinkSync(join(root, "scripts"), join(dir, "scripts"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "tests ran here");
    const before = git("rev-parse", "HEAD");
    git("commit", "-q", "--allow-empty", "-m", "a change that skips the tests");
    const sha = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", sha);
    mkdirSync(join(dir, "ci"));
    writeFileSync(join(dir, "ci", before), `${earlier}\n`);
    writeFileSync(join(dir, "ci", sha), `${own}\n`);
    if (walked) {
      mkdirSync(join(dir, "docs/qa-passes"), { recursive: true });
      writeFileSync(join(dir, "docs/qa-passes/0.1.0-beta.9.md"), passedWalk("0.1.0-beta.9", sha));
      writeFileSync(join(dir, "CHANGELOG.md"), `<!-- Docs checked up to ${sha} -->\n`);
      git("add", "docs", "CHANGELOG.md");
      git("commit", "-q", "--author=Quinn - QA <qa@example.com>", "-m", "the walk");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
    }
    const r = runStep(dir, "Pick the commit to release", {
      VERSION: "0.1.0-beta.9",
      COMMIT_INPUT: walked ? "" : sha,
      REHEARSAL: "0",
      GITHUB_SHA: git("rev-parse", "HEAD"),
      GITHUB_REPOSITORY: "acme/boss-man",
      GH_TOKEN: "made-up",
      IMAGE_PREFIXES: "ghcr.io/me",
      RETRY_PAUSE: "0",
      FAKE: dir,
    });
    return { ...r, before, sha, tags: git("tag"), dockerCalls: readFileSync(join(dir, "docker-calls"), "utf8") };
  }

  it("is refused, naming the job that failed, before anything is tagged", { timeout: 60_000 }, () => {
    const r = press('{"conclusion":"failure","jobs":{"changes":"success","check":"failure"}}');
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("::error title=Release blocked by main's test results::");
    expect(r.out).toContain(`check ended in failure on ${r.before.slice(0, 12)}`);
    expect(r.githubOutput).toBe("");
    expect(r.tags).toBe("");
    expect(r.dockerCalls).not.toContain("create");
    // The step that writes tags is in the job that runs only after this one succeeded.
    expect(wf.jobs.resolve!.steps!.some((s) => s.name?.startsWith("Pick the commit to release"))).toBe(true);
    expect(wf.jobs.release!.steps!.some((s) => s.name?.startsWith("Add the version and beta tags"))).toBe(true);
    expect(wf.jobs.release!.if).toContain("needs.resolve.result == 'success'");
  });

  it("goes on when the skipped job passed the last time it ran", { timeout: 60_000 }, () => {
    const r = press('{"jobs":{"changes":"success","check":"success"}}');
    expect(r.status, r.out).toBe(0);
    expect(r.githubOutput).toContain(`sha=${r.sha}\n`);
  });

  // BOS-5090: the record's own commit is newer and docs-only, so without the pass a blank box would take that one.
  it("takes the commit QA passed when the commit box is blank", { timeout: 60_000 }, () => {
    const passing = '{"jobs":{"changes":"success","check":"success"}}';
    const r = press(passing, passing, true);
    expect(r.status, r.out).toBe(0);
    expect(r.githubOutput).toContain(`sha=${r.sha}\n`);
    expect(r.out).toContain("the commit QA passed for 0.1.0-beta.9");
  });

  // The advice comes last, so a cut meant for short reasons would drop it and leave only the list of failures.
  it("keeps what to do next on the run page however many jobs failed", { timeout: 60_000 }, () => {
    const names = Array.from({ length: 12 }, (_, i) => `test-job-${i}`);
    const jobs = (conclusion: string) => JSON.stringify({ jobs: { changes: "success", ...Object.fromEntries(names.map((n) => [n, conclusion])) } });
    const pressed = press(jobs("failure"), jobs("skipped"));
    expect(pressed.status, pressed.out).toBe(1);
    const reason = /::error title=Release blocked by main's test results::(.*)/.exec(pressed.out)![1]!.trim();
    for (const n of names) expect(reason).toContain(`${n} ended in failure`);
    expect(reason).toMatch(/release a later main commit whose jobs have all passed\.$/);

    for (const [REHEARSAL, status, title] of [["0", 1, "::error title=Release refused::"], ["1", 0, "::warning title=Release rehearsal not run: nothing can be released yet::"]] as const) {
      const dir = sandbox({ "scripts/release-pick.sh": [`echo "refuse=Weekly release refused: ${reason}"`] });
      const weekly = runStep(dir, "Pick the commit and the version", { REHEARSAL, GITHUB_EVENT_NAME: "schedule" });
      expect(weekly.status, weekly.out).toBe(status);
      expect(weekly.out).toContain(`${title}Weekly release refused: ${reason}`);
    }
  });

  it("may read main's CI runs", () => {
    expect((parse(text) as { jobs: Record<string, { permissions: Record<string, string> }> }).jobs.resolve!.permissions.actions).toBe("read");
  });
});

describe("the add-ons runner image in a rehearsal", () => {
  type Publish = {
    on: { workflow_call: { inputs: Record<string, { type: string; default: unknown }> } };
    concurrency: { group: string };
    jobs: Record<string, Job>;
  };
  const publish = parse(read(".github/workflows/publish.yml")) as Publish;
  const build = publish.jobs.build!.steps!.find((s) => s.name?.startsWith("Build, attach the SBOM"))!;

  it("is built and checked in every rehearsal, and only a real release can push or list it", () => {
    const addons = wf.jobs.addons as Job & { with: Record<string, string> };
    expect(addons.if).not.toMatch(/rehearsal/);
    expect(addons.with.rehearsal).toBe("${{ needs.resolve.outputs.rehearsal != '0' }}");
    expect(wf.jobs.release!.env!.RELEASE_ADDONS).toContain("needs.resolve.outputs.rehearsal == '0' &&");
    expect(publish.on.workflow_call.inputs.rehearsal).toMatchObject({ type: "boolean", default: false });
    expect(publish.concurrency.group).toContain("inputs.rehearsal && format('rehearsal-{0}-', github.run_id) || ''");
  });

  it("writes to a registry only in the job a rehearsal skips, or in the build that then does not push", () => {
    expect(publish.jobs.merge!.if).toContain("!inputs.rehearsal");
    const write = /imagetools create|docker push|push=true|publish-images\.sh" copy|cosign-sign\.sh" sign/;
    const writers = ["settings", "build"].flatMap((j) => publish.jobs[j]!.steps!.filter((s) => write.test(s.run ?? "")));
    expect(writers.map((s) => s.name)).toEqual([build.name]);
    expect(build.env!.REHEARSAL).toBe("${{ inputs.rehearsal }}");
  });

  // The value is empty on a merge's own publish (no inputs), "false" for a real release and "true" for a rehearsal.
  it.each([["true", false], ["false", true], ["", true]] as const)("with REHEARSAL='%s' pushes: %s", (rehearsal, pushes) => {
    const dir = sandbox({
      "scripts/publish-images.sh": ["echo apps/runner/Dockerfile"],
      "publish-tools/scripts/push-image.sh": ['printf "%s\\n" "$@" > args', `echo '{"containerimage.digest":"sha256:abc"}' > meta.json`],
    });
    const r = spawnSync("bash", ["-c", build.run!], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH, RUNNER_TEMP: dir, NAME: "boss-man-runner-addons", ARCH: "amd64", PRIMARY: "ghcr.io/me", TAG: "sha-0123456789ab", SHA: "0".repeat(40), REPO: "acme/boss-man", REHEARSAL: rehearsal },
    });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    const args = readFileSync(join(dir, "args"), "utf8");
    expect(args).toContain("RUNNER_ADDONS=agent-browser,webkit");
    expect(args).toContain("--sbom=true");
    expect(args).toContain("--provenance=mode=max");
    expect(args).toContain(pushes ? "push=true" : "push=false");
    expect(args).not.toContain(pushes ? "push=false" : "push=true");
    expect(args).not.toMatch(/^(--push|--tag|-t)$/m);
  });
});

describe("after a publish (BOS-4571)", () => {
  const sha = "c".repeat(40);
  const settings = (parse(read(".github/workflows/publish.yml")) as { jobs: { settings: Job } }).jobs.settings;
  const marker = settings.steps![0]!.name!;

  /** The gate step with a fake GitHub (its own --jq filter, run by jq) and a fake docs check that covers only `sha`. */
  function gate(env: Record<string, string>, stepNames = ["Set up job", marker.replace(/\$\{\{.*\}\}/, sha)]) {
    const dir = sandbox({
      "bin/gh": ['echo "$2" >> "$HOME/asked"', '[ -z "${GH_REFUSES:-}" ] || { echo "gh: HTTP 403" >&2; exit 1; }', 'while [ "$1" != --jq ]; do shift; done', 'jq -r "$2" "$HOME/jobs.json"'],
      "scripts/release-docs-gate.sh": [`[ "$1 $2" = "covered ${sha}" ] || { echo "a later commit changed apps/x.ts, which is not a docs file" >&2; exit 1; }`],
    });
    symlinkSync(fileURLToPath(new URL("../../../scripts/retry-external.sh", import.meta.url)), join(dir, "scripts/retry-external.sh"));
    const jobs = [{ name: "settings", steps: stepNames.map((name) => ({ name })) }, { name: "build", steps: [{ name: `Publishing commit ${"d".repeat(40)}` }] }];
    writeFileSync(join(dir, "jobs.json"), JSON.stringify({ jobs }));
    writeFileSync(join(dir, "asked"), "");
    const r = runStep(dir, "Say whether to go on", { GITHUB_EVENT_NAME: "workflow_run", GITHUB_REPOSITORY: "acme/boss-man", PUBLISH_RUN_ID: "4242", PUBLISH_CONCLUSION: "success", PUBLISH_EVENT: "workflow_run", RETRY_PAUSE: "0", ...env });
    return { ...r, asked: readFileSync(join(dir, "asked"), "utf8") };
  }

  it("goes on for the commit publish.yml says it published, when a docs check covers it", () => {
    expect(marker).toBe("Publishing commit ${{ inputs.sha || github.event.workflow_run.head_sha }}");
    const r = gate({});
    expect(r.status, r.out).toBe(0);
    expect(r.githubOutput).toBe("go=true\n");
    expect(r.asked).toBe("repos/acme/boss-man/actions/runs/4242/jobs?per_page=100\n");
  });

  it("ends quietly for a commit no docs check covers", () => {
    const r = gate({}, [`Publishing commit ${"e".repeat(40)}`]);
    expect(r.status, r.out).toBe(0);
    expect(r.githubOutput).toBe("go=false\n");
    expect(r.out).toContain("::notice title=No rehearsal for this publish::");
    expect(r.out).toContain("not a docs file");
  });

  it.each([
    ["a publish that failed", { PUBLISH_CONCLUSION: "failure" }],
    ["a publish that was skipped (a nightly CI run)", { PUBLISH_CONCLUSION: "skipped" }],
    ["a run that only has the name", { PUBLISH_EVENT: "pull_request" }],
  ])("does not go on after %s", (_what, env) => {
    const r = gate(env);
    expect(r.status, r.out).toBe(0);
    expect(r.githubOutput).toBe("go=false\n");
    expect(r.asked).toBe("");
  });

  it("warns when the publish run does not say what it published", () => {
    const r = gate({}, ["Set up job", "Publishing commit main"]);
    expect(r.status, r.out).toBe(0);
    expect(r.githubOutput).toBe("go=false\n");
    expect(r.out).toContain("::warning title=No rehearsal for this publish::");
  });

  it("fails, rather than saying no, when GitHub will not show the publish run", () => {
    const r = gate({ GH_REFUSES: "1" });
    expect(r.status, r.out).not.toBe(0);
    expect(r.githubOutput).toBe("");
  });

  it("goes on at once for every other way of starting, without asking GitHub", () => {
    for (const event of ["push", "schedule", "workflow_dispatch"]) {
      const r = gate({ GITHUB_EVENT_NAME: event, PUBLISH_CONCLUSION: "", PUBLISH_EVENT: "" });
      expect(r.githubOutput, r.out).toBe("go=true\n");
      expect(r.asked).toBe("");
    }
  });

  it("is never skipped itself, so that no job of a real release sits behind a skipped one", () => {
    expect(wf.jobs.published!.if).toBeUndefined();
    expect(wf.jobs.resolve!.needs).toBe("published");
    expect(wf.jobs.resolve!.if).toContain("needs.published.outputs.go == 'true'");
    expect(wf.jobs["report-failure"]!.needs).toContain("published");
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
