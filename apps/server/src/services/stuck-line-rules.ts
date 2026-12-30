/**
 * The merge and check line's kinds for the stuck-work ledger (DR-085, BOS-3247; design: engineering/stuck-work-caught-from-deadlines-and-failure-events-not-timers-bos-3232,
 * class A and section 10 rows 1 and 2). Kept apart from stuck-ledger.ts so the other builders' kinds (BOS-3246, 3248, 3249) add
 * theirs without touching this file. Types only come from the ledger (a type import is erased, so there is no import cycle).
 *
 * Two shapes of kind:
 *  - deadline kinds (seat-no-check, passed-not-landed, check-over-limit, no-landing): a row in `expectations` written from stored facts
 *    (stuck-line-reconcile.ts), checked at its due time by `met`;
 *  - event kinds (queue-growing, shared-check-failure, main-red and the five folded alarms): raised at once through the
 *    ledger's `found`, which keeps one card per key. Their `met` is only a stub for the closer: the card closes by its own
 *    `clearWhen`, so nothing reads `met` for them except the guard test, which expects a truthy answer on a stray row.
 */
import { and, desc, eq, gt, gte, inArray, isNotNull, lte, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { ticketRef } from "@boss-man/shared";
import { activity, checkJobs, companies, decisions, projects, reviewHolds, reviewHoldWaits, settings, tickets } from "../db/schema.js";
import type { ClearWhen } from "./alert-clearing.js";
import { faultHasKey, faultHasKindAndKey } from "./fault-match.js";
import { NOT_A_FAULT } from "./alert-kinds.js";
import { CI_WAIT_CEILING_MS } from "./ci-wait-budget.js";
import type { ExpectRow, ExpectRule } from "./stuck-ledger.js";
import { infraEngineer } from "./stuck-fixers.js";
import { QUICK_CEILING_MIN } from "./check-queue.js";
import { GATE_PUSH_OK_KIND } from "./gate-fault-hold.js";
import { softHold } from "./deploy-wait-hold.js";
import { MAINTENANCE_KEY, type HoldKind } from "./maintenance.js";
import { MERGE_LINE_KIND, lastLandingAt, openCiWaits, openCiWaitSince, passedCheckWaitingToLand, seatAheadStillWorking } from "./merge-line.js";
import { overdueQuickChecks, queueGrowthOverReason } from "./queue-growth.js";
import { CHECK_CAP_FACTOR } from "@boss-man/shared";
import { activeWaits, blocksClass, readUpdateHoldFloor, type ActiveWait } from "./update-waits.js";
import { usualFullMergeCheck } from "./landing-turn-eta.js";

export const LINE_KINDS = [
  "seat-no-check",
  "passed-not-landed",
  "check-over-limit",
  "no-landing",
  "merge-slot-stalled",
  "queue-growing",
  "quick-check-overdue",
  "shared-check-failure",
  "shared-gate-fault",
  "main-red",
  "merge-failures",
  "merge-line-stalled",
  "landing-turn-late",
  "idle-check-slot",
  "line-holder-sent-back",
  "restart-cap-held",
] as const;
export type LineKind = (typeof LINE_KINDS)[number];

/** The ledger's `found` as the merge line's detectors take it (app.ts passes `ledger.found`): one fault card per key. */
export type LineFound = (kind: LineKind, f: { companyId: string; subject: string; ref: Record<string, unknown>; ticketId?: string | null; once?: boolean }) => Promise<{ id: string } | null>;

/** The figures the design gives (section 4 and 10), in one place so a test names them. */
export const SEAT_NO_CHECK_MIN = 3;
export const OVER_LIMIT_GRACE_MIN = 10;
export const NO_LANDING_MIN = 45;
export const SIGNED_OFF_HELD_MIN = 120;
/** BOS-3676: a seat lands at once on its last pass (the merge check's, or GitHub CI's when the landing waits for it). */
export const PASSED_NOT_LANDED_MIN = 10;

/**
 * BOS-4020: how long a wait for GitHub CI may run before it is the fault. The wait ends itself at its own budget, never over
 * CI_WAIT_CEILING_MS (ci-wait-budget.ts: 60 minutes, and about half of that on a healthy install), so a wait still open this
 * grace later did not end: its seat holds the line for nothing. While every open wait is under this, GitHub is working, not
 * stuck, and the no-landing clock counts from the newest pass instead (8 Dec: four seats waited 25 to 30 minutes on CI and the
 * 45-minute alert fired twice, each time answered "Not a fault"). Catches a lost or hung wait; never a normal one.
 */
export const CI_WAIT_OVER_MIN = CI_WAIT_CEILING_MS / 60_000 + OVER_LIMIT_GRACE_MIN;
/** How often a no-landing row that waits on GitHub CI is judged again (the ledger's pass is every minute). */
const CI_RECHECK_MIN = 15;

const hhmm = (d: Date) => `${d.toISOString().slice(11, 16)} UTC`;

/** An open GitHub CI wait with the moment it really began to wait: the later of its start row and its ticket's last passed check. */
export type CiWait = { ticketId: string; projectId: string; companyId: string; started: Date; from: Date };

/** BOS-4020: the open GitHub CI waits (of one project when `projectId` is given), each with its true start. Stored rows only. */
export async function ciWaitsOf(db: Db, now: Date, projectId?: string): Promise<CiWait[]> {
  const out: CiWait[] = [];
  for (const w of await openCiWaits(db, now)) {
    if (projectId && w.projectId !== projectId) continue;
    const last = await lastMergeCheck(db, w.ticketId);
    const passedAt = last && last.state === "passed" ? last.endedAt.getTime() : 0;
    out.push({ ...w, started: w.since, from: new Date(Math.max(w.since.getTime(), passedAt)) });
  }
  return out;
}

export const ciWaitOver = (w: CiWait, now: Date) => now.getTime() - w.from.getTime() > CI_WAIT_OVER_MIN * 60_000;

/** BOS-4020: when the CEO last answered "Not a fault" on this project's no-landing alert (the plain one, not a CI wait's), or null. */
export async function lastNotAFaultAt(db: Db, companyId: string, projectId: string): Promise<Date | null> {
  const [d] = await db
    .select({ answeredAt: decisions.answeredAt, createdAt: decisions.createdAt })
    .from(decisions)
    .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "answered"), eq(decisions.answer, NOT_A_FAULT), faultHasKey(decisions.context, `no-landing:${projectId}`)))
    .orderBy(desc(decisions.answeredAt))
    .limit(1);
  return d ? (d.answeredAt ?? d.createdAt) : null;
}

