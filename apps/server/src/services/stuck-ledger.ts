/**
 * The stuck-work ledger (DR-085, BOS-3245; design: engineering/stuck-work-caught-from-deadlines-and-failure-events-not-timers-bos-3232).
 *
 * Boss Man keeps its own deadlines for waits it expects to end, and checks them from stored rows only: no model, no clock kept
 * in memory. Each kind of wait is one row of EXPECT_RULES. At a deadline the rule's `met` is checked; if the wait is not over,
 * one fault card is raised on the alert ladder (alert-ladder.ts, kinds `fault` / `fault_owner`), keyed so a second find of
 * the same fault folds into the open card and wakes nobody. The card starts with the rule's fixer, and the ledger checks the
 * wake that delivered it actually started (the receipt): a held, dropped or never-started wake moves the card up at once.
 *
 * A fault IS its ladder card (a decisions row with `context.fault`): there is no faults table, so "one card per key" stays in
 * the code that already does it. Two tables only: `expectations` (the deadlines) and `detector_tallies` (per kind and day).
 *
 * Adding a kind (BOS-3246..3249): add it to ExpectKind and EXPECT_RULES (the Record makes every field required), start its
 * rows where the event happens (startExpectation) or read an existing table through an adapter as update-wait-overdue does.
 */
import { and, desc, eq, gte, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { parkedOnPurpose } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, decisions, detectorTallies, expectations, features, runs, stuckCounts, ticketDependencies, ticketMessages, tickets, wakes } from "../db/schema.js";
import { mergeContext } from "./decision-context.js";
import { openBlockers, ticketBlockerFinished } from "./ticket-links.js";
import { activeWaits, type ActiveWait } from "./update-waits.js";
import { NOT_A_FAULT } from "./alert-kinds.js";
import type { ClearWhen } from "./alert-clearing.js";
import { GOT_IT, USAGE_OR_AUTH_OUTCOME, type AlertInput, type alertLadder, type Ladder, type Rung } from "./alert-ladder.js";

export type ExpectKind = "blocker-done-not-moved" | "update-wait-overdue" | "readback-due" | "trend-up" | "feature-all-done-not-released";
export const EXPECT_KINDS: ExpectKind[] = ["blocker-done-not-moved", "update-wait-overdue", "readback-due", "trend-up", "feature-all-done-not-released"];

/** A detector that keeps its own code but raises through the ledger's one writer (design 3.2, BOS-3249). */
export type DetectorFaultKind = "cost_out_of_band" | "spend_reconcile" | "host_warning" | "daily_backup_stale";
/** The longest a readback wait may be: the agent's date, at most 3 days (the standing rule "Outside services"). */
export const READBACK_MAX_MS = 3 * 86_400_000;
/** The work piles trend-up watches: each is a stored reading a day, compared with the same kind 7 days earlier. */
export type StuckPileKind = "blocked" | "watching" | "in-progress-no-run";
export const STUCK_PILES: StuckPileKind[] = ["blocked", "watching", "in-progress-no-run"];
/** A pile that grew more than this over the week raises one fault (G2: 49 -> 62 -> 82 went unnoticed). */
export const TREND_GROWTH = 0.3;
/** How old the week-ago reading may be; past this the baseline is stale and no trend is reported. */
export const TREND_BASELINE_MAX_DAYS = 10;

/** One deadline as a rule sees it: a stored `expectations` row, or one an adapter builds from another table's rows. */
export type ExpectRow = { id: string | null; companyId: string; kind: ExpectKind; subject: string; subjectRef: unknown; startedAt: Date; dueAt: Date };
/** What a rule may read besides the database: the clock and the live update waits (with the landing facts app.ts adds). */
export type RuleCtx = { now: Date; waits: () => Promise<ActiveWait[]> };

export type ExpectRule = {
  /** Minutes from the start to the deadline. */
  dueAfterMin: number;
  /** Minutes the fixer has to act before the card goes to the CEO (the fixer rung's time limit). */
  actByMin: number;
  /** Why the wait is over (a plain reason), or null while it is not. Server-checkable only; also the card's closer. */
  met: (db: Db, row: ExpectRow, ctx: RuleCtx) => Promise<string | null>;
  /** The agent who fixes it, or null for "the CEO". */
  fixer: (db: Db, row: ExpectRow) => Promise<string | null>;
  /** Whether the fault may reach the owner (through the CEO). */
  blocksOwner: (db: Db, row: ExpectRow) => Promise<boolean>;
  /** One card per key: a second find with the same key adds evidence to the open card. */
  faultKey: (row: ExpectRow) => string;
  /** The evidence line, in plain words. */
  words: (db: Db, row: ExpectRow) => Promise<string>;
  /** "table": rows in `expectations`; "adapter": read from another table each pass (never copied). */
  source: "table" | "adapter";
  /** How the card closes by itself: the shape alert-clearing.ts checks. */
  clearWhen: (row: ExpectRow) => ClearWhen;
};

type BlockerRef = { blockerTicketId: string; event: "merged" | "done" };
type WaitRef = { waitKind: string; since: string; forUpdate: string; waitingOn: string };
/** The wait a readback watches: the ticket, the state it was parked in, and the reading it expected (the agent's own words). */
type ReadbackRef = { state: "blocked" | "watching" | "done"; what: string };
type TrendRef = { pile: StuckPileKind; value: number; weekAgo: number };
type FeatureRef = { featureId: string; lastClosedAt: string };
const hhmm = (d: Date) => `${d.toISOString().slice(11, 16)} UTC`;
const day = (d: Date) => d.toISOString().slice(0, 10);

/**
 * A company's product manager (hired from the product-manager template, not retired or paused), or null. As self-deploy.ts
 * and infraEngineer above do, the role is the template, not a name.
 */
export async function productManager(db: Db, companyId: string): Promise<{ id: string; name: string } | null> {
  const [pm] = await db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.template, "product-manager"), isNull(agents.retiredAt), eq(agents.paused, false)))
    .orderBy(agents.createdAt)
    .limit(1);
  return pm ?? null;
}

