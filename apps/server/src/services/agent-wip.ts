// The work-in-progress limit per agent (BOS-1029): an agent finishes before it starts more.
// One counting rule decides what counts as WIP, for a board column and for an agent alike:
// tickets whose state is in_progress (a ticket that only waits on a queued check still counts;
// review, blocked and done don't). moveTicket asks `agentWipHold` on every move into in_progress.
import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, ne, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { figureText, parkedOnPurpose, ticketRef, type InHandHoldDetail, type WorkInHandDailyRow, type WorkInHandNext, type WorkInHandReport, type WorkInHandSummary } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { openBlockers } from "./ticket-links.js";
import { ticketBlockerOpenSql } from "./blocker-sql.js";
import { agents, companies, decisions, engagements, runs, settings, ticketDependencies, tickets, wakes } from "../db/schema.js";

/** Default tickets in progress per agent: one being worked, one waiting on its check. */
export const DEFAULT_AGENT_WIP_LIMIT = 2;

export type WipLimits = { agent: number | null; company: number | null };

/** The owner's limits from Settings; absent means the default per agent and no company-wide cap. `null` is "No limit". */
export async function readWipLimits(db: Db): Promise<WipLimits> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, "wip_limits"));
  const v = row?.value as { agent?: number | null; company?: number | null } | undefined;
  return { agent: v && "agent" in v ? (v.agent ?? null) : DEFAULT_AGENT_WIP_LIMIT, company: v?.company ?? null };
}

/**
 * BOS-2875 / BOS-2911: for each ready ticket whose assignee already has `agentLimit` tickets counting toward their limit, the
 * refs of those tickets ("BOS-4", "BOS-9"): it is queued behind them. Tickets under their limit, or with no assignee, are left out.
 */
export async function queuedBehindByTicket(
  db: Db,
  ready: Array<{ id: string; assigneeAgentId: string | null }>,
  prefix: string | null | undefined,
  agentLimit: number | null,
): Promise<Map<string, string[]>> {
  // not state: a local built and returned within this call
  const out = new Map<string, string[]>();
  const assignees = [...new Set(ready.map((r) => r.assigneeAgentId).filter((x): x is string => !!x))];
  if (agentLimit == null || !assignees.length) return out;
  const counting = await db
    .select({ assigneeAgentId: tickets.assigneeAgentId, number: tickets.number })
    .from(tickets)
    .where(and(inArray(tickets.assigneeAgentId, assignees), eq(tickets.systemState, "in_progress"), sql`not ${cantMoveSql}`))
    .orderBy(asc(tickets.number));
  // not state: a local built and dropped within this call
  const refsBy = new Map<string, string[]>();
  for (const w of counting) refsBy.set(w.assigneeAgentId!, [...(refsBy.get(w.assigneeAgentId!) ?? []), ticketRef(prefix, w.number) ?? `#${w.number}`]);
  for (const r of ready) {
    const refs = r.assigneeAgentId ? refsBy.get(r.assigneeAgentId) : undefined;
    if (refs && refs.length >= agentLimit) out.set(r.id, refs);
  }
  return out;
}

/** The one WIP counting rule: tickets matching `where` (a board column's tickets of its state, or an agent's in-progress ones), not counting `exceptId`. */
export async function countWip(db: Db, where: SQL | undefined, exceptId?: string): Promise<number> {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(tickets)
    .where(and(where, exceptId ? ne(tickets.id, exceptId) : undefined));
  return r?.n ?? 0;
}

/**
 * In-progress tickets that can't move don't count towards a limit (BOS-1172): one with an open waits-on link to an
 * unfinished ticket, a plan-first one whose plan waits on the owner, and any merged one (BOS-1907: it only waits for its
 * after-merge check or watch, whether or not it is live yet). A ticket with only a schedule_check booked still counts: nobody visibly holds it.
 */
/** The tickets table or an alias of it (a subquery's `doing`, `mine`): only the columns the rule reads. */
type TicketsOrAlias = Record<"id" | "planFirst" | "planApprovedAt" | "plan" | "mergedAt" | "goLiveWait" | "assigneeAgentId", SQLWrapper>;
/**
 * BOS-1908: the assignee has a live run that isn't a chat on another ticket, so this one is parked behind it ("Agent busy on
 * BOS-N") and counts toward no limit until its agent is free. Same run rule as `isWorkingRun` and `agentBusy`. A run on a ticket still
 * waiting in Backlog or Ready (a start the limit held, woken to carry on with older work) is not "busy on" it: that agent is working its in-progress tickets.
 */
export const agentBusyElsewhereFor = (t: Pick<TicketsOrAlias, "id" | "assigneeAgentId">) => sql`exists (
  select 1 from runs br join tickets brt on brt.id = br.ticket_id
  where br.agent_id = ${t.assigneeAgentId} and br.ended_at is null and br.ticket_id <> ${t.id}
  and (br.purpose is null or br.purpose <> 'chat') and brt.system_state not in ('backlog', 'ready')
)`;
/**
 * BOS-4008: whether a ticket currently has an open plan approval card (ExitPlanMode permission or submit_plan question).
 * Matches BOS-4005's watchdog rule: unplanned plan-first tickets and "Keep planning" send-backs have no open plan card,
 * so they wait on their assignee rather than on plan approval.
 */
export const openPlanCardFor = (t: Pick<TicketsOrAlias, "id">) => sql`exists (
  select 1 from decisions pd
  where pd.status = 'open'
    and pd.context->>'plan' = 'true'
    and pd.context->>'type' in ('permission', 'question')
    and pd.context->>'ticketId' = ${t.id}::text
)`;
export const awaitingPlanApprovalFor = (t: Pick<TicketsOrAlias, "id" | "planFirst" | "planApprovedAt">) =>
  sql`(${t.planFirst} and ${t.planApprovedAt} is null and ${openPlanCardFor(t)})`;
export const awaitingPlanApprovalSql = awaitingPlanApprovalFor(tickets);

export async function hasOpenPlanCard(db: Db, ticketId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: decisions.id })
    .from(decisions)
    .where(
      and(
        eq(decisions.status, "open"),
        sql`${decisions.context}->>'plan' = 'true'`,
        sql`${decisions.context}->>'type' in ('permission', 'question')`,
        sql`${decisions.context}->>'ticketId' = ${ticketId}`,
      ),
    )
    .limit(1);
  return !!row;
}

/** `keepBusy` (BOS-4062): leave out the "agent busy elsewhere" exemption, so a ticket parked behind its agent's live run still counts. */
export const cantMoveFor = (t: TicketsOrAlias, opts?: { planByCard?: boolean; keepBusy?: boolean }) => sql`(
  exists (select 1 from ticket_dependencies d join tickets b on b.id = d.blocker_ticket_id
          where d.blocked_ticket_id = ${t.id} and ${ticketBlockerOpenSql("d", "b")})
  or ${opts?.planByCard ? awaitingPlanApprovalFor(t) : sql`(${t.planFirst} and ${t.planApprovedAt} is null and ${t.plan} is not null)`}
  or ${t.mergedAt} is not null
  ${opts?.keepBusy ? sql`` : sql`or ${agentBusyElsewhereFor(t)}`}
)`;
export const cantMoveSql = cantMoveFor(tickets);

/**
 * The SQL twin of the non-ticket half of `openBlockers`: an open decision or an engagement not signed off holds the
 * ticket (nothing will start it), so an agent whose only work is held that way is idle, not busy (DR-061 Q3). Kept out of
 * `cantMoveFor` so the WIP count, which only the ticket links and plan/go-live waits free, doesn't move.
 */
