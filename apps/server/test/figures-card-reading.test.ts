// BOS-4579: figures_reading runs a TOTALS_CARDS builder on the company's live data through the card's own service
// builders. Own company's figures only; a shared funding source shows other companies as one "Other companies" part.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { agents, companies, costEvents, fundingSources, projects, runs, tickets } from "../src/db/schema.js";
import { figuresCardReading, FiguresReadingError } from "../src/services/figures-card-reading.js";
import { fundingService } from "../src/services/funding.js";
import { figuresReadingProblem } from "../src/services/figures-reading-gate.js";

let ctx: Awaited<ReturnType<typeof openPglite>> | undefined;
beforeEach(async () => {
  ctx = await openPglite();
});
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});
const db = () => ctx!.db;

const NOW = new Date("2026-11-21T12:00:00Z");
const AT = new Date("2026-11-20T10:00:00Z");

async function setup() {
  const [appCo] = await db().insert(companies).values({ name: "App Co" }).returning();
  const [otherCo] = await db().insert(companies).values({ name: "Other Co" }).returning();
  const [project] = await db().insert(projects).values({ companyId: appCo!.id, name: "Site" }).returning();
  const [ticket] = await db().insert(tickets).values({ companyId: appCo!.id, projectId: project!.id, title: "Work" }).returning();
  const [ada] = await db().insert(agents).values({ companyId: appCo!.id, name: "Ada", role: "worker", agentKind: "claude" }).returning();
  const [bella] = await db().insert(agents).values({ companyId: otherCo!.id, name: "Bella", role: "worker", agentKind: "claude" }).returning();
  const [plan] = await db().insert(fundingSources).values({ name: "Shared plan", kind: "subscription", provider: "anthropic" }).returning();
  const [api] = await db().insert(fundingSources).values({ name: "Shared API", kind: "api_payg", provider: "ollama" }).returning();
  const [shared] = await db().insert(fundingSources).values({ name: "Second plan", kind: "subscription", provider: "anthropic" }).returning();
  return { appCo: appCo!, otherCo: otherCo!, project: project!, ticket: ticket!, ada: ada!, bella: bella!, plan: plan!, api: api!, shared: shared! };
}

const fundingOf = () => fundingService(db());

