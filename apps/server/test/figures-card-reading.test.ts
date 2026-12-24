// BOS-4579: figures_reading runs a TOTALS_CARDS builder on the company's live data through the card's own service
// builders. Own company's figures only; a shared funding source shows other companies as one "Other companies" part.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { byCompanyBreakdown, fundingTokensBreakdown, planShareBreakdown, spendTableBreakdown, whoUsedItBreakdown, type Breakdown } from "@boss-man/shared";
import { openPglite } from "../src/db/client.js";
import { agents, companies, costEvents, fundingSources, projects, quotaSamples, runs, tickets } from "../src/db/schema.js";
import { figuresCardReading, FiguresReadingError } from "../src/services/figures-card-reading.js";
import { fundingService, usageWindow } from "../src/services/funding.js";
import { figuresReadingProblem } from "../src/services/figures-reading-gate.js";
import { weeklyShares } from "../src/services/plan-share.js";
import { spendReport } from "../src/services/spend-report.js";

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
const tokenText = (n: number) => `${Math.round(n).toLocaleString("en-US")} tokens`;
const dollar = (n: number) => `${n < 0 ? "-" : ""}$${(Math.abs(n) / 1e6).toFixed(2)}`;
const points = (n: number) => `${n / 10}%`;
const readingTail = (b: Breakdown, format: (n: number) => string) => `: ${format(b.sum)} + ${format(b.remainder)} = ${format(b.total)}, leftover ${b.total > 0 ? Math.round((b.remainder / b.total) * 100) : 0}%`;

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
    // Another company's hand-posted cost on the same shared source must not enter our leftover.
    await db().insert(costEvents).values({ companyId: s.otherCo.id, fundingSourceId: s.api.id, costMicros: 9_000_000, occurredAt: AT });

    const line = await figuresCardReading(db(), fundingOf(), s.appCo.id, { card: "funding-who-used-it", source: "Shared API", by: "agents" }, { now: NOW, timeZone: "UTC" });
    expect(figuresReadingProblem(line)).toBeNull();
    expect(line).toContain("$0.50 + $0.25 = $0.75, leftover 33%");
    expect(line).not.toContain("$9.00");
  });

  it("collapses other companies into one Other companies part on by-company", async () => {
    const s = await setup();
    await db().insert(runs).values({ companyId: s.appCo.id, fundingSourceId: s.plan.id, startedAt: AT, inputTokens: 425 });
    await db().insert(runs).values({ companyId: s.otherCo.id, fundingSourceId: s.plan.id, startedAt: AT, inputTokens: 1_000 });
    const f = fundingOf();
    const b = byCompanyBreakdown(await f.byCompany(s.plan.id, NOW, 7, "UTC"), true, await f.whoUsedIt(s.plan.id, NOW, 7, 5, "UTC"));
    const line = await figuresCardReading(db(), f, s.appCo.id, { card: "funding-by-company", source: "Shared plan" }, { now: NOW, timeZone: "UTC" });
    expect(figuresReadingProblem(line)).toBeNull();
    expect(line.endsWith(readingTail(b, tokenText))).toBe(true);
    expect(line).toContain("1,425 tokens + 0 tokens = 1,425 tokens, leftover 0%");
    expect(line).not.toContain("Other Co");
    expect(line).not.toContain("Bella");
    expect(line).not.toContain("1,000 tokens");
  });

  it("reads the weekly by-company card, grouping other companies, and matches the card's builder", async () => {
    const s = await setup();
    const HOUR = 3_600_000;
    await db().insert(quotaSamples).values({
      fundingSourceId: s.plan.id,
      window: "seven_day",
      utilization: 0.4,
      resetsAt: new Date(NOW.getTime() + 48 * HOUR),
      observedAt: new Date(NOW.getTime() - HOUR),
    });
    const [appRun] = await db().insert(runs).values({ companyId: s.appCo.id, agentId: s.ada.id, ticketId: s.ticket.id, fundingSourceId: s.plan.id, startedAt: new Date(NOW.getTime() - 21 * HOUR), endedAt: new Date(NOW.getTime() - 20 * HOUR), inputTokens: 1_000, outputTokens: 1_000 }).returning();
    await db().insert(costEvents).values({ runId: appRun!.id, companyId: s.appCo.id, agentId: s.ada.id, fundingSourceId: s.plan.id, costMicros: 30_000_000, occurredAt: new Date(NOW.getTime() - 20 * HOUR) });
    const [otherRun] = await db().insert(runs).values({ companyId: s.otherCo.id, agentId: s.bella.id, fundingSourceId: s.plan.id, startedAt: new Date(NOW.getTime() - 11 * HOUR), endedAt: new Date(NOW.getTime() - 10 * HOUR), inputTokens: 1_000, outputTokens: 1_000 }).returning();
    await db().insert(costEvents).values({ runId: otherRun!.id, companyId: s.otherCo.id, agentId: s.bella.id, fundingSourceId: s.plan.id, costMicros: 10_000_000, occurredAt: new Date(NOW.getTime() - 10 * HOUR) });

    const w = (await weeklyShares(db(), s.plan, NOW)).find((x) => x.window === "seven_day")!;
    const b = planShareBreakdown(w);
    const line = await figuresCardReading(db(), fundingOf(), s.appCo.id, { card: "funding-week-by-company", source: "Shared plan" }, { now: NOW, timeZone: "UTC" });
    expect(figuresReadingProblem(line)).toBeNull();
    expect(line.endsWith(readingTail(b, points))).toBe(true);
    expect(line).toContain('"Shared plan" by company, weekly reading (seven_day)');
    expect(line).not.toContain("Other Co");
    expect(line).not.toContain("Bella");
  });

  it("replaces a source name that holds another company's name, and still accepts its id", async () => {
    const s = await setup();
    const [wizard] = await db().insert(fundingSources).values({ name: "Other Co Claude", kind: "subscription", provider: "anthropic" }).returning();
    await db().insert(runs).values({ companyId: s.appCo.id, agentId: s.ada.id, ticketId: s.ticket.id, fundingSourceId: wizard!.id, startedAt: AT, inputTokens: 100 });
    const f = fundingOf();
    const line = await figuresCardReading(db(), f, s.appCo.id, { card: "funding-tokens" }, { now: NOW, timeZone: "UTC" });
    expect(line).not.toContain("Other Co");
    expect(line).toContain(`Funding source ${wizard!.id}`);
    expect(line).toContain("100 tokens + 0 tokens = 100 tokens");
    const byId = await figuresCardReading(db(), f, s.appCo.id, { card: "funding-tokens", source: wizard!.id }, { now: NOW, timeZone: "UTC" });
    expect(byId).toBe(line);

    await db().insert(runs).values({ companyId: s.appCo.id, fundingSourceId: s.plan.id, startedAt: AT, inputTokens: 10 });
    const err = await figuresCardReading(db(), f, s.appCo.id, { card: "funding-tokens" }, { now: NOW, timeZone: "UTC" }).catch((e) => e);
    expect(err).toBeInstanceOf(FiguresReadingError);
    expect(err.message).toContain("Name the funding source");
    expect(err.message).toContain(`Funding source ${wizard!.id}`);
    expect(err.message).not.toContain("Other Co");
  });

  it("reads the Spend page table for the caller company", async () => {
    const s = await setup();
    await db().insert(costEvents).values({ companyId: s.appCo.id, agentId: s.ada.id, projectId: s.project.id, fundingSourceId: s.api.id, costMicros: 400_000, occurredAt: AT });
    await db().insert(costEvents).values({ companyId: s.appCo.id, agentId: s.ada.id, projectId: s.project.id, fundingSourceId: s.api.id, costMicros: 100_000, occurredAt: AT });
    await db().insert(costEvents).values({ companyId: s.otherCo.id, agentId: s.bella.id, fundingSourceId: s.api.id, costMicros: 9_000_000, occurredAt: AT });
    const report = await spendReport(db(), s.appCo.id, { days: 7, timeZone: "UTC", now: NOW });
    const b = spendTableBreakdown([{ key: s.ada.id, name: "Ada", micros: report.totalMicros }], report.totalMicros);
    const line = await figuresCardReading(db(), fundingOf(), s.appCo.id, { card: "spend-page", by: "agent", days: 7 }, { now: NOW, timeZone: "UTC" });
    expect(figuresReadingProblem(line)).toBeNull();
    expect(line).toContain("Spend page by agent, last 7 days");
    expect(line.endsWith(readingTail(b, dollar))).toBe(true);
    expect(line).toContain("$0.50 + $0.00 = $0.50, leftover 0%");
    expect(line).not.toContain("Bella");
    expect(line).not.toContain("$9.00");
  });

  it("matches each Funding card's own service and builder on the same data, scoped to the caller company", async () => {
    const s = await setup();
    await db().update(agents).set({ fundingSourceId: s.plan.id }).where(eq(agents.id, s.ada.id));
    await db().update(agents).set({ fundingSourceId: s.plan.id }).where(eq(agents.id, s.bella.id));
    await db().insert(runs).values({ companyId: s.appCo.id, agentId: s.ada.id, ticketId: s.ticket.id, fundingSourceId: s.plan.id, startedAt: AT, inputTokens: 100, outputTokens: 20, cachedReadTokens: 300, cachedWriteTokens: 5 });
    await db().insert(runs).values({ companyId: s.otherCo.id, agentId: s.bella.id, fundingSourceId: s.plan.id, startedAt: AT, inputTokens: 900, outputTokens: 100 });
    await db().insert(runs).values({ companyId: s.appCo.id, agentId: s.ada.id, fundingSourceId: null, startedAt: AT, inputTokens: 50 });
    await db().insert(runs).values({ companyId: s.otherCo.id, agentId: s.bella.id, fundingSourceId: null, startedAt: AT, inputTokens: 70 });
    const f = fundingOf();
    const tokensB = fundingTokensBreakdown(
      await f.daily(s.plan.id, NOW, "UTC", 7, s.appCo.id),
      await f.notRecorded(s.plan.id, usageWindow(NOW, "UTC", 7).start, NOW, s.appCo.id),
    );
    const tokensLine = await figuresCardReading(db(), f, s.appCo.id, { card: "funding-tokens", source: "Shared plan" }, { now: NOW, timeZone: "UTC" });
    expect(tokensLine.endsWith(readingTail(tokensB, tokenText))).toBe(true);
    expect(tokensLine).toContain("425 tokens + 0 tokens = 425 tokens, leftover 0%");
    const byCompanyB = byCompanyBreakdown(await f.byCompany(s.plan.id, NOW, 7, "UTC"), true, await f.whoUsedIt(s.plan.id, NOW, 7, 5, "UTC"));
    const byCompanyLine = await figuresCardReading(db(), f, s.appCo.id, { card: "funding-by-company", source: "Shared plan" }, { now: NOW, timeZone: "UTC" });
    expect(byCompanyLine.endsWith(readingTail(byCompanyB, tokenText))).toBe(true);
    const whoB = whoUsedItBreakdown(await f.whoUsedIt(s.plan.id, NOW, 7, 5, "UTC", s.appCo.id), "agents");
    const whoLine = await figuresCardReading(db(), f, s.appCo.id, { card: "funding-who-used-it", source: "Shared plan", by: "agents" }, { now: NOW, timeZone: "UTC" });
    expect(whoLine.endsWith(readingTail(whoB, tokenText))).toBe(true);
    const [run] = await db().insert(runs).values({ companyId: s.appCo.id, agentId: s.ada.id, ticketId: s.ticket.id, fundingSourceId: s.api.id, startedAt: AT, inputTokens: 100 }).returning();
    await db().insert(costEvents).values({ runId: run!.id, companyId: s.appCo.id, agentId: s.ada.id, fundingSourceId: s.api.id, costMicros: 500_000, occurredAt: AT });
    await db().insert(costEvents).values({ companyId: s.appCo.id, fundingSourceId: s.api.id, costMicros: 250_000, occurredAt: AT });
    await db().insert(costEvents).values({ companyId: s.otherCo.id, fundingSourceId: s.api.id, costMicros: 9_000_000, occurredAt: AT });
    const apiB = whoUsedItBreakdown(await f.whoUsedIt(s.api.id, NOW, 7, 5, "UTC", s.appCo.id), "agents");
    expect(apiB.remainder).toBe(250_000);
    const apiLine = await figuresCardReading(db(), f, s.appCo.id, { card: "funding-who-used-it", source: "Shared API", by: "agents" }, { now: NOW, timeZone: "UTC" });
    expect(apiLine.endsWith(readingTail(apiB, dollar))).toBe(true);
    expect(apiLine).toContain("$0.50 + $0.25 = $0.75, leftover 33%");
  });

  it("asks which source when there is more than one, and refuses bad card options", async () => {
    const s = await setup();
    await db().insert(runs).values({ companyId: s.appCo.id, fundingSourceId: s.plan.id, startedAt: AT, inputTokens: 10 });
    await db().insert(runs).values({ companyId: s.appCo.id, fundingSourceId: s.api.id, startedAt: AT, inputTokens: 10 });
    await expect(figuresCardReading(db(), fundingOf(), s.appCo.id, { card: "funding-tokens" }, { now: NOW, timeZone: "UTC" })).rejects.toThrow(/Shared plan/);
    await expect(figuresCardReading(db(), fundingOf(), s.appCo.id, { card: "funding-tokens", source: "Nope" }, { now: NOW, timeZone: "UTC" })).rejects.toBeInstanceOf(FiguresReadingError);
    await expect(figuresCardReading(db(), fundingOf(), s.appCo.id, { card: "funding-tokens", source: "Shared plan", by: "agents" }, { now: NOW, timeZone: "UTC" })).rejects.toThrow(/by applies only/);
    await expect(figuresCardReading(db(), fundingOf(), s.appCo.id, { card: "spend-page", source: "Shared plan" }, { now: NOW, timeZone: "UTC" })).rejects.toThrow(/source applies only/);
  });
});