/**
 * BOS-2609: the company's infrastructure engineer (the agent hired from the senior-infra template, not retired or paused),
 * or null. self-deploy.ts diagnoser() falls back to the CEO from here; the update-wait rule leaves null to the ladder.
 */
export async function infraEngineer(db: Db, companyId: string): Promise<{ id: string; name: string } | null> {
  const [infra] = await db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.template, "senior-infra"), isNull(agents.retiredAt), eq(agents.paused, false)))
    .orderBy(agents.createdAt)
    .limit(1);
  return infra ?? null;
}

async function ticketTitle(db: Db, id: string): Promise<string> {
  const [t] = await db.select({ title: tickets.title }).from(tickets).where(eq(tickets.id, id));
  return t ? `"${t.title}"` : "a ticket";
}

export const EXPECT_RULES: Record<ExpectKind, ExpectRule> = {
  // Design 6: a ticket's blocker merged or finished, Boss Man released it, and 30 minutes on nobody has started on it.
  "blocker-done-not-moved": {
    dueAfterMin: 30,
    actByMin: 30,
    source: "table",
    async met(db, row, { now }) {
      const ref = row.subjectRef as BlockerRef;
      const [t] = await db.select().from(tickets).where(eq(tickets.id, row.subject));
      if (!t) return "the ticket is gone";
      if (t.systemState === "review" || t.systemState === "watching" || t.systemState === "done") return `the ticket is in ${t.systemState}`;
      // Nobody assigned is the existing "unblocked, unassigned" card's case (scheduler releaseIfUnblocked), not a fault here.
      if (!t.assigneeAgentId) return "nobody is assigned to the ticket";
      const [a] = await db.select({ name: agents.name, paused: agents.paused, retiredAt: agents.retiredAt }).from(agents).where(eq(agents.id, t.assigneeAgentId));
      if (!a || a.retiredAt) return "the assignee is gone";
      if (a.paused) return `${a.name} is paused`;
      const [link] = await db.select({ id: ticketDependencies.id }).from(ticketDependencies).where(and(eq(ticketDependencies.blockedTicketId, t.id), eq(ticketDependencies.blockerTicketId, ref.blockerTicketId))).limit(1);
      if (!link) return "the link to the finished ticket was removed";
      if ((await openBlockers(db, t.id)).length) return "the ticket still waits on something else";
      if (parkedOnPurpose(t, now)) return "the ticket is parked on purpose";
      // A run on the ticket since the blocker finished, or one already going then: someone is on it. Boss Man's own move to
      // Ready is not a run, so it does not count.
      const [r] = await db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.ticketId, t.id), or(gte(runs.startedAt, row.startedAt), isNull(runs.endedAt), gte(runs.endedAt, row.startedAt))))
        .limit(1);
      return r ? "a run started on the ticket" : null;
    },
    async fixer(db, row) {
      const [t] = await db.select({ a: tickets.assigneeAgentId }).from(tickets).where(eq(tickets.id, row.subject));
      return t?.a ?? null;
    },
    async blocksOwner(db, row) {
      const [t] = await db.select({ urgent: tickets.urgent }).from(tickets).where(eq(tickets.id, row.subject));
      return !!t?.urgent;
    },
    faultKey: (row) => `blocker-done-not-moved:${row.subject}`,
    async words(db, row) {
      const ref = row.subjectRef as BlockerRef;
      return `${await ticketTitle(db, ref.blockerTicketId)}, which ${await ticketTitle(db, row.subject)} waited on, ${ref.event === "merged" ? "merged" : "finished"} at ${hhmm(row.startedAt)}; ${await ticketTitle(db, row.subject)} has had no run since.`;
    },
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
  },
  // Design 6, the adapter: an update wait (DR-072, update-waits.ts) past its own expected end. Read from activeWaits() each
  // pass, never copied: the wait's rows are already stored, so a restart keeps every `since`.
  "update-wait-overdue": {
    dueAfterMin: 0,
    actByMin: 30,
    source: "adapter",
    async met(_db, row, { waits }) {
      const ref = row.subjectRef as WaitRef;
      return (await waits()).some((w) => w.kind === ref.waitKind && w.since === ref.since) ? null : "that update wait is over";
    },
    async fixer(db, row) {
      return (await infraEngineer(db, row.companyId))?.id ?? null;
    },
    blocksOwner: async () => false,
    faultKey: (row) => `update-wait:${(row.subjectRef as WaitRef).waitKind}:${(row.subjectRef as WaitRef).since}`,
    async words(_db, row) {
      const ref = row.subjectRef as WaitRef;
      return `The ${ref.forUpdate === "none" ? "" : `${ref.forUpdate} `}update has waited since ${hhmm(row.startedAt)} for ${ref.waitingOn}; it was expected to be done by ${hhmm(row.dueAt)}.`;
    },
    clearWhen: (row) => ({ kind: "updateWaitGone", waitKind: (row.subjectRef as WaitRef).waitKind, since: (row.subjectRef as WaitRef).since }),
  },
  // Design 4F: a ticket that moved to Blocked, Watching or Done on a submit reply (a receipt, not the outcome) gets a
  // readback deadline: the date the agent gave, at most 3 days. A run or an agent reply on the ticket since the move is
  // the result being recorded; the deadline passing with none raises one fault to the assignee, never to the owner.
  "readback-due": {
    dueAfterMin: 0,
    actByMin: 60,
    source: "table",
    async met(db, row, { now }) {
      const [t] = await db.select({ systemState: tickets.systemState, assigneeAgentId: tickets.assigneeAgentId }).from(tickets).where(eq(tickets.id, row.subject));
      if (!t) return "the ticket is gone";
      const ref = row.subjectRef as ReadbackRef;
      // Left the state the readback was booked for: the wait it was parked on is over (reopened, or closed with a result).
      if (ref.state !== "done" && t.systemState !== ref.state) return `the ticket is in ${t.systemState}, no longer ${ref.state}`;
      if (ref.state === "done" && t.systemState !== "done") return `the ticket is in ${t.systemState}, no longer done`;
      // The assignee's run on the ticket since the move, or its agent reply since then: someone looked and recorded the
      // reading. Another agent's run (a reviewer's wake, say) is not the assignee's reading, so it does not hide a miss.
      const [r] = t.assigneeAgentId
        ? await db.select({ id: runs.id }).from(runs).where(and(eq(runs.ticketId, row.subject), eq(runs.agentId, t.assigneeAgentId), or(gte(runs.startedAt, row.startedAt), isNull(runs.endedAt)))).limit(1)
        : [undefined];
      if (r) return "the assignee's run on the ticket recorded a result";
      const [m] = await db.select({ id: ticketMessages.id }).from(ticketMessages).where(and(eq(ticketMessages.ticketId, row.subject), eq(ticketMessages.author, "agent"), t.assigneeAgentId ? eq(ticketMessages.agentId, t.assigneeAgentId) : sql`false`, gte(ticketMessages.createdAt, row.startedAt))).limit(1);
      if (m) return "an agent replied on the ticket with the reading";
      if (!t.assigneeAgentId) return "nobody is assigned to the ticket";
      return null;
    },
    async fixer(db, row) {
      const [t] = await db.select({ a: tickets.assigneeAgentId }).from(tickets).where(eq(tickets.id, row.subject));
      return t?.a ?? null;
    },
    blocksOwner: async () => false,
    faultKey: (row) => `readback-due:${row.subject}:${row.startedAt.toISOString()}`,
    async words(db, row) {
      const ref = row.subjectRef as ReadbackRef;
      const [t] = await db.select({ stateNote: tickets.stateNote }).from(tickets).where(eq(tickets.id, row.subject));
      const what = (ref.what ?? "").trim() || (t?.stateNote ?? "").trim() || "the reading it was waiting for";
      return `${await ticketTitle(db, row.subject)} moved to ${ref.state ?? "a waiting state"} on an outside service's receipt (not its result) and was due for a readback by ${hhmm(row.dueAt)}; nothing has read it back since. What was due: ${what}`;
    },
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
  },
  // Design 4G: once a day, a work pile (Blocked, Watching, In progress with no run) more than 30% higher than the same
  // reading 7 days earlier raises one CEO fault, keyed per pile. Adapter: the readings live in stuck_counts, written daily.
  "trend-up": {
    dueAfterMin: 0,
    actByMin: 60,
    source: "adapter",
    // An event, not a wait: there is nothing to "meet", so the rule never holds a card open (the raise is the whole point).
    met: async () => "a pile trend is a reading, not a wait to end",
    // Design 4G: the CEO is the fixer for pile size (a pile is re-measured and decisions are the CEO's).
    fixer: async () => null,
    blocksOwner: async () => false,
    faultKey: (row) => `trend-up:${(row.subjectRef as TrendRef).pile}`,
    async words(_db, row) {
      const ref = row.subjectRef as TrendRef;
      const pct = Math.round(TREND_GROWTH * 100);
      return `The ${ref.pile} pile grew from ${ref.weekAgo} seven days ago to ${ref.value} today (over ${pct}% up). Nobody is re-measuring it: decide whether the growth is expected or find what is piling up.`;
    },
    clearWhen: (row) => ({ kind: "stuckTrendCalm", pile: (row.subjectRef as TrendRef).pile }),
  },
  // Design 4G: the last ticket of a feature closed and the feature is still not Released a day later: one fault to the
  // product manager, keyed per feature. The deadline row is written when the last ticket closes (startForFeatures).
  "feature-all-done-not-released": {
    dueAfterMin: 0,
    actByMin: 60,
    source: "table",
    async met(db, row) {
      const featureId = (row.subjectRef as FeatureRef).featureId;
      if (!featureId) return "no feature is named";
      const [f] = await db.select({ status: features.status }).from(features).where(eq(features.id, featureId));
      if (!f) return "the feature is gone";
      return f.status === "released" ? "the feature is released" : null;
    },
    async fixer(db, row) {
      return (await productManager(db, row.companyId))?.id ?? null;
    },
    blocksOwner: async () => false,
    faultKey: (row) => `feature-all-done-not-released:${(row.subjectRef as FeatureRef).featureId}`,
    async words(db, row) {
      const ref = row.subjectRef as FeatureRef;
      if (!ref.featureId) return "A feature's last ticket is closed but the feature is not marked Released.";
      const [f] = await db.select({ title: features.title }).from(features).where(eq(features.id, ref.featureId));
      return `Every ticket of the feature "${f?.title ?? "a feature"}" is done, the last closed at ${hhmm(new Date(ref.lastClosedAt))}, and the feature is still not marked Released. Mark it released if it shipped, or say what is left.`;
    },
    clearWhen: (row) => ({ kind: "featureReleased", featureId: (row.subjectRef as FeatureRef).featureId }),
  },
};

