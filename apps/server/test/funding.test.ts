import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { windowHasReset } from "@boss-man/shared";
import { agents, engagements, costEvents, fundingSources, quotaSamples, runners, runs, settings, tickets } from "../src/db/schema.js";
import { makeApp, signIn, type TestApp } from "./helpers.js";

let t: TestApp;
let cookie: string;
beforeEach(async () => {
  t = await makeApp();
  ({ cookie } = await signIn(t));
});
afterEach(async () => {
  await t.close();
});

const post = (url: string, payload: unknown) => t.app.inject({ method: "POST", url, headers: { cookie }, payload: payload as object });
const get = (url: string) => t.app.inject({ method: "GET", url, headers: { cookie } });

async function company(name: string): Promise<string> {
  return (await post("/api/companies", { name })).json().company.id;
}

/** A four-kind token object (BOS-3425); the kinds left out are 0. */
const tokens = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite });

describe("API credit tracking from Boss Man's own runs (spike S3 fallback)", () => {
  it("reports the remaining monthly credit for the current cycle", async () => {
    const appCo = await company("App Co");
    // The cycle anchor is any past reset; the status uses the cycle containing today.
    const cycleStart = new Date(Date.now() - 3 * 86_400_000);
    const credit = (await post("/api/funding-sources", { name: "Claude API credit", kind: "api_credit", provider: "anthropic", monthlyGrantUsd: 200, cycleAnchor: cycleStart.toISOString() })).json();

    await post("/api/cost-events", { fundingSourceId: credit.id, companyId: appCo, costUsd: 80, occurredAt: new Date(Date.now() - 86_400_000).toISOString() });
    await post("/api/cost-events", { fundingSourceId: credit.id, companyId: appCo, costUsd: 2.4 });
    // Before this cycle started: not counted.
    await post("/api/cost-events", { fundingSourceId: credit.id, companyId: appCo, costUsd: 50, occurredAt: new Date(cycleStart.getTime() - 3_600_000).toISOString() });

    const status = (await get(`/api/funding-sources/${credit.id}/status`)).json();
    expect(status.credit.spentMicros).toBe(82_400_000);
    expect(status.credit.remainingMicros).toBe(117_600_000);
    expect(status.coverage).toBe("boss_man_runs_only");
  });

  it("says who used a source in the last 7 days, with shares, and nothing for an unused one", async () => {
    const appCo = await company("App Co");
    const payg = (await post("/api/funding-sources", { name: "Ollama", kind: "api_payg", provider: "ollama" })).json();
    const idle = (await post("/api/funding-sources", { name: "Idle", kind: "api_payg", provider: "ollama" })).json();
    // Tokens come from the runs; spend from their cost rows (BOS-3425).
    const [run1] = await t.db.insert(runs).values({ companyId: appCo, fundingSourceId: payg.id, inputTokens: 600, outputTokens: 200 }).returning();
    const [run2] = await t.db.insert(runs).values({ companyId: appCo, fundingSourceId: payg.id, inputTokens: 100, outputTokens: 100 }).returning();
    await post("/api/cost-events", { fundingSourceId: payg.id, companyId: appCo, costUsd: 3, runId: run1!.id });
    await post("/api/cost-events", { fundingSourceId: payg.id, companyId: appCo, costUsd: 1, runId: run2!.id });
    // Outside the 7 days: on no figure.
    const [oldRun] = await t.db.insert(runs).values({ companyId: appCo, fundingSourceId: payg.id, inputTokens: 5000, startedAt: new Date(Date.now() - 9 * 86_400_000) }).returning();
    await post("/api/cost-events", { fundingSourceId: payg.id, companyId: appCo, costUsd: 50, runId: oldRun!.id, occurredAt: new Date(Date.now() - 9 * 86_400_000).toISOString() });
    const who = (await get(`/api/funding-sources/${payg.id}/status`)).json().whoUsedIt;
    expect(who.totalMicros).toBe(4_000_000);
    expect(who.totalTokens.total).toBe(1000);
    expect(who.agents).toHaveLength(1);
    expect(who.agents[0]).toMatchObject({ name: "Unknown agent", costMicros: 4_000_000 });
    expect(who.agents[0].tokens).toEqual(tokens(700, 300));
    expect(who.projects[0]).toMatchObject({ name: "No project", company: "App Co", share: 1 });
    const none = (await get(`/api/funding-sources/${idle.id}/status`)).json().whoUsedIt;
    expect(none).toMatchObject({ totalTokens: { total: 0 }, totalMicros: 0, agents: [], projects: [] });
  });

  it("lists the top 5 of 7 agents, sums the rest as everyone else, drops older events and counts engagement work under the charged company and project", async () => {
    const appCo = await company("App Co");
    const provider = await company("Provider Co");
    const project = (await post(`/api/companies/${appCo}/projects`, { name: "Customer app" })).json().id as string;
    const providerProject = (await post(`/api/companies/${provider}/projects`, { name: "Provider work" })).json().id as string;
    const src = (await post("/api/funding-sources", { name: "Plan", kind: "subscription", provider: "anthropic" })).json();
    const agentIds: string[] = [];
    for (let i = 1; i <= 7; i++) agentIds.push((await post(`/api/companies/${provider}/agents`, { name: `Agent ${i}` })).json().id);
    const [eng] = await t.db.insert(engagements).values({ requesterCompanyId: appCo, requesterProjectId: project, providerCompanyId: provider, title: "Help", scope: "Help" }).returning();
    // A ticket in the provider's project, so an ordinary run's tokens land under "Provider work".
    const [ownTicket] = await t.db.insert(tickets).values({ companyId: provider, projectId: providerProject, title: "Provider task" }).returning();
    // Agent i uses i * 100 tokens, no money: a plan-only source. Agent 7's run is an engagement charged to App Co.
    for (let i = 1; i <= 7; i++) {
      await t.db.insert(runs).values({
        companyId: provider,
        fundingSourceId: src.id,
        agentId: agentIds[i - 1],
        inputTokens: i * 100,
        ...(i === 7 ? { engagementId: eng!.id } : { ticketId: ownTicket!.id }),
      });
    }
    // Outside the 7 days: on no figure.
    await t.db.insert(runs).values({ companyId: provider, fundingSourceId: src.id, agentId: agentIds[0], inputTokens: 9999, startedAt: new Date(Date.now() - 9 * 86_400_000) });
    const who = (await get(`/api/funding-sources/${src.id}/status`)).json().whoUsedIt;
    expect(who.totalTokens.total).toBe(2800);
    expect(who.totalMicros).toBe(0);
    expect(who.agents.map((a: { name: string }) => a.name)).toEqual(["Agent 7", "Agent 6", "Agent 5", "Agent 4", "Agent 3"]);
    expect(who.agentsOthers).toMatchObject({ count: 2 });
    expect(who.agentsOthers.tokens.total).toBe(300);
    const shares = who.agents.reduce((n: number, a: { share: number }) => n + a.share, 0) + who.agentsOthers.share;
    expect(shares).toBeCloseTo(1, 6);
    const charged = who.projects.find((p: { name: string }) => p.name === "Customer app");
    expect(charged).toMatchObject({ company: "App Co", engagement: true });
    expect(charged.tokens.total).toBe(700);
    const own = who.projects.find((p: { name: string }) => p.name === "Provider work");
    expect(own).toMatchObject({ company: "Provider Co", engagement: false });
    expect(own.tokens.total).toBe(2100);
  });

  it("shows Boss Man's own calls outside an agent run under their labels, in the total and out of the agent split (BOS-3334)", async () => {
    const appCo = await company("App Co");
    const router = (await post("/api/funding-sources", { name: "OpenRouter", kind: "api_payg", provider: "openrouter" })).json();
    const [source] = await t.db.select().from(fundingSources).where(eq(fundingSources.id, router.id));
    const [run] = await t.db.insert(runs).values({ companyId: appCo, fundingSourceId: router.id, model: "gpt-5", inputTokens: 100, outputTokens: 100 }).returning();
    // One agent run, and two calls Boss Man made itself.
    await post("/api/cost-events", { fundingSourceId: router.id, companyId: appCo, costUsd: 1, runId: run!.id });
    await t.db.insert(costEvents).values({ fundingSourceId: source!.id, companyId: appCo, caller: "wiki_embeddings", model: "google/gemini-embedding-001", inputTokens: 4000, costMicros: 600 });
    await t.db.insert(costEvents).values({ fundingSourceId: source!.id, companyId: appCo, caller: "second_opinion", model: "some/model", inputTokens: 900, outputTokens: 100, costMicros: 1_200 });
    const status = (await get(`/api/funding-sources/${router.id}/status`)).json();
    expect(status.totalSpentMicros).toBe(1_001_800);
    const who = status.whoUsedIt;
    expect(who.totalTokens.total).toBe(5_200);
    expect(who.bossCalls.map((r: { caller: string; label: string; costMicros: number }) => [r.caller, r.label, r.costMicros])).toEqual([
      ["second_opinion", "Permission second opinion", 1_200],
      ["wiki_embeddings", "Wiki search embeddings", 600],
    ]);
    // The agent and project splits hold only the agent run, so no agent looks like it made those calls.
    expect(who.agents).toHaveLength(1);
    expect(who.agents[0]).toMatchObject({ costMicros: 1_000_000 });
    expect(who.agents[0].tokens.total).toBe(200);
    expect(who.projects).toHaveLength(1);
  });

  it("uses one basis (spend) for order and share when agents' token and money splits differ, so shares add to 1", async () => {
    const co = await company("App Co");
    const src = (await post("/api/funding-sources", { name: "Key", kind: "api_payg", provider: "anthropic" })).json();
    const a = (await post(`/api/companies/${co}/agents`, { name: "Agent A" })).json().id as string;
    const b = (await post(`/api/companies/${co}/agents`, { name: "Agent B" })).json().id as string;
    // A: 90% of tokens, 10% of spend. B: 10% of tokens, 90% of spend.
    const [runA] = await t.db.insert(runs).values({ companyId: co, fundingSourceId: src.id, agentId: a, inputTokens: 900 }).returning();
    const [runB] = await t.db.insert(runs).values({ companyId: co, fundingSourceId: src.id, agentId: b, inputTokens: 100 }).returning();
    await post("/api/cost-events", { fundingSourceId: src.id, companyId: co, agentId: a, costUsd: 1, runId: runA!.id });
    await post("/api/cost-events", { fundingSourceId: src.id, companyId: co, agentId: b, costUsd: 9, runId: runB!.id });
    const who = (await get(`/api/funding-sources/${src.id}/status`)).json().whoUsedIt;
    expect(who.agents.map((r: { name: string }) => r.name)).toEqual(["Agent B", "Agent A"]);
    expect(who.agents[0].share).toBeCloseTo(0.9, 6);
    expect(who.agents[1].share).toBeCloseTo(0.1, 6);
    expect(who.agents.reduce((n: number, r: { share: number }) => n + r.share, 0)).toBeCloseTo(1, 6);
  });

  it("splits the last 7 days by company, biggest first", async () => {
    const appCo = await company("App Co");
    const holiday = await company("HolidayHours");
    const payg = (await post("/api/funding-sources", { name: "Ollama", kind: "api_payg", provider: "ollama" })).json();
    await post("/api/cost-events", { fundingSourceId: payg.id, companyId: appCo, costUsd: 0.5 });
    await post("/api/cost-events", { fundingSourceId: payg.id, companyId: holiday, costUsd: 1.8 });
    await post("/api/cost-events", { fundingSourceId: payg.id, companyId: holiday, costUsd: 9, occurredAt: new Date(Date.now() - 9 * 86_400_000).toISOString() });
    const status = (await get(`/api/funding-sources/${payg.id}/status`)).json();
    expect(status.byCompany).toEqual([
      { companyId: holiday, name: "HolidayHours", runs: 0, tokens: tokens(0, 0), costMicros: 1_800_000 },
      { companyId: appCo, name: "App Co", runs: 0, tokens: tokens(0, 0), costMicros: 500_000 },
    ]);
  });
});