export const heldByCardFor = (t: Pick<TicketsOrAlias, "id">) => sql`exists (
  select 1 from ticket_dependencies hd
  left join decisions hdec on hdec.id = hd.blocker_decision_id
  left join engagements heng on heng.id = hd.blocker_engagement_id
  where hd.blocked_ticket_id = ${t.id} and (hdec.status = 'open' or (heng.id is not null and heng.status <> 'signed_off'))
)`;
/** Whether an in-progress or ready ticket is something nobody can work on now: it can't move, or a card or engagement holds it. */
export const nothingToDoFor = (t: TicketsOrAlias, opts?: { planByCard?: boolean }) => sql`(${cantMoveFor(t, opts)} or ${heldByCardFor(t)})`;

/**
 * The ticket's request_check job is queued or running (BOS-1479): it has nothing to do but wait for the check line,
 * which can be 30 deep. Such a ticket is freed from the COMPANY limit only (`cantMoveForCompany`); it still counts toward
 * its agent's own limit, so one agent can't keep starting work and adding checks to a long queue. A merge job doesn't count:
 * a merging ticket is in review, not in progress.
 */
export const waitsOnCheckFor = (t: Pick<TicketsOrAlias, "id">) => sql`exists (select 1 from check_jobs cj where cj.ticket_id = ${t.id} and cj.kind = 'pre_review' and cj.state in ('queued', 'running'))`;
export const cantMoveForCompany = (t: TicketsOrAlias) => sql`(${cantMoveFor(t)} or ${waitsOnCheckFor(t)})`;

/** `scope: "company"` also frees tickets that only wait on a queued or running check (BOS-1479). */
export const countInProgress = (db: Db, where: SQL | undefined, exceptId?: string, scope: "agent" | "company" = "agent") =>
  countWip(db, and(eq(tickets.systemState, "in_progress"), sql`not ${scope === "company" ? cantMoveForCompany(tickets) : cantMoveSql}`, where), exceptId);

export type WipExempt = "waits" | "plan" | "live" | "busy";

/** Why an in-progress ticket doesn't count towards the limit (same rule as cantMoveSql); null when it counts. `openWaits`: it has an open waits-on link to an unfinished ticket. `busyOn`: its agent is running this other ticket (BOS-1908). */
export function wipExemptKind(t: { planFirst: boolean; planApprovedAt: Date | null; plan: string | null; mergedAt: Date | null; goLiveWait: string | null }, openWaits: boolean, busyOn: string | null = null): WipExempt | null {
  if (openWaits) return "waits";
  if (t.planFirst && !t.planApprovedAt && t.plan) return "plan";
  if (t.mergedAt) return "live";
  if (busyOn) return "busy";
  return null;
}

export const agentWipCount = (db: Db, agentId: string, exceptId?: string) => countInProgress(db, eq(tickets.assigneeAgentId, agentId), exceptId);

/**
 * BOS-4062: the agent's in-progress tickets that hold a slot for a failed check's send-back: the same as `agentWipCount`, but a ticket
 * parked behind the agent's own live run still counts. An agent running one of its 2 tickets holds 2, not 1 (the busy exemption
 * would count only the one running), and a third ticket must wait in Ready rather than join them.
 */
export const agentHeldCount = (db: Db, agentId: string, exceptId?: string) =>
  countWip(db, and(eq(tickets.systemState, "in_progress"), sql`not ${cantMoveFor(tickets, { keepBusy: true })}`, eq(tickets.assigneeAgentId, agentId)), exceptId);

/**
 * BOS-1906: tickets an agent has in "Being checked" (in review, held for a quick check). They count toward neither WIP limit
 * (they are not in progress), and since BOS-2385 they no longer hold the agent's next start either; only displays read this.
 */
export const beingCheckedCount = (db: Db, agentId: string, exceptId?: string) =>
  countWip(db, and(eq(tickets.systemState, "review"), isNotNull(tickets.checkHoldAt), eq(tickets.assigneeAgentId, agentId)), exceptId);

/**
 * True when the ticket was started before: coming back to it is finishing, never a new start. BOS-4466: read from the first-start
 * time a database trigger keeps (so no column move can unstart it), and a merged ticket counts as started (a reopened one is not new work).
 */
export async function wasStarted(db: Db, ticketId: string): Promise<boolean> {
  const [r] = await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.id, ticketId), or(isNotNull(tickets.firstStartedAt), isNotNull(tickets.mergedAt))));
  return !!r;
}

/** BOS-4466: the work-in-hand limits (Settings): per agent, per company, and how many of the company's places are kept (see `agentWipHold`). */
export const WORK_IN_HAND_KEY = "work_in_hand_limits";
export const DEFAULT_IN_HAND_LIMITS = { agent: 4, company: 40, kept: 3 } as const;
export type InHandLimits = { agent: number; company: number; kept: number };

/** The owner's limits, or the defaults when none were saved or the saved value is not three whole numbers (a bad value never loosens a limit). */
export async function readInHandLimits(db: Db): Promise<InHandLimits> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, WORK_IN_HAND_KEY));
  const v = row?.value as Partial<InHandLimits> | undefined;
  const ok = (n: unknown, min: number) => typeof n === "number" && Number.isInteger(n) && n >= min;
  // With nothing saved, the per-agent default is never below an in-progress limit the owner had already raised.
  if (!v || !ok(v.agent, 1) || !ok(v.company, 1) || !ok(v.kept, 0) || v.kept! > v.company!) return { ...DEFAULT_IN_HAND_LIMITS, agent: Math.max(DEFAULT_IN_HAND_LIMITS.agent, (await readWipLimits(db)).agent ?? 0) };
  return { agent: v.agent!, company: v.company!, kept: v.kept! };
}

/** How many kept places one agent may hold at once: a kept start may be its agent's fifth (the design's "its agent's fifth"). */
export const KEPT_AGENT_EXTRA = 1;

/**
 * BOS-4466: the one count of work in hand. A ticket counts from its first start (`firstStartedAt`, set by a database trigger) until it
 * is merged or done (done includes cancelled), whatever its state or column: in progress, blocked, held, in review, "Being checked",
 * or put back in Backlog or Ready. A ticket assigned to the owner is the owner's own work and is left out. `agentId` narrows it to
 * one agent; `exceptId` leaves the ticket being started out of its own count.
 */
/** The shared base predicate for work in hand: started, not merged or done, and not owner-assigned. */
const inHandBaseSql = () =>
  and(isNotNull(tickets.firstStartedAt), isNull(tickets.mergedAt), ne(tickets.systemState, "done"), eq(tickets.assignedToOwner, false));

const inHandWhere = (scope: { agentId?: string; companyId: string; exceptId?: string }) =>
  and(
    eq(tickets.companyId, scope.companyId),
    scope.agentId ? eq(tickets.assigneeAgentId, scope.agentId) : undefined,
    inHandBaseSql(),
    scope.exceptId ? ne(tickets.id, scope.exceptId) : undefined,
  );

export const workInHandCount = (db: Db, scope: { agentId?: string; companyId: string; exceptId?: string }) => countWip(db, inHandWhere(scope));

/** The tickets in hand that took a kept place when they started (`kept_place`, written by the move). */
const keptPlacesInUse = (db: Db, scope: { agentId?: string; companyId: string; exceptId?: string }) => countWip(db, and(inHandWhere(scope), eq(tickets.keptPlace, true)));

/**
 * BOS-4468: agents among `agentIds` currently at or over their per-agent work-in-hand limit (`workInHandCount >= limit`).
 * One grouped query using the same `inHandWhere` counting rule as enforcement, so supply and idle-agent alarms never
 * list a full builder as idle.
 */
