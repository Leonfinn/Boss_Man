// BOS-3715: a ticket that is "Passed, held" or Blocked shows its whole wait chain to the end, not just the
// next link. Brains found 19 of the owner's 61 step-ins were for work that was "built, not live": finished
// tickets held behind a queue of others, and the ticket page named only the first. Here the chain is walked
// from the waits-on links Boss Man already keeps (ticket_dependencies and an open review hold's waits), so the
// page can name every link, its state and who is on it. And when three or more finished tickets wait on one
// open ticket, that ticket is the real bottleneck: this marks it urgent and tells the CEO once, so it shows at
// the top of the Merge queue.
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { ticketRef, type ReviewStage } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, companies, decisions, engagements, reviewHolds, reviewHoldWaits, tickets, ticketDependencies } from "../db/schema.js";
import { linkFinished, remergingBlockers } from "./ticket-links.js";
import { ticketLaneFacts } from "./ticket-lane.js";
import { heldTicketIds, ticketInForce } from "./review-holds.js";
import { passedReviewTickets } from "./review-kinds.js";
import { record } from "./activity.js";
import { tellOnce, type Told } from "./tell-once.js";
import { retierWaiting } from "./merge-train.js";

/** One link of a ticket's wait chain: a ticket (with its state and assignee) or a card/engagement it waits on. */
export type WaitChainLink = {
  kind: "ticket" | "engagement" | "decision";
  id: string;
  ref: string | null;
  title: string;
  state: string;
  /** BOS-3711: the same lane facts the Board and ticket page's "belongs on" line use, so a blocker waiting on the owner reads "waiting for you" here too. Absent on a card or an older server. */
  reviewStage?: ReviewStage | null;
  waitingOnOwner?: boolean;
  /** The agent on the ticket (its name), or the owner on a card; null when nobody is assigned or it isn't a ticket. */
  assignee: string | null;
  open: boolean;
  until?: "merged" | "done";
  /** How many links from the ticket the owner is looking at (1 is the direct blocker). */
  depth: number;
  /** Link to the ticket, card or engagement. */
  link: string;
};

const MAX_DEPTH = 12;

/** One raw wait on a ticket: from its waits-on links or from its open hold. */
type RawWait = {
  waitingTicketId: string;
  kind: "ticket" | "engagement" | "decision";
  id: string;
  until: "merged" | "done";
  /** A hold's wait: it lasts until the blocker is in force (a merge-check fix must also be live). */
  fromHold: boolean;
};

/**
 * Every wait a ticket has, from both places Boss Man stores them: its waits-on links (ticket_dependencies) and
 * the waits of its open review hold (review_hold_waits, where a reviewer's "Passed, held" and Boss Man's own
 * holds record what they wait for). Without the second, the common "Passed, held" case showed no chain.
 */
