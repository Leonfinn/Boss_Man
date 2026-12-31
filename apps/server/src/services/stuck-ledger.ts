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
import { and, desc, eq, gte, inArray, isNull, lte, ne, notInArray, or, sql } from "drizzle-orm";
import { actsNext, isInfiniteModel, parkedOnPurpose, ticketRef, WORKING_HOURS_REASON } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, companies, decisions, detectorTallies, expectations, reviewHoldWaits, runnerEvents, runs, ticketDependencies, ticketMessages, tickets, wakes } from "../db/schema.js";
import { mergeContext } from "./decision-context.js";
import { openBlockers, ticketBlockerFinished } from "./ticket-links.js";
import { agentWipHold } from "./agent-wip.js";
import { activeWaits, blocksClass, trackUpdateHoldFloor, type ActiveWait } from "./update-waits.js";
import { FAULT_REASON, NOT_A_FAULT, UPDATE_FAULT_REASON } from "./alert-kinds.js";
import { HOLD_REASON, WRAPUP_HOLD_REASON } from "./maintenance.js";
import { NO_PLAN_REASON } from "./wake-reasons.js";
import { submitReply } from "./host-fact-gate.js";
import { softHold } from "./deploy-wait-hold.js";

/** The reasons the scheduler writes on a wake an update or wrap-up hold keeps queued (maintenance.ts holdReasonFor). */
const UPDATE_HOLD_REASONS: readonly string[] = [HOLD_REASON, WRAPUP_HOLD_REASON];
import { clearWhenOf, type ClearWhen } from "./alert-clearing.js";
import { faultHasKey, groupedUndeliveredQuestion, undeliveredCount, type UndeliveredGroup, type UndeliveredMember } from "./fault-match.js";
import { GOT_IT, USAGE_OR_AUTH_OUTCOME, type AlertInput, type alertLadder, type Ladder, type Rung } from "./alert-ladder.js";
import { infraEngineer } from "./stuck-fixers.js";
import { LINE_KINDS, LINE_RULES, type LineKind } from "./stuck-line-rules.js";
import { lineReconcile, type LineDeps } from "./stuck-line-reconcile.js";
import { HANDOVER_KINDS, HANDOVER_RULES, startHandoverKinds, type HandoverKind } from "./stuck-ledger-handover.js";
import { RUN_KINDS, RUN_RULES, startRunKinds, type RunKind } from "./stuck-ledger-runs.js";
import { DETECTOR_ACT_BY_MIN, type DetectedFault, type DetectorKind } from "./stuck-ledger-detectors.js";
import { READBACK_KINDS, READBACK_RULES, readbackStart, startForFeatures, startReadbackKinds, trendUp, trendUpReason, type ReadbackKind } from "./stuck-ledger-readback.js";
import { FUNDING_KINDS, FUNDING_RULES, fundingFigureMismatch, type FundingKind, type ReadbackReading } from "./stuck-ledger-funding.js";
import { FOLDER_KINDS, FOLDER_RULES, folderCeilingFaults, type FolderKind } from "./stuck-ledger-folders.js";
import { DAILY_INSTALL_KINDS, DAILY_INSTALL_RULES, dailyInstallFaults, type DailyInstallKind } from "./stuck-ledger-daily-install.js";
import type { DailyInstallWatch } from "./main-ci.js";
import { EVENT_WAIT_KINDS, EVENT_WAIT_RULES, startEventWaitKinds, type EventWaitKind } from "./stuck-ledger-event-waits.js";
import { SUPPLY_KINDS, SUPPLY_RULES, startSupplyKinds, type SupplyKind } from "./stuck-ledger-supply.js";

/** A detector that keeps its own code but raises through the ledger's one writer (design 3.2, BOS-3249). */
export type DetectorFaultKind = "cost_out_of_band" | "unpriced_model" | "spend_reconcile" | "host_warning" | "daily_backup_stale";
/** The longest a readback wait may be: the agent's date, at most 3 days (the standing rule "Outside services"). */
export const READBACK_MAX_MS = 3 * 86_400_000;

// BOS-3248 adds the hand-over kinds (stuck-ledger-handover.ts); BOS-3249 the readback ones (stuck-ledger-readback.ts); BOS-3247 the merge line's (stuck-line-rules.ts); BOS-3430 the supply one (stuck-ledger-supply.ts); BOS-3450 the event-wait one (stuck-ledger-event-waits.ts).
export type ExpectKind = "blocker-done-not-moved" | "update-wait-overdue" | "regular-job-not-started" | HandoverKind | RunKind | ReadbackKind | FundingKind | FolderKind | DailyInstallKind | LineKind | SupplyKind | EventWaitKind;
export const EXPECT_KINDS: ExpectKind[] = ["blocker-done-not-moved", "update-wait-overdue", "regular-job-not-started", ...HANDOVER_KINDS, ...RUN_KINDS, ...READBACK_KINDS, ...FUNDING_KINDS, ...FOLDER_KINDS, ...DAILY_INSTALL_KINDS, ...LINE_KINDS, ...SUPPLY_KINDS, ...EVENT_WAIT_KINDS];

/** BOS-3271: minutes after a regular job reopens by its schedule by which a run must have started on it (the act-by time). */
export const REGULAR_JOB_START_MIN = 60;

/**
 * BOS-3992: the deadline kinds that expect an agent to start a run (a wake launching one), which an update hold stopping
 * new runs holds back. They pause during the hold and count from its end, so held time never raises a fault and a stale
 * deadline does not fire once on the first pass after. `wake-held-long` is left out: BOS-3714/BOS-3937 already cover it
 * (its wake is counted from the hold's floor and folds into the update-wait card), so it is not handled twice.
 */
const RUN_DEPENDENT_KINDS: ReadonlySet<ExpectKind> = new Set<ExpectKind>([
  "blocker-done-not-moved",
  "regular-job-not-started",
  "blocked-until-passed",
  "review-no-verdict",
  "plan-approved-no-run",
  "run-ended-nothing-next",
  "slot-free-work-startable",
  "owner-answer-no-result",
]);

/** Re-exported for mcp-tickets.ts (the set_ticket_state readback), alert-clearing.ts (the trend-up closer) and scheduler.ts (the feature reconcile). */
export { trendUpReason, startForFeatures };
export type { ReadbackKind };

/** One deadline as a rule sees it: a stored `expectations` row, or one an adapter builds from another table's rows. */
export type ExpectRow = { id: string | null; companyId: string; kind: ExpectKind; subject: string; subjectRef: unknown; startedAt: Date; dueAt: Date };
/** What a rule may read besides the database: the clock and the live update waits (with the landing facts app.ts adds). */
export type RuleCtx = {
  now: Date;
  waits: () => Promise<ActiveWait[]>;
  /** BOS-3248: free run slots in a company (the scheduler's own count), for the free-capacity kinds. Absent: no slot is known to be free. */
  freeSlots?: (companyId: string) => Promise<number>;
  /** BOS-4495: whether live work runs fill the slots an agent of this class needs (background slots for Infinite mode, shared across companies; company and all-companies slots otherwise). Absent: not known to be busy. */
  slotsBusy?: (companyId: string, infinite: boolean) => Promise<boolean>;
  /** BOS-3248: Boss Man's own wake of an agent (the scheduler's notify), for the kinds where Boss Man starts the work itself. */
  wake?: (agentId: string, input: { reason: string; ticketId: string | null; note: string; priority?: number }) => Promise<{ outcome: string; statusReason: string | null }>;
  /** BOS-3247: for the merge line's kinds, whether owner-signed-off work has been held over 2 hours (app.ts reads the sign-off facts; absent: false). */
  ownerHeld?: (companyId: string, projectId: string | null) => Promise<boolean>;
};
/** BOS-3248: what Boss Man's own step at a deadline came to: done (a grace period follows), or refused with the reason. */
export type ActResult = { ok: true; did: string } | { ok: false; refusal: string };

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
  blocksOwner: (db: Db, row: ExpectRow, now?: Date, ctx?: RuleCtx) => Promise<boolean>;
  /**
   * BOS-3248: what Boss Man does itself at the deadline, before any fault (it starts the run, re-wakes the assignee). Done: the
   * row's deadline moves out by `graceMin` and a fault is raised only if the wait is still not met then ("it didn't happen").
   * Refused: the fault is raised at once and names the refusal. Left out: the fault is raised at the deadline.
   */
  act?: (db: Db, row: ExpectRow, ctx: RuleCtx) => Promise<ActResult>;
  /** Minutes Boss Man's own step has to take effect (default 5). */
  graceMin?: number;
  /**
   * BOS-3714: a cause Boss Man already records that explains the wait and has its own end (an agent busy with a run inside
   * its time limit, an update inside its own end time, a used-up account with its own alert). The deadline moves to `until`
   * and nothing is raised; at `until` the rule is judged again, so a cause that outlives its own end still raises.
   */
  knownCause?: (db: Db, row: ExpectRow, ctx: RuleCtx) => Promise<{ cause: string; until: Date } | null>;
  /** BOS-3248: after the fault is raised, the owner-facing part (a backed status line in their chat), where the owner is the one waiting. Never throws into the pass. */
  afterRaise?: (db: Db, row: ExpectRow, card: { id: string }, now: Date) => Promise<void>;
  /** BOS-3248: the key of an open fault this one joins (one fault per hold), or null to use its own key. */
  joinKey?: (db: Db, row: ExpectRow) => Promise<string | null>;
  /** One card per key: a second find with the same key adds evidence to the open card. */
  faultKey: (row: ExpectRow) => string;
  /** The evidence line, in plain words. */
  words: (db: Db, row: ExpectRow, now?: Date) => Promise<string>;
  /** The ticket a fault wakes its fixer on (BOS-3248), or null for none. Left out: only blocker-done-not-moved, on its subject. */
  ticketOf?: (db: Db, row: ExpectRow) => Promise<string | null>;
  /** "table": rows in `expectations`; "adapter": read from another table each pass (never copied). */
  source: "table" | "adapter";
  /** How the card closes by itself: the shape alert-clearing.ts checks. */
  clearWhen: (row: ExpectRow) => ClearWhen;
  /**
   * BOS-3677: the same closer in plain words, quoted in the fixer's wake after "It closes by itself when". It must match what
   * `met` and `clearWhen` check: say a run closes the fault only where one does.
   */
  closesWhen: string;
  /**
   * BOS-3677: the closer needs something after the fixer's part is done (a quiet half hour, a merge, a queue that drains), so a
   * run that ends with the fault still open proves nothing: the card does not climb then, only at its act-by time.
   */
  settlesLater?: true;
};

type BlockerRef = { blockerTicketId: string; event: "merged" | "done" };
/**
 * BOS-4495: how long a queued or deferred wake for a released ticket's assignee counts as "in hand" with no hold that explains
 * it, counted from the wake's creation. 45 minutes: 15 over the rule's 30-minute deadline, and within the longest wait seen on
 * 21 Dec (70 minutes, every slot busy, which the busy-slot check below covers past it). A truly idle ticket (no wake, no run)
 * still raises at 30.
 */