export async function fullInHandAgentIds(db: Db, agentIds: string[], agentLimit?: number): Promise<Set<string>> {
  const out = new Set<string>(); // not state: built and returned for this call
  if (!agentIds.length) return out;
  const limit = agentLimit ?? (await readInHandLimits(db)).agent;
  const rows = await db
    .select({ agentId: tickets.assigneeAgentId, n: sql<number>`count(*)::int` })
    .from(tickets)
    .where(and(inArray(tickets.assigneeAgentId, agentIds), inHandBaseSql()))
    .groupBy(tickets.assigneeAgentId);
  for (const r of rows) if (r.agentId && r.n >= limit) out.add(r.agentId);
  return out;
}

/**
 * BOS-4468: the single ticket in hand closest to merging or finishing in this scope: an active merge job first, then
 * in review (not held for a quick check), then being checked, then in progress, then anything else; oldest state change
 * and lowest number first. Used by the live "Starts when…" line, the Board pause notice, and the CEO company-limit note.
 */
export async function nextInHandToLand(
  db: Db,
  scope: { companyId: string; agentId?: string; keptOnly?: boolean; exceptId?: string },
): Promise<WorkInHandNext | null> {
  const rank = sql<number>`case
    when exists (select 1 from check_jobs cj where cj.ticket_id = ${tickets.id} and cj.kind = 'merge' and cj.state in ('running', 'queued')) then 0
    when ${tickets.systemState} = 'review' and ${tickets.checkHoldAt} is null then 1
    when ${tickets.systemState} = 'review' then 2
    when ${tickets.systemState} = 'in_progress' then 3
    else 4
  end`;
  const [r] = await db
    .select({ id: tickets.id, number: tickets.number, title: tickets.title, state: tickets.systemState, prefix: companies.ticketPrefix })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(inHandWhere(scope), scope.keptOnly ? eq(tickets.keptPlace, true) : undefined))
    .orderBy(asc(rank), asc(tickets.stateChangedAt), asc(tickets.number))
    .limit(1);
  if (!r) return null;
  return { id: r.id, ref: ticketRef(r.prefix, r.number) ?? `#${r.number ?? r.id.slice(0, 6)}`, title: r.title, state: r.state };
}

const DAY_MS = 86_400_000;
const roundPerDay = (merged7: number) => Math.round((merged7 / 7) * 10) / 10;

/**
 * BOS-4468: company-wide work-in-hand summary for the Board, Reports, and Settings: current count, limit, kept places,
 * 7-day merge rate, and the ticket closest to landing.
 */
export async function workInHandSummary(db: Db, companyId: string, now: Date = new Date()): Promise<WorkInHandSummary> {
  const hand = await readInHandLimits(db);
  const count = await workInHandCount(db, { companyId });
  const keptInUse = await keptPlacesInUse(db, { companyId });
  const since = new Date(now.getTime() - 7 * DAY_MS);
  const [m] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(tickets)
    .where(and(eq(tickets.companyId, companyId), isNotNull(tickets.mergedAt), gte(tickets.mergedAt, since), lte(tickets.mergedAt, now)));
  const mergedLast7Days = m?.n ?? 0;
  const nextToLand = count > 0 ? await nextInHandToLand(db, { companyId }) : null;
  return {
    count,
    limit: hand.company,
    kept: hand.kept,
    ordinaryLimit: Math.max(0, hand.company - hand.kept),
    keptInUse,
    mergedLast7Days,
    mergedPerDay: roundPerDay(mergedLast7Days),
    nextToLand,
  };
}

/** BOS-4468: work-in-hand summary plus the last 7 UTC days of merges and cancellations for the Workflow report. */
export async function workInHandReport(db: Db, companyId: string, now: Date = new Date()): Promise<WorkInHandReport> {
  const summary = await workInHandSummary(db, companyId, now);
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const firstDay = new Date(todayUtc - 6 * DAY_MS);
  const mergedRows = await db
    .select({ day: sql<string>`to_char(${tickets.mergedAt} at time zone 'UTC', 'YYYY-MM-DD')`, n: sql<number>`count(*)::int` })
    .from(tickets)
    .where(and(eq(tickets.companyId, companyId), isNotNull(tickets.mergedAt), gte(tickets.mergedAt, firstDay), lte(tickets.mergedAt, now)))
    .groupBy(sql`to_char(${tickets.mergedAt} at time zone 'UTC', 'YYYY-MM-DD')`);
  const cancelledRows = await db
    .select({ day: sql<string>`to_char(${tickets.stateChangedAt} at time zone 'UTC', 'YYYY-MM-DD')`, n: sql<number>`count(*)::int` })
    .from(tickets)
    .where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "done"), eq(tickets.outcome, "cancelled"), gte(tickets.stateChangedAt, firstDay), lte(tickets.stateChangedAt, now)))
    .groupBy(sql`to_char(${tickets.stateChangedAt} at time zone 'UTC', 'YYYY-MM-DD')`);
  const mergedBy = new Map(mergedRows.map((r) => [r.day, r.n]));
  const cancelledBy = new Map(cancelledRows.map((r) => [r.day, r.n]));
  const daily: WorkInHandDailyRow[] = Array.from({ length: 7 }, (_, i) => {
    const date = new Date(todayUtc - (6 - i) * DAY_MS).toISOString().slice(0, 10);
    return { date, merged: mergedBy.get(date) ?? 0, cancelled: cancelledBy.get(date) ?? 0 };
  });
  return { ...summary, daily };
}

/** BOS-4468: per-company measured work in hand and 7-day merge rate, shown beside the company limit in Settings. */
export async function workInHandByCompany(
  db: Db,
  now: Date = new Date(),
): Promise<Record<string, { count: number; mergedLast7Days: number; mergedPerDay: number }>> {
  const since = new Date(now.getTime() - 7 * DAY_MS);
  const cos = await db.select({ id: companies.id }).from(companies);
  const counts = await db
    .select({ companyId: tickets.companyId, n: sql<number>`count(*)::int` })
    .from(tickets)
    .where(inHandBaseSql())
    .groupBy(tickets.companyId);
  const merges = await db
    .select({ companyId: tickets.companyId, n: sql<number>`count(*)::int` })
    .from(tickets)
    .where(and(isNotNull(tickets.mergedAt), gte(tickets.mergedAt, since), lte(tickets.mergedAt, now)))
    .groupBy(tickets.companyId);
  const countBy = new Map(counts.map((r) => [r.companyId, r.n]));
  const mergeBy = new Map(merges.map((r) => [r.companyId, r.n]));
  const out: Record<string, { count: number; mergedLast7Days: number; mergedPerDay: number }> = {};
  for (const c of cos) {
    const mergedLast7Days = mergeBy.get(c.id) ?? 0;
    out[c.id] = { count: countBy.get(c.id) ?? 0, mergedLast7Days, mergedPerDay: roundPerDay(mergedLast7Days) };
  }
  return out;
}

