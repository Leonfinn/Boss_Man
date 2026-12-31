/**
 * DR-085 (BOS-3249): the outside-service and trend kinds of the stuck-work ledger (design classes F and G, BOS-3232).
 *
 * - readback-due (F1): a ticket that moved to Blocked, Watching or Done on a submit reply (a receipt, not the outcome) gets a
 *   readback deadline: the date the agent gave, at most 3 days. A run or an agent reply on the ticket since the move is the
 *   result being recorded; the deadline passing with none raises one fault to the assignee, never to the owner.
 * - trend-up (G2): once a day, store each work pile's count (Blocked, Watching, In progress with no run) and compare it with
 *   the same reading 7 days earlier. A pile up more than 30% raises one CEO fault, keyed per pile.
 * - feature-all-done-not-released (G5): the last ticket of a feature closed and the feature is not Released a day later:
 *   one fault to the product manager, keyed per feature.
 *
 * The rules live here so stuck-ledger.ts stays small; it adds them to EXPECT_RULES and calls `startReadbackKinds`, the
 * feature reconcile and `trendUp` in its pass. As the hand-over kinds' file does, this imports only TYPES from
 * stuck-ledger.ts (no runtime cycle).
 */
import { and, desc, eq, gte, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, companies, features, runs, stuckCounts, ticketMessages, tickets } from "../db/schema.js";
import type { ClearWhen } from "./alert-clearing.js";
// A runtime import of the writer: called only at pass/event time, so the module cycle (stuck-ledger.ts imports this file) is safe.
import { startExpectation } from "./stuck-ledger.js";
import type { ExpectRow, ExpectRule } from "./stuck-ledger.js";

export const READBACK_KINDS = ["readback-due", "trend-up", "feature-all-done-not-released"] as const;
export type ReadbackKind = (typeof READBACK_KINDS)[number];

/** The longest a readback wait may be: the agent's date, at most 3 days (the standing rule "Outside services"). */
export const READBACK_MAX_MS = 3 * 86_400_000;
/** The work piles trend-up watches: each is a stored reading a day, compared with the same kind 7 days earlier. */
export type StuckPileKind = "blocked" | "watching" | "in-progress-no-run";
export const STUCK_PILES: StuckPileKind[] = ["blocked", "watching", "in-progress-no-run"];
/** A pile that grew more than this over the week raises one fault (G2: 49 -> 62 -> 82 went unnoticed). */
export const TREND_GROWTH = 0.3;
/** How old the week-ago reading may be; past this the baseline is stale and no trend is reported. */
export const TREND_BASELINE_MAX_DAYS = 10;

/** A deadline a reconcile wants written (stuck-ledger.ts startExpectation does the insert). */
export type ReadbackStart = { companyId: string; kind: ReadbackKind; subject: string; ref: unknown; startedAt: Date; dueAt?: Date };

type ReadbackRef = { state: "blocked" | "watching" | "done"; what: string };
type TrendRef = { pile: StuckPileKind; value: number; weekAgo: number };
type FeatureRef = { featureId: string; lastClosedAt: string };

/**
 * A feature's delivery tickets: a follow-up created after the feature went live is not delivery work (BOS-2686).
 * Shared by startForFeatures, the feature-all-done-not-released rule and its closer, so all three use one test (BOS-4750).
 */
export function deliveryTickets<T extends { stateChangedAt: Date | null }>(feature: { liveBaselineAt: Date | null }, tk: T[]): T[] {
  const live = feature.liveBaselineAt;
  return tk.filter((t) => !live || !t.stateChangedAt || t.stateChangedAt <= live);
}

/** Does the feature still have an open delivery ticket? (BOS-4750: the rule and its closer both ask this.) */
export async function featureHasOpenDeliveryTickets(db: Db, featureId: string): Promise<boolean> {
  const [f] = await db.select({ liveBaselineAt: features.liveBaselineAt }).from(features).where(eq(features.id, featureId));
  if (!f) return false;
  const tk = await db.select({ state: tickets.systemState, stateChangedAt: tickets.stateChangedAt }).from(tickets).where(eq(tickets.featureId, featureId));
  return deliveryTickets(f, tk).some((t) => t.state !== "done");
}
const hhmm = (d: Date) => `${d.toISOString().slice(11, 16)} UTC`;
const dayMonth = (d: Date) => `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })}`;
const day = (d: Date) => d.toISOString().slice(0, 10);

async function ticketTitle(db: Db, id: string): Promise<string> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return "a ticket";
  const [t] = await db.select({ title: tickets.title }).from(tickets).where(eq(tickets.id, id));
  return t ? `"${t.title}"` : "a ticket";
}

