/**
 * DR-085 (BOS-3248): the run and wake deadline kinds of the stuck-work ledger (design classes B, C and H, BOS-3232 sections 4
 * and 10): an approved plan with no run, a run that ended with nothing booked next, a free slot beside startable work, and a
 * wake held too long. Same shape and the same rules as stuck-ledger-handover.ts: stored rows only, no exemptions, a ticket in
 * Watching is met, and a restart loses nothing.
 *
 * Three of these have a step Boss Man takes itself before any fault (rule.act): it wakes the assignee through the scheduler.
 * Only a refused start, or a start that does not happen within the grace, raises one fault, and it carries the refusal.
 *
 * Imports only TYPES from stuck-ledger.ts (no runtime cycle).
 */
import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import { actionClaim, isInfiniteModel, isShareHeldReason, linkWords, stateWords, stateWordsInSentence, WORKING_HOURS_REASON } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, checkJobs, companies, decisions, expectations, ownerChatMessages, runs, settings, tickets, wakes } from "../db/schema.js";
import { softHold } from "./deploy-wait-hold.js";
import { canStartNow } from "./agent-wip.js";
import { isUsedUpReason } from "./account-used-up.js";
import { HELD_AGENT, runLimitHoldKind } from "./fair-share.js";
import { infoAskOf, reportedInChat } from "./owner-result.js";
import { openBlockers } from "./ticket-links.js";
import { faultHasKind, matchingFaultKey } from "./fault-match.js";
import { CHECK_RESULT_REASON, HELD_ASSIGNED_TICKET, HELD_CHECK_RESULT, NO_PLAN_REASON, PLAN_APPROVED_NOTE } from "./wake-reasons.js";
import type { ActResult, ExpectRule, RuleCtx } from "./stuck-ledger.js";
import type { StartInput } from "./stuck-ledger-handover.js";
import { blocksClass, trackUpdateHoldFloor, type ActiveWait } from "./update-waits.js";

export const RUN_KINDS = ["plan-approved-no-run", "run-ended-nothing-next", "slot-free-work-startable", "wake-held-long", "owner-answer-no-result"] as const;
export type RunKind = (typeof RUN_KINDS)[number];
/** A start the reconcile wants written, with its own deadline length where it differs from the kind's. */
export type RunStart = Omit<StartInput, "kind"> & { kind: RunKind; dueAfterMin?: number; dueAt?: Date };

const LOOKBACK_MS = 24 * 3_600_000;
const UUID = /^[0-9a-f-]{36}$/i;
const hhmm = (d: Date) => `${d.toISOString().slice(11, 16)} UTC`;
/** The owner's chat wake reason (scheduler.ts CHAT_REASON): a held one is short-fused (5 minutes, not 15). */
const CHAT_WAKE = "owner_chat";
/** The words scheduler.ts APPROVED_PLAN_LINE puts in the first run's prompt; the test pins the two together. */
export { PLAN_APPROVED_NOTE } from "./wake-reasons.js";
/** Wake holds that are by design (the owner's quiet hours, an agent's working hours, a new install with no plan): not a stall. */
const BY_DESIGN_HOLD = (reason: string) => reason === WORKING_HOURS_REASON || reason === NO_PLAN_REASON || /quiet hours/i.test(reason);

async function ticketOf(db: Db, id: string | null | undefined) {
  if (!id || !UUID.test(id)) return null;
  return (await db.select().from(tickets).where(eq(tickets.id, id)))[0] ?? null;
}
async function titleOf(db: Db, id: string | null | undefined): Promise<string> {
  const t = await ticketOf(db, id);
  return t ? `"${t.title}"` : "a ticket";
}
const standing = (t: Awaited<ReturnType<typeof ticketOf>>): string | null => (!t ? "the ticket is gone" : t.systemState === "done" || t.systemState === "watching" ? `the ticket is in ${stateWords(t.systemState)}` : null);
async function runSince(db: Db, ticketId: string, since: Date): Promise<boolean> {
  const [r] = await db.select({ id: runs.id }).from(runs).where(and(eq(runs.ticketId, ticketId), sql`(${runs.startedAt} >= ${since} or ${runs.endedAt} is null)`)).limit(1);
  return !!r;
}
async function agentFacts(db: Db, id: string | null | undefined) {
  if (!id) return null;
  return (await db.select({ id: agents.id, name: agents.name, paused: agents.paused, retiredAt: agents.retiredAt }).from(agents).where(eq(agents.id, id)))[0] ?? null;
}

/** Boss Man wakes the ticket's assignee itself: refused if they cannot be woken or the scheduler drops the wake. */
async function wakeAssignee(db: Db, ticketId: string, ctx: RuleCtx, input: { reason: string; note: string; did: string }): Promise<ActResult> {
  const t = await ticketOf(db, ticketId);
  if (!t) return { ok: false, refusal: "the ticket is gone" };
  const a = await agentFacts(db, t.assigneeAgentId);
  if (!a || a.retiredAt) return { ok: false, refusal: t.assigneeAgentId ? "its assignee is no longer on the team" : "nobody is assigned to it" };
  if (a.paused) return { ok: false, refusal: `${a.name} is paused` };
  if (!ctx.wake) return { ok: false, refusal: "Boss Man has no way to wake an agent from here" };
  const w = await ctx.wake(a.id, { reason: input.reason, ticketId: t.id, note: input.note, priority: 3 });
  if (w.outcome === "dropped") return { ok: false, refusal: `the wake was dropped (${w.statusReason ?? "no reason given"})` };
  return { ok: true, did: `${input.did} (${a.name})` };
}

/** The company's infrastructure engineer, for a held update (a copy of stuck-ledger.ts infraEngineer, which this file cannot import). */
async function infraId(db: Db, companyId: string): Promise<string | null> {
  const [a] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.template, "senior-infra"), isNull(agents.retiredAt), eq(agents.paused, false)))
    .orderBy(agents.createdAt)
    .limit(1);
  return a?.id ?? null;
}

type RunRef = { ticketId?: string | null; agentId?: string | null; outcome?: string | null; acted?: string };
type HeldRef = { cause: string; wakeReason: string; agentId: string; ticketId: string | null; statusReason: string; graceMin?: number };

