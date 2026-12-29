/**
 * DR-085 (BOS-3430): the supply check of the stuck-work ledger. Design: engineering/architecture/cock-ups-answer-3-dec-1458-ready-ran-dry-while-daytime-agents-waited-and-nothing.
 *
 * On 3 Dec at 14:58 the owner saw 2 agents working: Ready had run dry while builders waited, and nothing raised it.
 * Every other alarm keys on the symptom (an idle agent, sweeps.ts askCeoForWork) and goes to the CEO; none counts the supply
 * that runs out ahead of it, and none tells the person who refills it. This kind does, from stored rows only:
 *
 * - demand: builders (an engineer, senior-developer or infra template, on any model, so a background builder counts; not a paused
 *   or retired one, nor one outside the working hours the owner set on it, since Boss Man will not start it) who have nothing to work on now: no Ready or In progress ticket they can move, no live run, no review owed.
 *   That includes one whose only ticket waits in Review, since they are idle as soon as it merges.
 * - supply: Ready tickets nobody has been given yet that could start now (no open blocker, not parked on purpose).
 *   An assigned Ready ticket is not spare: it already belongs to a builder who is therefore not in demand.
 *
 * Supply below demand for 10 minutes raises one fault keyed per company. Its fixer is the company's product manager, who
 * refills Ready; the ledger's act-by climb (30 minutes) moves it to the CEO once, and a further find folds into the open card
 * and wakes nobody. It clears when supply meets demand, or nobody is waiting. The owner is never asked.
 * The episode is the gap, not the card: once a card was raised, an answered card does not start a new row while the same builders
 * still wait (the planner who said "none fits" is not woken again); a gap that closes and reopens, or a builder newly idle, does.
 *
 * Imports only TYPES from stuck-ledger.ts (no runtime cycle).
 */
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { inWorkingHours, parkedOnPurpose } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, decisions, expectations, reviewRequests, runs, tickets } from "../db/schema.js";
import { fullInHandAgentIds, nothingToDoFor, readInHandLimits, workInHandCount } from "./agent-wip.js";
import { openBlockers } from "./ticket-links.js";
import { faultHasKey } from "./fault-match.js";
import { productManager } from "./stuck-ledger-readback.js";
import type { ExpectRule } from "./stuck-ledger.js";
import type { StartInput } from "./stuck-ledger-handover.js";

export const SUPPLY_KINDS = ["ready-supply-low"] as const;
export type SupplyKind = (typeof SUPPLY_KINDS)[number];
export type SupplyStart = Omit<StartInput, "kind"> & { kind: SupplyKind; dueAfterMin?: number };

/** The templates whose agents take code tickets from Ready. A reviewer, writer or planner idle is no gap in Ready. */
export const BUILDER_TEMPLATES: readonly string[] = ["engineer", "senior-dev", "senior-infra"];
/** Minutes the gap must last before the product manager is told (the design's 10). */
export const SUPPLY_DUE_MIN = 10;

const hhmm = (d: Date) => `${d.toISOString().slice(11, 16)} UTC`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** BOS-3957: one idle builder as a card records them: when their wait actually began, and how many of their own tickets sat in Review. */
export type IdleBuilder = { name: string; idleSince: string; ownInReview: number };
export type SupplyReading = { demand: string[]; supply: number; inReview: number; /** BOS-4468: true when ordinary starts are paused at the company's work-in-hand limit. */ companyAtInHandLimit?: boolean };