/** The tickets behind the count, oldest first, as "BOS-4" refs: the reason a held start names. */
export async function workInHandRefs(db: Db, scope: { agentId?: string; companyId: string; exceptId?: string }): Promise<string[]> {
  const rows = await db.select({ number: tickets.number, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(inHandWhere(scope)).orderBy(asc(tickets.number));
  return rows.map((r) => ticketRef(r.prefix, r.number) ?? "a ticket");
}

type Marks = Pick<typeof tickets.$inferSelect, "urgent" | "fixesLive" | "keptMarkBy"> & { fixesMergeCheck?: boolean };

/** Whether the owner, the CEO or Boss Man itself (not an agent, not a manager) marked this ticket urgent, as fixing a live fault or as fixing the merge check. See `services/kept-mark.ts`. */
export const hasKeptMark = (t: Marks): boolean =>
  (t.keptMarkBy === "owner" || t.keptMarkBy === "ceo" || t.keptMarkBy === "system") && (t.urgent || !!t.fixesLive?.trim() || !!t.fixesMergeCheck);

/**
 * BOS-4466: the unstarted root of a wait: not started, nothing of its own open that it waits on, and started, unfinished work
 * waits on it through links still open, directly or through a chain. Starting it is what lets that work move.
 */
export async function isRootOfWait(db: Db, t: Pick<typeof tickets.$inferSelect, "id" | "firstStartedAt">): Promise<boolean> {
  if (t.firstStartedAt) return false;
  if (await ticketIsBlocked(db, t.id)) return false;
  const seen = new Set([t.id]);
  let below = [t.id];
  while (below.length) {
    const waiting = await db
      .select({ id: tickets.id, firstStartedAt: tickets.firstStartedAt, assignedToOwner: tickets.assignedToOwner })
      .from(tickets)
      .where(
        and(
          ne(tickets.systemState, "done"),
          isNull(tickets.mergedAt),
          sql`exists (select 1 from ticket_dependencies d join tickets b on b.id = d.blocker_ticket_id
            where d.blocked_ticket_id = ${tickets.id} and ${inArray(sql`b.id`, below)} and ${ticketBlockerOpenSql("d", "b")})`,
        ),
      );
    if (waiting.some((w) => w.firstStartedAt && !w.assignedToOwner)) return true;
    below = waiting.map((w) => w.id).filter((id) => !seen.has(id));
    for (const id of below) seen.add(id);
  }
  return false;
}

/** A kept place: the owner's or the CEO's urgent or live-fix mark, or the unstarted root of a wait. */
export async function keptStart(db: Db, t: typeof tickets.$inferSelect): Promise<"mark" | "root" | null> {
  if (hasKeptMark(t)) return "mark";
  return (await isRootOfWait(db, t)) ? "root" : null;
}

/** The status reason a wake carries when its launch was refused by a WIP limit: such a wake doesn't use up the day's idle-slot allowance (BOS-1180). */
export const WIP_REFUSED_REASON = "held by the WIP limit";

/** `next_up` (BOS-1908): the agent is running another ticket. `second`: it already has a Next up, so this one waits unmarked behind it. */
export type WipHold = {
  reason: string;
  limit: number;
  scope: "agent" | "company" | "queue" | "next_up" | "in_hand";
  second?: boolean;
  /** `in_hand` only: whether the agent's own count or the company's holds it. */
  inHandFull?: "agent" | "company";
  /** BOS-4468: live detail for `in_hand` holds so the Board and Ticket page show "Starts when…". */
  inHand?: InHandHoldDetail;
  /** BOS-5074 review: which queue limits were over, so the shared start words pick the right sentence. */
  queueLimits?: { checks: boolean; owner: boolean };
};

/** How long a Next up may wait before the CEO is asked (BOS-1908). */
export const NEXT_UP_STALE_MS = 24 * 3_600_000;

/** The ticket a live, non-chat run of the agent is on, other than `exceptTicketId`: why a new start has to wait. Null when the agent isn't running another ticket. */
export async function runningOtherTicket(db: Db, agentId: string, exceptTicketId: string): Promise<{ id: string; ref: string } | null> {
  const [r] = await db
    .select({ id: tickets.id, number: tickets.number, prefix: companies.ticketPrefix })
    .from(runs)
    .innerJoin(tickets, eq(tickets.id, runs.ticketId))
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(eq(runs.agentId, agentId), isNull(runs.endedAt), workingRunSql, ne(runs.ticketId, exceptTicketId)))
    .orderBy(asc(runs.startedAt))
    .limit(1);
  return r ? { id: r.id, ref: ticketRef(r.prefix, r.number) ?? "another ticket" } : null;
}

/**
 * BOS-1908: a start for an agent that is running another ticket waits in Ready as that agent's one "Next up"; a second start for
 * the same busy agent waits unmarked behind it (and says so). Null when the agent isn't running another ticket.
 */
async function nextUpHold(db: Db, t: typeof tickets.$inferSelect): Promise<WipHold | null> {
  if (!t.assigneeAgentId) return null;
  const other = await runningOtherTicket(db, t.assigneeAgentId, t.id);
  if (!other) return null;
  const [a] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, t.assigneeAgentId));
  const name = a?.name ?? "the agent";
  const [taken] = await db
    .select({ number: tickets.number, prefix: companies.ticketPrefix })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(eq(tickets.assigneeAgentId, t.assigneeAgentId), eq(tickets.systemState, "ready"), isNotNull(tickets.nextUpAt), ne(tickets.id, t.id)))
    .orderBy(asc(tickets.nextUpAt))
    .limit(1);
  if (taken) return { scope: "next_up", limit: 1, second: true, reason: `Waiting: ${name} is busy on ${other.ref} and already has ${ticketRef(taken.prefix, taken.number) ?? "another ticket"} as Next up; this one starts after it.` };
  return { scope: "next_up", limit: 1, reason: `Next up for ${name}: starts when ${name} finishes ${other.ref}.` };
}

/**
 * The counts the start hold reads (BOS-1489): quick checks queued in the check queue (`merges` is no longer read, BOS-4466).
 * BOS-2196 adds the cards that need the owner (the Dashboard's Needs you figure, `queueTally().open`), read only when
 * `want.owner` asks for it. app.ts registers
 * the source at start-up, so this module needs no second way to count; with none registered, nothing is held.
 */
export type StartHoldCounts = (companyId: string, want?: { owner?: boolean }) => Promise<{ merges: number; quickChecks: number; ownerWaiting?: number }>;
// shortcut: one source per server process, set once by app.ts at start-up; lost on restart, harmless because start-up registers it again.
let startHoldCounts: StartHoldCounts | null = null;
export function setStartHoldCounts(fn: StartHoldCounts | null): void {
  startHoldCounts = fn;
}

/**
 * BOS-4386: the ticket marked as the fix for the merge check (only the CEO or a manager can mark it) or a kept mark goes over
 * the in-progress limit and starts at once instead of waiting as its assignee's "Next up". BOS-4466: an agent's or a manager's
 * urgent mark does not, and neither passes the work-in-hand limit here: only `keptStart` does that.
 */
export const jumpsLimits = (t: Marks): boolean => hasKeptMark(t) || !!t.fixesMergeCheck;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * What passes every start limit of queueStartHold: quick checks queued and cards that need the owner
 * (BOS-2196, BOS-2201: one rule for both, so they can't drift apart; don't add a per-limit exemption beside it).
 * An urgent ticket, one that fixes a live problem (`fixesLive`, as in BOS-2088: it must reach the next deploy, not wait
 * behind a long queue), or one assigned to the CEO (mostly no-code trackers such as the merge shepherd, which add no
 * checks and are needed most when the queue is jammed). Work already started (review fixes, owner replies) never reaches
 * a start hold at all (`wasStarted`). BOS-4466: an urgent or live-fix mark passes only when the owner or the CEO made it
 * (`hasKeptMark`): an agent's own mark is no way round.
 */
export async function startHoldExempt(db: Db, t: Marks & Pick<typeof tickets.$inferSelect, "assigneeAgentId">): Promise<boolean> {
  if (jumpsLimits(t)) return true;
  if (!t.assigneeAgentId) return false;
  const [a] = await db.select({ role: agents.role }).from(agents).where(eq(agents.id, t.assigneeAgentId));
  return a?.role === "ceo";
}

/**
 * "Held: 12 quick checks queued (limit 10)" when the check queue is at or over the company's setting, and the same for
 * cards that need the owner ("6 need you (limit 5)", the Dashboard badge's own words, R43); every one
 * that applies is named. Null when no setting is on, every count is under its limit, or the ticket passes them all.
 */
