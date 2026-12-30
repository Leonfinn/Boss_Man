// BOS-5038: an open card whose linked tickets have moved on since it was raised is marked "may be out of date", with what
// changed, so nobody answers a question about a situation that has gone. The mark wakes nobody, closes nothing and changes
// no button: a card that is certainly dead is closed by card-validity.ts. It has no switch, and it goes away by itself when
// the ticket is back where it was.
//
// What counts as moved on: the ticket is finished, cancelled, merged, parked in Backlog, or has gone into or out of review.
// What doesn't: starting work (Ready to In progress), waiting (Blocked, usually on this very card), and whatever the agent
// that raised the card did with the ticket before that same run ended.
//
// It runs on every sweep, so everything is read for all open cards together: the number of reads never grows with the cards.
import { and, eq, sql } from "drizzle-orm";
import { stateWords, stateWordsInSentence, ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, decisions } from "../db/schema.js";
import { cardsHoldingLiveRun, ticketsOfCards } from "./card-validity.js";

type Card = typeof decisions.$inferSelect;
type About = Awaited<ReturnType<typeof ticketsOfCards>> extends Map<string, infer T> ? T : never;
type Ctx = { type?: string; keptOpen?: unknown; criterionIndexes?: unknown; steps?: unknown; setsUp?: unknown; items?: Array<{ at?: unknown }> };

const rowsOf = <T>(r: unknown): T[] => (Array.isArray(r) ? (r as T[]) : ((r as { rows?: T[] }).rows ?? []));

/** Where a ticket stands, as far as a card about it goes. Null for a state that says nothing by itself. */
function stage(state: string): "work" | "backlog" | "review" | "over" | null {
  if (state === "blocked") return null;
  if (state === "backlog" || state === "review") return state;
  return state === "done" || state === "watching" ? "over" : "work";
}
/** Worded from the state itself, and true whatever came before: a ticket out of Backlog may never have been started. */
const nowWords = (state: string) =>
  state === "backlog" || state === "ready" ? `was moved to ${stateWords(state)}` : `is now ${stateWordsInSentence(state)}`;

/** How many of the agent's runs before a card are looked at for the one that raised it. A count, not a time: the owner can remove the run time limit, so a run may last any number of days. */
const RUNS_BEFORE_CARD = 200;

/** When the card itself last said something: a question added to it later counts. In milliseconds. */
function saidAt(d: Card): number {
  const items = ((d.context as Ctx).items ?? []).map((i) => (typeof i.at === "string" ? Date.parse(i.at) : NaN)).filter((n) => Number.isFinite(n));
  return Math.max(d.createdAt.getTime(), ...items);
}

/**
 * When each card last said what it says, in milliseconds: saidAt, or the end of the run that raised it when that is later.
 * A card whose raising run still goes on has no entry. One read for all the cards, and small for each however long the run
 * history gets: the live runs (index runs_live), then only the last runs that started before the card (index
 * runs_agent_started, newest first).
 */
async function writtenAt(db: Db, cards: Array<{ d: Card; said: number }>): Promise<Map<string, number>> {
  const out = new Map(cards.map(({ d, said }) => [d.id, said]));
  const raised = cards.filter(({ d }) => d.raisedByAgentId);
  if (!raised.length) return out;
  const rows = rowsOf<{ id: string; live: boolean; ended: number | null }>(
    await db.execute(sql`
      select k.id,
        exists (select 1 from runs r where r.company_id = k.company_id and r.agent_id = k.agent_id and r.ended_at is null and r.started_at <= to_timestamp(k.said / 1000)) as live,
        (select floor(extract(epoch from max(b.ended_at)) * 1000)::float8
          from (select r.ended_at from runs r where r.agent_id = k.agent_id and r.started_at <= to_timestamp(k.said / 1000) order by r.started_at desc limit ${RUNS_BEFORE_CARD}) b) as ended
      from (values ${sql.join(raised.map(({ d, said }) => sql`(${d.id}::uuid, ${d.companyId}::uuid, ${d.raisedByAgentId}::uuid, ${said}::float8)`), sql`, `)}) k(id, company_id, agent_id, said)
    `),
  );
  for (const r of rows) {
    if (r.live) out.delete(r.id);
    else out.set(r.id, Math.max(out.get(r.id)!, r.ended ?? 0));
  }
  return out;
}

