// BOS-4305: a ticket's working copy is never deleted while a run is still using it, and a copy that goes missing
// mid-run ends that run plainly instead of leaving it to fail every read and write. Drives a stand-in ACP adapter that
// holds its first turn until the test says so (fake-turn-acp.mjs), with the real Workspaces, so a release really deletes
// a checkout and a vanished folder is really gone.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { INSTRUCTION_MISMATCH, workspaceGoneError, type RunnerEvent } from "@boss-man/shared";
import { SessionManager } from "../src/session-manager.js";
import { Workspaces } from "../src/workspace.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-turn-acp.mjs");
// This fixture sends no instructionBundle, like an older server. Even a README-only checkout starts held.
const firstPrompt = `Work.\n\n${INSTRUCTION_MISMATCH} Do not read or follow them in this run.`;

function gitRepo() {
  const repo = mkdtempSync(path.join(tmpdir(), "bm-remote-"));
  const g = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  g("init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "README.md"), "app\n");
  g("add", ".");
  g("commit", "-qm", "init");
  return repo;
}

const waitFor = async (ok: () => boolean, ms = 30_000) => {
  const until = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

let open: SessionManager | undefined;
afterEach(() => open?.shutdown());

/** One runner with its own repo and workspaces root; `run()` starts runs on it, each with its first turn held open. */
function runner(onEvent: (e: RunnerEvent) => void = () => {}) {
  const repo = gitRepo();
  const workspaces = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
  const projectId = randomUUID();
  const events: RunnerEvent[] = [];
  const envOf = new Map<string, () => Promise<Record<string, string>>>();
  const manager = new SessionManager({
    mcpUrl: "http://127.0.0.1:9/mcp",
    baseEnv: { PATH: process.env.PATH },
    adapterBins: { opencode: fake },
    workspaces,
    resolveEnv: (runId) => envOf.get(runId)!(),
    emit: (e) => {
      events.push(e);
      onEvent(e);
    },
  });
  open = manager;

  const spec = (ticketId: string) => ({ projectId, ticketId, repoUrl: repo, baseRef: "main" });
  const release = (ticketId: string, keepScratch?: boolean) => manager.handle({ type: "workspace.release", projectId, ticketId, keepScratch });
  const hasCopy = (ticketId: string) => existsSync(path.join(workspaces.ticketDir(ticketId), ".git"));

  /** `secrets` stands in for the server's answer, the first thing a starting run waits for. */
  function run(ticketId: string, secrets: Promise<void> = Promise.resolve()) {
    const work = mkdtempSync(path.join(tmpdir(), "bm-4305-"));
    const dump = path.join(work, "calls.jsonl");
    const gate = path.join(work, "let-the-turn-end");
    const failTool = path.join(work, "fail-a-tool-call");
    const runId = randomUUID();
    envOf.set(runId, () => secrets.then(() => ({ DUMP: dump, FAKE_RELEASE_TURN: gate, FAKE_FAIL_TOOL: failTool })));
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
      workspace: spec(ticketId),
    });
    const prompts = () => (existsSync(dump) ? readFileSync(dump, "utf8").trim().split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { text: string }).text) : []);
    const end = () => events.find((e): e is Extract<RunnerEvent, { type: "run.ended" }> => e.type === "run.ended" && e.runId === runId);
    return {
      runId,
      prompts,
      end,
      /** The agent has its first prompt and holds the turn: everything before it (the checkpoint too) is done. */
      working: () => waitFor(() => prompts().length === 1),
      endTurn: () => writeFileSync(gate, ""),
      /** Has the agent report one failed tool call, and waits until the runner has passed it on. */
      failToolCall: async () => {
        const failed = () => events.filter((e) => e.type === "run.update" && e.runId === runId && (e.update as { status?: string }).status === "failed").length;
        const before = failed();
        writeFileSync(failTool, "");
        await waitFor(() => failed() > before);
      },
      ended: () => waitFor(() => !!end()),
      say: (text: string) => manager.handle({ type: "run.message", runId, text, interrupt: false }),
    };
  }
  return { manager, events, workspaces, projectId, spec, release, hasCopy, run };
}