/**
 * BOS-4020: the CEO answered "Not a fault" on this project's no-landing alert, and nothing has changed since: no landing, no
 * seat that came after the answer (a merge check queued or a GitHub wait begun). A new "since" time alone is not a change.
 * A GitHub CI wait past its limit has its own row and card. Returns the reason in words, or null when the alert may fire.
 */
export async function noLandingHeld(db: Db, companyId: string, projectId: string, now: Date): Promise<string | null> {
  const at = await lastNotAFaultAt(db, companyId, projectId);
  if (!at) return null;
  const landed = await lastLandingAt(db, companyId, projectId, now);
  if (landed && landed.getTime() > at.getTime()) return null;
  const [seat] = await db
    .select({ id: checkJobs.id })
    .from(checkJobs)
    .where(and(eq(checkJobs.projectId, projectId), eq(checkJobs.kind, "merge"), inArray(checkJobs.state, ["queued", "running"]), gt(checkJobs.queuedAt, at)))
    .limit(1);
  if (seat) return null;
  if ((await ciWaitsOf(db, now, projectId)).some((w) => w.started.getTime() > at.getTime())) return null;
  return `the CEO answered "Not a fault" at ${hhmm(at)} and nothing has landed or joined the line since`;
}

/**
 * BOS-3676: the ticket's newest finished merge check, and how GitHub CI ended for it when its landing waited for CI (the wait's
 * end row, or `ci_covered` when a ticket behind it in the train passed for it). `ci` is null when no wait ended since the check
 * started: CI was not needed, or not yet asked. Read from stored rows only.
 */
export type LastMergeCheck = { state: string; endedAt: Date; ci: { at: Date; outcome: string } | null };
export async function lastMergeCheck(db: Db, ticketId: string): Promise<LastMergeCheck | null> {
  const [j] = await db
    .select({ state: checkJobs.state, startedAt: checkJobs.startedAt, endedAt: checkJobs.endedAt })
    .from(checkJobs)
    .where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "merge"), isNotNull(checkJobs.endedAt)))
    .orderBy(desc(checkJobs.endedAt))
    .limit(1);
  if (!j?.endedAt) return null;
  const [w] = await db
    .select({ at: activity.at, detail: activity.detail })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MERGE_LINE_KIND), inArray(sql`${activity.detail}->>'event'`, ["ci_wait_ended", "ci_covered"]), gte(activity.at, j.startedAt ?? j.endedAt)))
    .orderBy(desc(activity.at))
    .limit(1);
  const d = (w?.detail ?? {}) as { event?: string; outcome?: string };
  return { state: j.state, endedAt: j.endedAt, ci: w ? { at: w.at, outcome: d.event === "ci_covered" ? "passed" : (d.outcome ?? "unknown") } : null };
}

/** BOS-3676: when the project's newest merge check ended (any ticket), or null if none has. */
export async function lastProjectCheckEnd(db: Db, projectId: string): Promise<Date | null> {
  const [j] = await db
    .select({ endedAt: checkJobs.endedAt })
    .from(checkJobs)
    .where(and(eq(checkJobs.projectId, projectId), eq(checkJobs.kind, "merge"), isNotNull(checkJobs.endedAt)))
    .orderBy(desc(checkJobs.endedAt))
    .limit(1);
  return j?.endedAt ?? null;
}

/**
 * When a check passed and its GitHub CI passed or was not needed: the moment it should have landed. Null otherwise. That is the
 * later of its last pass and the end of the project's last merge check (`lineFreeAt`): a passed seat waits its turn behind a
 * check ahead (BOS-3674's `passedCheckWaitingToLand`), so only once nothing ahead is working does its own clock run.
 */
export function landingDueFrom(c: LastMergeCheck | null, lineFreeAt: Date | null = null): Date | null {
  if (!c || c.state !== "passed") return null;
  if (c.ci && c.ci.outcome !== "passed") return null;
  return new Date(Math.max(c.endedAt.getTime(), c.ci?.at.getTime() ?? 0, lineFreeAt?.getTime() ?? 0));
}

const CHECK_OUTCOME: Record<string, string> = { passed: "passed", failed: "failed", stuck: "got stuck", cancelled: "was cancelled" };
/** "its merge check passed at 15:47 UTC and GitHub CI passed at 15:29 UTC" (the true outcome of each, never "no check"). */
function lastCheckWords(c: LastMergeCheck): string {
  const ci = c.ci ? ` and GitHub CI ${c.ci.outcome === "passed" ? "passed" : `ended (${c.ci.outcome})`} at ${hhmm(c.ci.at)}` : "";
  return `its last merge check ${CHECK_OUTCOME[c.state] ?? `ended (${c.state})`} at ${hhmm(c.endedAt)}${ci}`;
}

/** Merge-line rows that are part of the pass itself, so they don't count as the seat moving on after it. */
const PASS_EVENTS = ["check_ended", "ci_wait_ended", "ci_covered"];
const stray = "this kind of fault closes by its own condition, not by a deadline";

type Ref = Record<string, unknown>;
const refOf = (row: ExpectRow): Ref => (row.subjectRef && typeof row.subjectRef === "object" ? (row.subjectRef as Ref) : {});
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
/** The project a no-landing row is about: its subject, or for a GitHub CI wait's row (subject: the ticket, so it never shares a start time with the plain row) the ref's. */
const noLandingProject = (row: ExpectRow): string => str(refOf(row).projectId) ?? row.subject;

async function ticketTitle(db: Db, id: string): Promise<string> {
  const [t] = await db.select({ title: tickets.title }).from(tickets).where(eq(tickets.id, id));
  return t ? `"${t.title}"` : "a ticket";
}

/** BOS-4499: until recorded check durations exist, the old 45-minute threshold is the fallback. */
const SLOT_EXPECTED_FALLBACK_MS = NO_LANDING_MIN * 60_000;
/** BOS-4499: an empty merge slot with tickets waiting this long is a real stall (criterion 3). */
export const EMPTY_MERGE_SLOT_MIN = 10;
/** BOS-4499: a merge check is allowed this many times the usual full-check time before the slot is called stalled. */
export const MERGE_SLOT_STALL_FACTOR = 1.5;
/** Merge-line rows that show the line moved while no check was running; a new arrival (`check_queued`) is not progress. */
const EMPTY_SLOT_PROGRESS_EVENTS = ["check_started", "check_ended", "restacked", "rerun", "ci_wait_started", "ci_wait_ended", "ci_covered", "rebuilt", "refreshed", "carried_across", "landing_turn", "attempt_failed", "merged", "left"];