/**
 * A company's product manager (hired from the product-manager template, not retired or paused), or null. As self-deploy.ts
 * and infraEngineer do, the role is the template, not a name.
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

export const READBACK_RULES: Record<ReadbackKind, ExpectRule> = {
  // Design 4F: a ticket that moved to Blocked, Watching or Done on a submit reply (a receipt, not the outcome) gets a
  // readback deadline: the date the agent gave, at most 3 days. A run or an agent reply on the ticket since the move is
  // the result being recorded; the deadline passing with none raises one fault to the assignee, never to the owner.
  "readback-due": {
    dueAfterMin: 0,
    actByMin: 60,
    source: "table",
    closesWhen: "the ticket's assignee has run on the ticket or replied on it with the reading, or the ticket has left the state it was waiting in",
    async met(db, row) {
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
    ticketOf: async (_db, row) => row.subject,
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
  },
  // Design 4G: once a day, a work pile (Blocked, Watching, In progress with no run) more than 30% higher than the same
  // reading 7 days earlier raises one CEO fault, keyed per pile. Adapter: trendUp raises it; there is no deadline row.
  "trend-up": {
    dueAfterMin: 0,
    actByMin: 60,
    source: "adapter",
    closesWhen: "the pile is no longer that much higher than it was a week before",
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
    closesWhen: "the feature is marked Released",
    async met(db, row) {
      const featureId = (row.subjectRef as FeatureRef).featureId;
      if (!featureId) return "no feature is named";
      const [f] = await db.select({ status: features.status }).from(features).where(eq(features.id, featureId));
      if (!f) return "the feature is gone";
      if (f.status === "released") return "the feature is released";
      if (await featureHasOpenDeliveryTickets(db, featureId)) return "the feature has open delivery tickets";
      return null;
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
      const closed = new Date(ref.lastClosedAt);
      return `Every ticket planned for the feature "${f?.title ?? "a feature"}" is done. The last one closed on ${dayMonth(closed)} at ${hhmm(closed)}, but the feature is still not marked Released. If it has shipped, mark it Released. If work is left, add a ticket for it to the feature.`;
    },
    clearWhen: (row) => ({ kind: "featureReleased", featureId: (row.subjectRef as FeatureRef).featureId }),
  },
};

/**
 * Books a readback deadline (design 4F) for a ticket that moved to Blocked, Watching or Done on a submit reply. `dueAt` is
 * the date the agent gave, clamped to READBACK_MAX_MS ahead; `what` is the reading it expects. Called where the move happens
 * (set_ticket_state, after the move) and by `startReadbackKinds` in the ledger's reconcile, so a crash between the two is
 * covered on the next pass. Idempotent for the same start (unique index).
 */
export async function readbackStart(db: Db, e: { companyId: string; ticketId: string; state: "blocked" | "watching" | "done"; what: string; startedAt: Date; dueAt: Date }): Promise<ReadbackStart> {
  const cap = e.startedAt.getTime() + READBACK_MAX_MS;
  const dueAt = new Date(Math.min(e.dueAt.getTime(), cap));
  return { companyId: e.companyId, kind: "readback-due", subject: e.ticketId, ref: { state: e.state, what: e.what } satisfies ReadbackRef, startedAt: e.startedAt, dueAt };
}

/**
 * Reconciles readback-due from stored rows: a ticket that moved to Blocked, Watching or Done within the last day has a
 * state-note receipt (a submit reply) if `submitReply` is true for its note. The reading's start is the state's own change
 * time; the date is the ticket's own parked date where it has one, else the 3-day cap. A crash between the move and its write
 * loses nothing. Idempotent: the same start is written again as a no-op.
 */
export async function startReadbackKinds(db: Db, at: Date, submitReply: (text: string) => boolean): Promise<ReadbackStart[]> {
  const since = new Date(at.getTime() - 24 * 3_600_000);
  const rows = await db
    .select({ id: tickets.id, companyId: tickets.companyId, systemState: tickets.systemState, stateNote: tickets.stateNote, stateChangedAt: tickets.stateChangedAt, blockedUntil: tickets.blockedUntil, watchUntil: tickets.watchUntil })
    .from(tickets)
    .where(and(inArray(tickets.systemState, ["blocked", "watching", "done"]), gte(tickets.stateChangedAt, since)));
  const out: ReadbackStart[] = [];
  for (const t of rows) {
    if (!submitReply(t.stateNote ?? "")) continue;
    const state = t.systemState as "blocked" | "watching" | "done";
    const gave = state === "blocked" ? t.blockedUntil : state === "watching" ? t.watchUntil : null;
    const startedAt = t.stateChangedAt;
    out.push(await readbackStart(db, { companyId: t.companyId, ticketId: t.id, state, what: (t.stateNote ?? "").trim() || `the ${state} ticket's outside-service reading`, startedAt, dueAt: gave ?? new Date(startedAt.getTime() + READBACK_MAX_MS) }));
  }
  return out;
}

