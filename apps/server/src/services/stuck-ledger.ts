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
import { actsNext, parkedOnPurpose } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, companies, decisions, detectorTallies, expectations, jobHeartbeats, runs, settings, ticketDependencies, tickets, wakes } from "../db/schema.js";
import { mergeContext } from "./decision-context.js";
import { openBlockers, ticketBlockerFinished } from "./ticket-links.js";
import { activeWaits, blocksClass, trackUpdateHoldFloor, type ActiveWait } from "./update-waits.js";
import { NOT_A_FAULT } from "./alert-kinds.js";
import { HOLD_REASON, WRAPUP_HOLD_REASON } from "./maintenance.js";
import { submitReply } from "./host-fact-gate.js";
import { softHold } from "./deploy-wait-hold.js";

/** The reasons the scheduler writes on a wake an update or wrap-up hold keeps queued (maintenance.ts holdReasonFor). */
const UPDATE_HOLD_REASONS: readonly string[] = [HOLD_REASON, WRAPUP_HOLD_REASON];
import type { ClearWhen } from "./alert-clearing.js";
import { GOT_IT, USAGE_OR_AUTH_OUTCOME, type AlertInput, type alertLadder, type Ladder, type Rung } from "./alert-ladder.js";
import { infraEngineer } from "./stuck-fixers.js";
import { LINE_KINDS, LINE_RULES, type LineKind } from "./stuck-line-rules.js";
import { lineReconcile, type LineDeps } from "./stuck-line-reconcile.js";
import { HANDOVER_KINDS, HANDOVER_RULES, startHandoverKinds, type HandoverKind } from "./stuck-ledger-handover.js";
import { RUN_KINDS, RUN_RULES, startRunKinds, type RunKind } from "./stuck-ledger-runs.js";
import { DETECTOR_ACT_BY_MIN, type DetectedFault, type DetectorKind } from "./stuck-ledger-detectors.js";
import { READBACK_KINDS, READBACK_RULES, readbackStart, startForFeatures, startReadbackKinds, trendUp, trendUpReason, type ReadbackKind } from "./stuck-ledger-readback.js";
import { JOB_LABELS, type JobHeartbeats, type JobWatch } from "./job-heartbeats.js";
import { ADAPTER_KINDS, type AdapterDetector, type AdapterKind, type Candidate } from "./ledger-types.js";
import { startUpdateCardExpectations, updateEndMetReason } from "./update-cards.js";
import { findReleaseManager } from "./release-log.js";
import { FUNDING_KINDS, FUNDING_RULES, fundingFigureMismatch, type FundingKind } from "./stuck-ledger-funding.js";
import { FOLDER_KINDS, FOLDER_RULES, folderCeilingFaults, type FolderKind } from "./stuck-ledger-folders.js";
import { EVENT_WAIT_KINDS, EVENT_WAIT_RULES, startEventWaitKinds, type EventWaitKind } from "./stuck-ledger-event-waits.js";
import { SUPPLY_KINDS, SUPPLY_RULES, startSupplyKinds, type SupplyKind } from "./stuck-ledger-supply.js";

/** A detector that keeps its own code but raises through the ledger's one writer (design 3.2, BOS-3249). */
export type DetectorFaultKind = "cost_out_of_band" | "unpriced_model" | "spend_reconcile" | "host_warning" | "daily_backup_stale";
/** The longest a readback wait may be: the agent's date, at most 3 days (the standing rule "Outside services"). */
export const READBACK_MAX_MS = 3 * 86_400_000;

// BOS-3248: the hand-over kinds (stuck-ledger-handover.ts) and the run kinds are listed in their own files; BOS-3249 adds the readback ones (stuck-ledger-readback.ts), BOS-3392 the funding one, BOS-3548 the folder one, BOS-3247 the merge line's (stuck-line-rules.ts), BOS-3430 the supply one (stuck-ledger-supply.ts), BOS-3450 the event-wait one (stuck-ledger-event-waits.ts).
export type ExpectKind =
  | "blocker-done-not-moved"
  | "update-wait-overdue"
  | "regular-job-not-started"
  // BOS-3246 (class D and the update faults of design section 10):
  | "job-overdue"
  | "schedule-missed"
  | "skipped-streak"
  | "push-loopback"
  | "worker-not-connected"
  | "update-cancelled-unattended"
  | "card-closed-not-live"
  | HandoverKind
  | RunKind
  | ReadbackKind
  | FundingKind
  | FolderKind
  | LineKind
  | SupplyKind
  | EventWaitKind;
