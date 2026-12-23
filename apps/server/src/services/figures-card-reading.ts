// BOS-4579: a read-only reading of a figures card on the server's live data, through the card's own TOTALS_CARDS builder
// (BOS-3472), so the move to review can be given "parts + leftover = total, leftover N%" without a screenshot from the
// owner. Own company's figures only: the Funding splits are scoped to the caller's company, and "by company" collapses
// every other company into one "Other companies" part (never a name or figure of its own).
import { and, count, eq, gte, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { bossCallerLabel, byCompanyBreakdown, dateIn, fundingTokensBreakdown, spendTableBreakdown, TOTALS_CARDS, TOTALS_CARD_SHARED_FILES, timeZoneOr, whoUsedItBreakdown, type Breakdown, type TokenKinds, type WhoUsedItInput } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, costEvents, engagements, projects, runs, tickets } from "../db/schema.js";
import type { fundingService } from "./funding.js";
import { usageWindow, type TokenBreakdown } from "./funding.js";
import { notRecorded, servedBy } from "./served-account.js";
import { spendReport, SPEND_REPORT_PERIODS, type SpendReportRow } from "./spend-report.js";

export const FIGURES_READING_CARDS = ["funding-tokens", "funding-by-company", "funding-who-used-it", "spend-page"] as const;
export type FiguresReadingCard = (typeof FIGURES_READING_CARDS)[number];

export class FiguresReadingError extends Error {}

export type FiguresReadingDeps = Pick<ReturnType<typeof fundingService>, "list" | "byCompany" | "whoUsedIt">;

export type FiguresReadingInput = {
  card: FiguresReadingCard;
  /** A funding source's name or id; optional when the server has one source. */
  source?: string;
  /** funding-who-used-it: agents (default) or projects. spend-page: agent (default), feature or project. */
  by?: string;
  /** spend-page only: 7, 30 (default) or 90. */
  days?: number;
};

/** The files whose branch changes ask for a reading of this card: the card's own files plus the shared breakdown pieces. */
export function figuresReadingFiles(card: FiguresReadingCard): string[] {
  const entry = TOTALS_CARDS.find((c) => c.key === card);
  return [...(entry?.files ?? []), ...TOTALS_CARD_SHARED_FILES];
}

const usd = (micros: number) => `${micros < 0 ? "-" : ""}$${(Math.abs(micros) / 1e6).toFixed(2)}`;
const tokens = (n: number) => `${Math.round(n).toLocaleString("en-US")} tokens`;

function reading(label: string, b: Breakdown, format: (n: number) => string): string {
  const share = b.total > 0 ? Math.round((b.remainder / b.total) * 100) : 0;
  return `${label} (live server, not the branch): ${format(b.sum)} + ${format(b.remainder)} = ${format(b.total)}, leftover ${share}%`;
}

const ZERO_TOKENS = (): TokenBreakdown => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
const makeTokens = (input: number, output: number, cacheRead: number, cacheWrite: number): TokenBreakdown => ({ input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite });
const addTokens = (b: TokenBreakdown, t: TokenBreakdown) => {
  b.input += t.input;
  b.output += t.output;
  b.cacheRead += t.cacheRead;
  b.cacheWrite += t.cacheWrite;
  b.total += t.total;
};
const runTokensExpr = () => ({
  input: sql<number>`coalesce(sum(${runs.inputTokens}), 0)::float8`,
  output: sql<number>`coalesce(sum(${runs.outputTokens}), 0)::float8`,
  cacheRead: sql<number>`coalesce(sum(${runs.cachedReadTokens}), 0)::float8`,
  cacheWrite: sql<number>`coalesce(sum(${runs.cachedWriteTokens}), 0)::float8`,
});
const costTokensExpr = () => ({
  input: sql<number>`coalesce(sum(${costEvents.inputTokens}), 0)::float8`,
  output: sql<number>`coalesce(sum(${costEvents.outputTokens}), 0)::float8`,
  cacheRead: sql<number>`coalesce(sum(${costEvents.cacheReadTokens}), 0)::float8`,
  cacheWrite: sql<number>`coalesce(sum(${costEvents.cacheWriteTokens}), 0)::float8`,
});
type TokensRow = { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null };
const tokensFromRow = (r: TokensRow | undefined): TokenBreakdown => makeTokens(Number(r?.input ?? 0), Number(r?.output ?? 0), Number(r?.cacheRead ?? 0), Number(r?.cacheWrite ?? 0));