export const WAKE_QUEUED_CEILING_MIN = 45;
type WaitRef = { waitKind: string; since: string; forUpdate: string; waitingOn: string };
const hhmm = (d: Date) => `${d.toISOString().slice(11, 16)} UTC`;

// BOS-2609: the company's infrastructure engineer (moved to stuck-fixers.ts in BOS-3247 so the rule files can name a fixer).
export { infraEngineer };

async function ticketTitle(db: Db, id: string): Promise<string> {
  const [t] = await db.select({ title: tickets.title }).from(tickets).where(eq(tickets.id, id));
  return t ? `"${t.title}"` : "a ticket";
}

export const EXPECT_RULES: Record<ExpectKind, ExpectRule> = {
  // The merge and check line's kinds (BOS-3247) live in stuck-line-rules.ts.
  ...LINE_RULES,
  // Design 6: a ticket's blocker merged or finished, Boss Man released it, and 30 minutes on nobody has started on it.
  "blocker-done-not-moved": {
    dueAfterMin: 30,
    actByMin: 30,
    source: "table",
    closesWhen: "a run has started on every ticket it names, or a ticket with no run has moved to Review, Watching or Done or waits on something else (Blocked with a waits-on link, or a blocked-until date)",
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
    // BOS-4495: Boss Man's own release (Ready + an "unblocked" wake) is not a run, but a wake for the assignee that is queued
    // or deferred is the work in hand: it waits for a run slot. On 21 Dec about 20 released tickets raised a fault each at
    // 30 minutes while their wakes waited up to 70 minutes behind full run slots. The wake is judged again at each end: gone
    // or dropped (no queued wake) raises at once; a hold wake-held-long explains (slots busy inside their time limit, an
    // update hold) waits out its own end; a wake with no such hold waits WAKE_QUEUED_CEILING_MIN from its creation, and past
    // that raises unless every run slot of the company is busy.
    async knownCause(db, row, ctx) {
      const [t] = await db.select().from(tickets).where(eq(tickets.id, row.subject));
      if (!t?.assigneeAgentId) return null;
      // BOS-4495: a ticket held in Ready by its agent's own start gate (wipHeldAt set, BOS-4062) can have no queued wake left
      // because its wake launched and was refused; Boss Man starts it by itself once the hold clears. In hand while the hold
      // lasts; once it clears and no run follows, the rule raises on the next pass.
      if (t.systemState === "ready" && t.wipHeldAt) {
        const { hold } = await agentWipHold(db, t);
        if (hold) {
          return { cause: `the ticket waits in Ready for its agent to have room (${hold.scope}: ${hold.reason})`, until: new Date(ctx.now.getTime() + 5 * 60_000) };
        }
      }
      const [w] = await db
        .select()
        .from(wakes)
        // The ledger's own fault wakes are the alarm, not the work: they never count as the work in hand.
        .where(and(eq(wakes.ticketId, row.subject), eq(wakes.agentId, t.assigneeAgentId), inArray(wakes.status, ["queued", "deferred"]), notInArray(wakes.reason, [FAULT_REASON, UPDATE_FAULT_REASON]), gte(wakes.createdAt, row.startedAt)))
        .orderBy(wakes.createdAt)
        .limit(1);
      if (!w) return null;
      // BOS-4495: a wake held by design (the owner's quiet hours, the agent's working hours) is not a stall while its
      // notBefore is still ahead; the deadline moves to that end. Without this the ceiling below raised on overnight holds.
      const byDesign = w.statusReason === WORKING_HOURS_REASON || w.statusReason === NO_PLAN_REASON || /quiet hours/i.test(w.statusReason ?? "");
      if (byDesign && !(w.notBefore && w.notBefore.getTime() <= ctx.now.getTime())) {
        return {
          cause: w.statusReason === WORKING_HOURS_REASON ? "its wake waits for its agent's working hours" : w.statusReason === NO_PLAN_REASON ? "its wake waits for an AI account to be connected" : "its wake waits out the owner's quiet hours",
          until: w.notBefore ?? new Date(ctx.now.getTime() + 15 * 60_000),
        };
      }
      const explained = await RUN_RULES["wake-held-long"].knownCause?.(db, { id: null, companyId: row.companyId, kind: "wake-held-long", subject: w.id, subjectRef: {}, startedAt: w.createdAt, dueAt: ctx.now }, ctx);
      if (explained) return explained;
      // BOS-4495 review: count from the later of creation and notBefore, so a wake deferred overnight gets its full grace
      // once its notBefore passes instead of raising on the first ledger pass after it.
      const from = w.notBefore && w.notBefore.getTime() > w.createdAt.getTime() ? w.notBefore : w.createdAt;
      const ceiling = new Date(from.getTime() + WAKE_QUEUED_CEILING_MIN * 60_000);
      if (ceiling.getTime() > ctx.now.getTime()) return { cause: "its wake is queued and waiting for a run slot", until: ceiling };
      // Past the ceiling: a stall unless live runs actually fill the slot pool the assignee needs. Counted against the
      // real limits (background slots shared across companies for Infinite mode; company and all-companies slots
      // otherwise), so one unrelated live run does not look like a full house.
      const [asg] = await db.select({ model: agents.model }).from(agents).where(eq(agents.id, t.assigneeAgentId));
      const infinite = isInfiniteModel(asg?.model);
      if (ctx.slotsBusy && (await ctx.slotsBusy(row.companyId, infinite))) return { cause: "its wake is queued and every run slot is busy", until: new Date(ctx.now.getTime() + 15 * 60_000) };
      return null;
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
    // BOS-4495: one fault per cause. The tickets one blocker's merge (or finish) released join the open fault of an earlier
    // one, so a release of 20 raises one card that lists them, not 20. Same blocker, same event, same finish time.
    async joinKey(db, row) {
      const ref = row.subjectRef as BlockerRef;
      // Urgent tickets raise `fault_owner`; non-urgent ones raise `fault`. Different kinds share the same unique dedupe key,
      // so a card of the wrong kind would fail the insert and drop the fault. Join only a card of the same kind.
      const [t] = await db.select({ urgent: tickets.urgent }).from(tickets).where(eq(tickets.id, row.subject));
      const decisionsKind = t?.urgent ? "alert:fault_owner" : "alert:fault";
      const [open] = await db
        .select({ key: sql<string>`${decisions.context}->'fault'->>'key'` })
        .from(expectations)
        .innerJoin(decisions, eq(decisions.id, expectations.faultId))
        .where(
          and(
            eq(expectations.companyId, row.companyId),
            eq(expectations.kind, "blocker-done-not-moved"),
            ne(expectations.subject, row.subject),
            eq(expectations.startedAt, row.startedAt),
            sql`${expectations.subjectRef}->>'blockerTicketId' = ${ref.blockerTicketId}`,
            sql`${expectations.subjectRef}->>'event' = ${ref.event}`,
            eq(decisions.status, "open"),
            sql`${decisions.context}->>'decisionsKind' = ${decisionsKind}`,
            // BOS-4538: an agent's grouped undelivered-wakes card holds each ticket under its own key and closer, so a ticket
            // joining it by the group's key would be neither named nor tracked. It raises on its own key, and joins the group
            // as a member if its wake goes undelivered too.
            sql`coalesce(${decisions.context}->'undeliveredWakes'->>'grouped', '') <> 'true'`,
          ),
        )
        .orderBy(decisions.createdAt)
        .limit(1);
      return open?.key ?? null;
    },
    async words(db, row) {
      const ref = row.subjectRef as BlockerRef;
      // BOS-4495: say what became of the wake that was sent, so "no run" is not read as "nobody was told".
      const [t] = await db.select({ a: tickets.assigneeAgentId }).from(tickets).where(eq(tickets.id, row.subject));
      const [w] = t?.a ? await db.select({ status: wakes.status, why: wakes.statusReason }).from(wakes).where(and(eq(wakes.ticketId, row.subject), eq(wakes.agentId, t.a), notInArray(wakes.reason, [FAULT_REASON, UPDATE_FAULT_REASON]), gte(wakes.createdAt, row.startedAt))).orderBy(desc(wakes.createdAt)).limit(1) : [];
      const wakeLine = !w ? " No wake for its assignee is on record since." : w.status === "dropped" ? ` Its wake was dropped (${w.why ?? "no reason recorded"}).` : w.status === "queued" || w.status === "deferred" ? ` Its wake has been waiting for a run slot${w.why ? ` (${w.why})` : ""}.` : "";
      return `${await ticketTitle(db, ref.blockerTicketId)}, which ${await ticketTitle(db, row.subject)} waited on, ${ref.event === "merged" ? "merged" : "finished"} at ${hhmm(row.startedAt)}; ${await ticketTitle(db, row.subject)} has had no run since.${wakeLine}`;
    },
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
  },
  // Design 6, the adapter: an update wait (DR-072, update-waits.ts) still on past its own end (BOS-3714: not its expected time). Read from activeWaits() each
  // pass, never copied: the wait's rows are already stored, so a restart keeps every `since`.
  "update-wait-overdue": {
    dueAfterMin: 0,
    actByMin: 30,
    source: "adapter",
    closesWhen: "that update wait is over: the update went ahead or was called off",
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
      return `The ${ref.forUpdate === "none" ? "" : `${ref.forUpdate} `}update has waited since ${hhmm(row.startedAt)} for ${ref.waitingOn}; it should have gone ahead or ended by itself by ${hhmm(row.dueAt)}.`;
    },
    clearWhen: (row) => ({ kind: "updateWaitGone", waitKind: (row.subjectRef as WaitRef).waitKind, since: (row.subjectRef as WaitRef).since }),
  },
  // BOS-3271 (from BOS-3263): a regular job the schedule reopened (sweeps.ts reopenDueRegularJobs: Ready, a "regular job due
  // again" history line, a "regular job due" wake) and nobody has started a run on by REGULAR_JOB_START_MIN. The reopen time
  // is read from that history line, so the job's own columns stay as they are and no column is added.
  "regular-job-not-started": {
    dueAfterMin: REGULAR_JOB_START_MIN,
    actByMin: 30,
    source: "table",
    closesWhen: "a run has started on the job, it has left Ready and In progress, or its schedule is paused",
    async met(db, row, { now }) {
      const [t] = await db.select().from(tickets).where(eq(tickets.id, row.subject));
      if (!t) return "the ticket is gone";
      if (!t.recurring || !t.recurSchedule) return "it is no longer a regular job";
      if (t.recurPaused) return "its schedule is paused";
      // Boss Man reopens it into Ready and starts it from there; any other state means someone moved it on purpose.
      if (t.systemState !== "ready" && t.systemState !== "in_progress") return `the ticket is in ${t.systemState}`;
      const [c] = await db.select({ paused: companies.paused }).from(companies).where(eq(companies.id, t.companyId));
      if (c?.paused) return "the company is paused";
      // A run on the ticket since the reopen, or one already going then. Boss Man's own move to Ready is not a run.
      const [r] = await db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.ticketId, t.id), or(gte(runs.startedAt, row.startedAt), isNull(runs.endedAt), gte(runs.endedAt, row.startedAt))))
        .limit(1);
      return r ? "a run started on the ticket" : null;
    },
    // The assignee, as the sweep woke them. Nobody active (none, paused or retired): the CEO, who the sweep woke instead.
    async fixer(db, row) {
      const [t] = await db.select({ a: tickets.assigneeAgentId }).from(tickets).where(eq(tickets.id, row.subject));
      if (!t?.a) return null;
      const [a] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.id, t.a), eq(agents.paused, false), isNull(agents.retiredAt)));
      return a?.id ?? null;
    },
    async blocksOwner(db, row) {
      const [t] = await db.select({ urgent: tickets.urgent }).from(tickets).where(eq(tickets.id, row.subject));
      return !!t?.urgent;
    },
    faultKey: (row) => `regular-job-not-started:${row.subject}`,
    ticketOf: async (_db, row) => row.subject,
    async words(db, row) {
      const title = await ticketTitle(db, row.subject);
      return `The regular job ${title} came due and was reopened at ${hhmm(row.startedAt)}; no run has started on it by ${hhmm(row.dueAt)}.`;
    },
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
  },
  ...HANDOVER_RULES,
  ...RUN_RULES,
  ...READBACK_RULES,
  ...FUNDING_RULES,
  // BOS-3548: a Boss Man folder over its ceiling for 24 hours, or growing 7 days in a row with none.
  ...FOLDER_RULES,
  // BOS-4225: the daily install test has not finished a fresh green run for 36 hours, or its newest run is red.
  ...DAILY_INSTALL_RULES,
  ...SUPPLY_RULES,
  // BOS-3450: a "wake me when X" wait's deadline.
  ...EVENT_WAIT_RULES,
};