/** The hold a wake sits in, as one cause: many held wakes of one cause make one fault. */
function causeOf(w: { statusReason: string; agentId: string }): string {
  return w.statusReason === HELD_AGENT ? `busy-agent:${w.agentId}` : w.statusReason.replace(/\d+/g, "#").slice(0, 120);
}
const isUpdateHold = (statusReason: string) => /update|wrap-up/i.test(statusReason);
/**
 * BOS-3992: whether an update hold is stopping new runs or checks right now, read from stored rows only: any live update
 * wait whose hold blocks `cls` (server update, runner drain, wrap-up), or a waiting server update's soft hold. `waits` is
 * the ledger's live list; the soft hold is read the same way the scheduler and both merge-check paths read it.
 */
async function updateHoldOn(db: Db, waits: (() => Promise<ActiveWait[]>) | undefined, cls: "agent-run" | "merge-check", at: Date): Promise<boolean> {
  if (waits && (await waits()).some((w) => blocksClass(w.kind, cls))) return true;
  return (await softHold(db, at)).on;
}
/** Why Boss Man's own wake or start of a run did not happen: an update hold is stopping new runs on purpose. */
const HOLD_REFUSAL = "an update is in progress and starting new runs on purpose";

/**
 * BOS-4048: the hold a wake sits in now, not the one stored when the expectation row started. A wake held "busy" can be moved
 * to another hold by the scheduler, so the row's stored reason goes stale; the live row is the truth. Falls back to the stored
 * reason only when the wake row is gone (or the subject is not a wake id).
 */
async function liveStatusReason(db: Db, row: { subject: string; subjectRef: unknown }): Promise<string | undefined> {
  const [w] = UUID.test(row.subject) ? await db.select({ statusReason: wakes.statusReason }).from(wakes).where(eq(wakes.id, row.subject)) : [];
  return w ? (w.statusReason ?? undefined) : ((row.subjectRef as Partial<HeldRef>).statusReason || undefined);
}
/** BOS-3714 / BOS-3937: the `knownCause` label written when an active update hold explains a held wake. */
const UPDATE_KNOWN_CAUSE = "an update is in progress, inside its own end time";
/**
 * BOS-4111: whether the agent still has an unstarted wake for an assigned ready/in-progress ticket (the same test the
 * scheduler's waitingTicketWake makes for its BOS-1136 yield). False means a wake held by that yield is a real stall.
 */
async function hasWaitingTicket(db: Db, agentId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: wakes.id })
    .from(wakes)
    .innerJoin(tickets, eq(tickets.id, wakes.ticketId))
    .where(and(eq(wakes.agentId, agentId), inArray(wakes.status, ["queued", "deferred"]), isNull(wakes.runId), eq(tickets.assigneeAgentId, agentId), inArray(tickets.systemState, ["ready", "in_progress"])))
    .limit(1);
  return !!row;
}
/**
 * BOS-4111: whether the agent still has an unstarted check-result wake for one of its own in-progress tickets (the same
 * test the scheduler makes for its BOS-1555 yield: only a still-queued result counts, not a deferred one held by a cap).
 * False means a wake held by that yield is a real stall.
 */
async function hasWaitingCheckResult(db: Db, agentId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: wakes.id })
    .from(wakes)
    .innerJoin(tickets, eq(tickets.id, wakes.ticketId))
    .where(and(eq(wakes.agentId, agentId), eq(wakes.reason, CHECK_RESULT_REASON), eq(wakes.status, "queued"), isNull(wakes.runId), eq(tickets.assigneeAgentId, agentId), eq(tickets.systemState, "in_progress")))
    .limit(1);
  return !!row;
}
/** BOS-3714: how often a busy agent's or used-up account's held wake is looked at again when its cause gives no end of its own. */
const BUSY_RECHECK_MS = 15 * 60_000;
/** BOS-4001: how long after an agent's run ends a wake still marked "busy" is taken as the hold just lifting, not a stall. */
const BUSY_FREED_GRACE_MS = 5 * 60_000;
/** BOS-3714: the grace stuck-ledger.ts WAIT_END_GRACE_MS gives an update wait past its end (a copy: this file imports only its types). */
const UPDATE_END_GRACE_MS = 5 * 60_000;