export async function queueStartHold(db: Db, t: Marks & Pick<typeof tickets.$inferSelect, "companyId" | "assigneeAgentId" | "noCode">): Promise<WipHold | null> {
  if (!startHoldCounts) return null;
  // BOS-4466: the merges-waiting brake is no longer read (the work-in-hand limit replaces it); `holdStartsMergesWaiting` stays in the table, unread.
  const [c] = await db.select({ checks: companies.holdStartsQuickChecksQueued, owner: companies.holdStartsOwnerWaiting }).from(companies).where(eq(companies.id, t.companyId));
  if (!c || (c.checks == null && c.owner == null)) return null;
  // One exemption for both limits (BOS-2201), read only when a limit is on.
  if (await startHoldExempt(db, t)) return null;
  // BOS-3956: a no-code ticket (research, report, wiki) never takes a check slot, so the quick-check
  // limit doesn't hold it, on every start path (they all reach here through agentWipHold). It can still raise owner cards, so the
  // "cards need you" limit still holds it.
  if (c.owner == null && t.noCode) return null;
  return queueHoldFrom(c, await startHoldCounts(t.companyId, { owner: c.owner != null }), t.noCode);
}

/** The queue hold's one decision, from settings and counts already read; the caller has applied `startHoldExempt`. */
function queueHoldFrom(set: { checks: number | null; owner: number | null }, counts: { quickChecks: number; ownerWaiting?: number }, noCode: boolean): WipHold | null {
  const { owner } = set;
  const checks = noCode ? null : set.checks;
  const parts: string[] = [];
  let limit = 0;
  const checksOver = checks != null && counts.quickChecks >= checks;
  const ownerOver = owner != null && counts.ownerWaiting != null && counts.ownerWaiting >= owner;
  if (checksOver) { parts.push(`${plural(counts.quickChecks, "quick check", "quick checks")} queued (limit ${checks})`); limit = checks!; }
  if (ownerOver) { parts.push(`${figureText("decisions.needYou", counts.ownerWaiting!)} (limit ${owner})`); limit ||= owner!; }
  if (!parts.length) return null;
  const when = ownerOver && parts.length === 1 ? "when fewer need you" : "when the line is shorter";
  return { scope: "queue", limit, reason: `Held: ${parts.join("; ")}. It starts by itself ${when}.`, queueLimits: { checks: checksOver, owner: ownerOver } };
}

/**
 * BOS-4594: whether at least one of these unassigned candidates could start now if handed to an ordinary worker: not
 * parked on purpose, and held by neither the company's work-in-hand limit (BOS-4466), its in-progress limit nor a queue
 * start limit (BOS-1489). Reads each count once for all candidates. Used by the idle-agents prompt to tell "no
 * unassigned work that could start" from "an idle agent could really take a waiting ticket".
 */
export async function anyCandidateStartOpen(db: Db, companyId: string, candidates: Array<typeof tickets.$inferSelect>, at: Date): Promise<boolean> {
  if (!candidates.length) return false;
  const [c] = await db.select({ checks: companies.holdStartsQuickChecksQueued, owner: companies.holdStartsOwnerWaiting }).from(companies).where(eq(companies.id, companyId));
  const counts = c && startHoldCounts && (c.checks != null || c.owner != null) ? await startHoldCounts(companyId, { owner: c.owner != null }) : null;
  const limits = await readWipLimits(db);
  const companyFull = limits.company != null && (await countInProgress(db, eq(tickets.companyId, companyId), undefined, "company")) >= limits.company;
  const reads = inHandReads(db, await waitedOnAmong(db, candidates.map((t) => t.id)));
  for (const t of candidates) {
    if (parkedOnPurpose(t, at)) continue;
    // Coming back to started work is finishing, never a new start.
    if (t.firstStartedAt || t.mergedAt) return true;
    if ((await inHandHold(db, t, reads)).hold) continue;
    if (jumpsLimits(t)) return true;
    if (!companyFull && !(c && counts && queueHoldFrom(c, counts, t.noCode))) return true;
  }
  return false;
}

/**
 * BOS-4062: only the agent's own limit, for any ticket (started before or not): the agent already has `limits.agent` tickets in
 * progress, not counting `t`. Null when it has room, has no limit, or the ticket `jumpsLimits` (it may go over, as a new start may).
 * Read by a failed quick check's send-back, to choose Ready over In progress, and by `agentWipHold` for a ticket that send-back held.
 */
export async function agentLimitHold(db: Db, t: Marks & Pick<typeof tickets.$inferSelect, "id" | "assigneeAgentId">): Promise<WipHold | null> {
  if (!t.assigneeAgentId || jumpsLimits(t)) return null;
  const limit = (await readWipLimits(db)).agent;
  if (limit == null || (await agentHeldCount(db, t.assigneeAgentId, t.id)) < limit) return null;
  const [a] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, t.assigneeAgentId));
  return { limit, scope: "agent", reason: `Waiting: ${a?.name ?? "the agent"} is at the limit of ${limit} in-progress ticket${limit === 1 ? "" : "s"}; starts when one finishes.` };
}

type InHandScope = { companyId: string; agentId?: string };

/** Which of these tickets any waits-on link names: only those can be the root of a wait. */
async function waitedOnAmong(db: Db, ids: string[]): Promise<Set<string | null>> {
  const rows = await db.selectDistinct({ id: ticketDependencies.blockerTicketId }).from(ticketDependencies).where(inArray(ticketDependencies.blockerTicketId, ids));
  return new Set(rows.map((r) => r.id));
}

/**
 * What `inHandHold` reads, each fact once: one of these per question, or one for a whole board, so many unstarted tasks
 * don't repeat the counts. `waitedOn` (from `waitedOnAmong`) spares a wait walk for a ticket nothing waits on.
 */
export function inHandReads(db: Db, waitedOn?: Set<string | null>) {
  const memo = new Map<string, Promise<unknown>>(); // not state: lives for one call or one board read
  const once = <T>(key: string, read: () => Promise<T>): Promise<T> => {
    let found = memo.get(key) as Promise<T> | undefined;
    if (!found) memo.set(key, (found = read()));
    return found;
  };
  const of = (s: InHandScope) => `${s.companyId}:${s.agentId ?? ""}`;
  return {
    limits: () => once("limits", () => readInHandLimits(db)),
    count: (s: InHandScope) => once(`count:${of(s)}`, () => workInHandCount(db, s)),
    keptInUse: (s: InHandScope) => once(`kept:${of(s)}`, () => keptPlacesInUse(db, s)),
    refs: (s: InHandScope) => once(`refs:${of(s)}`, () => workInHandRefs(db, s)),
    nextToLand: (s: InHandScope & { keptOnly?: boolean }) => once(`next:${of(s)}:${s.keptOnly ? "k" : "a"}`, () => nextInHandToLand(db, s)),
    name: (agentId: string) => once(`name:${agentId}`, async () => (await db.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)))[0]?.name ?? "the agent"),
    keptStart: async (t: typeof tickets.$inferSelect) => (waitedOn && !waitedOn.has(t.id) && !hasKeptMark(t) ? null : keptStart(db, t)),
  };
}

/** The end of a held note. `place` names the kept place that is taken, when the ticket could have had one. */
/** `others`: other agents hold the kept places, so one coming free starts it even when it has a single ticket of its own. */
function inHandStarts(count: number, place: "the" | "a" | null, others = false): string {
  const done = "merged, done or cancelled.";
  const freed = place ? `${place} kept place is free again, or when ` : "";
  if (count === 1) return `this starts when ${others ? freed : ""}${place ? "that ticket" : "it"} is ${done}`;
  return `this starts when ${freed}enough of them are ${done}`;
}

