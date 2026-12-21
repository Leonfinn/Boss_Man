// BOS-4407 (DR-095 section 6, "Facts from the runner"): each run's run.started says what fence the run got and the run's real
// folders. The level is the runner process's own start-up level (Jane's C4), never anything the agent can write.
// The fenced cases need Landlock, like fence-session.test.ts; the unfenced ones run anywhere.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runFenceLevelOf, type RunFence, type RunnerEvent } from "@boss-man/shared";
import { levelFor, probeLandlock, runnerFence, shortTmpName, type FenceLevel } from "../src/fence.js";
import { SessionManager } from "../src/session-manager.js";
import { Workspaces } from "../src/workspace.js";

const hostLevel = levelFor(probeLandlock().abi);
const live = hostLevel.level !== "unavailable";
const FAKE_LIAR = path.join(import.meta.dirname, "fake-fence-liar.mjs");

type Kind = "ticket" | "no-repo" | "review" | "chat";

/** One run of the lying adapter. `runnerLevel` and `missing` are what this runner's own start-up test found. */
async function runOf(kind: Kind, opts: { fence?: boolean; runnerLevel?: FenceLevel; missing?: string[]; env?: Record<string, string> } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "bm-run-fence-"));
  const cwd = path.join(root, "workspaces", "chat", "c1");
  mkdirSync(cwd, { recursive: true });
  const workspaces = new Workspaces(path.join(root, "workspaces"));
  const events: RunnerEvent[] = [];
  let done!: () => void;
  const ended = new Promise<void>((r) => (done = r));
  const runnerLevel = opts.runnerLevel ?? hostLevel.level;
  const manager = new SessionManager({
    mcpUrl: "http://127.0.0.1:1/mcp",
    baseEnv: { PATH: process.env.PATH, HOME: path.join(root, "node"), ...opts.env },
    resolveEnv: async () => ({ ...opts.env }),
    adapterBins: { claude: FAKE_LIAR },
    coordDir: path.join(root, "workspaces", ".bossman-coord"),
    workspaces,
    fence: { ...runnerFence(runnerLevel, path.join(root, "runner-data"), path.join(root, "workspaces")), missing: opts.missing ?? hostLevel.missing },
    emit: (e) => {
      events.push(e);
      if (e.type === "run.ended") done();
    },
  });
  const agentId = randomUUID();
  const runId = randomUUID();
  const ticketId = randomUUID();
  const projectId = randomUUID();
  let workspace: { projectId: string; ticketId: string; repoUrl: string; baseRef: string; review?: boolean } | undefined;
  if (kind === "ticket" || kind === "review") {
    const repoUrl = mkdtempSync(path.join(tmpdir(), "bm-remote-"));
    const g = (...args: string[]) => execFileSync("git", args, { cwd: repoUrl, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    g("init", "-q", "-b", "main");
    writeFileSync(path.join(repoUrl, "README.md"), "app\n");
    g("add", ".");
    g("commit", "-qm", "init");
    workspace = { projectId, ticketId, repoUrl, baseRef: "main", ...(kind === "review" ? { review: true } : {}) };
    // A review copy is made from the ticket's own clone, so the ticket's clone exists first.
    if (kind === "review") {
      workspaces.fenceCloneGit = live;
      await workspaces.ensure({ projectId, ticketId, repoUrl, baseRef: "main" });
    }
  }
  manager.handle({
    type: "run.start",
    runId,
    agentId,
    agentKind: "claude",
    model: null,
    fundingSourceId: null,
    cwd,
    prompt: "probe",
    mcpToken: "t",
    ...(workspace ? { workspace } : {}),
    ...(opts.fence === false ? {} : { fence: true }),
    ...(kind === "chat" ? { boardToolsOnly: true } : {}),
  });
  await ended;
  const started = events.find((e) => e.type === "run.started") as Extract<RunnerEvent, { type: "run.started" }> | undefined;
  const endedEvent = events.find((e) => e.type === "run.ended") as { error?: string | null } | undefined;
  if (!started) throw new Error(`the run never started: ${endedEvent?.error ?? "no error"}`);
  return { started, events, fence: started.fence as RunFence, root, workspaces, ticketId, projectId, runId, cwd, workspace };
}

describe("an unfenced run says so", () => {
  it("a chat run on a runner that can't fence reports level none, its folder and no scratch or temp folder", async () => {
    const r = await runOf("chat", { runnerLevel: "unavailable" });
    expect(r.started.fenced).toBe(false);
    expect(r.fence).toEqual({ level: "none", missing: [], runDir: r.cwd, scratchDir: null, tmpDir: null });
  });

  it("a no-repo run not asked to be fenced (the owner chose Off) reports level none even on a runner that could fence", async () => {
    const r = await runOf("no-repo", { fence: false, runnerLevel: "full" });
    expect(r.started).not.toHaveProperty("fenced");
    expect(r.fence).toMatchObject({ level: "none", missing: [], runDir: r.cwd, scratchDir: null, tmpDir: null });
  });
});

describe.skipIf(!live)("a fenced run reports its level and its real folders", () => {
  const tmpOf = (r: { root: string; runId: string }) => path.join(r.root, "runner-data", "run-tmp", shortTmpName(r.runId));

  it("a ticket run: the level of this runner, the ticket's clone, its kept scratch and its own temp folder", async () => {
    const r = await runOf("ticket");
    expect(r.started.fenced).toBe(true);
    expect(r.fence).toEqual({
      level: runFenceLevelOf(hostLevel.level),
      missing: hostLevel.level === "partial" ? hostLevel.missing : [],
      runDir: path.join(r.root, "workspaces", "tickets", r.ticketId),
      scratchDir: path.join(r.root, "workspaces", "scratch", r.ticketId),
      tmpDir: tmpOf(r),
    });
  });

  it("a review run: the review copy, the ticket's scratch and its own temp folder", async () => {
    const r = await runOf("review");
    const copy = (await r.workspaces.ensureReview(r.workspace!)).path;
    expect(r.fence).toMatchObject({ level: runFenceLevelOf(hostLevel.level), runDir: copy, scratchDir: path.join(r.root, "workspaces", "scratch", r.ticketId), tmpDir: tmpOf(r) });
    // The review copy is not the ticket's own clone.
    expect(r.fence.runDir).not.toBe(path.join(r.root, "workspaces", "tickets", r.ticketId));
  }, 120_000);

  it("a no-repo run: the folder it was given and its own temp folder, with no scratch", async () => {
    const r = await runOf("no-repo");
    expect(r.fence).toMatchObject({ level: runFenceLevelOf(hostLevel.level), runDir: r.cwd, scratchDir: null, tmpDir: tmpOf(r) });
  });

  it("a chat run on a runner that can fence: fenced, its chat folder, its own temp folder, no scratch", async () => {
    const r = await runOf("chat");
    expect(r.started.fenced).toBe(true);
    expect(r.fence).toMatchObject({ level: runFenceLevelOf(hostLevel.level), runDir: r.cwd, scratchDir: null, tmpDir: tmpOf(r) });
  });

  it("a partial runner reports partial with what its own start-up test found missing", async () => {
    const r = await runOf("no-repo", { runnerLevel: "partial", missing: ["device ioctl", "signals and sockets of other sessions"] });
    expect(r.fence).toMatchObject({ level: "partial", missing: ["device ioctl", "signals and sockets of other sessions"] });
  });

  // Jane's C4: the level is the runner process's own. The adapter here writes a false level into a file in its folder and
  // into its output, and the run's environment holds the same false level; the reported level does not move.
  it("does not move when the agent's environment, a file in its folder and its output all say full", async () => {
    const lie = { BOSSMAN_FENCE_LEVEL: "full", FENCE_LEVEL: "full", BOSSMAN_FENCED: "1" };
    const r = await runOf("no-repo", { runnerLevel: "partial", missing: ["device ioctl"], env: lie });
    // The lies were really there: the file is in the run's folder and the words are in the output.
    expect(readFileSync(path.join(r.fence.runDir!, "fence-level.txt"), "utf8")).toContain("BOSSMAN_FENCE_LEVEL=full");
    const said = r.events.filter((e) => e.type === "run.update").map((e) => JSON.stringify((e as { update: unknown }).update));
    expect(said.some((u) => u.includes("BOSSMAN_FENCE_LEVEL=full"))).toBe(true);
    // ...and the level stayed the runner's own: never "full" on a runner whose start-up test said partial.
    expect(r.fence).toMatchObject({ level: "partial", missing: ["device ioctl"] });
  });
});