export const RUN_RULES: Record<RunKind, ExpectRule> = {
  // Design 4 class B (B9, H1; BOS-3000): the owner approved a plan and 15 minutes later no run has started. Boss Man starts it.
  "plan-approved-no-run": {
    dueAfterMin: 15,
    actByMin: 30,
    graceMin: 5,
    source: "table",
    closesWhen: "a run has started on the ticket, or the ticket has left Ready and In progress or waits on another ticket",
    async met(db, row) {
      const t = await ticketOf(db, row.subject);
      const s = standing(t);
      if (s) return s;
      if (!["ready", "in_progress"].includes(t!.systemState)) return `the ticket is ${stateWordsInSentence(t!.systemState)}`;
      if (!t!.assigneeAgentId) return "nobody is assigned to the ticket";
      if (!t!.planApprovedAt || t!.planApprovedAt.getTime() !== row.startedAt.getTime()) return "the plan was approved again later (a newer deadline covers it)";
      if ((await openBlockers(db, t!.id)).some((b) => b.kind !== "decision")) return "the ticket waits on another ticket";
      return (await runSince(db, t!.id, row.startedAt)) ? "a run started on the ticket" : null;
    },
    async act(db, row, ctx) {
      // BOS-3992: starting a run during an update hold would only queue it behind the hold. Refuse at once (no wake, no fault),
      // and the caller pauses the row and measures it from the hold's end.
      if (await updateHoldOn(db, ctx.waits, "agent-run", ctx.now)) return { ok: false, refusal: HOLD_REFUSAL };
      // Not "decision answered": that reason is batched for 2 to 5 minutes, which is a hold of its own. The first run's prompt carries
      // the approved-plan line whatever the reason (scheduler.ts), and the note repeats it.
      return wakeAssignee(db, row.subject, ctx, { reason: "missed work", note: `${PLAN_APPROVED_NOTE} Boss Man's check found no run 15 minutes after the approval, so it woke you itself.`, did: "woke the assignee to start the approved plan" });
    },
    fixer: async () => null,
    async blocksOwner(_db, row, now) {
      return !!now && now.getTime() - row.startedAt.getTime() >= 2 * 3_600_000;
    },
    faultKey: (row) => `plan-approved-no-run:${row.subject}`,
    async words(db, row) {
      return `The owner approved the plan for ${await titleOf(db, row.subject)} at ${hhmm(row.startedAt)}; 15 minutes later no run has started on it.`;
    },
    ticketOf: async () => null,
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
  },
  // Design 10 row 3 (B10, B11, H3, H6): a run ended on a ticket still In progress, and 15 minutes later nothing is booked: no new
  // run, no queued or held wake, no schedule_check, no queued check, no state move. Boss Man re-wakes the assignee first.
  "run-ended-nothing-next": {
    dueAfterMin: 15,
    actByMin: 30,
    graceMin: 5,
    source: "table",
    closesWhen: "something is booked next for the ticket (a new run, a schedule_check or a queued check), or it has left In progress or been handed to someone else",
    async met(db, row) {
      const ref = row.subjectRef as RunRef;
      const [run] = UUID.test(row.subject) ? await db.select().from(runs).where(eq(runs.id, row.subject)) : [];
      if (!run?.ticketId) return "that run is gone";
      const t = await ticketOf(db, run.ticketId);
      const s = standing(t);
      if (s) return s;
      if (t!.systemState !== "in_progress") return `the ticket is ${stateWordsInSentence(t!.systemState)}`;
      if (t!.assigneeAgentId !== run.agentId) return "the ticket was handed to someone else";
      if (t!.stateChangedAt.getTime() > row.startedAt.getTime()) return "the ticket moved after the run ended";
      if (t!.monitorAt) return "a schedule_check is booked on the ticket";
      const [newer] = await db.select({ id: runs.id }).from(runs).where(and(eq(runs.ticketId, t!.id), ne(runs.id, run.id), sql`(${runs.startedAt} >= ${row.startedAt} or ${runs.endedAt} is null)`)).limit(1);
      if (newer) return "a new run started on the ticket";
      const [job] = await db.select({ id: checkJobs.id }).from(checkJobs).where(and(eq(checkJobs.ticketId, t!.id), inArray(checkJobs.state, ["queued", "running"]))).limit(1);
      if (job) return "a check is queued or running for the ticket";
      // After Boss Man's own wake, that wake no longer counts: it is the step being judged. A wake from before it does.
      const acted = ref.acted ? new Date(ref.acted) : null;
      const [wake] = await db
        .select({ id: wakes.id })
        .from(wakes)
        .where(and(eq(wakes.ticketId, t!.id), inArray(wakes.status, ["queued", "deferred"]), ...(acted ? [sql`${wakes.createdAt} < ${acted}`] : [])))
        .limit(1);
      return wake ? "a wake is queued or held for the ticket" : null;
    },
    async act(db, row, ctx) {
      const [run] = UUID.test(row.subject) ? await db.select().from(runs).where(eq(runs.id, row.subject)) : [];
      if (!run?.ticketId) return { ok: false, refusal: "the run is gone" };
      // BOS-3992: as plan-approved-no-run: no wake into an update hold that would only queue it.
      if (await updateHoldOn(db, ctx.waits, "agent-run", ctx.now)) return { ok: false, refusal: HOLD_REFUSAL };
      return wakeAssignee(db, run.ticketId, ctx, {
        reason: "missed work",
        note: `Your last run on this ticket ended at ${hhmm(row.startedAt)} (${(row.subjectRef as RunRef).outcome ?? "no reason recorded"}) and nothing is booked next: no new run, queued wake, schedule_check, queued check or state move. Carry on with it. If you are waiting on something, call schedule_check with waitFor (the event you wait for; your time is only its deadline), or outside for a service Boss Man cannot see; if it is finished, move it on.`,
        did: "woke the assignee again",
      });
    },
    // BOS-4702: after Boss Man's own retry wake, that wake waiting behind the assignee's live run on another ticket is
    // not a stall yet: it starts when that run ends (BOS-4483 was an alert five minutes after such a wake was queued).
    // Once the wake is lost, or the assignee has no live run (idle), this returns null and the fault goes to the CEO.
    async knownCause(db, row, { now }) {
      const ref = row.subjectRef as RunRef;
      if (!ref.acted || !ref.ticketId || !ref.agentId) return null;
      const acted = new Date(ref.acted);
      const [wake] = await db
        .select({ id: wakes.id })
        .from(wakes)
        .where(and(eq(wakes.ticketId, ref.ticketId), eq(wakes.agentId, ref.agentId), eq(wakes.reason, "missed work"), inArray(wakes.status, ["queued", "deferred"]), eq(wakes.statusReason, HELD_AGENT), gte(wakes.createdAt, acted)))
        .orderBy(desc(wakes.createdAt))
        .limit(1);
      if (!wake) return null;
      const live = await db
        .select({ startedAt: runs.startedAt, limit: companies.maxRunMinutes })
        .from(runs)
        .innerJoin(companies, eq(companies.id, runs.companyId))
        .where(
          and(
            eq(runs.agentId, ref.agentId),
            isNull(runs.endedAt),
            sql`(${runs.purpose} is null or ${runs.purpose} not in ('chat', 'reply'))`,
            sql`(${runs.ticketId} is null or ${runs.ticketId} <> ${ref.ticketId})`,
          ),
        );
      const ends = live.map((r) => (r.limit ? r.startedAt.getTime() + r.limit * 60_000 : now.getTime() + BUSY_RECHECK_MS)).filter((e) => e > now.getTime());
      if (!ends.length) return null;
      return { cause: "its retry wake is queued behind the assignee's live run on another ticket", until: new Date(Math.min(Math.max(...ends), now.getTime() + BUSY_RECHECK_MS)) };
    },
    fixer: async () => null,
    blocksOwner: async () => false,
    faultKey: (row) => `run-ended-nothing-next:${row.subject}`,
    async words(db, row) {
      const ref = row.subjectRef as RunRef;
      return `A run on ${await titleOf(db, ref.ticketId)} ended at ${hhmm(row.startedAt)} (${ref.outcome ?? "no reason recorded"}); 15 minutes later the ticket is still In progress with no new run, queued or held wake, booked check, queued check or move.`;
    },
    ticketOf: async () => null,
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
  },
  // Design 4 class H: a run slot is free and a startable ticket has had no start for 2 minutes. Boss Man starts it.
  "slot-free-work-startable": {
    dueAfterMin: 2,
    actByMin: 30,
    graceMin: 3,
    source: "table",
    closesWhen: "a run has started on the ticket, or the ticket has left Ready",
    async met(db, row) {
      const t = await ticketOf(db, row.subject);
      const s = standing(t);
      if (s) return s;
      if (t!.systemState !== "ready") return `the ticket is ${stateWordsInSentence(t!.systemState)}`;
      if (await runSince(db, t!.id, row.startedAt)) return "a run started on the ticket";
      // After Boss Man's own wake the ticket has a queued wake, which canStartNow reads as "being started": that is the step
      // being judged, so only a run (above) or a move meets it then.
      if ((row.subjectRef as { acted?: string }).acted) return null;
      return (await canStartNow(db, t!)) ? null : "the ticket can no longer start (it waits, is held or its agent is busy)";
    },
    async act(db, row, ctx) {
      // BOS-3992: canStartNow only reads WIP and blockers, not an update hold. A row started just before a hold would otherwise
      // wake into it at 2 minutes. Refuse at once (no wake, no fault); the caller pauses the row and measures it from the hold's end.
      if (await updateHoldOn(db, ctx.waits, "agent-run", ctx.now)) return { ok: false, refusal: HOLD_REFUSAL };
      return wakeAssignee(db, row.subject, ctx, { reason: "idle slot", note: "A run slot is free and this ticket is assigned to you and ready, so start it now. Boss Man's check found it startable for 2 minutes with no start. If it can't start yet, say why on the ticket and move it back to backlog or blocked.", did: "woke the assignee to start it" });
    },
    fixer: async () => null,
    blocksOwner: async () => false,
    faultKey: (row) => `slot-free-work-startable:${row.subject}`,
    async words(db, row) {
      return `A run slot has been free since ${hhmm(row.startedAt)} and ${await titleOf(db, row.subject)} could start, but nothing has started it.`;
    },
    ticketOf: async () => null,
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
  },
  // Design 10 row 4 (C7, C8, H5): a wake has been held (an update hold, a busy agent, the run cap) for 15 minutes, or 5 for an
  // urgent ticket or the owner's chat. One fault per hold cause; it joins an open update-wait fault for the same hold.
  // BOS-3714: a hold with a known cause that has not outlived its own end raises nothing (knownCause).
  "wake-held-long": {
    dueAfterMin: 15,
    actByMin: 30,
    source: "table",
    closesWhen: "the held wake has started or its hold is lifted",
    async met(db, row) {
      const [w] = UUID.test(row.subject) ? await db.select().from(wakes).where(eq(wakes.id, row.subject)) : [];
      if (!w) return "that wake is gone";
      if (w.status !== "queued" && w.status !== "deferred") return `the wake ${w.status === "launched" ? "started" : w.status}`;
      if (!w.statusReason) return "the hold was lifted";
      if (BY_DESIGN_HOLD(w.statusReason)) return w.statusReason === NO_PLAN_REASON ? `the hold is by design (${NO_PLAN_REASON})` : "the hold is by design (quiet or working hours)";
      // BOS-4001: the agent started a run on the wake's ticket after the wake was held. The scheduler may have served the ticket
      // through another wake (or a newer copy of this one) and left this row queued behind the agent's next run; the work the wake
      // asked for has begun, so a stale "held" row is not a stall. A run that began before the wake was held is the one that
      // held it, and does not count.
      if (w.ticketId) {
        const [ran] = await db
          .select({ id: runs.id })
          .from(runs)
          .where(and(eq(runs.agentId, w.agentId), eq(runs.ticketId, w.ticketId), gte(runs.startedAt, w.createdAt), sql`(${runs.purpose} is null or ${runs.purpose} not in ('chat', 'reply'))`))
          .limit(1);
        if (ran) return "the agent has run on the ticket since the wake was held";
      }
      return null;
    },
    // BOS-3714: the holds Boss Man already explains are not stalls while they last. On 2-5 Dec 12 of the 14 held wakes were
    // held only because their agent was busy, and 1,164 finds were raised. Each cause has its own end, and its own alert past it.
    async knownCause(db, row, { now, waits }) {
      const [w] = UUID.test(row.subject) ? await db.select().from(wakes).where(eq(wakes.id, row.subject)) : [];
      const reason = w?.statusReason;
      if (!w || !reason) return null;
      // Busy with a run inside the company's run time limit: the wake starts when that run ends, and a run past the limit is
      // run-time-limit.ts's alert. No live run (the agent counts as busy for nothing) is a real stall and still raises.
      if (reason === HELD_AGENT) {
        const live = await db
          .select({ startedAt: runs.startedAt, limit: companies.maxRunMinutes })
          .from(runs)
          .innerJoin(companies, eq(companies.id, runs.companyId))
          .where(and(eq(runs.agentId, w.agentId), isNull(runs.endedAt), sql`(${runs.purpose} is null or ${runs.purpose} not in ('chat', 'reply'))`));
        const ends = live.map((r) => (r.limit ? r.startedAt.getTime() + r.limit * 60_000 : now.getTime() + BUSY_RECHECK_MS)).filter((e) => e > now.getTime());
        if (ends.length) return { cause: "its agent is busy with a run inside its time limit", until: new Date(Math.min(Math.max(...ends), now.getTime() + BUSY_RECHECK_MS)) };
        // BOS-4001: no run is live now but one ended a moment ago. The wake row still carries the scheduler's last word ("busy")
        // until its next pass starts it, so the hold has just lifted rather than stalled. Past the grace, a wake still marked busy
        // with nobody running falls through to the update-hold check below (an update hold can keep the wake from launching) and
        // raises when no update hold is active.
        const [last] = await db
          .select({ endedAt: runs.endedAt })
          .from(runs)
          .where(and(eq(runs.agentId, w.agentId), isNotNull(runs.endedAt), sql`(${runs.purpose} is null or ${runs.purpose} not in ('chat', 'reply'))`))
          .orderBy(desc(runs.endedAt))
          .limit(1);
        const freeUntil = last?.endedAt ? last.endedAt.getTime() + BUSY_FREED_GRACE_MS : 0;
        if (freeUntil > now.getTime()) return { cause: "its agent's run has just ended, so the wake starts on the scheduler's next pass", until: new Date(freeUntil) };
      }
      // BOS-3756: a wake held at a run-slot limit (background / infinite-mode, company, or all-companies) is not a stall while
      // live runs hold those slots inside their time limit. No live run behind the hold, or any live run past its time limit
      // (which run-time-limit.ts alerts on), falls through to the update-hold check below (a server update soft hold caps slots
      // to zero, leaving no live run) and still raises when no update hold is active.
      const limitKind = runLimitHoldKind(reason);
      if (limitKind) {
        const live = await db
          .select({ startedAt: runs.startedAt, model: runs.model, limit: companies.maxRunMinutes })
          .from(runs)
          .innerJoin(companies, eq(companies.id, runs.companyId))
          .where(
            and(
              isNull(runs.endedAt),
              sql`(${runs.purpose} is null or ${runs.purpose} not in ('chat', 'reply'))`,
              ...(limitKind === "company" ? [eq(runs.companyId, w.companyId)] : []),
            ),
          );
        const holding = live.filter((r) => (limitKind === "background" ? isInfiniteModel(r.model) : !isInfiniteModel(r.model)));
        if (holding.length) {
          const ends = holding.map((r) => (r.limit ? r.startedAt.getTime() + r.limit * 60_000 : now.getTime() + BUSY_RECHECK_MS));
          if (ends.every((e) => e > now.getTime())) {
            const label =
              limitKind === "background"
                ? "background (infinite mode) run slots are busy with live runs inside their time limit"
                : limitKind === "company"
                  ? "this company's run slots are busy with live runs inside their time limit"
                  : "all run slots are busy with live runs inside their time limit";
            return { cause: label, until: new Date(Math.min(Math.min(...ends), now.getTime() + BUSY_RECHECK_MS)) };
          }
        }
      }
      // A used-up account (BOS-3701): its own alert names the account and the reset, once per period, so this one says nothing.
      if (isUsedUpReason(reason)) return { cause: "its account is used up (the used-up alert names it)", until: w.notBefore && w.notBefore > now ? w.notBefore : new Date(now.getTime() + BUSY_RECHECK_MS) };
      // The company's share (DR-099): the hold ends by itself, often before the reset it names, so it is looked at again soon.
      if (isShareHeldReason(reason)) return { cause: "its company has used its share of the subscription", until: new Date(now.getTime() + BUSY_RECHECK_MS) };
      // BOS-4111: the scheduler's two priority yields hold a lower-priority wake by design while the agent's higher-priority
      // ticket wake is still waiting. While that blocking wake exists the yield is the cause (the blocking wake is explained
      // by its own rules, or tracked by its own wake-held-long deadline), so this one raises nothing. Once the blocking wake
      // is gone, the yield is no longer the scheduler's own doing and falls through to raise.
      if (reason === HELD_ASSIGNED_TICKET) {
        if (await hasWaitingTicket(db, w.agentId)) return { cause: "its agent's assigned ticket wake is waiting for a run slot", until: new Date(now.getTime() + BUSY_RECHECK_MS) };
        return null;
      }
      if (reason === HELD_CHECK_RESULT) {
        if (await hasWaitingCheckResult(db, w.agentId)) return { cause: "its agent's check-result wake is waiting for a run slot", until: new Date(now.getTime() + BUSY_RECHECK_MS) };
        return null;
      }
      // BOS-3714 / BOS-3937: an update hold blocking agent runs (runner drain, wrap-up, or server update soft hold), still
      // inside its own end time. Past it, update-wait-overdue raises and this joins it (joinKey). Checking `waits()` directly
      // covers server updates too (which cap concurrency rather than writing "update pending") and wakes held before the hold began.
      if (isUpdateHold(reason) || w.reason !== CHAT_WAKE) {
        const ends = (await waits())
          .filter((x) => isUpdateHold(reason) || blocksClass(x.kind, "agent-run"))
          .map((x) => Date.parse(x.endsAt) + UPDATE_END_GRACE_MS)
          .filter((e) => e > now.getTime());
        if (ends.length) return { cause: UPDATE_KNOWN_CAUSE, until: new Date(Math.max(...ends)) };
      }
      return null;
    },
    async fixer(db, row) {
      // BOS-4048: route to infra only when the wake is held by an update hold now, not the one it was first seen in.
      const reason = await liveStatusReason(db, row);
      return reason && isUpdateHold(reason) ? infraId(db, row.companyId) : null;
    },
    blocksOwner: async () => false,
    faultKey: (row) => `wake-held-long:${(row.subjectRef as Partial<HeldRef>).cause ?? "unknown"}`,
    // A fault already open for the same update hold takes this one in (evidence added, nobody woken).
    async joinKey(db, row) {
      const ref = row.subjectRef as Partial<HeldRef>;
      // BOS-4048: join an update-wait fault only when the wake is held by an update hold now, not the stored reason.
      const reason = await liveStatusReason(db, row);
      if (!reason || (!isUpdateHold(reason) && ref.wakeReason === CHAT_WAKE)) return null;
      const [open] = await db
        .select({ context: decisions.context })
        .from(decisions)
        .where(and(eq(decisions.companyId, row.companyId), eq(decisions.status, "open"), faultHasKind(decisions.context, "update-wait-overdue")))
        .orderBy(desc(decisions.createdAt))
        .limit(1);
      return open ? matchingFaultKey(open.context, "update-wait-overdue") : null;
    },
    async words(db, row) {
      const ref = row.subjectRef as Partial<HeldRef>;
      const who = ref.agentId ? (await agentFacts(db, ref.agentId))?.name : null;
      // BOS-4001: the hold as it stands now. The reason stored when the row started can be hours old (a wake held "busy" that
      // the scheduler has since moved to another hold), and a card must not name a cause that no longer holds it.
      const reason = await liveStatusReason(db, row);
      return `A wake for ${who ?? "an agent"} (${ref.wakeReason ?? "a wake"}${ref.ticketId ? ` on ${await titleOf(db, ref.ticketId)}` : ""}) has been held since ${hhmm(row.startedAt)}: ${reason ?? "no reason recorded"}.`;
    },
    ticketOf: async () => null,
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
    // The owner's own message held over 5 minutes: they read a status line in that chat, worded by actionClaim from the facts.
    async afterRaise(db, row, _card, now) {
      const ref = row.subjectRef as Partial<HeldRef>;
      if (ref.wakeReason !== CHAT_WAKE || !ref.agentId) return;
      const agent = await agentFacts(db, ref.agentId);
      const fixerId = await RUN_RULES["wake-held-long"].fixer(db, row);
      const fixer = await agentFacts(db, fixerId);
      const [newest] = fixer ? await db.select({ startedAt: runs.startedAt }).from(runs).where(and(eq(runs.agentId, fixer.id), gte(runs.startedAt, row.startedAt))).orderBy(desc(runs.startedAt)).limit(1) : [];
      const claim = actionClaim({ who: fixer?.name ?? "The CEO", raisedAt: now, run: newest && fixer ? { agent: fixer.name, startedAt: newest.startedAt } : null });
      // BOS-4048: the status line names the hold as it stands now, matching words(), not the one stored when the row started.
      const reason = await liveStatusReason(db, row);
      const text = `Boss Man: your message to ${agent?.name ?? "the agent"} has been held since ${hhmm(row.startedAt)} (${reason ?? "no reason recorded"}), so it has not been read yet. ${claim.text}`;
      await db.insert(ownerChatMessages).values({ companyId: row.companyId, agentId: ref.agentId, role: "system", text });
    },
  },
  // Design 4 class E (B6, E1 to E6; the fold in BOS-3346): the owner answered a card (or pressed its button) and nothing came
  // back. One rule keeps both stages: 15 minutes with no run for the agent the answer woke (stage "run"), and 30 minutes with
  // no result in the owner's chat (stage "chat"). This folds the owner-result.ts 30-minute sweep and the owner hand-back's
  // promise ladder into the ledger, so every stage is one stored row checked here and one fault key, and the old sweeps raise
  // nothing for the same answer. The owner is the one waiting, so it always reaches them as a backed status line in their chat
  // (afterRaise), never a second card.
  "owner-answer-no-result": {
    dueAfterMin: 15,
    actByMin: 30,
    source: "table",
    closesWhen: "the agent the answer woke has started a run (or, where the alert says no result has reached the owner's chat, once that agent has told the owner the result there), or the ticket is in Watching or Done",
    async met(db, row) {
      const ref = row.subjectRef as Partial<AnswerRef>;
      const [d] = UUID.test(row.subject) ? await db.select().from(decisions).where(eq(decisions.id, row.subject)) : [];
      if (!d) return "that card is gone";
      if (!ref.agentId) return "no agent was woken by the answer";
      const t = await ticketOf(db, ref.ticketId);
      if (ref.ticketId && standing(t)) return standing(t)!;
      // The chat stage waits on the result itself, not a run: a non-interim line from the raiser in the owner's chat since the
      // answer (owner-result.ts reportedInChat) ends it, exactly as it cleared the old 30-minute sweep's deadline.
      if (ref.stage === "chat") {
        const since = ref.answeredAt ? new Date(ref.answeredAt) : row.startedAt;
        return (await reportedInChat(db, d, since, ref.agentId)) ? "the result reached the owner's chat" : null;
      }
      const [r] = await db.select({ id: runs.id }).from(runs).where(and(eq(runs.agentId, ref.agentId), gte(runs.startedAt, row.startedAt))).limit(1);
      return r ? "a run started for the agent the answer woke" : null;
    },
    async fixer(db, row) {
      const ref = row.subjectRef as Partial<AnswerRef>;
      const a = await agentFacts(db, ref.agentId);
      return a && !a.paused && !a.retiredAt ? a.id : null;
    },
    blocksOwner: async () => true,
    faultKey: (row) => `owner-answer-no-result:${row.subject}`,
    async words(db, row) {
      const ref = row.subjectRef as Partial<AnswerRef>;
      const who = (await agentFacts(db, ref.agentId))?.name ?? "the agent it woke";
      const at = ref.answeredAt ? hhmm(new Date(ref.answeredAt)) : hhmm(row.startedAt);
      return ref.stage === "chat"
        ? `The owner answered "${short(ref.question ?? "a card")}" at ${at}; 30 minutes later no result has reached their chat from ${who}.`
        : `The owner answered "${short(ref.question ?? "a card")}" at ${at}; 15 minutes later no run has started for ${who}.`;
    },
    ticketOf: async (_db, row) => (row.subjectRef as Partial<AnswerRef>).ticketId ?? null,
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
    // The owner reads this in their chat, worded by actionClaim from facts only: who it went to, when, and whether a run began.
    async afterRaise(db, row, card, now) {
      const ref = row.subjectRef as Partial<AnswerRef>;
      // One status line per answer: the 15-minute stage's line already tells the owner it is being chased, so the 30-minute
      // stage (which folds into the same card) adds no second line (BOS-3346: one fault, one line). The line is keyed on the
      // card (infoAskCardId), so a later card that happens to quote the same question is told separately, and it does not
      // depend on how far back a text scan reaches.
      const [alreadyLine] = await db
        .select({ id: ownerChatMessages.id })
        .from(ownerChatMessages)
        .where(and(eq(ownerChatMessages.companyId, row.companyId), eq(ownerChatMessages.infoAskCardId, row.subject)))
        .limit(1);
      if (alreadyLine) return;
      const who = await agentFacts(db, ref.agentId);
      const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, row.companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt))).limit(1);
      if (!ceo) return;
      const [newest] = who ? await db.select({ startedAt: runs.startedAt }).from(runs).where(and(eq(runs.agentId, who.id), gte(runs.startedAt, row.startedAt))).orderBy(desc(runs.startedAt)).limit(1) : [];
      const claim = actionClaim({ who: who?.name ?? "The agent", raisedAt: now, run: newest && who ? { agent: who.name, startedAt: newest.startedAt } : null });
      const text = `Boss Man: your answer to "${short(ref.question ?? "a card", 120)}" has not come back with a result yet. ${claim.text}${ref.ticketId ? ` Ticket: #/tickets/${ref.ticketId}` : ""}`;
      await db.insert(ownerChatMessages).values({ companyId: row.companyId, agentId: ceo.id, role: "system", text, infoAskCardId: row.subject });
      void card;
    },
  },
};

