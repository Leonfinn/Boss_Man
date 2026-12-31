// The server-owned check queue (DR-003, BOS-316). Pure database logic: which check runs next, what can be reused,
// and what happened to every job. The runner runs the jobs; nothing here touches a lock file or a process.
//
// Rules the tests pin down:
//  - serving order (see `serving`): jobs fixing main first (BOS-3569), then main re-runs, the merge holding the landing turn
//    (BOS-1762, BOS-1822), gate re-runs, then jobs explicitly moved to the front (BOS-4083) and quick pre-review checks of
//    trusted fixesLive tickets when no merge has waited MERGE_STARVE_MS (BOS-4234, deliberately reversing BOS-3932 for those
//    quick checks while respecting BOS-1519's quick-only scope bound and BOS-3940/BOS-4083 merge-starvation guards), then merge
//    jobs that have waited MERGE_STARVE_MS (BOS-3940; alternating turns with starved, urgent or live-fix pre-review checks on
//    one-slot machines, BOS-4083), then pre-review jobs that have waited QUICK_STARVE_MS or are urgent/fixesMergeCheck (tier 0,
//    BOS-4518), then (on machines with two or more slots)
//    seated merge-queue members (BOS-1504), then the "with the merges" group (every merge job, any pre-review job moved to front,
//    and any non-yielded trusted fixesLive quick pre-review job), then the other pre-review jobs (BOS-3932: a waiting merge
//    check starts before any waiting pre-review check, whatever its age or urgency); inside a group, tier (urgent, ordinary,
//    background lane until it ages, BOS-1803), then oldest. A slot is kept for a waiting quick check (`admits`);
//  - while a project's main is red only jobs fixing main run (merge jobs of other tickets wait, they don't fail); pre-review jobs keep running;
//  - a passed job on the same tree satisfies a request of equal or narrower scope, so the same tree is never checked twice;
//  - a job never leaves the queue without a recorded reason (stuck / cancelled / re-queued all carry one).
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, checkJobLogs, checkJobs, checkWorkers, companies, projects, settings, tickets } from "../db/schema.js";
import { BACKGROUND_LANE_AGE_KEY, checkPriority, isBackgroundLaneTitle, laneAgeMinutes, laneWords, readLaneAgeMinutes } from "./check-gate.js";
import { record } from "./activity.js";
import { checkFailureFacts, checkLogFacts, firstFailingLine, FULL_LOG_RETENTION_DAYS, MAX_CHECK_SQUEEZE, prepareFullLog, squeezeFailures as squeezeFailings, ticketRef, type CheckSqueeze } from "@boss-man/shared";
import { stageLine } from "./check-stage-line.js";
import { softHold } from "./deploy-wait-hold.js";
import { WAIT_RULES, blocksClass } from "./update-waits.js";
import { agedTier, frontWaiting, retierWaiting, setTrainLaneAge, TRAIN_UNPROVEN_CAP, trainView } from "./merge-train.js";
import { landingTurns } from "./landing-turn.js";
import { GATE_RERUN_MARK } from "./ci-flake.js";
import { mainCiFailures } from "./main-ci.js";
import { failingTestFiles, isMainRerun, MAIN_RED_KIND, MAIN_RERUN_RESULT_KIND, mainRerunFiles, rerunVerdict, sameFile } from "./main-rerun.js";
import { trustedLiveFixTicketIds } from "./ceo-check-watch.js";

/** BOS-2453: the merge gate's re-run of the test files GitHub CI failed (gateRerunCommand), which starts at the front. */
export const isGateRerun = (j: Pick<CheckJob, "kind" | "command">) => j.kind === "merge" && !!j.command?.startsWith(GATE_RERUN_MARK);

export const CHECK_SLOTS_KEY = "check_slots";
/** The merge train switch (BOS-1366): approved tickets land in order, each checked on main plus the ones ahead. Off by default. */
export const MERGE_TRAIN_KEY = "merge_train";
/** BOS-3859: optional override of how many seated train members may be unproven at once (default TRAIN_UNPROVEN_CAP). */
export const MERGE_TRAIN_UNPROVEN_CAP_KEY = "merge_train_unproven_cap";
/**
 * BOS-1503: the old "legacy or server" switch. The server queue is the only mode now and nothing reads this row; a migration
 * sets it to "server" so a previous server version switched back in by blue/green still runs the queue. Tests seed it.
 */
export const CHECK_QUEUE_MODE_KEY = "check_queue_mode";
export const DEFAULT_CHECK_SLOTS = 1;
/** Why a queued job was cancelled when a newer request of the same ticket replaced it: not a failure, the newer job is the live one. */
export const SUPERSEDED_TEXT = "A newer commit of this ticket was queued for checking, so this older request was dropped.";
/**
 * BOS-3983: why a merge-train member's check was cancelled when the fix for a red main took the train first. Like
 * SUPERSEDED_TEXT, not the ticket's doing: the job lends its place and "Move to front" to the ticket's next merge job.
 */
export const FIX_FIRST_TEXT = "The fix for the broken main lands first, so this merge waits for a place again and its check was stopped.";
/**
 * BOS-4223: why a merge check was cancelled when the CEO or the owner stopped its merge attempt (cancel_merge). A deliberate
 * cancel: it lends no place, and the landing waiting on the job ends as stopped, not as a stuck check.
 */
export const MERGE_CANCELLED_CHECK_TEXT = "The merge attempt was stopped, so its merge check was stopped too and its check slot freed.";
/**
 * Upper bound for check_slots. The runner enforces its own slot count (BOSSMAN_CHECK_SLOTS) on every job too (BOS-805), so a
 * check_slots above it only means jobs wait in the runner's line: the effective limit is the smaller of the two. The server
 * doesn't know the runner's count, so the Settings → Checks line must say so rather than clamp.
 */
export const MAX_CHECK_SLOTS = 8;
/** A running job that prints nothing for this long is marked stuck. Waiting in the queue has no limit. */
export const DEFAULT_NO_OUTPUT_MINUTES = 20;

/** BOS-1328: how long after an earlier merge job of a ticket ended its place in line is still handed to the ticket's next merge job. */
export const PLACE_KEEP_MS = 30 * 60_000;

export type CheckKind = "merge" | "pre_review";
export type CheckScope = "quick" | "full";
export type CheckJob = typeof checkJobs.$inferSelect;

const LIVE = ["queued", "running"] as const;
const SCOPE_RANK: Record<string, number> = { quick: 0, full: 1 };
/** A long job is a merge or a full-scope check (about 15 minutes); the rest are quick pre-review checks (a median of about 11 minutes, QUICK_CHECK_MEDIAN_MINUTES in shared). */
const isLong = (j: Pick<CheckJob, "kind" | "scope">) => j.kind === "merge" || j.scope === "full";
/**
 * BOS-3743: the longest a pre-review check lets the merge line's seated members go first (BOS-1511). Past it, it ranks above
 * them, so the next slot that frees on any machine is its. Without it, 5 Dec 18:00-20:30, the runner's 3 slots ran only
 * merges and quick checks shared one worker slot: 18 waited, the oldest 248 minutes. 60 minutes keeps BOS-1511's case (quick
 * checks 35-45 minutes old while the train waited, 14 Nov) and bounds a quick check's wait to about this plus one slot freeing.
 */
export const QUICK_STARVE_MS = 60 * 60_000;
/**
 * BOS-3940: the longest a merge check lets starved pre-review checks go first. 7 Dec 02:12-04:50: a pre-review backlog over an
 * hour deep made every waiting quick check "starved" (QUICK_STARVE_MS), they all ranked above every merge, and two merge checks
 * waited 158 and 154 minutes while nothing landed for 3 hours 20 minutes. A merge that has waited this long now ranks above
 * them, so the next slot that frees is its (a slot frees every few minutes on 5 slots). Half of QUICK_STARVE_MS, because a
 * merge check holds up a whole landing and the tickets behind it, and there are few of them (the train caps how many are live).
 */
export const MERGE_STARVE_MS = 30 * 60_000;
/**
 * BOS-3743: the longest wait the line promises a pre-review check: QUICK_STARVE_MS, then up to 30 minutes for a slot to free
 * (merge checks run 40-65 minutes; with several slots one frees far sooner). Past it the ledger raises quick-check-overdue.
 */
export const QUICK_CEILING_MIN = 90;

export type EnqueueInput = {
  companyId: string;
  projectId: string;
  ticketId: string;
  kind: CheckKind;
  scope?: CheckScope;
  commit: string;
  tree: string;
  /** BOS-4943: the merge-queue base commit (`prep.targetSha`) for merge jobs built by `prepare()`; ignored for pre-review jobs and never set when lifting a queued pre-review job. */
  mergeBase?: string | null;
  /** BOS-4943: the git tree of `mergeBase` when stacked on a merge-queue member (`train.treeOf(base)`), so a server restart that rebuilds identical code with a new commit timestamp still reuses the queued, running or passed job; ignored when `mergeBase` is null or for pre-review jobs. */
  mergeBaseTree?: string | null;
  command?: string | null;
  priority?: number;
  fixesMain?: boolean;
  requestedBy?: string | null;
  /** BOS-2218: a retry after an out-of-memory loss: not on this machine (MACHINE_RUNNER or a worker id) while another is up; keeps `placeAt` as its queue time. */
  avoidMachine?: string;
  placeAt?: Date;
};

/** BOS-2218: `avoidMachine` / `othersUp` key for the company runner; a check worker's key is its id. */
export const MACHINE_RUNNER = "runner";
/**
 * BOS-2225: whether a retry may be steered off this machine. A plain boolean says another machine is up; a function says,
 * per job, whether another machine would really accept that job (it takes that kind, can get the code, is not draining).
 */
export type OthersUp = boolean | ((job: CheckJob, thisKey: string) => boolean);
/** The dispatcher's per-job rules: the code a machine could not get (BOS-1436), and `OthersUp`. */
export type MachineRules = { skip?: (jobId: string, thisKey: string) => boolean; othersUp?: OthersUp };

/** Does a claim by this machine consider the job at all? The claim and `mergeRoom` both ask this (BOS-4671). */
function offeredHere(j: CheckJob, thisKey: string, rules: MachineRules): boolean {
  if (rules.skip?.(j.id, thisKey)) return false;
  return !(j.avoidMachine === thisKey && (typeof rules.othersUp === "function" ? rules.othersUp(j, thisKey) : !!rules.othersUp));
}

export type EnqueueResult = { job: CheckJob; reused: "passed" | "live" | null };

/** BOS-1435: the machine a job runs on. A runner id (or null, as before), or a check worker. */
export type Machine = string | null | { workerId: string };
const isWorker = (m: Machine): m is { workerId: string } => typeof m === "object" && m !== null;

/**
 * BOS-1602: which kinds of check a machine takes, set by the owner per machine (the company runner in one setting, each
 * worker on its row). "checks" means pre-review checks (quick, and the rare full one an agent is told to ask for).
 */
export const MACHINE_TAKES = ["both", "merge", "checks"] as const;
export type MachineTakes = (typeof MACHINE_TAKES)[number];
/** `mergeKept`: with takes "both", how many of the machine's slots only ever run merge checks; the rest take either kind. */
export type SlotPolicy = { takes: MachineTakes; mergeKept: number };
/** Nothing set: every slot takes either kind, and the DR-056 / BOS-1264 last-slot rule applies, exactly as before BOS-1602. */
export const DEFAULT_SLOT_POLICY: SlotPolicy = { takes: "both", mergeKept: 0 };
export const RUNNER_SLOT_POLICY_KEY = "check_runner_slot_policy";
export const isDefaultPolicy = (p: SlotPolicy) => p.takes === "both" && p.mergeKept <= 0;

/** How a machine's slots split: kept for merges (or a merges-only machine), checks only, and either kind. */
export function slotShape(limit: number, p: SlotPolicy): { mergeOnly: number; checkOnly: number; either: number } {
  if (p.takes === "merge") return { mergeOnly: limit, checkOnly: 0, either: 0 };
  if (p.takes === "checks") return { mergeOnly: 0, checkOnly: limit, either: 0 };
  // Clamped here, not only when saved: a worker can report fewer slots than the owner set.
  const kept = Math.min(Math.max(0, Math.floor(p.mergeKept)), limit);
  return { mergeOnly: kept, checkOnly: 0, either: limit - kept };
}

/** Running jobs on one machine: merge checks, pre-review checks, and how many of those are full scope. */
export type SlotUse = { merge: number; check: number; longCheck: number };
/** One ready machine's slots for the company-wide quick-check reserve (BOS-4581): the runner uses key MACHINE_RUNNER. */
export type SlotMachine = { key: string; limit: number; policy: SlotPolicy };

/** BOS-4581: how many of a machine's free slots can still run a quick pre-review check. */
export function freeQuickSlots(limit: number, p: SlotPolicy, u: SlotUse): number {
  const s = slotShape(limit, p);
  if (s.checkOnly > 0) return Math.max(0, s.checkOnly - u.check);
  const mergeInEither = Math.max(0, u.merge - s.mergeOnly);
  return Math.max(0, s.either - mergeInEither - u.check);
}