/** Writes a deadline. Writing the same start twice is a no-op (unique index), so the event and the reconcile can both write it. */
export async function startExpectation(db: Db, e: { companyId: string; kind: ExpectKind; subject: string; ref: unknown; startedAt: Date; dueAt?: Date }): Promise<void> {
  const rule = EXPECT_RULES[e.kind];
  // Readback's deadline is the date the agent gave (clamped to the rule's cap); every other kind counts from the start.
  const dueAt = e.dueAt ?? new Date(e.startedAt.getTime() + rule.dueAfterMin * 60_000);
  await db
    .insert(expectations)
    .values({ companyId: e.companyId, kind: e.kind, subject: e.subject, subjectRef: e.ref, startedAt: e.startedAt, dueAt })
    .onConflictDoNothing();
}

/**
 * When a blocker counts as finished for a link: "finished" is the canonical ticketBlockerFinished (DR-061 Q1); this only
 * picks the stored time it happened (the merge time, or the done move's time).
 */
function finishedAt(b: { mergedAt: Date | null; mergeCommit: string | null; systemState: string; stateChangedAt: Date }, until: "merged" | "done"): { at: Date; event: "merged" | "done" } | null {
  if (!ticketBlockerFinished({ ticketState: b.systemState, mergeCommit: b.mergeCommit, until })) return null;
  if (b.systemState === "done" && !(until === "merged" && b.mergedAt)) return { at: b.stateChangedAt, event: "done" };
  return { at: b.mergedAt ?? b.stateChangedAt, event: "merged" };
}