/** The company's gap right now: the names of the builders with nothing to do, and the Ready tickets that could start for them. */
export async function readSupply(db: Db, companyId: string, at: Date): Promise<SupplyReading> {
  const [c] = await db.select({ paused: companies.paused }).from(companies).where(eq(companies.id, companyId));
  if (!c || c.paused) return { demand: [], supply: 0, inReview: 0 };
  // BOS-4468: when the company is at its ordinary work-in-hand limit, ordinary new starts are paused, so asking the
  // product manager or CEO to refill Ready would hand out work that cannot start.
  const hand = await readInHandLimits(db);
  if ((await workInHandCount(db, { companyId })) >= hand.company - hand.kept) {
    return { demand: [], supply: 0, inReview: 0, companyAtInHandLimit: true };
  }
  // Any model, any hour (the owner's ruling, 3 Dec: no difference between day and night): a background builder takes the same Ready
  // pile, so it counts. Only an agent outside the working hours the owner set on it is left out, since Boss Man will not start it;
  // with no hours set it counts at every hour.
  const builders = (
    await db
      .select({ id: agents.id, name: agents.name, workingHours: agents.workingHours })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.role, "worker"), eq(agents.paused, false), isNull(agents.retiredAt), inArray(agents.template, [...BUILDER_TEMPLATES])))
      .orderBy(agents.name)
  ).filter((a) => inWorkingHours(at, a.workingHours));
  if (!builders.length) return { demand: [], supply: 0, inReview: 0 };
  const ids = builders.map((b) => b.id);
  const mine = alias(tickets, "mine");
  // The same excuses as the idle-agents sweep (sweeps.ts askCeoForWork): a ticket parked on a booked check, or one nobody can
  // move (it waits on a link, a plan, a card), does not make its agent busy.
  const working = await db
    .select({ id: mine.assigneeAgentId })
    .from(mine)
    .where(and(eq(mine.companyId, companyId), inArray(mine.systemState, ["ready", "in_progress"]), inArray(mine.assigneeAgentId, ids), sql`not (${mine.systemState} = 'in_progress' and ${mine.monitorAt} is not null)`, sql`not ${nothingToDoFor(mine)}`));
  const live = await db.select({ id: runs.agentId }).from(runs).where(and(eq(runs.companyId, companyId), isNull(runs.endedAt), inArray(runs.agentId, ids)));
  const owing = await db
    .select({ id: reviewRequests.reviewerAgentId })
    .from(reviewRequests)
    .innerJoin(tickets, eq(tickets.id, reviewRequests.ticketId))
    .where(and(eq(reviewRequests.status, "pending"), eq(tickets.systemState, "review"), inArray(reviewRequests.reviewerAgentId, ids)));
  const fullInHand = await fullInHandAgentIds(db, ids, hand.agent);
  const busy = new Set<string | null>([...working, ...live, ...owing].map((r) => r.id));
  for (const id of fullInHand) busy.add(id);
  const demand = builders.filter((b) => !busy.has(b.id)).map((b) => b.name);
  if (!demand.length) return { demand, supply: 0, inReview: 0 };
  const ready = await db.select().from(tickets).where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "ready"), isNull(tickets.assigneeAgentId))).limit(200);
  let supply = 0;
  for (const t of ready) {
    if (parkedOnPurpose(t, at)) continue;
    if ((await openBlockers(db, t.id)).length) continue;
    supply++;
  }
  const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)::int` }).from(tickets).where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "review"), inArray(tickets.assigneeAgentId, ids)));
  return { demand, supply, inReview: n };
}

/**
 * BOS-3957: the idle builders as the card records them: each idle builder's own tickets sitting in Review, counted per builder,
 * and when their wait actually began. BOS-3898 could not measure how long a developer sat idle or whether their own work was
 * waiting in Review, because no record kept either. `idleSince` is the builder's last run end (runs.endedAt), so it marks when
 * they last finished work rather than when this pass happened to notice; a builder who has never run falls back to the pass time.
 */
export async function readIdleBuilders(db: Db, companyId: string, at: Date): Promise<IdleBuilder[]> {
  const r = await readSupply(db, companyId, at);
  return idleBuildersFor(db, companyId, r.demand, at);
}

/** The same reading given the demand's names already known (startSupplyKinds has just read them), so it costs two grouped queries. */
async function idleBuildersFor(db: Db, companyId: string, demand: string[], at: Date): Promise<IdleBuilder[]> {
  if (!demand.length) return [];
  const names = await db.select({ id: agents.id, name: agents.name }).from(agents).where(and(eq(agents.companyId, companyId), inArray(agents.name, demand)));
  if (!names.length) return [];
  const ids = names.map((a) => a.id);
  // Per builder: their own review tickets, counted in one grouped query so each idle name carries its own number.
  const counts = await db
    .select({ id: tickets.assigneeAgentId, n: sql<number>`count(*)::int` })
    .from(tickets)
    .where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "review"), inArray(tickets.assigneeAgentId, ids)))
    .groupBy(tickets.assigneeAgentId);
  const byId = new Map<string, number>(counts.filter((c) => c.id).map((c) => [c.id as string, c.n]));
  // Per builder: when their last run ended, i.e. when their idle wait actually began. One grouped read for all of them.
  const lastRuns = await db
    .select({ id: runs.agentId, lastEndedAt: sql<Date | null>`max(${runs.endedAt})` })
    .from(runs)
    .where(and(eq(runs.companyId, companyId), inArray(runs.agentId, ids)))
    .groupBy(runs.agentId);
  const endedById = new Map<string, Date>(lastRuns.filter((r) => r.id && r.lastEndedAt).map((r) => [r.id as string, new Date(r.lastEndedAt as Date)]));
  return demand.map((name) => {
    const a = names.find((x) => x.name === name);
    const ended = a ? endedById.get(a.id) : undefined;
    // The real idle start: when they last finished a run. A builder who never ran falls back to the pass time.
    const idleSince = ended ? ended.toISOString() : at.toISOString();
    return { name, idleSince, ownInReview: a ? (byId.get(a.id) ?? 0) : 0 };
  });
}

type SupplyRef = { demand?: string[]; supply?: number; inReview?: number; builders?: IdleBuilder[] };

export const SUPPLY_RULES: Record<SupplyKind, ExpectRule> = {
  // Supply below demand for 10 minutes: the product manager refills Ready; the CEO hears only if it is still open at 30 minutes.
  "ready-supply-low": {
    dueAfterMin: SUPPLY_DUE_MIN,
    actByMin: 30,
    source: "table",
    closesWhen: "Ready holds at least as many tickets that could start now as there are builders with nothing to start",
    async met(db, row, { now }) {
      const r = await readSupply(db, row.companyId, now);
      if (r.companyAtInHandLimit) return "the company is at its work-in-hand limit, so ordinary new starts are paused";
      if (!r.demand.length) return "no builder is waiting for work";
      return r.supply >= r.demand.length ? "Ready holds enough tickets that could start" : null;
    },
    async fixer(db, row) {
      return (await productManager(db, row.companyId))?.id ?? null;
    },
    blocksOwner: async () => false,
    faultKey: (row) => `ready-supply-low:${row.companyId}`,
    async words(db, row) {
      // The facts as the row first saw them, read again now for the figures (a row from a restart still words itself).
      const now = await readSupply(db, row.companyId, row.dueAt);
      const ref = row.subjectRef as SupplyRef;
      const demand = now.demand.length ? now.demand : (ref.demand ?? []);
      const supply = now.demand.length ? now.supply : (ref.supply ?? 0);
      const review = now.demand.length ? now.inReview : (ref.inReview ?? 0);
      return `Ready is running low: ${plural(demand.length, "builder")} (${demand.join(", ") || "none named"}) ${demand.length === 1 ? "has" : "have"} nothing to start, and only ${plural(supply, "Ready ticket")} nobody is on could start now. This has held since ${hhmm(row.startedAt)}.${review ? ` ${plural(review, "ticket")} of their own wait in Review.` : ""} Add or release at least ${Math.max(1, demand.length - supply)} startable ticket${demand.length - supply === 1 ? "" : "s"} to Ready (avoid the files of work still waiting to merge), or say on the card why none fits.`;
    },
    ticketOf: async () => null,
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
  },
};

/**
 * Each company with a gap now and no open deadline or open card for it gets one deadline row (the wait starts when first seen);
 * an open row whose gap has closed is met on the spot, so the 10 minutes are a gap that held, not two that added up.
 */
export async function startSupplyKinds(db: Db, at: Date): Promise<SupplyStart[]> {
  const companyIds = (
    await db
      .selectDistinct({ id: agents.companyId })
      .from(agents)
      .where(and(eq(agents.role, "worker"), eq(agents.paused, false), isNull(agents.retiredAt), inArray(agents.template, [...BUILDER_TEMPLATES])))
  ).map((r) => r.id);
  const out: SupplyStart[] = [];
  for (const companyId of companyIds) {
    const r = await readSupply(db, companyId, at);
    const gap = r.demand.length > 0 && r.supply < r.demand.length;
    const open = await db
      .select({ id: expectations.id })
      .from(expectations)
      .where(and(eq(expectations.kind, "ready-supply-low"), eq(expectations.companyId, companyId), isNull(expectations.metAt), isNull(expectations.faultId)));
    // The episode is the gap, not the card: a row that raised a card stays the company's episode (faultId set, metAt null) until a
    // pass sees the gap closed. Without this, a planner who answers "none fits" frees the card's key and the next pass would start a
    // new row and wake them again 10 minutes later (BOS-3438 design 3a).
    const raised = await db
      .select({ id: expectations.id, subjectRef: expectations.subjectRef, card: decisions.status })
      .from(expectations)
      .innerJoin(decisions, eq(decisions.id, expectations.faultId))
      .where(and(eq(expectations.kind, "ready-supply-low"), eq(expectations.companyId, companyId), isNull(expectations.metAt), isNotNull(expectations.faultId)));
    // A card withdrawn by the ledger itself means supply met demand: that gap is over even if no pass saw it close.
    const cleared = raised.filter((e) => e.card === "withdrawn");
    if (cleared.length) await db.update(expectations).set({ metAt: at }).where(inArray(expectations.id, cleared.map((e) => e.id)));
    const episodes = raised.filter((e) => e.card !== "withdrawn");
    if (!gap) {
      const closing = [...open, ...episodes];
      if (closing.length) await db.update(expectations).set({ metAt: at }).where(inArray(expectations.id, closing.map((o) => o.id)));
      continue;
    }
    if (open.length) continue;
    // Quiet while the same builders still wait; a builder idle now who the episode's row did not name is new information.
    const known = new Set(episodes.flatMap((e) => (e.subjectRef as SupplyRef).demand ?? []));
    if (episodes.length && r.demand.every((n) => known.has(n))) continue;
    // A card for the same key still open (raised, not yet answered or cleared): a second find folds into it, so no new row.
    const key = `ready-supply-low:${companyId}`;
    const [card] = await db
      .select({ id: decisions.id })
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), faultHasKey(decisions.context, key)))
      .limit(1);
    if (card) continue;
    // A new episode replaces the answered one, so the answered row stops counting as the latest.
    if (episodes.length) await db.update(expectations).set({ metAt: at }).where(inArray(expectations.id, episodes.map((e) => e.id)));
    out.push({ companyId, kind: "ready-supply-low", subject: companyId, ref: { demand: r.demand, supply: r.supply, inReview: r.inReview, builders: await idleBuildersFor(db, companyId, r.demand, at) } satisfies SupplyRef, startedAt: at });
  }
  return out;
}
