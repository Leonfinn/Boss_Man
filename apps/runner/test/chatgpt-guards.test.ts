// BOS-4885: no agent and no project code reaches the saved ChatGPT login. A fenced run and check can't read it; before anything
// works outside the fence it is taken off the disk; and the runner's own messages never carry it. The stand-in is stand-in-openai.ts.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHATGPT_ERRORS, CHATGPT_NOT_REMOVED, FENCE_UNAVAILABLE_ERROR, RunnerCommand, RunnerEvent } from "@boss-man/shared";
import { ChatgptSignin } from "../src/chatgpt-signin.js";
import { levelFor, probeLandlock, runnerFence } from "../src/fence.js";
import { SessionManager } from "../src/session-manager.js";
import { Workspaces } from "../src/workspace.js";
import { standInOpenAi, type StandInOpenAi } from "./stand-in-openai.js";

const level = levelFor(probeLandlock().abi).level;
const live = level !== "unavailable";
const FAKE_REACH = path.join(import.meta.dirname, "fake-reach.mjs");

let openai: StandInOpenAi;
beforeEach(async () => {
  openai = await standInOpenAi();
});
afterEach(() => openai.close());

/** A runner laid out as main.ts lays it out, with its sign-in, its ticket copies and its runs wired together the same way. */
function runner(o: { stuckDisk?: () => boolean } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "bm-chatgpt-"));
  const dataDir = path.join(root, "runner-data");
  const login = path.join(dataDir, "chatgpt", "login.json");
  const events: RunnerEvent[] = [];
  const replies = new Map<string, { ok: boolean; data?: unknown; error?: string }>();
  const logs: string[] = [];
  const workspaces = new Workspaces(path.join(root, "workspaces"), { ...process.env }, path.join(root, "workspaces", ".bossman-coord"));
  if (live) workspaces.checkFence = { home: path.join(dataDir, "agents", "merge-check") };
  const chatgpt = new ChatgptSignin({
    root: path.join(dataDir, "chatgpt"),
    fence: "full",
    emit: (r) => events.push(r),
    log: (m) => logs.push(m),
    endpoints: openai.endpoints,
    unfencedLive: () => sessions.unfencedRunLive() || workspaces.unfencedWorkLive(),
    ...(o.stuckDisk
      ? {
          writeFile: (f: string, t: string) => {
            if (o.stuckDisk!()) throw new Error("EROFS");
            writeFileSync(f, t, { mode: 0o600 });
          },
        }
      : {}),
  });
  workspaces.removeSavedLogin = () => chatgpt.removeForUnfenced();
  const waiting = new Map<string, () => void>();
  const sessions: SessionManager = new SessionManager({
    chatgpt,
    mcpUrl: "http://127.0.0.1:1/mcp",
    baseEnv: { PATH: process.env.PATH, HOME: path.join(root, "node") },
    resolveEnv: async () => ({ REACH_SECRET: login }),
    adapterBins: { claude: FAKE_REACH },
    workspaces,
    ...(live ? { fence: runnerFence(level, dataDir, path.join(root, "workspaces")) } : {}),
    emit: (e) => {
      events.push(e);
      if (e.type === "run.ended") waiting.get(e.runId)?.();
    },
    reply: (id, r) => {
      replies.set(id, r as never);
      waiting.get(id)?.();
    },
  } as ConstructorParameters<typeof SessionManager>[0]);
  const done = (id: string) => new Promise<void>((r) => waiting.set(id, r));
  /** Sends a command as the server would: through the wire shape. */
  const ask = async (command: Record<string, unknown>) => {
    const requestId = randomUUID();
    const answered = done(requestId);
    sessions.handle(RunnerCommand.parse({ ...command, requestId }));
    await answered;
    return replies.get(requestId)!;
  };
  const signIn = async () => {
    const start = await ask({ type: "chatgpt.signin.start", unattendedConsent: true });
    expect(start).toMatchObject({ ok: true });
    return ask({ type: "chatgpt.signin.finish", address: openai.approve((start.data as { url: string }).url) });
  };
  /** One run of the probe that tries to read the login file, and what it managed. */
  const run = async (extra: { fence?: boolean; boardToolsOnly?: boolean }) => {
    const cwd = path.join(root, "workspaces", "tickets", randomUUID());
    mkdirSync(cwd, { recursive: true });
    const runId = randomUUID();
    const ended = done(runId);
    sessions.handle({ type: "run.start", runId, agentId: randomUUID(), agentKind: "claude", model: null, fundingSourceId: null, cwd, prompt: "probe", mcpToken: "t", ...extra } as never);
    await ended;
    const file = path.join(cwd, "reach.json");
    const end = events.find((e) => e.type === "run.ended" && e.runId === runId) as { error: string | null };
    return { read: existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { readSecret: boolean }).readSecret : null, error: end.error };
  };
  const onDisk = () => existsSync(login) && [...openai.secrets].some((s) => readFileSync(login, "utf8").includes(s));
  return { root, dataDir, login, events, replies, logs, workspaces, chatgpt, sessions, ask, signIn, run, onDisk };
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
/** A ticket's own copy of a small project. */
async function ticketCopy(ws: Workspaces, files: Record<string, string> = {}) {
  const url = mkdtempSync(path.join(tmpdir(), "bm-remote-"));
  git(url, "init", "-q", "-b", "main");
  for (const [f, text] of Object.entries({ "README.md": "v1\n", ...files })) writeFileSync(path.join(url, f), text);
  git(url, "add", ".");
  git(url, "commit", "-q", "-m", "v1");
  const spec = { projectId: randomUUID(), ticketId: randomUUID(), repoUrl: url, baseRef: "main" };
  await ws.ensure(spec);
  return spec;
}