/**
 * Starts "blocker-done-not-moved" for the tickets that wait on these blockers, when the blockers count as finished. Called
 * where the merge or the done move is handled (scheduler onTicketMerged / onTicketDone) and by every ledger pass (the
 * reconcile), with the same stored times, so a crash between the event and this write is covered on the next pass.
 */
export async function startForBlockers(db: Db, opts: { blockerIds?: string[]; finishedSince?: Date }): Promise<number> {
  const conds = [sql`${ticketDependencies.blockerTicketId} is not null`];
  if (opts.blockerIds) {
    if (!opts.blockerIds.length) return 0;
    conds.push(inArray(ticketDependencies.blockerTicketId, opts.blockerIds));
  }
  if (opts.finishedSince) conds.push(or(gte(tickets.mergedAt, opts.finishedSince), and(eq(tickets.systemState, "done"), gte(tickets.stateChangedAt, opts.finishedSince)))!);
  const rows = await db
    .select({ blocked: ticketDependencies.blockedTicketId, blocker: ticketDependencies.blockerTicketId, until: ticketDependencies.until, mergedAt: tickets.mergedAt, mergeCommit: tickets.mergeCommit, systemState: tickets.systemState, stateChangedAt: tickets.stateChangedAt, companyId: tickets.companyId })
    .from(ticketDependencies)
    .innerJoin(tickets, eq(tickets.id, ticketDependencies.blockerTicketId))
    .where(and(...conds));
  let started = 0;
  for (const r of rows) {
    const f = finishedAt(r, r.until);
    if (!f || !r.blocker) continue;
    const [w] = await db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, r.blocked));
    if (!w || w.state === "done") continue;
    await startExpectation(db, { companyId: r.companyId, kind: "blocker-done-not-moved", subject: r.blocked, ref: { blockerTicketId: r.blocker, event: f.event } satisfies BlockerRef, startedAt: f.at });
    started++;
  }
  return started;
}

/**
 * Books a readback deadline (BOS-3249, design 4F) for a ticket that moved to Blocked, Watching or Done on a submit
 * reply. `dueAt` is the date the agent gave, clamped to READBACK_MAX_MS ahead; `what` is the reading it expects. Called
 * where the move happens (set_ticket_state, after the move) and by the ledger's reconcile, so a crash between the two
 * is covered on the next pass. Idempotent for the same start (unique index).
 */
export async function startReadback(db: Db, e: { companyId: string; ticketId: string; state: "blocked" | "watching" | "done"; what: string; startedAt: Date; dueAt: Date }): Promise<void> {
  const cap = e.startedAt.getTime() + READBACK_MAX_MS;
  const dueAt = new Date(Math.min(e.dueAt.getTime(), cap));
  await startExpectation(db, { companyId: e.companyId, kind: "readback-due", subject: e.ticketId, ref: { state: e.state, what: e.what } satisfies ReadbackRef, startedAt: e.startedAt, dueAt });
}

/**
 * Reconciles "feature-all-done-not-released" (design 4G/original G5): a feature that is not released, has tickets, all of
 * them done, and whose last one closed more than a day ago. Writes a deadline row per such feature (due a day after the
 * last close) so the ledger raises one fault to its product manager. Called on the done and merge events and each pass.
 */
export async function startForFeatures(db: Db, opts: { featureIds?: string[]; finishedSince?: Date } = {}): Promise<number> {
  const conds = [ne(features.status, "released"), ne(features.status, "declined")];
  if (opts.featureIds) {
    if (!opts.featureIds.length) return 0;
    conds.push(inArray(features.id, opts.featureIds));
  }
  const feats = await db.select({ id: features.id, companyId: features.companyId }).from(features).where(and(...conds));
  let started = 0;
  for (const f of feats) {
    const tk = await db.select({ state: tickets.systemState, mergedAt: tickets.mergedAt, stateChangedAt: tickets.stateChangedAt, featureId: tickets.featureId, liveBaselineAt: features.liveBaselineAt }).from(tickets).innerJoin(features, eq(features.id, tickets.featureId)).where(eq(tickets.featureId, f.id));
    if (!tk.length) continue;
    // A follow-up created after the feature went live is not delivery work (BOS-2686): only count tickets that were part of it.
    const live = tk[0]!.liveBaselineAt;
    const delivery = tk.filter((t) => !live || !t.stateChangedAt || t.stateChangedAt <= live);
    const pending = delivery.filter((t) => t.state !== "done");
    if (pending.length) continue;
    const closes = delivery.map((t) => (t.state === "done" && t.mergedAt ? t.mergedAt : t.stateChangedAt)).filter((d): d is Date => !!d);
    if (!closes.length) continue;
    const lastClosedAt = new Date(Math.max(...closes.map((d) => d.getTime())));
    if (opts.finishedSince && lastClosedAt < opts.finishedSince) continue;
    const dueAt = new Date(lastClosedAt.getTime() + 86_400_000);
    await startExpectation(db, { companyId: f.companyId, kind: "feature-all-done-not-released", subject: `${f.id}:${lastClosedAt.toISOString()}`, ref: { featureId: f.id, lastClosedAt: lastClosedAt.toISOString() } satisfies FeatureRef, startedAt: lastClosedAt, dueAt });
    started++;
  }
  return started;
}

/** How many tickets of a company are in each pile trend-up watches. In progress with no run means no live run on it. */
export async function currentPileCount(db: Db, companyId: string, pile: StuckPileKind): Promise<number> {
  if (pile === "blocked" || pile === "watching") {
    const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(tickets).where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, pile)));
    return r?.n ?? 0;
  }
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(tickets)
    .where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "in_progress"), sql`not exists (select 1 from ${runs} where ${runs.ticketId} = ${tickets.id} and ${runs.endedAt} is null)`));
  return r?.n ?? 0;
}

