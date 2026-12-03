// BOS-3391: the Funding cards must add up. BOS-3385 found runs counted on two cards at once and nothing checked the
// total. Every run's tokens in the last week must show on exactly one card (the chart and the by-company totals), or
// under "account not recorded" on the card of the agent's own setting, and "Who used it" must add up to the cost rows.
//
// The fixture is two ranked Claude accounts with a switch between them, a run on a provider Boss Man does not price,
// an infinite-mode run, runs from before the account was recorded, and rows that must not count (too old). Runs and
// cost rows have the shapes the live server writes: an agent run's cost row carries its run, company and agent but
// no token counts (the run itself holds those), and an unpriced or infinite-mode run has no cost row at all.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, costEvents, fundingSources, runs } from "../src/db/schema.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const source = async (name: string, kind: string, provider: string) => (await req("POST", "/api/funding-sources", { name, kind, provider })).json() as { id: string };
  const company = async (name: string) => ((await req("POST", "/api/companies", { name })).json() as { company: { id: string } }).company.id;
  // An agent is created on any source the API accepts, then pointed at the account the fixture needs.
  const agent = async (companyId: string, name: string, paidFrom: string | null) => {
    const a = (await req("POST", `/api/companies/${companyId}/agents`, { name })).json() as { id: string };
    await db.update(agents).set({ fundingSourceId: paidFrom }).where(eq(agents.id, a.id));
    return a.id;
  };
  const status = async (id: string) => (await req("GET", `/api/funding-sources/${id}/status?tz=UTC`)).json();
  return { ...built, db, close, req, source, company, agent, status };
}

const total = (n: number[]) => n.reduce((a, b) => a + b, 0);

