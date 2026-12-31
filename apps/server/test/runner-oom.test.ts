// BOS-4036: per-run peak memory persistence (API, transcript, MCP history) and runner.oom_kill recording + CEO alert.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, like, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { agentProcessExitedError, RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, decisions, runners, runs, tickets, wakes, watchdogActions } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";

const GIB = 1024 ** 3;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  /** The server's clock, pinned at the moment the test starts; every date below is worked out from it. */
  const clock = new Date();
  const ago = (ms: number) => new Date(clock.getTime() - ms);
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
  await db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "in_progress" }).where(eq(tickets.id, ticket.id));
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
  const kill = (total: number, live: Array<{ runId: string; agent: number; children?: number }>) =>
    emit({
      type: "runner.oom_kill",
      delta: 1,
      total,
      limitBytes: 9 * GIB,
      runs: live.map(({ runId, agent, children = 0 }) => ({ runId, agentBytes: agent, childrenBytes: children, agentPeakBytes: agent, childrenPeakBytes: children })),
    });
  // Each reads only this alert's own rows, so another kind of card, wake or watchdog entry never breaks a count.
  const kills = () => db.select().from(activity).where(and(eq(activity.companyId, company.id), eq(activity.kind, "runner_oom_kill")));
  const cards = () => db.select().from(decisions).where(and(eq(decisions.companyId, company.id), sql`${decisions.context}->>'decisionsKind' = 'alert:runner_oom_kill'`)).orderBy(asc(decisions.id));
  /** An idle CEO gets one wake for a card, a busy one a second in the reply lane: that is so for every card, so a test compares before and after. */
  const ceoWakes = () => db.select().from(wakes).where(and(eq(wakes.agentId, ceo.id), like(wakes.note, "%killed for memory%")));
  const handedToCeo = async () => {
    const ids = new Set((await cards()).map((d) => d.id));
    const rows = await db.select().from(watchdogActions).where(and(eq(watchdogActions.companyId, company.id), eq(watchdogActions.kind, "alert_hop")));
    return rows.filter((r) => ids.has((r.after as { decisionId?: string }).decisionId ?? ""));
  };
  return { ...built, db, close, req, company, ceo, worker, ticket, emit, ago, mcp, kill, kills, cards, ceoWakes, handedToCeo };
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
      startedAt: c.ago(10 * MIN),
    });
    await c.emit({
      type: "run.ended",
      runId,
      stopReason: "end_turn",
      error: null,
      memory: { agentPeakBytes: 700 * 1024 ** 2, childrenPeakBytes: 1_500 * 1024 ** 2 },
    });

    const recent = (await c.req("GET", `/api/runs/recent?companyId=${c.company.id}`)).json() as Array<Record<string, unknown>>;
    expect(recent.find((r) => r.id === runId)).toMatchObject({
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
      const res = await ceoClient.callTool({ name: "runs", arguments: { action: "history", from: c.ago(DAY).toISOString(), to: c.ago(-DAY).toISOString() } });
      const text = (res.content as Array<{ text?: string }>).map((p) => p.text ?? "").join("");
      const history = JSON.parse(text) as Array<Record<string, unknown>>;
      expect(history.find((r) => r.id === runId)).toMatchObject({
        peakAgentMemoryBytes: 700 * 1024 ** 2,
        peakChildrenMemoryBytes: 1_500 * 1024 ** 2,
      });
    } finally {
      await ceoClient.close();
    }
  });

  it("records a kill with the live runs and sizes, tells the CEO once, folds repeats, and picks the killed run up again", async () => {
    const c = (ctx = await setup());
    const runA = randomUUID();
    const runB = randomUUID();
    await c.db.insert(runs).values([
      { id: runA, companyId: c.company.id, agentId: c.worker.id, ticketId: c.ticket.id, model: "opencode/kimi", startedAt: c.ago(20 * MIN) },
      { id: runB, companyId: c.company.id, agentId: c.ceo.id, ticketId: null, model: "claude-opus", startedAt: c.ago(5 * MIN) },
    ]);

    await c.kill(1, [
      { runId: runB, agent: 0.6 * GIB },
      { runId: runA, agent: 18 * GIB, children: 512 * 1024 ** 2 },
    ]);
    await vi.waitFor(async () => expect(await c.handedToCeo()).toHaveLength(1));
    const told = (await c.ceoWakes()).map((w) => w.id).sort();
    expect(told.length).toBeGreaterThan(0);

    const acts = await c.kills();
    expect(acts).toHaveLength(1);
    const detail = acts[0]!.detail as { delta: number; total: number; limitBytes: number; runs: Array<Record<string, unknown>> };
    expect(detail).toMatchObject({ delta: 1, total: 1, limitBytes: 9 * GIB });
    // Largest live run comes first, enriched with agent, ticket ref and model.
    expect(detail.runs[0]).toMatchObject({ runId: runA, agent: "Dougal", ticket: "Fix runaway memory", model: "opencode/kimi", agentPeakBytes: 18 * GIB });

    const [card, ...others] = await c.cards();
    expect(others).toHaveLength(0);
    expect(card).toMatchObject({ status: "open", tier: "ceo" });
    expect(card!.question).toContain("Dougal");
    expect(card!.question).toContain("Fix runaway memory");
    // The two peaks stand side by side: they may have come at different moments, so no figure adds them up.
    expect(card!.question).toContain("opencode/kimi · peak 18.0 GB agent, peak 0.5 GB child programs");
    expect(card!.question).toContain("claude-opus · peak 0.6 GB agent\n");
    expect(card!.question).not.toContain("18.5 GB");
    expect(card!.question).toContain("runner limit 9.0 GB");

    // The killed run ends: its work is picked up by itself, and no second card repeats the same kill.
    await c.emit({
      type: "run.ended",
      runId: runA,
      stopReason: null,
      error: agentProcessExitedError(null, "", { signal: "SIGKILL", oomKill: { agentPeakBytes: 18 * GIB, childrenPeakBytes: 512 * 1024 ** 2 } }),
      memory: { agentPeakBytes: 18 * GIB, childrenPeakBytes: 512 * 1024 ** 2 },
    });
    await vi.waitFor(async () => {
      const [resume] = await c.db.select().from(wakes).where(eq(wakes.resumeRunId, runA));
      expect(resume).toMatchObject({ reason: "resume", agentId: c.worker.id, ticketId: c.ticket.id });
      expect(resume!.note).toContain("Your previous run was killed because the runner ran out of memory");
    });
    expect(await c.db.select().from(decisions).where(and(eq(decisions.companyId, c.company.id), sql`${decisions.context}->'ladder'->>'kind' = 'repeated_failure'`))).toHaveLength(0);

    // A second kill while the first card is still open folds into that same card: no second card, no extra CEO wake.
    await c.kill(2, [{ runId: runB, agent: 7 * GIB }]);
    await vi.waitFor(async () => {
      const [open] = await c.cards();
      const folded = open!.context as { items?: unknown[]; lastAppendedAt?: string };
      expect(folded.items).toHaveLength(2);
      expect(folded.lastAppendedAt).toBeTruthy();
    });
    expect(await c.cards()).toHaveLength(1);
    expect((await c.ceoWakes()).map((w) => w.id).sort()).toEqual(told);
    expect(await c.handedToCeo()).toHaveLength(1);
    expect(await c.kills()).toHaveLength(2);
  });

  // Review round 1: the card's key was one per runner and stayed taken once the card was answered, so the CEO heard about the
  // first kill and never again. The count is 1 both times: it starts again when the runner's container is replaced.
  it("tells the CEO again, with a new card and a new wake, about a kill after the last card was answered", async () => {
    const c = (ctx = await setup());
    const run = async () => {
      const [r] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.worker.id, ticketId: c.ticket.id, model: "opencode/kimi", startedAt: c.ago(20 * MIN) }).returning();
      return r!.id;
    };
    await c.kill(1, [{ runId: await run(), agent: 18 * GIB }]);
    await vi.waitFor(async () => expect(await c.handedToCeo()).toHaveLength(1));
    const [first] = await c.cards();
    expect(first!.status).toBe("open");

    // The CEO reads its wake and answers the card.
    const [read] = await c.ceoWakes();
    await c.db.update(wakes).set({ status: "launched", launchedAt: c.ago(0) }).where(eq(wakes.id, read!.id));
    expect((await c.req("POST", `/api/decisions/${first!.id}/answer`, { answer: "Got it" })).statusCode).toBe(200);
    // The answer's time is the real clock's; the next kill comes on the pinned one, at that same moment, with no quiet time between.
    await c.db.update(decisions).set({ answeredAt: c.ago(0) }).where(eq(decisions.id, first!.id));

    await c.kill(1, [{ runId: await run(), agent: 12 * GIB }]);
    await vi.waitFor(async () => expect(await c.kills()).toHaveLength(2));
    await vi.waitFor(async () => expect(await c.handedToCeo()).toHaveLength(2));
    const second = (await c.cards()).filter((d) => d.id !== first!.id);
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ status: "open", tier: "ceo" });
    expect(second[0]!.question).toContain("peak 12.0 GB agent");
    expect((await c.ceoWakes()).filter((w) => w.id !== read!.id)).toMatchObject([{ status: "queued" }]);
    // The answered card keeps its answer.
    expect((await c.cards()).find((d) => d.id === first!.id)).toMatchObject({ answer: "Got it" });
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
