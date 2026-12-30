// BOS-4579: the figures_reading tool is read-only, own company's figures only, and only for the CEO, Data & Analytics,
// or the assignee of a ticket whose branch changes that card's files.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, fundingSources, projects, quotaSamples, runs, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { figuresReadingProblem } from "../src/services/figures-reading-gate.js";

let ctx: Awaited<ReturnType<typeof setup>>;
const clients: Client[] = [];
const NOW = new Date("2026-11-21T12:00:00Z");
const AT = new Date("2026-11-20T10:00:00Z");

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => NOW });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const mk = async (name: string) => (await req("POST", "/api/companies", { name })).json() as { company: { id: string }; ceo: { id: string } };
  const appCo = await mk("App Co");
  const otherCo = await mk("Other Co");
  const [analyst] = await db.insert(agents).values({ companyId: appCo.company.id, name: "Moony", role: "worker", agentKind: "claude", template: "data-analytics" }).returning();
  const [worker] = await db.insert(agents).values({ companyId: appCo.company.id, name: "Dev", role: "worker", agentKind: "claude" }).returning();
  const [nobody] = await db.insert(agents).values({ companyId: appCo.company.id, name: "Pam", role: "worker", agentKind: "claude" }).returning();
  const [project] = await db.insert(projects).values({ companyId: appCo.company.id, name: "Site", repoUrl: "https://github.com/example/site.git" }).returning();
  const [fundingTicket] = await db.insert(tickets).values({ companyId: appCo.company.id, projectId: project!.id, title: "Fix Funding card", systemState: "in_progress", assigneeAgentId: worker!.id, branch: "bossman/funding", diffFiles: ["apps/server/src/services/funding.ts"] }).returning();
  const [plan] = await db.insert(fundingSources).values({ name: "Shared plan", kind: "subscription", provider: "anthropic" }).returning();
  const [api] = await db.insert(fundingSources).values({ name: "Shared API", kind: "api_payg", provider: "ollama" }).returning();
  const [otherOnly] = await db.insert(fundingSources).values({ name: "Other only", kind: "subscription", provider: "anthropic" }).returning();
  await db.insert(runs).values({ companyId: appCo.company.id, fundingSourceId: plan!.id, startedAt: AT, inputTokens: 425 });
  await db.insert(runs).values({ companyId: otherCo.company.id, fundingSourceId: plan!.id, startedAt: AT, inputTokens: 1_000 });
  await db.insert(runs).values({ companyId: otherCo.company.id, fundingSourceId: otherOnly!.id, startedAt: AT, inputTokens: 777 });
  await db.insert(quotaSamples).values({ fundingSourceId: plan!.id, window: "seven_day", utilization: 0.4, resetsAt: new Date(NOW.getTime() + 48 * 3_600_000), observedAt: new Date(NOW.getTime() - 3_600_000) });
  const reg = (await req("POST", `/api/companies/${appCo.company.id}/runner`)).json() as { runnerId: string };
  const diffFiles = new Map<string, string[]>([[fundingTicket!.id, ["apps/server/src/services/funding.ts"]]]);
  const setDiff = (ticketId: string, files: string[]) => diffFiles.set(ticketId, files);
  const diffs = { count: 0 };
  built.runners.connect(reg.runnerId, (c) => {
    if (c.type === "workspace.diff") {
      diffs.count++;
      const files = diffFiles.get(c.ticketId) ?? [];
      queueMicrotask(() =>
        built.runners.resolveReply({
          requestId: c.requestId,
          ok: true,
          data: {
            baseCommit: "a".repeat(40),
            head: "b".repeat(40),
            commits: [{ sha: "b".repeat(40), subject: "Fix" }],
            files: files.map((path) => ({ path, added: 1, removed: 0 })),
            diff: files.map((p) => `diff --git a/${p} b/${p}\n+const x = 1;`).join("\n"),
            truncated: false,
          },
        }),
      );
    }
    if (c.type === "workspace.migrations") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: { needed: false, reason: "none" } }));
    if (c.type === "workspace.file") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: false, error: "no such file" }));
    return true;
  });
  const mcp = async (companyId: string, agentId: string, run?: { id: string; ticketId?: string }) => {
    const runId = run?.id ?? randomUUID();
    if (run) await db.insert(runs).values({ id: runId, companyId, agentId, ticketId: run.ticketId }).onConflictDoNothing();
    const token = await issueRunToken(db, { companyId, agentId, runId });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  return { ...built, db, close, appCo, otherCo, analyst: analyst!, worker: worker!, nobody: nobody!, project: project!, fundingTicket: fundingTicket!, plan: plan!, api: api!, otherOnly: otherOnly!, setDiff, diffs, mcp };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await ctx.app.close();
  await ctx.close();
});

