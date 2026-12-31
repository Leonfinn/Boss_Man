// BOS-4579: the `figures_reading` MCP tool. Runs a TOTALS_CARDS builder on the company's live data for the reviewer's
// "parts + leftover = total, leftover N%" reading, so an agent can give the reading the move to review asks for (BOS-3472)
// without the owner's screenshot. Read-only, own company's figures only, never a key or account detail.
import { and, eq, isNotNull, ne } from "drizzle-orm";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { WorkspaceDiff } from "@boss-man/shared";
import type { Db } from "./db/client.js";
import { agents, runs, tickets } from "./db/schema.js";
import { FIGURES_READING_DENIED } from "./mcp-audience.js";
import { fail, text, type Scope } from "./mcp-common.js";
import { FIGURES_READING_CARDS, FiguresReadingError, figuresCardReading, figuresReadingFiles, type FiguresReadingCard, type FiguresReadingDeps } from "./services/figures-card-reading.js";

export const FIGURES_READING_DESCRIPTION =
  "Read-only: one line from a figures card on this server's live data (the version on the live server, not your branch), " +
  "in the shape a move to review asks for: \"parts + leftover = total, leftover N%\" (BOS-3472). " +
  "card: funding-tokens (a funding source's last-7-day token figure, your company only), funding-by-company (\"Last 7 days, by company\"; other companies are one \"Other companies\" part, never named), " +
  "funding-week-by-company (a subscription's weekly reading by company; other companies are one \"Other companies\" part, never named), " +
  "funding-who-used-it (last-7-day split, your company only; by agents or projects), or spend-page (the Spend page table; by agent, feature or project, days 7, 30 or 90). " +
  "For a Funding card pass source (a funding source's name or id; optional when there is one source). " +
  "Only your company's CEO, its Data & Analytics agent, or the assignee of a ticket whose branch changes that card's files may use it. " +
  "Only your company's figures are included; it never shows keys or account details. Give the line as figuresReading when you move to review.";

/** The caller's unfinished tickets that have a branch: only one of these can open a figures card to them. */
const branchTickets = (db: Db, companyId: string, agentId: string) =>
  db
    .select({ id: tickets.id, diffFiles: tickets.diffFiles, systemState: tickets.systemState, mergedAt: tickets.mergedAt })
    .from(tickets)
    .where(and(eq(tickets.companyId, companyId), eq(tickets.assigneeAgentId, agentId), ne(tickets.systemState, "done"), isNotNull(tickets.branch)));

export const holdsBranchTicket = async (db: Db, companyId: string, agentId: string): Promise<boolean> => (await branchTickets(db, companyId, agentId).limit(1)).length > 0;

export type FiguresReadingToolDeps = {
  funding: FiguresReadingDeps;
  now?: () => Date;
  /** The branch diff for an assigned ticket, so an author whose diffFiles isn't recorded yet is still allowed. */
  readDiff?: (ticketId: string, companyId: string) => Promise<Pick<WorkspaceDiff, "files">>;
};

/** Whether this caller may read this card's figures: CEO, Data & Analytics, or assignee of a ticket whose branch changes it. */
export async function canReadFiguresReading(
  db: Db,
  scope: Scope,
  card: FiguresReadingCard,
  readDiff?: FiguresReadingToolDeps["readDiff"],
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!scope.agentId) return { ok: false, reason: FIGURES_READING_DENIED };
  const [me] = await db.select({ role: agents.role, template: agents.template }).from(agents).where(and(eq(agents.id, scope.agentId), eq(agents.companyId, scope.companyId)));
  if (!me) return { ok: false, reason: FIGURES_READING_DENIED };
  if (me.role === "ceo" || me.template === "data-analytics") return { ok: true };
  const files = new Set(figuresReadingFiles(card));
  const mine = await branchTickets(db, scope.companyId, scope.agentId);
  // Every ticket's recorded files are checked first: no runner call unless none of them matches.
  if (mine.some((t) => (t.diffFiles ?? []).some((f) => files.has(f)))) return { ok: true };
  if (!readDiff) return { ok: false, reason: FIGURES_READING_DENIED };
  // At most one live diff, only for this run's own ticket while it is being worked or reviewed and not yet merged.
  const [run] = await db.select({ ticketId: runs.ticketId }).from(runs).where(and(eq(runs.id, scope.runId), eq(runs.companyId, scope.companyId)));
  const own = mine.find((t) => t.id === run?.ticketId && !t.mergedAt && (t.systemState === "in_progress" || t.systemState === "review"));
  if (!own) return { ok: false, reason: FIGURES_READING_DENIED };
  try {
    const d = await readDiff(own.id, scope.companyId);
    if (d.files.some((f) => files.has(f.path))) return { ok: true };
  } catch {
    // A branch diff that can't be read is no permission; a recorded diffFiles match would already have allowed it.
  }
  return { ok: false, reason: FIGURES_READING_DENIED };
}

export function registerFiguresReading(server: Pick<McpServer, "registerTool">, db: Db, deps: FiguresReadingToolDeps, scope: Scope) {
  server.registerTool(
    "figures_reading",
    {
      description: FIGURES_READING_DESCRIPTION,
      inputSchema: {
        card: z.enum(FIGURES_READING_CARDS).describe("Which figures card to read."),
        source: z.string().trim().min(1).max(200).optional().describe("For a Funding card: the funding source's name or id. Optional when the server has one source."),
        by: z.enum(["agents", "projects", "agent", "feature", "project"]).optional().describe("funding-who-used-it: agents (default) or projects. spend-page: agent (default), feature or project."),
        days: z.union([z.literal(7), z.literal(30), z.literal(90)]).optional().describe("spend-page only: 7, 30 (default) or 90 days."),
      },
    },
    async ({ card, source, by, days }) => {
      const allowed = await canReadFiguresReading(db, scope, card, deps.readDiff);
      if (!allowed.ok) return fail(allowed.reason);
      try {
        const line = await figuresCardReading(db, deps.funding, scope.companyId, { card, source, by, days }, { now: deps.now?.() });
        return text(line);
      } catch (err) {
        if (err instanceof FiguresReadingError) return fail(err.message);
        throw err;
      }
    },
  );
}
