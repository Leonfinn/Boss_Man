// BOS-3609: runs booked to a funding source that can't serve their model (a kimi run on a Claude Max card) are
// moved to the source that did serve them, so they leave the wrong card and count on the right one. The repair is
// generic (no provider or account name written here): it uses the same "does this source serve this model" rule as
// the Agents page, and reports before/after counts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agents, costEvents, runs } from "../src/db/schema.js";
import { makeApp, signIn, type TestApp } from "./helpers.js";
import { bestServingSource, findMisBookedRuns, repairRunSources, repairRunSourcesOnce } from "../src/services/run-source-repair.js";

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

async function company(name: string): Promise<{ id: string; ceo: string }> {
  const body = (await post("/api/companies", { name })).json() as { company: { id: string }; ceo: { id: string } };
  return { id: body.company.id, ceo: body.ceo.id };
}

describe("bestServingSource (BOS-3609)", () => {
  const claude = { id: "1", name: "Claude Max", kind: "subscription", provider: "anthropic", fallbackRank: 1 };
  const ollama = { id: "2", name: "Ollama", kind: "subscription", provider: "ollama", fallbackRank: null };
  const openai = { id: "3", name: "OpenAI", kind: "api_credit", provider: "openai", fallbackRank: null };

  it("never answers a Claude subscription for a non-Claude model", () => {
    const best = bestServingSource("opencode", "ollama-cloud/kimi-k3.1-pro", [claude, ollama, openai]);
    expect(best?.id).toBe(ollama.id);
  });

  it("keeps a Claude model on the Claude account", () => {
    const best = bestServingSource("claude", "claude-sonnet-4-5", [claude, ollama, openai]);
    expect(best?.id).toBe(claude.id);
  });

  it("returns null when no source serves the model", () => {
    expect(bestServingSource("opencode", "ollama-cloud/kimi-k3.1-pro", [claude, openai])).toBeNull();
  });
});

