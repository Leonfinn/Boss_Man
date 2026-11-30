// BOS-3111 (DR-080 C): one subscription row per ticket and event. The event key is the shared eventKey() of the watch's
// words, or the name of a WATCH_TRIGGERS event. wakeWatchers (watch-triggers.ts) reads the rows when an event fires.
import { and, eq, inArray, isNotNull, ne, or } from "drizzle-orm";
import { eventKey, triggerForEventKey, type WatchTrigger } from "@boss-man/shared";
import { eventSubscriptions, tickets } from "../db/schema.js";
import type { Db } from "../db/client.js";

/** The event key a watch's words and trigger give, or null when they name no event Boss Man can recognise. */
export function subscriptionKey(watchingFor: string | null, watchTrigger: string | null): string | null {
  if (watchTrigger && triggerForEventKey(watchTrigger)) return watchTrigger;
  return watchingFor ? eventKey(watchingFor) : null;
}

/** Subscribes the ticket to the event its watch names. Returns the key, or null when the watch names none (nothing is written). */
export async function subscribeTicket(db: Db, ticketId: string, watchingFor: string | null, watchTrigger: string | null): Promise<string | null> {
  const key = subscriptionKey(watchingFor, watchTrigger);
  if (!key) return null;
  await db.insert(eventSubscriptions).values({ eventKey: key, ticketId, watchingFor }).onConflictDoNothing();
  return key;
}

export async function unsubscribeTicket(db: Db, ticketId: string): Promise<void> {
  await db.delete(eventSubscriptions).where(eq(eventSubscriptions.ticketId, ticketId));
}

/** Drops the rows of tickets that are done: a watch that ended by any route (end-sweep, close, merge) leaves no subscription. */
export async function pruneEndedSubscriptions(db: Db): Promise<void> {
  const ended = db.select({ id: tickets.id }).from(tickets).where(eq(tickets.systemState, "done"));
  await db.delete(eventSubscriptions).where(inArray(eventSubscriptions.ticketId, ended));
}

/** Ticket ids subscribed to any event key that `trigger` fires. */
export async function subscribersOf(db: Db, trigger: WatchTrigger): Promise<string[]> {
  const rows = await db.select({ key: eventSubscriptions.eventKey, ticketId: eventSubscriptions.ticketId }).from(eventSubscriptions);
  return [...new Set(rows.filter((r) => triggerForEventKey(r.key) === trigger).map((r) => r.ticketId))];
}

/** Records that the event reached this ticket's subscriptions. */
export async function markFired(db: Db, ticketId: string, trigger: WatchTrigger, detail: string): Promise<void> {
  const rows = await db.select({ id: eventSubscriptions.id, key: eventSubscriptions.eventKey }).from(eventSubscriptions).where(eq(eventSubscriptions.ticketId, ticketId));
  const ids = rows.filter((r) => triggerForEventKey(r.key) === trigger).map((r) => r.id);
  if (ids.length) await db.update(eventSubscriptions).set({ lastFiredAt: new Date(), lastDetail: detail.slice(0, 500) }).where(inArray(eventSubscriptions.id, ids));
}

export type DryRunRow = { ticketId: string; title: string; watchingFor: string | null; key: string; trigger: WatchTrigger; subscribed: boolean };
export type DryRunUnmapped = { ticketId: string; title: string; watchingFor: string | null; key: string | null; why: string };

/**
 * Read-only: for every open watching ticket, the event it would subscribe to, and which watches match no event Boss
 * Man fires (listed, never guessed). Nothing is written.
 */
export async function dryRunEventWatches(db: Db, companyId?: string): Promise<{ mapped: DryRunRow[]; unmapped: DryRunUnmapped[] }> {
  const rows = await db
    .select({ id: tickets.id, title: tickets.title, watchingFor: tickets.watchingFor, watchTrigger: tickets.watchTrigger })
    .from(tickets)
    .where(and(ne(tickets.systemState, "done"), or(isNotNull(tickets.watchingFor), isNotNull(tickets.watchTrigger)), companyId ? eq(tickets.companyId, companyId) : undefined));
  const have = new Set((await db.select({ k: eventSubscriptions.eventKey, t: eventSubscriptions.ticketId }).from(eventSubscriptions)).map((s) => `${s.k}|${s.t}`));
  const mapped: DryRunRow[] = [];
  const unmapped: DryRunUnmapped[] = [];
  for (const r of rows) {
    const key = subscriptionKey(r.watchingFor, r.watchTrigger);
    const trigger = key ? triggerForEventKey(key) : null;
    if (key && trigger) mapped.push({ ticketId: r.id, title: r.title, watchingFor: r.watchingFor, key, trigger, subscribed: have.has(`${key}|${r.id}`) });
    else unmapped.push({ ticketId: r.id, title: r.title, watchingFor: r.watchingFor, key, why: key ? `"${key}" has no firing point yet` : "the words name no event (a duration or a plain re-read)" });
  }
  return { mapped, unmapped };
}

/** The real move, run only after the dry run's list is approved: subscribes every mapped watch. Returns how many rows were new. */
export async function backfillEventSubscriptions(db: Db): Promise<number> {
  const { mapped } = await dryRunEventWatches(db);
  let added = 0;
  for (const m of mapped) {
    if (m.subscribed) continue;
    await db.insert(eventSubscriptions).values({ eventKey: m.key, ticketId: m.ticketId, watchingFor: m.watchingFor }).onConflictDoNothing();
    added++;
  }
  return added;
}