/** BOS-4499: the expected length of a really-full merge check, from passed merge checks already recorded. */
export async function expectedMergeCheckMs(db: Db, companyId: string, now: Date): Promise<number> {
  const usual = await usualFullMergeCheck(db, companyId, now).catch(() => null);
  return usual?.ms ?? SLOT_EXPECTED_FALLBACK_MS;
}

/** BOS-4499: the newest merge-line progress event of any ticket in this project (up to now), or null. */
async function lastProjectMergeProgress(db: Db, projectId: string, now: Date): Promise<Date | null> {
  const [row] = await db
    .select({ at: activity.at })
    .from(activity)
    .innerJoin(tickets, eq(tickets.id, activity.ticketId))
    .where(and(eq(tickets.projectId, projectId), eq(activity.kind, MERGE_LINE_KIND), inArray(sql`${activity.detail}->>'event'`, EMPTY_SLOT_PROGRESS_EVENTS), lte(activity.at, now)))
    .orderBy(desc(activity.at))
    .limit(1);
  return row?.at ?? null;
}

/**
 * BOS-4499: when the project's merge slot last emptied (or the line last moved): the newer of the last merge check end,
 * the latest merge-line progress and the no-landing row's own start. A brief gap between a check ending and the landing or
 * next start therefore never counts as an empty slot.
 */
async function emptyMergeSlotSince(db: Db, projectId: string, rowStartedAt: Date, now: Date): Promise<Date> {
  const [checkEnd, progress] = await Promise.all([lastProjectCheckEnd(db, projectId), lastProjectMergeProgress(db, projectId, now)]);
  return new Date(Math.max(rowStartedAt.getTime(), checkEnd?.getTime() ?? 0, progress?.getTime() ?? 0));
}

/** BOS-4499: the project's open merge-line-stalled card (empty seat or thrash), if one is open now. */
async function openStallCard(db: Db, companyId: string, projectId: string): Promise<string | null> {
  const [stall] = await db
    .select({ id: decisions.id })
    .from(decisions)
    .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), sql`${decisions.context}->'fault'->>'kind' = 'merge-line-stalled'`, sql`${decisions.context}->'fault'->>'key' = ${`merge-stall:${projectId}`}`))
    .limit(1);
  return stall?.id ?? null;
}

async function slotTicketName(db: Db, id: string): Promise<string> {
  const [t] = await db
    .select({ title: tickets.title, number: tickets.number, prefix: companies.ticketPrefix })
    .from(tickets)
    .leftJoin(companies, eq(companies.id, tickets.companyId))
    .where(eq(tickets.id, id))
    .limit(1);
  if (!t) return "a ticket";
  const ref = ticketRef(t.prefix, t.number);
  return ref ? `${ref} ("${t.title}")` : `"${t.title}"`;
}

/**
 * BOS-3992: whether a runner update or wrap-up hold is stopping new merge/quick/full checks right now. `WAIT_RULES` marks every
 * maintenance hold kind (runner building, drain, owner-force, wrap-up) as blocking "merge-check", but this file imports no runtime
 * code from the ledger; it reads the same `maintenance` row the update writes. Any live hold stops checks, so any `since` counts.
 */
export async function maintenanceHoldOn(db: Db): Promise<boolean> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, MAINTENANCE_KEY));
  const hold = row?.value as { kind?: HoldKind; since?: string } | undefined;
  return !!hold?.since;
}

/** Why new checks are paused on purpose now (a server or runner update hold, or the project's main red), or null. Read from stored rows only. */
export async function lineIsPaused(db: Db, projectId: string | null, now: Date): Promise<string | null> {
  if ((await softHold(db, now)).on) return "new checks are paused for a server update";
  if (await maintenanceHoldOn(db)) return "new checks are paused for a runner update or wrap-up";
  if (projectId) {
    const [p] = await db.select({ s: projects.mainState }).from(projects).where(eq(projects.id, projectId));
    if (p?.s === "red") return "main is red, so merges wait for its fix";
  }
  return null;
}

/** An event kind: raised through `found`, closed by its own `clearWhen`. `ref.key` (or the builder) names the one card; `ref.words` is its evidence. */
function eventRule(o: { actByMin: number; closesWhen: string; settlesLater?: true; fixer: "infra" | "ceo"; key: (row: ExpectRow, ref: Ref) => string; clearWhen: (row: ExpectRow, ref: Ref) => ClearWhen; owner?: (row: ExpectRow, ref: Ref, ctx?: { ownerHeld?: (companyId: string, projectId: string | null) => Promise<boolean> }) => Promise<boolean>; fallback: string }): ExpectRule {
  return {
    dueAfterMin: 0,
    actByMin: o.actByMin,
    source: "adapter",
    closesWhen: o.closesWhen,
    settlesLater: o.settlesLater,
    met: async () => stray,
    fixer: async (db, row) => (o.fixer === "infra" ? ((await infraEngineer(db, row.companyId))?.id ?? null) : null),
    blocksOwner: async (_db, row, _now, ctx) => (o.owner ? o.owner(row, refOf(row), ctx) : false),
    faultKey: (row) => o.key(row, refOf(row)),
    words: async (_db, row) => str(refOf(row).words) ?? o.fallback,
    clearWhen: (row) => o.clearWhen(row, refOf(row)),
  };
}

/** Whether the line's open faults of the ledger's own line kinds include this kind (used by the banner). */
export const LINE_FAULT_KINDS: ReadonlySet<string> = new Set<string>(LINE_KINDS);