/**
 * Reconciles feature-all-done-not-released (design 4G/original G5): a feature that is not released, has tickets, all of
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
    const tk = await db.select({ state: tickets.systemState, mergedAt: tickets.mergedAt, stateChangedAt: tickets.stateChangedAt, liveBaselineAt: features.liveBaselineAt }).from(tickets).innerJoin(features, eq(features.id, tickets.featureId)).where(eq(tickets.featureId, f.id));
    if (!tk.length) continue;
    // A follow-up created after the feature went live is not delivery work (BOS-2686): only count tickets that were part of it.
    const delivery = deliveryTickets(tk[0]!, tk);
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

/** A fault to raise for a trend-up find: the ledger's raiseFault does the card (passed in to avoid a runtime cycle). */
export type TrendFault = { companyId: string; kind: "trend-up"; key: string; ticketId: null; evidence: string; fixerAgentId: null; blocksOwner: false; clearWhen: ClearWhen };

/**
 * trend-up (design 4G): once a day, store each pile's reading, then for each pile compare it with the same reading 7 days
 * earlier. A pile up more than 30% raises one fault, keyed per pile, to the CEO. A second day still up folds once into the
 * open card (adds evidence, wakes nobody, does not count towards the hourly cap); a day back down lets the closer withdraw
 * it. `alreadyRaisedToday`/`openFault`/`capped` are passed in by stuck-ledger.ts so this file needs none of its private helpers.
 */
export async function trendUp(
  db: Db,
  at: Date,
  deps: {
    raise: (f: TrendFault) => Promise<{ id: string } | null>;
    alreadyRaisedToday: (companyId: string, key: string, since: Date) => Promise<boolean>;
    openFault: (companyId: string, key: string) => Promise<{ id: string } | null>;
    capped: (companyId: string, t: Date) => Promise<boolean>;
    tally: (companyId: string, kind: string, at: Date, add: { checked: number; found: number; raised: number }) => Promise<void>;
  },
): Promise<number> {
  const cos = await db.select({ id: companies.id }).from(companies).where(eq(companies.paused, false));
  let raised = 0;
  for (const c of cos) {
    // Once a day: if today's reading is already stored, later passes in the same day read it instead of re-counting.
    const storedToday = await db.select({ kind: stuckCounts.kind, value: stuckCounts.value }).from(stuckCounts).where(and(eq(stuckCounts.companyId, c.id), eq(stuckCounts.day, day(at))));
    const today = storedToday.length === STUCK_PILES.length
      ? (Object.fromEntries(storedToday.map((r) => [r.kind, r.value])) as Record<StuckPileKind, number>)
      : await snapshotPiles(db, c.id, at);
    for (const pile of STUCK_PILES) {
      const weekAgo = await weekAgoPile(db, c.id, pile, at);
      if (weekAgo === null || weekAgo <= 0) continue;
      const value = today[pile];
      if (!(value > weekAgo * (1 + TREND_GROWTH))) continue;
      const key = `trend-up:${pile}`;
      if (await deps.alreadyRaisedToday(c.id, key, new Date(`${day(at)}T00:00:00.000Z`))) continue;
      const wasOpen = await deps.openFault(c.id, key);
      // Folding into an already-open card creates no new fault, so it never checks or trips the 20-an-hour cap.
      if (!wasOpen && (await deps.capped(c.id, at))) continue;
      const rule = READBACK_RULES["trend-up"];
      const row: ExpectRow = { id: null, companyId: c.id, kind: "trend-up", subject: pile, subjectRef: { pile, value, weekAgo } satisfies TrendRef, startedAt: at, dueAt: at };
      const card = await deps.raise({ companyId: c.id, kind: "trend-up", key, ticketId: null, evidence: await rule.words(db, row), fixerAgentId: null, blocksOwner: false, clearWhen: rule.clearWhen(row) });
      await deps.tally(c.id, "trend-up", at, { checked: 1, found: 1, raised: card && !wasOpen ? 1 : 0 });
      if (card && !wasOpen) raised++;
    }
  }
  return raised;
}
