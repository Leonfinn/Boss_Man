// BOS-3715: a ticket that is "Passed, held" or Blocked shows its whole wait chain to the end, not just the
// next link. Brains found 19 of the owner's 61 step-ins were for work that was "built, not live": finished
// tickets held behind a queue of others, and the ticket page named only the first. Here the chain is walked
// from the waits-on links Boss Man already keeps (ticket_dependencies), so the page can name every link, its
// state and who is on it. And when three or more finished tickets wait on one open ticket, that ticket is the
// real bottleneck: this marks it urgent and tells the CEO once, so it sorts to the top of the Merge queue.
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, companies, decisions, engagements, tickets, ticketDependencies } from "../db/schema.js";
import { ticketBlockerFinished } from "./ticket-links.js";
import { record } from "./activity.js";

/** One link of a ticket's wait chain: a ticket (with its state and assignee) or a card/engagement it waits on. */
export type WaitChainLink = {
  kind: "ticket" | "engagement" | "decision";
  id: string;
  ref: string | null;
  title: string;
  state: string;
  /** The agent on the ticket (its name), null when nobody is assigned or it isn't a ticket. */
  assignee: string | null;
  open: boolean;
  until?: "merged" | "done";
  /** How many links from the ticket the owner is looking at (1 is the direct blocker). */
  depth: number;
  /** The link this one waits on, if it is itself held by another ticket: its depth + 1. */
  link: string;
};

const MAX_DEPTH = 12;

/**
 * The whole chain the ticket waits on, to the end. It follows each open ticket blocker to what holds it, level by
 * level, so a four-link chain (A waits on B, B on C, C on D) names every one. A finished blocker stays as the
 * final link of its branch (it is why the branch stops); a cycle or a very long chain stops at MAX_DEPTH.
 */
export async function waitChain(db: Db, ticketId: string): Promise<{ links: WaitChainLink[]; chainEnds: boolean }> {
  const links: WaitChainLink[] = [];
  const seen = new Set<string>([ticketId]);
  let frontier = [ticketId];
  for (let depth = 1; depth <= MAX_DEPTH && frontier.length; depth++) {
    const deps = await db
      .select({
        blockerTicketId: ticketDependencies.blockerTicketId,
        blockerEngagementId: ticketDependencies.blockerEngagementId,
        blockerDecisionId: ticketDependencies.blockerDecisionId,
        until: ticketDependencies.until,
      })
      .from(ticketDependencies)
      .where(inArray(ticketDependencies.blockedTicketId, frontier));
    if (!deps.length) return { links, chainEnds: true };
    const tIds = [...new Set(deps.flatMap((d) => (d.blockerTicketId ? [d.blockerTicketId] : [])))];
    const eIds = [...new Set(deps.flatMap((d) => (d.blockerEngagementId ? [d.blockerEngagementId] : [])))];
    const dIds = [...new Set(deps.flatMap((d) => (d.blockerDecisionId ? [d.blockerDecisionId] : [])))];
    const cardRows = eIds.length ? await db.select({ id: engagements.id, title: engagements.title, status: engagements.status }).from(engagements).where(inArray(engagements.id, eIds)) : [];
    const decisionRows = dIds.length ? await db.select({ id: decisions.id, question: decisions.question, status: decisions.status }).from(decisions).where(inArray(decisions.id, dIds)) : [];
    const rowTickets = tIds.length
      ? await db
          .select({ id: tickets.id, number: tickets.number, title: tickets.title, state: tickets.systemState, mergeCommit: tickets.mergeCommit, assignee: agents.name, companyId: tickets.companyId })
          .from(tickets)
          .leftJoin(agents, eq(agents.id, tickets.assigneeAgentId))
          .where(inArray(tickets.id, tIds))
      : [];
    const companyIds = [...new Set(rowTickets.map((r) => r.companyId))];
    const prefixes = companyIds.length ? await db.select({ id: companies.id, prefix: companies.ticketPrefix }).from(companies).where(inArray(companies.id, companyIds)) : [];
    const prefixOf = (companyId: string) => prefixes.find((p) => p.id === companyId)?.prefix ?? null;
    const next: string[] = [];
    for (const d of deps) {
      if (d.blockerTicketId) {
        // A cycle back onto a ticket already in the chain is not named twice: it would read as an endless wait.
        if (seen.has(d.blockerTicketId)) continue;
        const b = rowTickets.find((r) => r.id === d.blockerTicketId);
        if (!b) continue;
        const open = !ticketBlockerFinished({ ticketState: b.state, mergeCommit: b.mergeCommit, until: d.until });
        links.push({ kind: "ticket", id: b.id, ref: ticketRef(prefixOf(b.companyId), b.number), title: b.title, state: b.state, assignee: b.assignee ?? null, open, until: d.until, depth, link: `#/tickets/${b.id}` });
        if (open) next.push(b.id);
      } else if (d.blockerEngagementId) {
        const e = cardRows.find((r) => r.id === d.blockerEngagementId);
        links.push({ kind: "engagement", id: d.blockerEngagementId, ref: null, title: e?.title ?? "Another company's work", state: e?.status ?? "open", assignee: null, open: (e?.status ?? "open") !== "signed_off", depth, link: `#/engagements/${d.blockerEngagementId}` });
      } else if (d.blockerDecisionId) {
        const q = decisionRows.find((r) => r.id === d.blockerDecisionId);
        links.push({ kind: "decision", id: d.blockerDecisionId, ref: null, title: q?.question ?? "Your decision", state: q?.status ?? "open", assignee: "The owner", open: (q?.status ?? "open") === "open", depth, link: `#/decisions/${d.blockerDecisionId}` });
      }
    }
    if (!next.length) return { links, chainEnds: true };
    for (const id of next) seen.add(id);
    frontier = next;
  }
  return { links, chainEnds: false };
}