// BOS-3377: a provider whose model has no price shows its runs and tokens and says the cost is not counted, rather than
// a bare $0.00 and a full "left" bar.
describe("unpriced runs on a funding card", () => {
  it("counts a provider's runs whose model has no price, naming the models, and leaves a priced run out", async () => {
    const appCo = await company("App Co");
    const ollama = (await post("/api/funding-sources", { name: "Ollama", kind: "subscription", provider: "ollama" })).json();
    const agent = (await post(`/api/companies/${appCo}/agents`, { name: "Freddy" })).json();
    await t.app.inject({ method: "PATCH", url: `/api/agents/${agent.id}`, headers: { cookie }, payload: { agentKind: "opencode", model: "ollama/kimi-k3.1-pro", fundingSourceId: ollama.id } });
    // Two runs on a model no one prices, and one the table prices for Ollama. The priced run has no "no list price" end
    // check, so only the unpriced two are counted.
    for (const [model, tokens, costCheck] of [
      ["ollama/brand-new-model", 1000, "skipped:no_list_price"],
      ["ollama/brand-new-model", 500, "skipped:no_list_price"],
      ["ollama/kimi-k3.1-pro", 9000, "ok"],
    ] as const) {
      const [run] = await t.db.insert(runs).values({ companyId: appCo, agentId: agent.id, model, inputTokens: tokens, outputTokens: 0, costCheck, startedAt: new Date(Date.now() - 3_600_000) }).returning();
      await t.db.insert(costEvents).values({ fundingSourceId: ollama.id, companyId: appCo, runId: run!.id, model, inputTokens: tokens, costMicros: 0 });
    }
    const status = (await get(`/api/funding-sources/${ollama.id}/status`)).json();
    expect(status.unpricedRuns).toEqual({ runs: 2, models: ["ollama/brand-new-model"], tokens: 1500 });
    // The runs are still who-used-it: they have tokens even with no money.
    expect(status.whoUsedIt.totalTokens.total).toBe(10_500);
  });

  it("says nothing extra when every run on the source is priced, and no API key reaches the status", async () => {
    const appCo = await company("App Co");
    const ollama = (await post("/api/funding-sources", { name: "Ollama", kind: "subscription", provider: "ollama" })).json();
    const [run] = await t.db.insert(runs).values({ companyId: appCo, model: "ollama/kimi-k3.1-pro", inputTokens: 1000, outputTokens: 100, costCheck: "ok", startedAt: new Date(Date.now() - 3_600_000) }).returning();
    await t.db.insert(costEvents).values({ fundingSourceId: ollama.id, companyId: appCo, runId: run!.id, model: "ollama/kimi-k3.1-pro", costMicros: 3_000_000 });
    const res = await get(`/api/funding-sources/${ollama.id}/status`);
    const status = res.json();
    expect(status.unpricedRuns).toEqual({ runs: 0, models: [], tokens: 0 });
    // No credential is ever in the card's data (criterion: no API key in any log, record or response). The one thing
    // allowed is the readback line telling the owner which secret to add: its name, never a value (BOS-3545). Only that
    // exact phrase is left out, so any other mention still fails.
    const secretToAdd = "(add it as OLLAMA_API_KEY in Settings → Secrets)";
    expect(status.readback.none).toContain(secretToAdd);
    expect(res.body.replace(secretToAdd, "")).not.toMatch(/sk-[A-Za-z0-9]|api[_-]?key|bearer /i);
  });
});

