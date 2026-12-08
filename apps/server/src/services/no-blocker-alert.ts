// BOS-3568: the Board's "no blocker recorded" warning (shared blocked-groups.ts NOTHING_LINE) promises Boss Man frees such
// a ticket "within a few minutes". The release sweep (sweeps.ts releaseStrandedBlocked) frees one after 10 minutes when
// nothing holds it; when that rule still sees a hold the Board can't show (an open card that names the ticket without a
// link, say), the warning used to stand for hours (BOS-3467, 4 Dec). Past NO_BLOCKER_ALERT_MIN this raises one CEO card per
// ticket and Blocked stretch, through the stuck-work ledger, instead.
//
// "No blocker recorded" is read with the Board's own rule (blockGroupKey "nothing"): no link to a ticket still open (the
// SQL twin, with BOS-3414's re-merge), no card or engagement link at all, no event and no date still ahead.
import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, decisions, tickets } from "../db/schema.js";
import { ticketBlockerOpenSql } from "./blocker-sql.js";
import type { DetectedFault } from "./stuck-ledger-detectors.js";
import { blockedHolds, type BlockedHold } from "./ticket-links.js";

/** Minutes in Blocked with no blocker recorded before the CEO is told: past the release sweep's 10 and its next pass. */
export const NO_BLOCKER_ALERT_MIN = 15;

/** One card per ticket and blocker-free stretch: a later stretch (it moved out and back, or a new hold ended) is a new key. */
export const noBlockerKey = (ticketId: string, freeSince: Date) => `blocked-no-blocker:${ticketId}:${freeSince.toISOString()}`;

/**
 * BOS-3999: when a finished ticket blocker (alias `b`, link `td`) stopped holding the dependent.
 * - `until = 'merged'` with `merged_at`: the merge time (`merged_at`).
 * - `until = 'merged'` with `merge_commit` set, `merged_at` still null, and not yet `done`: mid-merge window
 *   (merge-attempt.ts writes `mergeCommit` before `closeAfterMerge` sets `mergedAt` and releases dependents), so `now`.
 * - Otherwise (`until = 'done'`, closed without merging, or a rider marked `done` without `merged_at`): `state_changed_at`.
 */
const blockerFinishedAtSql = (td: string, b: string, nowIso: string) =>
  sql`case
    when ${sql.raw(td)}.until = 'merged' and ${sql.raw(b)}.merge_commit is not null and ${sql.raw(b)}.merged_at is not null then ${sql.raw(b)}.merged_at
    when ${sql.raw(td)}.until = 'merged' and ${sql.raw(b)}.merge_commit is not null and ${sql.raw(b)}.system_state <> 'done' then ${nowIso}::timestamptz
    else ${sql.raw(b)}.state_changed_at
  end`;

const HOLD_WORDS: Record<BlockedHold["kind"], string> = {
  date: "a blocked-until date still ahead",
  blocker: "a waits-on link it counts as still open",
  card: "an open card that names the ticket but isn't linked to it",
  go_live: "a go-live wait",
  merged_watch: "after-merge checks not yet reported",
  check_watch: "the watch of the build it checks",
};

/** The tickets the Board shows under "no blocker recorded" that have been blocker-free for NO_BLOCKER_ALERT_MIN or more. */
export async function noBlockerTickets(db: Db, now: Date) {
  const cutoff = new Date(now.getTime() - NO_BLOCKER_ALERT_MIN * 60_000);
  const nowIso = now.toISOString();
  const cutoffIso = cutoff.toISOString();
  const lastBlockerAt = sql<Date | string | null>`(select max(${blockerFinishedAtSql("td", "b", nowIso)}) from ticket_dependencies td join tickets b on b.id = td.blocker_ticket_id where td.blocked_ticket_id = ${tickets.id})`;
  const rows = await db
    .select({
      id: tickets.id,
      companyId: tickets.companyId,
      number: tickets.number,
      title: tickets.title,
      stateChangedAt: tickets.stateChangedAt,
      blockedUntil: tickets.blockedUntil,
      lastBlockerAt,
      prefix: companies.ticketPrefix,
    })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(
      and(
        eq(tickets.systemState, "blocked"),
        eq(companies.paused, false),
        lte(tickets.stateChangedAt, cutoff),
        or(isNull(tickets.blockedUntil), lte(tickets.blockedUntil, cutoff)),
        isNull(tickets.watchTrigger),
        // The Board shows every card or engagement link as what the ticket waits on, answered or not; a ticket link only while open.
        sql`not exists (select 1 from ticket_dependencies td left join tickets b on b.id = td.blocker_ticket_id
          where td.blocked_ticket_id = ${tickets.id} and (td.blocker_decision_id is not null or td.blocker_engagement_id is not null or (td.blocker_ticket_id is not null and (b.id is null or ${ticketBlockerOpenSql("td", "b")}))))`,
        // BOS-3999: count the 15-minute wait from when the last blocker ended, not when the ticket first entered Blocked.
        sql`not exists (select 1 from ticket_dependencies td join tickets b on b.id = td.blocker_ticket_id
          where td.blocked_ticket_id = ${tickets.id} and ${blockerFinishedAtSql("td", "b", nowIso)} > ${cutoffIso}::timestamptz)`,
      ),
    )
    .limit(200);
  return rows.map(({ stateChangedAt, blockedUntil, lastBlockerAt: lb, ...r }) => {
    const candidates = [stateChangedAt, blockedUntil, lb ? new Date(lb) : null].filter((d): d is Date => !!d);
    const since = candidates.reduce((a, b) => (b.getTime() > a.getTime() ? b : a));
    return { ...r, since };
  });
}

/**
 * Sweep step, run after the release passes: raises the CEO's card for each ticket the Board has shown as "no blocker
 * recorded" for NO_BLOCKER_ALERT_MIN. Once per key: an answered card is not raised again for the same stretch. Returns how
 * many it raised. The card closes by itself when the ticket leaves Blocked.
 */
export async function alertNoBlocker(db: Db, now: Date, fault: (f: DetectedFault) => Promise<unknown>): Promise<number> {
  let raised = 0;
  for (const t of await noBlockerTickets(db, now)) {
    const key = noBlockerKey(t.id, t.since);
    const [seen] = await db.select({ id: decisions.id }).from(decisions).where(and(eq(decisions.companyId, t.companyId), sql`${decisions.context}->'fault'->>'key' = ${key}`)).limit(1);
    if (seen) continue;
    const holds = await blockedHolds(db, t.id, { now });
    const minutes = Math.floor((now.getTime() - t.since.getTime()) / 60_000);
    const name = `${ticketRef(t.prefix, t.number) ?? "A ticket"} "${t.title}"`;
    const why = holds.length
      ? `Boss Man can't free it by itself: its release rule still sees ${holds.map((h) => HOLD_WORDS[h.kind]).join(" and ")}, which the Board doesn't show.`
      : "Nothing holds it, yet Boss Man's release has not moved it to Ready.";
    await fault({
      companyId: t.companyId,
      kind: "blocked-no-blocker",
      key,
      ticketId: t.id,
      evidence: `${name} has been in Blocked for ${minutes} minutes with no blocker recorded, so the Board shows it under "no blocker recorded". ${why} Add the waits-on link it really waits for (update_ticket waitsOn), or move it back to Ready.`,
      why: "the Board promises such a ticket is freed within a few minutes",
      clearWhen: { kind: "ticketLeft", ticketId: t.id, state: "blocked" },
    });
    raised++;
  }
  return raised;
}