type AnswerRef = { agentId: string | null; ticketId: string | null; question: string; /** BOS-3346: which stage this row checks; "run" (default, 15 min) or "chat" (30 min). */ stage?: "run" | "chat"; /** BOS-3346: the owner's answer time, so the chat stage measures the result from the answer, not from its own start. */ answeredAt?: string };
// BOS-4167: links read as their words before the cut, so a chat line or alert never shows raw or half a page address.
const short = (s: string, n = 120) => linkWords(s).replace(/\s+/g, " ").trim().slice(0, n);
/** BOS-3346: the chat stage starts when the run stage would have finished (15 min after the answer), so its row is distinct. */
const CHAT_STAGE_GAP_MIN = 15;

/**
 * Owner-answered cards whose answer woke their raiser (the "decision answered" wake): the wait starts at the answer.
 * BOS-3346: two rows per answer, one rule and one fault key: the 15-minute run stage and the 30-minute result-in-chat stage
 * (started 15 minutes in so the two starts differ). The owner-result.ts sweep no longer raises for the same answer.
 */
async function answerStarts(db: Db, at: Date): Promise<RunStart[]> {
  const rows = await db
    .select({ d: decisions, wakeAgent: wakes.agentId })
    .from(decisions)
    .innerJoin(wakes, and(eq(wakes.agentId, decisions.raisedByAgentId), eq(wakes.reason, "decision answered"), sql`${wakes.createdAt} >= ${decisions.answeredAt} - interval '1 minute'`, sql`${wakes.createdAt} <= ${decisions.answeredAt} + interval '10 minutes'`))
    .where(and(eq(decisions.status, "answered"), eq(decisions.tier, "owner"), isNotNull(decisions.answeredAt), isNotNull(decisions.raisedByAgentId), gte(decisions.answeredAt, new Date(at.getTime() - LOOKBACK_MS)), lte(decisions.answeredAt, at)));
  // not state: a local of this one call, dropped when it returns; every row is rebuilt from the database on the next pass
  const seen = new Set<string>();
  const out: RunStart[] = [];
  for (const { d, wakeAgent } of rows) {
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    const ticketId = typeof (d.context as { ticketId?: unknown })?.ticketId === "string" ? (d.context as { ticketId: string }).ticketId : null;
    const answered = d.answeredAt!;
    const base = { agentId: wakeAgent, ticketId, question: d.question };
    out.push({ companyId: d.companyId, kind: "owner-answer-no-result", subject: d.id, ref: { ...base, stage: "run", answeredAt: answered.toISOString() } satisfies AnswerRef, startedAt: answered });
    // Only a card that asks the owner for information (a pasted log, a screenshot, a value) owes them a result in chat.
    // An ordinary decision is met by the agent acting on the ticket; before BOS-3346 only information asks had the
    // 30-minute check (owner-result.ts infoAskOf), so the chat stage is written for those cards alone.
    if (!infoAskOf(d)) continue;
    out.push({
      companyId: d.companyId,
      kind: "owner-answer-no-result",
      subject: d.id,
      ref: { ...base, stage: "chat", answeredAt: answered.toISOString() } satisfies AnswerRef,
      startedAt: new Date(answered.getTime() + CHAT_STAGE_GAP_MIN * 60_000),
      dueAfterMin: 30 - CHAT_STAGE_GAP_MIN,
    });
  }
  return out;
}