const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";

describe("figures_reading tool", () => {
  it("lets the CEO and Data & Analytics read the live figures, and keeps to their own company", async () => {
    const ceo = await ctx.mcp(ctx.appCo.company.id, ctx.appCo.ceo.id);
    const r = await ceo.callTool({ name: "figures_reading", arguments: { card: "funding-tokens", source: "Shared plan" } });
    expect(r.isError).not.toBe(true);
    const line = textOf(r);
    expect(figuresReadingProblem(line)).toBeNull();
    expect(line).toContain("live server, not the branch");
    expect(line).toContain("425 tokens + 0 tokens = 425 tokens, leftover 0%");
    expect(line).not.toContain("1,000 tokens");
    expect(line).not.toContain("Other Co");

    const byCompany = textOf(await ceo.callTool({ name: "figures_reading", arguments: { card: "funding-by-company", source: "Shared plan" } }));
    expect(byCompany).toContain("1,425 tokens + 0 tokens = 1,425 tokens, leftover 0%");
    expect(byCompany).not.toContain("Other Co");

    const analyst = await ctx.mcp(ctx.appCo.company.id, ctx.analyst.id);
    const spend = await analyst.callTool({ name: "figures_reading", arguments: { card: "spend-page", days: 7 } });
    expect(spend.isError).not.toBe(true);
    expect(figuresReadingProblem(textOf(spend))).toBeNull();

    const otherCeo = await ctx.mcp(ctx.otherCo.company.id, ctx.otherCo.ceo.id);
    const otherWho = textOf(await otherCeo.callTool({ name: "figures_reading", arguments: { card: "funding-who-used-it", source: "Shared plan" } }));
    expect(otherWho).toContain("1,000 tokens + 0 tokens = 1,000 tokens, leftover 0%");

    const weekly = await ceo.callTool({ name: "figures_reading", arguments: { card: "funding-week-by-company", source: "Shared plan" } });
    expect(weekly.isError).not.toBe(true);
    expect(figuresReadingProblem(textOf(weekly))).toBeNull();
    expect(textOf(weekly)).toContain("weekly reading (seven_day)");
    expect(textOf(weekly)).not.toContain("Other Co");
  });

  // BOS-3722: the list leaves the tool out only where every call would be refused.
  it("lists the tool to the CEO, Data & Analytics and a holder of a ticket with a branch, and to nobody else", async () => {
    const lists = async (agentId: string) => (await (await ctx.mcp(ctx.appCo.company.id, agentId)).listTools()).tools.some((t) => t.name === "figures_reading");
    expect(await lists(ctx.appCo.ceo.id)).toBe(true);
    expect(await lists(ctx.analyst.id)).toBe(true);
    expect(await lists(ctx.worker.id)).toBe(true);
    expect(await lists(ctx.nobody.id)).toBe(false);
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, ctx.fundingTicket.id));
    expect(await lists(ctx.worker.id)).toBe(false);
  });

  it("lets the assignee of a plan-share branch read the weekly by-company card", async () => {
    const [weekTicket] = await ctx.db.insert(tickets).values({
      companyId: ctx.appCo.company.id,
      projectId: ctx.project.id,
      title: "Weekly card",
      systemState: "in_progress",
      assigneeAgentId: ctx.nobody.id,
      branch: "bossman/week",
      diffFiles: ["apps/server/src/services/plan-share.ts"],
    }).returning();
    const pam = await ctx.mcp(ctx.appCo.company.id, ctx.nobody.id);
    const week = await pam.callTool({ name: "figures_reading", arguments: { card: "funding-week-by-company", source: "Shared plan" } });
    expect(week.isError).not.toBe(true);
    expect(figuresReadingProblem(textOf(week))).toBeNull();
    expect(ctx.diffs.count).toBe(0);
    const tokens = await pam.callTool({ name: "figures_reading", arguments: { card: "funding-tokens", source: "Shared plan" } });
    expect(tokens.isError).toBe(true);
    expect(weekTicket!.id).toBeTruthy();
  });

  it("checks recorded diff files first and asks for at most one live diff", async () => {
    const dev = await ctx.mcp(ctx.appCo.company.id, ctx.worker.id);
    const ok = await dev.callTool({ name: "figures_reading", arguments: { card: "funding-tokens", source: "Shared plan" } });
    expect(ok.isError).not.toBe(true);
    expect(ctx.diffs.count).toBe(0);

    const mkTicket = async (state: "watching" | "blocked" | "backlog" | "review" | "in_progress") =>
      (await ctx.db.insert(tickets).values({
        companyId: ctx.appCo.company.id,
        projectId: ctx.project.id,
        title: state,
        systemState: state,
        assigneeAgentId: ctx.nobody.id,
        branch: `bossman/${state}`,
        diffFiles: ["apps/server/src/other.ts"],
      }).returning())[0]!;
    const watching = await mkTicket("watching");
    await mkTicket("blocked");
    await mkTicket("backlog");
    await mkTicket("review");
    const pamWatching = await ctx.mcp(ctx.appCo.company.id, ctx.nobody.id, { id: randomUUID(), ticketId: watching.id });
    expect((await pamWatching.callTool({ name: "figures_reading", arguments: { card: "spend-page", days: 7 } })).isError).toBe(true);
    expect(ctx.diffs.count).toBe(0);

    const inProgress = await mkTicket("in_progress");
    const pamProgress = await ctx.mcp(ctx.appCo.company.id, ctx.nobody.id, { id: randomUUID(), ticketId: inProgress.id });
    expect((await pamProgress.callTool({ name: "figures_reading", arguments: { card: "spend-page", days: 7 } })).isError).toBe(true);
    expect(ctx.diffs.count).toBe(1);
  });

  it("refuses other agents unless their assigned ticket's branch changes that card", async () => {
    const pam = await ctx.mcp(ctx.appCo.company.id, ctx.nobody.id);
    const denied = await pam.callTool({ name: "figures_reading", arguments: { card: "funding-tokens", source: "Shared plan" } });
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toContain("CEO");

    const dev = await ctx.mcp(ctx.appCo.company.id, ctx.worker.id);
    const fundingOk = await dev.callTool({ name: "figures_reading", arguments: { card: "funding-tokens", source: "Shared plan" } });
    expect(fundingOk.isError).not.toBe(true);
    const spendDenied = await dev.callTool({ name: "figures_reading", arguments: { card: "spend-page", days: 7 } });
    expect(spendDenied.isError).toBe(true);

    await ctx.db.update(tickets).set({ diffFiles: ["apps/web/src/pages/SpendReport.tsx"] }).where(eq(tickets.id, ctx.fundingTicket.id));
    ctx.setDiff(ctx.fundingTicket.id, ["apps/web/src/pages/SpendReport.tsx"]);
    const spendOk = await dev.callTool({ name: "figures_reading", arguments: { card: "spend-page", days: 7 } });
    expect(spendOk.isError).not.toBe(true);
    const fundingDenied = await dev.callTool({ name: "figures_reading", arguments: { card: "funding-tokens", source: "Shared plan" } });
    expect(fundingDenied.isError).toBe(true);
  });

  it("only allows funding sources our company has used, and answers other sources as not found", async () => {
    await ctx.db.insert(runs).values({ companyId: ctx.appCo.company.id, fundingSourceId: ctx.api.id, startedAt: AT, inputTokens: 5 });
    const ceo = await ctx.mcp(ctx.appCo.company.id, ctx.appCo.ceo.id);
    const noSource = await ceo.callTool({ name: "figures_reading", arguments: { card: "funding-tokens" } });
    expect(noSource.isError).toBe(true);
    expect(textOf(noSource)).toContain('"Shared plan"');
    expect(textOf(noSource)).toContain('"Shared API"');
    expect(textOf(noSource)).not.toContain("Other only");

    const otherSource = await ceo.callTool({ name: "figures_reading", arguments: { card: "funding-by-company", source: "Other only" } });
    expect(otherSource.isError).toBe(true);
    expect(textOf(otherSource)).toContain('No funding source called "Other only"');
    expect(textOf(otherSource)).not.toContain("777 tokens");
    expect(textOf(otherSource)).not.toContain("Other Co");
  });

  it("gives a line the move to review accepts, and the refusal names the tool", async () => {
    const dev = await ctx.mcp(ctx.appCo.company.id, ctx.worker.id);
    const line = textOf(await dev.callTool({ name: "figures_reading", arguments: { card: "funding-tokens", source: "Shared plan" } }));
    expect(figuresReadingProblem(line)).toBeNull();
    const refused = await dev.callTool({ name: "set_ticket_state", arguments: { ticketId: ctx.fundingTicket.id, state: "review", summary: "Built it. New words: none." } });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("figures_reading tool");
    expect(textOf(refused)).toContain("changes a figures card");
    const moved = await dev.callTool({ name: "set_ticket_state", arguments: { ticketId: ctx.fundingTicket.id, state: "review", summary: "Built it. New words: none.", figuresReading: line } });
    expect(moved.isError).not.toBe(true);
    const [row] = await ctx.db.select().from(tickets).where(eq(tickets.id, ctx.fundingTicket.id));
    expect(row!.systemState).toBe("review");
    expect(row!.stateNote).toContain(`Figures reading: ${line}`);
  });
});