/** The source's last-7-day day bars for one company, through the same served-by and charged-company rules as Funding.daily. */
async function companyDaily(db: Db, sourceId: string, companyId: string, now: Date, timeZone: string, days = 7) {
  const { dates, start: since } = usageWindow(now, timeZone, days);
  const rows = await db
    .select({ startedAt: runs.startedAt, input: runs.inputTokens, output: runs.outputTokens, cacheRead: runs.cachedReadTokens, cacheWrite: runs.cachedWriteTokens })
    .from(runs)
    .leftJoin(engagements, eq(engagements.id, runs.engagementId))
    .where(and(gte(runs.startedAt, since), lte(runs.startedAt, now), servedBy(sourceId), sql`coalesce(${engagements.requesterCompanyId}, ${runs.companyId}) = ${companyId}`));
  const byDay = new Map(dates.map((d) => [d, { tokens: ZERO_TOKENS() }]));
  for (const r of rows) {
    const b = byDay.get(dateIn(r.startedAt, timeZone));
    if (b) addTokens(b.tokens, makeTokens(r.input ?? 0, r.output ?? 0, r.cacheRead ?? 0, r.cacheWrite ?? 0));
  }
  return [...byDay.values()];
}

/** Runs no record ties to this account, whose agents pay from it, for one company (the same rule as Funding.notRecorded). */
async function companyNotRecorded(db: Db, sourceId: string, companyId: string, now: Date, timeZone: string, days = 7) {
  const { start: since } = usageWindow(now, timeZone, days);
  const [row] = await db
    .select({ runs: count(), ...runTokensExpr() })
    .from(runs)
    .innerJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(engagements, eq(engagements.id, runs.engagementId))
    .where(and(gte(runs.startedAt, since), lte(runs.startedAt, now), notRecorded(), eq(agents.fundingSourceId, sourceId), sql`coalesce(${engagements.requesterCompanyId}, ${runs.companyId}) = ${companyId}`));
  return { runs: Number(row?.runs ?? 0), tokens: tokensFromRow(row) };
}

/** The source's last-7-day who-used-it split for one company, through the same rules as Funding.whoUsedIt. */
async function companyWhoUsedIt(db: Db, sourceId: string, companyId: string, now: Date, timeZone: string, days = 7, top = 5): Promise<WhoUsedItInput> {
  const since = usageWindow(now, timeZone, days).start;
  const micros = sql<number>`coalesce(sum(${costEvents.costMicros}), 0)::float8`;
  const costWhere = and(
    eq(costEvents.fundingSourceId, sourceId),
    gte(costEvents.occurredAt, since),
    lte(costEvents.occurredAt, now),
    sql`coalesce(${costEvents.chargedCompanyId}, ${costEvents.companyId}) = ${companyId}`,
  );
  const runWhere = and(gte(runs.startedAt, since), lte(runs.startedAt, now), servedBy(sourceId), sql`coalesce(${engagements.requesterCompanyId}, ${runs.companyId}) = ${companyId}`);
  const [spend] = await db.select({ micros }).from(costEvents).where(costWhere);
  const totalMicros = Number(spend?.micros ?? 0);
  const bossRows = await db
    .select({ caller: costEvents.caller, ...costTokensExpr(), micros })
    .from(costEvents)
    .where(and(costWhere, isNotNull(costEvents.caller)))
    .groupBy(costEvents.caller);
  const [runTotals] = await db.select(runTokensExpr()).from(runs).leftJoin(engagements, eq(engagements.id, runs.engagementId)).where(runWhere);
  const totalTokens = bossRows.reduce((acc, r) => (addTokens(acc, tokensFromRow(r)), acc), tokensFromRow(runTotals));
  if (totalTokens.total <= 0 && totalMicros <= 0) return { totalTokens: ZERO_TOKENS(), totalMicros: 0, agents: [], projects: [], bossCalls: [] };
  const runCostWhere = and(costWhere, isNull(costEvents.caller), isNotNull(costEvents.runId));
  const spendByAgent = await db
    .select({ key: costEvents.agentId, micros })
    .from(costEvents)
    .where(runCostWhere)
    .groupBy(costEvents.agentId);
  const chargedProject = sql<string | null>`coalesce(${costEvents.chargedProjectId}, ${costEvents.projectId})`;
  const spendByProject = await db
    .select({ key: chargedProject, micros })
    .from(costEvents)
    .where(runCostWhere)
    .groupBy(chargedProject);
  const agentRows = await db
    .select({ key: runs.agentId, name: agents.name, ...runTokensExpr() })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(engagements, eq(engagements.id, runs.engagementId))
    .where(runWhere)
    .groupBy(runs.agentId, agents.name);
  const runProject = sql<string | null>`coalesce(${engagements.requesterProjectId}, ${tickets.projectId})`;
  const projectRows = await db
    .select({ key: runProject, name: projects.name, ...runTokensExpr() })
    .from(runs)
    .leftJoin(tickets, eq(tickets.id, runs.ticketId))
    .leftJoin(engagements, eq(engagements.id, runs.engagementId))
    .leftJoin(projects, eq(projects.id, runProject))
    .where(runWhere)
    .groupBy(runProject, projects.name);
  const bySpend = totalMicros > 0;
  const spendOf = (rows: Array<{ key: string | null; micros: number }>, key: string | null) => Number(rows.find((r) => r.key === key)?.micros ?? 0);
  const shape = (rows: Array<{ key: string | null; name: string | null } & TokensRow>, spendRows: Array<{ key: string | null; micros: number }>, unknown: string) => {
    const sorted = rows
      .filter((r) => r.key !== null || tokensFromRow(r).total > 0 || spendOf(spendRows, r.key) > 0)
      .map((r) => ({ id: r.key, name: r.name ?? unknown, tokens: tokensFromRow(r), costMicros: spendOf(spendRows, r.key) }))
      .sort((a, b) => (bySpend ? b.costMicros - a.costMicros || b.tokens.total - a.tokens.total : b.tokens.total - a.tokens.total || b.costMicros - a.costMicros));
    const list = sorted.slice(0, top);
    const rest = sorted.slice(top);
    const others = rest.length
      ? { tokens: rest.reduce((acc, r) => (addTokens(acc, r.tokens), acc), ZERO_TOKENS()), costMicros: rest.reduce((n, r) => n + r.costMicros, 0), count: rest.length }
      : null;
    return { rows: list, others };
  };
  const a = shape(agentRows, spendByAgent, "Unknown agent");
  const p = shape(projectRows, spendByProject, "No project");
  const bossCalls = bossRows
    .map((r) => ({ caller: r.caller!, label: bossCallerLabel(r.caller) ?? r.caller!, tokens: tokensFromRow(r), costMicros: Number(r.micros) }))
    .sort((x, y) => (bySpend ? y.costMicros - x.costMicros : y.tokens.total - x.tokens.total));
  return { totalTokens, totalMicros, agents: a.rows, agentsOthers: a.others, projects: p.rows, projectsOthers: p.others, bossCalls };
}