/**
 * BOS-1602: may this machine start this job now? Merges fill kept slots first, then either slots; pre-review checks use a
 * checks-only machine or an either slot. Slots have no identity, so a running merge counts as in a kept slot while one is free.
 *
 * How this combines with DR-056 / BOS-1264 (a long job may not take the last slot while a quick check waits):
 *  - default machine (both, none kept): unchanged, the rule applies to its whole limit from two slots up;
 *  - machine with kept slots: merges already have their own slots, so the rule applies to the either slots and keeps the
 *    last free one for a waiting quick check even when there is only one (that is the "either" slot's point);
 *  - checks-only machine: the rule still holds between full and quick pre-review checks;
 *  - merges-only machine: no quick check can wait for it, so no reserve.
 * A merge that fixes main is exempt from the reserve, as before. Neither kind starves while the reserve applies: a job is
 * refused only when every slot it may use is busy, or a long job wants the last free either slot that a quick check needs
 * (and quick checks finish in minutes).
 *
 * `dedicatedOnly` (the dispatcher's first pass): only kept slots, merges-only and checks-only machines, so a quick check goes
 * to a checks-only machine before an either slot and a merge to a kept slot before an either slot.
 * `lastQuickSlot` (BOS-4581): this merge would take the last free slot in the company that can run a quick pre-review check,
 * so a non-fixesMain merge leaves it open for incoming quick checks even when none is waiting yet. `claimOnWhy` only sets it
 * when another ready machine could really take the merge or the company has 2+ quick-capable slots, so a lone quick-capable
 * slot can never hold a merge that has nowhere else to run.
 */
export function admits(limit: number, p: SlotPolicy, use: SlotUse, j: Pick<CheckJob, "kind" | "scope" | "fixesMain">, opts: { quickWaits: boolean; dedicatedOnly?: boolean; lastQuickSlot?: boolean }): boolean {
  if (use.merge + use.check >= limit) return false;
  const s = slotShape(limit, p);
  const long = isLong(j);
  if (j.kind === "merge") {
    if (use.merge < s.mergeOnly) return true;
  } else if (s.checkOnly > 0) {
    // A checks-only machine: DR-056 between full and quick pre-review checks.
    return !(long && opts.quickWaits && limit >= 2 && use.longCheck >= limit - 1);
  }
  if (opts.dedicatedOnly || s.either === 0) return false;
  if (j.kind === "merge" && !j.fixesMain && opts.lastQuickSlot) return false;
  const mergeInEither = Math.max(0, use.merge - s.mergeOnly);
  if (mergeInEither + use.check >= s.either) return false;
  if (long && opts.quickWaits && !j.fixesMain && s.either >= (s.mergeOnly > 0 ? 1 : 2) && mergeInEither + use.longCheck >= s.either - 1) return false;
  return true;
}

/**
 * BOS-4581: with 2 or more check slots, a merge that does not fix main leaves the last free slot that could run a quick
 * check open for one. The claim and `mergeRoom` both ask this, so a slot kept this way never reads as left empty (BOS-4671).
 */
function keepsQuickSlot(
  j: Pick<CheckJob, "kind" | "fixesMain">,
  here: Pick<SlotMachine, "limit" | "policy">,
  company: { machines: SlotMachine[]; useOf: (m: SlotMachine) => SlotUse; quickWaits: boolean; mergesRunning: number; otherCanTake: () => boolean },
): boolean {
  if (j.kind !== "merge" || j.fixesMain) return false;
  const { machines, useOf } = company;
  const totalSlots = machines.reduce((n, m) => n + m.limit, 0);
  const quickCapacity = machines.reduce((n, m) => n + freeQuickSlots(m.limit, m.policy, { merge: 0, check: 0, longCheck: 0 }), 0);
  if (totalSlots < 2 || quickCapacity < 1) return false;
  // BOS-4581 (Jane): a lone quick-capable slot on a machine with no merge-only slot may hold a merge only when another
  // ready machine can really take it; otherwise the runner with 1 slot plus a merge-only worker that can't get the code
  // (or is avoided) would deadlock. A machine with a kept merge slot already has somewhere for its merges to run.
  if (quickCapacity < 2 && slotShape(here.limit, here.policy).mergeOnly === 0 && !company.otherCanTake()) return false;
  // BOS-4581 (Jane): never hold a company's first merge (count its running merges plus those claimed in this pass).
  // A shared worker kept busy by another company must not leave this company's runner idle with no alarm.
  if (company.mergesRunning === 0) return false;
  if (!company.quickWaits) return machines.reduce((n, m) => n + freeQuickSlots(m.limit, m.policy, useOf(m)), 0) <= 1;
  // Long jobs already occupying quick-capable slots across the company, the company-wide form of DR-056's last-slot count.
  const longQuickUsed = machines.reduce((n, m) => {
    const s = slotShape(m.limit, m.policy);
    const u = useOf(m);
    return n + (s.checkOnly > 0 ? u.longCheck : Math.max(0, u.merge - s.mergeOnly) + u.longCheck);
  }, 0);
  return longQuickUsed >= quickCapacity - 1;
}

/** Normalise a stored or posted policy; anything unknown reads as the default. */
export function readPolicy(v: unknown): SlotPolicy {
  const o = (v && typeof v === "object" ? v : {}) as { takes?: unknown; mergeKept?: unknown };
  const takes = MACHINE_TAKES.includes(o.takes as MachineTakes) ? (o.takes as MachineTakes) : "both";
  const kept = Number(o.mergeKept);
  return { takes, mergeKept: takes === "both" && Number.isInteger(kept) && kept > 0 ? Math.min(kept, MAX_CHECK_SLOTS) : 0 };
}

/** R46 (BOS-1814): why a machine with a free slot did not take a queued job it could take. `expected`: the owner already sees this reason elsewhere (a server-update pause, their own machine setting), so no alarm. */
export type CheckDecline = { jobId: string; ticketId: string; kind: CheckJob["kind"]; scope: CheckJob["scope"]; code: "update_hold" | "machine_policy" | "reserve" | "slot_rules" | "no_code" | "not_ready"; text: string; expected: boolean };
export type ClaimResult = { jobs: CheckJob[]; declined: CheckDecline | null };
const declineOf = (j: CheckJob, code: CheckDecline["code"], text: string, expected: boolean): CheckDecline => ({ jobId: j.id, ticketId: j.ticketId, kind: j.kind, scope: j.scope, code, text, expected });

/** One machine as the queue view sees it, for "why it waits" (BOS-1602). */
export type MachineView = { workerId: string | null; limit: number; policy: SlotPolicy };

export type MergeRoom = { free: boolean; fullAt: Date | null; queued: Map<string, Date | null>; waitingOnBusy: boolean };

