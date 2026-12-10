// What Boss Man recorded about a ticket (BOS-2175): runs, spend against the cap, the last check and the
// files changed, read from Boss Man's own records so the owner can set them beside the agent's "done".
// Read-only. The caller passes its owner scope, so requireOwner and the app's error handler apply.
import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { changedWorkflowFiles, firstFailingLine, workflowWarningLine } from "@boss-man/shared";
import { checkJobs, checkWorkers, costEvents, projects, runs, ticketTransitions, tickets } from "../db/schema.js";
import { MERGE_HISTORY_PERIODS, mergeHistory } from "../services/merge-history.js";

const IdParam = z.object({ id: z.string().uuid() });

/** The check's kind as the ticket page names it: the Checks table and the "Last check" line use the same word. */
const checkWhat = (j: { kind: string; scope: string }) => (j.kind === "merge" ? "merge" : j.scope === "full" ? "full" : "quick");

/**
 * BOS-3727: how long the record waits for the runner's live diff. The live read is a full `git diff` on the runner
 * (fetch, repo lock, every changed line), asked only to count file names, and it took 7 to 15 s on 5 Dec when the runner
 * was busy. Past this the page gets the file list recorded when the branch last moved to review, approved or merged.
 */
export const LIVE_DIFF_MS = 2_500;