/**
 * BOS-4466: every start is checked against the one count of work in hand (`workInHandCount`: started, not merged or done, whatever
 * the column), per agent and per company. A kept start (`keptStart`: the owner's or the CEO's urgent or live-fix mark, or the
 * unstarted root of a wait) that finds no ordinary room takes a kept place: at most `kept` in use in the company, and an agent at
 * its own limit holds only one, however far the count already is over the limit. `keptPlace` says so, for the move to write on the ticket.
 * Ask only about a ticket never started (so never in its own count).
 */
export async function inHandHold(db: Db, t: typeof tickets.$inferSelect, reads = inHandReads(db)): Promise<{ hold: WipHold | null; keptPlace: boolean }> {
  const none = { hold: null, keptPlace: false };
  if (t.assignedToOwner) return none;
  const hand = await reads.limits();
  const company = { companyId: t.companyId };
  const own = t.assigneeAgentId ? { ...company, agentId: t.assigneeAgentId } : null;
  const mine = own ? await reads.count(own) : 0;
  const all = await reads.count(company);
  const agentFull = !!own && mine >= hand.agent;
  const companyFull = all >= hand.company - hand.kept;
  if (!agentFull && !companyFull) return none;
  const kept = await reads.keptStart(t);
  // Every kept start uses one of the company's kept places, whether it is the agent's limit or the company's that it passes.
  const companyKept = !!kept && (await reads.keptInUse(company)) < hand.kept;
  const agentKept = !!kept && !!own && (await reads.keptInUse(own)) < KEPT_AGENT_EXTRA;
  const agentBlocks = agentFull && (!agentKept || !companyKept);
  const companyBlocks = companyFull && !companyKept;
  if (!agentBlocks && !companyBlocks) return { hold: null, keptPlace: true };
  const bothBlock = agentBlocks && companyBlocks;
  const one = hand.kept === 1;
  const allTaken = `${one ? "the one kept place is" : `all ${hand.kept} kept places are`} taken`;
  // Only-agent holds, or both-full holds where the agent's own kept place is taken (freeing that ticket frees both).
  if (agentBlocks && (!companyBlocks || (!!kept && hand.kept > 0 && !agentKept))) {
    const companys = one ? "the company's one kept place is" : `all ${hand.kept} of the company's kept places are`;
    const why = !kept || !hand.kept ? "" : agentKept ? `, and ${companys} taken` : ", plus one kept place, which is taken";
    const limit = why && mine > hand.agent ? hand.agent + KEPT_AGENT_EXTRA : hand.agent;
    const place = !why ? null : agentKept && !one ? "a" : "the";
    const name = await reads.name(own!.agentId);
    const refs = await reads.refs(own!);
    const next = await reads.nextToLand(own!);
    const keptNext = why ? await reads.nextToLand(agentKept ? { ...company, keptOnly: true } : { ...own!, keptOnly: true }) : null;
    const alsoCompany = bothBlock ? { count: all, limit: hand.company, ordinaryLimit: hand.company - hand.kept, kept: hand.kept } : undefined;
    const inHand: InHandHoldDetail = {
      full: "agent",
      count: mine,
      limit: hand.agent,
      kept: hand.kept,
      ...(why ? { keptTaken: true, agentKeptTaken: !agentKept } : {}),
      ...(next ? { nextRef: next.ref } : {}),
      ...(keptNext ? { keptRef: keptNext.ref } : {}),
      ...(alsoCompany ? { alsoCompany } : {}),
    };
    const coExtra = bothBlock ? `, and the company has ${plural(all, "ticket", "tickets")} in hand (limit ${hand.company})` : "";
    return { hold: { scope: "in_hand", inHandFull: "agent", limit, inHand, reason: `Waiting: ${name} has ${plural(mine, "ticket", "tickets")} in hand (limit ${hand.agent}${why}): ${refs.join(", ")}${coExtra}; ${inHandStarts(mine, place, !!why && agentKept)}` }, keptPlace: false };
  }
  const limit = hand.company - hand.kept;
  const why = !hand.kept ? "" : kept
    ? `, and ${allTaken}`
    : `, with the last ${one ? "place" : `${hand.kept} places`} kept for work the owner or the CEO marks urgent, for a failing check on the main branch, a failed update or a leaked secret, and for tickets that started work is waiting on`;
  const place = kept && hand.kept ? (one ? "the" : "a") : null;
  const next = await reads.nextToLand(company);
  const keptTaken = !!(kept && hand.kept);
  const keptNext = keptTaken ? await reads.nextToLand({ ...company, keptOnly: true }) : null;
  const agentNext = bothBlock && own ? await reads.nextToLand(own) : null;
  const agentName = bothBlock && own ? await reads.name(own.agentId) : null;
  const alsoAgent = bothBlock && own ? { count: mine, limit: hand.agent, ...(agentNext ? { nextRef: agentNext.ref } : {}) } : undefined;
  const inHand: InHandHoldDetail = {
    full: "company",
    count: all,
    limit: hand.company,
    ordinaryLimit: limit,
    kept: hand.kept,
    ...(keptTaken ? { keptTaken: true } : {}),
    ...(next ? { nextRef: next.ref } : {}),
    ...(keptNext ? { keptRef: keptNext.ref } : {}),
    ...(alsoAgent ? { alsoAgent } : {}),
  };
  const agentExtra = bothBlock && agentName ? `, and ${agentName} has ${plural(mine, "ticket", "tickets")} in hand (limit ${hand.agent})` : "";
  return { hold: { scope: "in_hand", inHandFull: "company", limit, inHand, reason: `Waiting: the company has ${plural(all, "ticket", "tickets")} in hand (limit ${hand.company}${why})${agentExtra}; ${inHandStarts(all, place)}` }, keptPlace: false };
}

/** Why a ticket never started may not go to Review now (that would start it past the limit), or null. */
export async function unstartedReviewRefusal(db: Db, ticketId: string): Promise<string | null> {
  const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
  if (!t || t.systemState === "review" || (await wasStarted(db, t.id))) return null;
  return (await inHandHold(db, t)).hold?.reason ?? null;
}

/**
 * Whether a move of `t` into in_progress is a new start that a limit holds. A ticket never started is held; one that was in progress
 * before is not, except a ticket a failed quick check sent back to Ready because its agent was at the limit (`wipHeldAt` set,
 * BOS-4062): it waits for the agent's limit alone, not for the merge line or a run. Readers ask about Backlog and Ready tickets
 * only; `starting` is the move itself, which holds a never-started ticket whichever column it comes from (BOS-4466).
 *
 * The work-in-hand limit (`inHandHold`) comes first. `urgentOver` says a start went over a limit an ordinary one would have met
 * (the caller says so on the ticket).
 */