async function planStarts(db: Db, at: Date): Promise<RunStart[]> {
  const rows = await db
    .select({ id: tickets.id, companyId: tickets.companyId, at: tickets.planApprovedAt })
    .from(tickets)
    .where(and(eq(tickets.planFirst, true), isNotNull(tickets.planApprovedAt), inArray(tickets.systemState, ["ready", "in_progress"]), lte(tickets.planApprovedAt, at), gte(tickets.planApprovedAt, new Date(at.getTime() - LOOKBACK_MS))));
  return rows.map((r) => ({ companyId: r.companyId, kind: "plan-approved-no-run" as const, subject: r.id, ref: {}, startedAt: r.at! }));
}

/** Runs that ended on a ticket still In progress with the same agent assigned and no later run: the wait starts when the run ended. */
async function runEndedStarts(db: Db, at: Date): Promise<RunStart[]> {
  const rows = await db
    .select({ id: runs.id, companyId: runs.companyId, ticketId: runs.ticketId, agentId: runs.agentId, outcome: runs.outcome, endedAt: runs.endedAt })
    .from(runs)
    .innerJoin(tickets, eq(tickets.id, runs.ticketId))
    .where(
      and(
        isNotNull(runs.endedAt),
        gte(runs.endedAt, new Date(at.getTime() - LOOKBACK_MS)),
        lte(runs.endedAt, at),
        eq(tickets.systemState, "in_progress"),
        eq(tickets.assigneeAgentId, runs.agentId),
        sql`(${runs.purpose} is null or ${runs.purpose} not in ('chat', 'reply'))`,
        sql`not exists (select 1 from runs later where later.ticket_id = ${runs.ticketId} and later.id <> ${runs.id} and (later.started_at >= ${runs.endedAt} or later.ended_at is null))`,
      ),
    );
  return rows.map((r) => ({ companyId: r.companyId, kind: "run-ended-nothing-next" as const, subject: r.id, ref: { ticketId: r.ticketId, agentId: r.agentId, outcome: r.outcome } satisfies RunRef, startedAt: r.endedAt! }));
}

