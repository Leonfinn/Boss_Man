/**
 * BOS-3671: the known-failures record. A check failure whose cause an agent already found carries that cause and fix on the
 * next ticket's bounce message, as one "Seen before" line, so nobody diagnoses the same flaky test or machine fault again.
 *
 * What identifies a failure is in known-failure-signature.ts. Matching is exact: this version does not look for failures that are
 * only alike, and a failure whose log shows nothing specific has no signature, so it is neither recorded nor matched.
 *
 * Clean-up: at most KNOWN_FAILURES_MAX rows per company (about 0.5 MB with causes and fixes at their 300-character limit); a row
 * not matched (or recorded) in KNOWN_FAILURES_DAYS days is dropped on the next record or match. Recording past the cap drops the
 * row matched longest ago and the CEO is woken (at most once a day) with the count and what was dropped.
 */
import { and, asc, desc, eq, gte, lt, sql } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, checkJobs, companies, knownFailures, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { CHECK_FAILURE_KIND } from "./check-failure-key.js";
import { logSignature } from "./known-failure-signature.js";

export const KNOWN_FAILURES_MAX = 500;
export const KNOWN_FAILURES_DAYS = 90;
export const KNOWN_FAILURE_TEXT_MAX = 300;
/** Activity kind of the "passed 500 rows" alert; also how the once-a-day limit is read. */
export const KNOWN_FAILURES_FULL_KIND = "known_failures_full";
const DAY_MS = 24 * 3_600_000;

/** A cause or fix as it is kept: one line, so the "Seen before" line on another agent's bounce is one line too. */
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, KNOWN_FAILURE_TEXT_MAX);

export type KnownFailure = { cause: string; fix: string; foundRef: string | null };