/** What one ticket has waiting on it: how many of them are finished (approved, held) and which are open. */
export type CrowdedBlocker = { ticketId: string; companyId: string; waitingFinished: number; waitingRefs: string[] };

/**
 * The open tickets that three or more finished tickets are waiting on (BOS-3715): finished meaning the waiting
 * ticket is approved and in review (or a done one that still holds a link), so approving it didn't land because
 * this one ticket is the bottleneck. Excludes tickets that are paused, and tickets that are themselves done.
 */
export async function crowdedBlockers(db: Db): Promise<CrowdedBlocker[]> {
  // A waiting ticket counts as finished when it is approved and in review: that is exactly the "built, not live"
  // case (its approval hasn't landed the work because the blocker holds it). A Done ticket's link is already spent.
  const rows = await db
    .select({ blockerId: ticketDependencies.blockerTicketId, waitingId: ticketDependencies.blockedTicketId })
    .from(ticketDependencies)
    .innerJoin(tickets, eq(tickets.id, ticketDependencies.blockedTicketId))
    .where(and(eq(tickets.systemState, "review"), isNotNull(ticketDependencies.blockerTicketId)));
  const blockerIds = [...new Set(rows.flatMap((r) => (r.blockerId ? [r.blockerId] : [])))];
  if (!blockerIds.length) return [];
  const blockers = await db
    .select({ id: tickets.id, number: tickets.number, companyId: tickets.companyId, state: tickets.systemState, paused: companies.paused })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(inArray(tickets.id, blockerIds));
  const open = blockers.filter((b) => b.state !== "done" && !b.paused);
  const byId = new Map(open.map((b) => [b.id, b]));
  const counts = new Map<string, Set<string>>(); // not state: built fresh for this pass, thrown away with the result
  for (const r of rows) {
    // A ticket that waits on itself is no chain.
    if (!r.blockerId || r.blockerId === r.waitingId || !byId.has(r.blockerId)) continue;
    const set = counts.get(r.blockerId) ?? new Set<string>();
    set.add(r.waitingId);
    counts.set(r.blockerId, set);
  }
  return [...counts.entries()]
    .filter(([, waiting]) => waiting.size >= 3)
    .map(([ticketId, waiting]) => {
      const b = byId.get(ticketId)!;
      return { ticketId, companyId: b.companyId, waitingFinished: waiting.size, waitingRefs: [...waiting] };
    });
}

export type CrowdedDeps = {
  wake: (input: { agentId: string; ticketId?: string | null; reason: string; note?: string | null; priority?: number }) => Promise<unknown>;
};

/** The CEO of a company (the one that reads a "this ticket is the bottleneck" note), or null when there isn't one. */
async function ceoOf(db: Db, companyId: string): Promise<string | null> {
  const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
  return ceo?.id ?? null;
}

const ALREADY_KIND = "blocker_raised";

/**
 * BOS-3715 sweep step: for each open ticket three or more finished ones wait on, mark it urgent (unless it is
 * already) and tell the CEO once. "Once" is kept in the activity log: an activity row of ALREADY_KIND for that
 * ticket means it was already raised, so a ticket that stays crowded doesn't page the CEO every minute.
 */
export async function raiseCrowdedBlockers(db: Db, deps: CrowdedDeps): Promise<{ marked: number; told: number }> {
  const crowded = await crowdedBlockers(db);
  let marked = 0;
  let told = 0;
  for (const c of crowded) {
    const [b] = await db.select({ urgent: tickets.urgent }).from(tickets).where(eq(tickets.id, c.ticketId));
    if (!b) continue;
    if (!b.urgent) {
      await db.update(tickets).set({ urgent: true }).where(eq(tickets.id, c.ticketId));
      marked++;
    }
    const [seen] = await db
      .select({ id: activity.id })
      .from(activity)
      .where(and(eq(activity.ticketId, c.ticketId), eq(activity.kind, ALREADY_KIND)))
      .limit(1);
    if (seen) continue;
    await record(db, { companyId: c.companyId, ticketId: c.ticketId, kind: ALREADY_KIND, summary: `${c.waitingFinished} finished tickets wait on this one` });
    const ceo = await ceoOf(db, c.companyId);
    if (!ceo) continue;
    await deps.wake({
      agentId: ceo,
      ticketId: c.ticketId,
      reason: "blocker marked urgent",
      note: `${c.waitingFinished} finished tickets are held behind this one, so approving them hasn't landed the work. It has been marked urgent and sorts to the top of the Merge queue. Make sure it is moving: if it is waiting on a fix, chase that; if it needs a decision, raise it.`,
    });
    told++;
  }
  return { marked, told };
}