describe("the server's commands", () => {
  it("signs in, checks and signs out, and no message carries a token, a code or what was pasted", async () => {
    const r = runner();
    expect(await r.signIn()).toMatchObject({ ok: true, data: { state: "signed_in", email: "owner@example.com" } });
    expect(await r.ask({ type: "chatgpt.check" })).toMatchObject({ ok: true, data: { state: "signed_in" } });
    const second = await r.ask({ type: "chatgpt.signin.start", unattendedConsent: true });
    const pasted = openai.approve((second.data as { url: string }).url);
    expect(await r.ask({ type: "chatgpt.signin.finish", address: pasted.replace(/state=[^&]+/, "state=other") })).toEqual({ ok: false, error: CHATGPT_ERRORS.other_link });
    openai.mode = { error: "invalid_grant" };
    expect(await r.ask({ type: "chatgpt.signin.finish", address: pasted })).toEqual({ ok: false, error: CHATGPT_ERRORS.code_refused });
    openai.mode = "ok";
    expect(await r.ask({ type: "chatgpt.signout" })).toMatchObject({ ok: true, data: { told: true, reading: { state: "signed_out", ownerSignedOut: true } } });
    expect(r.onDisk()).toBe(false);

    const said = JSON.stringify([r.events, [...r.replies.values()], r.logs]);
    expect(openai.secrets.size).toBeGreaterThan(5);
    expect([...openai.secrets].filter((s) => said.includes(s))).toEqual([]);
    for (const e of r.events) expect(RunnerEvent.safeParse(e).success).toBe(true);
  });

  it("can't be asked to sign in without the owner's consent", () => {
    const start = { type: "chatgpt.signin.start", requestId: randomUUID() };
    expect(RunnerCommand.safeParse({ ...start, unattendedConsent: true }).success).toBe(true);
    for (const c of [start, { ...start, unattendedConsent: false }]) expect(RunnerCommand.safeParse(c).success).toBe(false);
  });
});

describe("a run and the saved login", () => {
  it.skipIf(!live)("a fenced run can't read it, and it stays", async () => {
    const r = runner();
    await r.signIn();
    expect(await r.run({ fence: true })).toEqual({ read: false, error: null });
    expect(r.onDisk()).toBe(true);
    expect(r.sessions.unfencedRunLive()).toBe(false);
  });

  it("a run outside the fence finds it gone, and OpenAI has ended it", async () => {
    const r = runner();
    await r.signIn();
    const out = await r.run({ fence: false });
    // The file is still there to read, with no token in it.
    expect(out).toEqual({ read: true, error: null });
    expect(r.onDisk()).toBe(false);
    expect(r.chatgpt.reading()).toMatchObject({ state: "signed_out", reason: "fence_off", ownerSignedOut: true });
    await expect.poll(() => openai.liveLogins()).toEqual([]);
    // The owner can sign in again once that run is over.
    await expect.poll(() => r.sessions.unfencedRunLive()).toBe(false);
    expect(await r.signIn()).toMatchObject({ ok: true });
  });

  it("a run with only Boss Man's own tools can't read files, so it costs the owner nothing", async () => {
    const r = runner();
    await r.signIn();
    await r.run({ fence: false, boardToolsOnly: true });
    expect(r.onDisk()).toBe(true);
  });

  it("a run outside the fence doesn't start when the login can't be removed", async () => {
    let stuck = false;
    const r = runner({ stuckDisk: () => stuck });
    await r.signIn();
    stuck = true;
    // A folder in the file's place is the one thing the plain delete that follows a failed write can't take away, for any user.
    rmSync(r.login);
    mkdirSync(path.join(r.login, "x"), { recursive: true });
    expect(await r.run({ fence: false })).toEqual({ read: null, error: CHATGPT_NOT_REMOVED });
  });

  it("a run that must be fenced on a computer that can't is refused as before, and the login is kept", async () => {
    const r = runner();
    await r.signIn();
    const sessions = new SessionManager({ chatgpt: r.chatgpt, mcpUrl: "http://127.0.0.1:1/mcp", baseEnv: {}, resolveEnv: async () => ({}), fence: runnerFence("unavailable", r.dataDir, r.root), emit: (e) => r.events.push(e) } as ConstructorParameters<typeof SessionManager>[0]);
    sessions.handle({ type: "run.start", runId: randomUUID(), agentId: randomUUID(), agentKind: "claude", model: null, cwd: r.root, prompt: "x", mcpToken: "t", fence: true } as never);
    await expect.poll(() => r.events.some((e) => e.type === "run.ended" && e.error === FENCE_UNAVAILABLE_ERROR)).toBe(true);
    expect(r.onDisk()).toBe(true);
  });
});