export async function agentWipHold(db: Db, t: typeof tickets.$inferSelect, opts: { by?: string | null; starting?: boolean } = {}): Promise<{ hold: WipHold | null; urgentOver: boolean; keptPlace: boolean }> {
  const none = { hold: null, urgentOver: false, keptPlace: false };
  if (!opts.starting && t.systemState !== "backlog" && t.systemState !== "ready") return none;
  if (await wasStarted(db, t.id)) return t.wipHeldAt ? { ...none, hold: await agentLimitHold(db, t) } : none;
  const inHand = await inHandHold(db, t);
  if (inHand.hold || !t.assigneeAgentId) return { ...inHand, urgentOver: !inHand.hold && inHand.keptPlace };
  const limits = await readWipLimits(db);
  let hold: WipHold | null = null;
  let over = inHand.keptPlace; // a start went past a limit an ordinary one would have met
  const [a] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, t.assigneeAgentId));
  const name = a?.name ?? "the agent";
  // The in-progress limits stay beside it (at most 2 of the 4 in progress, as before). An owner's or CEO's mark passes them; a root of a wait does not.
  if (limits.agent != null) {
    const n = await agentWipCount(db, t.assigneeAgentId, t.id);
    if (n >= limits.agent) {
      hold = { limit: limits.agent, scope: "agent", reason: `Waiting: ${name} is at the limit of ${limits.agent} in-progress ticket${limits.agent === 1 ? "" : "s"}; starts when one finishes.` };
    }
    // BOS-2385: tickets "Being checked" (in review, waiting on a queued quick check) no longer hold the next start: waiting for checks is not in progress.
  }
  if (!hold && limits.company != null) {
    const n = await countInProgress(db, eq(tickets.companyId, t.companyId), t.id, "company");
    if (n >= limits.company) hold = { limit: limits.company, scope: "company", reason: `Waiting: the company is at the limit of ${limits.company} in-progress tickets; starts when one finishes.` };
  }
  if (hold && jumpsLimits(t)) {
    hold = null;
    over = true;
  }
  // The queue hold (BOS-1489) is checked first and named first: a long queue of checks is why nothing starts, whatever the agent's own room.
  // BOS-2201: queueStartHold lets a ticket that `jumpsLimits` and the CEO's own tickets past both of its limits (startHoldExempt).
  const queue = await queueStartHold(db, t);
  if (queue) return { ...none, hold: queue };
  // BOS-1908: the agent is running another ticket, so a start for it waits as its Next up. A limit's own hold above wins; a ticket
  // that `jumpsLimits` and the agent's own move of its own ticket start as before (parked in progress).
  if (!hold && !jumpsLimits(t) && !(opts.by && opts.by === t.assigneeAgentId)) hold = await nextUpHold(db, t);
  return { hold, urgentOver: !hold && over, keptPlace: !hold && inHand.keptPlace };
}

/**
 * BOS-5074: the bulk form of agentWipHold for one Board/task read (backlog or ready tickets). Shared limits, queue counts,
 * in-progress counts and work in hand are read once, and the per-ticket work is in memory (but for the wait walk of a
 * ticket something waits on, when a limit is full), so a board with 200 unstarted tasks does not run 200 WIP checks.
 */
export async function agentWipHolds(db: Db, list: Array<typeof tickets.$inferSelect>): Promise<Map<string, WipHold | null>> {
  const out = new Map<string, WipHold | null>(); // not state: local to this call
  const eligible = list.filter((t) => t.assigneeAgentId && (t.systemState === "backlog" || t.systemState === "ready"));
  if (!eligible.length) return out;
  const ids = eligible.map((t) => t.id);
  const agentIds = [...new Set(eligible.map((t) => t.assigneeAgentId!))];
  const companyIds = [...new Set(eligible.map((t) => t.companyId))];
  const limits = await readWipLimits(db);
  const agentRows = await db.select({ id: agents.id, name: agents.name, role: agents.role }).from(agents).where(inArray(agents.id, agentIds));
  const started = new Set(eligible.filter((t) => t.firstStartedAt || t.mergedAt).map((t) => t.id)); // not state: local to this call
  const inHandRead = inHandReads(db, await waitedOnAmong(db, ids));
  const agentName = new Map(agentRows.map((a) => [a.id, a.name])); // not state: local to this call
  const agentRole = new Map(agentRows.map((a) => [a.id, a.role])); // not state: local to this call
  const agentWipCounts = new Map<string, number>(); // not state: local to this call
  const heldCounts = new Map<string, number>(); // not state: local to this call
  const companyCounts = new Map<string, number>(); // not state: local to this call
  if (limits.agent != null) {
    const byAgent = await db
      .select({ assigneeAgentId: tickets.assigneeAgentId, n: sql<number>`count(*)::int` })
      .from(tickets)
      .where(and(eq(tickets.systemState, "in_progress"), inArray(tickets.assigneeAgentId, agentIds), sql`not ${cantMoveSql}`))
      .groupBy(tickets.assigneeAgentId);
    for (const r of byAgent) if (r.assigneeAgentId) agentWipCounts.set(r.assigneeAgentId, r.n);
    if (eligible.some((t) => started.has(t.id) && t.wipHeldAt)) {
      const held = await db
        .select({ assigneeAgentId: tickets.assigneeAgentId, n: sql<number>`count(*)::int` })
        .from(tickets)
        .where(and(eq(tickets.systemState, "in_progress"), inArray(tickets.assigneeAgentId, agentIds), sql`not ${cantMoveFor(tickets, { keepBusy: true })}`))
        .groupBy(tickets.assigneeAgentId);
      for (const r of held) if (r.assigneeAgentId) heldCounts.set(r.assigneeAgentId, r.n);
    }
  }
  if (limits.company != null) {
    const byCompany = await db
      .select({ companyId: tickets.companyId, n: sql<number>`count(*)::int` })
      .from(tickets)
      .where(and(eq(tickets.systemState, "in_progress"), inArray(tickets.companyId, companyIds), sql`not ${cantMoveForCompany(tickets)}`))
      .groupBy(tickets.companyId);
    for (const r of byCompany) companyCounts.set(r.companyId, r.n);
  }
  // Queue start limits: one company read and one counts read per company, however many tasks the board holds.
  const holdCfg = new Map(
    (await db.select({ id: companies.id, checks: companies.holdStartsQuickChecksQueued, owner: companies.holdStartsOwnerWaiting }).from(companies).where(inArray(companies.id, companyIds)))
      .map((c) => [c.id, c]),
  ); // not state: local to this call
  const countsByCompany = new Map<string, { quickChecks: number; ownerWaiting?: number }>(); // not state: local to this call
  if (startHoldCounts) {
    for (const cfg of holdCfg.values()) {
      if (cfg.checks == null && cfg.owner == null) continue;
      countsByCompany.set(cfg.id, await startHoldCounts(cfg.id, { owner: cfg.owner != null }));
    }
  }
  const liveRuns = await db
    .select({ agentId: runs.agentId, ticketId: runs.ticketId, number: tickets.number, prefix: companies.ticketPrefix })
    .from(runs)
    .innerJoin(tickets, eq(tickets.id, runs.ticketId))
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(inArray(runs.agentId, agentIds), isNull(runs.endedAt), workingRunSql, isNotNull(runs.ticketId)))
    .orderBy(asc(runs.startedAt));
  const liveByAgent = new Map<string, Array<{ ticketId: string; ref: string }>>(); // not state: local to this call
  for (const r of liveRuns) {
    if (!r.agentId) continue;
    const list = liveByAgent.get(r.agentId) ?? [];
    list.push({ ticketId: r.ticketId!, ref: ticketRef(r.prefix, r.number) ?? "another ticket" });
    liveByAgent.set(r.agentId, list);
  }
  const takenRows = await db
    .select({ id: tickets.id, assigneeAgentId: tickets.assigneeAgentId, number: tickets.number, prefix: companies.ticketPrefix })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(inArray(tickets.assigneeAgentId, agentIds), eq(tickets.systemState, "ready"), isNotNull(tickets.nextUpAt)))
    .orderBy(asc(tickets.nextUpAt));
  const takenByAgent = new Map<string, Array<{ id: string; ref: string }>>(); // not state: local to this call
  for (const r of takenRows) {
    if (!r.assigneeAgentId) continue;
    const list = takenByAgent.get(r.assigneeAgentId) ?? [];
    list.push({ id: r.id, ref: ticketRef(r.prefix, r.number) ?? "another ticket" });
    takenByAgent.set(r.assigneeAgentId, list);
  }
  for (const t of eligible) {
    const agentId = t.assigneeAgentId!;
    const name = agentName.get(agentId) ?? "the agent";
    const jumps = jumpsLimits(t);
    if (started.has(t.id)) {
      if (!t.wipHeldAt || limits.agent == null || jumps) {
        out.set(t.id, null);
        continue;
      }
      const n = heldCounts.get(agentId) ?? 0;
      out.set(t.id, n >= limits.agent ? { limit: limits.agent, scope: "agent", reason: `Waiting: ${name} is at the limit of ${limits.agent} in-progress ticket${limits.agent === 1 ? "" : "s"}; starts when one finishes.` } : null);
      continue;
    }
    const inHand = await inHandHold(db, t, inHandRead);
    if (inHand.hold) {
      out.set(t.id, inHand.hold);
      continue;
    }
    let hold: WipHold | null = null;
    if (limits.agent != null) {
      const n = agentWipCounts.get(agentId) ?? 0;
      if (n >= limits.agent) hold = { limit: limits.agent, scope: "agent", reason: `Waiting: ${name} is at the limit of ${limits.agent} in-progress ticket${limits.agent === 1 ? "" : "s"}; starts when one finishes.` };
    }
    if (!hold && limits.company != null) {
      const n = companyCounts.get(t.companyId) ?? 0;
      if (n >= limits.company) hold = { limit: limits.company, scope: "company", reason: `Waiting: the company is at the limit of ${limits.company} in-progress tickets; starts when one finishes.` };
    }
    if (hold && jumps) {
      out.set(t.id, null);
      continue;
    }
    const cfg = holdCfg.get(t.companyId);
    const counts = countsByCompany.get(t.companyId);
    // Same exemption as `startHoldExempt`.
    const queue = cfg && counts && !jumps && agentRole.get(agentId) !== "ceo" ? queueHoldFrom(cfg, counts, t.noCode) : null;
    if (queue) {
      out.set(t.id, queue);
      continue;
    }
    const other = liveByAgent.get(agentId)?.find((r) => r.ticketId !== t.id);
    if (!hold && !jumps && other) {
      const taken = takenByAgent.get(agentId)?.find((r) => r.id !== t.id);
      hold = taken
        ? { limit: 1, scope: "next_up", second: true, reason: `Waiting: ${name} is busy on ${other.ref} and already has ${taken.ref} as Next up; this one starts after it.` }
        : { limit: 1, scope: "next_up", reason: `Next up for ${name}: starts when ${name} finishes ${other.ref}.` };
    }
    out.set(t.id, hold);
  }
  return out;
}