async function waitsOfTickets(db: Db, ticketIds: string[]): Promise<RawWait[]> {
  if (!ticketIds.length) return [];
  const [deps, holds] = await Promise.all([
    db
      .select({
        blockedTicketId: ticketDependencies.blockedTicketId,
        blockerTicketId: ticketDependencies.blockerTicketId,
        blockerEngagementId: ticketDependencies.blockerEngagementId,
        blockerDecisionId: ticketDependencies.blockerDecisionId,
        until: ticketDependencies.until,
      })
      .from(ticketDependencies)
      .where(inArray(ticketDependencies.blockedTicketId, ticketIds)),
    db.select({ id: reviewHolds.id, ticketId: reviewHolds.ticketId }).from(reviewHolds).where(and(eq(reviewHolds.status, "open"), inArray(reviewHolds.ticketId, ticketIds))),
  ]);
  const out: RawWait[] = [];
  for (const d of deps) {
    if (d.blockerTicketId) out.push({ waitingTicketId: d.blockedTicketId, kind: "ticket", id: d.blockerTicketId, until: d.until === "done" ? "done" : "merged", fromHold: false });
    else if (d.blockerEngagementId) out.push({ waitingTicketId: d.blockedTicketId, kind: "engagement", id: d.blockerEngagementId, until: "done", fromHold: false });
    else if (d.blockerDecisionId) out.push({ waitingTicketId: d.blockedTicketId, kind: "decision", id: d.blockerDecisionId, until: "done", fromHold: false });
  }
  if (holds.length) {
    const holdToTicket = new Map(holds.map((h) => [h.id, h.ticketId]));
    const waitRows = await db
      .select({ holdId: reviewHoldWaits.holdId, blockerTicketId: reviewHoldWaits.blockerTicketId, blockerDecisionId: reviewHoldWaits.blockerDecisionId })
      .from(reviewHoldWaits)
      .where(inArray(reviewHoldWaits.holdId, holds.map((h) => h.id)));
    for (const w of waitRows) {
      const waitingTicketId = holdToTicket.get(w.holdId);
      if (!waitingTicketId) continue;
      if (w.blockerTicketId) out.push({ waitingTicketId, kind: "ticket", id: w.blockerTicketId, until: "merged", fromHold: true });
      else if (w.blockerDecisionId) out.push({ waitingTicketId, kind: "decision", id: w.blockerDecisionId, until: "done", fromHold: true });
    }
  }
  return out;
}

type BlockerTicketRow = {
  id: string;
  number: number | null;
  title: string;
  state: (typeof tickets.$inferSelect)["systemState"];
  mergeCommit: string | null;
  mergedAt: Date | null;
  assignee: string | null;
  companyId: string;
  projectId: string;
  risk: (typeof tickets.$inferSelect)["risk"];
  checkHoldAt: Date | null;
  reviewHeldAt: Date | null;
  pullRequestUrl: string | null;
  prefix: string | null;
  fixesMergeCheck: boolean;
  paused: boolean | null;
};

async function loadBlockerTickets(db: Db, ids: string[]): Promise<BlockerTicketRow[]> {
  if (!ids.length) return [];
  return db
    .select({
      id: tickets.id,
      number: tickets.number,
      title: tickets.title,
      state: tickets.systemState,
      mergeCommit: tickets.mergeCommit,
      mergedAt: tickets.mergedAt,
      assignee: agents.name,
      companyId: tickets.companyId,
      projectId: tickets.projectId,
      risk: tickets.risk,
      checkHoldAt: tickets.checkHoldAt,
      reviewHeldAt: tickets.reviewHeldAt,
      pullRequestUrl: tickets.pullRequestUrl,
      prefix: companies.ticketPrefix,
      fixesMergeCheck: tickets.fixesMergeCheck,
      paused: companies.paused,
    })
    .from(tickets)
    .leftJoin(agents, eq(agents.id, tickets.assigneeAgentId))
    .leftJoin(companies, eq(companies.id, tickets.companyId))
    .where(inArray(tickets.id, ids));
}

/** Whether a ticket blocker still holds the waiter; a hold's wait on a merge-check fix also waits until the fix is live. */
async function ticketWaitFinished(db: Db, w: RawWait, b: BlockerTicketRow, remerging: Set<string>, inForce: Map<string, boolean>): Promise<boolean> {
  let finished = linkFinished({ blockerId: b.id, ticketState: b.state, mergeCommit: b.mergeCommit, until: w.until }, remerging);
  if (finished && w.fromHold && b.fixesMergeCheck) {
    if (!inForce.has(b.id)) inForce.set(b.id, await ticketInForce(db, b.id, w.until));
    finished = inForce.get(b.id)!;
  }
  return finished;
}

/**
 * The whole chain the ticket waits on, to the end. It follows each open ticket blocker to what holds it, level by
 * level, from both its waits-on links and its open hold's waits, so a four-link chain (A waits on B, B on C, C on D)
 * names every one. A finished blocker stays as the final link of its branch (it is why the branch stops); a cycle,
 * a repeated link (a diamond) or a very long chain stops at MAX_DEPTH.
 */