const sumTokens = (rows: Array<{ tokens: TokenKinds }>): TokenKinds => rows.reduce(
  (acc, r) => ({
    total: acc.total + r.tokens.total,
    input: acc.input + r.tokens.input,
    output: acc.output + r.tokens.output,
    cacheRead: acc.cacheRead + r.tokens.cacheRead,
    cacheWrite: acc.cacheWrite + r.tokens.cacheWrite,
  }),
  { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
);

function spendRows(rows: SpendReportRow[], by: "agent" | "feature" | "project"): Array<{ key: string; name: string; micros: number }> {
  // not state: a local that lives for this one call
  const sums = new Map<string, { key: string; name: string; micros: number }>();
  for (const r of rows) {
    const id = by === "agent" ? r.agentId : by === "feature" ? r.featureId : r.projectId;
    const name = by === "agent" ? r.agent : by === "feature" ? r.feature : r.project;
    const key = id ?? `none:${name}`;
    const s = sums.get(key) ?? { key, name, micros: 0 };
    s.micros += r.micros;
    sums.set(key, s);
  }
  return [...sums.values()].sort((a, b) => b.micros - a.micros || a.name.localeCompare(b.name));
}

const sourceName = (name: string) => name.replace(/\s+/g, " ").trim().slice(0, 60);

/** Funding sources this company actually used: runs charged to it, or cost rows charged to it. */
async function companySourceIds(db: Db, companyId: string): Promise<Set<string>> {
  const runRows = await db
    .selectDistinct({ id: runs.fundingSourceId })
    .from(runs)
    .leftJoin(engagements, eq(engagements.id, runs.engagementId))
    .where(and(isNotNull(runs.fundingSourceId), sql`coalesce(${engagements.requesterCompanyId}, ${runs.companyId}) = ${companyId}`));
  const costRows = await db
    .selectDistinct({ id: costEvents.fundingSourceId })
    .from(costEvents)
    .where(sql`coalesce(${costEvents.chargedCompanyId}, ${costEvents.companyId}) = ${companyId}`);
  return new Set([...runRows.map((r) => r.id!), ...costRows.map((r) => r.id)]);
}

async function fundingSource(funding: FiguresReadingDeps, wanted: string | undefined, allowed: ReadonlySet<string>) {
  const sources = (await funding.list()).filter((s) => allowed.has(s.id));
  if (wanted) {
    const found = sources.find((s) => s.id === wanted || s.name.toLowerCase() === wanted.trim().toLowerCase());
    if (!found) throw new FiguresReadingError(`No funding source called "${wanted}" on this server.`);
    return found;
  }
  if (sources.length === 1) return sources[0]!;
  if (!sources.length) throw new FiguresReadingError("There are no funding sources your company has used.");
  throw new FiguresReadingError(`Name the funding source: ${sources.map((s) => `"${s.name}"`).join(", ")}.`);
}

/**
 * One line for a figures card, from the builder in TOTALS_CARDS on the live server's data for this company.
 * `now` and `timeZone` exist so tests can pin the window; the live tool leaves them at the server's own.
 */
export async function figuresCardReading(
  db: Db,
  funding: FiguresReadingDeps,
  companyId: string,
  input: FiguresReadingInput,
  opts: { now?: Date; timeZone?: string } = {},
): Promise<string> {
  const now = opts.now ?? new Date();
  const timeZone = timeZoneOr(opts.timeZone ?? process.env.TZ);
  const { card, by, days } = input;
  const fundingCard = card !== "spend-page";

  if (!fundingCard && input.source !== undefined) throw new FiguresReadingError("source applies only to a Funding card.");
  if (fundingCard && days !== undefined) throw new FiguresReadingError("days applies only to spend-page.");
  if (card === "spend-page" && days !== undefined && !(SPEND_REPORT_PERIODS as readonly number[]).includes(days)) {
    throw new FiguresReadingError("days must be 7, 30 or 90.");
  }
  if (card !== "funding-who-used-it" && card !== "spend-page" && by !== undefined) {
    throw new FiguresReadingError("by applies only to funding-who-used-it and spend-page.");
  }
  if (card === "funding-who-used-it" && by !== undefined && by !== "agents" && by !== "projects") {
    throw new FiguresReadingError("by for funding-who-used-it must be agents or projects.");
  }
  if (card === "spend-page" && by !== undefined && by !== "agent" && by !== "feature" && by !== "project") {
    throw new FiguresReadingError("by for spend-page must be agent, feature or project.");
  }

  if (card === "spend-page") {
    const split = (by ?? "agent") as "agent" | "feature" | "project";
    const period = days ?? 30;
    const report = await spendReport(db, companyId, { days: period, timeZone, now });
    const b = spendTableBreakdown(spendRows(report.rows, split), report.totalMicros);
    return reading(`Spend page by ${split}, last ${period} days`, b, usd);
  }

  const source = await fundingSource(funding, input.source, await companySourceIds(db, companyId));
  const label = sourceName(source.name);

  if (card === "funding-tokens") {
    const daily = await companyDaily(db, source.id, companyId, now, timeZone);
    const noneRecorded = await companyNotRecorded(db, source.id, companyId, now, timeZone);
    const b = fundingTokensBreakdown(daily, noneRecorded);
    return reading(`Settings → Funding, tokens for "${label}", last 7 days`, b, tokens);
  }

  if (card === "funding-by-company") {
    const rows = await funding.byCompany(source.id, now, 7, timeZone);
    const own = rows.filter((r) => r.companyId === companyId);
    const others = rows.filter((r) => r.companyId !== companyId);
    const redacted = [
      ...own.map((r) => ({ companyId: r.companyId, name: r.name, tokens: r.tokens, costMicros: r.costMicros })),
      ...(others.length
        ? [{
            companyId: "other-companies",
            name: "Other companies",
            tokens: sumTokens(others),
            costMicros: others.reduce((n, r) => n + r.costMicros, 0),
          }]
        : []),
    ];
    // The source's own 7-day total and Boss Man's calls come from the same unfiltered read the card uses, so the
    // redacted rows still add up to the card's total. No other company's name or individual figure is kept.
    const who = await funding.whoUsedIt(source.id, now, 7, 5, timeZone);
    const b = byCompanyBreakdown(redacted, source.kind === "subscription", who);
    return reading(`Settings → Funding, "${label}" by company, last 7 days`, b, source.kind === "subscription" ? tokens : usd);
  }

  const split = (by ?? "agents") as "agents" | "projects";
  const who = await companyWhoUsedIt(db, source.id, companyId, now, timeZone);
  const b = whoUsedItBreakdown(who, split);
  const paid = who.totalMicros > 0;
  return reading(`Settings → Funding, "${label}" who used it by ${split}, last 7 days`, b, paid ? usd : tokens);
}
