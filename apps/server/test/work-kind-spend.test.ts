// BOS-3536: Funding shows what each kind of work outside tickets cost, per funding source, and the kinds plus "Not itemised"
// equal the total (the BOS-3472 rule). Seeded rows include runs recorded before the change: a run whose reason is only on its
// wake row, a run with no reason at all, a reason no list names, and a cost row whose run is gone.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { WorkKindSpend } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { costEvents, fundingSources, runs, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { workKindSpendFor } from "../src/services/work-kind-spend.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const HOUR = 3_600_000;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  const mcp = async (agentId: string) => {
    const [live] = await db.insert(runs).values({ companyId: company.id, agentId, startedAt: new Date() }).returning();
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: live!.id });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return c;
  };
  return { ...built, db, close, req, company, ceo, worker, project, mcp };
}

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");

/** Seeds two accounts and a spread of runs, calls and cost rows; returns what the figures must be. */
async function seed(c: NonNullable<typeof ctx>) {
  const [max] = await c.db.insert(fundingSources).values({ name: "Claude Max", kind: "subscription", provider: "anthropic" }).returning();
  const [router] = await c.db.insert(fundingSources).values({ name: "OpenRouter", kind: "api_payg", provider: "openrouter" }).returning();
  const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Add a skill" })).json() as { id: string };
  const now = Date.now();
  let n = 0;
  const run = async (o: { origin?: string | null; wakeReason?: string; ticketId?: string | null; source?: string | null; cost?: Array<[string, number]>; ended?: boolean; agentId?: string; hoursAgo?: number; changedAnything?: boolean | null; costCheck?: string | null }) => {
    const startedAt = new Date(now - (o.hoursAgo ?? 2) * HOUR - ++n * 1000);
    const [r] = await c.db
      .insert(runs)
      .values({ companyId: c.company.id, agentId: o.agentId ?? c.ceo.id, ticketId: o.ticketId ?? null, origin: o.origin ?? null, fundingSourceId: o.source ?? null, startedAt, endedAt: o.ended === false ? null : new Date(startedAt.getTime() + 60_000), changedAnything: o.changedAnything ?? null, costCheck: o.costCheck ?? null })
      .returning();
    // A run from before BOS-118 kept its reason only on the wake row that started it.
    if (o.wakeReason) await c.db.insert(wakes).values({ companyId: c.company.id, agentId: o.agentId ?? c.ceo.id, reason: o.wakeReason, status: "launched", runId: r!.id });
    for (const [source, micros] of o.cost ?? []) await c.db.insert(costEvents).values({ runId: r!.id, fundingSourceId: source, companyId: c.company.id, agentId: o.agentId ?? c.ceo.id, costMicros: micros, occurredAt: new Date(startedAt.getTime() + 30_000) });
    return r!;
  };
  // Outside tickets.
  await run({ origin: "owner_chat", source: max!.id, cost: [[max!.id, 500_000]], changedAnything: true });
  await run({ origin: "owner_chat", source: max!.id, cost: [[max!.id, 300_000]], changedAnything: false });
  await run({ origin: "retro", source: router!.id, cost: [[router!.id, 200_000]], changedAnything: null, costCheck: "skipped:no_list_price" });
  // Recorded before the change: no origin, reason on the wake row, no account of its own (booked through its cost row).
  await run({ wakeReason: "wiki upkeep", cost: [[max!.id, 70_000]] });
  // No reason at all, and a reason no list names: both "Not itemised".
  await run({ source: max!.id, cost: [[max!.id, 11_000]] });
  await run({ origin: "a reason from an old build", source: router!.id, cost: [[router!.id, 9_000]] });
  // A run with no account and no cost: "Not recorded", counted.
  await run({ origin: "nudge" });
  // Not counted: still going, and outside the window.
  await run({ origin: "owner_chat", source: max!.id, cost: [[max!.id, 999_000]], ended: false });
  await run({ origin: "owner_chat", source: max!.id, cost: [[max!.id, 888_000]], hoursAgo: 15 * 24 });
  // On a ticket: a check (second group) and ticket work (neither group).
  await run({ origin: "check due", ticketId: t.id, source: max!.id, cost: [[max!.id, 40_000]], agentId: c.worker.id });
  await run({ origin: "checking an old card", ticketId: t.id, source: router!.id, cost: [[router!.id, 6_000]], agentId: c.worker.id });
  await run({ origin: "assigned", ticketId: t.id, source: max!.id, cost: [[max!.id, 777_000]], agentId: c.worker.id });
  // Boss Man's own calls, and a cost row whose run was deleted.
  const at = new Date(now - HOUR);
  await c.db.insert(costEvents).values([
    { fundingSourceId: router!.id, companyId: c.company.id, caller: "wiki_embeddings", costMicros: 3_000, occurredAt: at },
    { fundingSourceId: router!.id, companyId: c.company.id, caller: "second_opinion", costMicros: 4_000, occurredAt: at },
    { fundingSourceId: router!.id, companyId: c.company.id, costMicros: 5_000, occurredAt: at },
  ]);
  return { max: max!, router: router!, ticket: t };
}

