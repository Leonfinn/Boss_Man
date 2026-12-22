// BOS-4579: a read-only reading of a figures card on the server's live data, through the card's own TOTALS_CARDS builder
// (BOS-3472), so the move to review can be given "parts + leftover = total, leftover N%" without a screenshot from the
// owner. Own company's figures only: the Funding splits are scoped to the caller's company, and "by company" collapses
// every other company into one "Other companies" part (never a name or figure of its own).
import { byCompanyBreakdown, fundingTokensBreakdown, spendTableBreakdown, TOTALS_CARDS, TOTALS_CARD_SHARED_FILES, timeZoneOr, whoUsedItBreakdown, type Breakdown, type TokenKinds } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import type { fundingService } from "./funding.js";
import { spendReport, SPEND_REPORT_PERIODS, type SpendReportRow } from "./spend-report.js";

export const FIGURES_READING_CARDS = ["funding-tokens", "funding-by-company", "funding-who-used-it", "spend-page"] as const;
export type FiguresReadingCard = (typeof FIGURES_READING_CARDS)[number];

export class FiguresReadingError extends Error {}

export type FiguresReadingDeps = Pick<ReturnType<typeof fundingService>, "list" | "daily" | "notRecorded" | "byCompany" | "whoUsedIt">;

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

async function fundingSource(funding: FiguresReadingDeps, wanted: string | undefined) {
  const sources = await funding.list();
  if (wanted) {
    const found = sources.find((s) => s.id === wanted || s.name.toLowerCase() === wanted.trim().toLowerCase());
    if (!found) throw new FiguresReadingError(`No funding source called "${wanted}" on this server.`);
    return found;
  }
  if (sources.length === 1) return sources[0]!;
  if (!sources.length) throw new FiguresReadingError("There are no funding sources on this server.");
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

  const source = await fundingSource(funding, input.source);
  const label = sourceName(source.name);

  if (card === "funding-tokens") {
    const daily = await funding.daily(source.id, now, timeZone, 7, companyId);
    const notRecorded = await funding.notRecorded(source.id, now, 7, timeZone, companyId);
    const b = fundingTokensBreakdown(daily, notRecorded);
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
  const who = await funding.whoUsedIt(source.id, now, 7, 5, timeZone, companyId);
  const b = whoUsedItBreakdown(who, split);
  const paid = who.totalMicros > 0;
  return reading(`Settings → Funding, "${label}" who used it by ${split}, last 7 days`, b, paid ? usd : tokens);
}