/** Startable Ready tickets in a company with a free slot, each written once while its row is open: the wait starts when first seen. */
async function slotStarts(db: Db, at: Date, freeSlots: ((companyId: string) => Promise<number>) | undefined, waits: (() => Promise<ActiveWait[]>) | undefined): Promise<RunStart[]> {
  if (!freeSlots) return [];
  // BOS-3992: while an update hold stops new runs, a Ready ticket beside a "free" slot is not startable: no row is started,
  // so a ticket that was startable when the hold began gets no 2-minute deadline to wake into it.
  if (await updateHoldOn(db, waits, "agent-run", at)) return [];
  const rows = await db
    .select({ ticket: tickets })
    .from(tickets)
    .innerJoin(agents, eq(agents.id, tickets.assigneeAgentId))
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(eq(tickets.systemState, "ready"), eq(agents.paused, false), isNull(agents.retiredAt), eq(companies.paused, false)));
  // not state: a local of this one call, dropped when it returns; free slots are read afresh on the next pass
  const room = new Map<string, number>();
  const out: RunStart[] = [];
  for (const { ticket } of rows) {
    // An approved plan has its own 15-minute deadline (plan-approved-no-run): one stall, one fault.
    if (ticket.planFirst && ticket.planApprovedAt) continue;
    if (!room.has(ticket.companyId)) room.set(ticket.companyId, await freeSlots(ticket.companyId));
    if ((room.get(ticket.companyId) ?? 0) <= 0) continue;
    if (!(await canStartNow(db, ticket))) continue;
    const [open] = await db.select({ id: expectations.id }).from(expectations).where(and(eq(expectations.kind, "slot-free-work-startable"), eq(expectations.subject, ticket.id), isNull(expectations.metAt), isNull(expectations.faultId))).limit(1);
    if (open) continue;
    out.push({ companyId: ticket.companyId, kind: "slot-free-work-startable", subject: ticket.id, ref: {}, startedAt: at });
  }
  return out;
}