/** Writes a deadline. Writing the same start twice is a no-op (unique index), so the event and the reconcile can both write it. */
export async function startExpectation(db: Db, e: { companyId: string; kind: ExpectKind; subject: string; ref: unknown; startedAt: Date; /** An explicit deadline (readback's agent-given date); otherwise the kind's length, or this start's own. */ dueAt?: Date; /** BOS-3248: this start's own deadline length, where it differs from the kind's (an urgent ticket's wake is held 5 minutes, not 15). */ dueAfterMin?: number }): Promise<void> {
  const rule = EXPECT_RULES[e.kind];
  const dueAt = e.dueAt ?? new Date(e.startedAt.getTime() + (e.dueAfterMin ?? rule.dueAfterMin) * 60_000);
  await db
    .insert(expectations)
    .values({ companyId: e.companyId, kind: e.kind, subject: e.subject, subjectRef: e.ref, startedAt: e.startedAt, dueAt })
    .onConflictDoNothing();
}

/**
 * Books a readback deadline (BOS-3249, design 4F) for a ticket that moved to Blocked, Watching or Done on a submit reply.
 * `dueAt` is the date the agent gave, clamped to READBACK_MAX_MS ahead; `what` is the reading it expects. Called where the
 * move happens (set_ticket_state, after the move) and by the ledger's reconcile, so a crash between the two is covered.
 */
