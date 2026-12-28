// BOS-5077: with a connected runner that reports no Claude Code pack, setup and the start check say why (with a
// retry button), only Claude-agent work waits and starts by itself once the pack is ready, and Codex/OpenCode start.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { runners as runnersTable, settings, tickets, wakes } from "../src/db/schema.js";
import { claudePackMissing, claudePackReason } from "../src/services/claude-pack-state.js";
import type { RunnerCommand } from "@boss-man/shared";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  if (ctx) await rm(ctx.dir, { recursive: true, force: true });
  ctx = undefined;
});

const KEY = "k".repeat(43);

async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), "bm-claude-hold-"));
  await mkdir(path.join(dir, "inbox"));
  await mkdir(path.join(dir, "outbox"));
  await writeFile(path.join(dir, "key"), `${KEY}\n`);
  let packFault: Record<string, unknown> | null = null;
  let retryResult: Record<string, unknown> = { ok: true };
  const retryCalls: string[] = [];
  const { db, close } = await openPglite();
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    limits: { quickBatchMs: 0 },
    workspaceRoot: "/ws",
    launcher: { url: "http://launcher:3105", keyFile: path.join(dir, "key") },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/runners" && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify([{ slug: "app-co", state: "running", status: "Up", image: "boss-man-runner:current", current: true, ...(packFault ? { packFault } : {}) }]), { status: 200, headers: { "content-type": "application/json" } });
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
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true));
  const setPack = async (versions: Record<string, string>) => {
    await built.runners.touch(runnerRow!, "img", versions);
  };
  const noClaudePack = { opencode: "1.19.3", "codex-acp": "2.2.2" };
  const readyPack = { ...noClaudePack, "claude-code": "2.1.316", "claude-agent-acp": "1.0.0" };
  const starts = () => sent.filter((c): c is Extract<RunnerCommand, { type: "run.start" }> => c.type === "run.start");
  const block = async () => (await req("GET", `/api/companies/${company.id}/start-block`)).json() as { items: Array<{ id: string; label: string; reason: string; kind?: string; gaveUp?: boolean; nextTryAt?: string }>; noClaude: string[]; claudePack: { reason: string; trying: boolean; gaveUp: boolean; kind?: string; nextTryAt?: string } | null; someCanStart: boolean };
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
    block,
    retryCalls,
    setPackFault: (f: Record<string, unknown> | null) => (packFault = f),
    setRetryResult: (r: Record<string, unknown>) => (retryResult = r),
  };
}

describe("BOS-5077: Claude Code missing on a connected runner", () => {
  it("setup and the start check say why, only Claude work waits, Codex/OpenCode still start, and the wake starts by itself when the pack is ready", async () => {
    const c = (ctx = await setup());
    await c.setPack(c.noClaudePack);
    c.setPackFault({ reason: "the install stopped with an error", kind: "error", since: new Date().toISOString(), attempt: 1, nextTryAt: new Date(Date.now() + 60_000).toISOString() });

    // Setup/start check: a claudeCode hold with the launcher's specific reason and that Boss Man is trying again.
    const before = await c.block();
    const item = before.items.find((i) => i.id === "claudeCode")!;
    expect(item).toMatchObject({ label: "Claude Code on this runner", kind: "error" });
    expect(item.reason).toContain("Claude Code isn't installed on this runner yet (the install stopped with an error)");
    expect(item.reason).toContain("Boss Man is trying again.");
    expect(item.nextTryAt).toBeDefined();
    expect(before.noClaude).toContain(c.ceo.id);
    expect(before.noClaude).not.toContain(c.codex.id);
    expect(before.noClaude).not.toContain(c.opencode.id);
    expect(before.claudePack).toMatchObject({ trying: true, gaveUp: false, kind: "error" });

    // A task given to a Claude agent waits with that visible reason instead of launching to fail.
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

    // The runner reports a ready pack (the launcher installed it in the background, no restart): the held task starts
    // by itself on the next pass, even though the old fault note is still there (readiness is from the runner's report).
    await c.setPack(c.readyPack);
    await c.scheduler.tick();
    expect(c.starts().some((s) => s.agentId === c.ceo.id && s.cwd === `/ws/${claudeTicket.id}`)).toBe(true);
    const after = await c.block();
    expect(after.items.some((i) => i.id === "claudeCode")).toBe(false);
    expect(after.noClaude).toEqual([]);
    expect(after.claudePack).toBeNull();
  });

  it("a given-up fault says so without promising a retry, and the retry button calls the launcher beside the runner", async () => {
    const c = (ctx = await setup());
    await c.setPack(c.noClaudePack);
    c.setPackFault({ reason: "the installer couldn't start", kind: "installer", since: new Date().toISOString(), attempt: 1, gaveUp: true });
    const block = await c.block();
    const item = block.items.find((i) => i.id === "claudeCode")!;
    expect(item).toMatchObject({ kind: "installer", gaveUp: true });
    expect(item.reason).toBe("Claude Code isn't installed on this runner yet (the installer couldn't start).");
    expect(item.reason).not.toMatch(/trying again/);
    expect(item.nextTryAt).toBeUndefined();
    expect(block.claudePack).toMatchObject({ trying: false, gaveUp: true, kind: "installer" });

    // The button: POST /api/companies/:id/runner/pack/retry reaches the launcher's retry-now route and returns its answer.
    c.setRetryResult({ ok: false, reason: "the installer ran out of memory", attempt: 1, nextTryAt: new Date(Date.now() + 60_000).toISOString() });
    const res = await c.req("POST", `/api/companies/${c.company.id}/runner/pack/retry`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: false, reason: "the installer ran out of memory", attempt: 1 });
    expect(c.retryCalls).toEqual(["POST /runners/app-co/pack/retry"]);
    c.setRetryResult({ ok: true });
    expect((await c.req("POST", `/api/companies/${c.company.id}/runner/pack/retry`)).json()).toEqual({ ok: true });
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
});
