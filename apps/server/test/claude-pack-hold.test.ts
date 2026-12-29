// BOS-5077: with a connected runner that reports no Claude Code pack, only Claude-agent work waits and starts by itself
// once the pack is ready; Codex/OpenCode start. The reason comes from the launcher's fault note (with its retry state),
// and Try again reaches the launcher's retry-now route. (Shared setup/task screens come with BOS-5074.)
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { runners as runnersTable, settings, tickets, wakes } from "../src/db/schema.js";
import { claudePackFaultReader, claudePackMissing, claudePackReason, type ClaudePackFault } from "../src/services/claude-pack-state.js";
import { CLAUDE_PACK_WATCH_FEATURE, startHoldButton, startHoldHref, startPromise, type RunnerCommand } from "@boss-man/shared";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  if (ctx) await rm(ctx.dir, { recursive: true, force: true });
  ctx = undefined;
});

const KEY = "k".repeat(43);

async function setup(opts: { launcher?: boolean; features?: string[] } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "bm-claude-hold-"));
  await mkdir(path.join(dir, "inbox"));
  await mkdir(path.join(dir, "outbox"));
  await writeFile(path.join(dir, "key"), `${KEY}\n`);
  let packFault: Record<string, unknown> | null = null;
  let packInstalling = false;
  let packInstalled = false;
  let retryResult: Record<string, unknown> = { ok: true };
  const retryCalls: string[] = [];
  let clockOffset = 0;
  const { db, close } = await openPglite();
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    limits: { quickBatchMs: 0 },
    workspaceRoot: "/ws",
    now: () => new Date(Date.now() + clockOffset),
    ...(opts.launcher === false ? {} : { launcher: { url: "http://launcher:3105", keyFile: path.join(dir, "key") } }),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/runners" && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify([{ slug: "app-co", state: "running", status: "Up", image: "boss-man-runner:current", current: true, ...(packFault ? { packFault } : {}), ...(packInstalling ? { packInstalling: true } : {}), ...(packInstalled ? { packInstalled: true } : {}) }]), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.pathname === "/runners/app-co/pack/retry" && init?.method === "POST") {
        retryCalls.push("POST /runners/app-co/pack/retry");
        return new Response(JSON.stringify(retryResult), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof globalThis.fetch,
  });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  await db.insert(settings).values({ key: `runner-slug:${company.id}`, value: "app-co" }).onConflictDoUpdate({ target: settings.key, set: { value: "app-co" } });
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  const codex = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Codex Hand", agentKind: "codex" })).json() as { id: string };
  const opencode = (await req("POST", `/api/companies/${company.id}/agents`, { name: "OpenCode Hand", agentKind: "opencode" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runnersTable).where(eq(runnersTable.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true), opts.features ?? [CLAUDE_PACK_WATCH_FEATURE]);
  const setPack = async (versions: Record<string, string>) => {
    await built.runners.touch(runnerRow!, "img", versions);
  };
  const noClaudePack = { opencode: "1.19.3", "codex-acp": "2.2.2" };
  const readyPack = { ...noClaudePack, "claude-code": "2.1.316", "claude-agent-acp": "1.0.0" };
  const starts = () => sent.filter((c): c is Extract<RunnerCommand, { type: "run.start" }> => c.type === "run.start");
  return {
    ...built,
    db,
    close,
    dir,
    req,
    company,
    ceo,
    project,
    codex,
    opencode,
    runnerRow: runnerRow!,
    sent,
    starts,
    setPack,
    noClaudePack,
    readyPack,
    retryCalls,
    advance: (ms: number) => (clockOffset += ms),
    setPackFault: (f: Record<string, unknown> | null) => (packFault = f),
    setPackInstalling: (v: boolean) => (packInstalling = v),
    setPackInstalled: (v: boolean) => (packInstalled = v),
    setRetryResult: (r: Record<string, unknown>) => (retryResult = r),
  };
}

describe("BOS-5077: Claude Code missing on a connected runner", () => {
  it("only Claude work waits, Codex/OpenCode still start, and the wake starts by itself when the pack is ready", async () => {
    const c = (ctx = await setup());
    await c.setPack(c.noClaudePack);
    // A working Claude account, so the only thing holding the CEO is the missing pack.
    const { secret } = (await c.req("POST", "/api/secrets", { name: "CEO Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: c.company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const plan = (await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic", secretId: secret.id })).json() as { id: string };
    expect((await c.req("PATCH", `/api/agents/${c.ceo.id}`, { fundingSourceId: plan.id, agentKind: "claude", model: "claude-sonnet-4-5" })).statusCode).toBe(200);
    c.setPackFault({ reason: "the install stopped with an error", kind: "error", since: new Date().toISOString(), attempt: 1, nextTryAt: new Date(Date.now() + 60_000).toISOString() });

    // A task given to a Claude agent waits with a visible reason instead of launching to fail.
    const claudeTicket = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Claude work", assigneeAgentId: c.ceo.id })).json() as { id: string };
    // Codex and OpenCode tasks still start while Claude Code is missing.
    const codexTicket = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Codex work", assigneeAgentId: c.codex.id })).json() as { id: string };
    const opencodeTicket = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "OpenCode work", assigneeAgentId: c.opencode.id })).json() as { id: string };
    await c.scheduler.tick();
    expect(c.starts().map((s) => s.agentId).sort()).toEqual([c.codex.id, c.opencode.id].sort());
    expect(c.starts().some((s) => s.agentId === c.ceo.id)).toBe(false);
    // The Claude task is not in progress (never launched, so no Failed run); its wake is queued and says why.
    const [claudeRow] = await c.db.select().from(tickets).where(eq(tickets.id, claudeTicket.id));
    expect(claudeRow!.systemState).toBe("backlog");
    expect(c.starts().some((s) => s.cwd === `/ws/${codexTicket.id}`)).toBe(true);
    expect(c.starts().some((s) => s.cwd === `/ws/${opencodeTicket.id}`)).toBe(true);
    const w = (await c.db.select().from(wakes).where(eq(wakes.ticketId, claudeTicket.id)))[0]!;
    expect(w.status).toBe("queued");
    expect(w.statusReason).toContain("Claude Code isn't installed on this runner yet");
    expect(w.statusReason).toContain("the install stopped with an error");

    // The runner reports a ready pack (the launcher installed it in the background, no restart): the held task starts
    // by itself on the next pass, even though the old fault note is still there (readiness is from the runner's report).
    await c.setPack(c.readyPack);
    // Between the ready report and the next scheduler tick the wake still carries the old Claude pack reason; the task
    // reads as starting, never as the raw internal reason.
    const boardBeforeTick = (await c.req("GET", `/api/projects/${c.project.id}/board`)).json() as { columns: Array<{ tickets: Array<{ id: string; startHold?: { code: string; reason?: string | null } }> }> };
    const beforeTick = boardBeforeTick.columns.flatMap((col) => col.tickets).find((t) => t.id === claudeTicket.id)?.startHold;
    expect(beforeTick).toMatchObject({ code: "starting" });
    expect(beforeTick?.reason ?? null).toBeNull();
    expect(((await c.req("GET", `/api/tickets/${claudeTicket.id}`)).json() as { startHold?: { code: string } }).startHold).toMatchObject({ code: "starting" });
    await c.scheduler.tick();
    expect(c.starts().some((s) => s.agentId === c.ceo.id && s.cwd === `/ws/${claudeTicket.id}`)).toBe(true);
  });

  it("setup, the Board card and the task page carry the Claude Code hold with reason and retry state, only for Claude agents", async () => {
    const c = (ctx = await setup());
    await c.setPack(c.noClaudePack);
    const { secret } = (await c.req("POST", "/api/secrets", { name: "CEO Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: c.company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const plan = (await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic", secretId: secret.id })).json() as { id: string };
    expect((await c.req("PATCH", `/api/agents/${c.ceo.id}`, { fundingSourceId: plan.id, agentKind: "claude", model: "claude-sonnet-4-5" })).statusCode).toBe(200);
    const soon = new Date(Date.now() + 5 * 60_000).toISOString();
    c.setPackFault({ reason: "the installer couldn't download Claude Code", kind: "network", since: new Date().toISOString(), attempt: 2, nextTryAt: soon });
    const ticket = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Claude work", assigneeAgentId: c.ceo.id })).json() as { id: string };
    type Hold = { code: string; agentId?: string | null; kind?: string | null; attempt?: number | null; nextTryAt?: string | null; installing?: boolean | null; variant?: string | null };
    const block = async () => (await c.req("GET", `/api/companies/${c.company.id}/start-block`)).json() as { holds: Hold[]; someCanStart?: boolean };
    const b1 = await block();
    const hold = b1.holds.find((h) => h.code === "claude_code" && h.agentId === c.ceo.id);
    expect(hold).toMatchObject({ kind: "network", attempt: 2, nextTryAt: soon, installing: false });
    expect(hold?.variant ?? null).toBeNull();
    // Codex and OpenCode agents are not held by it, so the company still has agents that can start.
    expect(b1.holds.some((h) => h.code === "claude_code" && h.agentId === c.codex.id)).toBe(false);
    expect(b1.someCanStart).toBe(true);
    // The Board card and the task page show the same shared answer.
    const board = (await c.req("GET", `/api/projects/${c.project.id}/board`)).json() as { columns: Array<{ tickets: Array<{ id: string; startHold?: Hold }> }> };
    const cardHold = board.columns.flatMap((col) => col.tickets).find((t) => t.id === ticket.id)?.startHold;
    expect(cardHold).toMatchObject({ code: "claude_code", agentId: c.ceo.id, kind: "network", attempt: 2, nextTryAt: soon });
    expect(((await c.req("GET", `/api/tickets/${ticket.id}`)).json() as { startHold?: Hold }).startHold).toMatchObject({ code: "claude_code", kind: "network", attempt: 2 });

    c.setPackInstalling(true);
    c.advance(4_000);
    const b2 = await block();
    expect(b2.holds.find((h) => h.code === "claude_code" && h.agentId === c.ceo.id)).toMatchObject({ variant: "installing", installing: true });

    c.setPackInstalling(false);
    c.setPackFault({ reason: "the installer couldn't start", kind: "installer", since: new Date().toISOString(), attempt: 1, gaveUp: true });
    c.advance(4_000);
    const b3 = await block();
    expect(b3.holds.find((h) => h.code === "claude_code" && h.agentId === c.ceo.id)).toMatchObject({ variant: "gaveUp", kind: "installer", attempt: 1 });

    // A running install wins over the old gave-up record, up to the moment it ends (Soo's fix 1).
    c.setPackInstalling(true);
    c.advance(4_000);
    expect((await block()).holds.find((h) => h.code === "claude_code" && h.agentId === c.ceo.id)).toMatchObject({ variant: "installing", installing: true });
    c.setPackInstalling(false);

    // No next try recorded: not gave up and not installing, so the waiting words (no promise of a retry) (Soo's fix 2).
    c.setPackFault({ reason: "the installer ran out of memory", kind: "memory", since: new Date().toISOString(), attempt: 1 });
    c.advance(4_000);
    expect((await block()).holds.find((h) => h.code === "claude_code" && h.agentId === c.ceo.id)).toMatchObject({ variant: "waiting", kind: "memory" });
    c.setPackFault(null);
    c.advance(4_000);
    expect((await block()).holds.find((h) => h.code === "claude_code" && h.agentId === c.ceo.id)).toMatchObject({ variant: "waiting", installing: false });

    // Once the runner reports a ready pack the hold clears by itself.
    await c.setPack(c.readyPack);
    c.advance(4_000);
    const b4 = await block();
    expect(b4.holds.some((h) => h.code === "claude_code")).toBe(false);
  });

  it("the retry button calls the launcher beside the runner and returns its answer", async () => {
    const c = (ctx = await setup());
    c.setRetryResult({ ok: false, reason: "the installer ran out of memory", attempt: 1, nextTryAt: new Date(Date.now() + 60_000).toISOString() });
    const res = await c.req("POST", `/api/companies/${c.company.id}/runner/pack/retry`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: false, reason: "the installer ran out of memory", attempt: 1 });
    expect(c.retryCalls).toEqual(["POST /runners/app-co/pack/retry"]);
    c.setRetryResult({ ok: true });
    expect((await c.req("POST", `/api/companies/${c.company.id}/runner/pack/retry`)).json()).toEqual({ ok: true });
  });

  it("plain compose (launcher off): the hold says to run the claude-pack service and offers no Try again button", async () => {
    const c = (ctx = await setup({ launcher: false }));
    await c.setPack(c.noClaudePack);
    const { secret } = (await c.req("POST", "/api/secrets", { name: "CEO Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: c.company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const plan = (await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic", secretId: secret.id })).json() as { id: string };
    expect((await c.req("PATCH", `/api/agents/${c.ceo.id}`, { fundingSourceId: plan.id, agentKind: "claude", model: "claude-sonnet-4-5" })).statusCode).toBe(200);
    type Hold = { code: string; agentId?: string | null; variant?: string | null };
    const block = async () => (await c.req("GET", `/api/companies/${c.company.id}/start-block`)).json() as { holds: Hold[] };
    const hold = (await block()).holds.find((h) => h.code === "claude_code" && h.agentId === c.ceo.id);
    expect(hold).toMatchObject({ variant: "manual" });
    expect(startHoldButton(hold as never)).toBeNull();
    // The wizard tick and Board form say what to do, with no retry button.
    const promise = startPromise({ block: { holds: [hold as never] }, assigneeId: c.ceo.id, assigneeName: "CEO", companyName: "App Co", companyId: c.company.id, mode: "wizard" });
    expect(promise?.text).toContain("docker compose up --no-deps claude-pack");
    expect(promise?.hold).toBeUndefined();
    const ticket = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Claude work", assigneeAgentId: c.ceo.id })).json() as { id: string };
    const board = (await c.req("GET", `/api/projects/${c.project.id}/board`)).json() as { columns: Array<{ tickets: Array<{ id: string; startHold?: Hold }> }> };
    expect(board.columns.flatMap((col) => col.tickets).find((t) => t.id === ticket.id)?.startHold).toMatchObject({ code: "claude_code", variant: "manual" });
  });

  it("plain compose with an older runner: says to restart the runner's container after installing", async () => {
    const c = (ctx = await setup({ launcher: false, features: [] }));
    await c.setPack(c.noClaudePack);
    type Hold = { code: string; agentId?: string | null; variant?: string | null };
    const block = async () => (await c.req("GET", `/api/companies/${c.company.id}/start-block`)).json() as { holds: Hold[] };
    const hold = (await block()).holds.find((h) => h.code === "claude_code" && h.agentId === c.ceo.id);
    expect(hold).toMatchObject({ variant: "manualRestart" });
    expect(startHoldButton(hold as never)).toBeNull();
    const promise = startPromise({ block: { holds: [hold as never] }, assigneeId: c.ceo.id, assigneeName: "CEO", companyName: "App Co", companyId: c.company.id, mode: "board" });
    expect(promise?.text).toContain("Then restart the runner's container, and the task starts by itself.");
  });

  it("a runner older than the pack watcher says to restart the runner only once the launcher confirms the install, and Try again reports restartNeeded", async () => {
    const c = (ctx = await setup({ features: [] }));
    await c.setPack(c.noClaudePack);
    type Hold = { code: string; agentId?: string | null; variant?: string | null };
    const block = async () => (await c.req("GET", `/api/companies/${c.company.id}/start-block`)).json() as { holds: Hold[] };
    // Before the launcher confirms an install, keep the usual waiting words (not "installed, restart").
    expect((await block()).holds.find((h) => h.code === "claude_code" && h.agentId === c.ceo.id)).toMatchObject({ variant: "waiting" });
    c.setPackInstalled(true);
    c.advance(4_000);
    const hold = (await block()).holds.find((h) => h.code === "claude_code" && h.agentId === c.ceo.id);
    expect(hold).toMatchObject({ variant: "restartRunner" });
    expect(startHoldButton(hold as never)).toBe("Open the runner page");
    expect(startHoldHref(hold as never, c.company.id)).toBe(`#/settings/${c.company.id}/runner`);
    const promise = startPromise({ block: { holds: [hold as never] }, assigneeId: c.ceo.id, assigneeName: "CEO", companyName: "App Co", companyId: c.company.id, mode: "board" });
    expect(promise?.text).toBe("The CEO can't start until the runner restarts, because it can't use Claude Code before then. Press Restart on the runner page. The task then starts by itself.");
    c.setRetryResult({ ok: true });
    const res = await c.req("POST", `/api/companies/${c.company.id}/runner/pack/retry`);
    expect(res.json()).toEqual({ ok: true, restartNeeded: true });
  });

  it("reads readiness only from the runner's report, not from a fault note or an older runner that reported nothing", () => {
    expect(claudePackMissing(null)).toBe(false);
    expect(claudePackMissing(undefined)).toBe(false);
    expect(claudePackMissing({ opencode: "1.19.3" })).toBe(true);
    expect(claudePackMissing({ "claude-code": "2.1.316", "claude-agent-acp": "1.0.0" })).toBe(false);
    expect(claudePackMissing({ "claude-code": "2.1.316" })).toBe(false);
    expect(claudePackReason({ reason: "the installer ran out of memory", kind: "memory", since: "x", attempt: 2, nextTryAt: "y" })).toBe("Claude Code isn't installed on this runner yet (the installer ran out of memory). Boss Man is trying again.");
    expect(claudePackReason({ reason: "the installer couldn't start", kind: "installer", since: "x", gaveUp: true })).toBe("Claude Code isn't installed on this runner yet (the installer couldn't start).");
    expect(claudePackReason(null)).toBe("Claude Code isn't installed on this runner yet.");
  });

  it("the reader carries whether an install is running beside the runner (installing fact) and whether the last install succeeded", async () => {
    let container: { packFault?: ClaudePackFault; packInstalling?: boolean; packInstalled?: boolean } | null = { packFault: { reason: "the install stopped with an error", since: "x" } };
    const read = claudePackFaultReader(async () => ({ container }), { ttlMs: 0 });
    expect(await read("app-co")).toMatchObject({ fault: { reason: "the install stopped with an error" }, installing: false, installed: false });
    container = { packFault: { reason: "the install stopped with an error", since: "x" }, packInstalling: true };
    expect(await read("app-co")).toMatchObject({ installing: true });
    container = { packInstalled: true };
    expect(await read("app-co")).toMatchObject({ fault: null, installing: false, installed: true });
    container = null;
    expect(await read("app-co")).toEqual({ fault: null, installing: false, installed: false });
  });
});