/**
 * Reads the pile's stored reading a day, returning the 7-days-ago value (the latest reading on or before now-7d). Null if
 * the week-ago reading is not on record yet (a fresh install has nothing to compare with), or if that reading is older than
 * TREND_BASELINE_MAX_DAYS: after a long gap the old baseline is stale, and comparing today with it would be misleading.
 */
async function weekAgoPile(db: Db, companyId: string, pile: StuckPileKind, at: Date): Promise<number | null> {
  const cutoff = day(new Date(at.getTime() - 7 * 86_400_000));
  const [r] = await db
    .select({ value: stuckCounts.value })
    .from(stuckCounts)
    .where(and(eq(stuckCounts.companyId, companyId), eq(stuckCounts.kind, pile), lte(stuckCounts.day, cutoff), gte(stuckCounts.day, day(new Date(at.getTime() - TREND_BASELINE_MAX_DAYS * 86_400_000)))))
    .orderBy(desc(stuckCounts.day))
    .limit(1);
  return r?.value ?? null;
}

/** Stores today's reading of every pile (once: later passes update the same day's row). Returns the readings. */
export async function snapshotPiles(db: Db, companyId: string, at: Date): Promise<Record<StuckPileKind, number>> {
  const out = {} as Record<StuckPileKind, number>;
  for (const pile of STUCK_PILES) {
    const value = await currentPileCount(db, companyId, pile);
    out[pile] = value;
    await db
      .insert(stuckCounts)
      .values({ companyId, kind: pile, day: day(at), value })
      .onConflictDoUpdate({ target: [stuckCounts.companyId, stuckCounts.kind, stuckCounts.day], set: { value } });
  }
  return out;
}

/**
 * The evidence for a pile that is up more than 30% on a week ago (the trend-up rule's words and the closer's test), or null
 * while it is not up. Compared on today's stored reading against the week-ago one. A fresh install with no week-ago reading
 * is never "up": there is nothing to compare with yet.
 */
export async function trendUpReason(db: Db, companyId: string, pile: string, at: Date): Promise<{ value: number; weekAgo: number } | null> {
  if (!(STUCK_PILES as string[]).includes(pile)) return null;
  const p = pile as StuckPileKind;
  const weekAgo = await weekAgoPile(db, companyId, p, at);
  if (weekAgo === null || weekAgo <= 0) return null;
  const value = (await snapshotPiles(db, companyId, at))[p];
  return value > weekAgo * (1 + TREND_GROWTH) ? { value, weekAgo } : null;
}

const FAULT_KINDS_SQL = sql`(${decisions.context}->>'decisionsKind') in ('alert:fault', 'alert:fault_owner')`;
const MAX_NEW_FAULTS_PER_HOUR = 20;
/** How long a fault wake may sit queued before the receipt counts it as not started. */
const QUEUED_RECEIPT_MIN = 10;
/** Outcomes of a run that never really started (sweeps.ts neverStartedRuns, a launch error). */
const START_FAILED_OUTCOME = /never started|could not start|failed to start|start failed/i;
const SUPERSEDED = "replaced by a newer wake for the same ticket";

/** alert-clearing.ts expectationMet: why the card can go (its rule's `met`), or null while the wait is still not over. */
export async function expectationMetReason(db: Db, expectationId: string, now: Date, waits?: () => Promise<ActiveWait[]>): Promise<string | null> {
  const [row] = await db.select().from(expectations).where(eq(expectations.id, expectationId));
  if (!row) return "the deadline is no longer on record";
  const rule = EXPECT_RULES[row.kind as ExpectKind];
  if (!rule) return "its kind of deadline is no longer checked";
  return rule.met(db, { ...row, kind: row.kind as ExpectKind }, { now, waits: waits ?? (() => activeWaits(db)) });
}

/** alert-clearing.ts updateWaitGone: the wait (kind and start) is no longer on. */
export async function updateWaitGoneReason(db: Db, waitKind: string, since: string, waits?: () => Promise<ActiveWait[]>): Promise<string | null> {
  return (await (waits ?? (() => activeWaits(db)))()).some((w) => w.kind === waitKind && w.since === since) ? null : "that update wait is over";
}

type Tally = Partial<{ checked: number; found: number; raised: number; closedNotFault: number }>;
async function tally(db: Db, companyId: string, kind: string, at: Date, add: Tally) {
  const v = { checked: add.checked ?? 0, found: add.found ?? 0, raised: add.raised ?? 0, closedNotFault: add.closedNotFault ?? 0 };
  await db
    .insert(detectorTallies)
    .values({ companyId, kind, day: at.toISOString().slice(0, 10), ...v })
    .onConflictDoUpdate({
      target: [detectorTallies.companyId, detectorTallies.kind, detectorTallies.day],
      set: {
        checked: sql`${detectorTallies.checked} + ${v.checked}`,
        found: sql`${detectorTallies.found} + ${v.found}`,
        raised: sql`${detectorTallies.raised} + ${v.raised}`,
        closedNotFault: sql`${detectorTallies.closedNotFault} + ${v.closedNotFault}`,
      },
    });
}

type FaultContext = { kind: string; key: string; expectationId?: string; tallied?: boolean };

/** The ledger's own fault shape (one deadline kind), and the pass-through for a detector that keeps its own alert. */
export type LedgerFault = { companyId: string; kind: ExpectKind; key: string; ticketId: string | null; evidence: string; fixerAgentId: string | null; blocksOwner: boolean; clearWhen: ClearWhen; expectationId?: string };
export type DetectorFault = { kind: DetectorFaultKind; input: AlertInput; key?: string };

