// BOS-3111 (DR-080 C): one subscription row per ticket and event. The event key is the shared eventKey() of the watch's
// words, or the name of a WATCH_TRIGGERS event. wakeWatchers (watch-triggers.ts) reads the rows when an event fires.
import { and, eq, inArray, isNotNull, ne, notInArray, or } from "drizzle-orm";
import { eventKey, triggerForEventKey, WATCH_TRIGGERS, type WatchTrigger } from "@boss-man/shared";
import { eventSubscriptions, tickets } from "../db/schema.js";
import type { Db } from "../db/client.js";

/** The event key a watch's words and trigger give, or null when they name no event Boss Man can recognise. */
export function subscriptionKey(watchingFor: string | null, watchTrigger: string | null): string | null {
  if (watchTrigger && triggerForEventKey(watchTrigger)) return watchTrigger;
  return watchingFor ? eventKey(watchingFor) : null;
}

/** Subscribes the ticket to the trigger its watch names (BOS-3707: never from its words). Returns the key, or null when it names none (nothing is written). */
export async function subscribeTicket(db: Db, ticketId: string, watchingFor: string | null, watchTrigger: string | null): Promise<string | null> {
  const key = subscriptionKey(null, watchTrigger);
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

/**
 * Ticket ids subscribed to `trigger`. BOS-3707: only a subscription made with a named watch_trigger counts (its key is the
 * trigger's own name). A row a watch's words once gave ("next update", "runner rebuild") no longer wakes anyone: the
 * words matched events the watch was not for, and woke one ticket 25 to 34 times a week.
 */
export async function subscribersOf(db: Db, trigger: WatchTrigger): Promise<string[]> {
  const rows = await db.select({ key: eventSubscriptions.eventKey, ticketId: eventSubscriptions.ticketId }).from(eventSubscriptions);
  return [...new Set(rows.filter((r) => r.key === trigger).map((r) => r.ticketId))];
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
 * Read-only: for every open watching ticket, the event it is subscribed to, and which watches name no trigger (listed,
 * never guessed). BOS-3707: only a named watch_trigger maps; words alone, even "the next real update", are listed as
 * unmapped with the reason. Nothing is written.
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
    const key = subscriptionKey(null, r.watchTrigger);
    const trigger = key ? triggerForEventKey(key) : null;
    if (key && trigger) mapped.push({ ticketId: r.id, title: r.title, watchingFor: r.watchingFor, key, trigger, subscribed: have.has(`${key}|${r.id}`) });
    else {
      const wordsKey = subscriptionKey(r.watchingFor, null);
      unmapped.push({ ticketId: r.id, title: r.title, watchingFor: r.watchingFor, key: wordsKey, why: wordsKey ? `its words name "${wordsKey}", but only a named watch_trigger wakes a watch (BOS-3707)` : "it names no watch_trigger" });
    }
  }
  return { mapped, unmapped };
}

/**
 * Subscribes every watch that names a trigger, and drops the rows its words once gave (BOS-3707: they no longer wake
 * anyone). Idempotent. Returns how many rows were new.
 */
export async function backfillEventSubscriptions(db: Db): Promise<number> {
  await db.delete(eventSubscriptions).where(notInArray(eventSubscriptions.eventKey, [...WATCH_TRIGGERS]));
  const { mapped } = await dryRunEventWatches(db);
  let added = 0;
  for (const m of mapped) {
    if (m.subscribed) continue;
    await db.insert(eventSubscriptions).values({ eventKey: m.key, ticketId: m.ticketId, watchingFor: m.watchingFor }).onConflictDoNothing();
    added++;
  }
  return added;
}
