// "A run ends itself after a time limit the owner sets" (BOS-846). Every other budget, cap and guard is
// checked when a run is about to start; this is the one that ends a run already going. Off by default:
// a company with no companies.max_run_minutes is never touched.
//
// Each sweep (about once a minute) finds the company's live runs that have gone past the limit and stops
// them through the same cancel as the Stop button (runs.ts cancel), with a reason that becomes the run's
// outcome "stopped: run time limit (N min)". The owner gets one card per stopped run.
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, companies, runs, tickets } from "../db/schema.js";
import type { AlertInput } from "./alert-ladder.js";

export const RAISE_RUN_LIMIT = "Raise the limit";
export const LEAVE_RUN_LIMIT = "Leave it";

/**
 * BOS-3666: the limit a company starts with when the setup wizard creates it, so a new user's first runaway run
 * has a stop. The owner can change or clear it on the same step and in Settings.
 *
 * The figure comes from the runs history, not a guess. The runs-history export in
 * engineering/watches/bos-3529-runs-10-dec-1320-1720 (221 runs, 10 Dec 2026 13:20-17:20 UTC) includes ordinary
 * ticket work: its longest ticket run — the 100th percentile (the maximum) — was 918 seconds (15.3 minutes, Brains
 * on BOS-4106). The fuller week export in engineering/bos-3436-runs-export-method (8,951 runs, 26 Nov 15:00 to
 * 3 Dec 15:00 UTC) has ordinary developers' mean run times of 8-15 minutes (Zippy 495 s, George 784 s, Bungle
 * 904 s; medians 107-201 s), and the longest of its 368 timer-woken runs — also the 100th percentile — was 397
 * seconds (6.6 minutes). 90 minutes (5,400 s) is 5.9x the longest ticket run and 13.6x the longest timer-woken
 * run, so it stops a run that has genuinely hung without cutting off even the slowest honest run, and the owner
 * still gets the "stop or raise it" card if it fires.
 */
export const DEFAULT_MAX_RUN_MINUTES = 90;

/** The text a stopped run carries as its reason; the outcome is "stopped: " plus this. */
export const runLimitReason = (minutes: number) => `run time limit (${minutes} min)`;

export function runTimeLimitSweep(db: Db, opts: { now: () => Date; cancel: (runId: string, reason: string) => Promise<unknown>; alert: (input: AlertInput) => Promise<{ id: string } | null> }) {
  return {
    async run(): Promise<{ stopped: number }> {
      const t = opts.now();
      const live = await db
        .select({ id: runs.id, companyId: runs.companyId, startedAt: runs.startedAt, limit: companies.maxRunMinutes, agentName: agents.name, agentId: runs.agentId, ticketId: runs.ticketId, ticketTitle: tickets.title })
        .from(runs)
        .innerJoin(companies, eq(companies.id, runs.companyId))
        .leftJoin(agents, eq(agents.id, runs.agentId))
        .leftJoin(tickets, eq(tickets.id, runs.ticketId))
        // The owner's chat is a conversation, not a work run; a run already told to stop is left to finish stopping.
        .where(and(isNull(runs.endedAt), isNull(runs.cancelRequestedAt), isNotNull(companies.maxRunMinutes), sql`${runs.purpose} is distinct from 'chat'`));
      let stopped = 0;
      for (const r of live) {
        const limit = r.limit!;
        const ranMs = t.getTime() - r.startedAt.getTime();
        if (ranMs < limit * 60_000) continue;
        try {
          await opts.cancel(r.id, runLimitReason(limit));
        } catch {
          continue; // already ended or not found: the next pass looks again
        }
        stopped++;
        const who = r.agentName ?? "An agent";
        await opts
          .alert({
            companyId: r.companyId,
            kind: "run_time_limit",
            question: `${who}'s run${r.ticketTitle ? ` on "${r.ticketTitle}"` : " (no ticket)"} was stopped after ${Math.round(ranMs / 60_000)} minutes, over the ${limit}-minute limit you set for a single run. Raise the limit (by half, to ${Math.ceil(limit * 1.5)} minutes), or leave it as it is?`,
            from: "owner",
            why: "the run time limit is the owner's setting",
            options: [RAISE_RUN_LIMIT, LEAVE_RUN_LIMIT],
            recommended: LEAVE_RUN_LIMIT,
            about: [r.agentId],
            dedupeKey: `run-time-limit:${r.id}`,
            clearWhen: [],
            context: { type: "run_time_limit", companyId: r.companyId, runId: r.id, minutes: limit },
          })
          .catch(() => null);
      }
      return { stopped };
    },
  };
}