describe("repairRunSources (BOS-3609): a kimi run leaves the Claude card and counts on Ollama", () => {
  it("moves the run's own source and its cost rows, and reports before/after counts", async () => {
    const { id: appCo, ceo } = await company("App Co");
    const max = (await (await post("/api/funding-sources", { name: "Claude Max 1", kind: "subscription", provider: "anthropic", fallbackRank: 1 })).json()) as { id: string };
    const ollama = (await (await post("/api/funding-sources", { name: "Ollama Cloud", kind: "subscription", provider: "ollama" })).json()) as { id: string };
    await post("/api/funding-sources", { name: "Claude Max 2", kind: "subscription", provider: "anthropic", fallbackRank: 2 });
    // The agent is set to Claude Max 1 today, so the run's own Claude Max 1 booking was the agent's own setting.
    await t.db.update(agents).set({ fundingSourceId: max.id }).where(eq(agents.id, ceo));
    // A kimi run recorded on the Claude Max card, with a cost row booked there too (the rows the owner saw).
    const [run] = await t.db
      .insert(runs)
      .values({ companyId: appCo, agentId: ceo, model: "ollama-cloud/kimi-k3.1-pro", fundingSourceId: max.id, startedAt: new Date(Date.now() - 3_600_000), inputTokens: 9000, outputTokens: 4000 })
      .returning();
    await t.db.insert(costEvents).values({ companyId: appCo, runId: run!.id, fundingSourceId: max.id, model: "ollama-cloud/kimi-k3.1-pro", costMicros: 1_000 });
    // A Claude run on the same card is correct and must stay put.
    const [claudeRun] = await t.db
      .insert(runs)
      .values({ companyId: appCo, agentId: ceo, model: "claude-sonnet-4-5", fundingSourceId: max.id, startedAt: new Date(Date.now() - 3_600_000), inputTokens: 1000, outputTokens: 500 })
      .returning();

    // A dry run never writes: it lists the rows and the before/after counts it would reach.
    const dry = await repairRunSources(t.db);
    expect(dry.moved.map((m) => m.runId)).toEqual([run!.id]);
    expect((await t.db.select().from(runs).where(eq(runs.id, run!.id)))[0]!.fundingSourceId).toBe(max.id);

    const applied = await repairRunSources(t.db, { apply: true });
    expect(applied.moved.map((m) => m.runId)).toEqual([run!.id]);
    expect(applied.moved[0]).toMatchObject({ model: "ollama-cloud/kimi-k3.1-pro", fromSource: "Claude Max 1", toSource: "Ollama Cloud" });
    // The report says why the run was on the Claude card: the agent's own "Paid from" (the CEO is set to Max 1).
    expect(applied.moved[0]!.why).toMatch(/agent's own "Paid from"/);
    // Before: two runs on the Claude card; after: one there, one on Ollama.
    expect(applied.before["Claude Max 1"]).toBe(2);
    expect(applied.after["Claude Max 1"]).toBe(1);
    expect(applied.after["Ollama Cloud"]).toBe(1);
    // The kimi run's own source and its cost row now point at Ollama; the Claude run is untouched.
    expect((await t.db.select().from(runs).where(eq(runs.id, run!.id)))[0]!.fundingSourceId).toBe(ollama.id);
    expect((await t.db.select().from(costEvents).where(eq(costEvents.runId, run!.id)))[0]!.fundingSourceId).toBe(ollama.id);
    expect((await t.db.select().from(runs).where(eq(runs.id, claudeRun!.id)))[0]!.fundingSourceId).toBe(max.id);
  });

  it("counts on the Ollama card through the Funding status, not just in the table", async () => {
    const { id: appCo, ceo } = await company("App Co");
    const max = (await (await post("/api/funding-sources", { name: "Claude Max 1", kind: "subscription", provider: "anthropic" })).json()) as { id: string };
    const ollama = (await (await post("/api/funding-sources", { name: "Ollama Cloud", kind: "subscription", provider: "ollama" })).json()) as { id: string };
    const [run] = await t.db
      .insert(runs)
      .values({ companyId: appCo, agentId: ceo, model: "ollama-cloud/kimi-k3.1-pro", fundingSourceId: max.id, startedAt: new Date(), inputTokens: 9000, outputTokens: 4000, costCheck: "skipped:no_list_price" })
      .returning();
    await t.db.insert(costEvents).values({ companyId: appCo, runId: run!.id, fundingSourceId: max.id, model: "ollama-cloud/kimi-k3.1-pro", costMicros: 0 });
    // The Claude card lists it as unpriced before the repair.
    const beforeMax = ((await t.app.inject({ method: "GET", url: `/api/funding-sources/${max.id}/status`, headers: { cookie } })).json() as { unpricedRuns: { runs: number } });
    expect(beforeMax.unpricedRuns.runs).toBe(1);
    await repairRunSources(t.db, { apply: true });
    const afterMax = ((await t.app.inject({ method: "GET", url: `/api/funding-sources/${max.id}/status`, headers: { cookie } })).json() as { unpricedRuns: { runs: number } });
    const afterOllama = ((await t.app.inject({ method: "GET", url: `/api/funding-sources/${ollama.id}/status`, headers: { cookie } })).json() as { unpricedRuns: { runs: number } });
    expect(afterMax.unpricedRuns.runs).toBe(0);
    expect(afterOllama.unpricedRuns.runs).toBe(1);
  });

  it("says a run was moved to another Claude account by the ordered switch, not the agent's own setting", async () => {
    const { id: appCo, ceo } = await company("App Co");
    const max1 = (await (await post("/api/funding-sources", { name: "Claude Max 1", kind: "subscription", provider: "anthropic", fallbackRank: 1 })).json()) as { id: string };
    // A second ranked Claude account needs its own login token (BOS-383).
    const sec = (await (await post("/api/secrets", { name: "Max two login", kind: "claude_oauth_token", value: "sk-ant-oat01-abcdefghijklmnop" })).json() as { secret: { id: string } }).secret.id;
    const max2 = (await (await post("/api/funding-sources", { name: "Claude Max 2", kind: "subscription", provider: "anthropic", fallbackRank: 2, secretId: sec })).json()) as { id: string };
    await post("/api/funding-sources", { name: "Ollama Cloud", kind: "subscription", provider: "ollama" });
    // The agent is set to Max 1, but the run was booked to Max 2: the switch moved it, and kimi never fit either.
    await t.db.update(agents).set({ fundingSourceId: max1.id }).where(eq(agents.id, ceo));
    const [run] = await t.db
      .insert(runs)
      .values({ companyId: appCo, agentId: ceo, model: "ollama-cloud/kimi-k3.1-pro", fundingSourceId: max2.id, startedAt: new Date() })
      .returning();
    const found = await findMisBookedRuns(t.db);
    expect(found.rows[0]!.why).toMatch(/Claude-account switch.*Claude Max 1 to Claude Max 2/);
  });

  it("leaves a run alone, and reports it, when no source serves the model", async () => {
    const { id: appCo, ceo } = await company("App Co");
    const max = (await (await post("/api/funding-sources", { name: "Claude Max 1", kind: "subscription", provider: "anthropic" })).json()) as { id: string };
    const [run] = await t.db
      .insert(runs)
      .values({ companyId: appCo, agentId: ceo, model: "ollama-cloud/kimi-k3.1-pro", fundingSourceId: max.id, startedAt: new Date() })
      .returning();
    const found = await findMisBookedRuns(t.db);
    expect(found.rows).toEqual([]);
    expect(found.stranded.map((s) => s.runId)).toEqual([run!.id]);
    await repairRunSources(t.db, { apply: true });
    expect((await t.db.select().from(runs).where(eq(runs.id, run!.id)))[0]!.fundingSourceId).toBe(max.id);
  });

  it("raises one owner note when a run is left with no source that serves its model", async () => {
    const { id: appCo, ceo } = await company("App Co");
    const max = (await (await post("/api/funding-sources", { name: "Claude Max 1", kind: "subscription", provider: "anthropic" })).json()) as { id: string };
    await t.db
      .insert(runs)
      .values({ companyId: appCo, agentId: ceo, model: "ollama-cloud/kimi-k3.1-pro", fundingSourceId: max.id, startedAt: new Date() })
      .returning();
    const raised: Record<string, unknown>[] = [];
    await repairRunSourcesOnce(t.db, () => {}, async (input) => {
      raised.push(input);
    });
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ companyId: appCo, kind: "no_serving_source" });
    expect(String(raised[0]!.question)).toContain("ollama-cloud/kimi-k3.1-pro");
  });

  it("does not raise a note when every mis-booked run can be moved", async () => {
    const { id: appCo, ceo } = await company("App Co");
    const max = (await (await post("/api/funding-sources", { name: "Claude Max 1", kind: "subscription", provider: "anthropic" })).json()) as { id: string };
    await post("/api/funding-sources", { name: "Ollama Cloud", kind: "subscription", provider: "ollama" });
    await t.db
      .insert(runs)
      .values({ companyId: appCo, agentId: ceo, model: "ollama-cloud/kimi-k3.1-pro", fundingSourceId: max.id, startedAt: new Date() })
      .returning();
    const raised: Record<string, unknown>[] = [];
    const result = await repairRunSourcesOnce(t.db, () => {}, async (input) => {
      raised.push(input);
    });
    expect(result.moved).toBe(1);
    expect(raised).toHaveLength(0);
  });

  it("read-only route previews the mis-booked runs before the repair runs, then answers with the applied report", async () => {
    const { id: appCo, ceo } = await company("App Co");
    const max = (await (await post("/api/funding-sources", { name: "Claude Max 1", kind: "subscription", provider: "anthropic" })).json()) as { id: string };
    const ollama = (await (await post("/api/funding-sources", { name: "Ollama Cloud", kind: "subscription", provider: "ollama" })).json()) as { id: string };
    await t.db.update(agents).set({ fundingSourceId: max.id }).where(eq(agents.id, ceo));
    await t.db
      .insert(runs)
      .values({ companyId: appCo, agentId: ceo, model: "ollama-cloud/kimi-k3.1-pro", fundingSourceId: max.id, startedAt: new Date() })
      .returning();
    const preview = (await t.app.inject({ method: "GET", url: "/api/run-source-repair", headers: { cookie } })).json() as { applied: boolean; preview: boolean; moved: number; runs: { model: string; fromSource: string; toSource: string }[]; before: Record<string, number> };
    expect(preview.applied).toBe(false);
    expect(preview.preview).toBe(true);
    expect(preview.moved).toBe(1);
    expect(preview.runs[0]).toMatchObject({ model: "ollama-cloud/kimi-k3.1-pro", fromSource: "Claude Max 1", toSource: "Ollama Cloud" });
    expect(preview.before["Claude Max 1"]).toBe(1);
    // It writes nothing: the run is still on the Claude card.
    expect((await t.db.select().from(runs))[0]!.fundingSourceId).toBe(max.id);
    await repairRunSourcesOnce(t.db, () => {});
    const applied = (await t.app.inject({ method: "GET", url: "/api/run-source-repair", headers: { cookie } })).json() as { applied: boolean; moved: number; after: Record<string, number> };
    expect(applied.applied).toBe(true);
    expect(applied.moved).toBe(1);
    expect(applied.after["Ollama Cloud"]).toBe(1);
    expect(applied.after["Claude Max 1"]).toBe(0);
  });
});