describe("the Funding cards add up (BOS-3391)", () => {
  it("shows each run's tokens on exactly one card or under 'account not recorded', and Who used it adds up to the cost rows", async () => {
    const c = (ctx = await setup());
    const maxA = await c.source("Claude Max", "subscription", "anthropic");
    const maxB = await c.source("Claude Max 2", "subscription", "anthropic");
    const ollama = await c.source("Ollama Cloud", "subscription", "ollama");
    const synthetic = await c.source("Synthetic", "subscription", "synthetic");
    const credit = await c.source("API credit", "api_credit", "openai");
    // The owner's ordered list of Claude accounts: Max first, Max 2 after it.
    await c.db.update(fundingSources).set({ fallbackRank: 1 }).where(eq(fundingSources.id, maxA.id));
    await c.db.update(fundingSources).set({ fallbackRank: 2 }).where(eq(fundingSources.id, maxB.id));

    const appCo = await c.company("App Co");
    const sideCo = await c.company("Side Co");
    // Every Claude agent is set to Claude Max, as on the owner's server; Side Co's is set to Claude Max 2.
    const eng = await c.agent(appCo, "Engineer", maxA.id);
    const ops = await c.agent(appCo, "Ops", maxA.id);
    const side = await c.agent(sideCo, "Side engineer", maxB.id);
    const local = await c.agent(appCo, "Local model", ollama.id);
    const free = await c.agent(appCo, "Background", synthetic.id);
    const pay = await c.agent(appCo, "Pay as you go", credit.id);

    const hour = 3_600_000;
    const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * hour);
    // tokens: [input, output, cacheRead, cacheWrite] (BOS-3425: the card's figure is all four added up).
    type Tokens = [number, number, number, number];
    type Row = { name: string; co: string; agent: string; on: string | null; tokens: Tokens | null; hoursAgo: number; model?: string; spendMicros?: number; counted: boolean; card: string | "not recorded" | "none" };
    // One line per run: where it ran (`on`), what it used, what it was booked for, and the card it must show on. Every card
    // includes a run whose cache reads dwarf its input+output, which is the case the ticket is about.
    const fixture: Row[] = [
      { name: "on Max", co: appCo, agent: eng, on: maxA.id, tokens: [1000, 100, 900_000, 20_000], hoursAgo: 1, spendMicros: 500_000, counted: true, card: maxA.id },
      { name: "second run on Max", co: appCo, agent: ops, on: maxA.id, tokens: [10, 1, 5_000, 200], hoursAgo: 30, spendMicros: 2_000, counted: true, card: maxA.id },
      // The account switch: set to Max, served by Max 2 once Max reached its hold level.
      { name: "switched to Max 2", co: appCo, agent: eng, on: maxB.id, tokens: [2000, 200, 1_500_000, 30_000], hoursAgo: 2, spendMicros: 900_000, counted: true, card: maxB.id },
      { name: "switched the other way", co: sideCo, agent: side, on: maxA.id, tokens: [3000, 300, 2_000_000, 40_000], hoursAgo: 3, spendMicros: 1_100_000, counted: true, card: maxA.id },
      // From before runs carried an account: only the cost row says which account served it.
      { name: "old run, account only on its cost row", co: appCo, agent: ops, on: null, tokens: [400, 40, 300_000, 5_000], hoursAgo: 50, spendMicros: 300_000, counted: true, card: maxB.id },
      // A provider Boss Man does not price: tokens, no cost row.
      { name: "unpriced run", co: appCo, agent: local, on: ollama.id, tokens: [50, 5, 100_000, 1_000], hoursAgo: 4, counted: true, card: ollama.id },
      // Synthetic's Infinite mode spends no plan credits: tokens, no cost row.
      { name: "infinite-model run", co: appCo, agent: free, on: synthetic.id, tokens: [6000, 600, 400_000, 12_000], hoursAgo: 5, model: "synthetic/infinite:small:vision", counted: true, card: synthetic.id },
      { name: "pay-as-you-go run", co: appCo, agent: pay, on: credit.id, tokens: [70, 7, 50_000, 500], hoursAgo: 6, spendMicros: 40_000, counted: true, card: credit.id },
      // No account on the run and no cost row: told apart on the card of the agent's own setting.
      { name: "old run, no account recorded", co: appCo, agent: ops, on: null, tokens: [700, 70, 250_000, 3_000], hoursAgo: 60, counted: true, card: "not recorded" },
      // Still running: counted as a run, with no tokens yet.
      { name: "running now", co: appCo, agent: eng, on: maxA.id, tokens: null, hoursAgo: 0.5, counted: true, card: maxA.id },
      // Outside the 7 days, so on no card.
      { name: "ten days old", co: appCo, agent: eng, on: maxA.id, tokens: [9999, 9999, 9999, 9999], hoursAgo: 240, spendMicros: 7_000_000, counted: false, card: "none" },
    ];

    const inserted = new Map<string, string>();
    for (const r of fixture) {
      const [run] = await c.db
        .insert(runs)
        .values({ companyId: r.co, agentId: r.agent, fundingSourceId: r.on, model: r.model ?? null, startedAt: at(r.hoursAgo), inputTokens: r.tokens?.[0] ?? null, outputTokens: r.tokens?.[1] ?? null, cachedReadTokens: r.tokens?.[2] ?? null, cachedWriteTokens: r.tokens?.[3] ?? null })
        .returning();
      inserted.set(r.name, run!.id);
      // A priced agent run's cost row: its run, company and agent, no token counts. The account is the one that served it.
      if (r.spendMicros) {
        const bookedTo = r.on ?? maxB.id;
        await c.db.insert(costEvents).values({ fundingSourceId: bookedTo, companyId: r.co, agentId: r.agent, runId: run!.id, costMicros: r.spendMicros, occurredAt: at(r.hoursAgo) });
      }
    }
    // Not covered: a run with no account record whose agent has no "Paid from" either has no card to show on.
    // Boss Man's own calls (no run), with tokens and spend, on the pay-as-you-go card.
    await c.db.insert(costEvents).values({ fundingSourceId: credit.id, companyId: appCo, caller: "wiki_embeddings", model: "embed", inputTokens: 4000, costMicros: 600, occurredAt: at(7) });

    const sources = { [maxA.id]: "Claude Max", [maxB.id]: "Claude Max 2", [ollama.id]: "Ollama Cloud", [synthetic.id]: "Synthetic", [credit.id]: "API credit" };
    const cards = new Map<string, Awaited<ReturnType<typeof c.status>>>();
    for (const id of Object.keys(sources)) cards.set(id, await c.status(id));
    const week = fixture.filter((r) => r.counted);
    type Breakdown = { total: number; input: number; output: number; cacheRead: number; cacheWrite: number };
    const zero = (): Breakdown => ({ total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    const add = (a: Breakdown, b: Breakdown) => ({ total: a.total + b.total, input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite });
    const tokensOf = (r: Row): Breakdown => {
      const t = r.tokens;
      if (!t) return zero();
      return { input: t[0], output: t[1], cacheRead: t[2], cacheWrite: t[3], total: t[0] + t[1] + t[2] + t[3] };
    };
    const fixtureTokens = week.reduce((a, r) => add(a, tokensOf(r)), zero());
    const fixtureRuns = week.length;

    // Each card shows exactly the runs the fixture says it should, with all four token kinds (BOS-3425), in the chart and in
    // the company totals: the cache reads and writes are counted, not just input + output.
    for (const [id, name] of Object.entries(sources)) {
      const card = cards.get(id)!;
      const mine = week.filter((r) => r.card === id);
      const chart = { runs: total(card.daily.map((d: { runs: number }) => d.runs)), tokens: card.daily.map((d: { tokens: Breakdown }) => d.tokens).reduce(add, zero()) };
      expect(chart, `${name}: chart`).toEqual({ runs: mine.length, tokens: mine.reduce((a, r) => add(a, tokensOf(r)), zero()) });
      const byCompany = { runs: total(card.byCompany.map((x: { runs: number }) => x.runs)), tokens: card.byCompany.map((x: { tokens: Breakdown }) => x.tokens).reduce(add, zero()) };
      expect(byCompany, `${name}: by company`).toEqual(chart);
      // The card's total is far above input + output on a cache-heavy run: the whole point of the ticket.
      const plain = chart.tokens.input + chart.tokens.output;
      if (chart.tokens.total > 0) expect(chart.tokens.total, `${name}: total includes cache`).toBeGreaterThanOrEqual(plain);
    }

    // "Account not recorded" holds the run nothing says an account for, on the card of the agent's own setting.
    const unrecorded = week.filter((r) => r.card === "not recorded");
    expect(total([...cards.values()].map((s) => s.notRecorded.runs))).toBe(unrecorded.length);
    expect(cards.get(maxA.id)!.notRecorded).toEqual({ runs: unrecorded.length, tokens: unrecorded.reduce((a, r) => add(a, tokensOf(r)), zero()) });

    // The sum over every card and the "not recorded" line is the whole week's use: no run twice, none missing.
    const sumCards = (pick: (s: ReturnType<typeof cards.get> & object) => number) => total([...cards.values()].map(pick));
    const sumTokens = (pick: (s: ReturnType<typeof cards.get> & object) => Breakdown) => [...cards.values()].map(pick).reduce(add, zero());
    expect(sumCards((s) => total(s.daily.map((d: { runs: number }) => d.runs)) + s.notRecorded.runs), "chart runs").toBe(fixtureRuns);
    expect(sumTokens((s) => s.daily.map((d: { tokens: Breakdown }) => d.tokens).reduce(add, add(zero(), s.notRecorded.tokens))), "chart tokens").toEqual(fixtureTokens);
    expect(sumCards((s) => total(s.byCompany.map((x: { runs: number }) => x.runs)) + s.notRecorded.runs), "by-company runs").toBe(fixtureRuns);
    expect(sumTokens((s) => s.byCompany.map((x: { tokens: Breakdown }) => x.tokens).reduce(add, add(zero(), s.notRecorded.tokens))), "by-company tokens").toEqual(fixtureTokens);

    // "Who used it" takes spend from the cost rows and tokens from the runs (BOS-3425), so each adds up over every card
    // exactly once. Its tokens are the served runs' four kinds (the "not recorded" run is on no account, so not here)
    // plus Boss Man's own wiki-embeddings call's tokens (the only cost row with tokens).
    const costMicros = [...fixture.filter((r) => r.counted && r.spendMicros).map((r) => r.spendMicros!), 600];
    const servedTokens = fixtureTokens; // every counted fixture run is served except the "not recorded" one, removed below
    const unrecordedTokens = unrecorded.reduce((a, r) => add(a, tokensOf(r)), zero());
    const whoTokens = add(add(servedTokens, { ...unrecordedTokens, total: -unrecordedTokens.total, input: -unrecordedTokens.input, output: -unrecordedTokens.output, cacheRead: -unrecordedTokens.cacheRead, cacheWrite: -unrecordedTokens.cacheWrite }), { input: 4000, output: 0, cacheRead: 0, cacheWrite: 0, total: 4000 });
    const who = (s: { whoUsedIt: { totalMicros: number; totalTokens: Breakdown } }) => s.whoUsedIt;
    expect(sumCards((s) => who(s).totalMicros), "Who used it spend").toBe(total(costMicros));
    expect(sumCards((s) => who(s).totalTokens.total), "Who used it tokens").toBe(whoTokens.total);
    // Within one card the splits add up to the card's total: agents + others + Boss Man's own calls.
    for (const [id, name] of Object.entries(sources)) {
      const w = cards.get(id)!.whoUsedIt;
      const calls = total((w.bossCalls ?? []).map((x: { costMicros: number }) => x.costMicros));
      const agentsMicros = total(w.agents.map((x: { costMicros: number }) => x.costMicros)) + (w.agentsOthers?.costMicros ?? 0);
      const projectsMicros = total(w.projects.map((x: { costMicros: number }) => x.costMicros)) + (w.projectsOthers?.costMicros ?? 0);
      expect(agentsMicros + calls, `${name}: agents split`).toBe(w.totalMicros);
      expect(projectsMicros + calls, `${name}: projects split`).toBe(w.totalMicros);
    }
  });
});
