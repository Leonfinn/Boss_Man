// BOS-4234: books the CEO a one-shot wake for the end of a ticket's next check (pass, fail, or stuck) when
// `prioritise_merge` is called or `fixesLive` is set. Stored in `settings` so a server restart never loses the booking,
// and consumed atomically on check end via DELETE ... RETURNING so two completions cannot both wake.
import { and, eq, inArray, like, or, sql } from "drizzle-orm";
import { fullLogPointer, ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { settings, tickets } from "../db/schema.js";
import type { CheckJob } from "./check-queue.js";

/** Wake reason when a prioritised or fixesLive ticket's next check finishes. "waiting" class, "immediate" CEO treatment. */
export const LIVE_CHECK_RESULT_WAKE = "live check result";

export type CeoCheckWatchTrigger = "prioritise_merge" | "fixesLive";
export type LiveFixTrustedBy = "owner" | "ceo" | "manager" | "reviewer";

export type CeoCheckWatch = {
  companyId: string;
  ticketId: string;
  trigger: CeoCheckWatchTrigger;
  bookedAt: string;
};

const WATCH_PREFIX = "ceo_check_watch:";
const TRUSTED_PREFIX = "live_fix_trusted:";
const KEY = (ticketId: string) => `${WATCH_PREFIX}${ticketId}`;
const TRUSTED_KEY = (ticketId: string) => `${TRUSTED_PREFIX}${ticketId}`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * BOS-4234: record that `fixesLive` on this ticket was set by a trusted role (owner, CEO, manager, or reviewer).
 * Only trusted marks lift the ticket's quick pre-review checks ahead of merges; an assignee's self-set mark still
 * shows on the deploy card for review, but does not jump the shared check queue.
 */
export async function setLiveFixTrusted(db: Db, ticketId: string, by: LiveFixTrustedBy, now = new Date()): Promise<void> {
  const value = { by, at: now.toISOString() };
  await db
    .insert(settings)
    .values({ key: TRUSTED_KEY(ticketId), value })
    .onConflictDoUpdate({ target: settings.key, set: { value } });
}

/** Clear the trusted `fixesLive` queue-priority mark (e.g. when `fixesLive` is cleared or the ticket closes/merges). */
export async function clearLiveFixTrusted(db: Db, ticketId: string): Promise<void> {
  await db.delete(settings).where(eq(settings.key, TRUSTED_KEY(ticketId)));
}

/** Return the subset of `ticketIds` whose `fixesLive` mark was set by a trusted role. */
export async function trustedLiveFixTicketIds(db: Db, ticketIds: string[]): Promise<Set<string>> {
  if (!ticketIds.length) return new Set();
  const keys = ticketIds.map(TRUSTED_KEY);
  const rows = await db.select({ key: settings.key }).from(settings).where(inArray(settings.key, keys));
  return new Set(rows.map((r) => r.key.slice(TRUSTED_PREFIX.length)));
}

/**
 * Remove orphaned `ceo_check_watch:*` and `live_fix_trusted:*` rows from `settings`
 * (tickets that were deleted, closed, merged, marked noCode, or had fixesLive cleared).
 */
export async function pruneCeoCheckWatches(db: Db): Promise<number> {
  const rawRows = await db
    .select({ key: settings.key })
    .from(settings)
    .where(or(like(settings.key, `${WATCH_PREFIX}%`), like(settings.key, `${TRUSTED_PREFIX}%`)));
  // SQL LIKE treats `_` as a single-character wildcard; filter to exact prefixes before inspecting suffixes.
  const rows = rawRows.filter((r) => r.key.startsWith(WATCH_PREFIX) || r.key.startsWith(TRUSTED_PREFIX));
  if (!rows.length) return 0;
  const parsed = rows.map((r) => {
    const isWatch = r.key.startsWith(WATCH_PREFIX);
    const id = r.key.slice(isWatch ? WATCH_PREFIX.length : TRUSTED_PREFIX.length);
    return { key: r.key, isWatch, id };
  });
  const ids = [...new Set(parsed.map((p) => p.id).filter((id) => UUID_RE.test(id)))];
  const existing = ids.length
    ? await db
        .select({ id: tickets.id, systemState: tickets.systemState, mergeCommit: tickets.mergeCommit, noCode: tickets.noCode, fixesLive: tickets.fixesLive })
        .from(tickets)
        .where(inArray(tickets.id, ids))
    : [];
  const byId = new Map(existing.map((t) => [t.id, t]));
  const staleKeys: string[] = [];
  for (const p of parsed) {
    const t = UUID_RE.test(p.id) ? byId.get(p.id) : undefined;
    if (!t || t.systemState === "done" || !!t.mergeCommit) {
      staleKeys.push(p.key);
    } else if (p.isWatch && t.noCode) {
      staleKeys.push(p.key);
    } else if (!p.isWatch && !t.fixesLive?.trim()) {
      staleKeys.push(p.key);
    }
  }
  if (!staleKeys.length) return 0;
  const gone = await db.delete(settings).where(inArray(settings.key, staleKeys)).returning({ key: settings.key });
  return gone.length;
}

/** Book (or refresh) the CEO's one-shot wake for the end of this ticket's next check. */
export async function bookCeoCheckWatch(db: Db, input: { companyId: string; ticketId: string; trigger: CeoCheckWatchTrigger }, now = new Date()): Promise<void> {
  const value: CeoCheckWatch = {
    companyId: input.companyId,
    ticketId: input.ticketId,
    trigger: input.trigger,
    bookedAt: now.toISOString(),
  };
  await db
    .insert(settings)
    .values({ key: KEY(input.ticketId), value })
    .onConflictDoUpdate({ target: settings.key, set: { value } });
}

/** Clear an open booking (e.g. when `fixesLive` is cleared before any check ends). */
export async function clearCeoCheckWatch(db: Db, ticketId: string, onlyTrigger?: CeoCheckWatchTrigger): Promise<void> {
  if (onlyTrigger) {
    await db
      .delete(settings)
      .where(and(eq(settings.key, KEY(ticketId)), sql`${settings.value}->>'trigger' = ${onlyTrigger}`));
    return;
  }
  await db.delete(settings).where(eq(settings.key, KEY(ticketId)));
}

/** Whether a ticket currently has a pending CEO check-end wake booked. */
export async function hasCeoCheckWatch(db: Db, ticketId: string): Promise<boolean> {
  const [row] = await db.select({ key: settings.key }).from(settings).where(eq(settings.key, KEY(ticketId)));
  return !!row;
}

/**
 * Atomically consume the booking when a check finishes with a real outcome (`passed`, `failed`, or `stuck`).
 * Cancelled/superseded checks leave the booking intact so the ticket's real next check still wakes the CEO.
 */
export async function consumeCeoCheckWatch(db: Db, job: Pick<CheckJob, "companyId" | "ticketId" | "state">): Promise<CeoCheckWatch | null> {
  if (job.state !== "passed" && job.state !== "failed" && job.state !== "stuck") return null;
  const [row] = await db.delete(settings).where(eq(settings.key, KEY(job.ticketId))).returning({ value: settings.value });
  const w = row?.value as CeoCheckWatch | undefined;
  if (!w || w.companyId !== job.companyId) return null;
  return w;
}

/** Plain note for the CEO wake when the watched check ends. */
export function ceoCheckWatchNote(
  job: Pick<CheckJob, "id" | "ticketId" | "kind" | "scope" | "state" | "reason" | "logTail">,
  watch: CeoCheckWatch,
  ticket: { number: number | null; title: string; prefix: string | null } | null,
  keptLogChars: number | null,
): string {
  const ref = ticket ? ticketRef(ticket.prefix, ticket.number) : null;
  const label = ref ? `${ref} ("${ticket!.title}")` : ticket ? `"${ticket.title}"` : "this ticket";
  const what = job.kind === "merge" ? "merge check" : `${job.scope} pre-review check`;
  const why = watch.trigger === "prioritise_merge" ? "you moved it to the front" : "it is marked as fixing a live problem";
  const outcome =
    job.state === "passed"
      ? `The ${what} of ${label} passed (${why}).`
      : job.state === "failed"
        ? `The ${what} of ${label} FAILED (${why}): ${job.reason ?? "no reason recorded"}`
        : `The ${what} of ${label} did not finish (${job.state}; ${why}): ${job.reason ?? "no reason recorded"}`;
  if (job.state === "passed") return outcome;
  const where = keptLogChars ? `\n\n${fullLogPointer(job.id, job.ticketId, keptLogChars)}` : "";
  const tail = (job.logTail ? `\n\nEnd of the log:\n${job.logTail.slice(-1500)}` : "") + where;
  return `${outcome}${tail}`;
}