const stateKey = (cardId: string, ticketId: string) => `${cardId}:${ticketId}`;

/** The state each card's tickets were in when the card was written, in one read. No entry when a ticket's history doesn't say. */
async function statesThen(db: Db, wanted: Array<{ cardId: string; ticketId: string; at: number }>): Promise<Map<string, string>> {
  if (!wanted.length) return new Map();
  const rows = rowsOf<{ cardId: string; ticketId: string; state: string | null }>(
    await db.execute(sql`
      select k.card_id as "cardId", k.ticket_id as "ticketId",
        coalesce(
          (select t.to_state from ticket_transitions t where t.ticket_id = k.ticket_id and t.at <= to_timestamp(k.at / 1000) order by t.at desc limit 1),
          (select t.from_state from ticket_transitions t where t.ticket_id = k.ticket_id and t.at > to_timestamp(k.at / 1000) order by t.at asc limit 1)
        ) as state
      from (values ${sql.join(wanted.map((w) => sql`(${w.cardId}::uuid, ${w.ticketId}::uuid, ${w.at}::float8)`), sql`, `)}) k(card_id, ticket_id, at)
    `),
  );
  return new Map(rows.flatMap((r) => (r.state ? [[stateKey(r.cardId, r.ticketId), r.state] as const] : [])));
}

/** What has changed about the tickets a card is about, in plain words; null when nothing has. */
function changedFacts(d: Card, prefix: string | null, about: About, then: Map<string, string>): string | null {
  const c = d.context as Ctx;
  // A card with steps, a criterion or a setup is often how a finished ticket is checked, so finishing doesn't date it.
  const outlivesMerge = c.criterionIndexes !== undefined || c.steps !== undefined || c.setsUp !== undefined;
  const changes: string[] = [];
  for (const t of about) {
    const cancelled = t.state === "done" && t.outcome === "cancelled";
    const now = stage(t.state);
    const before = stage(then.get(stateKey(d.id, t.id)) ?? t.state) ?? "work";
    if (!now || now === before || (now === "over" && outlivesMerge && !cancelled)) continue;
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
  // One card that can't be read must not keep the others from being checked.
  const failed = (d: Card, err: unknown) => opts.log?.(`checking whether card ${d.id} is out of date failed: ${(err as Error).message}`);
  const cards = open.flatMap(({ d, prefix }) => {
    try {
      return [{ d, prefix, said: saidAt(d) }];
    } catch (err) {
      failed(d, err);
      return [];
    }
  });
  // A report card is raised by its ticket finishing, a kept-open card already says its ticket finished (BOS-1755), and a
  // permission card is about what a live run wants to do, not about where its ticket stands: none of them goes out of date.
  const holding = await cardsHoldingLiveRun(db, cards.map(({ d }) => d));
  const judged = cards.filter(({ d }) => (d.context as Ctx).type !== "report_ready" && !(d.context as Ctx).keptOpen && !holding.has(d.id));
  const tickets = await ticketsOfCards(db, judged.map(({ d }) => d));
  const written = await writtenAt(db, judged.filter(({ d }) => tickets.has(d.id)));
  const then = await statesThen(db, [...written].flatMap(([cardId, at]) => tickets.get(cardId)!.map((t) => ({ cardId, ticketId: t.id, at }))));
  let wrote = 0;
  for (const { d, prefix } of cards) {
    const about = tickets.get(d.id);
    // Nothing is said while the run that raised the card goes on.
    if (about && !written.has(d.id)) continue;
    try {
      const reason = about ? changedFacts(d, prefix, about, then) : null;
      if (reason === d.staleReason) continue;
      await db
        .update(decisions)
        .set(reason ? { staleReason: reason, staleAt: d.staleAt ?? (opts.now ?? (() => new Date()))() } : { staleReason: null, staleAt: null })
        .where(and(eq(decisions.id, d.id), eq(decisions.status, "open")));
      wrote++;
    } catch (err) {
      failed(d, err);
    }
  }
  return wrote;
}
