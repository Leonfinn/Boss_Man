// Reporting for the minute sweep's background steps (BOS-2160). Each step is caught on purpose so one failure
// cannot stop the whole pass (BOS-611), but a step that fails every minute used to do so silently. This guard
// keeps that behaviour (the step returns its fallback and the other steps still run) and adds: a log line with
// the step name and the redacted error, the step's name in the pass result's `failedSteps`, and, after
// FAIL_PASSES passes in a row, one alert per step that closes itself after the step's next success. It starts with
// the CEO, except for OWNER_FIRST_STEPS (BOS-4786). If it is answered while the step still fails, it comes back
// within REMIND_PASSES passes.
// The count of failing passes lives in one `settings` row, so a restart does not reset it.
// BOS-3051: a step also gives up after STEP_TIMEOUT_MS. A promise that never settles used to hold the pass at
// that step forever, so none of the steps after it ran (on 27 Nov that silenced the milestone-risk wake) and,
// because `finish` was never reached, no failure was counted and no card was raised. A timeout is handled
// exactly like a throw: logged, counted, answered with the fallback, and the pass carries on. A step's own work
// is not cancelled (a running promise can't be safely), so a late finish still runs: that is harmless, because
// `step` has already answered with the fallback and nothing later in the pass waits on the step's promise, and
// each step is idempotent within a pass (it re-reads and re-settles what it works on).
import { and, eq, ne } from "drizzle-orm";
import { redact } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { decisions, settings } from "../db/schema.js";
import type { AlertInput } from "./alert-ladder.js";

export const FAIL_PASSES = 3;
/** About a day of one-minute sweeps: how often a step that is still failing raises its alert again. */
export const REMIND_PASSES = 24 * 60;
/** How long one step may run before it is given up on (BOS-3051). Well under the sweep's one-minute interval. */
export const STEP_TIMEOUT_MS = 20_000;
const KEY = "sweep-step-failures";

export const sweepStepKey = (step: string) => `sweep-step:${step}`;

/**
 * BOS-4786: the steps the alert ladder or the CEO's wake depends on; while one fails, a CEO-first alert might never
 * climb or be read, so it starts with the owner. Climbing and handing out wakes are loops in main.ts, not sweep steps.
 */
export const OWNER_FIRST_STEPS: readonly string[] = [
  "close cards", // the ladder's pass runs the same closer first, and a throw there stops any alert climbing
  "update hold", // the same hold read gates the scheduler handing out wakes
  "unconfirmed cancels", // this and the next three end dead runs, which otherwise keep the CEO busy
  "never-started runs",
  "lost runs",
  "hung runs",
];

async function readCounts(db: Db): Promise<Record<string, number>> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, KEY));
  const v = row?.value;
  return v && typeof v === "object" && !Array.isArray(v) ? { ...(v as Record<string, number>) } : {};
}

/** For the card's closer: null while the step is still failing, otherwise why the card can close. */
export async function sweepStepOkReason(db: Db, step: string): Promise<string | null> {
  const counts = await readCounts(db);
  return (counts[step] ?? 0) === 0 ? `the "${step}" step ran without an error in the last pass` : null;}

export type StepGuardOpts = {
  log?: (message: string) => void;
  alert?: (input: AlertInput) => Promise<{ id: string } | null>;
  /** The company Boss Man's own cards go to; without it nothing is raised (the log and failedSteps still work). */
  homeCompany?: () => Promise<string | null>;
};

class StepStillRunning extends Error {}

/**
 * What the alert may say about a throw: its class and error code. Never the message, which for a database error
 * holds the query's parameters and so may carry another company's data (error-buffer.ts).
 */
function safeReason(err: unknown): string {
  if (err instanceof StepStillRunning) return err.message;
  if (!(err instanceof Error)) return "unknown error";
  const codes = [(err as { code?: unknown }).code, (err.cause as { code?: unknown } | undefined)?.code];
  const code = codes.find((c): c is string => typeof c === "string" && /^[A-Z0-9_]{3,40}$/.test(c));
  return `${err.constructor.name}${code ? `, code ${code}` : ""}`;
}

/**
 * BOS-3150: a timed-out step is not cancelled (above), so the next pass would start the same work again on top of it; on
 * 30 Nov the "check hold" step's runner requests piled up that way while the runner was busiest. Made once per sweep
 * service (it outlives a pass): a step wrapped with `alone(name, fn)` is not started while its earlier run is still going,
 * and that pass counts it as failed (its work isn't being done), so a run that never ends still raises the card after
 * FAIL_PASSES passes instead of going quiet.
 */
export function stepAlone(clock: () => number = Date.now) {
  const startedAt = new Map<string, number>(); // step name -> when its unfinished run started; lost on restart, harmless because a restart ends that run too
  return function alone<T>(name: string, fn: () => Promise<T>): () => Promise<T> {
    return async () => {
      const since = startedAt.get(name);
      if (since !== undefined) throw new StepStillRunning(`its run from an earlier pass is still going (${Math.round((clock() - since) / 1000)} s), so it was not started again`);
      startedAt.set(name, clock());
      try {
        return await fn();
      } finally {
        startedAt.delete(name);
      }
    };
  };
}