describe("figuresCardReading", () => {
  it("reads Funding tokens and who-used-it for the caller company only", async () => {
    const s = await setup();
    await db().insert(runs).values({ companyId: s.appCo.id, agentId: s.ada.id, ticketId: s.ticket.id, fundingSourceId: s.plan.id, startedAt: AT, inputTokens: 100, outputTokens: 20, cachedReadTokens: 300, cachedWriteTokens: 5 });
    await db().insert(runs).values({ companyId: s.otherCo.id, agentId: s.bella.id, fundingSourceId: s.plan.id, startedAt: AT, inputTokens: 900, outputTokens: 100 });

    const tokensLine = await figuresCardReading(db(), fundingOf(), s.appCo.id, { card: "funding-tokens", source: "Shared plan" }, { now: NOW, timeZone: "UTC" });
    expect(figuresReadingProblem(tokensLine)).toBeNull();
    expect(tokensLine).toContain("live server, not the branch");
    expect(tokensLine).toContain("425 tokens + 0 tokens = 425 tokens, leftover 0%");
    expect(tokensLine).not.toContain("Bella");

    const whoLine = await figuresCardReading(db(), fundingOf(), s.appCo.id, { card: "funding-who-used-it", source: s.plan.id, by: "agents" }, { now: NOW, timeZone: "UTC" });
    expect(figuresReadingProblem(whoLine)).toBeNull();
    expect(whoLine).toContain("425 tokens + 0 tokens = 425 tokens, leftover 0%");
    expect(whoLine).not.toContain("Bella");

    const otherLine = await figuresCardReading(db(), fundingOf(), s.otherCo.id, { card: "funding-who-used-it", source: "Shared plan" }, { now: NOW, timeZone: "UTC" });
    expect(otherLine).toContain("1,000 tokens + 0 tokens = 1,000 tokens, leftover 0%");
  });

  it("shows the leftover on who-used-it when a cost row has no run", async () => {
    const s = await setup();
    const [run] = await db().insert(runs).values({ companyId: s.appCo.id, agentId: s.ada.id, ticketId: s.ticket.id, fundingSourceId: s.api.id, startedAt: AT, inputTokens: 100 }).returning();
    await db().insert(costEvents).values({ runId: run!.id, companyId: s.appCo.id, agentId: s.ada.id, fundingSourceId: s.api.id, costMicros: 500_000, occurredAt: AT });
    await db().insert(costEvents).values({ companyId: s.appCo.id, fundingSourceId: s.api.id, costMicros: 250_000, occurredAt: AT });
    await db().insert(costEvents).values({ companyId: s.otherCo.id, fundingSourceId: s.api.id, costMicros: 9_000_000, occurredAt: AT });

    const line = await figuresCardReading(db(), fundingOf(), s.appCo.id, { card: "funding-who-used-it", source: "Shared API", by: "agents" }, { now: NOW, timeZone: "UTC" });
    expect(figuresReadingProblem(line)).toBeNull();
    expect(line).toContain("$0.50 + $0.25 = $0.75, leftover 33%");
  });

  it("collapses other companies into one Other companies part on by-company", async () => {
    const s = await setup();
    await db().insert(runs).values({ companyId: s.appCo.id, fundingSourceId: s.plan.id, startedAt: AT, inputTokens: 425 });
    await db().insert(runs).values({ companyId: s.otherCo.id, fundingSourceId: s.plan.id, startedAt: AT, inputTokens: 1_000 });
    const line = await figuresCardReading(db(), fundingOf(), s.appCo.id, { card: "funding-by-company", source: "Shared plan" }, { now: NOW, timeZone: "UTC" });
    expect(figuresReadingProblem(line)).toBeNull();
    expect(line).toContain("1,425 tokens + 0 tokens = 1,425 tokens, leftover 0%");
    expect(line).not.toContain("Other Co");
  });

  it("reads the Spend page table for the caller company", async () => {
    const s = await setup();
    await db().insert(costEvents).values({ companyId: s.appCo.id, agentId: s.ada.id, projectId: s.project.id, fundingSourceId: s.api.id, costMicros: 400_000, occurredAt: AT });
    await db().insert(costEvents).values({ companyId: s.appCo.id, agentId: s.ada.id, projectId: s.project.id, fundingSourceId: s.api.id, costMicros: 100_000, occurredAt: AT });
    await db().insert(costEvents).values({ companyId: s.otherCo.id, agentId: s.bella.id, fundingSourceId: s.api.id, costMicros: 9_000_000, occurredAt: AT });
    const line = await figuresCardReading(db(), fundingOf(), s.appCo.id, { card: "spend-page", by: "agent", days: 7 }, { now: NOW, timeZone: "UTC" });
    expect(figuresReadingProblem(line)).toBeNull();
    expect(line).toContain("Spend page by agent, last 7 days");
    expect(line).toContain("$0.50 + $0.00 = $0.50, leftover 0%");
  });

  it("asks which source when there is more than one, and refuses bad card options", async () => {
    const s = await setup();
    await expect(figuresCardReading(db(), fundingOf(), s.appCo.id, { card: "funding-tokens" }, { now: NOW, timeZone: "UTC" })).rejects.toThrow(/Shared plan/);
    await expect(figuresCardReading(db(), fundingOf(), s.appCo.id, { card: "funding-tokens", source: "Nope" }, { now: NOW, timeZone: "UTC" })).rejects.toBeInstanceOf(FiguresReadingError);
    await expect(figuresCardReading(db(), fundingOf(), s.appCo.id, { card: "funding-tokens", source: "Shared plan", by: "agents" }, { now: NOW, timeZone: "UTC" })).rejects.toThrow(/by applies only/);
    await expect(figuresCardReading(db(), fundingOf(), s.appCo.id, { card: "spend-page", source: "Shared plan" }, { now: NOW, timeZone: "UTC" })).rejects.toThrow(/source applies only/);
  });
});