export const LINE_RULES: Record<LineKind, ExpectRule> = {
  // Design A: a train seat is taken and no merge check has started for it 3 minutes on. Started from the train's seated list
  // (stuck-line-reconcile.ts); `met` reads stored rows only, so a restart keeps the clock and the train's memory is not needed.
  "seat-no-check": {
    dueAfterMin: SEAT_NO_CHECK_MIN,
    actByMin: 30,
    source: "table",
    closesWhen: "a merge check is queued or running for the ticket, or the ticket has moved on in the merge queue, merged or left Review",
    async met(db, row, { now }) {
      const [t] = await db.select().from(tickets).where(eq(tickets.id, row.subject));
      if (!t) return "the ticket is gone";
      if (t.systemState !== "review") return `the ticket left review (${t.systemState})`;
      if (t.mergedAt || t.mergeCommit) return "the ticket has merged";
      const paused = await lineIsPaused(db, t.projectId, now);
      if (paused) return paused;
      const [job] = await db
        .select({ id: checkJobs.id })
        .from(checkJobs)
        .where(and(eq(checkJobs.ticketId, t.id), eq(checkJobs.kind, "merge"), or(eq(checkJobs.state, "running"), eq(checkJobs.state, "queued"), gte(checkJobs.startedAt, row.startedAt), gte(checkJobs.endedAt, row.startedAt))))
        .limit(1);
      // A queued merge check is a check waiting for a slot, not a seat with none (queued work beside a free slot is idle-check-slot's).
      if (job) return "a merge check is queued or ran for it";
      // A passed check whose landing waits for GitHub's CI wrote its `ci_wait_started` row when the check started, before this row,
      // and writes nothing more until the wait ends (BOS-3518): an open wait is progress, not a seat with no check. Once it ends
      // without a merge or a new check, this row's clock applies again.
      if (await openCiWaitSince(db, t.id, now)) return "waiting for GitHub CI";
      // BOS-3674: its own check passed and a merge check ahead of it is still working: it waits its turn to land.
      if (await passedCheckWaitingToLand(db, t.id, t.projectId)) return "its check passed and it waits to land behind a running check";
      // BOS-3990: a seat ahead still waiting on GitHub CI or still running/queued its check is why this seat's own check or
      // GitHub CI ended with no new one: it waits for attribution or its turn. The seats ahead were stored on this row when its
      // clock started, so a restart keeps them. A row written before BOS-3990 carries no `ahead` list; it falls through to the
      // fault exactly as it did before this change, so an in-flight row from the old code is never quietly excused.
      const ahead = (row.subjectRef as { ahead?: unknown } | undefined)?.ahead;
      if (Array.isArray(ahead) && ahead.length && (await seatAheadStillWorking(db, ahead as string[], now))) return "it waits for a merge slot ahead that still runs its check or waits on GitHub CI";
      // Between checks (prepare, a restack) the merge line writes its own rows: a seated member that moved since the seat was
      // seen is not stuck.
      const [moved] = await db
        .select({ id: activity.id })
        .from(activity)
        .where(and(eq(activity.ticketId, t.id), eq(activity.kind, MERGE_LINE_KIND), gte(activity.at, row.startedAt)))
        .limit(1);
      return moved ? "the ticket moved in the merge queue since" : null;
    },
    fixer: async (db, row) => (await infraEngineer(db, row.companyId))?.id ?? null,
    blocksOwner: async () => false,
    faultKey: (row) => `seat-no-check:${row.subject}`,
    async words(db, row) {
      // BOS-3676: a check that ended before the row is named with its true outcome; "no merge check has started" only when none ran.
      const last = await lastMergeCheck(db, row.subject);
      const what = last && last.endedAt.getTime() <= row.startedAt.getTime() ? `no merge check is queued or running for it; ${lastCheckWords(last)}` : "no merge check has started for it";
      return `${await ticketTitle(db, row.subject)} has held a merge slot since ${hhmm(row.startedAt)} and ${what} (a merge slot should have a check within ${SEAT_NO_CHECK_MIN} minutes).`;
    },
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
    ticketOf: async (_db, row) => row.subject,
  },

  // BOS-3676: a seat whose merge check passed, and whose GitHub CI passed or was not needed, and which has not landed 10 minutes
  // on (5 Dec: BOS-3635 and BOS-3653 sat like this while seat-no-check said no check had started). Its own kind so the words say
  // what happened. Started by the reconcile from the seat's stored rows; the clock starts at the last pass, so it holds over a restart.
  "passed-not-landed": {
    dueAfterMin: PASSED_NOT_LANDED_MIN,
    actByMin: 30,
    source: "table",
    closesWhen: "the ticket has merged, a new merge check is queued or running for it, or it has moved on in the merge queue or left Review",
    async met(db, row, { now }) {
      const [t] = await db.select().from(tickets).where(eq(tickets.id, row.subject));
      if (!t) return "the ticket is gone";
      if (t.mergedAt || t.mergeCommit) return "the ticket has merged";
      if (t.systemState !== "review") return `the ticket left review (${t.systemState})`;
      const paused = await lineIsPaused(db, t.projectId, now);
      if (paused) return paused;
      const [job] = await db
        .select({ id: checkJobs.id })
        .from(checkJobs)
        .where(and(eq(checkJobs.ticketId, t.id), eq(checkJobs.kind, "merge"), or(inArray(checkJobs.state, ["queued", "running"]), gt(checkJobs.queuedAt, row.startedAt))))
        .limit(1);
      if (job) return "a new merge check is queued or ran for it";
      if (await openCiWaitSince(db, t.id, now)) return "waiting for GitHub CI";
      // BOS-3674: a check ahead started after this row and is still working: the seat waits its turn. The reconcile starts a new
      // row clocked from that check's end.
      if (await passedCheckWaitingToLand(db, t.id, t.projectId)) return "it waits to land behind a running check";
      // BOS-3990 / BOS-4202: a seat ahead still waiting on GitHub CI or still running/queued its check is why this seat's own
      // check and GitHub CI ended with no new one: it waits for attribution or its turn. The seats ahead were stored on this row
      // when its clock started, so a restart keeps them. A row written before BOS-3990 carries no `ahead` list; it falls through
      // to the fault exactly as it did before this change.
      const ahead = (row.subjectRef as { ahead?: unknown } | undefined)?.ahead;
      if (Array.isArray(ahead) && ahead.length && (await seatAheadStillWorking(db, ahead as string[], now))) return "it waits for a merge slot ahead that still runs its check or waits on GitHub CI";
      // A row the line writes after the pass (a restack, an attempt) means the seat moved on; the pass's own rows do not.
      const [moved] = await db
        .select({ id: activity.id })
        .from(activity)
        .where(and(eq(activity.ticketId, t.id), eq(activity.kind, MERGE_LINE_KIND), gt(activity.at, row.startedAt), notInArray(sql`${activity.detail}->>'event'`, PASS_EVENTS)))
        .limit(1);
      return moved ? "the ticket moved in the merge queue since" : null;
    },
    fixer: async (db, row) => (await infraEngineer(db, row.companyId))?.id ?? null,
    blocksOwner: async () => false,
    faultKey: (row) => `passed-not-landed:${row.subject}`,
    async words(db, row) {
      const last = await lastMergeCheck(db, row.subject);
      const passed = last ? `passed its merge check at ${hhmm(last.endedAt)}${last.ci ? ` and GitHub CI at ${hhmm(last.ci.at)}` : ""}` : `passed its merge check by ${hhmm(row.startedAt)}`;
      const lastPass = last ? Math.max(last.endedAt.getTime(), last.ci?.at.getTime() ?? 0) : row.startedAt.getTime();
      // The clock started later than the pass when it waited behind a check ahead: say when that check ended.
      const ahead = row.startedAt.getTime() > lastPass ? `, the merge check ahead of it ended at ${hhmm(row.startedAt)}` : "";
      return `${await ticketTitle(db, row.subject)} ${passed}${ahead}, and has not landed (a ticket that has passed its check should land within ${PASSED_NOT_LANDED_MIN} minutes). Look at the merge queue before anything is moved.`;
    },
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
    ticketOf: async (_db, row) => row.subject,
  },

  // Design A: a running check past twice its scope's limit (the runner's hard cap) plus 10 minutes. The runner stops a check at
  // its limit, restarting the clock at each PASS/FAIL/SKIP step line and giving up at twice the limit (BOS-2877), so this fires
  // only on a runner that did not stop it. Its clock is shared with the runner through CHECK_CAP_FACTOR (BOS-4115).
  "check-over-limit": {
    dueAfterMin: 0,
    actByMin: 30,
    source: "table",
    closesWhen: "that check has ended or been restarted",
    async met(db, row) {
      const [j] = await db.select({ state: checkJobs.state, startedAt: checkJobs.startedAt }).from(checkJobs).where(eq(checkJobs.id, row.subject));
      if (!j) return "the check is gone";
      if (j.state !== "running") return `the check ended (${j.state})`;
      // BOS-3996: a server takeover or a lost check worker puts the job back in the line and it starts again with a newer
      // `startedAt`. This row counted the run that was cut off; the reconcile writes a row for the new start (own clock), so this
      // one is closed, not raised on the new run's time.
      return j.startedAt && j.startedAt.getTime() > row.startedAt.getTime() ? "the check was restarted (a newer run of the same job has its own row)" : null;
    },
    fixer: async (db, row) => (await infraEngineer(db, row.companyId))?.id ?? null,
    blocksOwner: async () => false,
    faultKey: (row) => `check-over-limit:${row.subject}`,
    async words(db, row) {
      const ref = refOf(row);
      const limit = typeof ref.limitMin === "number" ? ref.limitMin : null;
      const who = typeof ref.ticketId === "string" ? await ticketTitle(db, ref.ticketId) : "a ticket";
      return `The ${str(ref.scope) ?? "full"} ${str(ref.kind) === "merge" ? "merge " : ""}check for ${who} has been running since ${hhmm(row.startedAt)}${limit ? `, still going more than ${OVER_LIMIT_GRACE_MIN} minutes after the ${limit * CHECK_CAP_FACTOR}-minute hard cap at which the runner should have stopped it (twice its ${limit}-minute limit)` : ""}.`;
    },
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
    ticketOf: async (_db, row) => str(refOf(row).ticketId) ?? null,
  },

  // Design A: tickets wait in a project's merge line and nothing has landed for 45 minutes. The clock is a stored row (A2: the old
  // alarm's lived in memory and a takeover reset it). Pauses (an update hold, a red main) never count: the reconcile moves a stored
  // floor forward while they last, and `met` also stands down when one is on at the due time.
  "no-landing": {
    dueAfterMin: NO_LANDING_MIN,
    actByMin: 60,
    source: "table",
    closesWhen: "a ticket has merged or none waits in the merge queue (or, where the alert names a GitHub CI wait, once that wait has ended)",
    async met(db, row, { now }) {
      const [p] = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.id, noLandingProject(row)), eq(projects.companyId, row.companyId)));
      if (!p) return "the project is gone";
      const paused = await lineIsPaused(db, p.id, now);
      if (paused) return paused;
      // BOS-4020: a row for one GitHub CI wait that ran past its limit is met when that wait ends (or its ticket leaves the line).
      const ref = refOf(row);
      const ciTicket = str(ref.ciTicketId);
      if (ciTicket) {
        const [t] = await db.select({ systemState: tickets.systemState, mergedAt: tickets.mergedAt, mergeCommit: tickets.mergeCommit }).from(tickets).where(eq(tickets.id, ciTicket));
        if (!t) return "the ticket is gone";
        if (t.mergedAt || t.mergeCommit) return "the ticket has merged";
        if (t.systemState !== "review") return `the ticket left review (${t.systemState})`;
        const open = await openCiWaitSince(db, ciTicket, now);
        return open && open.toISOString() === str(ref.ciStarted) ? null : "that GitHub CI wait ended";
      }
      const [live] = await db
        .select({ id: checkJobs.id })
        .from(checkJobs)
        .where(and(eq(checkJobs.projectId, p.id), eq(checkJobs.kind, "merge"), inArray(checkJobs.state, ["queued", "running"])))
        .limit(1);
      if (!live) return "no ticket waits in the merge queue";
      const landed = await lastLandingAt(db, row.companyId, p.id, now);
      if (landed && landed.getTime() > row.startedAt.getTime()) return `a ticket landed at ${hhmm(landed)}`;
      const [merged] = await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.projectId, p.id), gte(tickets.mergedAt, new Date(row.startedAt.getTime() + 1)))).limit(1);
      if (merged) return "a ticket merged";
      // BOS-4020: the CEO answered "Not a fault" after this clock began: that answer covers it. The clock restarts from the answer
      // (the reconcile floors it there) once a landing or a new seat releases the hold, so a later "since" alone raises nothing.
      const answered = await lastNotAFaultAt(db, row.companyId, p.id);
      return answered && answered.getTime() > row.startedAt.getTime() ? `the CEO answered "Not a fault" at ${hhmm(answered)}` : null;
    },
    // BOS-4020: while a seat waits on GitHub CI the line is moving (CI takes 25 to 30 minutes and uses no machine): nothing is
    // raised, and the row is judged again 15 minutes on. A wait that outlives its limit has its own row and card, so this one
    // also stays quiet for it; once no wait is open, a line with no landing raises as before.
    async knownCause(db, row, { now }) {
      if (str(refOf(row).ciTicketId)) return null;
      const projectId = noLandingProject(row);
      const waits = await ciWaitsOf(db, now, projectId);
      if (waits.length) return { cause: `${waits.length} merge slot${waits.length === 1 ? " waits" : "s wait"} on GitHub CI`, until: new Date(now.getTime() + CI_RECHECK_MIN * 60_000) };
      // BOS-4499: one fault per real cause. An open merge-queue stall card (an empty merge slot or thrash) covers this
      // stall, so the row stays open and is judged again later instead of closing for good.
      if (await openStallCard(db, row.companyId, projectId)) return { cause: "the merge queue's own stall fault covers it", until: new Date(now.getTime() + CI_RECHECK_MIN * 60_000) };
      // A running merge check holds a merge slot: judge it by its own run time (merge-slot-stalled), never this fixed clock.
      // The row stays open so it can raise if the slot is then left empty with tickets waiting.
      const [slot] = await db
        .select({ id: checkJobs.id })
        .from(checkJobs)
        .where(and(eq(checkJobs.projectId, projectId), eq(checkJobs.kind, "merge"), eq(checkJobs.state, "running")))
        .limit(1);
      if (slot) return { cause: "a merge check holds a merge slot and is judged by its own progress", until: new Date(now.getTime() + 60_000) };
      // An empty merge slot counts from when it emptied (its last merge check end or merge-queue progress), so the brief
      // gap before the landing or next check starts never raises; past EMPTY_MERGE_SLOT_MIN with tickets waiting it does.
      const emptySince = await emptyMergeSlotSince(db, projectId, row.startedAt, now);
      if (now.getTime() - emptySince.getTime() <= EMPTY_MERGE_SLOT_MIN * 60_000) {
        return { cause: "the merge slot has only just emptied", until: new Date(emptySince.getTime() + (EMPTY_MERGE_SLOT_MIN + 1) * 60_000) };
      }
      return null;
    },
    fixer: async () => null,
    blocksOwner: async (_db, row, _now, ctx) => (ctx?.ownerHeld ? ctx.ownerHeld(row.companyId, noLandingProject(row)) : false),
    // A GitHub CI wait past its limit is its own cause, so its own card (answering "Not a fault" on the plain alert never holds it).
    faultKey: (row) => (str(refOf(row).ciTicketId) ? `no-landing:${noLandingProject(row)}:ci:${str(refOf(row).ciTicketId)}:${str(refOf(row).ciStarted)}` : `no-landing:${row.subject}`),
    async words(db, row, now) {
      const [p] = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, noLandingProject(row)));
      const ref = refOf(row);
      const ciTicket = str(ref.ciTicketId);
      if (ciTicket) {
        const [t] = await db.select({ title: tickets.title, number: tickets.number, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(eq(tickets.id, ciTicket));
        const from = Date.parse(str(ref.ciFrom) ?? "");
        const minutes = Number.isFinite(from) ? Math.max(CI_WAIT_OVER_MIN, Math.round(((now ?? row.dueAt).getTime() - from) / 60_000)) : CI_WAIT_OVER_MIN;
        const who = t ? (ticketRef(t.prefix, t.number) ?? `"${t.title}"`) : "a ticket";
        return `Waiting on GitHub CI for ${minutes} minutes on ${who} in ${p ? `"${p.name}"` : "a project"}, past the ${CI_WAIT_OVER_MIN} minutes a CI wait should end within. Look at that merge copy's GitHub run and the merge queue before anything is moved.`;
      }
      const waiting = typeof ref.waiting === "number" ? ref.waiting : null;
      return `Nothing has merged in ${p ? `"${p.name}"` : "a project"} since ${hhmm(row.startedAt)} while ${waiting ? `${waiting} merge check${waiting === 1 ? " is" : "s are"} waiting or running in its queue` : "tickets are waiting in its queue"} (${NO_LANDING_MIN} minutes). Look at the merge queue before anything is moved.`;
    },
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
    ticketOf: async (_db, row) => str(refOf(row).ciTicketId) ?? null,
  },

  // BOS-4499: a ticket in a merge slot (its merge check holds a check slot) has been running longer than a full merge
  // check is allowed: the usual really-full check time from recorded passed runs, times MERGE_SLOT_STALL_FACTOR. The
  // clock is the job's start (floored at a pause), never its output: a check that keeps printing but never ends is still
  // stalled, and one that falls silent is swept by the check queue. One row per ticket and start, raised by the reconcile
  // once overdue; it closes the moment the check ends. The fixed 45-minute no-landing clock stands down while a merge
  // slot is occupied, so a slow full check inside its allowed time raises nothing.
  "merge-slot-stalled": {
    dueAfterMin: 0,
    actByMin: 30,
    source: "table",
    closesWhen: "its merge check has ended, or the ticket has merged or left Review",
    async met(db, row, { now }) {
      const ref = refOf(row);
      const ticketId = str(ref.slotTicketId) ?? row.subject;
      const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
      if (!t) return "the ticket is gone";
      if (t.mergedAt || t.mergeCommit) return "the ticket has merged";
      if (t.systemState !== "review") return `the ticket left review (${t.systemState})`;
      const paused = await lineIsPaused(db, str(ref.projectId) ?? t.projectId, now);
      if (paused) return paused;
      const jobId = str(ref.jobId);
      const [j] = await db
        .select()
        .from(checkJobs)
        .where(jobId ? and(eq(checkJobs.id, jobId), eq(checkJobs.kind, "merge")) : and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "merge"), eq(checkJobs.state, "running")))
        .limit(1);
      if (!j) return "its merge check is gone";
      if (j.state !== "running") return `its merge check ended (${j.state})`;
      // A pause's time never counts: the same stored floor the reconcile uses for the row's start.
      const projectId = str(ref.projectId) ?? t.projectId;
      const [floor] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, `line_pause_floor:${projectId}`));
      const floorAt = Date.parse((floor?.value as { at?: string } | undefined)?.at ?? "");
      const from = new Date(Math.max(row.startedAt.getTime(), Number.isFinite(floorAt) ? floorAt : 0));
      const expectedMs = await expectedMergeCheckMs(db, row.companyId, now);
      return now.getTime() - from.getTime() <= expectedMs * MERGE_SLOT_STALL_FACTOR ? "it is within the allowed full-check time" : null;
    },
    fixer: async (db, row) => (await infraEngineer(db, row.companyId))?.id ?? null,
    blocksOwner: async () => false,
    faultKey: (row) => `merge-slot-stalled:${str(refOf(row).slotTicketId) ?? row.subject}`,
    async words(db, row, now) {
      const ref = refOf(row);
      const ticketId = str(ref.slotTicketId) ?? row.subject;
      const who = await slotTicketName(db, ticketId);
      const phase = str(ref.phase) ?? "merge check";
      const expectedMs = typeof ref.expectedMin === "number" ? ref.expectedMin * 60_000 : await expectedMergeCheckMs(db, row.companyId, now ?? row.dueAt);
      const expectedMin = Math.round(expectedMs / 60_000);
      const at = now ?? row.dueAt;
      const ran = Math.max(0, Math.round((at.getTime() - row.startedAt.getTime()) / 60_000));
      const allowedMin = Math.round((expectedMs * MERGE_SLOT_STALL_FACTOR) / 60_000);
      return `${who} is in a merge slot in phase "${phase}" and its merge check has been running for ${ran} minutes, past the ${allowedMin} minutes allowed; a full merge check usually takes about ${expectedMin} minutes. Look at its check output, its runner and server_status before anything is moved.`;
    },
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
    ticketOf: async (_db, row) => str(refOf(row).slotTicketId) ?? row.subject,
  },

  // Section 10 row 1: the stored queue length has been higher than 3 passes before on 3 passes in a row and the oldest waiting
  // check has waited over 60 minutes, whatever the slots are doing. While an update wait is the stated cause it folds into that
  // wait's fault (same key, never the owner), so one cause is one card.
  "queue-growing": {
    dueAfterMin: 0,
    actByMin: 30,
    source: "adapter",
    closesWhen: "the check queue has stopped growing (or, where the alert names an update wait, once that wait is over)",
    settlesLater: true, // the queue has to drain
    async met(db, row, { now }) {
      return queueGrowthOverReason(db, row.companyId, now);
    },
    fixer: async (db, row) => (await infraEngineer(db, row.companyId))?.id ?? null,
    blocksOwner: async (_db, row, _now, ctx) => (refOf(row).updateWait ? false : ctx?.ownerHeld ? ctx.ownerHeld(row.companyId, null) : false),
    faultKey: (row) => {
      const w = refOf(row).updateWait as { waitKind?: string; since?: string } | undefined;
      return w?.waitKind && w.since ? `update-wait:${w.waitKind}:${w.since}` : `queue-growing:${row.companyId}`;
    },
    words: async (_db, row) => str(refOf(row).words) ?? "The check queue keeps growing.",
    clearWhen: (row) => {
      const w = refOf(row).updateWait as { waitKind?: string; since?: string } | undefined;
      return w?.waitKind && w.since ? { kind: "updateWaitGone", waitKind: w.waitKind, since: w.since } : { kind: "queueGrowthOver", companyId: row.companyId };
    },
  },

  // BOS-3743 / BOS-4085: a pre-review check has waited past QUICK_CEILING_MIN, the longest wait the line promises. One card per
  // company, naming the oldest such check and its minutes when raised; it clears only once no queued pre-review check for the
  // company is still past QUICK_CEILING_MIN (respecting any update-hold floor), so a draining backlog does not close and re-wake
  // on every job start.
  "quick-check-overdue": eventRule({
    actByMin: 30,
    fixer: "infra",
    closesWhen: "no queued quick check has waited past the longest wait the check queue promises",
    settlesLater: true, // the overdue checks have to get their turn
    key: (row) => `quick-check-overdue:${row.companyId}`,
    clearWhen: (row) => ({ kind: "quickChecksWithinCeiling", companyId: row.companyId }),
    fallback: "A quick check has waited past the longest wait the check line promises.",
  }),

  // Section 4 A and section 10 row 2: the same failing check line on 2 or more tickets in 2 hours, none of whose branches
  // changed the failing file (check-failure-key.ts decides). One fault to the infra engineer; the tickets are held on it.
  "shared-check-failure": eventRule({
    actByMin: 60,
    fixer: "infra",
    closesWhen: "no check has failed with that line for 30 minutes and no ticket is still held on this fault",
    settlesLater: true, // 30 quiet minutes after the fix
    key: (row, ref) => str(ref.key) ?? `shared-check-failure:${row.subject}`,
    clearWhen: (row, ref) => ({ kind: "checkFailureQuiet", companyId: row.companyId, key: str(ref.key) ?? row.subject }),
    owner: async (row, ref, ctx) => (ref.signedOffHeld === true && ctx?.ownerHeld ? ctx.ownerHeld(row.companyId, null) : false),
    fallback: "The same check failure is on several tickets.",
  }),

  // BOS-4262: a gate fault no branch caused (refused push to the git host, or runner machine fault) stops the merge queue
  // after the first failure under one shared-fault card instead of raising one card per ticket. Push refusals start directly
  // with the owner (toOwner: true); runner machine faults start with the infra engineer and can climb to the owner.
  "shared-gate-fault": eventRule({
    actByMin: 60,
    fixer: "infra",
    closesWhen: "a merge push succeeds again",
    settlesLater: true, // the next 5-minute probe or merge push has to succeed after the fix
    key: (row, ref) => str(ref.key) ?? `shared-gate-fault:${row.subject}`,
    clearWhen: (row, ref) => ({ kind: "gateFaultCleared", companyId: row.companyId, projectId: str(ref.projectId) ?? row.subject, key: str(ref.key) ?? `shared-gate-fault:${row.subject}`, push: str(ref.push) ?? null }),
    owner: async () => true,
    fallback: "The merge queue is paused because a gate fault stopped pushes to the git host.",
  }),

  // Item 7: the project's main failed its own check. Never raised from a branch's failure.
  "main-red": eventRule({
    actByMin: 30,
    fixer: "infra",
    closesWhen: "main passes its own check again",
    settlesLater: true, // the fix has to merge and main's check run again
    key: (row) => `main-red:${row.subject}`,
    clearWhen: (row) => ({ kind: "mainGreen", projectId: row.subject }),
    fallback: "Main failed its own check.",
  }),

  // The five existing alarms, folded in (detection code kept; each raises here instead of waking or paging by itself).
  "merge-failures": eventRule({
    actByMin: 60,
    fixer: "ceo",
    closesWhen: "no merge has failed for that reason for 30 minutes",
    key: (row) => `merge:${row.subject}`,
    clearWhen: (row) => ({ kind: "mergeFailuresCalm", companyId: row.companyId, reason: row.subject }),
    fallback: "Merges keep failing for the same reason.",
  }),
  "merge-line-stalled": eventRule({
    actByMin: 60,
    fixer: "ceo",
    closesWhen: "the merge queue is moving again",
    key: (row) => `merge-stall:${row.subject}`,
    clearWhen: (row, ref) => ({ kind: "mergeStallGone", projectId: str(ref.projectId) ?? row.subject, cause: str(ref.cause) ?? "" }),
    fallback: "The merge queue has stalled.",
  }),
  "landing-turn-late": eventRule({
    actByMin: 60,
    fixer: "ceo",
    closesWhen: "the ticket no longer holds the turn to merge",
    key: (row) => `landing-turn:${row.subject}`,
    clearWhen: (row) => ({ kind: "landingTurnEnded", companyId: row.companyId, ticketId: row.subject }),
    fallback: "A landing turn is taking much longer than usual.",
  }),
  "idle-check-slot": eventRule({
    actByMin: 30,
    fixer: "infra",
    closesWhen: "the queued check has been taken",
    key: (row, ref) => `idle-slot:${str(ref.machine) ?? "machine"}:${row.subject}`,
    clearWhen: (row) => ({ kind: "checkJobTaken", jobId: row.subject }),
    fallback: "A check slot is free and not taking a queued check.",
  }),
  "line-holder-sent-back": eventRule({
    actByMin: 60,
    fixer: "ceo",
    closesWhen: "the ticket has merged",
    key: (row) => `line-holder:${row.subject}`,
    clearWhen: (row) => ({ kind: "ticketMerged", ticketId: row.subject }),
    fallback: "The ticket that holds the merge queue was sent back.",
  }),
  // BOS-4010: after a server start the restart cap (sweeps.ts resumeMergesOnPromotion) held an approved merge for over
  // RESTART_CAP_MAX_HOLD_MIN. Boss Man has started it anyway by then, so the card reports a cap that did not free its places,
  // for the infra engineer to look at; it closes when the ticket merges. That is meant: the card's words name the restarted merges
  // that held the places when it was raised (sweeps.ts raiseCapHeld), and the merge line keeps their rows, so a card that closed
  // before anyone read it loses nothing, and a self-healed hold does not climb the ladder to the CEO and owner.
  "restart-cap-held": eventRule({
    actByMin: 60,
    fixer: "infra",
    closesWhen: "the ticket has merged",
    settlesLater: true, // the merge Boss Man started has to finish
    key: (row) => `restart-cap:${row.subject}`,
    clearWhen: (row) => ({ kind: "ticketMerged", ticketId: row.subject }),
    fallback: "A merge waited over an hour to restart after a server update.",
  }),
};