describe("funding card says OpenCode runs read low on a 1.x runner (BOS-3540)", () => {
  // Each run is judged by the OpenCode version that served it, from the runner's version history (Rex and Dougal: the
  // current runner's version hidden the note after an upgrade and falsely flagged 2.x runs after a rollback). The window
  // is the card's own usageWindow (BOS-3593), not a rolling 7×24h.
  /** The company's runner (one per company); created on first use, its reported version updated after. */
  const seedRunner = async (companyId: string, opencode: string | undefined) => {
    const harnessVersions = opencode ? { opencode } : {};
    const [existing] = await t.db.select().from(runners).where(eq(runners.companyId, companyId));
    if (existing) {
      const [updated] = await t.db.update(runners).set({ harnessVersions } as never).where(eq(runners.id, existing.id)).returning();
      return updated!;
    }
    const [created] = await t.db.insert(runners).values({ companyId, tokenHash: `h${Math.random()}`, harnessVersions } as never).returning();
    return created!;
  };
  const recordHistory = (runnerId: string, steps: Array<{ major: number; at: string }>) =>
    t.db.insert(settings).values({ key: `opencode-version-log:${runnerId}`, value: steps } as never).onConflictDoUpdate({ target: settings.key, set: { value: steps } as never });
  const recordStore = (runnerId: string, steps: Array<{ store: boolean; at: string }>) =>
    t.db.insert(settings).values({ key: `opencode-store-log:${runnerId}`, value: steps } as never).onConflictDoUpdate({ target: settings.key, set: { value: steps } as never });

  /** A 1.x runner with a history starting 1 Nov for the company, and an OpenCode run at `startedAt` paid from `sourceId`. */
  async function opencodeRun(appCo: string, sourceId: string, startedAt: Date, opts: { storeCounted?: boolean } = {}) {
    const runner = await seedRunner(appCo, "1.19.3");
    await recordHistory(runner.id, [{ major: 1, at: "2026-11-01T00:00:00Z" }]);
    const [agent] = await t.db.insert(agents).values({ companyId: appCo, name: `Freddy ${Math.random()}`, role: "worker", agentKind: "opencode", fundingSourceId: sourceId } as never).returning();
    const [run] = await t.db
      .insert(runs)
      .values({ companyId: appCo, agentId: agent!.id, model: "ollama/kimi-k3.1-pro", inputTokens: 1000, outputTokens: 10, startedAt, ...(opts.storeCounted !== undefined ? { opencodeStoreCounted: opts.storeCounted } : {}) })
      .returning();
    await t.db.insert(costEvents).values({ fundingSourceId: sourceId, companyId: appCo, runId: run!.id, model: "ollama/kimi-k3.1-pro", inputTokens: 1000, costMicros: 0 });
    return { runner, agent: agent!, run: run! };
  }

  const statusAt = async (sourceId: string, nowIso: string) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(nowIso));
    try {
      return (await get(`/api/funding-sources/${sourceId}/status`)).json() as {
        incompleteSince?: string | null;
        incompleteUntil?: string | null;
        titleCallLowSince?: string | null;
        titleCallLowUntil?: string | null;
        fallbackLowSince?: string | null;
        fallbackLowUntil?: string | null;
      };
    } finally {
      vi.useRealTimers();
    }
  };

  it("on a 1.x runner, reports the earliest OpenCode run in the window as the moment the low readings start", async () => {
    const appCo = await company("App Co");
    const ollama = (await post("/api/funding-sources", { name: "Ollama", kind: "subscription", provider: "ollama" })).json();
    const earliest = new Date("2026-12-01T10:00:00Z");
    for (const startedAt of [new Date("2026-12-03T10:00:00Z"), earliest]) await opencodeRun(appCo, ollama.id, startedAt);
    const status = await statusAt(ollama.id, "2026-12-05T12:00:00Z");
    expect(status.incompleteSince).toBe(earliest.toISOString());
    expect(status.incompleteUntil).toBe(new Date("2026-12-03T10:00:00Z").toISOString());
  });

  it("on a 2.x runner with only 2.x runs, says nothing: every model call is counted", async () => {
    const appCo = await company("App Co");
    const ollama = (await post("/api/funding-sources", { name: "Ollama", kind: "subscription", provider: "ollama" })).json();
    const runner = await seedRunner(appCo, "2.4.4");
    await recordHistory(runner.id, [{ major: 2, at: "2026-11-01T00:00:00Z" }]);
    const [agent] = await t.db.insert(agents).values({ companyId: appCo, name: "Freddy", role: "worker", agentKind: "opencode", fundingSourceId: ollama.id } as never).returning();
    const [run] = await t.db.insert(runs).values({ companyId: appCo, agentId: agent!.id, model: "ollama/kimi-k3.1-pro", inputTokens: 1000, outputTokens: 10, startedAt: new Date("2026-12-01T10:00:00Z") }).returning();
    await t.db.insert(costEvents).values({ fundingSourceId: ollama.id, companyId: appCo, runId: run!.id, model: "ollama/kimi-k3.1-pro", inputTokens: 1000, costMicros: 0 });
    const status = await statusAt(ollama.id, "2026-12-05T12:00:00Z");
    expect(status.incompleteSince ?? null).toBeNull();
  });

  it("says nothing when the only runs are not OpenCode", async () => {
    const appCo = await company("App Co");
    const ollama = (await post("/api/funding-sources", { name: "Ollama", kind: "subscription", provider: "ollama" })).json();
    const runner = await seedRunner(appCo, "1.19.3");
    await recordHistory(runner.id, [{ major: 1, at: "2026-11-01T00:00:00Z" }]);
    const [claude] = await t.db.insert(agents).values({ companyId: appCo, name: "Ada", role: "worker", agentKind: "claude", fundingSourceId: ollama.id } as never).returning();
    const [run] = await t.db.insert(runs).values({ companyId: appCo, agentId: claude!.id, model: "claude-opus-4-5", inputTokens: 1000, outputTokens: 10, startedAt: new Date("2026-12-01T10:00:00Z") }).returning();
    await t.db.insert(costEvents).values({ fundingSourceId: ollama.id, companyId: appCo, runId: run!.id, model: "claude-opus-4-5", inputTokens: 1000, costMicros: 0 });
    const status = await statusAt(ollama.id, "2026-12-05T12:00:00Z");
    expect(status.incompleteSince ?? null).toBeNull();
  });

  it("after an upgrade to 2.x, keeps the note while 1.x runs remain in the window and drops it once only 2.x runs are", async () => {
    const appCo = await company("App Co");
    const ollama = (await post("/api/funding-sources", { name: "Ollama", kind: "subscription", provider: "ollama" })).json();
    const runner = await seedRunner(appCo, "2.4.4"); // the runner now reports 2.x
    await recordHistory(runner.id, [
      { major: 1, at: "2026-11-01T00:00:00Z" },
      { major: 2, at: "2026-12-03T00:00:00Z" },
    ]);
    const [agent] = await t.db.insert(agents).values({ companyId: appCo, name: "Freddy", role: "worker", agentKind: "opencode", fundingSourceId: ollama.id } as never).returning();
    const before = new Date("2026-12-02T10:00:00Z"); // served by 1.x
    const after = new Date("2026-12-04T10:00:00Z"); // served by 2.x
    for (const startedAt of [before, after]) {
      const [run] = await t.db.insert(runs).values({ companyId: appCo, agentId: agent!.id, model: "ollama/kimi-k3.1-pro", inputTokens: 1000, outputTokens: 10, startedAt }).returning();
      await t.db.insert(costEvents).values({ fundingSourceId: ollama.id, companyId: appCo, runId: run!.id, model: "ollama/kimi-k3.1-pro", inputTokens: 1000, costMicros: 0 });
    }
    // 5 Dec: the 2 Dec 1.x run is still in the window, so the note stands.
    expect((await statusAt(ollama.id, "2026-12-05T12:00:00Z")).incompleteSince).toBe(before.toISOString());
    // 11 Dec: the 1.x run has left the window; only 2.x runs remain, so the note goes.
    expect((await statusAt(ollama.id, "2026-12-11T12:00:00Z")).incompleteSince ?? null).toBeNull();
  });

  it("after a rollback to 1.x, does not flag runs that 2.x served", async () => {
    const appCo = await company("App Co");
    const ollama = (await post("/api/funding-sources", { name: "Ollama", kind: "subscription", provider: "ollama" })).json();
    const runner = await seedRunner(appCo, "1.19.3"); // the runner now reports 1.x again
    await recordHistory(runner.id, [
      { major: 2, at: "2026-11-20T00:00:00Z" },
      { major: 1, at: "2026-12-03T00:00:00Z" },
    ]);
    const [agent] = await t.db.insert(agents).values({ companyId: appCo, name: "Freddy", role: "worker", agentKind: "opencode", fundingSourceId: ollama.id } as never).returning();
    const [run] = await t.db.insert(runs).values({ companyId: appCo, agentId: agent!.id, model: "ollama/kimi-k3.1-pro", inputTokens: 1000, outputTokens: 10, startedAt: new Date("2026-12-01T10:00:00Z") }).returning();
    await t.db.insert(costEvents).values({ fundingSourceId: ollama.id, companyId: appCo, runId: run!.id, model: "ollama/kimi-k3.1-pro", inputTokens: 1000, costMicros: 0 });
    const status = await statusAt(ollama.id, "2026-12-05T12:00:00Z");
    expect(status.incompleteSince ?? null).toBeNull();
  });

  it("a runner first heard from on 2.x does not make the runs before that complete (Dougal, round 3)", async () => {
    const appCo = await company("App Co");
    const ollama = (await post("/api/funding-sources", { name: "Ollama", kind: "subscription", provider: "ollama" })).json();
    const runner = await seedRunner(appCo, "2.4.4");
    await recordHistory(runner.id, [{ major: 2, at: "2026-12-03T00:00:00Z" }]); // nothing recorded before 2.x
    const [agent] = await t.db.insert(agents).values({ companyId: appCo, name: "Freddy", role: "worker", agentKind: "opencode", fundingSourceId: ollama.id } as never).returning();
    const before = new Date("2026-12-02T10:00:00Z"); // version not known
    const [run] = await t.db.insert(runs).values({ companyId: appCo, agentId: agent!.id, model: "ollama/kimi-k3.1-pro", inputTokens: 1000, outputTokens: 10, startedAt: before }).returning();
    await t.db.insert(costEvents).values({ fundingSourceId: ollama.id, companyId: appCo, runId: run!.id, model: "ollama/kimi-k3.1-pro", inputTokens: 1000, costMicros: 0 });
    expect((await statusAt(ollama.id, "2026-12-05T12:00:00Z")).incompleteSince).toBe(before.toISOString());
  });

  it("judges each company's runs by its own runner on a source shared across companies", async () => {
    const appCo = await company("App Co");
    const otherCo = await company("Other Co");
    const ollama = (await post("/api/funding-sources", { name: "Ollama", kind: "subscription", provider: "ollama" })).json();
    // App Co on 2.x (counts every call); Other Co on 1.x (reads low).
    const appRunner = await seedRunner(appCo, "2.4.4");
    await recordHistory(appRunner.id, [{ major: 2, at: "2026-11-01T00:00:00Z" }]);
    const low = new Date("2026-12-02T10:00:00Z");
    await opencodeRun(otherCo, ollama.id, low);
    const [agent2] = await t.db.insert(agents).values({ companyId: appCo, name: "Freddy", role: "worker", agentKind: "opencode", fundingSourceId: ollama.id } as never).returning();
    const [run2] = await t.db.insert(runs).values({ companyId: appCo, agentId: agent2!.id, model: "ollama/kimi-k3.1-pro", inputTokens: 1000, outputTokens: 10, startedAt: new Date("2026-12-01T10:00:00Z") }).returning();
    await t.db.insert(costEvents).values({ fundingSourceId: ollama.id, companyId: appCo, runId: run2!.id, model: "ollama/kimi-k3.1-pro", inputTokens: 1000, costMicros: 0 });
    const status = await statusAt(ollama.id, "2026-12-05T12:00:00Z");
    // Only Other Co's 1.x run is low, and it is reported.
    expect(status.incompleteSince).toBe(low.toISOString());
  });

  it("uses the card's own window start: a run before the first day bar does not set the note", async () => {
    const appCo = await company("App Co");
    const ollama = (await post("/api/funding-sources", { name: "Ollama", kind: "subscription", provider: "ollama" })).json();
    // 29 Nov 23:00 UTC is before the 7-day window that starts 1 Dec 00:00 Europe/London (BOS-3593). With "now" at
    // 7 Dec 12:00, a rolling 7×24h would include it; usageWindow's start (1 Dec) must not.
    await opencodeRun(appCo, ollama.id, new Date("2026-11-29T23:00:00Z"));
    const inWindow = new Date("2026-12-05T10:00:00Z");
    await opencodeRun(appCo, ollama.id, inWindow);
    const status = await statusAt(ollama.id, "2026-12-07T12:00:00Z");
    expect(status.incompleteSince).toBe(inWindow.toISOString());
  });

  it("does not flag as last-call-only a run started after the runner began counting from the store, but still flags one before it (BOS-4508)", async () => {
    const appCo = await company("App Co");
    const ollama = (await post("/api/funding-sources", { name: "Ollama", kind: "subscription", provider: "ollama" })).json();
    const runner = await seedRunner(appCo, "1.19.3");
    await recordHistory(runner.id, [{ major: 1, at: "2026-11-01T00:00:00Z" }]);
    const storeFrom = new Date("2026-12-03T00:00:00Z");
    await recordStore(runner.id, [{ store: true, at: storeFrom.toISOString() }]);
    const before = new Date("2026-12-02T10:00:00Z");
    const after = new Date("2026-12-04T10:00:00Z");
    await opencodeRun(appCo, ollama.id, before);
    await opencodeRun(appCo, ollama.id, after);
    const status = await statusAt(ollama.id, "2026-12-05T12:00:00Z");
    // The pre-store run is still last-call-only; the store-counted run is not, it is only missing the title call.
    expect(status.incompleteSince).toBe(before.toISOString());
    expect(status.incompleteUntil).toBe(before.toISOString());
    expect(status.titleCallLowSince).toBe(after.toISOString());
    expect(status.titleCallLowUntil).toBe(after.toISOString());
  });

  it("bounds each note to its own runs in the week of the switch (BOS-4508)", async () => {
    const appCo = await company("App Co");
    const ollama = (await post("/api/funding-sources", { name: "Ollama", kind: "subscription", provider: "ollama" })).json();
    const runner = await seedRunner(appCo, "1.19.3");
    await recordHistory(runner.id, [{ major: 1, at: "2026-11-01T00:00:00Z" }]);
    await recordStore(runner.id, [{ store: true, at: "2026-12-03T00:00:00Z" }]);
    const lastCall = new Date("2026-12-02T10:00:00Z");
    const storeFirst = new Date("2026-12-04T10:00:00Z");
    const storeLast = new Date("2026-12-05T10:00:00Z");
    await opencodeRun(appCo, ollama.id, lastCall);
    await opencodeRun(appCo, ollama.id, storeFirst);
    await opencodeRun(appCo, ollama.id, storeLast);
    const status = await statusAt(ollama.id, "2026-12-06T12:00:00Z");
    expect(status.incompleteSince).toBe(lastCall.toISOString());
    expect(status.incompleteUntil).toBe(lastCall.toISOString());
    expect(status.titleCallLowSince).toBe(storeFirst.toISOString());
    expect(status.titleCallLowUntil).toBe(storeLast.toISOString());
  });

  it("with only a store-counted 1.x run, the last-call note is absent and the title-call note reports it (BOS-4508)", async () => {
    const appCo = await company("App Co");
    const ollama = (await post("/api/funding-sources", { name: "Ollama", kind: "subscription", provider: "ollama" })).json();
    const runner = await seedRunner(appCo, "1.19.3");
    await recordHistory(runner.id, [{ major: 1, at: "2026-11-01T00:00:00Z" }]);
    await recordStore(runner.id, [{ store: true, at: "2026-12-03T00:00:00Z" }]);
    const after = new Date("2026-12-04T10:00:00Z");
    await opencodeRun(appCo, ollama.id, after);
    const status = await statusAt(ollama.id, "2026-12-05T12:00:00Z");
    expect(status.incompleteSince ?? null).toBeNull();
    expect(status.incompleteUntil ?? null).toBeNull();
    expect(status.titleCallLowSince).toBe(after.toISOString());
    expect(status.titleCallLowUntil).toBe(after.toISOString());
  });

  it("a rollback to a runner not counting from the store flags later runs as last-call-only again (BOS-4508)", async () => {
    const appCo = await company("App Co");
    const ollama = (await post("/api/funding-sources", { name: "Ollama", kind: "subscription", provider: "ollama" })).json();
    const runner = await seedRunner(appCo, "1.19.3");
    await recordHistory(runner.id, [{ major: 1, at: "2026-11-01T00:00:00Z" }]);
    await recordStore(runner.id, [
      { store: true, at: "2026-12-02T00:00:00Z" },
      { store: false, at: "2026-12-04T00:00:00Z" },
    ]);
    const during = new Date("2026-12-03T10:00:00Z");
    const duringLater = new Date("2026-12-03T15:00:00Z");
    const after = new Date("2026-12-04T10:00:00Z");
    const afterLater = new Date("2026-12-05T10:00:00Z");
    await opencodeRun(appCo, ollama.id, during);
    await opencodeRun(appCo, ollama.id, duringLater);
    await opencodeRun(appCo, ollama.id, after);
    await opencodeRun(appCo, ollama.id, afterLater);
    const status = await statusAt(ollama.id, "2026-12-06T12:00:00Z");
    // The store-counted note ends before the rollback, and the last-call note starts after it.
    expect(status.titleCallLowSince).toBe(during.toISOString());
    expect(status.titleCallLowUntil).toBe(duringLater.toISOString());
    expect(status.incompleteSince).toBe(after.toISOString());
    expect(status.incompleteUntil).toBe(afterLater.toISOString());
  });

  it("a 2.x run is not flagged by either note even when counted from the store (BOS-4508)", async () => {
    const appCo = await company("App Co");
    const ollama = (await post("/api/funding-sources", { name: "Ollama", kind: "subscription", provider: "ollama" })).json();
    const runner = await seedRunner(appCo, "2.4.4");
    await recordHistory(runner.id, [{ major: 2, at: "2026-11-01T00:00:00Z" }]);
    await recordStore(runner.id, [{ store: true, at: "2026-12-03T00:00:00Z" }]);
    const [agent] = await t.db.insert(agents).values({ companyId: appCo, name: "Freddy", role: "worker", agentKind: "opencode", fundingSourceId: ollama.id } as never).returning();
    const [run] = await t.db.insert(runs).values({ companyId: appCo, agentId: agent!.id, model: "ollama/kimi-k3.1-pro", inputTokens: 1000, outputTokens: 10, startedAt: new Date("2026-12-04T10:00:00Z") }).returning();
    await t.db.insert(costEvents).values({ fundingSourceId: ollama.id, companyId: appCo, runId: run!.id, model: "ollama/kimi-k3.1-pro", inputTokens: 1000, costMicros: 0 });
    const status = await statusAt(ollama.id, "2026-12-05T12:00:00Z");
    expect(status.incompleteSince ?? null).toBeNull();
    expect(status.titleCallLowSince ?? null).toBeNull();
  });

  it("uses the per-run store-counted mark: a fallback run reads low by more than the title call while a complete run still misses only the title call (BOS-4618)", async () => {
    const appCo = await company("App Co");
    const ollama = (await post("/api/funding-sources", { name: "Ollama", kind: "subscription", provider: "ollama" })).json();
    const runner = await seedRunner(appCo, "1.19.3");
    await recordHistory(runner.id, [{ major: 1, at: "2026-11-01T00:00:00Z" }]);
    await recordStore(runner.id, [{ store: true, at: "2026-12-03T00:00:00Z" }]);
    const complete = new Date("2026-12-04T10:00:00Z");
    const fallback = new Date("2026-12-05T10:00:00Z");
    await opencodeRun(appCo, ollama.id, complete, { storeCounted: true });
    await opencodeRun(appCo, ollama.id, fallback, { storeCounted: false });
    const status = await statusAt(ollama.id, "2026-12-06T12:00:00Z");
    expect(status.incompleteSince ?? null).toBeNull();
    expect(status.titleCallLowSince).toBe(complete.toISOString());
    expect(status.titleCallLowUntil).toBe(complete.toISOString());
    expect(status.fallbackLowSince).toBe(fallback.toISOString());
    expect(status.fallbackLowUntil).toBe(fallback.toISOString());
  });

  it("lets a newer runner's per-run mark decide both ways, while an older runner without one still follows its history (BOS-4618)", async () => {
    const appCo = await company("App Co");
    const ollama = (await post("/api/funding-sources", { name: "Ollama", kind: "subscription", provider: "ollama" })).json();
    const runner = await seedRunner(appCo, "1.19.3");
    await recordHistory(runner.id, [{ major: 1, at: "2026-11-01T00:00:00Z" }]);
    // Runner history says it is not store-counting, but the newer runner's complete per-run mark is trusted.
    await recordStore(runner.id, [{ store: false, at: "2026-12-01T00:00:00Z" }]);
    const markedComplete = new Date("2026-12-02T10:00:00Z");
    const unmarked = new Date("2026-12-03T10:00:00Z");
    await opencodeRun(appCo, ollama.id, markedComplete, { storeCounted: true });
    await opencodeRun(appCo, ollama.id, unmarked); // no per-run mark: old runner history says last-call-only
    // Now the runner history says it is store-counting, but the newer runner marks this run as a fallback.
    await recordStore(runner.id, [{ store: false, at: "2026-12-01T00:00:00Z" }, { store: true, at: "2026-12-04T00:00:00Z" }]);
    const markedFallback = new Date("2026-12-05T10:00:00Z");
    await opencodeRun(appCo, ollama.id, markedFallback, { storeCounted: false });
    const status = await statusAt(ollama.id, "2026-12-06T12:00:00Z");
    expect(status.titleCallLowSince).toBe(markedComplete.toISOString());
    expect(status.titleCallLowUntil).toBe(markedComplete.toISOString());
    expect(status.incompleteSince).toBe(unmarked.toISOString());
    expect(status.incompleteUntil).toBe(unmarked.toISOString());
    expect(status.fallbackLowSince).toBe(markedFallback.toISOString());
    expect(status.fallbackLowUntil).toBe(markedFallback.toISOString());
  });
});

