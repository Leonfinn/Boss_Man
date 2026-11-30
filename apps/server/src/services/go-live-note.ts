// BOS-1546: a merged ticket that only waits to go live says so in plain words on the board card and the ticket page,
// so it doesn't look stalled in Blocked. Display only: it reads the wait the ticket already stores (goLiveWait) and the
// owner's open update cards (the Updates waiting list); nothing here changes a state or a merge.
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { ticketRef, type GoLiveWait } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, decisions, tickets } from "../db/schema.js";

/**
 * BOS-1636: SQL twin of isLiveCheckWait (shared) for the Blocked half: in Blocked with a merge, or (BOS-1907) a split-out
 * check ticket whose parent is merged and not done. Counts of "blocked" tickets leave these out.
 */
export const liveCheckWaitSql = sql`(${tickets.systemState} = 'blocked' and (${tickets.mergeCommit} is not null
  or exists (select 1 from tickets p where p.id = ${tickets.checksTicketId} and p.merge_commit is not null and (p.system_state <> 'done' or p.outcome is distinct from 'cancelled'))))`;

/** BOS-3106: SQL twin of isParkedByDate (shared): a recurring job in Blocked until its date. Not merged work, not counted as blocked. */
export const parkedByDateSql = sql`(${tickets.systemState} = 'blocked' and not ${liveCheckWaitSql} and ${tickets.recurring} and ${tickets.blockedUntil} > now())`;

/** Blocked tickets of a company that really are blocked, those that are only merged work waiting for a live check, and recurring jobs parked until a date. */
export async function blockedSplit(
  db: Db,
  companyId: string,
): Promise<{ blocked: number; liveCheck: number; /** BOS-3106: recurring jobs parked until a date. */ parked: number; /** BOS-2467: the longest-blocked real block (not a live-check wait); null when none. */ oldest: { at: Date; ticketId: string; ref: string | null } | null }> {
  const [r] = await db
    .select({ live: sql<number>`count(*) filter (where ${liveCheckWaitSql})::int`, parked: sql<number>`count(*) filter (where ${parkedByDateSql})::int`, all: sql<number>`count(*)::int` })
    .from(tickets)
    .where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "blocked")));
  const live = r?.live ?? 0;
  const parked = r?.parked ?? 0;
  const [o] = await db
    .select({ id: tickets.id, at: tickets.stateChangedAt, number: tickets.number, prefix: companies.ticketPrefix })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "blocked"), sql`not ${liveCheckWaitSql}`, sql`not ${parkedByDateSql}`))
    .orderBy(asc(tickets.stateChangedAt), asc(tickets.id))
    .limit(1);
  return { blocked: (r?.all ?? 0) - live - parked, liveCheck: live, parked, oldest: o ? { at: o.at, ticketId: o.id, ref: ticketRef(o.prefix, o.number) ?? null } : null };
}

/**
 * BOS-2934: the "Merged, watching" lane of a company as two counts, the SQL twin of watchGroup (shared): goLive (merged,
 * and it or, for a check ticket, its build still waits for the update) and watching (live, after-merge check running).
 * A check ticket whose build is itself still in the lane counts once, as the build. Blocked and In progress, as the lane.
 */
export async function watchCounts(db: Db, companyId: string): Promise<{ goLive: number; watching: number }> {
  const p = alias(tickets, "p");
  // DR-080: the stored "watching" state is in the lane by itself; Blocked/In progress with a merge during the rollout.
  const inLane = sql`(${tickets.systemState} = 'watching' or ${tickets.mergeCommit} is not null or (${p.mergeCommit} is not null and not (${p.systemState} = 'done' and ${p.outcome} is not distinct from 'cancelled')))`;
  const parentInLane = sql`(${p.id} is not null and (${p.systemState} = 'watching' or (${p.systemState} in ('blocked', 'in_progress') and ${p.mergeCommit} is not null)))`;
  const waiting = sql`(case when ${tickets.mergeCommit} is not null then ${tickets.goLiveWait} is not null else ${p.goLiveWait} is not null end)`;
  const [r] = await db
    .select({ goLive: sql<number>`count(*) filter (where ${waiting})::int`, watching: sql<number>`count(*) filter (where not ${waiting})::int` })
    .from(tickets)
    .leftJoin(p, eq(p.id, tickets.checksTicketId))
    .where(and(eq(tickets.companyId, companyId), inArray(tickets.systemState, ["blocked", "in_progress", "watching"]), inLane, sql`not ${parentInLane}`));
  return { goLive: r?.goLive ?? 0, watching: r?.watching ?? 0 };
}

/** The owner's open server-update and runner-update cards of a company, by target (null when there is none). */
export type UpdateCards = { server: string | null; runner: string | null };
export type GoLiveNote = { text: string; cardId: string | null };

export async function openUpdateCards(db: Db, companyId: string): Promise<UpdateCards> {
  const rows = await db
    .select({ id: decisions.id, target: sql<string>`${decisions.context}->>'target'` })
    .from(decisions)
    .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'self_deploy'`))
    .orderBy(decisions.createdAt);
  return { server: rows.find((r) => r.target === "server")?.id ?? null, runner: rows.find((r) => r.target === "runner")?.id ?? null };
}

/** Null when the ticket waits for nothing to go live, so a real stall still looks like one. */
export function goLiveNote(wait: GoLiveWait | null | undefined, cards: UpdateCards): GoLiveNote | null {
  if (!wait) return null;
  if (wait === "own") return { text: "Merged. Waiting for the CEO to mark it live (this company puts its own work live). Nothing for an agent to do.", cardId: null };
  const needs = wait === "both" ? "the server update and the runner rebuild (Build and update runners)" : wait === "runner" ? "the runner rebuild (Build and update runners)" : "the server update";
  const cardId = wait === "runner" ? cards.runner : cards.server ?? cards.runner;
  const card = cardId ? " Your update card is open in Decisions." : " No update card is open yet; it shows in Settings → Server and runner → Updates.";
  return { text: `Merged. Waiting to go live: ${needs}.${card} Nothing for an agent to do.`, cardId };
}