export type LedgerDeps = {
  /** app.ts's ladder itself, passed whole: this file's two .raise calls are the decision writers phone-approve-writers lists. */
  alerts: Pick<ReturnType<typeof alertLadder>, "raise" | "climbNow">;
  /** The live update waits, with the landing facts (app.ts currentUpdateWaits). Absent: activeWaits(db) alone. */
  updateWaits?: () => Promise<ActiveWait[]>;
  /** The company that runs Boss Man itself: its CEO and infra engineer own update faults. */
  homeCompany: () => Promise<string | null>;
  now?: () => Date;
};

export function stuckLedger(db: Db, deps: LedgerDeps) {
  const now = deps.now ?? (() => new Date());
  const waits = deps.updateWaits ?? (() => activeWaits(db));

  async function newFaultsLastHour(companyId: string, t: Date): Promise<number> {
    const [r] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), FAULT_KINDS_SQL, gte(decisions.createdAt, new Date(t.getTime() - 3_600_000))));
    return r?.n ?? 0;
  }

  /**
   * Raises one fault card (criterion 3: a second raise with an open key folds into it, adds evidence and a count, and wakes
   * nobody: alert-ladder.ts raise → append). An answered card with the same key no longer holds it, so a new episode raises.
   *
   * Two shapes: the ledger's own deadline fault, and a detector that keeps its own alert kind (design 3.2) but now says the
   * cause's fault key, so the ledger's view (server_status "faults") and the folds see every fault the same way.
   */
  async function raiseFault(f: LedgerFault | DetectorFault) {
    if ("input" in f) {
      const key = f.key ?? f.input.dedupeKey ?? `${f.kind}:${f.input.companyId}`;
      const groupKey = `fault:${f.input.companyId}:${key}`;
      await db.update(decisions).set({ dedupeKey: null }).where(and(eq(decisions.dedupeKey, groupKey), ne(decisions.status, "open")));
      return deps.alerts.raise({
        ...f.input,
        cause: { ...f.input.cause, faultKey: key, faultWords: f.input.cause?.faultWords ?? f.input.question },
        context: { ...f.input.context, fault: { kind: f.kind, key } satisfies FaultContext },
      });
    }
    const groupKey = `fault:${f.companyId}:${f.key}`;
    await db.update(decisions).set({ dedupeKey: null }).where(and(eq(decisions.dedupeKey, groupKey), ne(decisions.status, "open")));
    return deps.alerts.raise({
      companyId: f.companyId,
      kind: f.blocksOwner ? "fault_owner" : "fault",
      question: f.evidence,
      ticketId: f.ticketId,
      from: "fixer",
      why: "Boss Man's stuck-work check found it (DR-085)",
      options: [GOT_IT, NOT_A_FAULT],
      recommended: GOT_IT,
      cause: { faultKey: f.key, faultWords: f.evidence },
      fixerAgentId: f.fixerAgentId,
      minutes: EXPECT_RULES[f.kind].actByMin,
      clearWhen: [f.clearWhen],
      context: { fault: { kind: f.kind, key: f.key, ...(f.expectationId ? { expectationId: f.expectationId } : {}) } satisfies FaultContext },
    });
  }

  /** The safety cap: past it, finds are tallied but not raised, and the CEO gets one card an hour saying so. */
  async function capped(companyId: string, t: Date): Promise<boolean> {
    if ((await newFaultsLastHour(companyId, t)) < MAX_NEW_FAULTS_PER_HOUR) return false;
    await deps.alerts.raise({
      companyId,
      kind: "alert",
      from: "ceo",
      question: `Boss Man's stuck-work check found more than ${MAX_NEW_FAULTS_PER_HOUR} stuck items in the last hour, so it stopped raising new ones until the hour is up. That many at once is more likely a fault in the check itself: look at server_status "faults" and tell the developers.`,
      why: "a burst of stuck-work finds may be the check's own fault",
      dedupeKey: `fault-cap:${companyId}:${t.toISOString().slice(0, 13)}`,
    });
    return true;
  }

  /** Due table rows: met stamps metAt; not met raises one fault card and stamps faultId. */
  async function dueRows(t: Date): Promise<{ checked: number; raised: number }> {
    const due = await db.select().from(expectations).where(and(isNull(expectations.metAt), isNull(expectations.faultId), lte(expectations.dueAt, t))).orderBy(expectations.dueAt).limit(500);
    let checked = 0;
    let raised = 0;
    for (const row of due) {
      const kind = row.kind as ExpectKind;
      const rule = EXPECT_RULES[kind];
      if (!rule || rule.source !== "table") continue;
      const r: ExpectRow = { ...row, kind };
      const why = await rule.met(db, r, { now: t, waits });
      checked++;
      if (why) {
        await db.update(expectations).set({ metAt: t }).where(eq(expectations.id, row.id));
        await tally(db, row.companyId, kind, t, { checked: 1 });
        continue;
      }
      // Over the cap the row stays open (no metAt, no faultId) on purpose: stamping it would drop a real stall for good,
      // while an open row is checked again each pass and raised once the hour's cap frees up (or closed if it is met by then).
      if (await capped(row.companyId, t)) continue;
      const card = await raiseFault({ companyId: row.companyId, kind, key: rule.faultKey(r), ticketId: kind === "blocker-done-not-moved" || kind === "readback-due" ? row.subject : null, evidence: await rule.words(db, r), fixerAgentId: await rule.fixer(db, r), blocksOwner: await rule.blocksOwner(db, r), clearWhen: rule.clearWhen(r), expectationId: row.id });
      await db.update(expectations).set({ faultId: card?.id ?? null, ...(card ? {} : { metAt: t }) }).where(eq(expectations.id, row.id));
      await tally(db, row.companyId, kind, t, { checked: 1, found: 1, raised: card ? 1 : 0 });
      if (card) raised++;
    }
    return { checked, raised };
  }

  /** The update-wait adapter: each wait past its expected end raises once (key = kind + start), never copied into the table. */
  async function overdueWaits(t: Date): Promise<number> {
    const home = await deps.homeCompany();
    if (!home) return 0;
    let raised = 0;
    for (const w of await waits()) {
      const expected = new Date(w.expectedAt);
      if (expected.getTime() > t.getTime()) continue;
      const rule = EXPECT_RULES["update-wait-overdue"];
      const row: ExpectRow = { id: null, companyId: home, kind: "update-wait-overdue", subject: `${w.kind}:${w.since}`, subjectRef: { waitKind: w.kind, since: w.since, forUpdate: w.forUpdate, waitingOn: w.waitingOn } satisfies WaitRef, startedAt: new Date(w.since), dueAt: expected };
      const key = rule.faultKey(row);
      // Once per wait: any card that ever had this key (open or answered) means it was raised already.
      const [seen] = await db.select({ id: decisions.id }).from(decisions).where(and(eq(decisions.companyId, home), FAULT_KINDS_SQL, sql`${decisions.context}->'fault'->>'key' = ${key}`)).limit(1);
      if (seen) continue;
      if (await capped(home, t)) break;
      const card = await raiseFault({ companyId: home, kind: "update-wait-overdue", key, ticketId: null, evidence: await rule.words(db, row), fixerAgentId: await rule.fixer(db, row), blocksOwner: await rule.blocksOwner(db, row), clearWhen: rule.clearWhen(row) });
      await tally(db, home, "update-wait-overdue", t, { checked: 1, found: 1, raised: card ? 1 : 0 });
      if (card) raised++;
    }
    return raised;
  }

  /**
   * trend-up (BOS-3249, design 4G): once a day, store each pile's reading, then for each pile compare it with the same
   * reading 7 days earlier. A pile up more than 30% raises one fault, keyed per pile, to the CEO. A second day still up
   * folds into the open card (adds evidence, wakes nobody); a day back down lets the closer withdraw it.
   */
  async function trendUp(t: Date): Promise<number> {
    const cos = await db.select({ id: companies.id }).from(companies).where(eq(companies.paused, false));
    let raised = 0;
    for (const c of cos) {
      // Once a day: if today's reading is already stored, later passes in the same day read it instead of re-counting.
      const storedToday = await db.select({ kind: stuckCounts.kind, value: stuckCounts.value }).from(stuckCounts).where(and(eq(stuckCounts.companyId, c.id), eq(stuckCounts.day, day(t))));
      const today = storedToday.length === STUCK_PILES.length
        ? (Object.fromEntries(storedToday.map((r) => [r.kind, r.value])) as Record<StuckPileKind, number>)
        : await snapshotPiles(db, c.id, t);
      for (const pile of STUCK_PILES) {
        const weekAgo = await weekAgoPile(db, c.id, pile, t);
        if (weekAgo === null || weekAgo <= 0) continue;
        const value = today[pile];
        if (!(value > weekAgo * (1 + TREND_GROWTH))) continue;
        const key = `trend-up:${pile}`;
        // Once a day per pile: a card (open or answered) with this key created today means it was raised already today.
        const [seen] = await db
          .select({ id: decisions.id })
          .from(decisions)
          .where(and(eq(decisions.companyId, c.id), FAULT_KINDS_SQL, sql`${decisions.context}->'fault'->>'key' = ${key}`, gte(decisions.createdAt, new Date(`${day(t)}T00:00:00.000Z`))))
          .limit(1);
        if (seen) continue;
        if (await capped(c.id, t)) break;
        const rule = EXPECT_RULES["trend-up"];
        const row: ExpectRow = { id: null, companyId: c.id, kind: "trend-up", subject: pile, subjectRef: { pile, value, weekAgo } satisfies TrendRef, startedAt: t, dueAt: t };
        const card = await raiseFault({ companyId: c.id, kind: "trend-up", key, ticketId: null, evidence: await rule.words(db, row), fixerAgentId: await rule.fixer(db, row), blocksOwner: false, clearWhen: rule.clearWhen(row) });
        await tally(db, c.id, "trend-up", t, { checked: 1, found: 1, raised: card ? 1 : 0 });
        if (card) raised++;
      }
    }
    return raised;
  }

  /**
   * The receipt (design 3.2): a fault card's delivering wake must start. Held (deferred), dropped, still queued after
   * QUEUED_RECEIPT_MIN, or launched into a run that never started or ended on a usage/auth error: the card climbs now.
   */
  async function receipts(t: Date): Promise<number> {
    const open = await db.select().from(decisions).where(and(eq(decisions.status, "open"), FAULT_KINDS_SQL, sql`${decisions.context}->'ladder'->'delivery'->>'wakeId' is not null`));
    let climbed = 0;
    for (const d of open) {
      const ladder = (d.context as { ladder: Ladder }).ladder;
      const del = ladder.delivery;
      if (!del || del.failed || ladder.parked || del.rung !== ladder.rung) continue;
      const [w] = await db.select().from(wakes).where(eq(wakes.id, del.wakeId));
      let why: string | null = null;
      if (!w) why = "its wake is no longer on record";
      else if (w.status === "dropped" && w.statusReason !== SUPERSEDED) why = `its wake was dropped (${w.statusReason ?? "no reason given"})`;
      else if (w.status === "deferred") why = `its wake was held (${w.statusReason ?? "no reason given"})`;
      // Counted from the hand-over on the card (the ladder's clock), not the wake row's createdAt: a wake merged into an
      // older queued one would otherwise climb at once.
      else if (w.status === "queued" && t.getTime() - Date.parse(del.at) >= QUEUED_RECEIPT_MIN * 60_000) why = `its wake did not start within ${QUEUED_RECEIPT_MIN} minutes`;
      else if (w.status === "launched" && w.runId) {
        const [r] = await db.select({ endedAt: runs.endedAt, outcome: runs.outcome }).from(runs).where(eq(runs.id, w.runId));
        if (r?.endedAt && (START_FAILED_OUTCOME.test(r.outcome ?? "") || USAGE_OR_AUTH_OUTCOME.test(r.outcome ?? ""))) why = `its run did not get going (${r.outcome})`;
      }
      if (!why) continue;
      const label = ladder.rung === "fixer" ? "the agent named to fix it" : "the CEO";
      if (await deps.alerts.climbNow(d.id, `not delivered to ${label}: ${why}`)) climbed++;
    }
    return climbed;
  }

  /** The CEO's "Not a fault" answers, counted once each in closed_not_fault. */
  async function notFaults(): Promise<void> {
    const rows = await db
      .select()
      .from(decisions)
      .where(and(eq(decisions.status, "answered"), eq(decisions.answer, NOT_A_FAULT), FAULT_KINDS_SQL, sql`coalesce(${decisions.context}->'fault'->>'tallied', '') <> 'true'`))
      .limit(200);
    for (const d of rows) {
      const f = (d.context as { fault?: FaultContext }).fault;
      if (!f) continue;
      await db.update(decisions).set({ context: mergeContext({ fault: { ...f, tallied: true } }) }).where(eq(decisions.id, d.id));
      await tally(db, d.companyId, f.kind, d.answeredAt ?? now(), { closedNotFault: 1 });
    }
  }

  return {
    raiseFault,

    /**
     * One pass, every minute on the leader (main.ts). Stored rows only, so a restart or a takeover picks up exactly where
     * the last pass was. Order: reconcile the starts, check what is due, the update waits, the features, the daily pile
     * trends, then the receipts.
     */
    async pass(): Promise<{ started: number; checked: number; raised: number; climbed: number }> {
      const t = now();
      const started = await startForBlockers(db, { finishedSince: new Date(t.getTime() - 24 * 3_600_000) });
      // The feature reconcile covers a crash between a done/merge event and its write, as startForBlockers does.
      await startForFeatures(db, { finishedSince: new Date(t.getTime() - 24 * 3_600_000) }).catch(() => 0);
      const due = await dueRows(t);
      const waitFaults = await overdueWaits(t);
      const trendFaults = await trendUp(t).catch(() => 0);
      const climbed = await receipts(t);
      await notFaults();
      return { started, checked: due.checked, raised: due.raised + waitFaults + trendFaults, climbed };
    },
  };
}