export const EXPECT_KINDS: ExpectKind[] = ["blocker-done-not-moved", "update-wait-overdue", "regular-job-not-started", "job-overdue", "schedule-missed", "skipped-streak", "push-loopback", "worker-not-connected", "update-cancelled-unattended", "card-closed-not-live", ...HANDOVER_KINDS, ...RUN_KINDS, ...READBACK_KINDS, ...FUNDING_KINDS, ...FOLDER_KINDS, ...LINE_KINDS, ...SUPPLY_KINDS, ...EVENT_WAIT_KINDS];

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
/**
 * What a rule may read besides the database: the clock and the live update waits (with the landing facts app.ts adds), and
 * (BOS-3246) the live facts only the running server knows: its own commit, the heartbeat service and each adapter's
 * detector. All optional: a rule asked without them (a guard test, a bare closer) reports its wait as "not checked here",
 * which closes nothing wrongly and raises nothing.
 */
export type RuleCtx = {
  now: Date;
  waits: () => Promise<ActiveWait[]>;
  liveCommit?: () => string | null;
  jobs?: JobHeartbeats;
  adapters?: Partial<Record<AdapterKind, AdapterDetector>>;
  /** BOS-3248: free run slots in a company (the scheduler's own count), for the free-capacity kinds. Absent: no slot is known to be free. */
  freeSlots?: (companyId: string) => Promise<number>;
  /** BOS-3248: Boss Man's own wake of an agent (the scheduler's notify), for the kinds where Boss Man starts the work itself. */
  wake?: (agentId: string, input: { reason: string; ticketId: string | null; note: string; priority?: number }) => Promise<{ outcome: string; statusReason: string | null }>;
  /** BOS-3247: for the merge line's kinds, whether owner-signed-off work has been held over 2 hours (app.ts reads the sign-off facts; absent: false). */
  ownerHeld?: (companyId: string, projectId: string | null) => Promise<boolean>;
};
/** BOS-3248: what Boss Man's own step at a deadline came to: done (a grace period follows), or refused with the reason. */
export type ActResult = { ok: true; did: string } | { ok: false; refusal: string };

const NOT_CHECKED = "this check is not running here";
const asRef = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown, fallback = "") => (typeof v === "string" ? v : fallback);
const short7 = (c: unknown) => (typeof c === "string" && c ? c.slice(0, 8) : "an unknown commit");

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
};