/** One guard per sweep pass: wrap each step with `step`, then call `finish` once. */
export async function sweepStepGuard(db: Db, opts: StepGuardOpts) {
  const before = await readCounts(db).catch(() => ({}) as Record<string, number>);
  const failed = new Set<string>(); // lost on restart, harmless because it lives for one pass and the counts are in settings
  const seen = new Set<string>(); // lost on restart, harmless because it lives for one pass and the counts are in settings
  const reasons = new Map<string, { timedOut: boolean; why: string }>(); // lost on restart, harmless: it only words the card for this pass
  return {
    failed: () => [...failed],
    /**
     * Runs the step. A throw or a run longer than its time limit is logged, recorded and answered with
     * `fallback`; a step that is skipped is neither a success nor a failure. `timeoutMs` lets a step that
     * really needs longer say so; it defaults to STEP_TIMEOUT_MS.
     */
    async step<T>(name: string, fn: () => Promise<T>, fallback: T, timeoutMs: number = STEP_TIMEOUT_MS): Promise<T> {
      seen.add(name);
      const limit = Math.max(1, timeoutMs);
      const TIMEOUT = Symbol("timeout");
      let timer: NodeJS.Timeout | undefined;
      const timeLimit = new Promise<typeof TIMEOUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMEOUT), limit);
      });
      try {
        const out = await Promise.race([Promise.resolve().then(fn), timeLimit]);
        if (out === TIMEOUT) {
          failed.add(name);
          reasons.set(name, { timedOut: true, why: `no answer within ${Math.round(limit / 1000)} s` });
          opts.log?.(`sweep step "${name}" timed out after ${Math.round(limit / 1000)} s`);
          return fallback;
        }
        return out;
      } catch (err) {
        failed.add(name);
        reasons.set(name, { timedOut: false, why: safeReason(err) });
        try {
          opts.log?.(`sweep step "${name}" failed: ${redact(err instanceof Error ? err.message : String(err)).slice(0, 300)}`);
        } catch {
          // a broken logger must not take the pass down
        }
        return fallback;
      } finally {
        clearTimeout(timer);
      }
    },
    /** Saves the counts, raises the alert for a step at its third failing pass (and again every REMIND_PASSES), and lets the closer see the ones that recovered. */
    async finish() {
      const after = { ...before };
      const raise: string[] = [];
      for (const name of seen) {
        if (failed.has(name)) {
          after[name] = (before[name] ?? 0) + 1;
          if (after[name] >= FAIL_PASSES && (after[name] - FAIL_PASSES) % REMIND_PASSES === 0) raise.push(name);
        } else delete after[name];
      }
      if (JSON.stringify(after) !== JSON.stringify(before)) {
        await db.insert(settings).values({ key: KEY, value: after }).onConflictDoUpdate({ target: settings.key, set: { value: after } }).catch((err) => opts.log?.(`sweep step failure counts not saved: ${redact(String(err?.message ?? err)).slice(0, 200)}`));
      }
      if (!raise.length || !opts.alert || !opts.homeCompany) return;
      const companyId = await opts.homeCompany().catch(() => null);
      if (!companyId) return;
      for (const name of raise) {
        // BOS-3051: say "timed out" when that was this pass's reason; otherwise "failed".
        const { timedOut, why } = reasons.get(name)!;
        const passes = after[name]!;
        const span = passes < 120 ? `${passes} minutes` : `${Math.round(passes / 60)} hours`;
        const ownerFirst = OWNER_FIRST_STEPS.includes(name);
        // An answered alert keeps its dedupe key, which would stop this step from ever raising another.
        await db.update(decisions).set({ dedupeKey: null }).where(and(eq(decisions.dedupeKey, sweepStepKey(name)), ne(decisions.status, "open"))).catch((err) => opts.log?.(`sweep step alert key not freed: ${redact(String(err?.message ?? err)).slice(0, 200)}`));
        await opts
          .alert({
            companyId,
            kind: "sweep_step_failing",
            question: `A background safety step of Boss Man, "${name}", has ${timedOut ? "timed out" : "failed"} in ${passes} sweeps in a row (about ${span}). What it checks is not being checked until it succeeds again. Last reason: ${why}. This closes by itself after the step's next success; if it keeps failing it needs a fix or a server restart.`,
            from: ownerFirst ? "owner" : "ceo",
            why: ownerFirst
              ? "alerts climbing or the CEO being woken depends on this step, so the CEO might never see it"
              : "the CEO can read the reason on the card, then wait for the step's next success or open a fix ticket",
            dedupeKey: sweepStepKey(name),
            clearWhen: [{ kind: "sweepStepOk", step: name }],
            about: [],
          })
          .catch((err) => opts.log?.(`sweep step alert not raised: ${redact(String(err?.message ?? err)).slice(0, 200)}`));
      }
    },
  };
}