/** The checks a ClearWhen of the line kinds makes (alert-clearing.ts calls this for each of its new shapes). */
export async function lineClearReason(
  db: Db,
  c: Extract<ClearWhen, { kind: "checkFailureQuiet" | "mergeStallGone" | "checkJobTaken" | "mainGreen" | "queueGrowthOver" | "quickChecksWithinCeiling" | "gateFaultCleared" }>,
  now: Date,
  deps: { mergeStallStanding?: (projectId: string, cause: string) => boolean; updateWaits?: () => Promise<ActiveWait[]>; cardCreatedAt?: Date },
): Promise<string | null> {
  switch (c.kind) {
    case "checkFailureQuiet": {
      // A ticket held on this fault runs no checks, so it writes no failure rows: quiet is then no proof the machine is fixed. While
      // any open hold still waits on an open card of this key the card stays open, to be closed by the fixer's answer (and climb
      // the ladder to the CEO and owner if nobody does). Closing it would retry every held ticket into the same failure.
      const [held] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(reviewHoldWaits)
        .innerJoin(reviewHolds, eq(reviewHolds.id, reviewHoldWaits.holdId))
        .innerJoin(decisions, eq(decisions.id, reviewHoldWaits.blockerDecisionId))
        .where(and(eq(reviewHolds.status, "open"), eq(decisions.status, "open"), eq(decisions.companyId, c.companyId), faultHasKindAndKey(decisions.context, "shared-check-failure", c.key)));
      if (Number(held?.n ?? 0) > 0) return null;
      const [r] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(activity)
        .where(and(eq(activity.companyId, c.companyId), eq(activity.kind, "check_failure_key"), gte(activity.at, new Date(now.getTime() - 30 * 60_000)), sql`${activity.detail}->>'key' = ${c.key}`));
      return Number(r?.n ?? 0) === 0 ? "no check has failed with that line for 30 minutes" : null;
    }
    case "mergeStallGone":
      if (!deps.mergeStallStanding) return null;
      return deps.mergeStallStanding(c.projectId, c.cause) ? null : "the stall is over";
    case "checkJobTaken": {
      const [j] = await db.select({ state: checkJobs.state }).from(checkJobs).where(eq(checkJobs.id, c.jobId));
      if (!j) return "the queued check is gone";
      return j.state === "queued" ? null : `the queued check is ${j.state === "running" ? "running now" : j.state}`;
    }
    case "mainGreen": {
      const [p] = await db.select({ s: projects.mainState }).from(projects).where(eq(projects.id, c.projectId));
      if (!p) return "the project is gone";
      return p.s === "red" ? null : `main is ${p.s} again`;
    }
    case "queueGrowthOver":
      return queueGrowthOverReason(db, c.companyId, now);
    case "quickChecksWithinCeiling": {
      const waits = await (deps.updateWaits ? deps.updateWaits() : activeWaits(db));
      if (waits.some((w) => blocksClass(w.kind, "quick-check-runner"))) return "quick checks are held for an update";
      const quickFloor = await readUpdateHoldFloor(db, "quick-check-runner");
      // BOS-4463: overdueQuickChecks excludes a background-lane check's lane-age deferral, matching quick-check-overdue.
      if ((await overdueQuickChecks(db, c.companyId, now, quickFloor)).length) return null;
      const cutoff = new Date(now.getTime() - QUICK_CEILING_MIN * 60_000);
      if (quickFloor && quickFloor.getTime() >= cutoff.getTime()) {
        return `no queued quick check has waited past ${QUICK_CEILING_MIN} minutes since the update hold ended`;
      }
      return `no queued quick check has waited past ${QUICK_CEILING_MIN} minutes`;
    }
    case "gateFaultCleared": {
      const since = deps.cardCreatedAt ?? new Date(0);
      // A refused push is over only when that kind of push goes through; a runner-machine fault, when anything lands.
      if (!c.push) {
        const [merged] = await db
          .select({ id: activity.id })
          .from(activity)
          .innerJoin(tickets, eq(tickets.id, activity.ticketId))
          .where(and(eq(activity.companyId, c.companyId), eq(tickets.projectId, c.projectId), eq(activity.kind, MERGE_LINE_KIND), sql`${activity.detail}->>'event' = 'merged'`, gt(activity.at, since)))
          .limit(1);
        if (merged) return "a merge went through, so the merge queue can resume";
      }
      const [pushed] = await db
        .select({ id: activity.id })
        .from(activity)
        .where(and(eq(activity.companyId, c.companyId), eq(activity.kind, GATE_PUSH_OK_KIND), sql`${activity.detail}->>'projectId' = ${c.projectId}`, c.push ? sql`${activity.detail}->>'push' = ${c.push}` : undefined, gt(activity.at, since)))
        .limit(1);
      return pushed ? "a push to the git host succeeded, so the merge queue can resume" : null;
    }
  }
}