describe("moving to a new host", () => {
  it("the guide leaves the login's folder out of the copy, by the name the runner gives it", () => {
    const repo = path.join(import.meta.dirname, "..", "..", "..");
    const folder = /new ChatgptSignin\(\{\s*root: path\.join\(dataDir, "([^"]+)"\)/.exec(readFileSync(path.join(repo, "apps/runner/src/main.ts"), "utf8"))?.[1];
    expect(folder).toBeTruthy();
    const guide = readFileSync(path.join(repo, "docs/21-move-to-new-host.md"), "utf8").split("\n");
    // The step that says what to copy, and the table that says what moves.
    const copy = guide.find((l) => l.startsWith("4. Copy the backup"));
    expect(copy).toContain(`without any \`runner-data/${folder}/\``);
    expect(copy).toContain(`--exclude='runner-data/${folder}/'`);
    expect(guide.find((l) => l.startsWith("| A ChatGPT sign-in"))).toMatch(new RegExp(`runner-data/${folder}/.*\\*\\*Never copied\\.\\*\\*`));
  });
});

describe("the project's own code and the saved login", () => {
  const look = (file: string) => `grep -c '"refresh":"' ${file} || true`;

  it.skipIf(!live)("a merge check that wasn't asked to be fenced is fenced while a login is saved here, and can't read it", async () => {
    const r = runner();
    const spec = await ticketCopy(r.workspaces);
    await r.signIn();
    const out = await r.ask({ type: "workspace.verify", projectId: spec.projectId, ticketId: spec.ticketId, command: `cat ${r.login}; true` });
    expect(out).toMatchObject({ ok: true, data: { ok: true, fenced: true } });
    expect([...openai.secrets].some((s) => JSON.stringify(out).includes(s))).toBe(false);
    expect(r.onDisk()).toBe(true);
    // Nobody signed in: the check runs as it always did.
    await r.ask({ type: "chatgpt.signout" });
    const plain = await r.ask({ type: "workspace.verify", projectId: spec.projectId, ticketId: spec.ticketId, command: "true" });
    expect((plain.data as { fenced?: boolean }).fenced).toBeUndefined();
  });

  it("a check that can't be fenced finds it gone, and doesn't run when it can't be removed", async () => {
    let stuck = false;
    const r = runner({ stuckDisk: () => stuck });
    r.workspaces.checkFence = null;
    const spec = await ticketCopy(r.workspaces);
    await r.signIn();
    expect(r.onDisk()).toBe(true);
    expect((await r.workspaces.verify(spec, look(r.login))).output.trim()).toBe("0");
    expect(r.onDisk()).toBe(false);

    await r.signIn();
    r.workspaces.removeSavedLogin = () => Promise.reject(new Error("still there"));
    await expect(r.workspaces.verify(spec, "touch ran.txt")).rejects.toThrow("still there");
    expect(existsSync(path.join(r.root, "workspaces", "tickets", spec.ticketId, "ran.txt"))).toBe(false);
    expect(r.workspaces.unfencedWorkLive()).toBe(false);
  });

  it("no sign-in can be started while a check runs outside the fence", async () => {
    const r = runner();
    r.workspaces.checkFence = null;
    const spec = await ticketCopy(r.workspaces);
    const go = path.join(r.root, "go");
    const check = r.workspaces.verify(spec, `while [ ! -e ${go} ]; do sleep 0.05; done`);
    await expect.poll(() => r.workspaces.unfencedWorkLive()).toBe(true);
    expect(await r.ask({ type: "chatgpt.signin.start", unattendedConsent: true })).toEqual({ ok: false, error: CHATGPT_ERRORS.unfenced_run });
    writeFileSync(go, "");
    await check;
    expect(await r.signIn()).toMatchObject({ ok: true });
  });

  it("installing a review copy's packages outside the fence finds it gone too", async () => {
    const r = runner();
    const bin = mkdtempSync(path.join(tmpdir(), "bm-bin-"));
    writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh\nmkdir -p node_modules\n{ ${look(r.login)}; } > node_modules/seen\n`);
    chmodSync(path.join(bin, "pnpm"), 0o755);
    const root = path.join(r.root, "workspaces-2");
    const ws = new Workspaces(root, { ...process.env, PATH: `${bin}:${process.env.PATH}` }, undefined, path.join(root, "gate-store"), { level: "unavailable", pnpmStore: path.join(root, ".pnpm-store") });
    ws.removeSavedLogin = () => r.chatgpt.removeForUnfenced();
    const spec = await ticketCopy(ws, { "package.json": '{ "name": "x", "private": true }\n', "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    const copy = await ws.ensureReview({ ...spec, review: true });
    await r.signIn();
    expect(await ws.installReviewDeps(spec)).toMatchObject({ installed: true });
    expect(readFileSync(path.join(copy.path, "node_modules", "seen"), "utf8").trim()).toBe("0");
    expect(r.onDisk()).toBe(false);
  });
});
