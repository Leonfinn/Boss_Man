// Sends queued check jobs to the company's runner and takes its answers (DR-003, BOS-316).
// The queue itself (order, slots, reuse, reasons) is check-queue.ts; this file only moves jobs between it and the runner,
// and wakes the agent that asked for a check when the job ends, for whatever reason.
// BOS-1435 (DR-060): check workers on other machines take jobs the company runner has no free slot for. The runner is
// always filled first; each ready worker then claims with its own limit. With no ready worker every path is as before.
import { and, eq, inArray, isNotNull, isNull, lt, ne } from "drizzle-orm";
import { fullLogPointer, HEARTBEAT_MS, type CheckBundleInfo, type CheckLimits, type RunnerCommand, type WorkerCommand, type WorkerRepos } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, checkJobs, companies, runners, tickets } from "../db/schema.js";
import { bookCeoCheckWatch, ceoCheckWatchNote, consumeCeoCheckWatch, LIVE_CHECK_RESULT_WAKE, pruneCeoCheckWatches } from "./ceo-check-watch.js";
import { FIX_FIRST_WAKE, fixFirstNote, syncFixFirst, type FixFirstPick } from "./fix-first.js";
import { isMainRerun } from "./main-rerun.js";
import type { CheckBundleStore } from "./check-bundles.js";
import { checkQueue, DEFAULT_SLOT_POLICY, MACHINE_RUNNER, MERGE_CANCELLED_CHECK_TEXT, isDefaultPolicy, SUPERSEDED_TEXT, type CheckDecline, type CheckJob, type MachineView, type SlotMachine, type SlotPolicy } from "./check-queue.js";
import { CANCELLED, lastLineLeft } from "./merge-line.js";

/** R46: one machine with a free check slot that is not taking a queued job it could take. */
export type IdleSlot = CheckDecline & { companyId: string; machineKey: string; machine: string; since: Date; minutes: number };
import type { Eligible, IneligibleWorker } from "./check-workers.js";
import { scanListReader, type ScanListWarning } from "./scan-list.js";
import { blocksClass, type WaitKind } from "./update-waits.js";
import { tellOnce } from "./tell-once.js";
import { record } from "./activity.js";
import { checkTimedOutForSlot, SLOT_RETRY_ATTEMPTS } from "./check-slot-wait.js";

/** scripts/install-packages.sh (used by check-quick.sh and check-all.sh) prints this and exits 75 when the install stopped on a machine error. */
export const MACHINE_FAULT_MARKER = "check-quick: install stopped on a machine fault";
export const MACHINE_FAULT_RETRIES = 3;

export type CheckDispatcherDeps = {
  send: (runnerId: string, command: RunnerCommand) => boolean;
  isConnected: (runnerId: string) => boolean;
  can: (runnerId: string) => boolean;
  /** Wake the agent that asked for the check, with the outcome. */
  wake?: (agentId: string, input: { ticketId: string; reason: string; note: string; priority?: number }) => Promise<unknown>;
  /** Where a result wake that did not get through is logged (BOS-2632). */
  log?: (message: string) => void;
  /** Called when a job ends in any way, e.g. so the merge gate or the main-red logic can react. */
  onEnded?: (job: CheckJob) => Promise<unknown> | unknown;
  /** The command a job runs when the request named none. */
  defaultCommand?: (job: CheckJob) => string;
  /** The runner's own time limit for a job, in ms. */
  timeoutMs?: number;
  /** The owner's private-details list for the merge-line scan (BOS-979); null or absent when none is set. Never logged. */
  scanList?: () => Promise<string | null>;
  /** Says so when a set list can't be read (BOS-1093): one warning and one owner notification per failure streak. */
  scanListWarning?: ScanListWarning;
  /** BOS-1435: check workers. Absent (as in older tests) means none. */
  workers?: {
    eligible: (companyId: string) => Promise<Eligible[]>;
    /** BOS-4073: enabled, connected workers set up for this company that cannot take jobs right now (e.g. out-of-date tools). */
    ineligible?: (companyId: string) => Promise<IneligibleWorker[]>;
    send: (workerId: string, command: WorkerCommand) => boolean;
    isConnected: (workerId: string) => boolean;
  };
  /**
   * BOS-1436: how a worker gets the code. The company runner packs the job's commit as a git bundle and uploads it; the
   * worker downloads it. Absent, or a runner without the "check-bundle" feature: no worker gets a job (it couldn't check
   * anything), and every path is as before.
   */
  bundles?: {
    store: Pick<CheckBundleStore, "remove" | "sweep">;
    canPack: (runnerId: string) => boolean;
    pack: (runnerId: string, cmd: { projectId: string; jobId: string; commit: string; haves: string[]; full: boolean }) => Promise<CheckBundleInfo>;
  };
  /** How long a dropped worker has to come back before its jobs go back in line (default three heartbeats). */
  workerGraceMs?: number;
  /** Only the leader re-queues a dropped worker's jobs (a standby closed the socket itself). Absent: always the leader. */
  isLeader?: () => boolean;
  /**
   * A runner drain (image update or setting change) is under way (BOS-1471): which wait it is ("runner-drain", or
   * "owner-force" once the owner chose to stop checks or runs), or null/false when none. `true` means "runner-drain".
   * What it stops is that wait's `blocks` in WAIT_RULES (BOS-2108): the runner takes nothing new, a worker quick checks only.
   */
  drainPending?: () => Promise<WaitKind | boolean | null>;
};

/** BOS-4943: valid 40-char SHA-1 or 64-char SHA-256 commit SHA for BOSSMAN_MERGE_BASE. */
const MERGE_BASE_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;