describe("a release waits for the runs that use the ticket's copy (BOS-4305)", () => {
  it("keeps the checkout while a run is live, then frees it cleanly once the run ends, keeping the branch", async () => {
    const r = runner();
    const ticket = randomUUID();
    const run = r.run(ticket);
    await run.working();
    expect(r.events.find((e) => e.type === "run.workspace")).toMatchObject({ ticketId: ticket, branch: `bossman/${ticket}`, created: true });

    // The server's release arrives mid-run: it is held back and the checkout stays, so the run can go on working.
    r.release(ticket);
    expect(r.manager.releasesHeldBack()).toEqual([ticket]);
    run.say("Carry on.");
    expect(run.end()).toBeUndefined();
    expect(r.hasCopy(ticket)).toBe(true);

    // The run ends normally, its queued message read: only now is the copy removed, and its branch is kept.
    run.endTurn();
    await run.ended();
    expect(run.end()!.error).toBeNull();
    expect(run.prompts()).toEqual([firstPrompt, "Carry on."]);
    await waitFor(() => !existsSync(r.workspaces.ticketDir(ticket)));
    expect(r.manager.releasesHeldBack()).toEqual([]);
    const ref = execFileSync("git", ["rev-parse", "--verify", `refs/heads/bossman/${ticket}`], { cwd: r.workspaces.repoDir(r.projectId) }).toString().trim();
    expect(ref).toMatch(/^[0-9a-f]{40}$/);
  }, 90_000);

  it("still frees the copy when a run on another ticket ended in between", async () => {
    const r = runner();
    const [ticket, other] = [randomUUID(), randomUUID()];
    const run = r.run(ticket);
    const unrelated = r.run(other);
    await run.working();
    await unrelated.working();
    r.release(ticket);
    r.release(other);

    unrelated.endTurn();
    await unrelated.ended();
    await waitFor(() => !existsSync(r.workspaces.ticketDir(other)));
    expect(r.manager.releasesHeldBack()).toEqual([ticket]);
    expect(r.hasCopy(ticket)).toBe(true);

    run.endTurn();
    await waitFor(() => !existsSync(r.workspaces.ticketDir(ticket)));
  }, 90_000);

  // BOS-3938: a merged ticket's release asks to keep the scratch folder for its watch; being held must not lose that.
  it("still keeps the ticket's scratch when the held release asked for it", async () => {
    const r = runner();
    const ticket = randomUUID();
    const run = r.run(ticket);
    await run.working();
    r.release(ticket, true);
    expect(r.manager.releasesHeldBack()).toEqual([ticket]);
    run.endTurn();
    await waitFor(() => !existsSync(r.workspaces.ticketDir(ticket)));
    expect(existsSync(path.join(r.workspaces.root, "scratch-keep", ticket))).toBe(true);
  }, 90_000);

  it("holds a release for a run that is still starting, and lets it go if that run never gets to its agent", async () => {
    const r = runner();
    const ticket = randomUUID();
    await r.workspaces.ensure(r.spec(ticket), {});
    let refuse!: (err: Error) => void;
    const run = r.run(ticket, new Promise((_, reject) => (refuse = reject)));
    r.release(ticket);
    expect(r.manager.releasesHeldBack()).toEqual([ticket]);
    expect(r.hasCopy(ticket)).toBe(true);

    refuse(new Error("HTTP 403"));
    await run.ended();
    await waitFor(() => !existsSync(r.workspaces.ticketDir(ticket)));
  }, 90_000);

  it("holds a release sent the moment the run ends until its agent has stopped", async () => {
    const ticket = randomUUID();
    let heldAtEnd: string[] = [];
    // As the server does (BOS-4305): it asks for the release as soon as it hears run.ended.
    const r = runner((e) => {
      if (e.type !== "run.ended") return;
      r.release(ticket);
      heldAtEnd = r.manager.releasesHeldBack();
    });
    const run = r.run(ticket);
    await run.working();
    run.endTurn();
    await run.ended();
    expect(heldAtEnd).toEqual([ticket]);
    await waitFor(() => !existsSync(r.workspaces.ticketDir(ticket)));
  }, 90_000);

  it("drops a held release when a fresh run takes the same ticket up", async () => {
    const r = runner();
    const ticket = randomUUID();
    const first = r.run(ticket);
    await first.working();
    r.release(ticket);
    expect(r.manager.releasesHeldBack()).toEqual([ticket]);

    const second = r.run(ticket);
    expect(r.manager.releasesHeldBack()).toEqual([]);
    await second.working();
    first.endTurn();
    await first.ended();
    second.endTurn();
    await second.ended();
    expect(second.end()!.error).toBeNull();
    expect(r.hasCopy(ticket)).toBe(true);
  }, 90_000);
});

describe("a working copy that disappears mid-run (BOS-4305)", () => {
  const vanish = async () => {
    const r = runner();
    const ticket = randomUUID();
    const run = r.run(ticket);
    await run.working();
    return { ticket, run, vanish: () => rmSync(r.workspaces.ticketDir(ticket), { recursive: true, force: true }) };
  };

  it("ends the run with a plain-words error when a message arrives for it, and the agent reads nothing more", async () => {
    const c = await vanish();
    c.vanish();
    c.run.say("Carry on.");
    expect(c.run.end()!.error).toBe(workspaceGoneError(c.ticket));
    expect(c.run.end()!.error).toMatch(/working copy disappeared while it was running .* a fresh run can rebuild the copy/);
    expect(c.run.prompts()).toEqual([firstPrompt]);
  }, 90_000);

  it("ends the run the same way when its turn ends", async () => {
    const c = await vanish();
    c.vanish();
    c.run.endTurn();
    await c.run.ended();
    expect(c.run.end()!.error).toBe(workspaceGoneError(c.ticket));
  }, 90_000);

  it("ends the run on a failed tool call, but only once the copy is really gone", async () => {
    const c = await vanish();
    await c.run.failToolCall();
    expect(c.run.end()).toBeUndefined();
    c.vanish();
    await c.run.failToolCall();
    await c.run.ended();
    expect(c.run.end()!.error).toBe(workspaceGoneError(c.ticket));
  }, 90_000);
});
