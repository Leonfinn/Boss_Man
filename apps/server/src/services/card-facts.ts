// BOS-5038: an open card whose linked tickets have moved on since it was raised is marked "may be out of date", with what
// changed, so nobody answers a question about a situation that has gone. The mark wakes nobody, closes nothing and changes
// no button: a card that is certainly dead is closed by card-validity.ts. It has no switch, and it goes away by itself when
// the ticket is back where it was.
//
// What counts as moved on: the ticket is finished, cancelled, merged, parked in Backlog, or has gone into or out of review.
// What doesn't: starting work (Ready to In progress), waiting (Blocked, usually on this very card), and whatever the agent
// that raised the card did with the ticket before that same run ended.
import { and, asc, desc, eq, gt, isNull, lte } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, decisions, runs, ticketTransitions } from "../db/schema.js";
import { cardTickets, holdsLiveRun } from "./card-validity.js";

type Ctx = { type?: string; keptOpen?: unknown; criterionIndexes?: unknown; steps?: unknown; setsUp?: unknown; items?: Array<{ at?: unknown }> };

/** Where a ticket stands, as far as a card about it goes. Null for a state that says nothing by itself. */
function stage(state: string): "work" | "backlog" | "review" | "over" | null {
  if (state === "blocked") return null;
  if (state === "backlog" || state === "review") return state;
  return state === "done" || state === "watching" ? "over" : "work";
}
/** Worded from the state itself, and true whatever came before: a ticket out of Backlog may never have been started. */
const nowWords = (state: string) => (state === "backlog" ? "was moved to Backlog" : state === "review" ? "is now in review" : state === "ready" ? "was moved to Ready" : "is now in progress");

/** How many of the agent's runs before a card are looked at for the one that raised it. A count, not a time: the owner can remove the run time limit, so a run may last any number of days. */
const RUNS_BEFORE_CARD = 200;

/** When the card last said what it says: a question added to it later counts, and so does the rest of the run that raised it. Null while that run goes on. */
async function writtenAt(db: Db, d: typeof decisions.$inferSelect): Promise<Date | null> {
  const items = ((d.context as Ctx).items ?? []).map((i) => (typeof i.at === "string" ? Date.parse(i.at) : NaN)).filter((n) => Number.isFinite(n));
  const said = new Date(Math.max(d.createdAt.getTime(), ...items));
  if (!d.raisedByAgentId) return said;
  // Both reads stay small however long the run history gets, since this runs for every open card on every sweep: the live
  // runs (index runs_live), then only the last runs that started before the card (index runs_agent_started, newest first).
  const [live] = await db.select({ id: runs.id }).from(runs).where(and(eq(runs.companyId, d.companyId), eq(runs.agentId, d.raisedByAgentId), isNull(runs.endedAt), lte(runs.startedAt, said))).limit(1);
  if (live) return null;
  const before = await db.select({ endedAt: runs.endedAt }).from(runs).where(and(eq(runs.agentId, d.raisedByAgentId), lte(runs.startedAt, said))).orderBy(desc(runs.startedAt)).limit(RUNS_BEFORE_CARD);
  return new Date(Math.max(said.getTime(), ...before.map((r) => r.endedAt?.getTime() ?? 0)));
}

/** The state the ticket was in at that time; the current one when its history doesn't say. */
async function stateAt(db: Db, ticketId: string, at: Date, current: string): Promise<string> {
  const [before] = await db.select({ state: ticketTransitions.toState }).from(ticketTransitions).where(and(eq(ticketTransitions.ticketId, ticketId), lte(ticketTransitions.at, at))).orderBy(desc(ticketTransitions.at)).limit(1);
  if (before) return before.state;
  const [after] = await db.select({ state: ticketTransitions.fromState }).from(ticketTransitions).where(and(eq(ticketTransitions.ticketId, ticketId), gt(ticketTransitions.at, at))).orderBy(asc(ticketTransitions.at)).limit(1);
  return after?.state ?? current;
}

/** What has changed about the tickets a card is about, in plain words; null when nothing has. "unknown" while the run that raised it goes on. */
async function changedFacts(db: Db, d: typeof decisions.$inferSelect, prefix: string | null): Promise<string | null | "unknown"> {
  const c = d.context as Ctx;
  // A report card is raised by its ticket finishing, a kept-open card already says its ticket finished (BOS-1755), and a
  // permission card is about what a live run wants to do, not about where its ticket stands.
  if (c.type === "report_ready" || c.keptOpen || (await holdsLiveRun(db, c))) return null;
  const about = await cardTickets(db, d);
  if (!about.length) return null;
  const at = await writtenAt(db, d);
  if (!at) return "unknown";
  // A card with steps, a criterion or a setup is often how a finished ticket is checked, so finishing doesn't date it.
  const outlivesMerge = c.criterionIndexes !== undefined || c.steps !== undefined || c.setsUp !== undefined;
  const changes: string[] = [];
  for (const t of about) {
    const cancelled = t.state === "done" && t.outcome === "cancelled";
    const now = stage(t.state);
    const then = stage(await stateAt(db, t.id, at, t.state)) ?? "work";
    if (!now || now === then || (now === "over" && outlivesMerge && !cancelled)) continue;
    const words = now !== "over" ? nowWords(t.state) : cancelled ? "was cancelled" : t.state === "watching" ? "has been merged" : "is finished";
    changes.push(`${ticketRef(prefix, t.number) ?? "Its ticket"} "${t.title.replace(/\s+/g, " ").slice(0, 80)}" ${words}`);
  }
  if (!changes.length) return null;
  const more = changes.length - 3;
  return `${changes.slice(0, 3).join("; ")}${more > 0 ? `; and ${more} more` : ""}.`;
}

/** One pass over every open card: marks the ones whose facts changed, and takes the mark off the ones where that no longer holds. Returns how many it wrote. */
export async function markStaleCards(db: Db, opts: { now?: () => Date; log?: (line: string) => void } = {}): Promise<number> {
  const open = await db.select({ d: decisions, prefix: companies.ticketPrefix }).from(decisions).innerJoin(companies, eq(companies.id, decisions.companyId)).where(eq(decisions.status, "open"));
  let wrote = 0;
  for (const { d, prefix } of open) {
    try {
      const reason = await changedFacts(db, d, prefix);
      if (reason === "unknown" || reason === d.staleReason) continue;
      await db
        .update(decisions)
        .set(reason ? { staleReason: reason, staleAt: d.staleAt ?? (opts.now ?? (() => new Date()))() } : { staleReason: null, staleAt: null })
        .where(and(eq(decisions.id, d.id), eq(decisions.status, "open")));
      wrote++;
    } catch (err) {
      // One card that can't be read must not keep the others from being checked.
      opts.log?.(`checking whether card ${d.id} is out of date failed: ${(err as Error).message}`);
    }
  }
  return wrote;
}