/**
 * The fixer's (or the CEO's) answer "this is my plan, done by then" (design 3.2, "acted"): written on the card as evidence,
 * and the time becomes the card's new deadline on its rung. Only the card's current holder may answer. Returns the refusal,
 * or null when it was recorded.
 */
export async function recordFaultPlan(db: Db, p: { companyId: string; agentId: string; decisionId: string; plan: string; by: Date; now: Date }): Promise<string | null> {
  const [d] = await db.select().from(decisions).where(and(eq(decisions.id, p.decisionId), eq(decisions.companyId, p.companyId)));
  if (!d || !(d.context as { fault?: unknown })?.fault) return `No stuck-work fault ${p.decisionId} in your company.`;
  if (d.status !== "open") return "That fault is closed already.";
  const ladder = (d.context as { ladder: Ladder }).ladder;
  const [me] = await db.select({ role: agents.role, name: agents.name }).from(agents).where(eq(agents.id, p.agentId));
  const holds = (ladder.rung === "fixer" && d.forAgentId === p.agentId) || (ladder.rung === "ceo" && me?.role === "ceo");
  if (!holds) return "Only the agent the fault is with now can answer it.";
  const ms = p.by.getTime() - p.now.getTime();
  if (!(ms > 0)) return "The time must be in the future.";
  if (ms > 24 * 3_600_000) return "The time must be within 24 hours. A longer wait belongs in Blocked with a waits-on link or a blocked-until date.";
  const items = [...(((d.context as { items?: unknown[] }).items ?? []) as unknown[]), { question: `Plan from ${me?.name ?? "the fixer"}: ${p.plan} (done by ${hhmm(p.by)})`, at: p.now.toISOString() }];
  const next: Ladder & { planBy?: string } = { ...ladder, since: p.now.toISOString(), minutes: Math.ceil(ms / 60_000), planBy: p.by.toISOString() };
  await db.update(decisions).set({ context: mergeContext({ ladder: next, items }) }).where(and(eq(decisions.id, d.id), eq(decisions.status, "open")));
  return null;
}