export async function waitChain(db: Db, ticketId: string): Promise<{ links: WaitChainLink[]; chainEnds: boolean }> {
  const links: WaitChainLink[] = [];
  const seenLinks = new Set<string>([`ticket:${ticketId}`]);
  let frontier = [ticketId];
  // not state: memo per call, so one chain reads a merge-check fix's force once
  const inForce = new Map<string, boolean>();
  for (let depth = 1; depth <= MAX_DEPTH && frontier.length; depth++) {
    const allWaits = await waitsOfTickets(db, frontier);
    if (!allWaits.length) return { links, chainEnds: true };
    // One link per blocker, even when two tickets in the same level wait on it (a diamond) or a link and a hold name it.
    const waits = new Map<string, RawWait>();
    for (const w of allWaits) {
      const key = `${w.kind}:${w.id}`;
      const have = waits.get(key);
      if (!have) waits.set(key, { ...w });
      else {
        have.fromHold = have.fromHold || w.fromHold;
        if (w.until === "done") have.until = "done";
      }
    }
    const tIds = [...new Set([...waits.values()].flatMap((w) => (w.kind === "ticket" ? [w.id] : [])))];
    const eIds = [...new Set([...waits.values()].flatMap((w) => (w.kind === "engagement" ? [w.id] : [])))];
    const dIds = [...new Set([...waits.values()].flatMap((w) => (w.kind === "decision" ? [w.id] : [])))];
    const [engagementRows, decisionRows, blockerRows] = await Promise.all([
      eIds.length ? db.select({ id: engagements.id, title: engagements.title, status: engagements.status }).from(engagements).where(inArray(engagements.id, eIds)) : [],
      dIds.length ? db.select({ id: decisions.id, question: decisions.question, status: decisions.status }).from(decisions).where(inArray(decisions.id, dIds)) : [],
      loadBlockerTickets(db, tIds),
    ]);
    const waitedUntilMerged = new Set([...waits.values()].filter((w) => w.kind === "ticket" && w.until === "merged").map((w) => w.id));
    // BOS-3711: word each ticket blocker from the same lane facts as the Board (an owner wait is "waiting for you").
    const laneFacts = await ticketLaneFacts(
      db,
      blockerRows.map((b) => ({ id: b.id, systemState: b.state, companyId: b.companyId, projectId: b.projectId, risk: b.risk, checkHoldAt: b.checkHoldAt, reviewHeldAt: b.reviewHeldAt, pullRequestUrl: b.pullRequestUrl })),
    );
    const remerging = await remergingBlockers(
      db,
      blockerRows.filter((b) => waitedUntilMerged.has(b.id)).map((b) => ({ id: b.id, systemState: b.state, mergeCommit: b.mergeCommit, mergedAt: b.mergedAt })),
    );
    const next: string[] = [];
    for (const w of waits.values()) {
      const key = `${w.kind}:${w.id}`;
      if (seenLinks.has(key)) continue;
      if (w.kind === "ticket") {
        const b = blockerRows.find((r) => r.id === w.id);
        if (!b) continue;
        const open = !(await ticketWaitFinished(db, w, b, remerging, inForce));
        const lane = laneFacts.get(b.id);
        seenLinks.add(key);
        links.push({
          kind: "ticket",
          id: b.id,
          ref: ticketRef(b.prefix, b.number),
          title: b.title,
          state: b.state,
          reviewStage: lane?.reviewStage ?? null,
          waitingOnOwner: lane?.waitingOnOwner ?? false,
          assignee: b.assignee ?? null,
          open,
          until: w.until,
          depth,
          link: `#/tickets/${b.id}`,
        });
        if (open) next.push(b.id);
      } else if (w.kind === "engagement") {
        const e = engagementRows.find((r) => r.id === w.id);
        seenLinks.add(key);
        links.push({ kind: "engagement", id: w.id, ref: null, title: e?.title ?? "Another company's work", state: e?.status ?? "open", assignee: null, open: (e?.status ?? "open") !== "signed_off", depth, link: `#/engagements/${w.id}` });
      } else {
        const q = decisionRows.find((r) => r.id === w.id);
        seenLinks.add(key);
        links.push({
          kind: "decision",
          id: w.id,
          ref: null,
          title: q?.question ?? "Your decision",
          state: q?.status ?? "open",
          assignee: "The owner",
          open: (q?.status ?? "open") === "open",
          depth,
          link: `#/decisions/${w.id}`,
        });
      }
    }
    if (!next.length) return { links, chainEnds: true };
    frontier = next;
  }
  return { links, chainEnds: false };
}

