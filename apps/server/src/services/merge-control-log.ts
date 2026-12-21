// BOS-4336: the CEO's merge-queue controls (retry_merge, cancel_merge) tell the run that used them what other runs and the owner
// did with those controls lately. The CEO can have more than one run going (its work run, a reply-lane run for an owner message,
// the owner's chat), and each has the same controls. On 16 Dec one CEO run retried two merges at 17:31, another stopped 13 at
// 17:34 and told the owner, and a third put all 13 back at 17:42 to 17:44 without knowing; the retries 11 to 16 s after a stop
// also stranded two merges (merge-train.ts, attempts). Each run now sees the others' recent actions in the tool's answer.
import { and, asc, eq, gte, inArray } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, companies, tickets } from "../db/schema.js";

/** The activity kinds the controls write (merge-land.ts retryMerge and cancelMerge). */
export const MERGE_CONTROL_KINDS = ["merge_retried", "merge_cancelled"] as const;
/** How far back the answer looks: long enough to span a CEO run that works through the queue, short enough to stay current. */
export const MERGE_CONTROL_WINDOW_MS = 30 * 60_000;
/** Lines listed before "and N more". */
export const MERGE_CONTROL_MAX_LINES = 15;

const hhmm = (d: Date) => d.toISOString().slice(11, 16);

/**
 * The merge-queue control actions of the last MERGE_CONTROL_WINDOW_MS in this company by anyone but this run, oldest first, as
 * lines for the tool's answer ("" when there are none). An action is this run's own when its row names this run id; rows with no
 * run id (the owner's button, rows from before this change) count as someone else's.
 */
export async function otherMergeControls(db: Db, companyId: string, runId: string | null | undefined, now = new Date()): Promise<string> {
  const rows = await db
    .select({ at: activity.at, kind: activity.kind, agentId: activity.agentId, ticketId: activity.ticketId, detail: activity.detail, number: tickets.number, prefix: companies.ticketPrefix, title: tickets.title })
    .from(activity)
    .leftJoin(tickets, eq(tickets.id, activity.ticketId))
    .leftJoin(companies, eq(companies.id, activity.companyId))
    .where(and(eq(activity.companyId, companyId), inArray(activity.kind, [...MERGE_CONTROL_KINDS]), gte(activity.at, new Date(now.getTime() - MERGE_CONTROL_WINDOW_MS))))
    .orderBy(asc(activity.at));
  const others = rows.filter((r) => !runId || (r.detail as { runId?: unknown } | null)?.runId !== runId);
  if (!others.length) return "";
  const ids = [...new Set(others.flatMap((r) => (r.agentId ? [r.agentId] : [])))];
  const names = new Map((ids.length ? await db.select({ id: agents.id, name: agents.name, role: agents.role }).from(agents).where(inArray(agents.id, ids)) : []).map((a) => [a.id, a.role === "ceo" ? "another CEO run" : a.name]));
  const lines = others.map((r) => {
    // A row with no agent is the owner's, unless Boss Man wrote it itself (retryHeldBy's restart once a waited-for ticket merged).
    const system = (r.detail as { by?: unknown } | null)?.by === "system";
    const who = r.agentId ? (names.get(r.agentId) ?? "an agent") : system ? "Boss Man" : "the owner";
    const what = r.kind === "merge_retried" ? (system ? "started the merge again by itself (the ticket it waited for merged)" : "started the merge again") : "stopped the merge attempt";
    const ref = ticketRef(r.prefix, r.number) ?? (r.title ? `"${r.title}"` : "a ticket");
    return `- ${hhmm(r.at)} UTC ${ref}: ${who} ${what}`;
  });
  const shown = lines.slice(-MERGE_CONTROL_MAX_LINES);
  const more = lines.length - shown.length;
  return [`Merge-queue actions by other runs or the owner in the last ${MERGE_CONTROL_WINDOW_MS / 60_000} minutes (check they don't undo or repeat yours):`, ...(more ? [`- and ${more} earlier`] : []), ...shown].join("\n");
}