/** The one line a bounce message gains when its failure is known. */
export function seenBeforeLine(k: KnownFailure): string {
  const end = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`);
  return `Seen before: ${end(oneLine(k.cause))} Fix: ${end(oneLine(k.fix))}${k.foundRef ? ` Found on ${k.foundRef}.` : ""}`;
}

async function pruneOld(db: Db, companyId: string, now: Date): Promise<void> {
  await db.delete(knownFailures).where(and(eq(knownFailures.companyId, companyId), lt(knownFailures.lastMatchedAt, new Date(now.getTime() - KNOWN_FAILURES_DAYS * DAY_MS))));
}

export async function refOf(db: Db, companyId: string, ticketId: string | null): Promise<string | null> {
  if (!ticketId) return null;
  const [r] = await db.select({ n: tickets.number, p: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, companyId)));
  return r ? ticketRef(r.p, r.n) : null;
}

/**
 * The record for a failed check's signature, or null. A match counts as use: its last-matched time moves to now, so a record that
 * keeps matching is never dropped. Never throws: a bounce must go out as before whatever happens here.
 */
export async function matchKnownFailure(db: Db, companyId: string, signature: string | null, now: Date = new Date()): Promise<KnownFailure | null> {
  if (!signature) return null;
  try {
    await pruneOld(db, companyId, now);
    const [row] = await db
      .update(knownFailures)
      .set({ lastMatchedAt: now })
      .where(and(eq(knownFailures.companyId, companyId), eq(knownFailures.signature, signature)))
      .returning({ cause: knownFailures.cause, fix: knownFailures.fix, foundTicketId: knownFailures.foundTicketId });
    if (!row) return null;
    return { cause: row.cause, fix: row.fix, foundRef: await refOf(db, companyId, row.foundTicketId) };
  } catch (err) {
    console.warn(`known failures: matching a failed check failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * The signature to record for a ticket's failed check: of one job when a jobId is given, else of the ticket's newest failure (any
 * source: the gate's check, GitHub CI at the gate, a quick check before review), found through BOS-3247's activity row. The
 * signature the bounce matched on is kept in that row for the two gate failures; otherwise it is read from the job's log tail, as
 * the bounce before review reads it. "none" when there is no such failed check, "unspecific" when its log identifies nothing.
 */
export async function failureSignatureFor(db: Db, companyId: string, ticketId: string, jobId?: string | null): Promise<{ signature: string } | "none" | "unspecific"> {
  const [row] = await db
    .select({ signature: sql<string | null>`${activity.detail}->>'signature'`, jobId: sql<string | null>`${activity.detail}->>'jobId'` })
    .from(activity)
    .where(and(eq(activity.companyId, companyId), eq(activity.ticketId, ticketId), eq(activity.kind, CHECK_FAILURE_KIND), ...(jobId ? [sql`${activity.detail}->>'jobId' = ${jobId}`] : [])))
    .orderBy(desc(activity.at))
    .limit(1);
  if (row?.signature) return { signature: row.signature };
  const id = jobId ?? row?.jobId;
  if (!id) return row ? "unspecific" : "none";
  const [job] = await db.select({ tail: checkJobs.logTail }).from(checkJobs).where(and(eq(checkJobs.id, id), eq(checkJobs.companyId, companyId), eq(checkJobs.ticketId, ticketId), eq(checkJobs.state, "failed")));
  if (!job) return "none";
  const signature = logSignature(job.tail ?? "");
  return signature ? { signature } : "unspecific";
}

export type RecordResult = { cause: string; fix: string; updated: boolean; dropped: string[]; ceoWoken: boolean };

/**
 * Records (or updates) the cause and fix of a failure signature. Past KNOWN_FAILURES_MAX rows the ones matched longest ago are dropped
 * and the CEO is woken, at most once a day, through `wakeCeo`.
 */
export async function recordKnownFailure(
  db: Db,
  input: { companyId: string; signature: string; cause: string; fix: string; foundTicketId: string | null; agentId: string | null; now?: Date },
  deps: { wakeCeo?: (ceoAgentId: string, note: string) => Promise<unknown> } = {},
): Promise<RecordResult> {
  const now = input.now ?? new Date();
  const { signature } = input;
  const cause = oneLine(input.cause);
  const fix = oneLine(input.fix);
  await pruneOld(db, input.companyId, now);
  const [had] = await db.select({ id: knownFailures.id }).from(knownFailures).where(and(eq(knownFailures.companyId, input.companyId), eq(knownFailures.signature, signature)));
  await db
    .insert(knownFailures)
    .values({ companyId: input.companyId, signature, cause, fix, foundTicketId: input.foundTicketId, recordedByAgentId: input.agentId, lastMatchedAt: now, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({ target: [knownFailures.companyId, knownFailures.signature], set: { cause, fix, foundTicketId: input.foundTicketId, recordedByAgentId: input.agentId, lastMatchedAt: now, updatedAt: now } });
  const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(knownFailures).where(eq(knownFailures.companyId, input.companyId))) as [{ n: number }];
  const over = n - KNOWN_FAILURES_MAX;
  let dropped: string[] = [];
  let ceoWoken = false;
  if (over > 0) {
    const victims = await db
      .select({ id: knownFailures.id, signature: knownFailures.signature })
      .from(knownFailures)
      .where(and(eq(knownFailures.companyId, input.companyId), sql`${knownFailures.signature} <> ${signature}`))
      .orderBy(asc(knownFailures.lastMatchedAt), asc(knownFailures.createdAt))
      .limit(over);
    for (const v of victims) await db.delete(knownFailures).where(eq(knownFailures.id, v.id));
    dropped = victims.map((v) => v.signature);
    ceoWoken = await alertFull(db, input.companyId, n, dropped, now, deps.wakeCeo);
  }
  return { cause, fix, updated: !!had, dropped, ceoWoken };
}

/** The table passed its cap: one activity row each time, and the CEO woken at most once a day. */
async function alertFull(db: Db, companyId: string, rows: number, dropped: string[], now: Date, wakeCeo?: (ceoAgentId: string, note: string) => Promise<unknown>): Promise<boolean> {
  const [recent] = await db
    .select({ id: activity.id })
    .from(activity)
    .where(and(eq(activity.companyId, companyId), eq(activity.kind, KNOWN_FAILURES_FULL_KIND), gte(activity.at, new Date(now.getTime() - DAY_MS))))
    .limit(1);
  const summary = `The known-failures record passed ${KNOWN_FAILURES_MAX} rows (${rows}); the one matched longest ago was dropped: ${dropped.map((d) => d.slice(0, 160)).join("; ")}.`;
  await record(db, { companyId, kind: KNOWN_FAILURES_FULL_KIND, summary: summary.slice(0, 1000), detail: { rows, dropped }, at: now });
  if (recent || !wakeCeo) return false;
  const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
  if (!ceo) return false;
  await wakeCeo(
    ceo.id,
    `${summary} Each record is a check failure's cause and fix (tickets record_failure); ${KNOWN_FAILURES_MAX} is the ceiling, and records not matched in ${KNOWN_FAILURES_DAYS} days drop by themselves. So many live records usually means one fault recorded under many signatures, or failures that should be fixed rather than recorded: look at what is being recorded and file a ticket for the commonest. This alert is sent at most once a day.`,
  );
  return true;
}