/** What one ticket has waiting on it: how many of them are finished (approved, held) and which are open. */
export type CrowdedBlocker = { ticketId: string; companyId: string; waitingFinished: number; waitingRefs: string[] };

/**
 * The open tickets that three or more finished tickets are waiting on (BOS-3715): finished meaning the waiting
 * ticket is approved or held in review ("Passed, held"), so approving it didn't land because this one ticket is
 * the bottleneck. Counts waits from both waits-on links and open review holds, and reads an already merged blocker
 * as finished (linkFinished with remergingBlockers, BOS-3568). Excludes tickets that are paused or done.
 */
export async function crowdedBlockers(db: Db, opts: { companyId?: string } = {}): Promise<CrowdedBlocker[]> {
  const reviewTickets = await db
    .select({ id: tickets.id, number: tickets.number, companyId: tickets.companyId })
    .from(tickets)
    .where(and(eq(tickets.systemState, "review"), opts.companyId ? eq(tickets.companyId, opts.companyId) : undefined));
  if (!reviewTickets.length) return [];
  const ids = reviewTickets.map((r) => r.id);
  const [passed, held] = await Promise.all([passedReviewTickets(db, ids), heldTicketIds(db, ids)]);
  const finishedIds = new Set([...passed, ...held]);
  const finishedRows = reviewTickets.filter((r) => finishedIds.has(r.id));
  if (!finishedRows.length) return [];
  const ticketWaits = (await waitsOfTickets(db, finishedRows.map((r) => r.id))).filter((w) => w.kind === "ticket");
  if (!ticketWaits.length) return [];
  const blockers = await loadBlockerTickets(db, [...new Set(ticketWaits.map((w) => w.id))]);
  const remerging = await remergingBlockers(
    db,
    blockers
      .filter((b) => ticketWaits.some((w) => w.id === b.id && w.until === "merged"))
      .map((b) => ({ id: b.id, systemState: b.state, mergeCommit: b.mergeCommit, mergedAt: b.mergedAt })),
  );
  const blockerById = new Map(blockers.map((b) => [b.id, b]));
  // not state: memo per call, so one sweep reads a merge-check fix's force once
  const inForce = new Map<string, boolean>();
  const counts = new Map<string, Set<string>>(); // not state: built fresh for this pass, thrown away with the result
  for (const w of ticketWaits) {
    // A ticket that waits on itself is no chain.
    if (w.id === w.waitingTicketId) continue;
    const b = blockerById.get(w.id);
    if (!b || b.state === "done" || b.paused) continue;
    if (await ticketWaitFinished(db, w, b, remerging, inForce)) continue;
    const set = counts.get(w.id) ?? new Set<string>();
    set.add(w.waitingTicketId);
    counts.set(w.id, set);
  }
  const numbers = new Map(finishedRows.map((r) => [r.id, r.number]));
  return [...counts.entries()]
    .filter(([, waiting]) => waiting.size >= 3)
    .map(([ticketId, waiting]) => {
      const b = blockerById.get(ticketId)!;
      return {
        ticketId,
        companyId: b.companyId,
        waitingFinished: waiting.size,
        waitingRefs: [...waiting].map((id) => ticketRef(b.prefix, numbers.get(id) ?? null)).filter((x): x is string => !!x),
      };
    });
}