/** A quick check's time limit; exported so the stuck-work ledger's check-over-limit rule reads the same figure (BOS-3247). */
export const DEFAULT_TIMEOUT = 30 * 60_000;
/** The full check takes 30 to 50 minutes (CLAUDE.md), so a full job gets longer than a quick one. */
export const FULL_TIMEOUT = 90 * 60_000;
/** The limit a job runs under (check-dispatcher sends it with the job): a full scope, and every merge job, gets the full one. */
export const checkLimitMs = (j: { scope: string }): number => (j.scope === "full" ? FULL_TIMEOUT : DEFAULT_TIMEOUT);
const verdict = (j: CheckJob) =>
  j.state === "passed"
    ? `The ${j.scope} check of your ticket passed.`
    : j.state === "failed"
      ? checkTimedOutForSlot({ exitCode: j.exitCode, output: j.logTail ?? "" })
        ? `The ${j.scope} check of your ticket never ran: it gave up waiting for a check slot after ${SLOT_RETRY_ATTEMPTS} tries, so nothing was tested.`
        : `The ${j.scope} check of your ticket FAILED: ${j.reason ?? ""}`
      : `Your ${j.scope} check did not finish (${j.state}): ${j.reason ?? "no reason recorded"}`;

export function checkDispatcher(db: Db, deps: CheckDispatcherDeps) {
  const queue = checkQueue(db);
  /** Checks at once each connected runner said it runs (hello, BOS-1471). A runner that said nothing has no entry: no cap. */
  const runnerSlots = new Map<string, number>(); // lost on restart, harmless because each runner says its count again when it reconnects.
  const scanList = deps.scanList ? scanListReader({ read: deps.scanList, ...deps.scanListWarning }) : null;
  const graceMs = deps.workerGraceMs ?? HEARTBEAT_MS * 3;
  // shortcut: a dropped worker's pending re-queue, cancelled if it says hello again in time; lost on restart, harmless because
  // a worker that comes back re-syncs in its hello (onWorkerHello), and one that never does is ended by the no-output sweep, as for a runner.
  const graceTimers = new Map<string, NodeJS.Timeout>();

  // BOS-1436, all in memory: a restart re-queues every running job anyway, and the bundle folder is cleared at start-up.
  // shortcut: what each worker last said it holds, per project (the next bundle's base); lost on restart, harmless because
  // a worker sends its repos again in its hello.
  const haves = new Map<string, Map<string, string[]>>();
  // shortcut: the job a runner may upload a bundle for right now, and which runner (the upload route asks); lost on restart,
  // harmless because the pack request dies with the process and the job is re-queued.
  const uploading = new Map<string, string>();
  // shortcut: each worker job getting its code, and whether the full history was already sent; lost on restart, harmless
  // because the job is re-queued and starts over.
  const fetching = new Map<string, { job: CheckJob; worker: Eligible; list: string | null | undefined; full: boolean }>();
  // shortcut: workers that couldn't get a job's code, so the job goes elsewhere instead of looping back to them; lost on restart,
  // harmless because at worst the job is offered to that worker once more and fails over again.
  const noCodeOn = new Map<string, Set<string>>();

  // shortcut: code being packed for a worker right now (not awaited by pump); settled() waits for them, for tests and shutdown.
  // Lost on restart, harmless because the promises die with the process.
  const inFlight = new Set<Promise<unknown>>();
  const track = (p: Promise<unknown>) => {
    const t = p.catch(() => {}).finally(() => inFlight.delete(t));
    inFlight.add(t);
  };

  /** The company runner, when it is up and can pack code for workers; null means no worker can get any job's code. */
  async function packerFor(companyId: string): Promise<string | null> {
    if (!deps.bundles) return null;
    const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, companyId));
    return runner && deps.isConnected(runner.id) && deps.bundles.canPack(runner.id) ? runner.id : null;
  }

  /** BOS-1628: how many times a job went back in line after a machine fault (the counter is lost on a server restart, which only allows a few more tries). */
  // shortcut: lost on restart, harmless because a restart only allows a few more tries of a job that is capped at MACHINE_FAULT_RETRIES.
  const machineFaults = new Map<string, number>();
  /** BOS-4902: how many times a pre-review check went back in line after it only timed out waiting for a slot (lost on restart, same as above: at most a few more tries). */
  // shortcut: lost on restart, harmless because a restart only allows a few more tries of a job capped at SLOT_RETRY_ATTEMPTS.
  const slotTimeouts = new Map<string, number>();

  /** A job ended, was cancelled or went back in line: its bundle and its fetch state go. */
  function forgetCode(jobId: string, alsoExclusions: boolean) {
    deps.bundles?.store.remove(jobId);
    fetching.delete(jobId);
    uploading.delete(jobId);
    if (alsoExclusions) noCodeOn.delete(jobId);
  }

  const stillOn = async (jobId: string, workerId: string) =>
    (await db.select({ id: checkJobs.id }).from(checkJobs).where(and(eq(checkJobs.id, jobId), eq(checkJobs.state, "running"), eq(checkJobs.workerId, workerId)))).length > 0;

  /**
   * The worker couldn't get the code: the job goes back in line (not a failed check, so no ticket bounces) and this worker
   * is left out for it, so the runner or another worker takes it.
   */
  async function noCode(jobId: string, w: { id: string; name: string }, why: string) {
    const out = noCodeOn.get(jobId) ?? new Set<string>();
    out.add(w.id);
    noCodeOn.set(jobId, out);
    forgetCode(jobId, false);
    await queue.requeue(jobId, `Couldn't get the code to the check worker "${w.name}" (${why.slice(0, 300)}), so the check went back in line.`, { workerId: w.id });
    await pump();
  }

  /** Has the company runner pack the job's code for the worker, then sends the worker the job with it. Never throws. */
  async function codeFor(job: CheckJob, w: Eligible, list: string | null | undefined, runnerId: string, full: boolean) {
    fetching.set(job.id, { job, worker: w, list, full });
    uploading.set(job.id, runnerId);
    // Also resets the no-output clock: a first full bundle can take a minute or two to pack and upload.
    await queue.progress(job.id, { workerId: w.id }, "Getting the code to the check worker.").catch(() => {});
    let info: CheckBundleInfo;
    try {
      info = await deps.bundles!.pack(runnerId, { projectId: job.projectId, jobId: job.id, commit: job.commit, haves: full ? [] : (haves.get(w.id)?.get(job.projectId) ?? []), full });
    } catch (err) {
      uploading.delete(job.id);
      if (await stillOn(job.id, w.id)) await noCode(job.id, w, `the company runner couldn't pack it: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
      return;
    }
    uploading.delete(job.id);
    // Cancelled, re-queued or ended while the runner packed: the bundle has nobody to go to.
    if (!(await stillOn(job.id, w.id))) {
      forgetCode(job.id, false);
      return;
    }
    const sent = deps.workers!.send(w.id, { ...runCommand(job, list, w.limits), bundle: info });
    if (!sent) {
      forgetCode(job.id, false);
      await queue.requeue(job.id, `The check worker "${w.name}" could not be reached when the check was due to start, so it went back in line.`, { workerId: w.id });
      await pump();
    }
  }

  /**
   * BOS-3569: the CEO's notice that a ticket was picked as the fix for a red main (fix-first.ts). True when it got through or
   * there is no one to tell (no wake, no CEO): syncFixFirst then records the pick. False (the wake failed or was dropped): the
   * pick stays unrecorded and the next pump tells again; tellOnce logs each failure.
   */
  async function tellCeoFixFirst(p: FixFirstPick): Promise<boolean> {
    const wake = deps.wake;
    if (!wake) return true;
    const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, p.companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
    if (!ceo) return true;
    return !!(await tellOnce(`fix first ${p.ticketId}`, async () => wake(ceo.id, { ticketId: p.ticketId, reason: FIX_FIRST_WAKE, note: fixFirstNote(p), priority: 2 }), deps.log));
  }

  async function ended(job: CheckJob, opts: { toldSlotCeo?: boolean } = {}) {
    const kept = job.state === "failed" || job.state === "stuck" ? await queue.logChars(job.id).catch(() => null) : null;
    // BOS-4234: if prioritise_merge or setting fixesLive booked a CEO wake for this ticket's next check, consume it on
    // pass/fail/stuck and wake the CEO immediately. Cancelled/superseded checks keep the booking for the real next check.
    let wokenCeoId: string | null = null;
    if (deps.wake && !isMainRerun(job)) {
      const watch = await consumeCeoCheckWatch(db, job);
      if (watch) {
        const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, job.companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
        if (ceo) {
          const [t] = await db
            .select({ number: tickets.number, title: tickets.title, prefix: companies.ticketPrefix })
            .from(tickets)
            .innerJoin(companies, eq(companies.id, tickets.companyId))
            .where(eq(tickets.id, job.ticketId));
          const wake = deps.wake;
          const note = ceoCheckWatchNote(job, watch, t ?? null, kept);
          const told = await tellOnce(`ceo check watch ${job.id}`, async () => wake(ceo.id, { ticketId: job.ticketId, reason: LIVE_CHECK_RESULT_WAKE, note, priority: 2 }), deps.log);
          if (told) {
            wokenCeoId = ceo.id;
          } else {
            await bookCeoCheckWatch(db, { companyId: watch.companyId, ticketId: watch.ticketId, trigger: watch.trigger }, new Date(watch.bookedAt)).catch(() => undefined);
          }
        }
      }
    }
    // BOS-4902: when the failed check only timed out for a slot and the CEO was told, the author is not woken as well.
    if (job.requestedBy && deps.wake && job.requestedBy !== wokenCeoId && !opts.toldSlotCeo) {
      const where = kept ? `\n\n${fullLogPointer(job.id, job.ticketId, kept)}` : "";
      const tail = (job.logTail ? `\n\nEnd of the log:\n${job.logTail.slice(-1500)}` : "") + where;
      // BOS-2632: a failed result wake is logged, not retried: the job keeps its result (check_log, the ticket's checks), a held
      // ticket is settled by onEnded below, and an In progress ticket left without a run is the missed-work sweep's to wake.
      const agentId = job.requestedBy;
      const wake = deps.wake;
      await tellOnce(`check result ${job.id}`, async () => wake(agentId, { ticketId: job.ticketId, reason: "check_result", note: `${verdict(job)}${tail}`, priority: 2 }), deps.log);
    }
    await Promise.resolve(deps.onEnded?.(job)).catch(() => {});
  }

  const runCommand = (job: CheckJob, list: string | null | undefined, limits?: CheckLimits) => {
    // BOS-1043: only the merge gate's job carries the list. An agent-requested check reports its scan result back to the
    // agent, so a listed value named by file and line would let it test guesses against the owner's list.
    const sendList = !!list && job.kind === "merge";
    const baseCommand = job.command ?? deps.defaultCommand?.(job) ?? (job.scope === "full" ? "scripts/check-all.sh" : "scripts/check-quick.sh");
    // BOS-4943: pass the merge-queue base commit in the command so scripts/check-quick.sh can pick affected web browser
    // tests from the ticket's own change rather than tickets ahead in the merge queue, on both the company runner and
    // existing check workers without rebuilding worker images (same dispatch-only pattern as BOS-3145).
    const mergeBase = job.kind === "merge" && job.mergeBase && MERGE_BASE_SHA.test(job.mergeBase) ? job.mergeBase : null;
    const command =
      job.kind === "pre_review"
        ? `export BOSSMAN_PRE_REVIEW_CHECK=1; ${baseCommand}`
        : mergeBase
          ? `export BOSSMAN_MERGE_BASE=${mergeBase}; ${baseCommand}`
          : baseCommand;
    return {
      type: "check.run" as const,
      jobId: job.id,
      projectId: job.projectId,
      ticketId: job.ticketId,
      commit: job.commit,
      // BOS-3145: the pre-review mark also goes in the command itself. The runner sets it from `kind` (kindEnv, BOS-2977),
      // but only a runner or worker built after BOS-2977 does, and a check worker is never updated by a runner update (its
      // code isn't compared, docs/34-check-workers.md): the Truenas worker kept running pre-review checks without it and
      // five ran out of their 30 minutes in a day. The command runs under `sh -c`, so the export reaches the script on any
      // runner or worker version. Sent only, never stored: the queue still compares the job's own command.
      command,
      timeoutMs: deps.timeoutMs ?? (job.scope === "full" ? FULL_TIMEOUT : DEFAULT_TIMEOUT),
      ...(sendList ? { scanList: list } : {}),
      ...(limits ? { limits } : {}),
      // BOS-2977: read from the row at dispatch, so a queued pre-review job lifted to merge (enqueueIn) goes out as merge.
      // Any kind but pre_review is sent as merge: the strict side.
      kind: job.kind === "pre_review" ? ("pre_review" as const) : ("merge" as const),
    };
  };

  /** Stop a job on whichever machine has it. */
  const stopOn = (job: Pick<CheckJob, "id" | "runnerId" | "workerId">) => {
    if (job.workerId) deps.workers?.send(job.workerId, { type: "check.cancel", jobId: job.id });
    else if (job.runnerId) deps.send(job.runnerId, { type: "check.cancel", jobId: job.id });
  };

  // shortcut: lost on restart, harmless because the next tick rebuilds it and the idle clock simply starts again; upgrade only if alarms must survive restarts.
  /** R46: a machine with a free slot that is not taking a queued job, since when and why. */
  const idle = new Map<string, Omit<IdleSlot, "minutes">>();

  /** Start whatever the free slots allow. Safe to call any time: a job is never claimed twice. */
  /**
   * BOS-2225: an out-of-memory retry avoids a machine only if another machine would really accept this job, or it would
   * sit queued with no card. A merge or full job needs a machine that takes merges and is not draining; a worker also
   * needs the job's code (noCodeOn). A quick job is never avoided (only merge jobs carry an avoid).
   */
  function otherTakesRule(runnerPolicy: SlotPolicy | null, workers: Array<{ id: string; limit: number; policy?: SlotPolicy }>, workerQuickOnly: boolean) {
    return (job: CheckJob, thisKey: string): boolean => {
      const long = job.kind === "merge" || job.scope === "full";
      if (thisKey !== MACHINE_RUNNER && runnerPolicy && job.avoidMachine !== MACHINE_RUNNER && (!long || runnerPolicy.takes !== "checks")) return true;
      return workers.some((w) => w.id !== thisKey && w.id !== job.avoidMachine && w.limit > 0 && (!long || (!workerQuickOnly && w.policy?.takes !== "checks")) && !noCodeOn.get(job.id)?.has(w.id));
    };
  }

  async function pump(): Promise<void> {
    // BOS-3569 rule D: while main is red, the queued quick and merge checks of its fix are marked to start first; the CEO is
    // told once per ticket and red spell which ticket was picked and why, before the pick is recorded (a restart repeats it, never loses it).
    await syncFixFirst(db, new Date(), tellCeoFixFirst);
    // The runner is about to be swapped: a job started now would be killed by it, so the runner takes nothing new.
    // BOS-2108: a check worker follows the drain's row in WAIT_RULES, which does not block "quick-check-worker". The swap
    // does not touch the worker's container, and the drain does not wait for worker jobs (runner-busy counts runner jobs
    // only), so a worker's quick check neither dies in the swap nor holds it back. It is matched with the runner's image
    // as it is now (DR-042, by tools since BOS-1570), like a job it started a second before the drain; once the swap
    // lands, eligible() compares with the new image and a worker that no longer matches takes nothing more. Merge and
    // full checks wait for the swap (the row blocks them), as under a server update (BOS-1748). Before this, the
    // worker sat idle for the whole drain: 14:44:50 to 14:54:10 on 20 Nov (BOS-2106).
    const raw = (await deps.drainPending?.()) ?? null;
    const drain: WaitKind | null = raw === true ? "runner-drain" : raw || null;
    if (drain && blocksClass(drain, "quick-check-worker")) return;
    const workerQuickOnly = !!drain && (blocksClass(drain, "merge-check") || blocksClass(drain, "full-check"));
    const queuedCompanies = await db.selectDistinct({ companyId: checkJobs.companyId }).from(checkJobs).where(eq(checkJobs.state, "queued"));
    for (const k of [...idle.keys()]) if (!queuedCompanies.some((q) => q.companyId === idle.get(k)!.companyId)) idle.delete(k);
    for (const { companyId } of queuedCompanies) {
      // R46: what each machine with a free slot said when it took nothing this pass; the second (non-dedicated) pass wins.
      const declined = new Map<string, { machine: string; why: CheckDecline | null }>();
      const settle = () => {
        for (const [k, v] of [...idle]) if (v.companyId === companyId) idle.delete(k);
        const t = new Date();
        for (const [k, d] of declined) {
          if (!d.why) continue;
          const before = prior.get(k);
          // BOS-4073: a not_ready worker refuses every queued job for the same machine reason, so keep its idle clock
          // across passes even if the oldest queued job shifts to the next one in line.
          const same = before && before.code === d.why.code && (before.jobId === d.why.jobId || d.why.code === "not_ready");
          idle.set(k, { companyId, machineKey: k, machine: d.machine, ...d.why, since: same ? before.since : t });
        }
      };
      const prior = new Map([...idle].filter(([, v]) => v.companyId === companyId));
      const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, companyId));
      // During a drain the runner is not offered jobs (every check class is in its row's `blocks`), but it still packs code for workers.
      const runnerUp = !drain && !!runner && deps.isConnected(runner.id) && deps.can(runner.id);
      // BOS-1436: a worker gets the code only through the company runner, so with no runner able to pack it, no worker is used.
      const packer = runner && deps.bundles && deps.isConnected(runner.id) && deps.bundles.canPack(runner.id) ? runner.id : null;
      const workers = packer ? ((await deps.workers?.eligible(companyId)) ?? []) : [];
      const notReady = packer ? ((await deps.workers?.ineligible?.(companyId)) ?? []) : [];
      const noteNotReady = async () => {
        if (!notReady.length) return;
        const now = new Date();
        for (const w of notReady) {
          const waiting = await queue.nextForWorker(companyId, now, workerQuickOnly, w.takes);
          if (!waiting) continue;
          const text = w.reason.replace(/^Out of date:/, "it is out of date:").replace(/^(It|Its|The) /, (m) => m.toLowerCase());
          declined.set(`worker:${w.id}`, {
            machine: `check worker "${w.name}"`,
            why: { jobId: waiting.id, ticketId: waiting.ticketId, kind: waiting.kind, scope: waiting.scope, code: "not_ready", text, expected: false },
          });
        }
      };
      if (!runnerUp && !workers.length) {
        await noteNotReady();
        settle();
        continue;
      }
      // A list that can't be read must not stop the line: the scan then runs its secret rules only, and says so once (BOS-1093).
      const list = await scanList?.forScan();
      // BOS-1602: two passes. The first fills only slots set aside for one kind (kept for merges, a merges-only or a
      // checks-only machine), so a merge goes to a kept slot and a quick check to a checks-only machine before either takes
      // an "either" slot. The second fills the either slots as before. With nothing set there are no such slots, the first
      // pass claims nothing and this is the old order: the runner first, then each worker.
      const split = !isDefaultPolicy(await queue.runnerPolicy()) || workers.some((w) => w.policy && !isDefaultPolicy(w.policy));
      const runnerPolicy = runnerUp ? await queue.runnerPolicy() : null;
      // BOS-4581: the company's ready machines, so the queue keeps the last quick-capable slot open across them all.
      const runnerLimit = runnerUp ? Math.min(await queue.slots(), runnerSlots.get(runner!.id) ?? Infinity) : 0;
      const companyMachines: SlotMachine[] = [
        ...(runnerLimit > 0 && runnerPolicy ? [{ key: MACHINE_RUNNER, limit: runnerLimit, policy: runnerPolicy }] : []),
        ...workers.map((w) => ({ key: w.id, limit: w.limit, policy: w.policy ?? DEFAULT_SLOT_POLICY })),
      ];
      const otherTakes = otherTakesRule(runnerPolicy, workers, workerQuickOnly);
      for (const dedicatedOnly of split ? [true, false] : [false]) {
        // The company runner first, so a worker only gets what the runner has no free slot for. BOS-1471: the runner's
        // limit is also capped by the slots it reported in hello.
        if (runnerUp) {
          const r = await queue.claimNextWhy(runner!.id, new Date(), companyId, runnerSlots.get(runner!.id), { dedicatedOnly, othersUp: otherTakes, machines: companyMachines });
          if (!dedicatedOnly) declined.set(`runner:${runner!.id}`, { machine: "the company runner", why: r.declined });
          for (const job of r.jobs) {
            const sent = deps.send(runner!.id, runCommand(job, list));
            if (!sent) await queue.requeue(job.id, "The runner could not be reached when the check was due to start, so it went back in line.");
          }
        }
        // BOS-1435: then each ready worker. A merge job carries the owner's list here too: a worker has the runner's trust for
        // checks (it already sees the source), the socket is TLS like the runner's, and the list is never logged.
        // BOS-1436: the job starts on the worker once the runner has packed its code (not awaited, so a 190 MB first bundle
        // never holds up the line); a job this worker couldn't get the code for is left to the others.
        for (const w of workers) {
          const r = await queue.claimOnWhy({ workerId: w.id }, w.limit, new Date(), companyId, (id) => !!noCodeOn.get(id)?.has(w.id), { policy: w.policy, dedicatedOnly, quickOnly: workerQuickOnly, othersUp: otherTakes, machines: companyMachines });
          if (!dedicatedOnly) declined.set(`worker:${w.id}`, { machine: `check worker "${w.name}"`, why: r.declined });
          for (const job of r.jobs) track(codeFor(job, w, list, packer!, false));
        }
      }
      // A job another machine took in this same pass is no longer waiting: only a job still queued counts as declined.
      for (const [k, d] of declined) if (d.why && !(await stillQueued(d.why.jobId))) declined.set(k, { ...d, why: null });
      await noteNotReady();
      settle();
    }
  }

  const stillQueued = async (jobId: string) => (await db.select({ id: checkJobs.id }).from(checkJobs).where(and(eq(checkJobs.id, jobId), eq(checkJobs.state, "queued")))).length > 0;

  /** R46: free check slots that did not take a queued job they could take, with how long (see `claimOnWhy`). */
  function idleSlots(companyId?: string, now = new Date()): IdleSlot[] {
    return [...idle.values()].filter((s) => !companyId || s.companyId === companyId).map((s) => ({ ...s, minutes: Math.max(0, Math.floor((now.getTime() - s.since.getTime()) / 60_000)) }));
  }

  /** BOS-1602: the company's ready machines with their limits and splits, for "why it waits" on the queue view. */
  async function machines(companyId: string): Promise<MachineView[]> {
    const workers = (await packerFor(companyId)) ? ((await deps.workers?.eligible(companyId)) ?? []) : [];
    return [{ workerId: null, limit: await queue.slots(), policy: await queue.runnerPolicy() }, ...workers.map((w) => ({ workerId: w.id, limit: w.limit, policy: w.policy ?? DEFAULT_SLOT_POLICY }))];
  }

  /**
   * BOS-1602: the merge train seats one member per slot that can run a merge check (DR-059), so a checks-only machine adds
   * no seat. Never below one, so the train still lands one at a time if the owner set every machine to checks only.
   */
  async function mergeCapacity(companyId: string): Promise<number> {
    const n = (await machines(companyId)).reduce((sum, m) => sum + (m.policy.takes === "checks" ? 0 : m.limit), 0);
    return Math.max(1, n);
  }

  /** BOS-4671: `checkQueue.mergeRoom` over the machines that can be given a check now, the runner capped as in `pump`. */
  async function mergeRoom(companyId: string, now: Date, withinMs: number) {
    const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, companyId));
    const up = !!runner && deps.isConnected(runner.id) && deps.can(runner.id);
    const cap = (runner && runnerSlots.get(runner.id)) ?? Infinity;
    const usable = (await machines(companyId))
      .filter((m) => m.workerId || up)
      .map((m) => (m.workerId ? m : { ...m, limit: Math.min(m.limit, cap) }));
    // The claim's own rules, so a job it holds back is not read as one a free slot would take.
    const workers = usable.flatMap((m) => (m.workerId ? [{ id: m.workerId, limit: m.limit, policy: m.policy }] : []));
    return queue.mergeRoom(companyId, usable, now, withinMs, {
      skip: (jobId, thisKey) => !!noCodeOn.get(jobId)?.has(thisKey),
      othersUp: otherTakesRule(usable.find((m) => !m.workerId)?.policy ?? null, workers, false),
    });
  }

  /**
   * The whole number of checks a company can run at once: the runner's slots plus each ready worker's limit. The merge
   * train seats one member per slot (DR-059), so its seats grow with the machines; with no worker this is the slots setting.
   */
  async function capacity(companyId: string): Promise<number> {
    const workers = (await packerFor(companyId)) ? ((await deps.workers?.eligible(companyId)) ?? []) : [];
    return (await queue.slots()) + workers.reduce((n, w) => n + w.limit, 0);
  }

  async function done(machine: string | { workerId: string }, msg: { jobId: string; commit: string; exitCode: number | null; timedOut: boolean; tail: string; fullLog?: string; stages?: Array<{ name: string; seconds: number; files?: number; skipped?: boolean }>; ranFull?: boolean; squeeze?: Array<{ file: string; result: "pass" | "failed" | "no_answer" | "error" }> }) {
    // BOS-1628: the install died of the machine (EAGAIN, ENOSPC, EMFILE), not the branch. Back in line, never a failed check for
    // the agent, up to MACHINE_FAULT_RETRIES times for one job; after that it fails with the reason in the log, so it can't loop.
    if (msg.exitCode === 75 && !msg.timedOut && msg.tail.includes(MACHINE_FAULT_MARKER)) {
      const n = machineFaults.get(msg.jobId) ?? 0;
      if (n < MACHINE_FAULT_RETRIES) {
        const back = await queue.requeue(msg.jobId, `The check could not install its packages on this machine (a machine fault, not the code), so it went back in line (try ${n + 1} of ${MACHINE_FAULT_RETRIES}).`, machine);
        if (back) {
          machineFaults.set(msg.jobId, n + 1);
          const ack = { type: "check.ack" as const, jobId: msg.jobId };
          if (typeof machine === "string") deps.send(machine, ack);
          else deps.workers?.send(machine.workerId, ack);
          forgetCode(msg.jobId, false);
          await pump();
          return;
        }
      }
    }
    // BOS-4902: a pre-review check that gave up only waiting for a check slot ran no step, so nothing about the code failed.
    // Queue it again at its old place (the same job keeps its queue time) a stated number of tries, then let it end: a held
    // ticket's check-hold keeps it in review and tells the CEO the check never ran, instead of sending the author back.
    let slotPre: { companyId: string; ticketId: string; scope: string } | null = null;
    if (!msg.timedOut && checkTimedOutForSlot({ exitCode: msg.exitCode, output: msg.tail })) {
      const [pre] = await db.select({ kind: checkJobs.kind, companyId: checkJobs.companyId, ticketId: checkJobs.ticketId, scope: checkJobs.scope }).from(checkJobs).where(eq(checkJobs.id, msg.jobId));
      if (pre?.kind === "pre_review") {
        slotPre = pre;
        const tries = (slotTimeouts.get(msg.jobId) ?? 0) + 1;
        if (tries < SLOT_RETRY_ATTEMPTS) {
          const back = await queue.requeue(msg.jobId, `The ${pre.scope === "full" ? "full" : "quick"} check only waited for a check slot and never ran (try ${tries} of ${SLOT_RETRY_ATTEMPTS}), so it went back in line. Nothing failed.`, machine);
          if (back) {
            slotTimeouts.set(msg.jobId, tries);
            const ack = { type: "check.ack" as const, jobId: msg.jobId };
            if (typeof machine === "string") deps.send(machine, ack);
            else deps.workers?.send(machine.workerId, ack);
            forgetCode(msg.jobId, false);
            const label = pre.scope === "full" ? "full check" : "quick check";
            await record(db, {
              companyId: pre.companyId,
              ticketId: pre.ticketId,
              kind: "quick_check_lock_wait",
              summary: `The ${label} only waited for a check slot and never ran (try ${tries} of ${SLOT_RETRY_ATTEMPTS}), so it went back in line at its old place. Nothing failed; no need to run it by hand.`,
            }).catch(() => {});
            await pump();
            return;
          }
        }
      }
    }
    slotTimeouts.delete(msg.jobId);
    const job = await queue.complete(msg.jobId, { runnerId: machine, commit: msg.commit, exitCode: msg.exitCode, logTail: msg.tail, timedOut: msg.timedOut, fullLog: msg.fullLog, stages: msg.stages, ranFull: msg.ranFull, squeeze: msg.squeeze });
    // The machine may forget the result once the server has seen the job end, whether or not this answer counted.
    const ack = { type: "check.ack" as const, jobId: msg.jobId };
    if (typeof machine === "string") deps.send(machine, ack);
    else deps.workers?.send(machine.workerId, ack);
    if (job) forgetCode(job.id, true);
    const toldSlotCeo = job && slotPre ? await tellSlotTimeoutCeo(job, slotPre).catch(() => false) : false;
    if (job) await ended(job, { toldSlotCeo });
    await pump();
  }

  /**
   * BOS-4902: after its tries, a quick check that never ran is told to the CEO. A held ticket is told by check-hold's
   * settle, which keeps it in review. Returns true when the CEO (or the hold's settle) is the one told, so ended() does
   * not also wake the author.
   */
  async function tellSlotTimeoutCeo(job: CheckJob, pre: { companyId: string; ticketId: string }): Promise<boolean> {
    const [t] = await db.select({ title: tickets.title, systemState: tickets.systemState, checkHoldAt: tickets.checkHoldAt }).from(tickets).where(eq(tickets.id, pre.ticketId));
    if (!t) return false;
    if (t.systemState === "review" && t.checkHoldAt) return true;
    const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, pre.companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
    if (!ceo || !deps.wake) return false;
    const wake = deps.wake;
    const told = await tellOnce(
      `slot timeout ceo ${job.id}`,
      async () =>
        wake(ceo.id, {
          ticketId: pre.ticketId,
          reason: "decision",
          priority: 2,
          note: `The ${job.scope === "full" ? "full" : "quick"} check of ticket "${t.title}" (${job.commit.slice(0, 8)}) never ran: it waited for a check slot and gave up after ${SLOT_RETRY_ATTEMPTS} tries, so nothing in the code was tested or failed. Its author was not sent back. Ask the author to request the check again once the check line has room.`,
        }),
      deps.log,
    );
    return told !== null;
  }

  /** Cancel one job with its reason, stop it on the machine running it, and start the next in the freed slot. */
  async function cancelJob(jobId: string, reason: string) {
    const [before] = await db.select().from(checkJobs).where(eq(checkJobs.id, jobId));
    const job = await queue.cancel(jobId, reason);
    if (job) {
      forgetCode(jobId, true);
      if (before?.state === "running") stopOn(before);
      await ended(job);
      await pump();
    }
    return job;
  }

  /** BOS-1757 / BOS-4110: the messages recorded on an orphaned merge check whose ticket left review or whose merge was stopped. */
  const NEWER_COMMIT_TEXT = "A newer commit of this ticket was queued for checking, so this running merge check was stopped.";
  const LEFT_REVIEW_TEXT = "The ticket left review, so its merge check was stopped.";

  return {
    pump,
    idleSlots,
    capacity,
    mergeCapacity,
    machines,
    mergeRoom,

    /** Resolves once no worker's code is being packed (it keeps waiting while new ones start). */
    async settled() {
      while (inFlight.size) await Promise.all([...inFlight]);
    },

    onDone: (runnerId: string, msg: Parameters<typeof done>[1]) => done(runnerId, msg),

    async onProgress(runnerId: string, msg: { jobId: string; tail: string }) {
      await queue.progress(msg.jobId, runnerId, msg.tail);
    },

    /** The checks at once this runner reported in hello, or undefined (older runner, or none said yet). Settings → Checks shows the smaller of this and check_slots. */
    runnerSlots: (runnerId: string): number | undefined => runnerSlots.get(runnerId),

    /**
     * A runner said hello with the jobs it is running. Jobs it was given before `helloAt` that it no longer lists go back
     * in line (it restarted); jobs it lists that the server does not have running on this runner (stopped while it was
     * disconnected, or given to another machine) are cancelled on it so they cannot run on beside a new job (BOS-4839).
     * `helloAt` is taken right before the runner is marked connected: a pump in between may already have sent it a job its
     * hello couldn't list, and that job (started at or after `helloAt`) must neither be re-queued nor cancelled.
     */
    async onHello(runnerId: string, running: string[] | undefined, slots?: number, helloAt?: Date) {
      if (slots) runnerSlots.set(runnerId, slots);
      else runnerSlots.delete(runnerId);
      const mine = await db
        .select({ id: checkJobs.id, startedAt: checkJobs.startedAt })
        .from(checkJobs)
        .where(and(eq(checkJobs.state, "running"), eq(checkJobs.runnerId, runnerId)));
      const mineIds = new Set(mine.map((r) => r.id));
      const alive = new Set(running ?? []);
      for (const { id, startedAt } of mine) {
        if (!alive.has(id) && (!helloAt || (startedAt && startedAt < helloAt))) {
          await queue.requeue(id, "The runner restarted or lost this check, so it was put back in line.");
        }
      }
      for (const id of alive) {
        if (!mineIds.has(id)) deps.send(runnerId, { type: "check.cancel", jobId: id });
      }
      await pump();
    },

    onWorkerDone: (workerId: string, msg: Parameters<typeof done>[1]) => done({ workerId }, msg),

    async onWorkerProgress(workerId: string, msg: { jobId: string; tail: string }) {
      await queue.progress(msg.jobId, { workerId }, msg.tail);
    },

    /**
     * A worker said hello with the jobs it is running. Jobs it was given but doesn't list go back in line (it restarted);
     * jobs it lists that the server didn't give it (re-queued while it was away, or given elsewhere) are stopped on it,
     * so a late duplicate can't run on.
     * `helloAt` is when the hello arrived, taken before the worker was marked connected: a pump in between may already have
     * sent it a job its hello couldn't list, and that job (started at or after `helloAt`) must not be re-queued.
     */
    async onWorkerHello(workerId: string, running: string[] | undefined, helloAt = new Date(), repos?: WorkerRepos) {
      const t = graceTimers.get(workerId);
      if (t) clearTimeout(t);
      graceTimers.delete(workerId);
      if (repos) haves.set(workerId, new Map(repos.map((r) => [r.projectId, r.haves])));
      const mine = new Set(
        (
          await db
            .select({ id: checkJobs.id })
            .from(checkJobs)
            .where(and(eq(checkJobs.state, "running"), eq(checkJobs.workerId, workerId), lt(checkJobs.startedAt, helloAt)))
        ).map((r) => r.id),
      );
      const alive = new Set(running ?? []);
      // A job whose code the runner is still packing hasn't been sent to the worker yet, so it isn't in its list: it stays.
      for (const id of mine)
        if (!alive.has(id) && !uploading.has(id)) {
          forgetCode(id, false);
          await queue.requeue(id, "The check worker restarted or lost this check, so it was put back in line.");
        }
      for (const id of alive) if (!mine.has(id)) deps.workers?.send(workerId, { type: "check.cancel", jobId: id });
      await pump();
    },

    /**
     * A worker's socket closed. Unlike a company runner it may never come back, so its running jobs go back in line after
     * the grace period unless it has reconnected by then.
     */
    onWorkerGone(workerId: string) {
      const old = graceTimers.get(workerId);
      if (old) clearTimeout(old);
      const t = setTimeout(() => {
        graceTimers.delete(workerId);
        // A server that stepped down closed every socket itself; the worker redials the new leader, which owns its jobs now.
        if (deps.workers?.isConnected(workerId) || (deps.isLeader && !deps.isLeader())) return;
        void queue
          .requeueWorker(workerId, "The check worker running this check went offline, so it was put back in line.")
          .then((jobs) => {
            for (const j of jobs) forgetCode(j.id, false);
            return pump();
          })
          .catch(() => {});
      }, graceMs);
      t.unref?.();
      graceTimers.set(workerId, t);
    },

    /** The owner turned a worker off or removed it: its running jobs go back in line now (the caller closes its socket). */
    async onWorkerOff(workerId: string, why: string) {
      const t = graceTimers.get(workerId);
      if (t) clearTimeout(t);
      graceTimers.delete(workerId);
      const jobs = await queue.requeueWorker(workerId, why);
      for (const j of jobs) {
        forgetCode(j.id, false);
        deps.workers?.send(workerId, { type: "check.cancel", jobId: j.id });
      }
      haves.delete(workerId);
      await pump();
      return jobs;
    },

    /** BOS-1436: the worker lacks a thin bundle's base. It gets the full history once; a second ask gives up on it. */
    async onWorkerNeedCode(workerId: string, jobId: string) {
      const f = fetching.get(jobId);
      if (!f || f.worker.id !== workerId || !(await stillOn(jobId, workerId))) return;
      if (f.full) return noCode(jobId, f.worker, "the full history didn't work either");
      const packer = await packerFor(f.job.companyId);
      if (!packer) return noCode(jobId, f.worker, "the company runner is offline");
      await codeFor(f.job, f.worker, f.list, packer, true);
    },

    /** BOS-1436: the worker couldn't get the code at all: back in line, not a failed check. */
    async onWorkerNoCode(workerId: string, jobId: string, reason: string) {
      if (!(await stillOn(jobId, workerId))) return;
      await noCode(jobId, { id: workerId, name: fetching.get(jobId)?.worker.name ?? "worker" }, reason);
    },

    /** BOS-1436: what the worker holds now (after a fetch); its job is under way, so its bundle can go. */
    onWorkerRepos(workerId: string, repos: WorkerRepos) {
      haves.set(workerId, new Map(repos.map((r) => [r.projectId, r.haves])));
    },

    /** BOS-1436: whether this runner may upload a bundle for this job now (only while the server is waiting on it to). */
    acceptsUpload: (jobId: string, runnerId: string) => uploading.get(jobId) === runnerId,

    /** BOS-1436: the worker has its code (a whole download): the bundle has done its job. */
    delivered(jobId: string) {
      deps.bundles?.store.remove(jobId);
    },

    /** Periodic: running jobs with no output for too long become stuck (and are stopped on the runner); everyone is told why. */
    async sweep(now = new Date()) {
      await queue.pruneLogs(now).catch(() => 0); // BOS-1228: kept logs older than the retention period go
      await pruneCeoCheckWatches(db).catch(() => 0); // BOS-4234: drop watches/trusted marks for closed, merged or deleted tickets
      const stuck = await queue.sweepStuck(now);
      for (const job of stuck) {
        stopOn(job);
        forgetCode(job.id, true);
        await ended(job);
      }
      // BOS-1757 / BOS-4110: a merge check (queued or running) lives only while a landing owns it. Cancel any merge job
      // whose ticket is no longer in review, or whose merge-line rows say it left with no approval or attempt since (any `to`:
      // a stopped merge whose ticket stayed in review, or a ticket that went out and came back). The landing or cancel_merge
      // normally stops it itself; this catches the rest (a landing lost to a restart, a race during cancel, a CI stop that
      // left the job running). Its slot frees at once.
      const openMerge = await db
        .select({ id: checkJobs.id, ticketId: checkJobs.ticketId, systemState: tickets.systemState })
        .from(checkJobs)
        .innerJoin(tickets, eq(tickets.id, checkJobs.ticketId))
        .where(and(eq(checkJobs.kind, "merge"), inArray(checkJobs.state, ["queued", "running"])));
      for (const o of openMerge) {
        if (o.systemState !== "review") {
          await cancelJob(o.id, LEFT_REVIEW_TEXT).catch(() => null);
          continue;
        }
        const left = await lastLineLeft(db, o.ticketId); // read just before the cancel, so a fresh attempt written meanwhile keeps its check
        if (left) {
          await cancelJob(o.id, left.to === CANCELLED ? MERGE_CANCELLED_CHECK_TEXT : LEFT_REVIEW_TEXT).catch(() => null);
        }
      }
      // BOS-1757: a running merge check for an older commit is stale once the same ticket has a later check queued or running
      // for a different commit (the branch moved on). The queue only drops queued jobs; stop the running one and free the slot.
      const liveMerge = await db
        .select()
        .from(checkJobs)
        .where(and(inArray(checkJobs.state, ["queued", "running"]), eq(checkJobs.kind, "merge")));
      if (liveMerge.some((j) => j.state === "running")) {
        const live = await db.select().from(checkJobs).where(and(inArray(checkJobs.state, ["queued", "running"]), inArray(checkJobs.ticketId, liveMerge.map((j) => j.ticketId))));
        for (const j of liveMerge.filter((m) => m.state === "running")) {
          const newer = live.some((n) => n.ticketId === j.ticketId && n.id !== j.id && n.kind === "merge" && n.commit !== j.commit && (n.state === "queued" || (!!n.startedAt && !!j.startedAt && n.startedAt > j.startedAt))); // a later merge job inherits the earlier one's queuedAt (BOS-1328), so queuedAt can't order them
          if (newer) await cancelJob(j.id, NEWER_COMMIT_TEXT).catch(() => null);
        }
      }
      // BOS-1816: the same for a running quick (pre-review) check. When the ticket has a later check of the same kind and command
      // queued, or started after it, for another commit, the running one is for a head that is gone: stop it on its machine (runner
      // or worker), record it as superseded (cancelled, not failed), and free the slot.
      const liveQuick = await db
        .select()
        .from(checkJobs)
        .where(and(inArray(checkJobs.state, ["queued", "running"]), ne(checkJobs.kind, "merge")));
      for (const j of liveQuick.filter((q) => q.state === "running")) {
        const newer = liveQuick.some(
          (n) => n.ticketId === j.ticketId && n.id !== j.id && n.kind === j.kind && (j.scope === "quick" || n.scope === "full") && (n.command ?? null) === (j.command ?? null) && n.commit !== j.commit && (n.state === "queued" ? n.queuedAt > j.queuedAt : !!n.startedAt && !!j.startedAt && n.startedAt > j.startedAt),
        );
        if (newer) await cancelJob(j.id, SUPERSEDED_TEXT).catch(() => null);
      }
      // BOS-1436: bundles whose job no longer runs on a worker (ended, re-queued, or left by a crash) go.
      if (deps.bundles) {
        const live = await db.select({ id: checkJobs.id }).from(checkJobs).where(and(eq(checkJobs.state, "running"), isNotNull(checkJobs.workerId)));
        deps.bundles.store.sweep(new Set(live.map((r) => r.id)));
        // Exclusions only matter while the job still waits; drop those of jobs that ended.
        if (noCodeOn.size) {
          const open = new Set((await db.select({ id: checkJobs.id }).from(checkJobs).where(inArray(checkJobs.state, ["queued", "running"]))).map((r) => r.id));
          for (const id of noCodeOn.keys()) if (!open.has(id)) noCodeOn.delete(id);
        }
      }
      await pump();
      return stuck;
    },

    /** Server-side cancel with a recorded reason; also stops it on the machine running it. */
    cancel: cancelJob,
  };
}
