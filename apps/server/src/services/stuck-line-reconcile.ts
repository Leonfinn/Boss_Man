/**
 * Starts the merge and check line's deadline rows from stored facts, once per ledger pass (BOS-3247, DR-085), and reads the
 * queue for `queue-growing`. The write is idempotent (the unique index on kind, subject and start), so a crash between an
 * event and the next pass loses nothing, and a restart or a takeover keeps every clock: the row, not this function, holds it.
 */
import { and, asc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { checkJobs, companies, decisions, expectations, projects, settings, tickets } from "../db/schema.js";
import { QUICK_CEILING_MIN } from "./check-queue.js";
import { trainFacts, trainProjects } from "./merge-train.js";
import { checkLimitMs } from "./check-dispatcher.js";
import { lastLandingAt, openCiWaitSince, passedCheckWaitingToLand, seatAheadStillWorking } from "./merge-line.js";
import { blocksClass, trackUpdateHoldFloor, type ActiveWait } from "./update-waits.js";
import { CI_WAIT_OVER_MIN, OVER_LIMIT_GRACE_MIN, ciWaitOver, ciWaitsOf, expectedMergeCheckMs, landingDueFrom, lastMergeCheck, lastProjectCheckEnd, lastNotAFaultAt, latestMergeSlotProgress, lineIsPaused, maintenanceHoldOn, noLandingHeld, type LineKind } from "./stuck-line-rules.js";
import { QUEUE_PASSES, lengthGrowing, recordQueueReading, OLDEST_WAIT_MIN } from "./queue-growth.js";
import { CHECK_CAP_FACTOR } from "@boss-man/shared";

export type LineApi = {
  start: (e: { companyId: string; kind: LineKind; subject: string; ref: unknown; startedAt: Date; dueAt?: Date }) => Promise<void>;
  found: (kind: LineKind, f: { companyId: string; subject: string; ref: Record<string, unknown>; ticketId?: string | null; once?: boolean }) => Promise<{ id: string } | null>;
  tally: (companyId: string, kind: LineKind, add: Partial<{ checked: number; found: number; raised: number }>) => Promise<void>;
  waits: () => Promise<ActiveWait[]>;
};
/** The merge train's seated tickets, read on the leader (the train lives in memory there); nothing else here reads it. */
export type TrainSeat = { companyId: string; projectId: string; ticketId: string; /** BOS-4023: its check failed and the train waits for the seats ahead before charging it. */ failedWaiting?: boolean; /** BOS-4239: its GitHub CI rides on the run of the seat behind it (it pushed nothing). */ ciDeferred?: boolean };
export type LineDeps = {
  trainSeats?: () => Promise<TrainSeat[]>;
  /** BOS-4499: the live phase words of running merges (app.ts reads review.runningMerges); absent uses the check's own phase word. */
  mergePhases?: () => Promise<Map<string, string>> | Map<string, string>;
};

/** app.ts passes this as `trainSeats`: the seated tickets of every project that has a merge train on this server. */
export async function trainSeatList(db: Db): Promise<TrainSeat[]> {
  const out: TrainSeat[] = [];
  for (const projectId of trainProjects()) {
    const facts = trainFacts(projectId);
    const seated = facts?.seated ?? [];
    if (!seated.length) continue;
    const [p] = await db.select({ companyId: projects.companyId }).from(projects).where(eq(projects.id, projectId));
    if (p) for (const ticketId of seated) out.push({ companyId: p.companyId, projectId, ticketId, ...(facts?.failedWaiting?.includes(ticketId) ? { failedWaiting: true } : {}), ...(facts?.ciDeferred?.includes(ticketId) ? { ciDeferred: true } : {}) });
  }
  return out;
}

/** Stored floor: the last moment a pause (an update hold, a red main) was on for a project. A pause never counts toward no-landing. */
export const PAUSE_FLOOR_KEY = (projectId: string) => `line_pause_floor:${projectId}`;

/** An episode of this kind and subject is already open: a row not yet checked, or one whose fault card is still open. */
async function openEpisode(db: Db, companyId: string, kind: LineKind, subject: string): Promise<boolean> {
  const rows = await db
    .select({ faultId: expectations.faultId })
    .from(expectations)
    .where(and(eq(expectations.companyId, companyId), eq(expectations.kind, kind), eq(expectations.subject, subject), isNull(expectations.metAt)));
  for (const r of rows) {
    if (!r.faultId) return true;
    const [d] = await db.select({ status: decisions.status }).from(decisions).where(eq(decisions.id, r.faultId));
    if (d?.status === "open") return true;
  }
  return false;
}

export async function lineReconcile(db: Db, t: Date, api: LineApi, deps: LineDeps): Promise<{ started: number; raised: number }> {
  let started = 0;
  let raised = 0;

  // seat-no-check: a seated train member with no merge check at all. A check that is queued behind busy slots is a check (the
  // idle-check-slot kind covers queued work beside a free slot). One open row per ticket, so a seat that sits a long time gives
  // one fault and not one row every few minutes.
  const seats = (await deps.trainSeats?.()) ?? [];
  // BOS-3990: the seat order (head first) per project, so each seat knows which seats are ahead of it. Written into the
  // seat-no-check row's ref when the clock starts, so a restart keeps the exemption: the seats' own facts (an open GitHub CI
  // wait, a queued or running check) are re-read from stored rows, never from the train's memory.
  const seatsInOrder: Record<string, string[]> = {};
  for (const s of seats) (seatsInOrder[s.projectId] ??= []).push(s.ticketId);
  for (const s of seats) {
    // BOS-4023: a back seat whose check failed waits for the seats ahead before the failure is attributed to it (merge-train.ts
    // `failure`): the train's own design, with the seat ahead's check as the thing in progress. Not a seat with no check.
    if (s.failedWaiting) continue;
    // BOS-4239: a seat whose GitHub CI rides on the run of the seat behind it has no wait row of its own (it pushed nothing);
    // that seat's wait has the limits (the 90-minute ceiling card). Not a seat with no check, nor a passed seat failing to land.
    if (s.ciDeferred) continue;
    const [hasCheck] = await db.select({ id: checkJobs.id }).from(checkJobs).where(and(eq(checkJobs.ticketId, s.ticketId), eq(checkJobs.kind, "merge"), inArray(checkJobs.state, ["queued", "running"]))).limit(1);
    // A seat whose check passed and which waits for GitHub's CI (BOS-3518) is not a seat with no check: the wait has its own
    // limits (the 90-minute ceiling card, the merge queue's "waiting for GitHub CI" stall), so nothing loses its alarm.
    // A seat whose own check has passed and which waits to land behind a check still running ahead is not one with no check
    // (BOS-3674); the running check has its own limit (check-over-limit). Neither is it a passed seat that failed to land.
    if (hasCheck || (await openCiWaitSince(db, s.ticketId, t)) || (await passedCheckWaitingToLand(db, s.ticketId, s.projectId))) continue;
    // BOS-3990: a seat whose own check or GitHub CI ended while a seat ahead still waits on GitHub CI or still runs its check
    // waits for attribution or its turn, not a seat with no check (8 Dec: a back seat's GitHub run failed while the seat ahead's
    // own run was still going). The clock applies again once no seat ahead is running or waiting. The seats ahead are taken from
    // the live order now (a previously closed fault row's stored `ahead` list is stale and never consulted), and the rows this
    // pass starts store the same list so a later pass or a restart can still judge the same seats from stored facts.
    const order = seatsInOrder[s.projectId] ?? [];
    const index = order.indexOf(s.ticketId);
    const ahead = index > 0 ? order.slice(0, index) : [];
    if (await seatAheadStillWorking(db, ahead, t)) continue;
    // BOS-3676: a seat whose check passed (and whose CI passed or was not needed) is not a seat with no check: it waits to land,
    // and gets its own kind. Its clock starts at the later of its last pass and the end of the project's last merge check, so a
    // wait behind a slow check ahead (5 Dec: 80 minutes) is not a fault; only a line with nothing ahead to explain it is. Once
    // that episode is met (the seat moved on) and the seat still sits with no check, seat-no-check applies again, with words
    // that name the passed check.
    const landingDue = landingDueFrom(await lastMergeCheck(db, s.ticketId), await lastProjectCheckEnd(db, s.projectId));
    if (landingDue) {
      if (await openEpisode(db, s.companyId, "passed-not-landed", s.ticketId)) continue;
      const [had] = await db.select({ id: expectations.id }).from(expectations).where(and(eq(expectations.kind, "passed-not-landed"), eq(expectations.subject, s.ticketId), eq(expectations.startedAt, landingDue))).limit(1);
      if (!had) {
        await api.start({ companyId: s.companyId, kind: "passed-not-landed", subject: s.ticketId, ref: { ticketId: s.ticketId, projectId: s.projectId, ahead }, startedAt: landingDue });
        started++;
        continue;
      }
    }
    if (await openEpisode(db, s.companyId, "seat-no-check", s.ticketId)) continue;
    // BOS-3990: store the seats ahead on the row itself, so a later pass (even after a restart, when the train is empty) reads
    // the same order this pass judged against, and judges only the seats' own stored facts again.
    await api.start({ companyId: s.companyId, kind: "seat-no-check", subject: s.ticketId, ref: { ticketId: s.ticketId, projectId: s.projectId, ahead }, startedAt: t });
    started++;
  }

  // check-over-limit: every running check, due at its start plus twice its scope's limit (the runner's hard cap, BOS-2877) plus
  // the grace. The start is the job's own stored `startedAt`, so the same job is the same row on every pass.
  const running = await db.select().from(checkJobs).where(eq(checkJobs.state, "running"));
  for (const j of running) {
    if (!j.startedAt) continue;
    const limitMin = Math.round(checkLimitMs(j) / 60_000);
    await api.start({
      companyId: j.companyId,
      kind: "check-over-limit",
      subject: j.id,
      ref: { jobId: j.id, ticketId: j.ticketId, scope: j.scope, kind: j.kind, limitMin },
      startedAt: j.startedAt,
      dueAt: new Date(j.startedAt.getTime() + (limitMin * CHECK_CAP_FACTOR + OVER_LIMIT_GRACE_MIN) * 60_000),
    });
    started++;
  }

  // no-landing: per project with merge checks queued or running. The clock starts at the newest of the last landing, the moment
  // the line became busy (its oldest live merge job) and the last paused moment; while a pause is on, only the floor moves.
  const busy = await db
    .select({ projectId: checkJobs.projectId, companyId: checkJobs.companyId, since: sql<Date | string>`min(${checkJobs.queuedAt})`, n: sql<number>`count(*)::int` })
    .from(checkJobs)
    .where(and(eq(checkJobs.kind, "merge"), inArray(checkJobs.state, ["queued", "running"])))
    .groupBy(checkJobs.projectId, checkJobs.companyId);
  // BOS-4020: a seat that passed its check and waits on GitHub CI is moving, not stuck (CI takes 25 to 30 minutes and uses no
  // machine). While every such wait is inside its limit, the clock also counts from the newest pass; a wait past the limit is
  // its own row (due when the limit is passed), whether or not the project has a check queued; and an answered "Not a fault"
  // holds the plain alert until a landing or a new seat.
  const floorOf = async (projectId: string): Promise<number> => {
    const [f] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, PAUSE_FLOOR_KEY(projectId)));
    const at = Date.parse((f?.value as { at?: string } | undefined)?.at ?? "");
    return Number.isFinite(at) ? at : 0;
  };
  const markPaused = (projectId: string) => db.insert(settings).values({ key: PAUSE_FLOOR_KEY(projectId), value: { at: t.toISOString() } }).onConflictDoUpdate({ target: settings.key, set: { value: { at: t.toISOString() } } });
  const ciWaits = await ciWaitsOf(db, t);
  for (const w of ciWaits) {
    if (await lineIsPaused(db, w.projectId, t)) {
      await markPaused(w.projectId); // a server update's hold or a red main is not GitHub's delay: the limit counts from its end
      continue;
    }
    if (!ciWaitOver(w, t)) continue;
    const from = new Date(Math.max(w.from.getTime(), await floorOf(w.projectId)));
    if (!ciWaitOver({ ...w, from }, t)) continue;
    await api.start({
      companyId: w.companyId,
      kind: "no-landing",
      subject: w.ticketId,
      ref: { projectId: w.projectId, ciTicketId: w.ticketId, ciStarted: w.started.toISOString(), ciFrom: from.toISOString(), waiting: 1 },
      startedAt: from,
      dueAt: new Date(from.getTime() + CI_WAIT_OVER_MIN * 60_000),
    });
    started++;
  }
  for (const p of busy) {
    if (await lineIsPaused(db, p.projectId, t)) {
      await markPaused(p.projectId);
      continue;
    }
    if (await noLandingHeld(db, p.companyId, p.projectId, t)) continue;
    const answered = await lastNotAFaultAt(db, p.companyId, p.projectId);
    const floor = await floorOf(p.projectId);
    const landed = await lastLandingAt(db, p.companyId, p.projectId, t);
    const passes = ciWaits.filter((c) => c.projectId === p.projectId && !ciWaitOver(c, t)).map((c) => c.from.getTime());
    const startedAt = new Date(Math.max(new Date(p.since).getTime(), landed?.getTime() ?? 0, Number.isFinite(floor) ? floor : 0, answered?.getTime() ?? 0, ...passes));
    await api.start({ companyId: p.companyId, kind: "no-landing", subject: p.projectId, ref: { projectId: p.projectId, waiting: Number(p.n) }, startedAt });
    started++;
  }

  // BOS-4499: merge-slot-stalled. A running merge check holding a slot that has neither moved phase nor written output for
  // longer than a merge check usually takes (recorded passed checks, usualMergeCheck). One row per ticket and progress
  // point, written only once overdue; the progress itself clears the row, and a pause's time is not counted.
  const mergePhases = (await deps.mergePhases?.()) ?? new Map<string, string>();
  const runningMerge = await db.select().from(checkJobs).where(and(eq(checkJobs.kind, "merge"), eq(checkJobs.state, "running")));
  // not state: rebuilt on every pass from the stored passed check durations
  const expectedByCompany = new Map<string, number>();
  for (const j of runningMerge) {
    if (!j.startedAt) continue;
    const [tk] = await db.select({ id: tickets.id, projectId: tickets.projectId, systemState: tickets.systemState, mergedAt: tickets.mergedAt, mergeCommit: tickets.mergeCommit }).from(tickets).where(eq(tickets.id, j.ticketId)).limit(1);
    if (!tk || tk.systemState !== "review" || tk.mergedAt || tk.mergeCommit) continue;
    if (await lineIsPaused(db, tk.projectId, t)) continue;
    const last = await latestMergeSlotProgress(db, j, t);
    let expectedMs = expectedByCompany.get(j.companyId);
    if (expectedMs === undefined) {
      expectedMs = await expectedMergeCheckMs(db, j.companyId, t);
      expectedByCompany.set(j.companyId, expectedMs);
    }
    const floor = await floorOf(tk.projectId);
    const startedAt = new Date(Math.max(last.getTime(), Number.isFinite(floor) ? floor : 0));
    if (t.getTime() - startedAt.getTime() <= expectedMs) continue;
    if (await openEpisode(db, j.companyId, "merge-slot-stalled", j.ticketId)) continue;
    const [had] = await db.select({ id: expectations.id }).from(expectations).where(and(eq(expectations.kind, "merge-slot-stalled"), eq(expectations.subject, j.ticketId), eq(expectations.startedAt, startedAt))).limit(1);
    if (had) continue;
    await api.start({
      companyId: j.companyId,
      kind: "merge-slot-stalled",
      subject: j.ticketId,
      ref: {
        projectId: tk.projectId,
        slotTicketId: j.ticketId,
        jobId: j.id,
        phase: mergePhases.get(j.ticketId) ?? "running its full merge check",
        expectedMin: Math.round(expectedMs / 60_000),
        lastProgress: last.toISOString(),
      },
      startedAt,
      dueAt: new Date(startedAt.getTime() + expectedMs),
    });
    started++;
  }

  // queue-growing: one reading per pass per company; the fault when the condition holds. Folded into the update wait that is
  // holding new checks when there is one (same key, so one cause is one card).
  // BOS-3992: while an update hold is stopping new checks on purpose, no card is opened (that would open the update-wait key
  // before the wait is overdue) and the oldest check is measured from the hold's end, so held time never counts after it lifts.
  const checkWait = (await api.waits()).find((w) => blocksClass(w.kind, "merge-check") || blocksClass(w.kind, "quick-check-runner") || blocksClass(w.kind, "full-check"));
  const { floor: queueFloor } = await trackUpdateHoldFloor(db, "merge-check", !!checkWait, t);
  for (const c of checkWait ? [] : await db.select({ id: companies.id }).from(companies)) {
    const rec = await recordQueueReading(db, c.id, t, queueFloor);
    await api.tally(c.id, "queue-growing", { checked: 1 });
    if (!lengthGrowing(rec.readings) || rec.oldestMin <= OLDEST_WAIT_MIN) continue;
    const before = rec.readings[rec.readings.length - 1 - QUEUE_PASSES]!.len;
    const card = await api.found("queue-growing", {
      companyId: c.id,
      subject: c.id,
      ref: { words: `The check queue has grown on ${QUEUE_PASSES} passes in a row (${rec.len} waiting, ${before} ${QUEUE_PASSES} passes ago) and the oldest waiting check has waited ${rec.oldestMin} minutes.`, len: rec.len, before, oldestMin: rec.oldestMin },
    });
    if (card) raised++;
  }
  // BOS-3743 / BOS-3937: quick-check-overdue, a pre-review check waiting past QUICK_CEILING_MIN. Not while an update holds
  // quick checks on purpose (that wait has its own overdue fault), and when the hold ends, time held under the hold does not
  // count: a check queued before or during the hold is measured from the hold's end plus QUICK_CEILING_MIN.
  // BOS-3992: a runner update or wrap-up hold blocks checks too, so it pauses this deadline in the same way.
  const quickHeld = (await api.waits()).some((w) => blocksClass(w.kind, "quick-check-runner")) || (await maintenanceHoldOn(db));
  const { floor: quickFloor } = await trackUpdateHoldFloor(db, "quick-check-runner", quickHeld, t);
  for (const c of quickHeld ? [] : await db.select({ id: companies.id }).from(companies)) {
    await api.tally(c.id, "quick-check-overdue", { checked: 1 });
    const cutoff = new Date(t.getTime() - QUICK_CEILING_MIN * 60_000);
    if (quickFloor && quickFloor.getTime() >= cutoff.getTime()) continue;
    const over = await db
      .select({ id: checkJobs.id, ticketId: checkJobs.ticketId, queuedAt: checkJobs.queuedAt, title: tickets.title })
      .from(checkJobs)
      .leftJoin(tickets, eq(tickets.id, checkJobs.ticketId))
      .where(and(eq(checkJobs.companyId, c.id), eq(checkJobs.state, "queued"), eq(checkJobs.kind, "pre_review"), lt(checkJobs.queuedAt, cutoff)))
      .orderBy(asc(checkJobs.queuedAt));
    const oldest = over[0];
    if (!oldest) continue;
    const effectiveStart = quickFloor && quickFloor.getTime() > oldest.queuedAt.getTime() ? quickFloor : oldest.queuedAt;
    const minutes = Math.floor((t.getTime() - effectiveStart.getTime()) / 60_000);
    const more = over.length > 1 ? `; ${over.length - 1} more wait${over.length === 2 ? "s" : ""} past it` : "";
    const words = `The quick check of ${oldest.title ? `"${oldest.title}"` : "a ticket"} has waited ${minutes} minutes, past the ${QUICK_CEILING_MIN} minutes the check line promises${more}. Look at which machines are running quick checks and what holds their slots (the Merge queue's Quick checks tab) before anything is moved.`;
    const card = await api.found("quick-check-overdue", { companyId: c.id, subject: oldest.id, ticketId: oldest.ticketId, ref: { words, jobId: oldest.id, minutes, over: over.length }, once: true });
    if (card) raised++;
  }
  // main-red: a project whose main is red (set only by a failed check of main's own tip, check-queue.ts mainTipResult) is one
  // fault for the infra engineer. Read from the stored state, so it also covers a red set any other way.
  for (const p of await db.select({ id: projects.id, companyId: projects.companyId, name: projects.name, commit: projects.mainStateCommit, since: projects.mainStateSince }).from(projects).where(eq(projects.mainState, "red"))) {
    const at = p.since ? ` since ${p.since.toISOString().slice(11, 16)} UTC` : "";
    const card = await api.found("main-red", { companyId: p.companyId, subject: p.id, ref: { words: `Main of "${p.name}" failed its own check${p.commit ? ` at ${p.commit.slice(0, 12)}` : ""}${at}, so merges wait for its fix. Look at the failing check on main's own commit first (server_status mergeLine and the ticket that fixes it); a failure on a branch never causes this.` } });
    await api.tally(p.companyId, "main-red", { checked: 1 });
    if (card) raised++;
  }
  return { started, raised };
}