describe("subscription quota from the Claude adapter", () => {
  it("stores the newest sample per window", async () => {
    const sub = (await post("/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json();
    const meta = (week: number) => ({
      "_claude/rateLimit": {
        status: week >= 1 ? "rejected" : "allowed",
        rateLimitType: "seven_day",
        overageInUse: week >= 1,
        unifiedWindows: { five_hour: { utilization: 0.1, resetsAt: 1792177800 }, seven_day: { utilization: week, resetsAt: 1792245600 } },
      },
    });
    await post("/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: meta(0.97) });
    await new Promise((r) => setTimeout(r, 5));
    await post("/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: meta(1) });

    const status = (await get(`/api/funding-sources/${sub.id}/status`)).json();
    const week = status.quota.find((q: { window: string }) => q.window === "seven_day");
    expect(status.quota).toHaveLength(2);
    expect(week).toMatchObject({ utilization: 1, status: "rejected", overageInUse: true });
  });

  // BOS-1409: the card needs the reading's own time to tell whether it was taken before its reset. The
  // status keeps reporting the stored figure; the shared rule (windowHasReset) reads it as empty.
  it("reports each window's reading time, so a reading from a window that has reset reads as empty", async () => {
    const sub = (await post("/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json();
    // A week whose reset has already passed, with the last reading taken before it: the owner's case
    // after a weekly reset (BOS-1409). The stored figure stays; the shared rule reads it as empty.
    const resets = Math.floor(Date.now() / 1000) - 3600;
    await post("/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: { "_claude/rateLimit": { unifiedWindows: { seven_day_overage_included: { utilization: 0.33, resetsAt: resets } } } } });
    await t.db.update(quotaSamples).set({ observedAt: new Date(Date.now() - 3 * 86_400_000) }).where(eq(quotaSamples.fundingSourceId, sub.id));
    const status = (await get(`/api/funding-sources/${sub.id}/status`)).json();
    const fable = status.quota.find((q: { window: string }) => q.window === "seven_day_overage_included");
    expect(fable.utilization).toBeCloseTo(0.33);
    expect(windowHasReset(new Date(fable.resetsAt), new Date())).toBe(true);
  });

  // BOS-2670: a weekly-limit stop writes one reading of its own; Fable stays on the card and in the hold list.
  it("keeps Fable when Boss Man's own weekly-limit reading follows a real report", async () => {
    const report = { "_claude/rateLimit": { unifiedWindows: { seven_day: { utilization: 0.9, resetsAt: 1792245600 }, seven_day_overage_included: { utilization: 0.4, resetsAt: 1792245600 } } } };
    const a = (await post("/api/funding-sources", { name: "Account C", kind: "subscription", provider: "anthropic" })).json();
    await post("/api/quota-samples", { fundingSourceId: a.id, claudeMeta: report });
    await t.db.update(quotaSamples).set({ observedAt: new Date(Date.now() - 3_600_000) }).where(eq(quotaSamples.fundingSourceId, a.id));
    const at = new Date();
    await t.db.insert(quotaSamples).values({ fundingSourceId: a.id, window: "seven_day", utilization: 1, resetsAt: new Date(at.getTime() + 3_600_000), status: "rejected", overageInUse: false, observedAt: at });
    const s = (await get(`/api/funding-sources/${a.id}/status`)).json();
    expect(s.quota.map((q: { window: string }) => q.window).sort()).toEqual(["seven_day", "seven_day_overage_included"]);
    expect(s.windowsSeen).toEqual(["seven_day", "seven_day_overage_included"]);
    expect(s.quota.find((q: { window: string }) => q.window === "seven_day").utilization).toBe(1);
  });

  // BOS-1916: a limit shows (and can trigger the hold) only while the account's latest report includes it.
  it("lists only the limits the latest report includes, and keeps the owner's switch for one that went away", async () => {
    const report = (windows: Record<string, number>) => ({ "_claude/rateLimit": { unifiedWindows: Object.fromEntries(Object.entries(windows).map(([k, u]) => [k, { utilization: u, resetsAt: 1792245600 }])) } });
    const a = (await post("/api/funding-sources", { name: "Account A", kind: "subscription", provider: "anthropic" })).json();
    const b = (await post("/api/funding-sources", { name: "Account B", kind: "subscription", provider: "anthropic" })).json();
    // A used to report a 5-hour window at 99%, then its latest report left it out; B never reported Fable.
    await post("/api/quota-samples", { fundingSourceId: a.id, claudeMeta: report({ five_hour: 0.99, seven_day: 0.2 }) });
    await post("/api/quota-samples", { fundingSourceId: b.id, claudeMeta: report({ five_hour: 0.3, seven_day: 0.2 }) });
    await t.db.update(quotaSamples).set({ observedAt: new Date(Date.now() - 3_600_000) }).where(eq(quotaSamples.fundingSourceId, a.id));
    await post("/api/quota-samples", { fundingSourceId: a.id, claudeMeta: report({ seven_day: 0.3, seven_day_overage_included: 0.1 }) });
    await t.app.inject({ method: "PATCH", url: `/api/funding-sources/${a.id}`, headers: { cookie }, payload: { quotaDisabledWindows: ["five_hour"] } });
    const sa = (await get(`/api/funding-sources/${a.id}/status`)).json();
    const sb = (await get(`/api/funding-sources/${b.id}/status`)).json();
    expect(sa.windowsSeen).toEqual(["seven_day", "seven_day_overage_included"]);
    expect(sa.quota.map((q: { window: string }) => q.window).sort()).toEqual(["seven_day", "seven_day_overage_included"]);
    expect(sb.windowsSeen).toEqual(["five_hour", "seven_day"]);
    expect(sb.quota.map((q: { window: string }) => q.window).sort()).toEqual(["five_hour", "seven_day"]);
    // The owner's choice for the 5-hour window is kept while A does not report it.
    expect(sa.source.quotaDisabledWindows).toEqual(["five_hour"]);
    // It comes back by itself when A reports it again.
    await post("/api/quota-samples", { fundingSourceId: a.id, claudeMeta: report({ five_hour: 0.1, seven_day: 0.3, seven_day_overage_included: 0.1 }) });
    const again = (await get(`/api/funding-sources/${a.id}/status`)).json();
    expect(again.windowsSeen).toEqual(["five_hour", "seven_day", "seven_day_overage_included"]);
    expect(again.source.quotaDisabledWindows).toEqual(["five_hour"]);
  });

  // BOS-2676: a report that carries only some windows must not hide a limit an earlier real report had, until that limit's own reset.
  it("keeps a limit the latest report left out until its own reset, and drops it after", async () => {
    const future = Math.floor(Date.now() / 1000) + 3 * 86_400;
    const report = (windows: Record<string, number>) => ({ "_claude/rateLimit": { unifiedWindows: Object.fromEntries(Object.entries(windows).map(([k, u]) => [k, { utilization: u, resetsAt: future }])) } });
    const a = (await post("/api/funding-sources", { name: "Account A", kind: "subscription", provider: "anthropic" })).json();
    await post("/api/quota-samples", { fundingSourceId: a.id, claudeMeta: report({ seven_day: 0.5, seven_day_overage_included: 0.4 }) });
    await t.db.update(quotaSamples).set({ observedAt: new Date(Date.now() - 3_600_000) }).where(eq(quotaSamples.fundingSourceId, a.id));
    await post("/api/quota-samples", { fundingSourceId: a.id, claudeMeta: report({ seven_day: 0.9 }) });
    const kept = (await get(`/api/funding-sources/${a.id}/status`)).json();
    expect(kept.windowsSeen).toEqual(["seven_day", "seven_day_overage_included"]);
    const fable = kept.quota.find((q: { window: string }) => q.window === "seven_day_overage_included");
    expect(fable.utilization).toBeCloseTo(0.4);
    // Once the limit's own reset has passed and no report brought it back, it leaves.
    await t.db.update(quotaSamples).set({ resetsAt: new Date(Date.now() - 1000) }).where(and(eq(quotaSamples.fundingSourceId, a.id), eq(quotaSamples.window, "seven_day_overage_included")));
    const dropped = (await get(`/api/funding-sources/${a.id}/status`)).json();
    expect(dropped.windowsSeen).toEqual(["seven_day"]);
  });

  // BOS-2676: a read-only readout of the newest stored reports per Claude account, for server_status.
  it("reads out each Claude account's newest reports and flags a row Boss Man wrote itself", async () => {
    const future = Math.floor(Date.now() / 1000) + 3 * 86_400;
    const report = (windows: Record<string, number>) => ({ "_claude/rateLimit": { unifiedWindows: Object.fromEntries(Object.entries(windows).map(([k, u]) => [k, { utilization: u, resetsAt: future }])) } });
    const a = (await post("/api/funding-sources", { name: "Account A", kind: "subscription", provider: "anthropic" })).json();
    await post("/api/funding-sources", { name: "Other", kind: "subscription", provider: "codex" });
    await post("/api/quota-samples", { fundingSourceId: a.id, claudeMeta: report({ seven_day: 0.5, seven_day_overage_included: 0.4 }) });
    await t.db.update(quotaSamples).set({ observedAt: new Date(Date.now() - 3_600_000) }).where(eq(quotaSamples.fundingSourceId, a.id));
    await post("/api/quota-samples", { fundingSourceId: a.id, claudeMeta: report({ seven_day: 0.9 }) });
    const written = new Date();
    await t.db.insert(quotaSamples).values({ fundingSourceId: a.id, window: "seven_day", utilization: 1, status: "rejected", resetsAt: new Date(written.getTime() + 3_600_000), observedAt: written });
    const out = await t.funding.claudeQuotaReports();
    expect(out.map((s) => s.name)).toEqual(["Account A"]);
    const reports = out[0]!.reports;
    expect(reports).toHaveLength(3);
    expect(reports[0]!.windows).toEqual([expect.objectContaining({ window: "seven_day", bossManWritten: true })]);
    expect(reports[1]!.windows.map((w) => [w.window, w.bossManWritten])).toEqual([["seven_day", false]]);
    expect(reports[2]!.windows.map((w) => w.window)).toEqual(["seven_day", "seven_day_overage_included"]);
  });

  it("keeps the hold threshold, extra-usage choice and window switches per source", async () => {
    const sub = (await post("/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json();
    await post("/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: { "_claude/rateLimit": { unifiedWindows: { seven_day: { utilization: 0.9, resetsAt: 1792245600 }, five_hour: { utilization: 0.2, resetsAt: 1792177800 } } } } });
    const before = (await get(`/api/funding-sources/${sub.id}/status`)).json();
    expect(before.source).toMatchObject({ quotaHoldAt: 0.95, quotaOverage: "pause", quotaDisabledWindows: [] });
    expect(before.windowsSeen).toEqual(["five_hour", "seven_day"]);

    const patch = (payload: unknown) => t.app.inject({ method: "PATCH", url: `/api/funding-sources/${sub.id}`, headers: { cookie }, payload: payload as object });
    await patch({ quotaHoldAt: 0.85, quotaOverage: "all", quotaDisabledWindows: ["five_hour"] });
    const after = (await get(`/api/funding-sources/${sub.id}/status`)).json();
    expect(after.source).toMatchObject({ quotaHoldAt: 0.85, quotaOverage: "all", quotaDisabledWindows: ["five_hour"] });
    // Out of range is refused.
    expect((await patch({ quotaHoldAt: 1.2 })).statusCode).toBeGreaterThanOrEqual(400);
  });
});

describe("budgets", () => {
  it("warns, asks and pauses, and charges engagement work to the requester (R26)", async () => {
    const appCo = await company("App Co");
    const homelab = await company("Homelab Co");
    const credit = (await post("/api/funding-sources", { name: "Claude API credit", kind: "api_credit", provider: "anthropic", monthlyGrantUsd: 200, cycleAnchor: new Date(Date.now() - 86_400_000).toISOString() })).json();

    await post("/api/budget-policies", { scopeKind: "company", scopeId: appCo, fundingSourceId: credit.id, windowKind: "billing_cycle", limitUsd: 60, onLimit: "ask" });
    await post("/api/budget-policies", { scopeKind: "company", scopeId: homelab, windowKind: "lifetime", limitUsd: 5, onLimit: "pause" });

    // App Co's own work.
    await post("/api/cost-events", { fundingSourceId: credit.id, companyId: appCo, costUsd: 50 });
    // Homelab Co deploys for App Co under an engagement: charged back to App Co.
    await post("/api/cost-events", { fundingSourceId: credit.id, companyId: homelab, chargedCompanyId: appCo, costUsd: 5.2 });
    // Homelab Co's own work.
    await post("/api/cost-events", { fundingSourceId: credit.id, companyId: homelab, costUsd: 6 });

    const budgets = (await get("/api/budgets")).json() as Array<{ policy: { scopeId: string }; status: { usedMicros: number; state: string; action: string | null } }>;
    const app = budgets.find((b) => b.policy.scopeId === appCo)!;
    const lab = budgets.find((b) => b.policy.scopeId === homelab)!;
    expect(app.status).toMatchObject({ usedMicros: 55_200_000, state: "warning", action: null });
    expect(lab.status).toMatchObject({ usedMicros: 6_000_000, state: "exceeded", action: "pause" });
  });
});

describe("funding source provider and kind", () => {
  it("accepts API kinds for Bedrock, Foundry and gateways, and refuses a subscription on them", async () => {
    const ok = await post("/api/funding-sources", { name: "Bedrock", kind: "api_payg", provider: "bedrock" });
    expect(ok.statusCode).toBe(201);
    expect((await post("/api/funding-sources", { name: "Sub on Bedrock", kind: "subscription", provider: "bedrock" })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await post("/api/funding-sources", { name: "Max", kind: "subscription", provider: "openai" })).statusCode).toBe(201);
  });

  it("accepts OpenRouter credits and an Ollama Cloud plan, and refuses an OpenRouter subscription", async () => {
    expect((await post("/api/funding-sources", { name: "OpenRouter", kind: "api_payg", provider: "openrouter" })).statusCode).toBe(201);
    expect((await post("/api/funding-sources", { name: "Ollama Cloud", kind: "subscription", provider: "ollama" })).statusCode).toBe(201);
    expect((await post("/api/funding-sources", { name: "Sub on OpenRouter", kind: "subscription", provider: "openrouter" })).statusCode).toBeGreaterThanOrEqual(400);
  });

  it("accepts the Synthetic standard plan as a subscription, carrying on past its allowance by default (BOS-3424)", async () => {
    const res = await post("/api/funding-sources", { name: "Synthetic", kind: "subscription", provider: "synthetic" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ kind: "subscription", provider: "synthetic", quotaOverage: "urgent" });
  });

  it("leaves other plans on pause by default, and honours a chosen extra-usage setting", async () => {
    expect((await post("/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json()).toMatchObject({ quotaOverage: "pause" });
    expect((await post("/api/funding-sources", { name: "Synthetic pause", kind: "subscription", provider: "synthetic", quotaOverage: "pause" })).json()).toMatchObject({ quotaOverage: "pause" });
  });
});

describe("editing and deleting funding sources", () => {
  const send = (method: "PATCH" | "DELETE", url: string, payload?: object) => t.app.inject({ method, url, headers: { cookie }, payload });
  const source = async (name = "Router", provider = "openai") => (await post("/api/funding-sources", { name, kind: "api_payg", provider })).json();
  const missing = "00000000-0000-4000-8000-000000000000";

  it("changes the provider, checks the kind/provider pair on the merged values, and rejects bad names", async () => {
    const s = await source();
    const ok = await send("PATCH", `/api/funding-sources/${s.id}`, { provider: "openrouter" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ id: s.id, name: "Router", kind: "api_payg", provider: "openrouter" });

    // Only the kind is sent, but the stored openrouter provider doesn't fit a subscription.
    expect((await send("PATCH", `/api/funding-sources/${s.id}`, { kind: "subscription" })).statusCode).toBe(400);
    expect((await get("/api/funding-sources")).json()[0]).toMatchObject({ kind: "api_payg", provider: "openrouter" });

    await source("Other");
    const dup = await send("PATCH", `/api/funding-sources/${s.id}`, { name: "Other" });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().message).toBe("There's already a funding source called Other.");
    expect((await send("PATCH", `/api/funding-sources/${missing}`, { name: "x" })).statusCode).toBe(404);
  });

  it("refuses to delete a source with spend, keeping its history", async () => {
    const s = await source();
    await post("/api/cost-events", { fundingSourceId: s.id, companyId: await company("Co"), costUsd: 3 });
    const res = await send("DELETE", `/api/funding-sources/${s.id}`);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(/Edit it instead/);
    expect((await get(`/api/funding-sources/${s.id}/status`)).json().totalSpentMicros).toBe(3_000_000);
  });

  it("deletes a source with no history and unlinks its agents", async () => {
    // Make the company before the account, then give the Claude agent a Claude account: BOS-4794 refuses a mismatched pair.
    const co = await company("Co");
    const s = await source("Claude", "anthropic");
    const agent = (await post(`/api/companies/${co}/agents`, { name: "Engineer" })).json();
    const linked = await t.app.inject({ method: "PATCH", url: `/api/agents/${agent.id}`, headers: { cookie }, payload: { fundingSourceId: s.id } });
    expect(linked.statusCode).toBe(200);
    const res = await send("DELETE", `/api/funding-sources/${s.id}`);
    expect(res.json()).toEqual({ agentsUnlinked: 1 });
    expect((await get("/api/funding-sources")).json()).toEqual([]);
    const agents = (await get(`/api/companies/${co}/agents`)).json();
    expect(JSON.stringify(agents)).toContain("Engineer");
    expect(JSON.stringify(agents)).not.toContain(s.id);
    expect((await send("DELETE", `/api/funding-sources/${s.id}`)).statusCode).toBe(404);
  });
});

describe("agents set to a funding source (BOS-3590)", () => {
  it("lists the active agents set to it before any run, with their provider for the row's no-price mark", async () => {
    const co = await company("App Co");
    const s = (await post("/api/funding-sources", { name: "Ollama payg", kind: "api_payg", provider: "ollama" })).json();
    const ada = (await post(`/api/companies/${co}/agents`, { name: "Ada", agentKind: "opencode", fundingSourceId: s.id })).json();
    const bob = (await post(`/api/companies/${co}/agents`, { name: "Bob", agentKind: "opencode", fundingSourceId: s.id })).json();
    const before = (await get(`/api/funding-sources/${s.id}/status`)).json();
    expect(before.assignedAgents).toEqual([
      { id: ada.id, name: "Ada", companyId: co, companyName: "App Co" },
      { id: bob.id, name: "Bob", companyId: co, companyName: "App Co" },
    ]);
    const rows = (await get(`/api/companies/${co}/agents`)).json() as Array<{ name: string; fundingKind: string; fundingProvider: string }>;
    expect(rows.find((r) => r.name === "Ada")).toMatchObject({ fundingKind: "api_payg", fundingProvider: "ollama" });
    // A retired agent is no longer paid from the account, so it leaves the card's list.
    expect((await post(`/api/agents/${bob.id}/retire`, {})).statusCode).toBe(200);
    const after = (await get(`/api/funding-sources/${s.id}/status`)).json();
    expect(after.assignedAgents).toEqual([{ id: ada.id, name: "Ada", companyId: co, companyName: "App Co" }]);
  });
});