export type CrowdedDeps = {
  wake: (input: { agentId: string; ticketId?: string | null; reason: string; note?: string | null; priority?: number }) => Promise<unknown>;
  log?: (message: string) => void;
  /** BOS-4743: a held ticket this step marked urgent is re-checked at once (the sweep is the safety net). */
  reconsiderPriorityHold?: (ticketId: string) => Promise<unknown>;
};

/** The CEO of a company (the one that reads a "this ticket is the bottleneck" note), or null when there isn't one. */
async function ceoOf(db: Db, companyId: string): Promise<string | null> {
  const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
  return ceo?.id ?? null;
}

const ALREADY_KIND = "blocker_raised";
const URGENT_KIND = "blocker_marked_urgent";

/**
 * BOS-3715 sweep step: for each open ticket three or more finished ones wait on, mark it urgent the first time and
 * tell the CEO once. The urgent mark is written once per ticket, ever (an activity row of URGENT_KIND keeps the owner's
 * or CEO's decision to switch it off, and bumps the ticket's version like any other urgent write); the CEO wake goes
 * through tellOnce and its ALREADY_KIND row is recorded only when a real wake started, so a failed wake is retried.
 */
export async function raiseCrowdedBlockers(db: Db, deps: CrowdedDeps): Promise<{ marked: number; told: number }> {
  const crowded = await crowdedBlockers(db);
  let marked = 0;
  let told = 0;
  for (const c of crowded) {
    const [b] = await db.select({ urgent: tickets.urgent, projectId: tickets.projectId, systemState: tickets.systemState, reviewHeldAt: tickets.reviewHeldAt }).from(tickets).where(eq(tickets.id, c.ticketId));
    if (!b) continue;
    const [noted] = await db.select({ id: activity.id }).from(activity).where(and(eq(activity.ticketId, c.ticketId), eq(activity.kind, URGENT_KIND))).limit(1);
    if (!noted) {
      if (!b.urgent) {
        const changed = await db
          .update(tickets)
          .set({ urgent: true, version: sql`${tickets.version} + 1` })
          .where(and(eq(tickets.id, c.ticketId), eq(tickets.urgent, false)))
          .returning({ id: tickets.id });
        if (changed.length) {
          marked++;
          retierWaiting(b.projectId, c.ticketId, 0);
          if (b.systemState === "review" && b.reviewHeldAt) await deps.reconsiderPriorityHold?.(c.ticketId).catch(() => undefined);
        }
      }
      await record(db, { companyId: c.companyId, ticketId: c.ticketId, kind: URGENT_KIND, summary: `${c.waitingFinished} finished tickets wait on this one: marked urgent` });
    }
    const [seen] = await db
      .select({ id: activity.id })
      .from(activity)
      .where(and(eq(activity.ticketId, c.ticketId), eq(activity.kind, ALREADY_KIND)))
      .limit(1);
    if (seen) continue;
    const ceo = await ceoOf(db, c.companyId);
    if (!ceo) continue;
    const wakeId = await tellOnce(
      `blocker marked urgent ${c.ticketId}`,
      () =>
        deps.wake({
          agentId: ceo,
          ticketId: c.ticketId,
          reason: "blocker marked urgent",
          note: `${c.waitingFinished} finished tickets are held behind this one, so approving them hasn't landed the work. It has been marked urgent and is shown at the top of the Merge queue. Make sure it is moving: if it is waiting on a fix, chase that; if it needs a decision, raise it.`,
        }) as Promise<Told>,
      deps.log,
    );
    if (!wakeId) continue;
    await record(db, { companyId: c.companyId, ticketId: c.ticketId, kind: ALREADY_KIND, summary: `${c.waitingFinished} finished tickets wait on this one` });
    told++;
  }
  return { marked, told };
}