export async function startReadback(db: Db, e: { companyId: string; ticketId: string; state: "blocked" | "watching" | "done"; what: string; startedAt: Date; dueAt: Date }): Promise<void> {
  await startExpectation(db, await readbackStart(db, e));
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
 * BOS-3271: starts "regular-job-not-started" for regular jobs the schedule reopened. The reopen time is the one the move wrote
 * to the history (`activity.at`, the sweep's own clock), found by its "regular job due again" line, so the sweep's write
 * after the move and every ledger pass's reconcile give the same row (a no-op the second time) and a crash between the move
 * and the write is covered on the next pass. Only jobs still recurring and not yet done again are started.
 */
export async function startForRegularJobs(db: Db, opts: { ticketId?: string; since?: Date }): Promise<number> {
  const conds = [eq(activity.kind, "state"), sql`${activity.summary} like '% -> ready: Boss Man: regular job due again%'`, eq(tickets.recurring, true)];
  if (opts.ticketId) conds.push(eq(activity.ticketId, opts.ticketId));
  if (opts.since) conds.push(gte(activity.at, opts.since));
  const rows = await db
    .select({ ticketId: activity.ticketId, at: activity.at, companyId: tickets.companyId })
    .from(activity)
    .innerJoin(tickets, eq(tickets.id, activity.ticketId))
    .where(and(...conds))
    .limit(500);
  let started = 0;
  for (const r of rows) {
    if (!r.ticketId) continue;
    await startExpectation(db, { companyId: r.companyId, kind: "regular-job-not-started", subject: r.ticketId, ref: { reopenedAt: r.at.toISOString() }, startedAt: r.at });
    started++;
  }
  return started;
}

const FAULT_KINDS_SQL =sql`(${decisions.context}->>'decisionsKind') in ('alert:fault', 'alert:fault_owner')`;
const MAX_NEW_FAULTS_PER_HOUR = 20;
/** How long a fault wake may sit queued before the receipt counts it as not started. */
const QUEUED_RECEIPT_MIN = 10;
/** BOS-4536: a queued wake behind its agent's own live run is given this long (minutes) before it counts as undelivered. */
const QUEUED_BEHIND_RUN_MAX_MIN = 120;
/** Outcomes of a run that never really started (sweeps.ts neverStartedRuns, a launch error). */
const START_FAILED_OUTCOME = /never started|could not start|failed to start|start failed/i;
const SUPERSEDED = "replaced by a newer wake for the same ticket";
/** BOS-3677: outcomes of a run that was cut off, not finished (recovery.ts queues a resume wake for it a moment later). */
const CUT_OFF_OUTCOME = /^(interrupted|lost|error)/i;
/** BOS-3677: how long that resume wake has to appear before a cut-off fixer run counts as ended. */
const RESUME_GRACE_MS = 2 * 60_000;
/** BOS-3677: how much of the fixer's last reply the card keeps for the CEO. */
const LAST_REPLY_MAX = 1000;
/** BOS-3714: past an update wait's own end, the minutes the sweep that ends it has before the wait counts as not ended. */
export const WAIT_END_GRACE_MS = 5 * 60_000;

/** alert-clearing.ts expectationMet: why the card can go (its rule's `met`), or null while the wait is still not over. */
export async function expectationMetReason(db: Db, expectationId: string, now: Date, waits?: () => Promise<ActiveWait[]>): Promise<string | null> {
  const [row] = await db.select().from(expectations).where(eq(expectations.id, expectationId));
  if (!row) return "the deadline is no longer on record";
  const waitFn = waits ?? (() => activeWaits(db));
  const rule = EXPECT_RULES[row.kind as ExpectKind];
  if (!rule) return "its kind of deadline is no longer checked";
  const reason = await rule.met(db, { ...row, kind: row.kind as ExpectKind }, { now, waits: waitFn });
  if (!reason) return null;
  // BOS-4495: several tickets released by one blocker share one card. It stays open until every expectation pointing at it
  // is met, not just the first one; otherwise one ticket starting its run would close the card for the rest. Only this
  // kind groups several tickets on one card; other kinds that join a card (wake-held-long joining an update wait) keep
  // their existing closer.
  if (row.faultId && row.kind === "blocker-done-not-moved") {
    // BOS-4538: on an agent's grouped undelivered-wakes card every ticket is a member with its own closer and drops off by
    // itself, so there only this ticket's own rows count; the other tickets on the card are other members' business.
    const [card] = await db.select({ grouped: sql<string | null>`${decisions.context}->'undeliveredWakes'->>'grouped'` }).from(decisions).where(eq(decisions.id, row.faultId));
    const siblings = await db
      .select()
      .from(expectations)
      .where(and(eq(expectations.faultId, row.faultId), eq(expectations.kind, "blocker-done-not-moved"), ne(expectations.id, row.id), ...(card?.grouped === "true" ? [eq(expectations.subject, row.subject)] : [])));
    const reasons = [reason];
    for (const s of siblings) {
      if (s.metAt) continue;
      const sr = EXPECT_RULES[s.kind as ExpectKind];
      if (!sr) continue;
      const r = await sr.met(db, { ...s, kind: s.kind as ExpectKind }, { now, waits: waitFn });
      if (!r) return null;
      reasons.push(r);
    }
    return [...new Set(reasons)].join("; ");
  }
  return reason;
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

type FaultContext = { kind: ExpectKind | DetectorFaultKind | DetectorKind; key: string; expectationId?: string; tallied?: boolean; projectId?: string; category?: string; lastProbeAt?: string };

async function undeliveredTicketLabel(db: Db, ticketId: string | null, fallbackQuestion: string): Promise<{ label: string; shortLabel: string }> {
  if (ticketId) {
    const [row] = await db
      .select({ title: tickets.title, number: tickets.number, prefix: companies.ticketPrefix })
      .from(tickets)
      .innerJoin(companies, eq(companies.id, tickets.companyId))
      .where(eq(tickets.id, ticketId));
    if (row) {
      const ref = ticketRef(row.prefix, row.number);
      const title = row.title.length <= 60 ? row.title : `${row.title.slice(0, 59).trimEnd()}…`;
      const shortTitle = row.title.length <= 24 ? row.title : `${row.title.slice(0, 23).trimEnd()}…`;
      return {
        label: ref ? `${ref} "${title}"` : `"${title}"`,
        shortLabel: ref ?? `"${shortTitle}"`,
      };
    }
  }
  const firstLine = fallbackQuestion.split("\n")[0]?.trim() ?? "";
  const label = firstLine ? (firstLine.length <= 80 ? firstLine : `${firstLine.slice(0, 79).trimEnd()}…`) : "a ticket";
  const shortLabel = firstLine ? (firstLine.length <= 28 ? firstLine : `${firstLine.slice(0, 27).trimEnd()}…`) : "a ticket";
  return { label, shortLabel };
}

/** The ledger's own fault shape (one deadline kind, or a detector's own: BOS-3345 adds why, about and toOwner for those). */
export type LedgerFault = { companyId: string; kind: ExpectKind | DetectorKind; key: string; ticketId: string | null; evidence: string; fixerAgentId: string | null; blocksOwner: boolean; clearWhen: ClearWhen | ClearWhen[]; expectationId?: string; /** BOS-3345: the card's "why" line, where a detector keeps its own. */ why?: string; /** BOS-3345: agents the card is about. */ about?: string[]; /** BOS-3345: the card starts with the owner (a detector's own place for it), not with a fixer or the CEO. */ toOwner?: boolean; /** BOS-4262: project scope for project-wide merge-queue faults (shared-gate-fault). */ projectId?: string; /** BOS-4262: fault category (push_refused | runner_infra). */ category?: string };
/**
 * A detector that keeps its own alert kind (design 3.2, BOS-3249 build item 4): it keeps the text and options it already
 * had, but raises through the ledger's one writer so its cause's fault key folds and server_status "faults" sees it too.
 */
export type DetectorFault = { kind: DetectorFaultKind; input: AlertInput; key?: string };

export type LedgerDeps = {
  /** app.ts's ladder itself, passed whole: this file's two .raise calls are the decision writers phone-approve-writers lists. */
  alerts: Pick<ReturnType<typeof alertLadder>, "raise" | "climbNow">;
  /** BOS-3677: alert-clearing.ts's check on one card: closes it when its cause is gone, and says how many it closed. Absent: only the stored deadlines are read. */
  closeIfOver?: (card: typeof decisions.$inferSelect) => Promise<number>;
  /** The live update waits, with the landing facts (app.ts currentUpdateWaits). Absent: activeWaits(db) alone. */
  updateWaits?: () => Promise<ActiveWait[]>;
  /** The company that runs Boss Man itself: its CEO and infra engineer own update faults. */
  homeCompany: () => Promise<string | null>;
  /** BOS-3247: whether owner-signed-off work has been held in the merge line over 2 hours (app.ts reads the sign-off facts); absent: never. */
  ownerHeld?: (companyId: string, projectId: string | null) => Promise<boolean>;
  now?: () => Date;
  /** BOS-3248: the scheduler's free run slots for a company. Absent: the free-capacity kinds see no free slot and raise nothing. */
  freeSlots?: (companyId: string) => Promise<number>;
  /** BOS-4495: whether live runs fill the slot pool the ticket's assignee model class needs (scheduler.liveSlotsBusy). */
  slotsBusy?: RuleCtx["slotsBusy"];
  /** BOS-3248: Boss Man's own wake (the scheduler's notify), for the kinds that start the work themselves. Absent: the step is refused. */
  wake?: RuleCtx["wake"];
  /** BOS-4225: the newest daily install result and first-seen time the main-CI watcher stored (main-ci.ts dailyInstallWatch). Absent: the daily-install kind does nothing. */
  dailyInstallWatch?: (companyId: string) => Promise<DailyInstallWatch>;
  /** BOS-3248: a line for the server log (a failed owner-facing step). */
  log?: (msg: string) => void;
  /** BOS-3545: a provider's own figure for the daily funding readback (the funding service holds keys and HTTP). Absent: those sources read "unread". */
  fundingReading?: (sourceId: string, at: Date) => Promise<ReadbackReading>;
} & LineDeps;

export function stuckLedger(db: Db, deps: LedgerDeps) {
  const now = deps.now ?? (() => new Date());
  const waits = deps.updateWaits ?? (() => activeWaits(db));
  const ruleCtx = (t: Date): RuleCtx => ({ now: t, waits, freeSlots: deps.freeSlots, slotsBusy: deps.slotsBusy, wake: deps.wake, ownerHeld: deps.ownerHeld });

  async function newFaultsLastHour(companyId: string, t: Date): Promise<number> {
    const [r] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), FAULT_KINDS_SQL, gte(decisions.createdAt, new Date(t.getTime() - 3_600_000))));
    return r?.n ?? 0;
  }

  /** An open grouped undelivered-wakes card that currently holds `key` as a member, if any. */
  async function openGroupedFault(companyId: string, key: string) {
    const [d] = await db
      .select()
      .from(decisions)
      .where(
        and(
          eq(decisions.companyId, companyId),
          eq(decisions.status, "open"),
          FAULT_KINDS_SQL,
          sql`${decisions.context}->'undeliveredWakes'->>'grouped' = 'true'`,
          faultHasKey(decisions.context, key),
        ),
      )
      .limit(1);
    return d ?? null;
  }

  /**
   * Raises one fault card (criterion 3: a second raise with an open key folds into it, adds evidence and a count, and wakes
   * nobody: alert-ladder.ts raise → append). An answered card with the same key no longer holds it, so a new episode raises.
   *
   * Two shapes: the ledger's own deadline fault, and a detector that keeps its own alert kind (design 3.2) but now says the
   * cause's fault key, so the ledger's view (server_status "faults") and the folds see every fault the same way.
   */
  async function raiseFault(f: LedgerFault | DetectorFault) {
    const companyId = "input" in f ? f.input.companyId : f.companyId;
    const key = "input" in f ? (f.key ?? f.input.dedupeKey ?? `${f.kind}:${f.input.companyId}`) : f.key;
    const evidence = "input" in f ? (f.input.cause?.faultWords ?? f.input.question) : f.evidence;
    const ownerLevel = "input" in f ? f.input.kind === "fault_owner" : !!(f.blocksOwner || f.toOwner);

    // BOS-4538: a fault key already held inside an open grouped undelivered-wakes card folds into that open card
    // rather than raising a duplicate card or waking anyone.
    const openGrouped = await openGroupedFault(companyId, key);
    if (openGrouped) {
      const ctx = openGrouped.context as {
        items?: Array<{ question: string; at: string }>;
        ladder: Ladder;
        decisionsKind?: string;
        undeliveredWakes?: UndeliveredGroup;
      };
      const items = [
        ...(Array.isArray(ctx.items) ? ctx.items : [{ question: openGrouped.question, at: openGrouped.createdAt.toISOString() }]),
        { question: evidence, at: now().toISOString() },
      ];
      // Review round 3 (B): only on the fixer rung, whose climb gives the CEO a fresh window. Past it the card keeps its level,
      // as a repeat raise on a standalone open card does (alert-ladder append), so it never reaches the owner on a used-up clock.
      const upgradeOwner = ownerLevel && ctx.decisionsKind !== "alert:fault_owner" && ctx.ladder.rung === "fixer";
      const nextMembers = ctx.undeliveredWakes?.members.map((m) => (m.key === key && ownerLevel ? { ...m, ownerLevel: true } : m));
      await db
        .update(decisions)
        .set({
          context: mergeContext({
            items,
            lastAppendedAt: now().toISOString(),
            ...(nextMembers && ctx.undeliveredWakes ? { undeliveredWakes: { ...ctx.undeliveredWakes, members: nextMembers } } : {}),
            ...(upgradeOwner ? { decisionsKind: "alert:fault_owner", ladder: { ...ctx.ladder, kind: "fault_owner" as const, topRung: "owner" as const } } : {}),
          }),
        })
        .where(and(eq(decisions.id, openGrouped.id), eq(decisions.status, "open")));
      return { id: openGrouped.id, rung: ctx.ladder.rung };
    }

    if ("input" in f) {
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
      kind: f.blocksOwner || f.toOwner ? "fault_owner" : "fault",
      question: f.evidence,
      ticketId: f.ticketId,
      from: f.toOwner ? "owner" : "fixer",
      why: f.why ?? "Boss Man's stuck-work check found it",
      // The owner is not asked to judge whether it was a fault: their card keeps the one answer it always had.
      options: f.toOwner ? [GOT_IT] : [GOT_IT, NOT_A_FAULT],
      recommended: GOT_IT,
      recommendedWhy: f.why ?? "Boss Man's stuck-work check found it; Got it confirms it is with you",
      cause: { faultKey: f.key, faultWords: f.evidence },
      fixerAgentId: f.fixerAgentId,
      ...(f.about?.length ? { about: f.about } : {}),
      minutes: f.kind in EXPECT_RULES ? EXPECT_RULES[f.kind as ExpectKind].actByMin : DETECTOR_ACT_BY_MIN[f.kind as DetectorKind],
      ...(f.kind in EXPECT_RULES ? { closesWhen: EXPECT_RULES[f.kind as ExpectKind].closesWhen, settlesLater: EXPECT_RULES[f.kind as ExpectKind].settlesLater } : {}),
      clearWhen: [f.clearWhen].flat(),
      context: { fault: { kind: f.kind, key: f.key, ...(f.expectationId ? { expectationId: f.expectationId } : {}), ...(f.projectId ? { projectId: f.projectId } : {}), ...(f.category ? { category: f.category } : {}) } satisfies FaultContext },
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
    // BOS-3992: the run-dependent kinds pause across an update hold that stops new runs. One extra minute so a rule that
    // was due exactly as the hold began is re-judged under it, not before it.
    const agentHold = (await waits()).some((w) => blocksClass(w.kind, "agent-run")) || (await softHold(db, t)).on;
    // BOS-3992: move the run-dependent kinds' open rows forward with the hold, in one place, before any is judged. Each open row
    // takes the later of its start and the hold's floor; while a hold is on the floor is now, so it slides forward with the hold
    // and is full length again from the moment the hold lifts. Held time is therefore never counted and the backlog does not fire
    // at once. `justEnded` (the first pass after a hold) keeps them from being judged that pass.
    const { floor: holdFloor, justEnded } = await trackUpdateHoldFloor(db, "agent-run", agentHold, t);
    if (agentHold || justEnded) {
      const open = await db.select().from(expectations).where(and(isNull(expectations.metAt), isNull(expectations.faultId)));
      for (const row of open) {
        if (!RUN_DEPENDENT_KINDS.has(row.kind as ExpectKind)) continue;
        const start = holdFloor && holdFloor.getTime() > row.startedAt.getTime() ? holdFloor : row.startedAt;
        if (start.getTime() <= row.startedAt.getTime()) continue;
        // Only the deadline moves: `started_at` stays as the event that began the wait (the unique index `expectations_one_start`
        // keys on it, and a kind with several open rows for one subject could not share a start). A run since the original
        // start still counts as meeting it, so moving `due_at` alone gives the wait its full length from the hold's end.
        const rule = EXPECT_RULES[row.kind as ExpectKind];
        await db.update(expectations).set({ dueAt: new Date(start.getTime() + rule.dueAfterMin * 60_000) }).where(eq(expectations.id, row.id));
      }
    }
    const holdPause = agentHold || justEnded;
    const due = await db.select().from(expectations).where(and(isNull(expectations.metAt), isNull(expectations.faultId), lte(expectations.dueAt, t))).orderBy(expectations.dueAt).limit(500);
    let checked = 0;
    let raised = 0;
    for (const row of due) {
      const kind = row.kind as ExpectKind;
      const rule = EXPECT_RULES[kind];
      if (!rule || rule.source !== "table") continue;
      const r: ExpectRow = { ...row, kind };
      const why = await rule.met(db, r, ruleCtx(t));
      checked++;
      if (why) {
        await db.update(expectations).set({ metAt: t }).where(eq(expectations.id, row.id));
        await tally(db, row.companyId, kind, t, { checked: 1 });
        continue;
      }
      // BOS-3714: a known cause with its own end comes before any step or fault. At least a minute on, so a cause whose end
      // has just passed is judged again on a later pass, not in a loop.
      const known = rule.knownCause ? await rule.knownCause(db, r, ruleCtx(t)) : null;
      if (known) {
        const until = new Date(Math.max(known.until.getTime(), t.getTime() + 60_000));
        await db.update(expectations).set({ dueAt: until, subjectRef: { ...(row.subjectRef as object), knownCause: known.cause } }).where(eq(expectations.id, row.id));
        await tally(db, row.companyId, kind, t, { checked: 1 });
        continue;
      }
      // BOS-3992: while a hold stops new runs (or on the first pass after it lifts) a run-dependent kind neither acts nor raises;
      // the pre-pass above moved its start to the hold's floor.
      if (holdPause && RUN_DEPENDENT_KINDS.has(kind)) {
        await db.update(expectations).set({ dueAt: new Date(t.getTime() + 60_000) }).where(eq(expectations.id, row.id));
        await tally(db, row.companyId, kind, t, { checked: 1 });
        continue;
      }
      // BOS-3248: Boss Man's own step first. Done: the deadline moves out by the grace and nothing is raised unless it is still
      // not met then. Refused: raised at once, with the refusal in the words. The mark is on the stored row, so a restart keeps it.
      let tail = "";
      if (rule.act) {
        const ref = (row.subjectRef ?? {}) as { acted?: string; did?: string };
        if (!ref.acted) {
          const res = await rule.act(db, r, ruleCtx(t));
          if (res.ok) {
            await db.update(expectations).set({ dueAt: new Date(t.getTime() + (rule.graceMin ?? 5) * 60_000), subjectRef: { ...(row.subjectRef as object), acted: t.toISOString(), did: res.did } }).where(eq(expectations.id, row.id));
            await tally(db, row.companyId, kind, t, { checked: 1 });
            continue;
          }
          tail = ` Boss Man tried to start it itself and was refused: ${res.refusal}`;
        } else {
          tail = ` Boss Man ${ref.did ?? "started it itself"} at ${hhmm(new Date(ref.acted))}, and ${rule.graceMin ?? 5} minutes later it still has not happened.`;
        }
      }
      const key = (await rule.joinKey?.(db, r)) ?? rule.faultKey(r);
      // BOS-3714: a find that folds into an open card is found, not raised (1,164 "raised" wake-held-long on 2-5 Dec were
      // mostly folds into a few cards).
      const wasOpen = await openFault(row.companyId, key);
      // Over the cap the row stays open (no metAt, no faultId) on purpose: stamping it would drop a real stall for good,
      // while an open row is checked again each pass and raised once the hour's cap frees up (or closed if it is met by then).
      // Folding into an already-open card creates no new fault, so it never checks or trips the hourly cap.
      if (!wasOpen && (await capped(row.companyId, t))) continue;
      const card = await raiseFault({ companyId: row.companyId, kind, key, ticketId: kind === "blocker-done-not-moved" ? row.subject : ((await rule.ticketOf?.(db, r)) ?? null), evidence: (await rule.words(db, r, t)) + tail, fixerAgentId: await rule.fixer(db, r), blocksOwner: await rule.blocksOwner(db, r, t, ruleCtx(t)), clearWhen: rule.clearWhen(r), expectationId: row.id });
      await db.update(expectations).set({ faultId: card?.id ?? null, ...(card ? {} : { metAt: t }) }).where(eq(expectations.id, row.id));
      if (card && rule.afterRaise) await rule.afterRaise(db, r, card, t).catch((e) => deps.log?.(`stuck ledger: afterRaise ${kind}: ${e instanceof Error ? e.message : String(e)}`));
      await tally(db, row.companyId, kind, t, { checked: 1, found: 1, raised: card && !wasOpen ? 1 : 0 });
      if (card && !wasOpen) raised++;
    }
    return { checked, raised };
  }

  /**
   * The update-wait adapter: each wait still on past its own end raises once (key = kind + start), never copied into the table.
   *
   * BOS-3714: judged at the wait's end (`endsAt`, plus a pass's grace), not its expected time. Every wait goes ahead or gives
   * up by itself at its end (update-waits.ts atEnd), so between the two the update is still doing what it was built to do:
   * "the machine to be quiet" waits on merge checks of 30 to 50 minutes against an expected 30, and raised on 25 waits out
   * of 25 on 2-5 Dec. A wait still listed after its own end is one that did not end: that is the fault.
   */
  async function overdueWaits(t: Date): Promise<number> {
    const home = await deps.homeCompany();
    if (!home) return 0;
    let raised = 0;
    for (const w of await waits()) {
      const expected = new Date(Date.parse(w.endsAt) + WAIT_END_GRACE_MS);
      if (expected.getTime() > t.getTime()) continue;
      const rule = EXPECT_RULES["update-wait-overdue"];
      const row: ExpectRow = { id: null, companyId: home, kind: "update-wait-overdue", subject: `${w.kind}:${w.since}`, subjectRef: { waitKind: w.kind, since: w.since, forUpdate: w.forUpdate, waitingOn: w.waitingOn } satisfies WaitRef, startedAt: new Date(w.since), dueAt: new Date(w.endsAt) };
      const key = rule.faultKey(row);
      // Once per wait: any card that ever had this key (open or answered, standalone or grouped) means it was raised already.
      const [seen] = await db.select({ id: decisions.id }).from(decisions).where(and(eq(decisions.companyId, home), FAULT_KINDS_SQL, faultHasKey(decisions.context, key))).limit(1);
      if (seen) continue;
      if (await capped(home, t)) break;
      const card = await raiseFault({ companyId: home, kind: "update-wait-overdue", key, ticketId: null, evidence: await rule.words(db, row), fixerAgentId: await rule.fixer(db, row), blocksOwner: await rule.blocksOwner(db, row), clearWhen: rule.clearWhen(row) });
      await tally(db, home, "update-wait-overdue", t, { checked: 1, found: 1, raised: card ? 1 : 0 });
      if (card) raised++;
    }
    return raised;
  }

  /** The last thing an agent said in a run: its newest reply on the ticket, or (a run with no ticket reply) its newest message. */
  async function lastReplyOf(runId: string): Promise<string | null> {
    const [m] = await db.select({ text: ticketMessages.text }).from(ticketMessages).where(and(eq(ticketMessages.runId, runId), eq(ticketMessages.author, "agent"))).orderBy(desc(ticketMessages.createdAt)).limit(1);
    if (m?.text.trim()) return m.text.trim();
    const [e] = await db
      .select({ text: sql<string | null>`${runnerEvents.payload}->'update'->>'text'` })
      .from(runnerEvents)
      .where(and(sql`${runnerEvents.payload}->>'runId' = ${runId}`, eq(runnerEvents.type, "run.update"), sql`${runnerEvents.payload}->'update'->>'kind' = 'agent_message'`, sql`trim(coalesce(${runnerEvents.payload}->'update'->>'text', '')) <> ''`))
      .orderBy(desc(runnerEvents.seq))
      .limit(1);
    return e?.text?.trim() || null;
  }

  /**
   * BOS-3677: the fixer's run on a fault ended, the fault is still open and no plan was filed: why the card climbs now, with
   * the fixer's last reply saved on it (`triedFirst`, which the CEO's wake and the decisions tool show). Null: not (yet) so.
   * The card's act-by time still covers every case this leaves alone.
   */
  async function fixerRunEnded(d: typeof decisions.$inferSelect, ladder: Ladder, w: typeof wakes.$inferSelect, t: Date): Promise<string | null> {
    if (w.status !== "launched" && w.status !== "steered" && w.status !== "dropped") return null;
    if (ladder.planBy && ladder.planRung === "fixer") return null;
    // Read from the rule, not the card, so a card raised before the rule was marked is covered too.
    if (EXPECT_RULES[(d.context as { fault?: FaultContext }).fault?.kind as ExpectKind]?.settlesLater) return null;
    // A note put into a live run counts once the scheduler has marked it read there. One the run never read is queued again as a
    // new wake (scheduler.ts requeueUnreceivedSteeredWakes), whose run is found below: until then nobody has tried.
    if (w.status === "steered" && w.statusReason?.startsWith("delivered into run ")) return null;
    const readBy = w.status === "steered" ? /^read by run ([0-9a-f-]{36})$/i.exec(w.statusReason ?? "")?.[1] : undefined;
    const named = [w.runId, readBy].filter((x): x is string => !!x);
    // The newest of the run that got the wake and any run of the same agent on the same ticket since: a resumed or newer run
    // is still the fixer at work.
    const since = and(eq(runs.agentId, w.agentId), w.ticketId ? eq(runs.ticketId, w.ticketId) : isNull(runs.ticketId), gte(runs.startedAt, new Date(ladder.delivery!.at)));
    const [run] = await db
      .select({ id: runs.id, endedAt: runs.endedAt, outcome: runs.outcome })
      .from(runs)
      .where(and(named.length ? or(inArray(runs.id, named), since) : since, sql`(${runs.purpose} is null or ${runs.purpose} not in ('chat', 'reply'))`))
      .orderBy(desc(runs.startedAt))
      .limit(1);
    if (!run?.endedAt) return null;
    // The same work goes on in a wake that is already queued. On a ticket, any wake for this agent brings the fixer back to it
    // (as BOS-4495 counts work in hand). With no ticket only a resumed run or the note given again is the same work.
    const sameWork = w.ticketId ? eq(wakes.ticketId, w.ticketId) : and(isNull(wakes.ticketId), inArray(wakes.reason, ["resume", FAULT_REASON, UPDATE_FAULT_REASON]));
    const [next] = await db
      .select({ id: wakes.id })
      .from(wakes)
      .where(and(eq(wakes.agentId, w.agentId), sameWork, inArray(wakes.status, ["queued", "deferred"])))
      .limit(1);
    if (next) return null;
    if (CUT_OFF_OUTCOME.test(run.outcome ?? "") && t.getTime() - run.endedAt.getTime() < RESUME_GRACE_MS) return null;
    // Still the fault it was? A cause the rule itself explains (knownCause) is not one to climb for, and a card whose cause is
    // gone is closed here, not left to race the closer's own sweep.
    const rows = await db.select().from(expectations).where(and(eq(expectations.faultId, d.id), isNull(expectations.metAt)));
    const open: boolean[] = [];
    for (const stored of rows) {
      const row: ExpectRow = { ...stored, kind: stored.kind as ExpectKind };
      const rule = EXPECT_RULES[row.kind];
      if (!rule || (await rule.met(db, row, ruleCtx(t)))) continue;
      open.push(!(await rule.knownCause?.(db, row, ruleCtx(t))));
    }
    if (open.length && !open.includes(true)) return null;
    // The closer has the last word: a card may also stand on a cause with no deadline row (an update wait others joined).
    if (deps.closeIfOver ? await deps.closeIfOver(d) : rows.length && !open.length) return null;
    const [a] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, w.agentId));
    const ended = `${a?.name ?? "The fixer"}'s run ended at ${hhmm(run.endedAt)}`;
    const reply = await lastReplyOf(run.id);
    const tried = reply ? `${ended} with the fault still open. Its last reply: ${reply.length <= LAST_REPLY_MAX ? reply : `${reply.slice(0, LAST_REPLY_MAX - 1).trimEnd()}…`}` : `${ended} with the fault still open, and it left no reply.`;
    await db.update(decisions).set({ context: mergeContext({ triedFirst: tried }) }).where(and(eq(decisions.id, d.id), eq(decisions.status, "open")));
    return `${ended} and the fault is still open`;
  }

  /**
   * The receipt (design 3.2): a fault card's delivering wake must start. Held (deferred), dropped, still queued after
   * QUEUED_RECEIPT_MIN, or launched into a run that never started or ended on a usage/auth error: the card climbs now. So does
   * one whose fixer's run ended with the fault still open and no plan (BOS-3677, fixerRunEnded).
   *
   * BOS-4538: several undelivered fixer wakes for the same agent raise one grouped alert naming every ticket rather than
   * one CEO alert per ticket, and later undelivered wakes for that agent join the same open alert.
   */
  async function receipts(t: Date): Promise<number> {
    const open = await db
      .select()
      .from(decisions)
      .where(and(eq(decisions.status, "open"), FAULT_KINDS_SQL, sql`${decisions.context}->'ladder'->'delivery'->>'wakeId' is not null`))
      .orderBy(decisions.createdAt);
    let climbed = 0;
    type FixerUndelivered = {
      d: typeof decisions.$inferSelect;
      ladder: Ladder;
      why: string;
      agentId: string;
      ticketId: string | null;
    };
    const byAgent = new Map<string, FixerUndelivered[]>();
    for (const d of open) {
      const ladder = (d.context as { ladder: Ladder }).ladder;
      const del = ladder.delivery;
      if (!del || del.failed || ladder.parked || del.rung !== ladder.rung) continue;
      const [w] = await db.select().from(wakes).where(eq(wakes.id, del.wakeId));
      let why: string | null = null;
      let undelivered = false;
      // BOS-3363: a fault wake an update hold holds (scheduler.ts marks it queued with the hold's reason) starts after the
      // swap; that is not a failed delivery. Its clock restarts while it waits, so it gets its full QUEUED_RECEIPT_MIN once
      // the hold lifts. A hold that outlives its own end is reported by the update-wait-overdue fault, which passes.
      if (w && w.status === "queued" && UPDATE_HOLD_REASONS.includes(w.statusReason ?? "")) {
        await db.update(decisions).set({ context: mergeContext({ ladder: { ...ladder, delivery: { ...del, at: t.toISOString() } } }) }).where(and(eq(decisions.id, d.id), eq(decisions.status, "open")));
        continue;
      }
      if (!w) {
        why = "its wake is no longer on record";
        undelivered = true;
      } else if (w.status === "dropped" && w.statusReason !== SUPERSEDED) {
        why = `its wake was dropped (${w.statusReason ?? "no reason given"})`;
        undelivered = true;
      } else if (w.status === "deferred") {
        why = `its wake was held (${w.statusReason ?? "no reason given"})`;
        undelivered = true;
      }
      // Counted from the hand-over on the card (the ladder's clock), not the wake row's createdAt: a wake merged into an
      // older queued one would otherwise climb at once.
      else if (w.status === "queued" && t.getTime() - Date.parse(del.at) >= QUEUED_RECEIPT_MIN * 60_000) {
        // BOS-4536: a wake that waits only because its agent is in a live run on another ticket is queued, not lost (one
        // merge can free 25 tickets for one busy agent). Not a delivery fault while that run is alive, until the real limit.
        const waited = t.getTime() - Date.parse(del.at);
        const [live] = waited < QUEUED_BEHIND_RUN_MAX_MIN * 60_000
          ? await db.select({ id: runs.id }).from(runs).where(and(eq(runs.agentId, w.agentId), isNull(runs.endedAt))).limit(1)
          : [];
        if (!live) {
          why = `its wake did not start within ${waited >= QUEUED_BEHIND_RUN_MAX_MIN * 60_000 ? QUEUED_BEHIND_RUN_MAX_MIN : QUEUED_RECEIPT_MIN} minutes`;
          undelivered = true;
        }
      } else if (w.status === "launched" && w.runId) {
        const [r] = await db.select({ endedAt: runs.endedAt, outcome: runs.outcome }).from(runs).where(eq(runs.id, w.runId));
        if (r?.endedAt && (START_FAILED_OUTCOME.test(r.outcome ?? "") || USAGE_OR_AUTH_OUTCOME.test(r.outcome ?? ""))) why = `its run did not get going (${r.outcome})`;
      }
      if (!why) {
        const ended = w && ladder.rung === "fixer" ? await fixerRunEnded(d, ladder, w, t) : null;
        if (ended && (await deps.alerts.climbNow(d.id, ended))) climbed++;
        continue;
      }
      const agentId = w?.agentId ?? ladder.fixerAgentId ?? d.forAgentId ?? null;
      if (undelivered && ladder.rung === "fixer" && agentId) {
        const key = `${d.companyId}:${agentId}`;
        const list = byAgent.get(key) ?? [];
        list.push({ d, ladder, why, agentId, ticketId: ladder.ticketId ?? w?.ticketId ?? null });
        byAgent.set(key, list);
        continue;
      }
      const label = actsNext({ open: true, rung: ladder.rung }, t).label;
      if (await deps.alerts.climbNow(d.id, `not delivered to ${label}: ${why}`)) climbed++;
    }

    const withdrawFolded = async (cards: Array<typeof decisions.$inferSelect>, intoId: string) => {
      for (const c of cards) {
        // Keep expectations, review holds and ticket waits pointing at the live grouped card instead of the withdrawn duplicate.
        await db.update(expectations).set({ faultId: intoId }).where(eq(expectations.faultId, c.id));
        const holdRows = await db.select({ id: reviewHoldWaits.id, holdId: reviewHoldWaits.holdId }).from(reviewHoldWaits).where(eq(reviewHoldWaits.blockerDecisionId, c.id));
        for (const hr of holdRows) {
          const [dup] = await db.select({ id: reviewHoldWaits.id }).from(reviewHoldWaits).where(and(eq(reviewHoldWaits.holdId, hr.holdId), eq(reviewHoldWaits.blockerDecisionId, intoId))).limit(1);
          if (dup) await db.delete(reviewHoldWaits).where(eq(reviewHoldWaits.id, hr.id));
          else await db.update(reviewHoldWaits).set({ blockerDecisionId: intoId }).where(eq(reviewHoldWaits.id, hr.id));
        }
        const depRows = await db.select({ id: ticketDependencies.id, blockedTicketId: ticketDependencies.blockedTicketId }).from(ticketDependencies).where(eq(ticketDependencies.blockerDecisionId, c.id));
        for (const dr of depRows) {
          const [dup] = await db.select({ id: ticketDependencies.id }).from(ticketDependencies).where(and(eq(ticketDependencies.blockedTicketId, dr.blockedTicketId), eq(ticketDependencies.blockerDecisionId, intoId))).limit(1);
          if (dup) await db.delete(ticketDependencies).where(eq(ticketDependencies.id, dr.id));
          else await db.update(ticketDependencies).set({ blockerDecisionId: intoId }).where(eq(ticketDependencies.id, dr.id));
        }
        await db
          .update(decisions)
          .set({
            status: "withdrawn",
            answeredAt: t,
            dedupeKey: null,
            context: mergeContext({ withdrawn: { by: "system", note: `grouped into undelivered-wakes alert ${intoId}`, at: t.toISOString() } }),
          })
          .where(and(eq(decisions.id, c.id), eq(decisions.status, "open")));
      }
    };

    const memberFromCard = async (
      card: typeof decisions.$inferSelect,
      ticketId: string | null,
      why: string,
    ): Promise<UndeliveredMember> => {
      const ctx = card.context as { fault?: FaultContext; decisionsKind?: string };
      const { label, shortLabel } = await undeliveredTicketLabel(db, ticketId, card.question);
      return {
        cardId: card.id,
        key: ctx.fault?.key ?? `card:${card.id}`,
        kind: ctx.fault?.kind ?? "blocker-done-not-moved",
        ticketId,
        label,
        shortLabel,
        why,
        question: card.question,
        clearWhen: clearWhenOf(card.context),
        ...(ctx.decisionsKind === "alert:fault_owner" ? { ownerLevel: true } : {}),
        ...(ctx.fault?.expectationId ? { expectationId: ctx.fault.expectationId } : {}),
        createdAt: card.createdAt.toISOString(),
      };
    };

    const membersFromCard = async (
      card: typeof decisions.$inferSelect,
      ticketId: string | null,
      why: string,
    ): Promise<UndeliveredMember[]> => {
      const ctx = card.context as { undeliveredWakes?: UndeliveredGroup };
      if (ctx.undeliveredWakes?.grouped && Array.isArray(ctx.undeliveredWakes.members) && ctx.undeliveredWakes.members.length) {
        return ctx.undeliveredWakes.members;
      }
      return membersPerTicket(card, await memberFromCard(card, ticketId, why));
    };

    /**
     * BOS-4495 puts the tickets one blocker released on one card, delivered by one wake. In a group each of those still-stuck
     * tickets is its own member (own label, key and closer), so the alert names them all and each drops off by itself.
     * Any other card is the one member `base`.
     */
    const membersPerTicket = async (card: typeof decisions.$inferSelect, base: UndeliveredMember): Promise<UndeliveredMember[]> => {
      if (base.kind !== "blocker-done-not-moved") return [base];
      const rule = EXPECT_RULES["blocker-done-not-moved"];
      const rows = await db
        .select()
        .from(expectations)
        .where(and(eq(expectations.faultId, card.id), eq(expectations.kind, "blocker-done-not-moved"), isNull(expectations.metAt)))
        .orderBy(expectations.dueAt, expectations.id);
      const members: UndeliveredMember[] = [];
      const seen = new Set<string>();
      for (const stored of rows) {
        const row: ExpectRow = { ...stored, kind: "blocker-done-not-moved" };
        if (seen.has(row.subject) || (await rule.met(db, row, ruleCtx(t)))) continue;
        seen.add(row.subject);
        const question = await rule.words(db, row, t);
        members.push({ ...base, key: rule.faultKey(row), ticketId: row.subject, ...(await undeliveredTicketLabel(db, row.subject, question)), question, clearWhen: [rule.clearWhen(row)], expectationId: stored.id });
      }
      return members.length ? members : [base];
    };
    /** A card's evidence so far: a joined card (BOS-4495) already lists one item per ticket. */
    const itemsOf = (card: typeof decisions.$inferSelect): Array<{ question: string; at: string }> => {
      const items = (card.context as { items?: Array<{ question: string; at: string }> }).items;
      return Array.isArray(items) && items.length ? items : [{ question: card.question, at: card.createdAt.toISOString() }];
    };

    /**
     * The dedupe key for an agent's group card: `base`, unless another open card holds it (the agent's older group already
     * with the owner, or its other group with the CEO), then `base:2`, `base:3`... A card that already holds one keeps it.
     */
    const freeGroupKey = async (base: string, cardId: string, own: string | null): Promise<string> => {
      if (own && (own === base || own.startsWith(`${base}:`))) return own;
      for (let n = 1; n <= 20; n++) {
        const k = n === 1 ? base : `${base}:${n}`;
        const [held] = await db
          .select({ id: decisions.id })
          .from(decisions)
          .where(and(eq(decisions.dedupeKey, k), eq(decisions.status, "open"), ne(decisions.id, cardId)))
          .limit(1);
        if (held) continue;
        await db.update(decisions).set({ dedupeKey: null }).where(and(eq(decisions.dedupeKey, k), ne(decisions.status, "open")));
        return k;
      }
      return `${base}:${cardId}`;
    };
    const isOwnerLevel = (card: typeof decisions.$inferSelect) => (card.context as { decisionsKind?: string }).decisionsKind === "alert:fault_owner";

    for (const agentBatch of byAgent.values()) {
      const companyId = agentBatch[0]!.d.companyId;
      const agentId = agentBatch[0]!.agentId;
      const [agent] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId));
      const agentName = agent?.name ?? "an agent";
      const faultKey = `undelivered-wakes:${agentId}`;
      const groupKey = `fault:${companyId}:${faultKey}`;
      // Match an open undelivered-wakes card already past the fixer rung, OR a half-grouped card still on the fixer rung
      // (e.g. if the server restarted or climbNow threw after grouping the lead card and before climbing/withdrawing the rest).
      // Review round 3 (A): never a card already with the owner. A wake joining it would never reach the CEO, so it starts
      // (or joins) a group still with the CEO instead.
      const candidates = await db
        .select()
        .from(decisions)
        .where(
          and(
            eq(decisions.companyId, companyId),
            eq(decisions.status, "open"),
            FAULT_KINDS_SQL,
            or(sql`${decisions.context}->'undeliveredWakes'->>'agentId' = ${agentId}`, eq(decisions.dedupeKey, groupKey)),
            or(
              sql`${decisions.context}->'ladder'->>'rung' <> 'fixer'`,
              sql`coalesce(${decisions.context}->'undeliveredWakes'->>'grouped', '') = 'true'`,
              eq(decisions.dedupeKey, groupKey),
            ),
            sql`coalesce(${decisions.context}->'ladder'->>'rung', '') <> 'owner'`,
          ),
        )
        .orderBy(decisions.createdAt);

      // Route each undelivered wake to the group it joins. A half-grouped card on the fixer rung takes any (it climbs to the
      // CEO now with a fresh window). A group with the CEO takes only wakes of its own level. Review round 3 (B): an urgent
      // wake joining a non-urgent group with the CEO would make it urgent with the CEO's window already used up, so the next
      // sweep sent it to the owner before the CEO had it. It joins an urgent group, or climbs on its own card to the CEO.
      const targets = new Map<string, { card: typeof decisions.$inferSelect; items: FixerUndelivered[] }>();
      const batch: FixerUndelivered[] = [];
      for (const b of agentBatch) {
        const rungOf = (c: typeof decisions.$inferSelect) => (c.context as { ladder?: Ladder }).ladder?.rung;
        const target =
          candidates.find((c) => c.id === b.d.id) ??
          candidates.find((c) => rungOf(c) === "fixer") ??
          candidates.find((c) => isOwnerLevel(c) === isOwnerLevel(b.d));
        if (!target) {
          batch.push(b);
          continue;
        }
        const entry = targets.get(target.id) ?? { card: target, items: [] };
        entry.items.push(b);
        targets.set(target.id, entry);
      }

      for (const { card: existing, items } of targets.values()) {
        const existingCtx = existing.context as {
          undeliveredWakes?: UndeliveredGroup;
          items?: Array<{ question: string; at: string }>;
          fault?: FaultContext;
          ladder: Ladder;
          decisionsKind?: string;
        };
        const toFold = items.filter((b) => b.d.id !== existing.id);
        const stored = existingCtx.undeliveredWakes;
        // A card that climbed on its own is read again: a ticket of the same release may have joined it since (BOS-4495).
        const prevMembers: UndeliveredMember[] = stored?.grouped && stored.members.length
          ? stored.members
          : await membersPerTicket(existing, stored?.members?.[0] ?? (await memberFromCard(existing, existingCtx.ladder.ticketId ?? null, existingCtx.ladder.hops.at(-1)?.why ?? "its wake did not start")));
        // By key, not by card: a joined card's tickets share one card id.
        const seenKeys = new Set(prevMembers.map((x) => x.key));
        const addedEntries: UndeliveredMember[] = [];
        const addedItems: Array<{ question: string; at: string }> = [];
        for (const item of toFold) {
          const itemMembers = await membersFromCard(item.d, item.ticketId, item.why);
          let itemAdded = false;
          for (const e of itemMembers) {
            if (seenKeys.has(e.key)) continue;
            seenKeys.add(e.key);
            addedEntries.push(e);
            itemAdded = true;
          }
          if (itemAdded) addedItems.push(...itemsOf(item.d));
        }
        const nextMembers = [...prevMembers, ...addedEntries];
        const nextGroup: UndeliveredGroup = {
          agentId,
          agentName: existingCtx.undeliveredWakes?.agentName ?? agentName,
          grouped: true,
          members: nextMembers,
        };
        const nextItems = [...itemsOf(existing), ...addedItems];
        const anyOwner = nextMembers.some((m) => m.ownerLevel);
        // Only on the fixer rung: the climb to the CEO that follows gives the CEO a fresh window (B).
        const upgradeOwner = existingCtx.decisionsKind !== "alert:fault_owner" && anyOwner && existingCtx.ladder.rung === "fixer";
        const dedupeKey = await freeGroupKey(groupKey, existing.id, existing.dedupeKey);
        const updated = await db
          .update(decisions)
          .set({
            question: groupedUndeliveredQuestion(nextGroup),
            dedupeKey,
            context: mergeContext({
              undeliveredWakes: nextGroup,
              items: nextItems,
              clearWhen: [{ kind: "undeliveredGroupCleared" }] satisfies ClearWhen[],
              fault: { kind: (nextMembers[0]?.kind ?? existingCtx.fault?.kind ?? "blocker-done-not-moved") as FaultContext["kind"], key: faultKey },
              ladder: { ...existingCtx.ladder, ticketId: null, groupBy: dedupeKey, ...(upgradeOwner ? { kind: "fault_owner" as const, topRung: "owner" as const } : {}) },
              ...(upgradeOwner ? { decisionsKind: "alert:fault_owner" } : {}),
              ...(addedItems.length ? { lastAppendedAt: t.toISOString() } : {}),
            }),
          })
          .where(and(eq(decisions.id, existing.id), eq(decisions.status, "open")))
          .returning({ id: decisions.id });
        if (updated.length) {
          if (existingCtx.ladder.rung === "fixer") {
            const label = actsNext({ open: true, rung: existingCtx.ladder.rung }, t).label;
            const reasons = [...new Set(nextMembers.map((e) => e.why))];
            const climbWhy = `not delivered to ${label}: ${undeliveredCount(nextMembers)} (${reasons.length === 1 ? reasons[0] : "undelivered"})`;
            if (await deps.alerts.climbNow(existing.id, climbWhy)) {
              await withdrawFolded(toFold.map((b) => b.d), existing.id);
              climbed++;
            }
          } else {
            await withdrawFolded(toFold.map((b) => b.d), existing.id);
          }
        } else {
          // The group closed meanwhile: its wakes are handled below as if no group were open.
          batch.push(...toFold);
        }
      }
      if (!batch.length) continue;

      const entries: UndeliveredMember[] = [];
      for (const item of batch) {
        entries.push(...(await membersFromCard(item.d, item.ticketId, item.why)));
      }

      // One wake for one ticket climbs as it is. One wake for several tickets (BOS-4495) is grouped below, since the card's own
      // text names only the last ticket that joined it.
      if (batch.length === 1 && entries.length === 1) {
        const single = batch[0]!;
        await db
          .update(decisions)
          .set({ context: mergeContext({ undeliveredWakes: { agentId, agentName, grouped: false, members: entries } satisfies UndeliveredGroup }) })
          .where(and(eq(decisions.id, single.d.id), eq(decisions.status, "open")));
        const label = actsNext({ open: true, rung: single.ladder.rung }, t).label;
        if (await deps.alerts.climbNow(single.d.id, `not delivered to ${label}: ${single.why}`)) climbed++;
        continue;
      }

      const [lead, ...rest] = batch;
      const seenKeys = new Set<string>();
      const uniqueMembers: UndeliveredMember[] = [];
      for (const e of entries) {
        if (seenKeys.has(e.key)) continue;
        seenKeys.add(e.key);
        uniqueMembers.push(e);
      }
      const group: UndeliveredGroup = { agentId, agentName, grouped: true, members: uniqueMembers };
      const anyOwner = uniqueMembers.some((m) => m.ownerLevel);
      const dedupeKey = await freeGroupKey(groupKey, lead!.d.id, lead!.d.dedupeKey);
      const updated = await db
        .update(decisions)
        .set({
          question: groupedUndeliveredQuestion(group),
          dedupeKey,
          context: mergeContext({
            undeliveredWakes: group,
            items: batch.flatMap((b) => itemsOf(b.d)),
            clearWhen: [{ kind: "undeliveredGroupCleared" }] satisfies ClearWhen[],
            fault: { kind: (uniqueMembers[0]?.kind ?? "blocker-done-not-moved") as FaultContext["kind"], key: faultKey },
            ladder: { ...lead!.ladder, ticketId: null, groupBy: dedupeKey, ...(anyOwner ? { kind: "fault_owner" as const, topRung: "owner" as const } : {}) },
            ...(anyOwner ? { decisionsKind: "alert:fault_owner" } : {}),
          }),
        })
        .where(and(eq(decisions.id, lead!.d.id), eq(decisions.status, "open")))
        .returning({ id: decisions.id });
      const label = actsNext({ open: true, rung: lead!.ladder.rung }, t).label;
      const reasons = [...new Set(uniqueMembers.map((e) => e.why))];
      const climbWhy = `not delivered to ${label}: ${undeliveredCount(uniqueMembers)} (${reasons.length === 1 ? reasons[0] : "undelivered"})`;
      if (updated.length && (await deps.alerts.climbNow(lead!.d.id, climbWhy))) {
        await withdrawFolded(rest.map((r) => r.d), lead!.d.id);
        climbed++;
      }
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
      const ctx = d.context as { fault?: FaultContext; undeliveredWakes?: UndeliveredGroup };
      const f = ctx.fault;
      if (!f) continue;
      await db.update(decisions).set({ context: mergeContext({ fault: { ...f, tallied: true } }) }).where(eq(decisions.id, d.id));
      if (ctx.undeliveredWakes?.grouped && ctx.undeliveredWakes.members.length) {
        for (const m of ctx.undeliveredWakes.members) {
          await tally(db, d.companyId, m.kind, d.answeredAt ?? now(), { closedNotFault: 1 });
        }
      } else {
        await tally(db, d.companyId, f.kind, d.answeredAt ?? now(), { closedNotFault: 1 });
      }
    }
  }

  /** The open fault card holding this key, if any (standalone dedupeKey or grouped undelivered-wakes member). */
  async function openFault(companyId: string, key: string): Promise<{ id: string } | null> {
    const [d] = await db
      .select({ id: decisions.id })
      .from(decisions)
      .where(
        and(
          eq(decisions.companyId, companyId),
          eq(decisions.status, "open"),
          or(eq(decisions.dedupeKey, `fault:${companyId}:${key}`), and(FAULT_KINDS_SQL, faultHasKey(decisions.context, key))),
        ),
      )
      .limit(1);
    return d ?? null;
  }

  /** Rewords an open fault card when its reason changes (BOS-4225), keeping its rung and history. */
  async function rewordOpenFault(companyId: string, key: string, evidence: string): Promise<void> {
    const open = await openFault(companyId, key);
    if (!open) return;
    const [d] = await db.select({ context: decisions.context }).from(decisions).where(eq(decisions.id, open.id));
    if (!d) return;
    const ctx = d.context as { items?: Array<{ question: string; at: string }>; cause?: Record<string, unknown> };
    const items = [...(ctx.items ?? []), { question: evidence, at: now().toISOString() }];
    await db
      .update(decisions)
      .set({
        question: evidence,
        context: mergeContext({
          items,
          lastAppendedAt: now().toISOString(),
          ...(ctx.cause ? { cause: { ...ctx.cause, faultWords: evidence } } : {}),
        }),
      })
      .where(and(eq(decisions.id, open.id), eq(decisions.status, "open")));
  }

  /**
   * BOS-3247: raises an event kind (the merge line's, which have no deadline row) with the rule's fixer, owner test, key and
   * closer. One card per key: a second find adds evidence and a count, wakes nobody, and does not count toward the hourly cap.
   * `once` is for a condition that stands (a stall, an idle slot, a growing queue): while its card is open nothing is added,
   * so a pass every minute does not pile up "found 60 times". Tallied the same way as a deadline kind.
   */
  async function found(kind: LineKind, f: { companyId: string; subject: string; ref: Record<string, unknown>; ticketId?: string | null; once?: boolean }): Promise<{ id: string } | null> {
    const t = now();
    const rule = EXPECT_RULES[kind];
    const row: ExpectRow = { id: null, companyId: f.companyId, kind, subject: f.subject, subjectRef: f.ref, startedAt: t, dueAt: t };
    const key = rule.faultKey(row);
    const open = await openFault(f.companyId, key);
    if (open && f.once) return open;
    if (!open && (await capped(f.companyId, t))) {
      await tally(db, f.companyId, kind, t, { checked: 1, found: 1 });
      return null;
    }
    const toOwner = f.ref.toOwner === true;
    const projectId = typeof f.ref.projectId === "string" && f.ref.projectId ? f.ref.projectId : undefined;
    const category = typeof f.ref.category === "string" && f.ref.category ? f.ref.category : undefined;
    const card = await raiseFault({ companyId: f.companyId, kind, key, ticketId: f.ticketId ?? (await rule.ticketOf?.(db, row)) ?? null, evidence: await rule.words(db, row), fixerAgentId: await rule.fixer(db, row), blocksOwner: await rule.blocksOwner(db, row, t, ruleCtx(t)), clearWhen: rule.clearWhen(row), ...(toOwner ? { toOwner: true } : {}), ...(projectId ? { projectId } : {}), ...(category ? { category } : {}) });
    await tally(db, f.companyId, kind, t, { checked: 1, found: 1, raised: !open && card ? 1 : 0 });
    return card ?? open;
  }

  /**
   * BOS-3345: a detector that keeps its own code raises its card through the ledger (review-holds.ts, idle-slots-alert.ts):
   * one fault card per key, the key's second find folds into it, and the find is counted in detector_tallies. The CEO is the
   * fixer (no agent is named), so the card goes to the CEO, or to the owner when the detector says so. The detector has
   * already judged the fault and holds its own cap (a claimed step, a clock), so the hourly cap does not apply.
   */
  async function raiseDetected(f: DetectedFault): Promise<{ id: string } | null> {
    const card = await raiseFault({ ...f, fixerAgentId: null, blocksOwner: false });
    await tally(db, f.companyId, f.kind, now(), { checked: 1, found: 1, raised: card ? 1 : 0 });
    return card;
  }

  return {
    raiseFault,
    found,
    /** The open fault card for a key, for the code that holds a ticket on it (check-failure-key.ts). */
    openFault,
    raiseDetected,

    /**
     * One pass, every minute on the leader (main.ts). Stored rows only, so a restart or a takeover picks up exactly where
     * the last pass was. Order: reconcile the starts (blockers, then the merge line's), check what is due, the update waits,
     * then the receipts.
     */
    async pass(): Promise<{ started: number; checked: number; raised: number; climbed: number }> {
      const t = now();
      let started =
        (await startForBlockers(db, { finishedSince: new Date(t.getTime() - 24 * 3_600_000) })) +
        (await startForRegularJobs(db, { since: new Date(t.getTime() - 24 * 3_600_000) }));
      // BOS-3248: the hand-over kinds' starts, from stored rows (a state move, a review ask, an owner answer, a date).
      // BOS-3249: the readback starts (a receipt move in the last day); the feature reconcile writes its own rows.
      for (const s of [
        ...(await startHandoverKinds(db, t)),
        ...(await startRunKinds(db, t, { freeSlots: deps.freeSlots, waits })),
        ...(await startReadbackKinds(db, t, submitReply)),
        ...(await startSupplyKinds(db, t)),
        // BOS-3450: one deadline per open "wake me when X" wait.
        ...(await startEventWaitKinds(db)),
      ]) {
        await startExpectation(db, s);
        started++;
      }
      started += await startForFeatures(db, { finishedSince: new Date(t.getTime() - 24 * 3_600_000) }).catch(() => 0);
      let lineRaised = 0;
      try {
        const line = await lineReconcile(
          db,
          t,
          {
            start: (e) => startExpectation(db, e),
            found: (kind, f) => found(kind, { ...f, once: true }),
            tally: (companyId, kind, add) => tally(db, companyId, kind, t, add),
            waits,
          },
          deps,
        );
        started += line.started;
        lineRaised = line.raised;
      } catch (err) {
        // One failing reader must not stop the deadlines already due (the blocker kind's included); the sweep guard counts it.
        console.warn(`stuck ledger: merge queue reconcile failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      // The update waits first: a wake held by an update hold joins that wait's fault (wake-held-long joinKey), which has to be open by then.
      const waitFaults = await overdueWaits(t);
      const due = await dueRows(t);
      // The daily pile trend (design 4G): one fault a day per pile up over 30% on a week ago.
      const trendFaults = await trendUp(db, t, {
        raise: (f) => raiseFault(f),
        alreadyRaisedToday: async (companyId, key, since) => {
          // A card that stayed open across midnight UTC folds via alertLadder.append (which updates context.lastAppendedAt,
          // not createdAt), so check both to avoid re-folding on every minute's pass for the rest of the day.
          const [seen] = await db
            .select({ id: decisions.id })
            .from(decisions)
            .where(
              and(
                eq(decisions.companyId, companyId),
                FAULT_KINDS_SQL,
                faultHasKey(decisions.context, key),
                or(gte(decisions.createdAt, since), sql`coalesce(${decisions.context}->>'lastAppendedAt', '') >= ${since.toISOString()}`),
              ),
            )
            .limit(1);
          return !!seen;
        },
        openFault,
        capped,
        tally: (companyId, kind, at, add) => tally(db, companyId, kind, at, add),
      }).catch(() => 0);
      // BOS-3392: once a day, each Claude account's booked use against its own quota reading (one CEO fault per account).
      // BOS-3545: and every other source whose provider publishes a figure, read through deps.fundingReading.
      const fundingFaults = await fundingFigureMismatch(db, t, { home: deps.homeCompany, raise: (f) => raiseFault(f), openFault, capped, tally: (companyId, kind, at, add) => tally(db, companyId, kind, at, add), reading: deps.fundingReading }).catch((e) => (deps.log?.(`funding-figure check failed: ${e instanceof Error ? e.message : String(e)}`), 0));
      // BOS-3548: a Boss Man folder that stayed over its ceiling for 24 hours, or grew 7 days in a row with none (stored readings only).
      const folderFaults = await folderCeilingFaults(db, t, { home: deps.homeCompany, raise: (f) => raiseFault(f), openFault, capped, tally: (companyId, kind, at, add) => tally(db, companyId, kind, at, add) }).catch((e) => (deps.log?.(`folder-ceiling check failed: ${e instanceof Error ? e.message : String(e)}`), 0));
      // BOS-4225: the daily install test's stored newest result (dailyInstallWatch): over 36 hours old, failed, or never tested after the workflow was seen.
      const dailyInstallRaised = deps.dailyInstallWatch
        ? await dailyInstallFaults(db, t, { dailyInstallWatch: deps.dailyInstallWatch, raise: (f) => raiseFault(f), openFault, reword: rewordOpenFault, capped, tally: (companyId, kind, at, add) => tally(db, companyId, kind, at, add) }).catch((e) => (deps.log?.(`daily-install check failed: ${e instanceof Error ? e.message : String(e)}`), 0))
        : 0;
      const climbed = await receipts(t);
      await notFaults();
      return { started, checked: due.checked, raised: due.raised + waitFaults + trendFaults + fundingFaults + folderFaults + dailyInstallRaised + lineRaised, climbed };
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
  const next: Ladder = { ...ladder, since: p.now.toISOString(), minutes: Math.ceil(ms / 60_000), planBy: p.by.toISOString(), planRung: ladder.rung };
  await db.update(decisions).set({ context: mergeContext({ ladder: next, items }) }).where(and(eq(decisions.id, d.id), eq(decisions.status, "open")));
  return null;
}

/** server_status "faults": each open fault (key, fixer, rung, since, count, next climb) and 7 days of tallies per kind. */
export async function ledgerStatus(db: Db, companyId: string, at: Date) {
  const open = await db.select().from(decisions).where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), FAULT_KINDS_SQL)).orderBy(desc(decisions.createdAt)).limit(50);
  const names = new Map((await db.select({ id: agents.id, name: agents.name }).from(agents).where(eq(agents.companyId, companyId))).map((a) => [a.id, a.name]));
  const faults = open.map((d) => {
    const ctx = d.context as { ladder: Ladder; fault: FaultContext; items?: unknown[]; undeliveredWakes?: UndeliveredGroup };
    const l = ctx.ladder;
    // BOS-3447: who acts next, and the plan time only while that holder's plan stands (a climbed card shows no old plan).
    const acts = actsNext({ open: true, rung: l.rung, forAgentName: d.forAgentId ? (names.get(d.forAgentId) ?? null) : null, planBy: l.planBy, planRung: l.planRung, since: l.since, minutes: l.minutes }, at);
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
      ...(ctx.undeliveredWakes?.grouped ? { members: ctx.undeliveredWakes.members.map((m) => ({ key: m.key, kind: m.kind, ticketId: m.ticketId, label: m.label })) } : {}),
      fixer: l.fixerAgentId ? (names.get(l.fixerAgentId) ?? "an agent no longer on the team") : "the CEO",
      rung: l.rung,
      since: d.createdAt.toISOString(),
      count: ctx.items?.length ?? 1,
      actsNext: acts.label,
      planBy: acts.planBy,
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
