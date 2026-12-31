// A leaf module (imports only drizzle) so modules that build SQL at load time, like agent-wip.ts, can use the
// blocker-finished twin without pulling in ticket-links.ts and its import cycle.
import { sql, type SQLWrapper } from "drizzle-orm";

/**
 * BOS-3568: the SQL twin of merge-line-conflicts.ts `remergePending` for blocker alias `b`: the ticket merged once, was
 * approved again after that merge, and its merge line's last row says it is still in the line. Its stored merge commit
 * is the OLD merge, so a link waiting "until merged" still waits. Reads the `activity_merge_line` index only.
 */
const remergePendingSql = (b: string) =>
  sql`(${sql.raw(b)}.merged_at is not null
    and exists (select 1 from activity rm where rm.ticket_id = ${sql.raw(b)}.id and rm.kind = 'merge_line' and rm.detail->>'event' = 'approved' and rm.at > ${sql.raw(b)}.merged_at)
    and coalesce((select rl.detail->>'event' from activity rl where rl.ticket_id = ${sql.raw(b)}.id and rl.kind = 'merge_line' order by rl.at desc limit 1), 'merged') not in ('merged', 'left'))`;

/**
 * The SQL twin of a ticket link `openBlockers` counts as open (DR-061 Q1): `!ticketBlockerFinished`, or (BOS-3414) a
 * blocker re-approved after an earlier merge that a link "until merged" still waits for. For set queries that can't call
 * the function: true while the blocker ticket (alias `b`) still holds the link (alias `d`). The aliases are fixed names
 * written by the caller, never user input. A parity test runs it over the same rows as the TS rule.
 *
 * BOS-3568: without the re-merge half, the "nothing holds it any more" sweep saw no blocker while openBlockers saw one,
 * so it neither freed the ticket nor let the Board show what it waited on ("no blocker recorded" for hours).
 *
 * BOS-4632: a build's own check (the blocker's checks_ticket_id is the waiting ticket) never holds it: see `notOwnCheck`
 * in ticket-links.ts.
 */
export const ticketBlockerOpenSql = (d: string, b: string) =>
  sql`(${sql.raw(b)}.system_state <> 'done' and ${sql.raw(b)}.checks_ticket_id is distinct from ${sql.raw(d)}.blocked_ticket_id and (not (${sql.raw(d)}.until = 'merged' and ${sql.raw(b)}.merge_commit is not null) or (${sql.raw(d)}.until = 'merged' and ${remergePendingSql(b)})))`;

/** True while the ticket with this id waits on an open link of any kind (ticket, engagement or decision). */
export const openLinkSql = (ticketId: SQLWrapper) =>
  sql`exists (select 1 from ticket_dependencies td left join tickets b on b.id = td.blocker_ticket_id left join engagements e on e.id = td.blocker_engagement_id left join decisions dd on dd.id = td.blocker_decision_id
    where td.blocked_ticket_id = ${ticketId} and ((b.id is not null and ${ticketBlockerOpenSql("td", "b")}) or (e.id is not null and e.status <> 'signed_off') or dd.status = 'open'))`;