export function checkQueue(db: Db) {
  async function slots(): Promise<number> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, CHECK_SLOTS_KEY));
    const n = Number(row?.value);
    return Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_CHECK_SLOTS) : DEFAULT_CHECK_SLOTS;
  }

  /** The owner's slot count (Settings → Server and runner → Limits and checks, BOS-798). Owner-only routes call this; no agent tool does. */
  async function setSlots(n: number): Promise<void> {
    if (!Number.isInteger(n) || n < 1 || n > MAX_CHECK_SLOTS) throw new Error(`Check slots must be a whole number from 1 to ${MAX_CHECK_SLOTS}.`);
    await db.insert(settings).values({ key: CHECK_SLOTS_KEY, value: n }).onConflictDoUpdate({ target: settings.key, set: { value: n } });
  }

  /** BOS-1602: the company runner's split (one setting for every company's runner, like check_slots). */
  async function runnerPolicy(): Promise<SlotPolicy> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, RUNNER_SLOT_POLICY_KEY));
    return readPolicy(row?.value);
  }

  async function setRunnerPolicy(p: SlotPolicy): Promise<void> {
    const value = readPolicy(p);
    await db.insert(settings).values({ key: RUNNER_SLOT_POLICY_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  }

  /** Queue a check, or hand back the job that already answers the request. */
  async function enqueue(input: EnqueueInput): Promise<EnqueueResult> {
    // One enqueue at a time (the lock is held to the end of the transaction), so a pre-review and a merge request for the same
    // tree cannot both see "nothing queued" and both insert.
    return db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"check_jobs_enqueue"}))`);
      return enqueueIn(tx as unknown as Db, input);
    });
  }

  /**
   * BOS-1328: a ticket's place in the merge line: the earliest queue time of its merge jobs still live or ended in the last
   * PLACE_KEEP_MS (failed or stuck ones never count, so a fixed branch queues as new), plus its "move to front" (BOS-1384).
   * The merge train (BOS-1366) seats tickets by the same place.
   */
  async function mergePlace(db: Db, ticketId: string): Promise<{ at: Date | null; front: { at: Date; by: string | null } | null }> {
    const since = Date.now() - PLACE_KEEP_MS;
    // BOS-1516: a Priority 1 ticket (the owner's urgent switch) keeps its place after a send-back: its earlier merge jobs count
    // whatever their end (failed, stuck, cancelled) and however long ago, so it returns where it was, not at the back of the line.
    const [mark] = await db.select({ p1: tickets.urgentByOwner, urgent: tickets.urgent }).from(tickets).where(eq(tickets.id, ticketId));
    const keepAll = !!mark?.p1 && !!mark.urgent;
    const states = keepAll ? ["queued", "running", "passed", "cancelled", "failed", "stuck"] : ["queued", "running", "passed", "cancelled"];
    const earlier = (await db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "merge"), inArray(checkJobs.state, states as Array<CheckJob["state"]>)))).filter(
      // A cancel lends its place only when it was the "newer commit" drop (main moved or a restart) or the move back for a red
      // main's fix (BOS-3983); a deliberate cancel does not.
      (j) => keepAll || j.state === "queued" || j.state === "running" || (j.endedAt && j.endedAt.getTime() >= since && (j.state === "passed" || j.reason === SUPERSEDED_TEXT || j.reason === FIX_FIRST_TEXT)),
    );
    let at: Date | null = null;
    let front: { at: Date; by: string | null } | null = null;
    for (const j of earlier) if (!at || j.queuedAt < at) at = j.queuedAt;
    for (const j of earlier) if (j.frontAt && (!front || j.frontAt > front.at)) front = { at: j.frontAt, by: j.frontBy };
    return { at, front };
  }

  async function enqueueIn(db: Db, input: EnqueueInput): Promise<EnqueueResult> {
    const scope = input.scope ?? "full";
    // A pass on the same tree with an equal or wider scope answers the request, whatever kind asked for it.
    const sameTree = await db
      .select()
      .from(checkJobs)
      .where(and(eq(checkJobs.projectId, input.projectId), eq(checkJobs.tree, input.tree), inArray(checkJobs.state, ["passed", "queued", "running"])))
      .orderBy(asc(checkJobs.queuedAt));
    // The same command must have passed: a quick script, or the first of several merge commands, never stands in for another.
    const wide = (j: CheckJob) => (SCOPE_RANK[j.scope] ?? 0) >= SCOPE_RANK[scope]! && (j.command ?? null) === (input.command ?? null);
    // BOS-1043: only merge jobs are dispatched with the owner's private-details list, so a merge request is answered only by a
    // merge-kind job. A pass or running job of another kind was scanned without the list and must not stand in for the gate.
    // (A queued job lifted to merge below is dispatched as merge, so it does get the list.)
    const listScanned = (j: CheckJob) => input.kind !== "merge" || j.kind === "merge";
    // BOS-4943: a merge job with a non-null mergeBase narrowed its web browser tests to that base, so it can only answer
    // a merge request with the same base (either the same base commit SHA, e.g. main's tip, or the same base tree content
    // when a server restart re-prepared identical code ahead in the merge queue with a new commit timestamp). An un-narrowed
    // job (mergeBase === null) compared against origin/main and still covers the whole tree. Pre-review requests want an
    // un-narrowed check (wantMergeBase === null), so a narrowed merge job never answers them either.
    const wantMergeBase = input.kind === "merge" ? (input.mergeBase ?? null) : null;
    let wantMergeBaseTree = wantMergeBase ? (input.mergeBaseTree ?? null) : null;
    // BOS-4943: after a restart-rebuilt member ahead lands on main, a second restart prepares the ticket behind as head
    // on main (wantMergeBase = landed commit, wantMergeBaseTree = null). If any candidate on this tree still carries the
    // old base commit with a mergeBaseTree, resolve wantMergeBase's tree from projects.mainStateTree when mainStateCommit
    // matches wantMergeBase exactly so queued, running and passed checks stay reusable across any number of restarts.
    if (
      wantMergeBase !== null &&
      wantMergeBaseTree === null &&
      sameTree.some((j) => j.mergeBase !== null && j.mergeBase !== wantMergeBase && j.mergeBaseTree !== null)
    ) {
      const [proj] = await db
        .select({ commit: projects.mainStateCommit, tree: projects.mainStateTree })
        .from(projects)
        .where(eq(projects.id, input.projectId));
      if (proj?.commit === wantMergeBase && proj.tree) wantMergeBaseTree = proj.tree;
    }
    const sameBase = (j: CheckJob) =>
      j.mergeBase === null ||
      (wantMergeBase !== null &&
        (j.mergeBase === wantMergeBase ||
          (j.mergeBaseTree !== null && wantMergeBaseTree !== null && j.mergeBaseTree === wantMergeBaseTree)));
    const passed = sameTree.find((j) => j.state === "passed" && wide(j) && listScanned(j) && sameBase(j));
    if (passed) return { job: passed, reused: "passed" };
    // The same ticket already has a live job on this tree that can answer: it is the answer (BOS-1412). Asking again
    // for code that is already waiting must never cancel or re-queue it: the agent re-reading its own position used to
    // send the job to the back of a long line. It must be wide enough, cover the same mergeBase, and for a merge request
    // be list-scanned unless it is still queued (it gets lifted to merge below, so it does get the list).
    const live = sameTree.find((j) => j.ticketId === input.ticketId && j.state !== "passed" && wide(j) && (listScanned(j) || j.state === "queued") && sameBase(j));
    if (live) {
      // A merge request lifts a live pre-review job on the same tree to merge, so the gate's wait is not spent behind quick checks.
      // BOS-1390: the lift is guarded on state = 'queued' too. A pump holds a different lock (check_jobs_claim), so it can claim
      // the job between the read above and this UPDATE; without the guard that running job would become a merge-kind job the
      // merge reuses as "live", never having been scanned with the owner's list. No row means it was claimed: fall through and
      // queue a fresh merge job, which the gate dispatches with the list.
      if (input.kind === "merge" && live.kind !== "merge" && live.state === "queued") {
        // BOS-4943: leave mergeBase null on a lifted pre-review job — its commit is still the ticket's own branch commit
        // (which may be a merge of origin/main), not a merge-queue commit built by prepare().
        const [lifted] = await db
          .update(checkJobs)
          .set({ kind: "merge", fixesMain: live.fixesMain || !!input.fixesMain })
          .where(and(eq(checkJobs.id, live.id), eq(checkJobs.state, "queued")))
          .returning();
        if (lifted) return { job: lifted, reused: "live" };
      } else if (
        input.kind === "merge" &&
        live.kind === "merge" &&
        live.state === "queued" &&
        wantMergeBase !== null &&
        live.mergeBase !== null &&
        live.mergeBase !== wantMergeBase
      ) {
        // BOS-4943: a queued narrowed merge job reused via mergeBaseTree moves commit and mergeBase together (like retarget),
        // keeping HEAD^1 === BOSSMAN_MERGE_BASE when dispatched and letting later restarts match wantMergeBase directly.
        const [rebased] = await db
          .update(checkJobs)
          .set({ commit: input.commit, mergeBase: wantMergeBase, mergeBaseTree: wantMergeBaseTree })
          .where(and(eq(checkJobs.id, live.id), eq(checkJobs.state, "queued"), eq(checkJobs.kind, "merge")))
          .returning();
        return { job: rebased ?? live, reused: "live" };
      } else {
        return { job: live, reused: "live" };
      }
    }
    // A newer commit of the same ticket replaces its queued job of the same command whose scope is no wider than the new one
    // (never a running one: that one is the runner's to finish or fail). A queued full check is never dropped by a later quick
    // request, so nobody is left waiting for a result that was cancelled without anyone asking.
    const stale = (await db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, input.ticketId), eq(checkJobs.kind, input.kind), eq(checkJobs.state, "queued")))).filter(
      (j) => (SCOPE_RANK[j.scope] ?? 0) <= SCOPE_RANK[scope]! && (j.command ?? null) === (input.command ?? null),
    );
    // BOS-1328: a merge job that replaces an earlier merge job of the same ticket (main moved, so the tree changed; or a restart
    // started the landing again) keeps the earlier job's place in line. Only jobs still live or ended in the last PLACE_KEEP_MS
    // count, and failed or stuck ones never do, so a fixed branch queues as new.
    let inheritedAt: Date | null = null;
    let inheritedFront: { at: Date; by: string | null } | null = null;
    if (input.kind === "merge") ({ at: inheritedAt, front: inheritedFront } = await mergePlace(db, input.ticketId));
    if (stale.length)
      await db
        .update(checkJobs)
        .set({ state: "cancelled", reason: SUPERSEDED_TEXT, endedAt: new Date() })
        .where(inArray(checkJobs.id, stale.map((j) => j.id)));
    const [job] = await db
      .insert(checkJobs)
      .values({
        companyId: input.companyId,
        projectId: input.projectId,
        ticketId: input.ticketId,
        kind: input.kind,
        scope,
        commit: input.commit,
        tree: input.tree,
        mergeBase: wantMergeBase,
        mergeBaseTree: wantMergeBaseTree,
        command: input.command ?? null,
        priority: input.priority ?? 1,
        fixesMain: input.fixesMain ?? false,
        requestedBy: input.requestedBy ?? null,
        ...(input.avoidMachine ? { avoidMachine: input.avoidMachine } : {}),
        ...(input.placeAt ? { queuedAt: input.placeAt } : inheritedAt ? { queuedAt: inheritedAt } : {}),
        ...(inheritedFront ? { frontAt: inheritedFront.at, frontBy: inheritedFront.by } : {}),
      })
      .returning();
    return { job: job!, reused: null };
  }

  /**
   * BOS-1344: main moved while a merge job waited, so the job takes the new merged commit and tree before it starts. One UPDATE
   * guarded on state = 'queued': a job a runner has claimed is never changed under it (null then). The place in line (queuedAt)
   * stays. Nothing here pushes; "finish" still needs the tree to equal the checked one.
   */
  async function retarget(jobId: string, to: { commit: string; tree: string; mergeBase?: string | null; mergeBaseTree?: string | null }): Promise<CheckJob | null> {
    const mergeBase = to.mergeBase ?? null;
    const mergeBaseTree = mergeBase ? (to.mergeBaseTree ?? null) : null;
    const [row] = await db
      .update(checkJobs)
      .set({ commit: to.commit, tree: to.tree, mergeBase, mergeBaseTree })
      .where(and(eq(checkJobs.id, jobId), eq(checkJobs.state, "queued"), eq(checkJobs.kind, "merge")))
      .returning();
    return row ?? null;
  }

  /**
   * BOS-1384: urgency is read from the ticket now, not from the priority stored when the job was queued, so marking a ticket urgent
   * while it waits moves it up at once and clearing it puts it back by its join time (queuedAt is never touched).
   * BOS-1403: a ticket whose assignee holds a background-lane job title gets tier 2, after the ordinary ones.
   */
  async function ticketMarks(ids: string[]): Promise<Map<string, { tier: number; fixesLiveTrusted: boolean }>> {
    const [rows, trusted] = ids.length
      ? await Promise.all([
          db
            .select({ id: tickets.id, urgent: tickets.urgent, fixesMergeCheck: tickets.fixesMergeCheck, fixesLive: tickets.fixesLive, title: tickets.title, agentTitle: agents.title })
            .from(tickets)
            .leftJoin(agents, eq(agents.id, tickets.assigneeAgentId))
            .where(inArray(tickets.id, ids)),
          trustedLiveFixTicketIds(db, ids),
        ])
      : [[], new Set<string>()];
    return new Map(
      rows.map((t) => [
        t.id,
        {
          tier: checkPriority({ urgent: t.urgent, fixesMergeCheck: t.fixesMergeCheck, title: t.title, background: isBackgroundLaneTitle(t.agentTitle) }),
          fixesLiveTrusted: !!t.fixesLive?.trim() && trusted.has(t.id),
        },
      ]),
    );
  }

  /** The queued jobs in serving order, leaving out those a red main holds back. */
  async function servable(now = new Date(), trainFirst = true, crossCompanyYield = false): Promise<CheckJob[]> {
    return (await serving(now, trainFirst, crossCompanyYield)).order;
  }

  /** Why a queued job of a ticket waiting for its train seat is not in the serving order (BOS-1504). */
  const TRAIN_HELD = "waiting for a place in the merge queue";

  /** The serving order, and the queued jobs the merge train holds back (BOS-1504); the rest left out are a red main's. */
  async function serving(now = new Date(), trainFirst = true, crossCompanyYield = false): Promise<{ order: CheckJob[]; trainHeld: Set<string>; liveFixLiftedIds: Set<string> }> {
    const queued = await db.select().from(checkJobs).where(eq(checkJobs.state, "queued"));
    const red = new Set((await db.select({ id: projects.id }).from(projects).where(eq(projects.mainState, "red"))).map((p) => p.id));
    // DR-056: a quick pre-review job that has waited QUICK_AGE_MS sorts with the merges, by queue time, so a long line of quick checks drains.
    // BOS-1519: an urgent (top-tier) or moved-to-front quick check sorts there from the moment it is queued. Otherwise it sorted
    // below every aged quick check for its first QUICK_AGE_MS, so urgency and Move to front did nothing in a long line.
    // BOS-2105: a full pre-review check (request_check scope full) follows the same rule. It used to be left out, so it sat in
    // the last group for good, even when urgent, and started only once every merge and aged quick check had gone. Slot use is
    // unchanged: `admits` still counts it as a long job, so it can't take the slot kept for a waiting quick check.
    // BOS-3932 (7 Dec, nothing landed for 80+ minutes): the aged and urgent pre-review checks used to sort in this group by queue
    // time, so while pre-review checks kept coming every free slot went to an older one and the merge checks waited behind them,
    // 7 deep, with all 5 slots busy. Now only a merge, or a check moved to front by the owner, is in the group; every other
    // pre-review check follows it. Nothing starves: a pre-review check that has waited QUICK_STARVE_MS goes first again (`starved`),
    // and with two or more slots `admits` still keeps the last free slot for a quick check, so the quick checks keep running.
    // BOS-4234 (deliberately reversing BOS-3932 for trusted fixesLive quick pre-review checks): a quick pre-review check of a
    // ticket whose fixesLive mark was set by a trusted role (owner, CEO, manager, or reviewer) joins the moved-to-front group
    // by itself (front = 1, FIFO among itself by tier/queuedAt, below fixesMain, isMainRerun, landing turn, isGateRerun and an
    // explicit Move to front). Scope is restricted to "quick" (matching BOS-1519 so long full checks don't steal long-job slots),
    // and the lift yields whenever any servable merge has waited >= MERGE_STARVE_MS (respecting BOS-3940, BOS-4083 1-slot turn
    // alternation, and other companies' starved merges on shared check workers).
    const liveFixPreReview = (j: CheckJob) => j.kind === "pre_review" && j.scope === "quick" && !!marks.get(j.ticketId)?.fixesLiveTrusted;
    // Cross-company yielding applies only on shared check workers (`crossCompanyYield`): a company's dedicated runner
    // cannot run another company's merges, so another company's late merge must not suppress this company's live-fix lift.
    const liveFixYields = (j: CheckJob) => mergeLateCompanies.has(j.companyId) || (crossCompanyYield && lateMergeCompanies.size > (lateMergeCompanies.has(j.companyId) ? 1 : 0));
    const liveFixLifted = (j: CheckJob) => liveFixPreReview(j) && !liveFixYields(j);
    const withMerges = (j: CheckJob) => j.kind === "merge" || !!j.frontAt || liveFixLifted(j);
    const starved = (j: CheckJob) => j.kind === "pre_review" && now.getTime() - j.queuedAt.getTime() >= QUICK_STARVE_MS;
    // BOS-4518: an urgent (tier 0) pre-review check (urgent or fixesMergeCheck) lifts like a starved one so it goes ahead of
    // starved ordinary and background-lane checks; `ranked` reads the ticket's tier now, so marking a ticket urgent moves it at once.
    const urgentPreReview = (j: CheckJob) => j.kind === "pre_review" && ranked(j) === 0;
    // BOS-1504, merge train on: the train decides which landing goes next, so the queue follows it. A merge job of a ticket still
    // waiting for a seat is held back (it keeps its place: it stays queued, and its landing's own job replaces it once seated). The
    // seated members' merge jobs are served as one block in seat order, at the block's best place: the latest Move to front and
    // the earliest queue time among their queued jobs, and the best tier of every seated ticket (the head's job is usually
    // running already). So a seated background-lane ticket no longer stalls the train. fixesMain jobs keep their own place
    // above everything. With no train in this process (a standby, or no landing since a restart), nothing changes; an old job
    // may then be claimed, and its landing cancels it as a leftover when it re-enqueues.
    // BOS-1511 (no restart needed): a member's job is queued when it is seated, so quick checks that had already aged past
    // QUICK_AGE_MS sorted ahead of it by queue time and the train waited behind a long line of them. With `trainFirst` the
    // seated members rank above the aged-quick group. Quick checks still get a slot: claimOn passes trainFirst only for a
    // machine with two or more slots, where the slots−1 long-job reserve keeps one for them. On a one-slot machine the
    // train would otherwise take the only slot for as long as it has members, so there the DR-056 order stands.
    // BOS-3743: only for QUICK_STARVE_MS. A pre-review check that has waited that long ranks above the seated members again.
    // BOS-3932: the starved lift now holds on a one-slot machine too, since a merge sorts before every other pre-review check.
    // BOS-3940: while a merge check that can run now has itself waited MERGE_STARVE_MS, the starved pre-review checks no longer
    // rank above the merges: every merge goes first, in its usual order, then they do. So a pre-review backlog more than an hour
    // deep can't keep every merge out of every slot for hours (7 Dec, 02:12-04:50), and it ends as soon as the merges have gone.
    // `mergeLateCompanies` is set below, once the train's held-back merges are known.
    // BOS-4518: an urgent (tier 0) pre-review check (urgent or fixesMergeCheck) takes the same lift as a starved one, so
    // when a pre-review backlog is over an hour deep `tier` still puts it ahead of the starved ordinary and lane checks.
    // Without this, every >= QUICK_STARVE_MS pre-review check sorted ahead of a newly queued urgent one for its first hour.
    const lift = (j: CheckJob) =>
      ((starved(j) || urgentPreReview(j)) && !mergeLateCompanies.has(j.companyId)
        ? 2
        : trainFirst && seatOf.has(j.id)
          ? 1
          : 0);
    const views = new Map<string, ReturnType<typeof trainView>>();
    if (queued.some((j) => j.kind === "merge" && !j.fixesMain) && (await train())) for (const j of queued) if (j.kind === "merge" && !views.has(j.projectId)) views.set(j.projectId, trainView(j.projectId));
    const marks = await ticketMarks([...new Set([...queued.map((j) => j.ticketId), ...[...views.values()].flatMap((v) => v?.seated ?? [])])]);
    const prio = (j: CheckJob) => marks.get(j.ticketId)?.tier ?? j.priority;
    // BOS-1803: a background-lane job that has waited the lane age ranks as ordinary, by its queue time (so it can't starve).
    const ageMs = (await laneAgeMinutes(db)) * 60_000;
    const ranked = (j: CheckJob) => agedTier(prio(j), now.getTime() - j.queuedAt.getTime(), ageMs);
    const trainHeld = new Set<string>();
    const seatOf = new Map<string, number>();
    const block = new Map<string, { front: number; tier: number; at: number }>();
    if (views.size) {
      const view = (projectId: string) => views.get(projectId) ?? null;
      for (const j of queued) {
        if (j.kind !== "merge" || j.fixesMain) continue;
        const v = view(j.projectId);
        if (!v) continue;
        if (v.withheld(j.ticketId)) {
          trainHeld.add(j.id);
          continue;
        }
        const seat = v.seated.indexOf(j.ticketId);
        if (seat < 0) continue;
        seatOf.set(j.id, seat);
        const b = block.get(j.projectId);
        const front = j.frontAt?.getTime() ?? 0;
        const at = j.queuedAt.getTime();
        // A seated ticket missing from `marks` (deleted meanwhile) counts as ordinary.
        const tier = b?.tier ?? Math.min(...v.seated.map((id) => marks.get(id)?.tier ?? 1));
        block.set(j.projectId, b ? { front: Math.max(b.front, front), tier, at: Math.min(b.at, at) } : { front, tier, at });
      }
    }
    // One key per job (a plain tuple, so the sort stays consistent): a seated member takes its block's key, then its seat.
    // Built after `mergeLateCompanies` is resolved below so `liveFixLifted` reflects MERGE_STARVE_MS / 1-slot turn alternation.
    // BOS-1822: while a ticket holds its project's landing turn (BOS-1762) every other passed merge of that project waits to
    // push until it lands, so its re-check starts next, below only a fix for a red main. It used to queue at the ticket's
    // own tier and place, and spent up to 14 of the turn's 25 minutes waiting for a slot (18 Nov). The turn is in memory
    // in this process, the one that runs the landings and serves the queue.
    const turn = (j: CheckJob) => j.kind === "merge" && landingTurns.holds(j.projectId, j.ticketId);
    // On a machine with two or more slots (`trainFirst`), the slots−1 long-job reserve keeps a slot for quick checks, so any
    // servable merge aged >= MERGE_STARVE_MS lifts merges ahead of starved and live-fix pre-review checks (BOS-3940, BOS-4234).
    // BOS-4083: on a one-slot machine (`!trainFirst`), keeping `mergeLate` off forever let a >= QUICK_STARVE_MS pre-review
    // backlog starve every merge indefinitely (10 Dec: 4 merges waited 101-207 min while quick checks ran back-to-back). Instead,
    // once a company has both a >= MERGE_STARVE_MS merge and a >= QUICK_STARVE_MS, urgent/fixesMergeCheck or trusted fixesLive
    // pre-review check waiting, alternate turns using its most recently started check: after a pre-review check starts, the next
    // turn goes to a merge; once a merge starts, the next turn returns to the pre-review check, so neither side starves.
    const lateMergeCompanies = new Set<string>();
    for (const j of queued) {
      if (j.kind === "merge" && !j.fixesMain && !trainHeld.has(j.id) && !red.has(j.projectId) && now.getTime() - j.queuedAt.getTime() >= MERGE_STARVE_MS) {
        lateMergeCompanies.add(j.companyId);
      }
    }
    const mergeLateCompanies = new Set<string>();
    if (trainFirst) {
      for (const cid of lateMergeCompanies) mergeLateCompanies.add(cid);
    } else if (lateMergeCompanies.size) {
      for (const cid of lateMergeCompanies) {
        if (!queued.some((j) => j.companyId === cid && (starved(j) || urgentPreReview(j) || liveFixPreReview(j)))) continue;
        const [last] = await db
          .select({ kind: checkJobs.kind })
          .from(checkJobs)
          .where(and(eq(checkJobs.companyId, cid), isNotNull(checkJobs.startedAt)))
          .orderBy(desc(checkJobs.startedAt), sql`${checkJobs.endedAt} desc nulls first`)
          .limit(1);
        if (last?.kind === "pre_review") mergeLateCompanies.add(cid);
      }
    }
    const key = (j: CheckJob) => {
      const seat = seatOf.get(j.id);
      const b = seat === undefined ? undefined : block.get(j.projectId);
      const front = j.frontAt?.getTime() ?? (liveFixLifted(j) ? 1 : 0);
      return b ? { front: b.front, tier: b.tier, at: b.at, seat: seat! } : { front, tier: ranked(j), at: j.queuedAt.getTime(), seat: 0 };
    };
    const keys = new Map(queued.map((j) => [j.id, key(j)]));
    // BOS-2453: the gate's re-run of the test files GitHub CI failed is part of a merge already under way, and small (only the
    // named files), so it starts next after a fix for main and the landing turn, whatever the ticket's own tier. It used to rank
    // at the ticket's tier (read from the ticket, so a background-lane merge's re-run was tier 2): BOS-2365's waited 45 minutes
    // on 24 Nov, hit the re-run's time limit and sent the ticket back. A red main still holds it back like any merge.
    // BOS-3567: a re-run on main's tip of a test two tickets failed decides whether main is broken, and every ticket failing that
    // test waits on its answer, so it starts first, below only a fix for a red main. It is small (the named files only).
    // BOS-4083: explicit Move to front (`frontAt`, or a seated train block's latest `frontAt`) ranks ahead of `lift` (starved
    // pre-review checks and seated train members), while staying below fixesMain, isMainRerun, landing turn and isGateRerun.
    const order = queued
      .filter((j) => !(red.has(j.projectId) && j.kind === "merge" && !j.fixesMain) && !trainHeld.has(j.id))
      .sort((a, b) => {
        const ka = keys.get(a.id)!;
        const kb = keys.get(b.id)!;
        return (
          Number(b.fixesMain) - Number(a.fixesMain) ||
          Number(isMainRerun(b)) - Number(isMainRerun(a)) ||
          Number(turn(b)) - Number(turn(a)) ||
          Number(isGateRerun(b)) - Number(isGateRerun(a)) ||
          kb.front - ka.front ||
          lift(b) - lift(a) ||
          Number(withMerges(b)) - Number(withMerges(a)) ||
          ka.tier - kb.tier ||
          ka.at - kb.at ||
          ka.seat - kb.seat ||
          a.id.localeCompare(b.id)
        );
      });
    const liveFixLiftedIds = new Set(order.filter(liveFixLifted).map((j) => j.id));
    return { order, trainHeld, liveFixLiftedIds };
  }

  /**
   * BOS-1504: the order to re-seat the merge train in after a restart, the way the train admits: tickets with a live merge job
   * of this project, by tier (0 when a live job was moved to the front, else the ticket's check priority), then place (its
   * earliest live merge job), then id. Queue time alone seated background-lane tickets right behind the head.
   */
  async function liveMergeOrder(projectId: string, now = new Date()): Promise<string[]> {
    const live = await db.select().from(checkJobs).where(and(eq(checkJobs.projectId, projectId), eq(checkJobs.kind, "merge"), inArray(checkJobs.state, [...LIVE])));
    const marks = await ticketMarks([...new Set(live.map((j) => j.ticketId))]);
    const ageMs = (await laneAgeMinutes(db)) * 60_000;
    const by = new Map<string, { tier: number; place: number }>();
    for (const j of live) {
      // BOS-1803: an aged background-lane merge re-seats as ordinary, the way the train's own queue ranks it.
      const tier = j.frontAt ? 0 : agedTier(marks.get(j.ticketId)?.tier ?? j.priority, now.getTime() - j.queuedAt.getTime(), ageMs);
      const cur = by.get(j.ticketId);
      by.set(j.ticketId, cur ? { tier: Math.min(cur.tier, tier), place: Math.min(cur.place, j.queuedAt.getTime()) } : { tier, place: j.queuedAt.getTime() });
    }
    return [...by.entries()].sort(([ia, a], [ib, b]) => a.tier - b.tier || a.place - b.place || ia.localeCompare(ib)).map(([id]) => id);
  }

  /** BOS-3192: when this project's merge line became busy: the queue time of its oldest live merge job (null: none live). Seeds the train's stall clock after a restart. */
  async function liveMergeSince(projectId: string): Promise<Date | null> {
    const [row] = await db.select({ at: sql<Date | string | null>`min(${checkJobs.queuedAt})` }).from(checkJobs).where(and(eq(checkJobs.projectId, projectId), eq(checkJobs.kind, "merge"), inArray(checkJobs.state, [...LIVE])));
    return row?.at ? new Date(row.at) : null;
  }

  /**
   * BOS-1384: put a waiting merge next in line (below a fix for a red main). Only a merge job still queued can move; a running one is
   * never touched, and nothing here skips a check: the job runs in full when it is served. Returns the job, or null if none waits.
   * BOS-1519: a queued quick pre-review check moves too (it then sorts with the merges at once, see `serving`). A full pre-review
   * check does not: the ticket asked for quick ones, and a full one holds a long-job slot for 15 minutes or more.
   */
  async function moveToFront(companyId: string, ticketId: string, by: string, reason?: string, now = new Date()): Promise<CheckJob | null> {
    const rows = await db
      .update(checkJobs)
      .set({ frontAt: now, frontBy: by })
      .where(and(eq(checkJobs.companyId, companyId), eq(checkJobs.ticketId, ticketId), or(eq(checkJobs.kind, "merge"), eq(checkJobs.scope, "quick")), eq(checkJobs.state, "queued")))
      .returning();
    for (const row of rows) {
      const what = row.kind === "merge" ? "merge" : "quick check";
      await record(db, { companyId, ticketId, kind: "reorganised", summary: `${by} moved this ${what} to the front of the line${reason ? `: ${reason}` : ""}`, detail: { jobId: row.id, kind: row.kind, by, reason: reason ?? null }, at: now });
    }
    return rows.find((r) => r.kind === "merge") ?? rows[0] ?? null;
  }

  /**
   * BOS-1516: "Move to front" for a ticket still waiting for a merge train seat. It has no check job to mark yet, so the move is
   * made on the train: the ticket is seated ahead of every other waiting ticket (below a merge-line fix). True when it moved,
   * false when it isn't waiting for a seat (not joined yet, already seated, or already first in line). Nothing is skipped: it
   * still runs its whole check once seated.
   * BOS-3879: the move is made with the train's `front` (not `retier(0)`), because an urgent ticket is already tier 0 and the
   * old tier-only raise found nothing to change, so the CEO's prioritise_merge said "nothing to move" for it (BOS-3859, BOS-3873).
   */
  async function moveSeatWaiter(companyId: string, ticketId: string, by: string, reason?: string, now = new Date()): Promise<boolean> {
    const [t] = await db.select({ projectId: tickets.projectId }).from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, companyId)));
    if (!t || !frontWaiting(ticketId)) return false;
    await record(db, { companyId, ticketId, kind: "reorganised", summary: `${by} moved this merge to the front of the merge queue${reason ? `: ${reason}` : ""}`, detail: { by, reason: reason ?? null, where: "train" }, at: now });
    return true;
  }

  /** Give the free slots (per company: one runner each) to the next jobs, marking them running on this runner. Returns what to start. */
  async function claimNext(runnerId: string | null, now = new Date(), companyId?: string, runnerSlots?: number, opts: { dedicatedOnly?: boolean; othersUp?: OthersUp; machines?: SlotMachine[] } = {}): Promise<CheckJob[]> {
    return (await claimNextWhy(runnerId, now, companyId, runnerSlots, opts)).jobs;
  }

  /** `claimNext` with the reason a free runner slot took nothing (R46). */
  async function claimNextWhy(runnerId: string | null, now = new Date(), companyId?: string, runnerSlots?: number, opts: { dedicatedOnly?: boolean; othersUp?: OthersUp; machines?: SlotMachine[] } = {}): Promise<ClaimResult> {
    // BOS-1471: never more than the runner says it runs at once, or the extra jobs show as running while they wait for its slot lock.
    return claimOnWhy(runnerId, Math.min(await slots(), runnerSlots ?? Infinity), now, companyId, undefined, { policy: await runnerPolicy(), dedicatedOnly: opts.dedicatedOnly, othersUp: opts.othersUp, machines: opts.machines });
  }

  /** Running jobs on one machine by kind (see `admits`). */
  async function useOn(d: Db, onMachine: ReturnType<typeof and>): Promise<SlotUse> {
    const [u] = (await d
      .select({
        merge: sql<number>`count(*) filter (where ${checkJobs.kind} = 'merge')::int`,
        check: sql<number>`count(*) filter (where ${checkJobs.kind} <> 'merge')::int`,
        longCheck: sql<number>`count(*) filter (where ${checkJobs.kind} <> 'merge' and ${checkJobs.scope} = 'full')::int`,
      })
      .from(checkJobs)
      .where(and(eq(checkJobs.state, "running"), onMachine))) as [SlotUse];
    return u;
  }
  const machineCond = (worker: string | null, companyId?: string) => (worker ? eq(checkJobs.workerId, worker) : and(isNull(checkJobs.workerId), companyId ? eq(checkJobs.companyId, companyId) : undefined));

  /**
   * BOS-1435: claim for one machine with its own slot limit. A company runner's running jobs are counted per company (worker
   * jobs left out), exactly as before; a check worker's are counted across every company, since its slots are shared.
   */
  async function claimOn(
    machine: Machine,
    limit: number,
    now = new Date(),
    companyId?: string,
    skip?: (jobId: string) => boolean,
    opts: { policy?: SlotPolicy; dedicatedOnly?: boolean; othersUp?: OthersUp; machines?: SlotMachine[] } = {},
  ): Promise<CheckJob[]> {
    return (await claimOnWhy(machine, limit, now, companyId, skip, opts)).jobs;
  }

  /**
   * R46 (BOS-1814): `claimOn` with the reason. When it starts nothing although a queued job exists that this machine could
   * take, `declined` says which job and why, in words from the deciding rule (never a bare empty list). `expected` marks a
   * reason the owner already sees elsewhere (the server-update pause), so the alarm leaves it alone.
   */
  async function claimOnWhy(
    machine: Machine,
    limit: number,
    now = new Date(),
    companyId?: string,
    skip?: (jobId: string) => boolean,
    opts: { policy?: SlotPolicy; dedicatedOnly?: boolean; quickOnly?: boolean; othersUp?: OthersUp; machines?: SlotMachine[] } = {},
  ): Promise<ClaimResult> {
    // A server update waiting for a quiet machine (BOS-420): running jobs finish, queued ones wait (they don't fail).
    // BOS-1748: the hold parks the company runner and every merge check, but a separate check worker still takes quick
    // pre-review checks. The update waits only on merge checks and agent runs (deploy-wait counts nothing on a worker), a
    // worker holds no secrets and does no merges, and a quick check cut off by the restart goes back in line (requeueWorker
    // when its socket drops) and costs about 11 minutes. Holding them back gained nothing and left the worker idle for up to 3 hours.
    const soft = await softHold(db, now);
    const held = soft.on;
    const worker = isWorker(machine) ? machine.workerId : null;
    const policy = opts.policy ?? DEFAULT_SLOT_POLICY;
    const no = (declined: CheckDecline | null): ClaimResult => ({ jobs: [], declined: opts.dedicatedOnly ? null : declined });
    const ofCompany = (await servable(now, limit >= 2, !!worker && !companyId)).filter((j) => !companyId || j.companyId === companyId);
    // BOS-3654: in the update's standby window (the update is live) the company runner may still run `runnerQuick` quick
    // checks at once; every other phase parks it. A runner update queued behind the window holds the runner on its own
    // (BOS-2786's wrap-up, read by the dispatcher), so these never stretch a runner drain either.
    const runnerQuick = soft.on && !worker && soft.phase === "window" ? (WAIT_RULES["server-window"].runnerQuick ?? 0) : 0;
    // BOS-2058: what the hold stops is the table's `blocks` for the server wait, the same list its quiet test counts.
    if (held && !runnerQuick && (!worker || blocksClass("server-quiet", "quick-check-worker"))) return no(ofCompany[0] ? declineOf(ofCompany[0], "update_hold", "new checks are paused for a server update", true) : null);
    // BOS-1436: `skip` leaves out jobs this machine couldn't get the code for, so they go elsewhere instead of looping.
    // BOS-2108: `quickOnly` is the runner drain's rule for a worker (the dispatcher reads it from WAIT_RULES): quick checks only.
    const longHeld = held || !!opts.quickOnly;
    // BOS-2218: an out-of-memory retry stays off the machine that lost its test process, but only while another machine is up;
    // with none, it runs here again rather than wait for ever.
    const thisKey = worker ?? MACHINE_RUNNER;
    const rules: MachineRules = { skip: skip && ((id) => skip(id)), othersUp: opts.othersUp };
    const candidates = ofCompany.filter((j) => offeredHere(j, thisKey, rules)).filter((j) => !longHeld || !isLong(j));
    if (candidates.length === 0) {
      const heldLong = longHeld ? ofCompany.find((j) => isLong(j) && !skip?.(j.id)) : undefined;
      if (heldLong) return no(declineOf(heldLong, "update_hold", `merge and full checks are paused for a ${held ? "server" : "runner"} update`, true));
      const skipped = ofCompany.find((j) => skip?.(j.id));
      return no(skipped ? declineOf(skipped, "no_code", "this machine could not get the code for it, so it goes to another machine", false) : null);
    }
    const onMachine = machineCond(worker, companyId);
    // Count and claim under one lock so two concurrent pumps can't both see a free slot.
    return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"check_jobs_claim"}))`);
    // BOS-1264: with two or more slots, merge checks (15 minutes) may not take the last slot while a quick pre-review check
    // (about 11 minutes) waits, or a full line of merges keeps every developer waiting 30 to 60 minutes. Merges that fix main are exempt.
    // DR-056: long jobs (merge or full scope) count against the reserve; only a quick-scope job may use the reserved slot.
    // BOS-1435: the reserve is per machine, with that machine's own limit. BOS-1602: `admits` holds both rules, and the
    // owner's per-machine split (what it takes, slots kept for merges); with nothing set it is the rule above, unchanged.
    const use = await useOn(tx as unknown as Db, onMachine);
    if (use.merge + use.check >= limit) return { jobs: [], declined: null };
    // BOS-4581: with 2 or more check slots in the company, a non-fixesMain merge leaves the last free slot that could run a
    // quick pre-review check open for incoming quick checks, even when none is waiting yet. The layout comes from the
    // dispatcher (runner + ready workers); a direct claim with no layout counts only this machine.
    const currentKey = worker ?? MACHINE_RUNNER;
    const machines: SlotMachine[] = opts.machines?.length ? opts.machines : [{ key: currentKey, limit, policy }];
    // A check worker's slots are shared by every company set up on it, so its running jobs count for all companies; a
    // company runner's slots are counted for this company only (the same rule as `machineCond`/`useOn` above).
    const otherUse = new Map<string, SlotUse>();
    if (companyId && machines.some((m) => m.key !== currentKey)) {
      for (const m of machines) {
        if (m.key === currentKey) continue;
        otherUse.set(m.key, await useOn(tx as unknown as Db, machineCond(m.key === MACHINE_RUNNER ? null : m.key, companyId)));
      }
    }
    // BOS-4581 (Jane): this company's running merges on any machine, so the kept-slot reserve never holds its first merge.
    // A shared worker can be kept full by another company; without this, this company's runner could sit idle with no alarm.
    let companyMergeRunning = 0;
    if (companyId) {
      const [cm] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(checkJobs)
        .where(and(eq(checkJobs.companyId, companyId), eq(checkJobs.state, "running"), eq(checkJobs.kind, "merge")));
      companyMergeRunning = cm?.n ?? 0;
    } else {
      companyMergeRunning = use.merge;
    }
    let claimedMerges = 0;
    const useOf = (m: SlotMachine) => (m.key === currentKey ? use : (otherUse.get(m.key) ?? { merge: 0, check: 0, longCheck: 0 }));
    // Another ready machine could really take this job (takes merges, can get the code, is not the avoided one). When the
    // dispatcher supplies `othersUp` that is its per-job test; otherwise fall back to the machine layout alone.
    const otherCanTake = (j: CheckJob) => {
      if (typeof opts.othersUp === "function") return opts.othersUp(j, currentKey);
      if (typeof opts.othersUp === "boolean") return opts.othersUp;
      return machines.some((m) => m.key !== currentKey && m.key !== j.avoidMachine && m.limit > 0 && m.policy.takes !== "checks");
    };
    const quickSlotKept = (j: CheckJob) => keepsQuickSlot(j, { limit, policy }, { machines, useOf, quickWaits, mergesRunning: companyMergeRunning + claimedMerges, otherCanTake: () => otherCanTake(j) });
    // BOS-3654: under the window's hold, only `runnerQuick` quick checks at once (candidates are quick ones only: longHeld).
    const windowRoom = runnerQuick ? runnerQuick - (use.check - use.longCheck) : Infinity;
    if (windowRoom <= 0) return no(declineOf(candidates[0]!, "update_hold", "one quick check at a time runs during a server update's trial", true));
    const quickWaits = candidates.some((j) => !isLong(j));
    const claimed: CheckJob[] = [];
    for (const j of candidates) {
      if (use.merge + use.check >= limit || claimed.length >= windowRoom) break;
      if (!admits(limit, policy, use, j, { quickWaits, dedicatedOnly: opts.dedicatedOnly, lastQuickSlot: quickSlotKept(j) })) continue;
      // Guarded on state so two callers can't both start the same job.
      const [row] = await tx
        .update(checkJobs)
        .set({ state: "running", runnerId: worker ? null : (machine as string | null), workerId: worker, startedAt: now, lastOutputAt: now, reason: null, busyAtStart: use.merge + use.check })
        .where(and(eq(checkJobs.id, j.id), eq(checkJobs.state, "queued")))
        .returning();
      if (!row) continue;
      claimed.push(row);
      if (row.kind === "merge") {
        use.merge++;
        claimedMerges++;
      } else {
        use.check++;
        if (row.scope === "full") use.longCheck++;
      }
    }
    if (claimed.length || opts.dedicatedOnly) return { jobs: claimed, declined: null };
    // A free slot, a job it may take, and nothing started: say which job and which rule.
    const j0 = candidates[0]!;
    const mergesOnly = policy.takes === "merge" && j0.kind !== "merge";
    const checksOnly = policy.takes === "checks" && j0.kind === "merge";
    const reserveHeld = isLong(j0) && (quickWaits || quickSlotKept(j0));
    const declined = mergesOnly
      ? declineOf(j0, "machine_policy", "this machine is set to take merge checks only", true)
      : checksOnly
        ? declineOf(j0, "machine_policy", "this machine is set to take pre-review checks only", true)
        : reserveHeld
          ? declineOf(j0, "reserve", quickWaits ? "the last free slot is kept for a quick check that is waiting" : "the last free slot is kept open for incoming quick checks", !quickWaits)
          : declineOf(j0, "slot_rules", "this machine's slot rules (slots kept for merges) do not allow it yet", false);
    return { jobs: [], declined };
    });
  }

  /** Note output from a running job (for the no-output limit) and keep its log tail. */
  async function progress(jobId: string, runnerId: Machine, logTail: string, now = new Date()): Promise<void> {
    await db.update(checkJobs).set({ lastOutputAt: now, logTail: logTail.slice(-8192) }).where(and(eq(checkJobs.id, jobId), eq(checkJobs.state, "running"), sentTo(runnerId)));
  }

  /**
   * Only the machine a job was sent to may answer for it (a job claimed with no runner id matches null). BOS-1435: a runner
   * never answers for a worker's job (worker_id must be null), nor a worker for a runner's.
   */
  const sentTo = (m: Machine) => (isWorker(m) ? eq(checkJobs.workerId, m.workerId) : and(isNull(checkJobs.workerId), m === null ? isNull(checkJobs.runnerId) : eq(checkJobs.runnerId, m)));

  /**
   * The runner's answer. Accepted only for a job that is still running and only for the commit that was checked,
   * so a late answer for a job that was re-queued or replaced is ignored. Returns the finished job, or null if ignored.
   */
  async function complete(jobId: string, result: { runnerId: Machine; commit: string; exitCode: number | null; logTail: string; timedOut?: boolean; fullLog?: string; stages?: Array<{ name: string; seconds: number; files?: number; skipped?: boolean }>; ranFull?: boolean; squeeze?: CheckSqueeze[] }, now = new Date()): Promise<CheckJob | null> {
    const ok = result.exitCode === 0 && !result.timedOut;
    const facts = ok ? "" : checkFailureFacts(result.logTail);
    const [row] = await db
      .update(checkJobs)
      .set({
        state: ok ? "passed" : "failed",
        exitCode: result.exitCode,
        logTail: result.logTail.slice(-8192),
        ...(result.stages ? { stages: JSON.stringify(result.stages.slice(0, 60).map((s) => ({ name: s.name.slice(0, 60), seconds: s.seconds, ...(typeof s.files === "number" ? { files: s.files } : {}), ...(s.skipped ? { skipped: true } : {}) }))), ranFull: result.ranFull ?? null } : {}),
        ...(result.squeeze?.length ? { squeeze: JSON.stringify(result.squeeze.slice(0, MAX_CHECK_SQUEEZE).map((s) => ({ file: s.file.slice(0, 200), result: s.result }))) } : {}),
        reason: ok ? null : result.timedOut ? "The check ran past its time limit and was stopped." : typeof result.exitCode === "number" ? `The check failed with exit code ${result.exitCode}${facts ? ` (${facts})` : ""}.` : `The check was stopped before it reported${facts ? ` (${facts})` : ""}.`,
        endedAt: now,
      })
      .where(and(eq(checkJobs.id, jobId), eq(checkJobs.state, "running"), eq(checkJobs.commit, result.commit), sentTo(result.runnerId)))
      .returning();
    // BOS-1228: a failed job keeps its whole log. The runner already cut and redacted it; the server does both again, because it
    // does not trust what arrives (a runner older than this change sends none, and then only the tail exists).
    // BOS-1723: a check that failed before its first step (the copy of the code couldn't be made, the runner couldn't
    // start it) sends no whole log, and those were the checks nobody could read afterwards. The tail is then all
    // there is, and it is short: keep it as the log, saying so, so check_log can still show what went wrong.
    const kept = result.fullLog || (result.logTail.trim() ? `[Only the end of the log reached the server; this is all of it that was kept.]\n${result.logTail}` : "");
    if (row && !ok && kept) {
      const { log } = prepareFullLog(kept);
      await db.insert(checkJobLogs).values({ jobId, log, chars: log.length, createdAt: now }).onConflictDoNothing();
    }
    if (row) await mainTipResult(row, ok, result.logTail, result.timedOut === true, now).catch(() => undefined); // never stops the job's own answer
    return row ?? null;
  }

  /**
   * BOS-3247 (item 7, the missing writer): a check of main's OWN tip decides main's state. Main's tip is the project's newest
   * recorded merge commit; a check whose commit is that very commit tested main itself, not a branch. A real failure of it (a
   * step failed, a test file named, an exit code: never a time-out, a lost machine or an out-of-memory) sets main red with that
   * commit; a pass of it sets green. A check of any other commit, which every branch's check is, never touches main's state.
   */
  async function mainTipResult(job: CheckJob, ok: boolean, logTail: string, timedOut: boolean, now: Date): Promise<void> {
    const [tip] = await db
      .select({ commit: tickets.mergeCommit })
      .from(tickets)
      .where(and(eq(tickets.projectId, job.projectId), isNotNull(tickets.mergeCommit)))
      .orderBy(desc(tickets.mergedAt))
      .limit(1);
    if (isMainRerun(job)) return mainRerunResult(job, tip?.commit ?? null, logTail, timedOut, now);
    if (!tip?.commit || tip.commit !== job.commit) return;
    if (ok) {
      const [p] = await db.select({ s: projects.mainState }).from(projects).where(eq(projects.id, job.projectId));
      if (p?.s === "red") await setMainState(job.projectId, "green", job.commit, now, job.tree);
      return;
    }
    const f = checkLogFacts(logTail);
    if (timedOut || typeof job.exitCode !== "number" || (!f.steps.length && !f.test)) return;
    const { changed } = await setMainState(job.projectId, "red", job.commit, now, job.tree);
    // BOS-3567: the failing test files are kept with the record, so a branch failing only on them is main's fault (main-rot.ts).
    if (changed) await record(db, { companyId: job.companyId, ticketId: job.ticketId, kind: MAIN_RED_KIND, summary: `Main failed its own check at ${job.commit.slice(0, 12)}, so merges wait for its fix. ${firstFailingLine(logTail) ?? ""}`.trim(), detail: { projectId: job.projectId, commit: job.commit, files: failingTestFiles(logTail, job.id), jobId: job.id }, at: now });
  }

  /**
   * BOS-3567 rule B: a re-run on main's tip of a test two tickets failed (main-rot.ts suspectMain). A test failure there sets
   * main red with that file, so the red-main handling takes over (merges wait, nobody is sent back for it). A pass leaves main as
   * it is and says why; so does an answer that can't tell (a time-out, a lost machine, a file it couldn't run) and a re-run of a
   * commit main has since moved past. Main is never set green from here: the re-run tried a few files, not the whole check.
   */
  async function mainRerunResult(job: CheckJob, tip: string | null, logTail: string, timedOut: boolean, now: Date): Promise<void> {
    const files = mainRerunFiles(job.command);
    const named = files.join(", ").slice(0, 300);
    const note = (summary: string, verdict: string) => record(db, { companyId: job.companyId, ticketId: job.ticketId, kind: MAIN_RERUN_RESULT_KIND, summary, detail: { projectId: job.projectId, commit: job.commit, files, verdict, jobId: job.id }, at: now });
    const verdict = rerunVerdict(job.exitCode, timedOut);
    if (tip !== job.commit) return void (await note(`The re-run on main of ${named} ended (${verdict}), but main has moved on from ${job.commit.slice(0, 12)} since, so it says nothing about main now. Main's state is unchanged.`, "moved"));
    if (verdict === "passed") return void (await note(`Main (${job.commit.slice(0, 12)}) passed a re-run of ${named}, so main stays as it was: the tickets that failed it are not failing because of main (look at their branches or the machine they ran on).`, verdict));
    if (verdict === "unclear") return void (await note(`The re-run on main of ${named} could not tell (${job.reason ?? "no result"}). Main's state is unchanged.`, verdict));
    const { changed } = await setMainState(job.projectId, "red", job.commit, now, job.tree);
    // The re-run's own vitest output names files relative to their package; keep the repo paths it was asked to run that failed.
    const named2 = failingTestFiles(logTail, job.id);
    const hit = files.filter((f) => named2.some((n) => sameFile(f, n)));
    const failing = hit.length ? hit : files;
    await record(db, {
      companyId: job.companyId,
      ticketId: job.ticketId,
      kind: MAIN_RED_KIND,
      summary: `Main (${job.commit.slice(0, 12)}) fails ${named} by itself, with no merge since: it broke between merges, so main is marked red. Merges wait for its fix, and tickets failing only on it are not sent back. ${firstFailingLine(logTail) ?? ""}`.trim(),
      detail: { projectId: job.projectId, commit: job.commit, files: failing, jobId: job.id, source: "main_rerun", changed },
      at: now,
    });
  }

  /**
   * BOS-1723: the ticket's failed check jobs, newest first, for check_log without a jobId: which job, what kind, when, the
   * first failing line and whether its log is kept. Failed and stuck jobs both count (a stuck one never reported).
   */
  async function failedJobs(companyId: string, ticketId: string, limit = 20): Promise<Array<{ jobId: string; kind: string; scope: string; commit: string; state: string; endedAt: Date | null; firstLine: string | null; logChars: number | null }>> {
    const rows = await db
      .select({ jobId: checkJobs.id, kind: checkJobs.kind, scope: checkJobs.scope, commit: checkJobs.commit, state: checkJobs.state, endedAt: checkJobs.endedAt, queuedAt: checkJobs.queuedAt, reason: checkJobs.reason, logTail: checkJobs.logTail, logChars: checkJobLogs.chars })
      .from(checkJobs)
      .leftJoin(checkJobLogs, eq(checkJobLogs.jobId, checkJobs.id))
      .where(and(eq(checkJobs.companyId, companyId), eq(checkJobs.ticketId, ticketId), inArray(checkJobs.state, ["failed", "stuck"])))
      .orderBy(desc(sql`coalesce(${checkJobs.endedAt}, ${checkJobs.queuedAt})`))
      .limit(limit);
    return rows.map((r) => ({ jobId: r.jobId, kind: r.kind, scope: r.scope, commit: r.commit, state: r.state, endedAt: r.endedAt, firstLine: firstFailingLine(r.logTail ?? "") ?? r.reason ?? null, logChars: r.logChars ?? null }));
  }

  /**
   * BOS-3954: the test files the newest passed pre-review check of this exact commit reported as `SQUEEZE  FAILED`. The
   * squeeze never changes a check's exit code, so without this a passed check's finding reaches nobody: the review tool
   * shows them to a reviewer as a must-fix. A job for another commit (code since changed) counts for nothing.
   */
  async function squeezeFindings(ticketId: string, commit: string): Promise<string[]> {
    const [row] = await db
      .select({ logTail: checkJobs.logTail })
      .from(checkJobs)
      .where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.commit, commit), eq(checkJobs.kind, "pre_review"), eq(checkJobs.state, "passed")))
      .orderBy(desc(checkJobs.endedAt))
      .limit(1);
    return squeezeFailings(row?.logTail ?? "");
  }

  /** A kept log, if it belongs to a job of this company's ticket. */
  async function readLog(companyId: string, ticketId: string, jobId: string | null): Promise<{ jobId: string; log: string; chars: number; endedAt: Date | null; scope: string } | null> {
    const [row] = await db
      .select({ jobId: checkJobLogs.jobId, log: checkJobLogs.log, chars: checkJobLogs.chars, endedAt: checkJobs.endedAt, scope: checkJobs.scope })
      .from(checkJobLogs)
      .innerJoin(checkJobs, eq(checkJobs.id, checkJobLogs.jobId))
      .where(and(eq(checkJobs.companyId, companyId), eq(checkJobs.ticketId, ticketId), jobId ? eq(checkJobLogs.jobId, jobId) : undefined))
      .orderBy(desc(checkJobLogs.createdAt))
      .limit(1);
    return row ?? null;
  }

  /** Whether a job has a kept log, and how long it is. */
  async function logChars(jobId: string): Promise<number | null> {
    const [row] = await db.select({ chars: checkJobLogs.chars }).from(checkJobLogs).where(eq(checkJobLogs.jobId, jobId));
    return row?.chars ?? null;
  }

  /** Kept logs older than the retention period are deleted. Returns how many. */
  async function pruneLogs(now = new Date(), days = FULL_LOG_RETENTION_DAYS): Promise<number> {
    const gone = await db.delete(checkJobLogs).where(lt(checkJobLogs.createdAt, new Date(now.getTime() - days * 86_400_000))).returning({ id: checkJobLogs.jobId });
    // BOS-1923, BOS-4026: the step times and per-file squeeze results are kept as long as a failed log.
    await db
      .update(checkJobs)
      .set({ stages: null, squeeze: null })
      .where(and(or(isNotNull(checkJobs.stages), isNotNull(checkJobs.squeeze)), lt(checkJobs.endedAt, new Date(now.getTime() - days * 86_400_000))));
    return gone.length;
  }

  async function end(jobId: string, state: "stuck" | "cancelled", reason: string, now = new Date()): Promise<CheckJob | null> {
    if (!reason.trim()) throw new Error("A check job can't be ended without a reason.");
    const [row] = await db.update(checkJobs).set({ state, reason, endedAt: now }).where(and(eq(checkJobs.id, jobId), inArray(checkJobs.state, [...LIVE]))).returning();
    if (row && state === "stuck") await keepStuckTail(row, now).catch(() => {});
    return row ?? null;
  }

  /**
   * BOS-2219: a stuck job never reports, so before this it kept no log and a hang could not be told from a slow run. Its last
   * output (the tail progress kept, up to 8 KB) becomes its kept log, redacted and pruned like a failed job's, so check_log shows it.
   */
  async function keepStuckTail(job: CheckJob, now: Date): Promise<void> {
    const tail = job.logTail ?? "";
    if (!tail.trim()) return;
    const at = job.lastOutputAt ? ` (its last output, at ${job.lastOutputAt.toISOString()})` : "";
    const { log } = prepareFullLog(`[${job.reason ?? "The check was marked stuck."} This is the end of the log that reached the server${at}.]\n${tail}`);
    await db.insert(checkJobLogs).values({ jobId: job.id, log, chars: log.length, createdAt: now }).onConflictDoNothing();
  }
  const cancel = (jobId: string, reason: string) => end(jobId, "cancelled", reason);
  const markStuck = (jobId: string, reason: string) => end(jobId, "stuck", reason);

  /** A runner went away (or the server restarted): its running jobs go back in line, with the reason recorded. */
  async function requeueRunning(runnerId: string | null, why: string): Promise<CheckJob[]> {
    const cond = runnerId ? and(eq(checkJobs.state, "running"), eq(checkJobs.runnerId, runnerId)) : eq(checkJobs.state, "running");
    return db.update(checkJobs).set({ state: "queued", runnerId: null, workerId: null, startedAt: null, reason: why }).where(cond).returning();
  }

  /** BOS-1435: a check worker went away (or was turned off or removed): its running jobs go back in line. */
  async function requeueWorker(workerId: string, why: string): Promise<CheckJob[]> {
    return db.update(checkJobs).set({ state: "queued", runnerId: null, workerId: null, startedAt: null, reason: why }).where(and(eq(checkJobs.state, "running"), eq(checkJobs.workerId, workerId))).returning();
  }

  /** One running job goes back in line, with the reason recorded. */
  /** Back in line. With `on` (BOS-1436), only while it still runs on that machine, so a late call can't move a job given elsewhere. */
  async function requeue(jobId: string, why: string, on?: Machine): Promise<CheckJob | null> {
    const [row] = await db.update(checkJobs).set({ state: "queued", runnerId: null, workerId: null, startedAt: null, reason: why }).where(and(eq(checkJobs.id, jobId), eq(checkJobs.state, "running"), on === undefined ? undefined : sentTo(on))).returning();
    return row ?? null;
  }

  /** Running jobs that printed nothing for too long become stuck, each with its reason. */
  async function sweepStuck(now = new Date(), minutes = DEFAULT_NO_OUTPUT_MINUTES): Promise<CheckJob[]> {
    const cutoff = new Date(now.getTime() - minutes * 60_000);
    const stuck = await db
      .update(checkJobs)
      .set({ state: "stuck", reason: `No output for ${minutes} minutes while running, so the check was marked stuck.`, endedAt: now })
      .where(and(eq(checkJobs.state, "running"), lt(checkJobs.lastOutputAt, cutoff)))
      .returning();
    for (const job of stuck) await keepStuckTail(job, now).catch(() => {}); // a lost log must not stop the stuck jobs being stopped
    return stuck;
  }

  /** Main's state for a project, set by the merge gate: red when a check of main's own tip fails, green on its first pass. */
  async function setMainState(projectId: string, state: "green" | "red" | "unknown", commit: string | null, now = new Date(), tree?: string | null): Promise<{ changed: boolean }> {
    const [cur] = await db.select({ s: projects.mainState, commit: projects.mainStateCommit }).from(projects).where(eq(projects.id, projectId));
    if (!cur) return { changed: false };
    // BOS-4943: keep mainStateTree bound strictly to mainStateCommit (never carry an older commit's tree onto a new commit).
    const mainStateTree = tree !== undefined ? tree : cur.commit === commit ? undefined : null;
    await db
      .update(projects)
      .set({ mainState: state, mainStateSince: cur.s === state ? undefined : now, mainStateCommit: commit, ...(mainStateTree !== undefined ? { mainStateTree } : {}) })
      .where(eq(projects.id, projectId));
    return { changed: cur.s !== state };
  }

  /** The queue as server_status shows it. */
  async function status(companyId: string, now = new Date()) {
    const rows = await db.select().from(checkJobs).where(eq(checkJobs.companyId, companyId)).orderBy(asc(checkJobs.queuedAt));
    const running = rows.filter((j) => j.state === "running").map((j) => ({ id: j.id, ticketId: j.ticketId, kind: j.kind, scope: j.scope, ageMinutes: j.startedAt ? Math.round((now.getTime() - j.startedAt.getTime()) / 60_000) : 0 }));
    const served = await serving(now, (await slots()) >= 2);
    const order = served.order.filter((j) => j.companyId === companyId);
    const queued = order.map((j, i) => ({ id: j.id, ticketId: j.ticketId, kind: j.kind, scope: j.scope, place: i + 1, fixesMain: j.fixesMain }));
    const held = rows.filter((j) => j.state === "queued" && !order.some((o) => o.id === j.id)).map((j) => ({ id: j.id, ticketId: j.ticketId, kind: j.kind, heldBy: served.trainHeld.has(j.id) ? TRAIN_HELD : "main is red" }));
    const recent = rows
      .filter((j) => !LIVE.includes(j.state as never))
      .sort((a, b) => (b.endedAt?.getTime() ?? 0) - (a.endedAt?.getTime() ?? 0))
      .slice(0, 5)
      .map((j) => ({ id: j.id, ticketId: j.ticketId, kind: j.kind, state: j.state, reason: j.reason }));
    const mains = await db.select({ id: projects.id, name: projects.name, state: projects.mainState, since: projects.mainStateSince, commit: projects.mainStateCommit }).from(projects).where(eq(projects.companyId, companyId));
    // BOS-4326: `state` is red while the gate's own check of main failed (`gate`) or GitHub's CI on main is failing (`github`:
    // the watcher's open failures, each with its ticket and runs). On 16 Dec it said green for hours while three "Main's CI is
    // failing" tickets were open. Only the gate's red holds merges in this queue; a GitHub red puts its fix first (fix-first.ts).
    const main = await Promise.all(
      mains.map(async (m) => {
        // A failed read of the watcher's record is logged and shown as no GitHub failure, so the status itself still answers.
        const open = await mainCiFailures(db, m.id).catch((err: unknown) => {
          console.warn(`check status: main CI record for project ${m.id} unreadable: ${err instanceof Error ? err.message : String(err)}`);
          return [];
        });
        const github = open.map((o) => ({ ticketId: o.ticketId, workflow: o.workflow, job: o.job ?? null, step: o.step ?? null, runs: o.runs }));
        return { projectId: m.id, project: m.name, state: m.state === "red" || github.length ? "red" : m.state, gate: m.state, since: m.since, commit: m.commit, github };
      }),
    );
    return { slots: await slots(), running, queued, held, recent, main };
  }

  /**
   * Every live check of a company for the Merge queue's "Queued checks" tab (BOS-1174): running first, then waiting in
   * serving order, then those a red main holds back. Read-only. `position` counts the waiting ones only.
   */
  async function list(companyId: string, now = new Date(), capacity?: number, machines?: MachineView[]) {
    // BOS-1435: with check workers the caller passes the company's whole capacity (runner plus ready workers).
    const limit = capacity ?? (await slots());
    // BOS-1602: once any machine has a split, a waiting check says which kind of slot it waits for and how busy those are.
    const waitWhy = machines?.some((m) => !isDefaultPolicy(m.policy)) ? await kindWaits(companyId, machines) : null;
    const prefix = (await db.select({ p: companies.ticketPrefix }).from(companies).where(eq(companies.id, companyId)))[0]?.p ?? null;
    const live = await db
      .select({ job: checkJobs, number: tickets.number, title: tickets.title, urgent: tickets.urgent, fixesLive: tickets.fixesLive, requester: agents.name, worker: checkWorkers.name })
      .from(checkJobs)
      .innerJoin(tickets, eq(tickets.id, checkJobs.ticketId))
      .leftJoin(agents, eq(agents.id, checkJobs.requestedBy))
      .leftJoin(checkWorkers, eq(checkWorkers.id, checkJobs.workerId))
      .where(and(eq(checkJobs.companyId, companyId), inArray(checkJobs.state, [...LIVE])));
    const info = new Map(live.map((r) => [r.job.id, r]));
    const minutes = (d: Date | null) => (d ? Math.max(0, Math.floor((now.getTime() - d.getTime()) / 60_000)) : 0);
    const runningJobs = live.filter((r) => r.job.state === "running").sort((a, b) => (a.job.startedAt?.getTime() ?? 0) - (b.job.startedAt?.getTime() ?? 0));
    // A check queued after the live read above is not in `info`: leave it out (it shows on the next refresh) instead of throwing in row().
    const served = await serving(now, limit >= 2);
    const order = served.order.filter((j) => j.companyId === companyId && info.has(j.id));
    const orderIds = new Set(order.map((j) => j.id));
    const held = live.filter((r) => r.job.state === "queued" && !orderIds.has(r.job.id)).map((r) => r.job);
    // "Slots busy" is per company: only this company's running jobs count against `limit`, since each company has its own runner slots.
    const full = runningJobs.length >= limit;
    // BOS-1803: each waiting job's lane in words, and a seat waiter's place among the tickets waiting for a train seat.
    const marks = await ticketMarks([...new Set(live.map((r) => r.job.ticketId))]);
    const ageMs = (await laneAgeMinutes(db)) * 60_000;
    const seatQueues = new Map<string, string[]>();
    const seatPlace = (j: CheckJob): number | null => {
      if (!served.trainHeld.has(j.id)) return null;
      if (!seatQueues.has(j.projectId)) seatQueues.set(j.projectId, trainView(j.projectId)?.waiting ?? []);
      const i = seatQueues.get(j.projectId)!.indexOf(j.ticketId);
      return i < 0 ? null : i + 1;
    };
    const row = (j: CheckJob, position: number | null, heldBy: string | null) => {
      const r = info.get(j.id)!;
      const waitedMs = now.getTime() - j.queuedAt.getTime();
      const isLiveFixLifted = j.state === "queued" && served.liveFixLiftedIds.has(j.id);
      return {
        id: j.id,
        ticketId: j.ticketId,
        ref: ticketRef(prefix, r.number),
        title: r.title,
        kind: j.kind === "merge" ? ("merge" as const) : j.scope === "full" ? ("full" as const) : ("quick" as const),
        requestedBy: j.kind === "merge" ? "the merge gate" : r.requester,
        state: j.state === "running" ? ("running" as const) : ("waiting" as const),
        position,
        minutes: minutes(j.state === "running" ? j.startedAt : j.queuedAt),
        fixesMain: j.fixesMain,
        // BOS-1384: why this one is ahead of the others, in the owner's words (null for an ordinary place).
        why: j.state !== "queued" ? null : j.fixesMain ? "fixes main" : j.kind === "merge" && landingTurns.holds(j.projectId, j.ticketId) ? "holds the landing turn" : isGateRerun(j) ? "re-runs the tests GitHub failed, for a merge under way" : j.frontAt ? `moved to front by ${j.frontBy ?? "the owner"}` : isLiveFixLifted ? "fixes a live problem" : r.urgent ? "urgent" : null,
        heldBy,
        // BOS-1517: held because the ticket has no merge-train seat yet (its check isn't waiting for a slot at all).
        heldBySeat: j.state === "queued" && served.trainHeld.has(j.id),
        // BOS-1803: place among the tickets waiting for a train seat (1 = seated next); null when not waiting for one.
        seatPlace: j.state === "queued" ? seatPlace(j) : null,
        // BOS-1803: "background lane: …" while it waits (null for ordinary work, an urgent one, or a moved-to-front one).
        lane: j.state !== "queued" || j.frontAt || j.fixesMain || isGateRerun(j) || isLiveFixLifted ? null : laneWords(marks.get(j.ticketId)?.tier ?? j.priority, waitedMs, ageMs),
        // True only for checks a red main holds back; "all slots are busy" fills heldBy too but is plain queueing (BOS-1262).
        heldByMain: heldBy !== null && heldBy.startsWith("main is red"),
        // BOS-1435: where a running check runs: the company's runner, or a check worker by name.
        ranOn: j.state !== "running" ? null : j.workerId ? (r.worker ?? "a check worker") : "company runner",
      };
    };
    const rows = [
      ...runningJobs.map((r) => row(r.job, null, null)),
      ...order.map((j, i) => row(j, i + 1, waitWhy ? waitWhy(j) : full ? `all ${limit} check ${limit === 1 ? "slot is" : "slots are"} busy` : null)),
      ...held.map((j) => row(j, null, served.trainHeld.has(j.id) ? `${TRAIN_HELD}, so this merge check waits until the ticket has one` : "main is red, so this merge check waits until main is fixed")),
    ];
    // BOS-1938: the last few finished checks that are not merge checks (the Merges tab lists those), with their stage line.
    const doneRows = await db
      .select({ job: checkJobs, number: tickets.number, title: tickets.title })
      .from(checkJobs)
      .innerJoin(tickets, eq(tickets.id, checkJobs.ticketId))
      .where(and(eq(checkJobs.companyId, companyId), sql`${checkJobs.kind} <> 'merge'`, inArray(checkJobs.state, ["passed", "failed"]), isNotNull(checkJobs.endedAt)))
      .orderBy(desc(checkJobs.endedAt))
      .limit(10);
    const finished = doneRows.map((r) => ({
      id: r.job.id,
      ticketId: r.job.ticketId,
      ref: ticketRef(prefix, r.number),
      title: r.title,
      passed: r.job.state === "passed",
      at: r.job.endedAt!.toISOString(),
      stageLine: stageLine(r.job, limit),
    }));
    return { slots: limit, running: runningJobs.length, rows, finished };
  }

  /**
   * BOS-1602: per kind, how many slots on the given machines can run it and how many of those are busy, as the owner's
   * reason for a waiting check ("waiting for a merge slot: 2 of 2 busy"). Null while a slot it may use is free.
   */
  async function kindWaits(companyId: string, machines: MachineView[]): Promise<(j: CheckJob) => string | null> {
    const seen = { merge: { busy: 0, slots: 0 }, check: { busy: 0, slots: 0 } };
    for (const m of machines) {
      const use = await useOn(db, machineCond(m.workerId, companyId));
      const s = slotShape(m.limit, m.policy);
      const total = use.merge + use.check;
      const forMerge = s.mergeOnly + s.either;
      const forCheck = s.checkOnly + s.either;
      seen.merge.slots += forMerge;
      seen.merge.busy += Math.min(forMerge, total);
      seen.check.slots += forCheck;
      // On a machine with kept slots, a check can only use the either slots: those hold every check plus the merges past the kept ones.
      seen.check.busy += s.checkOnly ? Math.min(forCheck, total) : Math.min(forCheck, use.check + Math.max(0, use.merge - s.mergeOnly));
    }
    return (j) => {
      const merge = j.kind === "merge";
      const k = merge ? seen.merge : seen.check;
      const what = merge ? "merge" : "check";
      if (!k.slots) return merge ? "no machine that takes merge checks is ready" : "no machine that takes pre-review checks is ready";
      return k.busy >= k.slots ? `waiting for a ${what} slot: ${k.busy} of the ${k.slots} slots that take ${merge ? "merge" : "pre-review"} checks busy` : null;
    };
  }

  /**
   * BOS-4671: the merge slots on these machines, judged by the dispatcher's own rules (`admits`, `keepsQuickSlot`). `free`:
   * a merge check could start now.`fullAt`: the latest moment within `withinMs` when none could, whatever filled them (null: one always could).
   * `queued`: since when each ticket's merge check has waited in line (null: running, or held back, so a free slot would not take it).
   * A queued job is judged only on the machines whose claim would consider it; `waitingOnBusy`: every queued one has such
   * machines and all of them are full.
   */
  async function mergeRoom(companyId: string, machines: MachineView[], now: Date, withinMs: number, rules: MachineRules & { othersUp?: Exclude<OthersUp, boolean> } = {}): Promise<MergeRoom> {
    const workers = machines.flatMap((m) => (m.workerId ? [m.workerId] : []));
    const from = new Date(now.getTime() - withinMs);
    const rows = await db
      .select({ workerId: checkJobs.workerId, companyId: checkJobs.companyId, kind: checkJobs.kind, scope: checkJobs.scope, state: checkJobs.state, startedAt: checkJobs.startedAt, endedAt: checkJobs.endedAt })
      .from(checkJobs)
      .where(
        and(
          or(eq(checkJobs.companyId, companyId), workers.length ? inArray(checkJobs.workerId, workers) : undefined),
          or(
            // A job silent for this long is dead and due for the stuck sweep: it does not count as a slot at work.
            and(eq(checkJobs.state, "running"), gt(checkJobs.lastOutputAt, new Date(now.getTime() - DEFAULT_NO_OUTPUT_MINUTES * 60_000))),
            and(inArray(checkJobs.state, ["passed", "failed", "cancelled", "stuck"]), gt(checkJobs.queuedAt, new Date(now.getTime() - 24 * 3_600_000)), gt(checkJobs.endedAt, from)),
          ),
        ),
      );
    const served = await servable(now);
    const ids = new Set(served.map((j) => j.id));
    const quickWaits = served.some((j) => j.companyId === companyId && !isLong(j));
    const layout = machines.map((m) => ({ key: m.workerId ?? MACHINE_RUNNER, workerId: m.workerId, limit: m.limit, policy: m.policy }));
    const forMerge = layout.filter((m) => m.policy.takes !== "checks");
    const merge = { kind: "merge", scope: "full", fixesMain: false } as const;
    type Slots = (typeof layout)[number];
    const full = (at: number, j: Pick<CheckJob, "kind" | "scope" | "fixesMain">, among: Slots[], otherCanTake: (m: Slots) => boolean) => {
      const then = rows.filter((r) => r.startedAt && r.startedAt.getTime() <= at && (r.state === "running" || r.endedAt!.getTime() > at));
      const uses = new Map<string, SlotUse>();
      for (const m of layout) {
        const use: SlotUse = { merge: 0, check: 0, longCheck: 0 };
        for (const r of then) {
          if (m.workerId ? r.workerId !== m.workerId : r.workerId !== null || r.companyId !== companyId) continue;
          if (r.kind === "merge") use.merge++;
          else {
            use.check++;
            if (r.scope === "full") use.longCheck++;
          }
        }
        uses.set(m.key, use);
      }
      const company = { machines: layout, useOf: (m: SlotMachine) => uses.get(m.key)!, quickWaits, mergesRunning: then.filter((r) => r.kind === "merge" && r.companyId === companyId).length };
      return (
        among.length > 0 &&
        among.every((m) => {
          const lastQuickSlot = keepsQuickSlot(j, m, { ...company, otherCanTake: () => otherCanTake(m) });
          return !admits(m.limit, m.policy, uses.get(m.key)!, j, { quickWaits, lastQuickSlot });
        })
      );
    };
    // Use only drops when a job ends, so the latest full moment is now or just before an end.
    const ends = rows.flatMap((r) => (r.state !== "running" && r.startedAt ? [r.endedAt!.getTime()] : [])).sort((a, b) => b - a);
    const lastFull = (...of: [Pick<CheckJob, "kind" | "scope" | "fixesMain">, Slots[], (m: Slots) => boolean]) => (full(now.getTime(), ...of) ? now.getTime() : ends.find((end) => full(end - 1, ...of)));
    const anotherOf = (m: Slots) => forMerge.some((o) => o.key !== m.key && o.limit > 0);
    const fullNow = full(now.getTime(), merge, forMerge, anotherOf);
    const fullAt = lastFull(merge, forMerge, anotherOf);
    // With no dispatcher rules (a direct call), an avoided machine is left out while another could take merges.
    const othersUp = rules.othersUp ?? ((j: CheckJob, thisKey: string) => forMerge.some((m) => m.key !== thisKey && m.key !== j.avoidMachine && m.limit > 0));
    const live = await db
      .select({ id: checkJobs.id, ticketId: checkJobs.ticketId, state: checkJobs.state, queuedAt: checkJobs.queuedAt, lastOutputAt: checkJobs.lastOutputAt })
      .from(checkJobs)
      .where(and(inArray(checkJobs.state, ["queued", "running"]), eq(checkJobs.companyId, companyId), eq(checkJobs.kind, "merge")));
    // A job put back in line (a runner swap) keeps its old queue time; it has waited only since it last wrote.
    const queued = new Map<string, Date | null>();
    const busy: boolean[] = [];
    for (const { id, ticketId, queuedAt, lastOutputAt } of live) {
      const job = served.find((s) => s.id === id);
      if (!job) {
        queued.set(ticketId, null);
        continue;
      }
      // With no machine at all to take it, it is not held back but stuck, so it still counts.
      const takers = forMerge.filter((m) => offeredHere(job, m.key, { skip: rules.skip, othersUp }));
      const takerFull = takers.length ? lastFull(job, takers, (m) => othersUp(job, m.key)) : undefined;
      const heldNow = takerFull === now.getTime();
      busy.push(heldNow);
      queued.set(ticketId, heldNow ? null : new Date(Math.max(queuedAt.getTime(), lastOutputAt?.getTime() ?? 0, takerFull ?? 0)));
    }
    for (const j of live) if (j.state === "running") queued.set(j.ticketId, null);
    return { free: forMerge.length > 0 && !fullNow, fullAt: fullAt === undefined ? null : new Date(fullAt), queued, waitingOnBusy: busy.length > 0 && busy.every(Boolean) };
  }

  /** The owner's merge train switch (BOS-1366, DR-059): off unless set to true. */
  async function train(): Promise<boolean> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, MERGE_TRAIN_KEY));
    return row?.value === true || row?.value === "true";
  }

  async function setTrain(on: boolean): Promise<void> {
    await db.insert(settings).values({ key: MERGE_TRAIN_KEY, value: on }).onConflictDoUpdate({ target: settings.key, set: { value: on } });
  }

  /**
   * BOS-3859: how many seated train members may be unproven at once (see TRAIN_UNPROVEN_CAP). Read at each landing. The default
   * holds unless a whole number from 1 to 20 is set under MERGE_TRAIN_UNPROVEN_CAP_KEY; there is no screen for it, a value at or
   * above the check slots gives the train as it was before BOS-3859.
   */
  async function trainUnprovenCap(): Promise<number> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, MERGE_TRAIN_UNPROVEN_CAP_KEY));
    const n = Number(row?.value);
    return Number.isInteger(n) && n >= 1 && n <= 20 ? n : TRAIN_UNPROVEN_CAP;
  }

  /**
   * BOS-3940: how many of the company's `capacity` check slots are free with no queued check to take them: capacity less the
   * running jobs, less the queued ones a slot could start now (those a red main or the train hold back don't count). The merge
   * train lets that many more members past its unproven cap (see MergeTrain.spare), since an idle slot costs nothing to use.
   * 7 Dec 10:00: two seated members waited on GitHub, three tickets waited for a seat, and most check slots were idle.
   * BOS-4581: while a deploy/update hold pauses check starts, no slot is spare capacity that can run a check, so none bypasses
   * the train's unproven cap. With 2+ slots one slot is kept open for incoming quick checks (see `admits`), so it is not spare
   * capacity for another unproven merge either (BOS-4202): the merge queue must not seat a member whose check cannot start.
   */
  async function spareSlots(companyId: string, capacity: number, now = new Date()): Promise<number> {
    if ((await softHold(db, now)).on) return 0;
    const [r] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(checkJobs)
      .where(and(eq(checkJobs.companyId, companyId), eq(checkJobs.state, "running")));
    const queued = (await servable(now, capacity >= 2)).filter((j) => j.companyId === companyId).length;
    const kept = capacity >= 2 ? 1 : 0;
    return Math.max(0, capacity - (r?.n ?? 0) - queued - kept);
  }

  /** BOS-1803: minutes a background-lane wait yields to newer ordinary work (0 = always yields). */
  const laneAge = () => laneAgeMinutes(db);
  async function setLaneAge(minutes: number): Promise<void> {
    const value = readLaneAgeMinutes(minutes);
    if (value !== minutes) throw new Error("The wait for background checks must be a whole number of minutes from 0 to 1440.");
    await db.insert(settings).values({ key: BACKGROUND_LANE_AGE_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    setTrainLaneAge(value * 60_000);
  }

  const place = (ticketId: string) => mergePlace(db, ticketId);

  /**
   * BOS-4073: the next queued job a check worker could take right now (not held by a red main, a train seat, or a server/runner
   * update hold, and matching the worker's `takes` setting), or null when nothing is waiting for it. Used so an online worker
   * that is not ready (e.g. out-of-date tools) is still surfaced in idleSlots and raises the idle-check-slot alarm instead of
   * going silently unused.
   */
  async function nextForWorker(companyId: string, now = new Date(), quickOnly = false, takes: MachineTakes = "both"): Promise<CheckJob | null> {
    const soft = await softHold(db, now);
    if (soft.on && blocksClass("server-quiet", "quick-check-worker")) return null;
    const longHeld = soft.on || quickOnly;
    const order = (await servable(now, true)).filter(
      (j) =>
        j.companyId === companyId &&
        (!longHeld || !isLong(j)) &&
        (takes === "both" || (takes === "merge" ? j.kind === "merge" : j.kind !== "merge")),
    );
    return order[0] ?? null;
  }

  return { list, slots, setSlots, runnerPolicy, setRunnerPolicy, train, setTrain, trainUnprovenCap, spareSlots, mergeRoom, laneAge, setLaneAge, place, liveMergeOrder, liveMergeSince, enqueue, retarget, moveToFront, moveSeatWaiter, claimNext, claimNextWhy, claimOn, claimOnWhy, nextForWorker, progress, complete, readLog, failedJobs, logChars, squeezeFindings, pruneLogs, cancel, markStuck, requeue, requeueRunning, requeueWorker, sweepStuck, setMainState, status };
}