/**
 * Held wakes (queued or deferred with a reason that is not by design), from when each was created.
 * BOS-3937: while an update hold blocks agent runs, `knownCause` holds off raising; when the hold lifts, time held under
 * it does not count against waiting wakes (every open wake-held-long deadline is measured from the hold's end plus its
 * normal grace, so the backlog does not all fire on the first pass after).
 */
async function heldStarts(db: Db, at: Date, waits: (() => Promise<ActiveWait[]>) | undefined): Promise<RunStart[]> {
  const agentHeld = await updateHoldOn(db, waits, "agent-run", at);
  const { floor: holdFloor, justEnded } = await trackUpdateHoldFloor(db, "agent-run", agentHeld, at);
  if (justEnded) {
    const openRows = await db
      .select()
      .from(expectations)
      .where(and(eq(expectations.kind, "wake-held-long"), isNull(expectations.metAt), isNull(expectations.faultId), lte(expectations.startedAt, at)));
    for (const row of openRows) {
      const ref = (row.subjectRef ?? {}) as Partial<HeldRef> & { knownCause?: string };
      const covered = ref.wakeReason !== CHAT_WAKE || (!!ref.statusReason && isUpdateHold(ref.statusReason));
      if (!covered) continue;
      const graceMin = typeof ref.graceMin === "number" ? ref.graceMin : ref.wakeReason === CHAT_WAKE ? 5 : 15;
      const fromHoldEnd = new Date(at.getTime() + graceMin * 60_000);
      const nextDue = ref.knownCause === UPDATE_KNOWN_CAUSE ? fromHoldEnd : new Date(Math.max(row.dueAt.getTime(), fromHoldEnd.getTime()));
      const nextRef = ref.knownCause === UPDATE_KNOWN_CAUSE ? { ...ref, knownCause: undefined } : ref;
      await db.update(expectations).set({ dueAt: nextDue, subjectRef: nextRef }).where(eq(expectations.id, row.id));
    }
  }
  const rows = await db
    .select({ w: wakes, urgent: tickets.urgent })
    .from(wakes)
    .leftJoin(tickets, eq(tickets.id, wakes.ticketId))
    .where(and(inArray(wakes.status, ["queued", "deferred"]), isNotNull(wakes.statusReason), gte(wakes.createdAt, new Date(at.getTime() - LOOKBACK_MS))));
  const out: RunStart[] = [];
  for (const { w, urgent } of rows) {
    const reason = w.statusReason!;
    if (BY_DESIGN_HOLD(reason)) continue;
    const own = urgent || w.reason === CHAT_WAKE ? 5 : 15;
    const ref: HeldRef = { cause: causeOf({ statusReason: reason, agentId: w.agentId }), wakeReason: w.reason, agentId: w.agentId, ticketId: w.ticketId, statusReason: reason, graceMin: own };
    const covered = w.reason !== CHAT_WAKE || isUpdateHold(reason);
    const effectiveStart = covered && holdFloor && holdFloor.getTime() > w.createdAt.getTime() ? holdFloor : w.createdAt;
    out.push({ companyId: w.companyId, kind: "wake-held-long", subject: w.id, ref, startedAt: w.createdAt, dueAt: new Date(effectiveStart.getTime() + own * 60_000) });
  }
  return out;
}

/** Everything the run and wake kinds want started this pass, from stored rows only. */
export async function startRunKinds(db: Db, at: Date, deps: { freeSlots?: (companyId: string) => Promise<number>; waits?: () => Promise<ActiveWait[]> }): Promise<RunStart[]> {
  return [...(await planStarts(db, at)), ...(await runEndedStarts(db, at)), ...(await slotStarts(db, at, deps.freeSlots, deps.waits)), ...(await heldStarts(db, at, deps.waits)), ...(await answerStarts(db, at))];
}