const kind = (g: WorkKindSpend["outsideTickets"], k: string) => g.kinds.find((l) => l.kind === k);

describe("Funding: what work outside tickets cost, by kind (BOS-3536)", () => {
  it("adds each kind's runs and cost per funding source, and the kinds plus Not itemised equal the total", async () => {
    const c = (ctx = await setup());
    const { max, router } = await seed(c);
    const res = await c.req("GET", `/api/companies/${c.company.id}/work-kinds?days=14`);
    expect(res.statusCode).toBe(200);
    const w = res.json() as WorkKindSpend;
    const o = w.outsideTickets;

    expect(kind(o, "chat")).toMatchObject({ runs: 2, costMicros: 800_000, bySource: { [max.id]: { runs: 2, costMicros: 800_000 } } });
    expect(kind(o, "chat")).toMatchObject({ changedNothing: 1, changedRecorded: 2, unpricedRuns: 0 });
    expect(kind(o, "workflow_report")).toMatchObject({ runs: 1, costMicros: 200_000, changedNothing: 0, changedRecorded: 0, unpricedRuns: 1 });
    // The pre-change run: reason from its wake row, account from its cost row.
    expect(kind(o, "wiki_upkeep")).toMatchObject({ runs: 1, costMicros: 70_000, bySource: { [max.id]: { runs: 1, costMicros: 70_000 } } });
    expect(kind(o, "colleagues")).toMatchObject({ runs: 1, costMicros: 0, bySource: { none: { runs: 1, costMicros: 0 } } });
    expect(kind(o, "meaning_search")).toMatchObject({ runs: 1, costMicros: 3_000, bossOwn: true });
    expect(kind(o, "second_opinion")).toMatchObject({ runs: 1, costMicros: 4_000, bossOwn: true });
    // Ticket runs stay out of this group.
    expect(kind(o, "booked_checks")).toBeUndefined();
    expect(kind(o, "ticket_work")).toBeUndefined();

    // Not itemised: the run with no reason, the unknown reason, and the cost row with no run.
    expect(o.notItemised).toMatchObject({ runs: 2, costMicros: 25_000 });
    expect(o.notItemised.reasons.map((r) => r.reason).sort()).toEqual(["a reason from an old build", "cost with no run", "no reason recorded"]);

    // The total, read on its own: 7 runs and 2 calls; 800k + 200k + 70k + 11k + 9k + 3k + 4k + 5k.
    expect(o.total).toMatchObject({ runs: 9, costMicros: 1_102_000 });
    expect(o.money).toMatchObject({ total: 1_102_000, remainder: 25_000, overlap: 0 });
    expect(o.count).toMatchObject({ total: 9, remainder: 2, overlap: 0 });
    // Two of those nine are Boss Man's calls, not runs; the page shows them apart.
    expect(o.calls).toEqual({ total: 2, bySource: { [router.id]: 2 } });
    // All spend in the window, ticket work included, for "share of all spend": the above plus 40k + 6k + 777k on the ticket.
    expect(w.allSpend.costMicros).toBe(1_925_000);
    // Per source, too: the kinds plus Not itemised equal the source's total.
    for (const s of w.sources) {
      const parts = [...o.kinds.map((k) => k.bySource[s.id]), o.notItemised.bySource[s.id]].filter(Boolean);
      expect(parts.reduce((a, p) => a + p!.costMicros, 0), s.name).toBe(o.total.bySource[s.id]?.costMicros ?? 0);
      expect(parts.reduce((a, p) => a + p!.runs, 0), s.name).toBe(o.total.bySource[s.id]?.runs ?? 0);
    }
    expect(w.sources.map((s) => s.name)).toEqual(["Claude Max", "OpenRouter", "Not recorded"]);
    // OpenRouter: the workflow report and the unknown reason (runs), two calls, and the cost row with no run.
    expect(o.total.bySource[router.id]).toEqual({ runs: 4, costMicros: 221_000 });

    // The second group: checks and chasers on tickets, kept out of the total above.
    const t = w.checksOnTickets;
    expect(t.kinds.map((k) => [k.kind, k.runs, k.costMicros])).toEqual([
      ["booked_checks", 1, 40_000],
      ["old_cards", 1, 6_000],
    ]);
    expect(t.money).toMatchObject({ total: 46_000, remainder: 0 });
  });

  it("gives the CEO's runs tool the same figures, and they match runs history kind by kind", async () => {
    const c = (ctx = await setup());
    await seed(c);
    const to = new Date();
    const from = new Date(to.getTime() - 14 * 24 * HOUR);
    const page = (await c.req("GET", `/api/companies/${c.company.id}/work-kinds?days=14`)).json() as WorkKindSpend;
    const client = await c.mcp(c.ceo.id);
    const tool = JSON.parse(textOf(await client.callTool({ name: "runs", arguments: { action: "kinds", from: from.toISOString(), to: to.toISOString() } }))) as WorkKindSpend;
    expect(tool.outsideTickets.kinds).toEqual(page.outsideTickets.kinds);
    expect(tool.outsideTickets.total).toEqual(page.outsideTickets.total);
    expect(tool.checksOnTickets.kinds).toEqual(page.checksOnTickets.kinds);

    // Runs history for the same window, summed by wake reason for runs with no ticket.
    const history = JSON.parse(textOf(await client.callTool({ name: "runs", arguments: { action: "history", from: from.toISOString(), to: to.toISOString(), limit: 500 } }))) as Array<{ ticket: string | null; wakeReason: string | null; costMicros: number }>;
    const byReason = new Map<string, { runs: number; costMicros: number }>();
    for (const h of history) {
      if (h.ticket) continue;
      const r = byReason.get(h.wakeReason ?? "") ?? { runs: 0, costMicros: 0 };
      r.runs++;
      r.costMicros += h.costMicros;
      byReason.set(h.wakeReason ?? "", r);
    }
    for (const k of page.outsideTickets.kinds.filter((x) => !x.bossOwn)) {
      for (const r of k.reasons) expect(byReason.get(r.reason), `${k.kind}: ${r.reason}`).toEqual({ runs: r.runs, costMicros: r.costMicros });
    }
    // The Engineer can't read it.
    const engineer = await c.mcp(c.worker.id);
    expect(textOf(await engineer.callTool({ name: "runs", arguments: { action: "kinds" } }))).toMatch(/Only your company's CEO/);
    await engineer.close();
    await client.close();
  });

  it("shows nothing spent on a fresh company, with no setup", async () => {
    const c = (ctx = await setup());
    await workKindSpendFor(c.db, c.company.id, new Date(Date.now() - HOUR), new Date());
    const res = await c.req("GET", `/api/companies/${c.company.id}/work-kinds`);
    expect(res.statusCode, res.body).toBe(200);
    const w = res.json() as WorkKindSpend;
    expect(w.outsideTickets).toMatchObject({ kinds: [], total: { runs: 0, costMicros: 0 }, notItemised: { runs: 0, costMicros: 0 } });
    expect(w.sources).toEqual([]);
  });
});