/** `work`'s answer, or null when it fails or has not answered within `ms`. The late answer is dropped (the request itself is the runner's to time out). */
async function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([work.catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

export function ticketRecordRoutes(owner: FastifyInstance, db: Db, deps: { changedPaths: (ticketId: string) => Promise<string[] | null>; liveDiffMs?: number }) {
  // BOS-2379: the Merge history page's read: the last 14 days of merges, read-only.
  // BOS-2473: optional ?days=7|14|30 (default 14); anything else is a 422.
  owner.get("/api/companies/:id/merge-history", async (req, reply) => {
    const id = IdParam.parse(req.params).id;
    const raw = (req.query as { days?: string }).days;
    const days = raw === undefined ? 14 : Number(raw);
    if (!MERGE_HISTORY_PERIODS.includes(days)) return reply.code(422).send({ error: "invalid_days", message: "days must be 7, 14 or 30." });
    return mergeHistory(db, id, new Date(), days);
  });

  owner.get("/api/tickets/:id/record", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const [t] = await db
      .select({ cap: tickets.costCapMicros, projectCap: projects.ticketCostCapMicros, diffFiles: tickets.diffFiles })
      .from(tickets)
      .innerJoin(projects, eq(projects.id, tickets.projectId))
      .where(eq(tickets.id, id));
    if (!t) return reply.code(404).send({ error: "not_found", message: "No such ticket." });

    const [r] = await db
      .select({ total: sql<number>`count(*)::int`, errored: sql<number>`count(*) filter (where ${runs.outcome} like 'error%')::int` })
      .from(runs)
      .where(eq(runs.ticketId, id));
    const [spend] = await db
      .select({ micros: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` })
      .from(costEvents)
      .innerJoin(runs, eq(runs.id, costEvents.runId))
      .where(eq(runs.ticketId, id));
    // BOS-3137: a stuck check is a finished one too (the Checks table shows it), and a queued or running one is
    // reported beside it, so this line never says "none yet" above a Checks table that lists a check.
    const [last] = await db
      .select({ state: checkJobs.state, kind: checkJobs.kind, scope: checkJobs.scope, at: checkJobs.endedAt })
      .from(checkJobs)
      .where(and(eq(checkJobs.ticketId, id), inArray(checkJobs.state, ["passed", "failed", "stuck"])))
      .orderBy(sql`${checkJobs.endedAt} desc nulls last`, desc(checkJobs.queuedAt))
      .limit(1);
    const [now] = await db
      .select({ state: checkJobs.state, kind: checkJobs.kind, scope: checkJobs.scope })
      .from(checkJobs)
      .where(and(eq(checkJobs.ticketId, id), inArray(checkJobs.state, ["queued", "running"])))
      .orderBy(desc(checkJobs.queuedAt))
      .limit(1);

    // Live files first (they follow a branch that is still changing); the recorded list when the runner is slow or has no answer.
    // A recorded list of 2000 is cut off, so it is not a count (as in releaseWindowHold).
    const live = await within(deps.changedPaths(id), deps.liveDiffMs ?? LIVE_DIFF_MS);
    const kept = t.diffFiles.length > 0 && t.diffFiles.length < 2000 ? t.diffFiles : null;
    const paths = live ?? kept;
    return {
      runs: { total: r?.total ?? 0, errored: r?.errored ?? 0 },
      spendMicros: Number(spend?.micros ?? 0),
      capMicros: t.cap ?? t.projectCap ?? null,
      lastCheck: last
        ? { result: last.state === "passed" ? "pass" : last.state === "stuck" ? "stuck" : "fail", what: checkWhat(last), scope: last.scope, at: last.at?.toISOString() ?? null }
        : null,
      currentCheck: now ? { state: now.state, what: checkWhat(now) } : null,
      filesChanged: paths ? paths.length : null,
      // BOS-3123: the line for a branch that changes GitHub workflows (its new CI steps first run after review).
      workflowWarning: paths ? workflowWarningLine(changedWorkflowFiles(paths)) || null : null,
    };
  });

  // BOS-2371: every check the ticket has had, newest first (up to 50), so the owner can read a ticket's bounces
  // without an agent: what ran, the result, how long, on which machine, and for a failed or stuck one the first
  // failing line, worked out the same way as check_log's list (the log tail, else the recorded reason).
  owner.get("/api/tickets/:id/checks", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const [t] = await db.select({ id: tickets.id }).from(tickets).where(eq(tickets.id, id));
    if (!t) return reply.code(404).send({ error: "not_found", message: "No such ticket." });
    const rows = await db
      .select({
        id: checkJobs.id,
        kind: checkJobs.kind,
        scope: checkJobs.scope,
        state: checkJobs.state,
        queuedAt: checkJobs.queuedAt,
        startedAt: checkJobs.startedAt,
        endedAt: checkJobs.endedAt,
        runnerId: checkJobs.runnerId,
        workerId: checkJobs.workerId,
        worker: checkWorkers.name,
        reason: checkJobs.reason,
        logTail: checkJobs.logTail,
      })
      .from(checkJobs)
      .leftJoin(checkWorkers, eq(checkWorkers.id, checkJobs.workerId))
      .where(eq(checkJobs.ticketId, id))
      .orderBy(desc(checkJobs.queuedAt))
      .limit(50);
    return {
      checks: rows.map((r) => ({
        id: r.id,
        what: checkWhat(r),
        state: r.state,
        queuedAt: r.queuedAt.toISOString(),
        startedAt: r.startedAt?.toISOString() ?? null,
        endedAt: r.endedAt?.toISOString() ?? null,
        // A job that never started has no machine; one whose worker was since removed keeps only that it was a worker.
        machine: r.workerId ? (r.worker ?? "a check worker") : r.runnerId ? "company runner" : null,
        firstLine: r.state === "failed" || r.state === "stuck" ? (firstFailingLine(r.logTail ?? "") ?? r.reason ?? null) : null,
      })),
    };
  });

  // BOS-2419: every state change the ticket has had, oldest first, for the "State history" fold. The first
  // row of a ticket made after transitions were recorded has no from-state; if it has one, the ticket is older
  // than the records, so the page says where the history starts instead of totalling a partial story.
  owner.get("/api/tickets/:id/state-history", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const [t] = await db.select({ id: tickets.id, state: tickets.systemState }).from(tickets).where(eq(tickets.id, id));
    if (!t) return reply.code(404).send({ error: "not_found", message: "No such ticket." });
    const rows = await db
      .select({ fromState: ticketTransitions.fromState, toState: ticketTransitions.toState, at: ticketTransitions.at })
      .from(ticketTransitions)
      .where(eq(ticketTransitions.ticketId, id))
      .orderBy(asc(ticketTransitions.at), asc(ticketTransitions.id))
      .limit(500);
    return {
      state: t.state,
      complete: rows.length > 0 && rows[0]!.fromState === null,
      transitions: rows.map((r) => ({ from: r.fromState, to: r.toState, at: r.at.toISOString() })),
    };
  });
}
