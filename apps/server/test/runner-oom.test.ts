// BOS-4036: per-run peak memory persistence (API, transcript, MCP history) and runner.oom_kill recording + CEO alert.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { agentProcessExitedError, RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, decisions, runners, runs, wakes, watchdogActions } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { runErrorRetry } from "../src/services/run-error-retry.js";

const GIB = 1024 ** 3;

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const clock = new Date("2026-12-10T10:00:00Z");
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, now: () => clock });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: object) => built.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Dougal", agentKind: "opencode", model: "opencode/kimi" })).json() as { id: string; name: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Core" })).json() as { id: string };
  const ticket = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Fix runaway memory" })).json() as { id: string; number: number };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  let seq = 0;
  const emit = (event: RunnerEvent) => built.runners.ingest(runnerRow!, { seq: ++seq, at: clock.toISOString(), event });
  const mcp = async (agentId: string) => {
    const [r] = await db.insert(runs).values({ companyId: company.id, agentId }).returning();
    const token = await issueRunToken(db, { companyId: company.id, runId: r!.id, agentId });
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return client;
  };
  return { ...built, db, close, req, company, ceo, worker, ticket, runnerRow: runnerRow!, emit, clock, mcp };
}

describe("run peak memory and runner OOM kills (BOS-4036)", () => {
  it("stores peak agent and child memory on run.ended and returns them in runs history and transcript", async () => {
    const c = (ctx = await setup());
    const runId = randomUUID();
    await c.db.insert(runs).values({
      id: runId,
      companyId: c.company.id,
      agentId: c.worker.id,
      ticketId: c.ticket.id,
      model: "opencode/kimi",
      startedAt: new Date("2026-12-10T09:50:00Z"),
    });
    await c.emit({
      type: "run.ended",
      runId,
      stopReason: "end_turn",
      error: null,
      memory: { agentPeakBytes: 700 * 1024 ** 2, childrenPeakBytes: 1_500 * 1024 ** 2 },
    });

    const recent = (await c.req("GET", `/api/runs/recent?companyId=${c.company.id}`)).json() as Array<Record<string, unknown>>;
    expect(recent).toHaveLength(1);
    expect(recent[0]).toMatchObject({
      id: runId,
      peakAgentMemoryBytes: 700 * 1024 ** 2,
      peakChildrenMemoryBytes: 1_500 * 1024 ** 2,
    });

    const tr = (await c.req("GET", `/api/runs/${runId}/transcript`)).json() as { run: Record<string, unknown> };
    expect(tr.run).toMatchObject({
      peakAgentMemoryBytes: 700 * 1024 ** 2,
      peakChildrenMemoryBytes: 1_500 * 1024 ** 2,
    });

    // CEO can also read peak memory through the MCP `runs history` tool.
    const ceoClient = await c.mcp(c.ceo.id);
    try {
      const res = await ceoClient.callTool({ name: "runs", arguments: { action: "history", from: "2026-12-09T00:00:00Z", to: "2026-12-11T00:00:00Z" } });
      const text = (res.content as Array<{ text?: string }>).map((p) => p.text ?? "").join("");
      const history = JSON.parse(text) as Array<Record<string, unknown>>;
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        id: runId,
        peakAgentMemoryBytes: 700 * 1024 ** 2,
        peakChildrenMemoryBytes: 1_500 * 1024 ** 2,
      });
    } finally {
      await ceoClient.close();
    }
  });

  it("records runner.oom_kill with live runs and sizes, alerts the CEO once (folding repeats), and skips duplicate run-error cards", async () => {
    const c = (ctx = await setup());
    const runA = randomUUID();
    const runB = randomUUID();
    await c.db.insert(runs).values([
      { id: runA, companyId: c.company.id, agentId: c.worker.id, ticketId: c.ticket.id, model: "opencode/kimi", startedAt: new Date("2026-12-10T09:40:00Z") },
      { id: runB, companyId: c.company.id, agentId: c.ceo.id, ticketId: null, model: "claude-opus", startedAt: new Date("2026-12-10T09:55:00Z") },
    ]);

    const wakesInitial = (await c.db.select().from(wakes).where(eq(wakes.companyId, c.company.id))).length;
    await c.emit({
      type: "runner.oom_kill",
      delta: 1,
      total: 1,
      limitBytes: 9 * GIB,
      runs: [
        { runId: runB, agentBytes: 0.6 * GIB, childrenBytes: 0, agentPeakBytes: 0.6 * GIB, childrenPeakBytes: 0 },
        { runId: runA, agentBytes: 18 * GIB, childrenBytes: 512 * 1024 ** 2, agentPeakBytes: 18 * GIB, childrenPeakBytes: 512 * 1024 ** 2 },
      ],
    });
    await vi.waitFor(async () => {
      expect(await c.db.select().from(activity).where(and(eq(activity.companyId, c.company.id), eq(activity.kind, "runner_oom_kill")))).toHaveLength(1);
      expect(await c.db.select().from(decisions).where(eq(decisions.companyId, c.company.id))).toHaveLength(1);
      expect(await c.db.select().from(watchdogActions).where(eq(watchdogActions.companyId, c.company.id))).toHaveLength(1);
    });
    expect((await c.db.select().from(wakes).where(eq(wakes.companyId, c.company.id))).length).toBeGreaterThan(wakesInitial);

    // Followed by runA ending with the OOM-kill error: must NOT create a second repeated_failure CEO card or auto-resume.
    await c.emit({
      type: "run.ended",
      runId: runA,
      stopReason: null,
      error: agentProcessExitedError(null, "", { signal: "SIGKILL", oomKill: { agentPeakBytes: 18 * GIB, childrenPeakBytes: 512 * 1024 ** 2 } }),
      memory: { agentPeakBytes: 18 * GIB, childrenPeakBytes: 512 * 1024 ** 2 },
    });
    const resume = vi.fn();
    const alert = vi.fn();
    expect(await runErrorRetry(c.db, { now: () => c.clock, resume, alert }).afterRun(runA)).toBe("skipped");
    expect(resume).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();

    const acts = await c.db.select().from(activity).where(and(eq(activity.companyId, c.company.id), eq(activity.kind, "runner_oom_kill")));
    expect(acts).toHaveLength(1);
    const detail = acts[0]!.detail as { delta: number; total: number; limitBytes: number; runs: Array<Record<string, unknown>> };
    expect(detail.delta).toBe(1);
    expect(detail.total).toBe(1);
    expect(detail.limitBytes).toBe(9 * GIB);
    // Largest live run comes first, enriched with agent, ticket ref and model.
    expect(detail.runs[0]).toMatchObject({
      runId: runA,
      agent: "Dougal",
      ticket: "Fix runaway memory",
      model: "opencode/kimi",
      agentPeakBytes: 18 * GIB,
    });

    const cards = await c.db.select().from(decisions).where(eq(decisions.companyId, c.company.id));
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ status: "open", tier: "ceo" });
    expect(cards[0]!.question).toContain("Dougal");
    expect(cards[0]!.question).toContain("Fix runaway memory");
    expect(cards[0]!.question).toContain("opencode/kimi");
    expect(cards[0]!.question).toContain("18.5 GB");
    expect(cards[0]!.question).toContain("runner limit 9.0 GB");

    // A second OOM kill while the first CEO card is still open folds into that same card (no second card, no extra CEO wake).
    const wakesBefore = (await c.db.select().from(wakes).where(eq(wakes.companyId, c.company.id))).length;
    await c.emit({
      type: "runner.oom_kill",
      delta: 1,
      total: 2,
      limitBytes: 9 * GIB,
      runs: [{ runId: runB, agentBytes: 7 * GIB, childrenBytes: 0, agentPeakBytes: 7 * GIB, childrenPeakBytes: 0 }],
    });
    await vi.waitFor(async () => {
      const updated = await c.db.select().from(decisions).where(eq(decisions.companyId, c.company.id));
      const ctx = updated[0]?.context as { items?: unknown[]; lastAppendedAt?: string } | null;
      expect(ctx?.items).toHaveLength(2);
      expect(ctx?.lastAppendedAt).toBeTruthy();
    });
    expect(await c.db.select().from(decisions).where(eq(decisions.companyId, c.company.id))).toHaveLength(1);
    expect((await c.db.select().from(wakes).where(eq(wakes.companyId, c.company.id))).length).toBe(wakesBefore);
    expect(await c.db.select().from(activity).where(and(eq(activity.companyId, c.company.id), eq(activity.kind, "runner_oom_kill")))).toHaveLength(2);
  });

  it("validates runner.oom_kill and run.ended memory shapes strictly", () => {
    const id = randomUUID();
    expect(
      RunnerEvent.safeParse({
        type: "runner.oom_kill",
        delta: 1,
        total: 3,
        runs: [{ runId: id, agentBytes: 100, childrenBytes: 0, agentPeakBytes: 200, childrenPeakBytes: 50 }],
      }).success,
    ).toBe(true);
    expect(RunnerEvent.safeParse({ type: "runner.oom_kill", delta: 0, total: 1, runs: [] }).success).toBe(false);
    expect(
      RunnerEvent.safeParse({
        type: "run.ended",
        runId: id,
        stopReason: "end_turn",
        error: null,
        memory: { agentPeakBytes: -1, childrenPeakBytes: 0 },
      }).success,
    ).toBe(false);
  });
});