type BlockerRef = { blockerTicketId: string; event: "merged" | "done" };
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
  // Design 6, the adapter: an update wait (DR-072, update-waits.ts) still on past its own end (BOS-3714: not its expected time). Read from activeWaits() each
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
      return `The ${ref.forUpdate === "none" ? "" : `${ref.forUpdate} `}update has waited since ${hhmm(row.startedAt)} for ${ref.waitingOn}; it should have gone ahead or ended by itself by ${hhmm(row.dueAt)}.`;
    },
    clearWhen: (row) => ({ kind: "updateWaitGone", waitKind: (row.subjectRef as WaitRef).waitKind, since: (row.subjectRef as WaitRef).since }),
  },

  // ---- BOS-3246: class D (background jobs) and the update faults of design section 10 ----

  // D1: a background job's last good pass is older than its deadline (job-heartbeats.ts). Raised by the watcher's own 30 s timer, not by a sweep.
  "job-overdue": {
    dueAfterMin: 0,
    actByMin: 30,
    source: "adapter",
    async met(_db, row, ctx) {
      const ref = asRef(row.subjectRef);
      if (!ctx.jobs) return NOT_CHECKED;
      const name = str(ref.name);
      if (!name) return "no job is named on that fault";
      const late = await ctx.jobs.overdue([{ name, intervalMs: Number(ref.intervalMs) || 60_000, ...(Number(ref.dueMs) ? { dueMs: Number(ref.dueMs) } : {}) }], ctx.now);
      return late.length ? null : "that job has had a good pass again";
    },
    async fixer(db, row) {
      return (await infraEngineer(db, row.companyId))?.id ?? null;
    },
    blocksOwner: async () => false,
    faultKey: (row) => `job:${str(asRef(row.subjectRef).name, row.subject)}`,
    async words(_db, row) {
      const ref = asRef(row.subjectRef);
      const name = str(ref.name, row.subject);
      const mins = Math.max(1, Math.round(Number(ref.ageMs) / 60_000) || 0);
      return `The background job "${JOB_LABELS[name] ?? name}" has had no good pass for ${mins} minutes (it should have one at least every ${Math.max(1, Math.round((Number(ref.dueMs) || 0) / 60_000))} minutes). Its last result: ${str(ref.result, "none recorded")}.`;
    },
    clearWhen: (row) => ({ kind: "faultMet", faultKind: "job-overdue", subject: row.subject, ref: asRef(row.subjectRef) }),
  },
  // D3: a workflow's cron time passed 30 minutes ago and GitHub started no scheduled run (schedule-missed.ts).
  "schedule-missed": {
    dueAfterMin: 30,
    actByMin: 30,
    source: "adapter",
    met: async (_db, row, ctx) => (ctx.adapters?.["schedule-missed"] ? ctx.adapters["schedule-missed"].met(row.subject, asRef(row.subjectRef), row.companyId, ctx.now) : NOT_CHECKED),
    async fixer(db, row) {
      // The weekly Release belongs to the release manager; any other scheduled workflow to the infra engineer.
      if (/^release\.ya?ml$/.test(str(asRef(row.subjectRef).file))) {
        const rm = await findReleaseManager(db, row.companyId);
        if (rm) return rm.id;
      }
      return (await infraEngineer(db, row.companyId))?.id ?? null;
    },
    blocksOwner: async () => false,
    faultKey: (row) => `schedule-missed:${str(asRef(row.subjectRef).file, row.subject)}:${str(asRef(row.subjectRef).fireAt)}`,
    async words(_db, row) {
      const ref = asRef(row.subjectRef);
      const at = typeof ref.fireAt === "string" ? hhmm(new Date(ref.fireAt)) : "its time";
      return `The "${str(ref.file, "scheduled")}" workflow was due to start by itself at ${at} (cron "${str(ref.cron, "?")}") and GitHub has started no scheduled run since. GitHub switches scheduled workflows off on a repository with no activity for 60 days; if that is not it, look at the workflow's runs on GitHub.`;
    },
    clearWhen: (row) => ({ kind: "faultMet", faultKind: "schedule-missed", subject: row.subject, ref: asRef(row.subjectRef) }),
  },
  // D4: a watched step said "skipped" three times in a row (skipped-streak.ts). The step's owner is in the row, never a guess.
  "skipped-streak": {
    dueAfterMin: 0,
    actByMin: 60,
    source: "adapter",
    met: async (_db, row, ctx) => (ctx.adapters?.["skipped-streak"] ? ctx.adapters["skipped-streak"].met(row.subject, asRef(row.subjectRef), row.companyId, ctx.now) : NOT_CHECKED),
    async fixer(db, row) {
      if (asRef(row.subjectRef).owner === "release-manager") {
        const rm = await findReleaseManager(db, row.companyId);
        if (rm) return rm.id;
      }
      return (await infraEngineer(db, row.companyId))?.id ?? null;
    },
    blocksOwner: async () => false,
    faultKey: (row) => `skipped-streak:${str(asRef(row.subjectRef).step, row.subject)}`,
    async words(_db, row) {
      const ref = asRef(row.subjectRef);
      return `The step "${str(ref.step, row.subject)}" has said "skipped" on its last ${Number(ref.runs) || 3} runs (since ${typeof ref.since === "string" ? ref.since.slice(0, 16).replace("T", " ") + " UTC" : "an earlier run"}), so it has checked nothing in that time. Find out why it skips (a missing setting or file, a condition that is always false) and make it run, or say it is meant to skip.`;
    },
    clearWhen: (row) => ({ kind: "faultMet", faultKind: "skipped-streak", subject: row.subject, ref: asRef(row.subjectRef) }),
  },
  // D5: two pushes in a row that the push service accepted but could not read back from the topic (push-loopback.ts).
  "push-loopback": {
    dueAfterMin: 0,
    actByMin: 60,
    source: "adapter",
    met: async (_db, row, ctx) => (ctx.adapters?.["push-loopback"] ? ctx.adapters["push-loopback"].met(row.subject, asRef(row.subjectRef), row.companyId, ctx.now) : NOT_CHECKED),
    async fixer(db, row) {
      return (await infraEngineer(db, row.companyId))?.id ?? null;
    },
    blocksOwner: async () => false,
    faultKey: () => "push-loopback",
    async words() {
      return "The phone-push server accepted the last 2 pushes, but neither could be read back from the same topic 2 minutes later, so it may not be keeping or serving them. This does not show whether the phone got them; it shows the push service is not storing them.";
    },
    clearWhen: (row) => ({ kind: "faultMet", faultKind: "push-loopback", subject: row.subject, ref: asRef(row.subjectRef) }),
  },
  // D6: an enabled check machine that never connected, or has been offline for 10 minutes (worker-watch.ts).
  "worker-not-connected": {
    dueAfterMin: 10,
    actByMin: 60,
    source: "adapter",
    met: async (_db, row, ctx) => (ctx.adapters?.["worker-not-connected"] ? ctx.adapters["worker-not-connected"].met(row.subject, asRef(row.subjectRef), row.companyId, ctx.now) : NOT_CHECKED),
    async fixer(db, row) {
      return (await infraEngineer(db, row.companyId))?.id ?? null;
    },
    blocksOwner: async () => false,
    faultKey: (row) => `worker-not-connected:${row.subject}`,
    async words(_db, row) {
      const ref = asRef(row.subjectRef);
      const name = str(ref.name, "A check machine");
      return ref.never === true
        ? `The check machine "${name}" was added and turned on at ${hhmm(row.startedAt)} but has never connected.`
        : `The check machine "${name}" is turned on but has been offline since ${hhmm(row.startedAt)}.`;
    },
    clearWhen: (row) => ({ kind: "faultMet", faultKind: "worker-not-connected", subject: row.subject, ref: asRef(row.subjectRef) }),
  },
  // C1 (design section 10, row 6b): an update that ended "cancelled" by anything but the owner's press (update-cards.ts). Table rows.
  "update-cancelled-unattended": {
    dueAfterMin: 0,
    actByMin: 30,
    source: "table",
    async met(db, row, ctx) {
      return updateEndMetReason(db, { companyId: row.companyId, cardId: row.subject, commit: asRef(row.subjectRef).commit, live: ctx.liveCommit?.() ?? null });
    },
    async fixer(db, row) {
      return (await infraEngineer(db, row.companyId))?.id ?? null;
    },
    blocksOwner: async () => false,
    faultKey: (row) => `update-cancelled:${str(asRef(row.subjectRef).commit, row.subject)}`,
    async words(_db, row) {
      const ref = asRef(row.subjectRef);
      return `The server update to ${short7(ref.commit)} ended as "cancelled" at ${hhmm(row.startedAt)}, but not by the owner's press (it was ended by "${str(ref.by, "something unknown")}"${str(ref.message) ? `: ${str(ref.message)}` : ""}). Nobody asked for it to stop.`;
    },
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
  },
  // C2 (design section 10, row 6c): an update card closed as done while the running server is not on its commit (update-cards.ts).
  // Ten minutes, not "at once": the old server keeps answering for a moment after the host says deployed.
  "card-closed-not-live": {
    dueAfterMin: 10,
    actByMin: 30,
    source: "table",
    async met(db, row, ctx) {
      return updateEndMetReason(db, { companyId: row.companyId, cardId: row.subject, commit: asRef(row.subjectRef).commit, live: ctx.liveCommit?.() ?? null });
    },
    async fixer(db, row) {
      return (await infraEngineer(db, row.companyId))?.id ?? null;
    },
    // It was the owner's own card that closed, so they are told if the infra engineer and the CEO do not settle it.
    blocksOwner: async () => true,
    faultKey: (row) => `card-closed-not-live:${row.subject}`,
    async words(_db, row) {
      const ref = asRef(row.subjectRef);
      const how = ({ partial: "partly done", failed: "failed", rolled_back: "rolled back", rejected: "refused" } as Record<string, string>)[str(ref.result)] ?? "deployed";
      return `The update card for ${short7(ref.commit)} was closed as ${how} at ${hhmm(row.startedAt)}, but ten minutes later the server that is running is not on that version and no newer update has started.`;
    },
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
  },
  // BOS-3271 (from BOS-3263): a regular job the schedule reopened (sweeps.ts reopenDueRegularJobs: Ready, a "regular job due
  // again" history line, a "regular job due" wake) and nobody has started a run on by REGULAR_JOB_START_MIN. The reopen time
  // is read from that history line, so the job's own columns stay as they are and no column is added.
  "regular-job-not-started": {
    dueAfterMin: REGULAR_JOB_START_MIN,
    actByMin: 30,
    source: "table",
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
/** BOS-3714: past an update wait's own end, the minutes the sweep that ends it has before the wait counts as not ended. */
export const WAIT_END_GRACE_MS = 5 * 60_000;

/** alert-clearing.ts expectationMet: why the card can go (its rule's `met`), or null while the wait is still not over. */
export async function expectationMetReason(db: Db, expectationId: string, now: Date, waits?: () => Promise<ActiveWait[]>, extras: Pick<RuleCtx, "liveCommit" | "jobs" | "adapters"> = {}): Promise<string | null> {
  const [row] = await db.select().from(expectations).where(eq(expectations.id, expectationId));
  if (!row) return "the deadline is no longer on record";
  const rule = EXPECT_RULES[row.kind as ExpectKind];
  if (!rule) return "its kind of deadline is no longer checked";
  return rule.met(db, { ...row, kind: row.kind as ExpectKind }, { now, waits: waits ?? (() => activeWaits(db)), ...extras });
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

type FaultContext = { kind: ExpectKind | DetectorFaultKind | DetectorKind; key: string; expectationId?: string; tallied?: boolean };

/** The ledger's own fault shape (one deadline kind, or a detector's own: BOS-3345 adds why, about and toOwner for those). */
export type LedgerFault = { companyId: string; kind: ExpectKind | DetectorKind; key: string; ticketId: string | null; evidence: string; fixerAgentId: string | null; blocksOwner: boolean; clearWhen: ClearWhen | ClearWhen[]; expectationId?: string; /** BOS-3345: the card's "why" line, where a detector keeps its own. */ why?: string; /** BOS-3345: agents the card is about. */ about?: string[]; /** BOS-3345: the card starts with the owner (a detector's own place for it), not with a fixer or the CEO. */ toOwner?: boolean };
/**
 * A detector that keeps its own alert kind (design 3.2, BOS-3249 build item 4): it keeps the text and options it already
 * had, but raises through the ledger's one writer so its cause's fault key folds and server_status "faults" sees it too.
 */
export type DetectorFault = { kind: DetectorFaultKind; input: AlertInput; key?: string };

export type LedgerDeps = {
  /** app.ts's ladder itself, passed whole: this file's two .raise calls are the decision writers phone-approve-writers lists. */
  alerts: Pick<ReturnType<typeof alertLadder>, "raise" | "climbNow">;
  /** The live update waits, with the landing facts (app.ts currentUpdateWaits). Absent: activeWaits(db) alone. */
  updateWaits?: () => Promise<ActiveWait[]>;
  /** The company that runs Boss Man itself: its CEO and infra engineer own update faults. */
  homeCompany: () => Promise<string | null>;
  /** BOS-3246: the commit this server was built from (BOSSMAN_COMMIT), for the two update faults. */
  liveCommit?: () => string | null;
  /** BOS-3246: the job heartbeats, for the watcher (`watchJobs`) and the `job-overdue` closer. */
  jobs?: JobHeartbeats;
  /** BOS-3246: the jobs the watcher judges (main.ts: every loop with `beat`, and the host report). */
  jobWatch?: () => JobWatch[];
  /** BOS-3246: each adapter kind's detector (schedule-missed, skipped-streak, push-loopback, worker-not-connected). A kind without one is simply not checked. */
  adapters?: Partial<Record<AdapterKind, AdapterDetector>>;
  /** A line for the server log (a failed owner-facing step, a failed reconcile). */
  log?: (m: string) => void;
  /** BOS-3247: whether owner-signed-off work has been held in the merge line over 2 hours (app.ts reads the sign-off facts); absent: never. */
  ownerHeld?: (companyId: string, projectId: string | null) => Promise<boolean>;
  now?: () => Date;
  /** BOS-3248: the scheduler's free run slots for a company. Absent: the free-capacity kinds see no free slot and raise nothing. */
  freeSlots?: (companyId: string) => Promise<number>;
  /** BOS-3248: Boss Man's own wake (the scheduler's notify), for the kinds that start the work themselves. Absent: the step is refused. */
  wake?: RuleCtx["wake"];
} & LineDeps;

/** A card answered "Got it" or "Not a fault" is left alone this long before the same key may raise again while the cause is still there. */
export const ADAPTER_REARM_MS = 24 * 3_600_000;

export function stuckLedger(db: Db, deps: LedgerDeps) {
  const now = deps.now ?? (() => new Date());
  const waits = deps.updateWaits ?? (() => activeWaits(db));
  const ruleCtx = (t: Date): RuleCtx => ({ now: t, waits, freeSlots: deps.freeSlots, wake: deps.wake, ownerHeld: deps.ownerHeld, ...(deps.liveCommit ? { liveCommit: deps.liveCommit } : {}), ...(deps.jobs ? { jobs: deps.jobs } : {}), ...(deps.adapters ? { adapters: deps.adapters } : {}) });
  // shortcut: when each adapter's detector last ran, to space the ones that read GitHub; lost on restart, harmless because a restart just runs them once.
  const adapterRanAt = new Map<AdapterKind, number>();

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
      kind: f.blocksOwner || f.toOwner ? "fault_owner" : "fault",
      question: f.evidence,
      ticketId: f.ticketId,
      from: f.toOwner ? "owner" : "fixer",
      why: f.why ?? "Boss Man's stuck-work check found it",
      // The owner is not asked to judge whether it was a fault: their card keeps the one answer it always had.
      options: f.toOwner ? [GOT_IT] : [GOT_IT, NOT_A_FAULT],
      recommended: GOT_IT,
      cause: { faultKey: f.key, faultWords: f.evidence },
      fixerAgentId: f.fixerAgentId,
      ...(f.about?.length ? { about: f.about } : {}),
      minutes: f.kind in EXPECT_RULES ? EXPECT_RULES[f.kind as ExpectKind].actByMin : DETECTOR_ACT_BY_MIN[f.kind as DetectorKind],
      clearWhen: [f.clearWhen].flat(),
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
      // BOS-3363: a fault wake an update hold holds (scheduler.ts marks it queued with the hold's reason) starts after the
      // swap; that is not a failed delivery. Its clock restarts while it waits, so it gets its full QUEUED_RECEIPT_MIN once
      // the hold lifts. A hold that outlives its own end is reported by the update-wait-overdue fault, which passes.
      if (w && w.status === "queued" && UPDATE_HOLD_REASONS.includes(w.statusReason ?? "")) {
        await db.update(decisions).set({ context: mergeContext({ ladder: { ...ladder, delivery: { ...del, at: t.toISOString() } } }) }).where(and(eq(decisions.id, d.id), eq(decisions.status, "open")));
        continue;
      }
      if (!w) why = "its wake is no longer on record";
      else if (w.status === "dropped" && w.statusReason !== SUPERSEDED) why = `its wake was dropped (${w.statusReason ?? "no reason given"})`;
      else if (w.status === "deferred") why = `its wake was held (${w.statusReason ?? "no reason given"})`;
      // Counted from the hand-over on the card (the ladder's clock), not the wake row's createdAt: a wake merged into an
      // older queued one would otherwise climb at once.
      else if (w.status === "queued" && t.getTime() - Date.parse(del.at) >= QUEUED_RECEIPT_MIN * 60_000) {
        // BOS-4536: a wake that waits only because its agent is in a live run on another ticket is queued, not lost (one
        // merge can free 25 tickets for one busy agent). Not a delivery fault while that run is alive, until the real limit.
        const waited = t.getTime() - Date.parse(del.at);
        const [live] = waited < QUEUED_BEHIND_RUN_MAX_MIN * 60_000
          ? await db.select({ id: runs.id }).from(runs).where(and(eq(runs.agentId, w.agentId), isNull(runs.endedAt))).limit(1)
          : [];
        if (!live) why = `its wake did not start within ${waited >= QUEUED_BEHIND_RUN_MAX_MIN * 60_000 ? QUEUED_BEHIND_RUN_MAX_MIN : QUEUED_RECEIPT_MIN} minutes`;
      }
      else if (w.status === "launched" && w.runId) {
        const [r] = await db.select({ endedAt: runs.endedAt, outcome: runs.outcome }).from(runs).where(eq(runs.id, w.runId));
        if (r?.endedAt && (START_FAILED_OUTCOME.test(r.outcome ?? "") || USAGE_OR_AUTH_OUTCOME.test(r.outcome ?? ""))) why = `its run did not get going (${r.outcome})`;
      }
      if (!why) continue;
      const label = actsNext({ open: true, rung: ladder.rung }, t).label;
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

  /** The open fault card holding this key, if any (the ladder's dedupe key is `fault:<company>:<key>` while it is open). */
  async function openFault(companyId: string, key: string): Promise<{ id: string } | null> {
    const [d] = await db.select({ id: decisions.id }).from(decisions).where(and(eq(decisions.dedupeKey, `fault:${companyId}:${key}`), eq(decisions.status, "open"))).limit(1);
    return d ?? null;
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
    const card = await raiseFault({ companyId: f.companyId, kind, key, ticketId: f.ticketId ?? (await rule.ticketOf?.(db, row)) ?? null, evidence: await rule.words(db, row), fixerAgentId: await rule.fixer(db, row), blocksOwner: await rule.blocksOwner(db, row, t, ruleCtx(t)), clearWhen: rule.clearWhen(row) });
    await tally(db, f.companyId, kind, t, { checked: 1, found: 1, raised: !open && card ? 1 : 0 });
    return card ?? open;
  }

  /**
   * BOS-3246: one fault for a wait an adapter kind found (no `expectations` row). The newest card with this key decides: one
   * still open already says it (nothing is added every pass); one answered "Got it" or "Not a fault" is left alone for
   * ADAPTER_REARM_MS; one the closer withdrew (the cause went) lets a new episode raise at once. Same cap and tallies as the table kinds.
   */
  async function raiseAdapterFault(kind: ExpectKind, c: Candidate, t: Date): Promise<boolean> {
    const rule = EXPECT_RULES[kind];
    const row: ExpectRow = { id: null, companyId: c.companyId, kind, subject: c.subject, subjectRef: c.ref, startedAt: c.startedAt, dueAt: c.dueAt };
    const key = rule.faultKey(row);
    const [last] = await db
      .select({ status: decisions.status, answeredAt: decisions.answeredAt })
      .from(decisions)
      .where(and(eq(decisions.companyId, c.companyId), FAULT_KINDS_SQL, sql`${decisions.context}->'fault'->>'key' = ${key}`))
      .orderBy(desc(decisions.createdAt))
      .limit(1);
    if (last?.status === "open") return false;
    if (last?.status === "answered" && last.answeredAt && t.getTime() - last.answeredAt.getTime() < ADAPTER_REARM_MS) return false;
    if (await capped(c.companyId, t)) return false;
    const card = await raiseFault({ companyId: c.companyId, kind, key, ticketId: null, evidence: await rule.words(db, row), fixerAgentId: await rule.fixer(db, row), blocksOwner: await rule.blocksOwner(db, row), clearWhen: rule.clearWhen(row) });
    await tally(db, c.companyId, kind, t, { found: 1, raised: card ? 1 : 0 });
    return !!card;
  }

  /** Runs each adapter kind's detector, spaced by its `everyMs`; a detector that throws is logged and the others still run. */
  async function watchAdapters(t: Date): Promise<number> {
    const home = await deps.homeCompany();
    if (!home) return 0;
    let raised = 0;
    for (const kind of ADAPTER_KINDS) {
      const det = deps.adapters?.[kind];
      if (!det) continue;
      const last = adapterRanAt.get(kind);
      if (det.everyMs && last !== undefined && t.getTime() - last < det.everyMs) continue;
      adapterRanAt.set(kind, t.getTime());
      try {
        const found = await det.find(t, home);
        await tally(db, home, kind, t, { checked: 1 });
        for (const c of found) if (await raiseAdapterFault(kind, c, t)) raised++;
      } catch (err) {
        deps.log?.(`stuck-work check ${kind} failed: ${(err as Error).message}`);
      }
    }
    return raised;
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
     * BOS-3246: the watcher outside the sweep. main.ts calls it from its own 30-second timer; it reads the job heartbeats and
     * raises `job:<name>` for each job without a good pass inside its deadline. Never part of `pass()`, so a stalled sweep or
     * ledger pass cannot stop it.
     */
    async watchJobs(): Promise<{ late: number; raised: number }> {
      if (!deps.jobs || !deps.jobWatch) return { late: 0, raised: 0 };
      const home = await deps.homeCompany();
      if (!home) return { late: 0, raised: 0 };
      const t = now();
      const watch = deps.jobWatch();
      const late = await deps.jobs.overdue(watch, t);
      await tally(db, home, "job-overdue", t, { checked: 1 });
      let raised = 0;
      for (const j of late) {
        const spec = watch.find((w) => w.name === j.name);
        const c: Candidate = { companyId: home, subject: j.name, ref: { name: j.name, intervalMs: spec?.intervalMs ?? 60_000, dueMs: j.dueMs, ageMs: j.ageMs, result: j.result }, startedAt: new Date(t.getTime() - j.ageMs), dueAt: new Date(t.getTime() - j.ageMs + j.dueMs) };
        if (await raiseAdapterFault("job-overdue", c, t)) raised++;
      }
      return { late: late.length, raised };
    },

    /** alert-clearing.ts faultMet: why an adapter fault is over (its kind's `met`), or null while it is not. */
    async metReason(kind: string, subject: string, ref: Record<string, unknown>, companyId: string): Promise<string | null> {
      const rule = EXPECT_RULES[kind as ExpectKind];
      if (!rule) return "that kind of fault is no longer checked";
      const t = now();
      return rule.met(db, { id: null, companyId, kind: kind as ExpectKind, subject, subjectRef: ref, startedAt: t, dueAt: t }, ruleCtx(t));
    },

    /**
     * One pass, every minute on the leader (main.ts). Stored rows only, so a restart or a takeover picks up exactly where
     * the last pass was. Order: reconcile the starts (blockers, then the merge line's), check what is due, the update waits,
     * the adapter kinds, then the receipts.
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
      // BOS-3246: the update cards' own ends start the two update faults. A failure here must not stop the kinds below.
      try {
        await startUpdateCardExpectations(db, t, (e) => startExpectation(db, { companyId: e.companyId, kind: e.kind, subject: e.subject, ref: e.ref, startedAt: e.startedAt }));
      } catch (err) {
        deps.log?.(`stuck-work update-card reconcile failed: ${(err as Error).message}`);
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
        console.warn(`stuck ledger: merge line reconcile failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      // The update waits first: a wake held by an update hold joins that wait's fault (wake-held-long joinKey), which has to be open by then.
      const waitFaults = await overdueWaits(t);
      const due = await dueRows(t);
      const adapterFaults = await watchAdapters(t);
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
                sql`${decisions.context}->'fault'->>'key' = ${key}`,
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
      const fundingFaults = await fundingFigureMismatch(db, t, { home: deps.homeCompany, raise: (f) => raiseFault(f), openFault, capped, tally: (companyId, kind, at, add) => tally(db, companyId, kind, at, add) }).catch((e) => (deps.log?.(`funding-figure check failed: ${e instanceof Error ? e.message : String(e)}`), 0));
      // BOS-3548: a Boss Man folder that stayed over its ceiling for 24 hours, or grew 7 days in a row with none (stored readings only).
      const folderFaults = await folderCeilingFaults(db, t, { home: deps.homeCompany, raise: (f) => raiseFault(f), openFault, capped, tally: (companyId, kind, at, add) => tally(db, companyId, kind, at, add) }).catch((e) => (deps.log?.(`folder-ceiling check failed: ${e instanceof Error ? e.message : String(e)}`), 0));
      const climbed = await receipts(t);
      await notFaults();
      return { started, checked: due.checked, raised: due.raised + waitFaults + adapterFaults + trendFaults + fundingFaults + folderFaults + lineRaised, climbed };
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
    const ctx = d.context as { ladder: Ladder; fault: FaultContext; items?: unknown[] };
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
  // BOS-3246: each job's last pass and last good pass (the heartbeat table as stored; /api/health shows the ages), and whether the
  // phone-push read-back is off because the push service refused the read.
  const jobs = (await db.select().from(jobHeartbeats).orderBy(jobHeartbeats.name)).map((j) => ({
    job: j.name,
    lastPassAt: j.finishedAt.toISOString(),
    lastGoodPassAt: j.okAt?.toISOString() ?? null,
    result: j.result,
    everyMinutes: Math.round((j.intervalMs / 60_000) * 10) / 10,
    mustPassWithinMinutes: Math.round((j.dueMs / 60_000) * 10) / 10,
  }));
  const [loop] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, "push_loopback"));
  const cantRead = (loop?.value as { cantRead?: { at: string; status: number } } | undefined)?.cantRead ?? null;
  return { open: faults, tallies, jobs, pushReadBack: cantRead ? { state: "can't read", since: cantRead.at, status: cantRead.status } : { state: "on" } };
}