/** Ready tickets whose start a WIP limit has refused (`wip_held_at` set), with the limit that refuses each one now (BOS-1479). */
export async function heldReadyTickets(db: Db, companyId: string): Promise<{ ticket: typeof tickets.$inferSelect; scope: WipHold["scope"] | null }[]> {
  const rows = await db.select().from(tickets).where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "ready"), sql`${tickets.wipHeldAt} is not null`));
  const out: { ticket: typeof tickets.$inferSelect; scope: WipHold["scope"] | null }[] = [];
  for (const ticket of rows) out.push({ ticket, scope: (await agentWipHold(db, ticket)).hold?.scope ?? null });
  return out;
}

/**
 * What a tool tells its caller about a ticket it has just assigned, created or nudged on: when the assignee is at its limit,
 * the ticket waits in Ready and has not started, so nobody should think it did (BOS-1029). Empty when it isn't held.
 */
export async function wipQueuedNote(db: Db, ticketId: string | null | undefined): Promise<string> {
  if (!ticketId) return "";
  const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
  if (!t?.assigneeAgentId) return "";
  const { hold } = await agentWipHold(db, t);
  if (hold?.scope === "queue" || hold?.scope === "next_up" || hold?.scope === "in_hand") return ` Queued in Ready, not started. ${hold.reason}`;
  return hold ? ` Queued in Ready: the agent is at its WIP limit (${hold.limit} in-progress ticket${hold.limit === 1 ? "" : "s"}), so this has not started; it starts when one of their tickets finishes.` : "";
}

/**
 * The agent's oldest in-progress ticket that can move (not cantMoveSql: waiting on an unfinished ticket, a plan, a
 * go-live check): the one a held start tells it to carry on with. Never names a ticket nobody can work on (DR-061 Q3).
 */
export async function oldestMovableInProgress(db: Db, agentId: string): Promise<string | null> {
  const [r] = await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.assigneeAgentId, agentId), eq(tickets.systemState, "in_progress"), sql`not ${cantMoveSql}`)).orderBy(asc(tickets.createdAt)).limit(1);
  return r?.id ?? null;
}

/** A run that makes an agent busy: a live run that isn't a chat. The one definition (SQL, JS and the sets below agree). */
export const isWorkingRun = (r: { purpose: string | null }): boolean => r.purpose !== "chat";
const workingRunSql = or(isNull(runs.purpose), sql`${runs.purpose} <> 'chat'`);

/**
 * Whether the agent is busy (DR-061 Q3): a live run that isn't a chat, or any queued or deferred wake. `ticketId`
 * also counts a live run on that ticket by another agent. Every "is this agent idle?" question asks this one answer.
 */
export async function agentBusy(db: Db, agentId: string, ticketId?: string): Promise<boolean> {
  const [live] = await db.select({ id: runs.id }).from(runs).where(and(isNull(runs.endedAt), ticketId ? or(eq(runs.agentId, agentId), eq(runs.ticketId, ticketId)) : eq(runs.agentId, agentId), workingRunSql)).limit(1);
  if (live) return true;
  const [queued] = await db.select({ id: wakes.id }).from(wakes).where(and(eq(wakes.agentId, agentId), inArray(wakes.status, ["queued", "deferred"]))).limit(1);
  return !!queued;
}

/** Every busy agent at once (the same rule as `agentBusy`), for sweeps that look at many agents. A deferred wake not due yet uses no slot (BOS-2358), so it doesn't count. */
export async function busyAgentIds(db: Db, now: Date = new Date()): Promise<Set<string | null>> {
  const ids = [
    ...(await db.select({ id: runs.agentId }).from(runs).where(and(isNull(runs.endedAt), workingRunSql))).map((r) => r.id),
    ...(await db.select({ id: wakes.agentId }).from(wakes).where(or(eq(wakes.status, "queued"), and(eq(wakes.status, "deferred"), or(isNull(wakes.notBefore), lte(wakes.notBefore, now)))))).map((w) => w.id),
  ];
  return new Set(ids.filter((id): id is string => !!id));
}

/** Whether the ticket has an unresolved dependency: a ticket not done, an engagement not signed off, or an open decision. */
export async function ticketIsBlocked(db: Db, ticketId: string): Promise<boolean> {
  return (await openBlockers(db, ticketId)).length > 0;
}

/**
 * The one "can this Ready ticket start now?" test every start path uses (BOS-1180): the agent has no live run and no
 * queued wake, the WIP limit has room (`agentWipHold`), the ticket isn't blocked, and its plan isn't waiting for approval.
 * Whether the agent is paused or the company is paused is the sweeps' filter, not the ticket's.
 */
export async function canStartNow(db: Db, t: typeof tickets.$inferSelect): Promise<boolean> {
  if (t.systemState !== "ready" || !t.assigneeAgentId) return false;
  if (t.planFirst && !t.planApprovedAt && (await hasOpenPlanCard(db, t.id))) return false;
  if (await agentBusy(db, t.assigneeAgentId, t.id)) return false;
  if ((await agentWipHold(db, t)).hold) return false;
  return !(await ticketIsBlocked(db, t.id));
}
