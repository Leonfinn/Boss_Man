// BOS-3890: unstarted work that only waits on another ticket waits in Backlog with its link, never in Blocked (the owner's
// rule; the Board's Blocked column holds real short waits). create_ticket no longer parks such a ticket in Blocked; this
// is the one-time pass for the ones earlier code (and agents following the old waiting rule) already left there.
// BOS-3886 did the same for check tickets (parkWaitingChecks); this one covers every other ticket.
import { and, eq, isNull, sql } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, companies, settings, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { blockedHolds, openBlockers } from "./ticket-links.js";
import { systemMoveTicket } from "./ticket-transition.js";

export const PARK_WAITERS_DONE = "park_waiting_tickets:bos-3890";

/** The one-time start-up pass, guarded by a setting so it runs once; a failure leaves the guard unset for the next start. */
export async function parkNeverStartedWaitersOnce(db: Db, log: (message: string) => void = (m) => console.warn(m)): Promise<string[]> {
  try {
    const [done] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, PARK_WAITERS_DONE));
    if (done) return [];
    const moved = await parkNeverStartedWaiters(db, { log });
    await db.insert(settings).values({ key: PARK_WAITERS_DONE, value: { at: new Date().toISOString(), moved: moved.length } }).onConflictDoNothing();
    return moved;
  } catch (err) {
    log(`moving waiting tickets to backlog (BOS-3890) failed, will try again on the next start: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/**
 * Tickets in Blocked that were never started and only wait on another ticket's link go to Backlog; the link is kept and
 * the release sweep moves them to Ready when it is met. Never started means: no run, no branch, no merge, and no move to
 * In progress or review in its history. Left alone: any other hold (a "blocked until" date, an open card, an
 * engagement, a go-live wait), a check ticket (parkWaitingChecks), and a parent waiting on its own sub-task (it asked
 * for that help itself, so it is a real wait). Once per ticket, keyed on an activity row, so one someone puts back in
 * Blocked by hand is not moved again. Returns the ids moved.
 */
export async function parkNeverStartedWaiters(db: Db, opts: { log?: (line: string) => void; now?: () => Date } = {}): Promise<string[]> {
  const rows = await db
    .select({ id: tickets.id, companyId: tickets.companyId, number: tickets.number, prefix: companies.ticketPrefix })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(
      and(
        eq(tickets.systemState, "blocked"),
        isNull(tickets.checksTicketId),
        isNull(tickets.mergeCommit),
        isNull(tickets.branch),
        isNull(tickets.blockedUntil),
        isNull(tickets.goLiveWait),
        sql`not exists (select 1 from runs r where r.ticket_id = ${tickets.id})`,
        sql`not exists (select 1 from activity a where a.ticket_id = ${tickets.id} and a.kind = 'state' and (a.summary like '% -> in_progress%' or a.summary like '% -> review%' or a.summary like '% -> watching%'))`,
        sql`not exists (select 1 from tickets child where child.parent_ticket_id = ${tickets.id})`,
      ),
    );
  const moved: string[] = [];
  for (const r of rows) {
    const key = `waiting-ticket-in-backlog:${r.id}`;
    const [done] = await db.select({ id: activity.id }).from(activity).where(and(eq(activity.ticketId, r.id), sql`${activity.detail}->>'key' = ${key}`)).limit(1);
    if (done) continue;
    const holds = await blockedHolds(db, r.id);
    if (!holds.length || holds.some((h) => h.kind !== "blocker")) continue;
    // Only a ticket link: an engagement or an owner card is another kind of wait.
    if ((await openBlockers(db, r.id)).some((b) => b.kind !== "ticket")) continue;
    const t = await systemMoveTicket(db, { ticketId: r.id, from: ["blocked"], to: "backlog", reason: "Boss Man: work that has not started and only waits on another ticket waits in Backlog", now: (opts.now ?? (() => new Date()))() });
    if (!t) continue;
    await record(db, { companyId: r.companyId, ticketId: r.id, kind: "watchdog", summary: "Moved from Blocked to Backlog: it was never started and only waits on another ticket, and its waits-on link is kept.", detail: { key } });
    opts.log?.(`one-time waiting ticket move to backlog:${ticketRef(r.prefix, r.number) ?? r.id} (${r.id})`);
    moved.push(r.id);
  }
  return moved;
}