/** server_status "faults": each open fault (key, fixer, rung, since, count, next climb) and 7 days of tallies per kind. */
export async function ledgerStatus(db: Db, companyId: string, at: Date) {
  const open = await db.select().from(decisions).where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), FAULT_KINDS_SQL)).orderBy(desc(decisions.createdAt)).limit(50);
  const names = new Map((await db.select({ id: agents.id, name: agents.name }).from(agents).where(eq(agents.companyId, companyId))).map((a) => [a.id, a.name]));
  const faults = open.map((d) => {
    const ctx = d.context as { ladder: Ladder & { planBy?: string }; fault: FaultContext; items?: unknown[] };
    const l = ctx.ladder;
    const nextClimb =
      l.rung === "fixer"
        ? new Date(Date.parse(l.since) + (l.minutes ?? 30) * 60_000).toISOString()
        : l.rung === "ceo" && l.topRung !== "owner"
          ? "stays with the CEO (it goes no higher)"
          : l.rung === "ceo"
            ? "the owner, after the CEO's time limit"
            : null;
    return {
      id: d.id,
      key: ctx.fault.key,
      kind: ctx.fault.kind,
      fixer: l.fixerAgentId ? (names.get(l.fixerAgentId) ?? "an agent no longer on the team") : "the CEO",
      rung: l.rung,
      since: d.createdAt.toISOString(),
      count: ctx.items?.length ?? 1,
      planBy: l.planBy ?? null,
      nextClimbAt: nextClimb,
      notDelivered: l.delivery?.failed ?? null,
    };
  });
  const from = new Date(at.getTime() - 6 * 86_400_000).toISOString().slice(0, 10);
  const tallies = await db
    .select({ kind: detectorTallies.kind, day: detectorTallies.day, checked: detectorTallies.checked, found: detectorTallies.found, raised: detectorTallies.raised, closedNotFault: detectorTallies.closedNotFault })
    .from(detectorTallies)
    .where(and(eq(detectorTallies.companyId, companyId), gte(detectorTallies.day, from)))
    .orderBy(detectorTallies.kind, detectorTallies.day);
  return { open: faults, tallies };
}
