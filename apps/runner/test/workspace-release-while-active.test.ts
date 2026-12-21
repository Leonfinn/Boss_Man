// BOS-4305: a ticket's working copy is never deleted while a run is still working in it, and a copy that goes missing
// mid-run ends that run plainly instead of leaving it to fail every read and write. Drives a stand-in ACP adapter that
// holds its first turn until the test says so (fake-turn-acp.mjs), with the real Workspaces, so a release really deletes
// a checkout and a vanished folder is really gone.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { SessionManager, workspaceGoneError } from "../src/session-manager.js";
import { Workspaces } from "../src/workspace.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-turn-acp.mjs");

function gitRepo() {
  const repo = mkdtempSync(path.join(tmpdir(), "bm-remote-"));
  const g = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  g("init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "README.md"), "app\n");
  g("add", ".");
  g("commit", "-qm", "init");
  return repo;
}

type Harness = {
  manager: SessionManager;
  runId: string;
  repo: string;
  workspaces: Workspaces;
  dir: string;
  ticketId: string;
  projectId: string;
  /** Lets the held first turn end (a file the stand-in adapter waits for). */
  releaseTurn: () => void;
  dump: string;
  events: RunnerEvent[];
  ended: Promise<void>;
};

/** Starts one run on a real ticket checkout, holding its first turn open until `releaseTurn()` (or an end caused mid-run). */
function start(holdFirstTurn: boolean): Harness {
  const work = mkdtempSync(path.join(tmpdir(), "bm-4305-"));
  const dump = path.join(work, "calls.jsonl");
  const gate = path.join(work, "let-the-turn-end");
  if (!holdFirstTurn) writeFileSync(gate, "");
  const repo = gitRepo();
  const workspaces = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
  const ticketId = randomUUID();
  const projectId = randomUUID();
  const events: RunnerEvent[] = [];
  let done!: () => void;
  const ended = new Promise<void>((r) => (done = r));
  const manager = new SessionManager({
    mcpUrl: "http://127.0.0.1:9/mcp",
    baseEnv: { PATH: process.env.PATH },
    adapterBins: { opencode: fake },
    workspaces,
    resolveEnv: async () => ({ DUMP: dump, FAKE_RELEASE_TURN: gate }),
    emit: (e) => {
      events.push(e);
      if (e.type === "run.ended") done();
    },
  });
  const runId = randomUUID();
  manager.handle({
    type: "run.start",
    runId,
    agentId: randomUUID(),
    agentKind: "opencode",
    model: null,
    fundingSourceId: randomUUID(),
    cwd: workspaces.ticketDir(ticketId),
    prompt: "Work.",
    mcpToken: "bm_sess_test",
    workspace: { projectId, ticketId, repoUrl: repo, baseRef: "main" },
  });
  return { manager, runId, repo, workspaces, dir: workspaces.ticketDir(ticketId), ticketId, projectId, releaseTurn: () => writeFileSync(gate, ""), dump, events, ended };
}

const waitFor = async (ok: () => boolean, ms = 10_000) => {
  const until = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

const calls = (dump: string) => (existsSync(dump) ? readFileSync(dump, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { text: string }) : []);

describe("a release waits for the run that is working the ticket (BOS-4305)", () => {
  it("keeps the checkout while a run is live, then frees it cleanly once the run ends, keeping the branch", async () => {
    const h = start(true);
    await waitFor(() => h.events.some((e) => e.type === "run.started"));
    expect(h.events.find((e) => e.type === "run.workspace")).toMatchObject({ ticketId: h.ticketId, branch: `bossman/${h.ticketId}`, created: true });
    expect(existsSync(path.join(h.dir, ".git"))).toBe(true);

    // The server's release arrives mid-run: it is held back, the checkout stays, so the run's next command can still work.
    h.manager.handle({ type: "workspace.release", projectId: h.projectId, ticketId: h.ticketId });
    expect(h.manager.releasesHeldBack()).toContain(h.ticketId);
    expect(existsSync(path.join(h.dir, ".git"))).toBe(true);
    expect(h.events.some((e) => e.type === "run.ended")).toBe(false);

    // The turn ends: only now does the run end, and the deferred release removes the copy, keeping its branch.
    h.releaseTurn();
    await h.ended;
    await waitFor(() => !existsSync(h.dir));
    h.manager.shutdown();
    const ref = execFileSync("git", ["rev-parse", "--verify", `refs/heads/bossman/${h.ticketId}`], { cwd: h.workspaces.repoDir(h.projectId) }).toString().trim();
    expect(ref).toMatch(/^[0-9a-f]{40}$/);
  }, 60_000);

  it("keeps a live run going when a message arrives and its working copy is still there", async () => {
    const h = start(true);
    await waitFor(() => h.events.some((e) => e.type === "run.started"));
    // A message for a run whose copy is intact is queued for the next turn, not mistaken for a vanished folder.
    h.manager.handle({ type: "run.message", runId: h.runId, text: "Carry on.", interrupt: false });
    expect(h.events.some((e) => e.type === "run.ended")).toBe(false);
    expect(existsSync(path.join(h.dir, ".git"))).toBe(true);
    h.releaseTurn();
    await h.ended;
    const end = h.events.find((e) => e.type === "run.ended") as { error: string | null };
    expect(end.error).toBeNull();
    expect(calls(h.dump).map((c) => c.text)).toEqual(["Work.", "Carry on."]);
    h.manager.shutdown();
  }, 60_000);

  it("drops a pending release when a fresh run for the same ticket is already going when the old one ends", async () => {
    const h = start(true);
    await waitFor(() => h.events.some((e) => e.type === "run.started"));
    h.manager.handle({ type: "workspace.release", projectId: h.projectId, ticketId: h.ticketId });
    expect(h.manager.releasesHeldBack()).toContain(h.ticketId);
    expect(existsSync(path.join(h.dir, ".git"))).toBe(true);

    // A second run for the same ticket starts before the first ends: it has the copy now. When the first ends, the older
    // pending release must not delete the copy from under the newer run, so it is dropped rather than run.
    const second = randomUUID();
    h.manager.handle({
      type: "run.start",
      runId: second,
      agentId: randomUUID(),
      agentKind: "opencode",
      model: null,
      fundingSourceId: randomUUID(),
      cwd: h.dir,
      prompt: "Work again.",
      mcpToken: "bm_sess_test2",
      workspace: { projectId: h.projectId, ticketId: h.ticketId, repoUrl: h.repo, baseRef: "main" },
    });
    await waitFor(() => h.events.filter((e) => e.type === "run.started").length >= 2);
    h.releaseTurn();
    await h.ended;
    // The first run has ended; its held release is dropped (the second run has the copy now), so nothing is deleted.
    await waitFor(() => h.manager.releasesHeldBack().length === 0);
    expect(existsSync(path.join(h.dir, ".git"))).toBe(true);
    h.manager.shutdown();
  }, 60_000);
});

describe("a working copy that disappears mid-run (BOS-4305)", () => {
  it("ends the run with a plain-words error naming the missing working copy, instead of going on", async () => {
    const h = start(true);
    await waitFor(() => h.events.some((e) => e.type === "run.started"));

    // The copy vanishes (an older runner, a manual delete): a message arriving for the running turn notices and ends it.
    rmSync(h.dir, { recursive: true, force: true });
    h.manager.handle({ type: "run.message", runId: h.runId, text: "Carry on.", interrupt: false });
    await h.ended;
    const end = h.events.find((e) => e.type === "run.ended") as { error: string | null };
    expect(end.error).toBe(workspaceGoneError(h.ticketId));
    expect(end.error).toContain("disappeared");
    // Nothing more went to the agent once the copy was gone (the held first turn was cancelled, not continued).
    expect(calls(h.dump)).toHaveLength(0);
    h.manager.shutdown();
  }, 60_000);

  it("ends the run the same way when the copy went between turns", async () => {
    const h = start(false);
    await waitFor(() => h.events.some((e) => e.type === "run.started"));
    // The first turn ends by itself (no hold); the folder is gone by the time a followed message would open the next turn.
    rmSync(h.dir, { recursive: true, force: true });
    h.manager.handle({ type: "run.message", runId: h.runId, text: "Carry on.", interrupt: false });
    await h.ended;
    const end = h.events.find((e) => e.type === "run.ended") as { error: string | null };
    expect(end.error).toBe(workspaceGoneError(h.ticketId));
    h.manager.shutdown();
  }, 60_000);
});
