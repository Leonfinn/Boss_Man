// BOS-2357: a run that ends on an error is classed once, when it ends. A passing error (a stream or SSE
// read timeout, a reset connection, the model API overloaded or answering 5xx) is resumed by itself, the
// same way an interrupted run is, at most twice an hour per ticket. Past that, and for any other error,
// the CEO gets one card naming the error. A run killed for memory (BOS-4036) is resumed under the same cap. Usage-limit and sign-in errors keep their own path (limit-requeue
// and the account card), and so do owner-chat runs. A deploy's run is never resumed (BOS-2362): one CEO card names the target.
import { and, eq, gt, sql } from "drizzle-orm";
import { AGY_RUN_STOPPED, AGY_SIGNIN_NEEDED, CHATGPT_ERRORS, CHATGPT_PLAN_RATE_LIMIT_PREFIX, CHATGPT_RENEWAL_WAIT, CHATGPT_SIGNIN_NEEDED, CHATGPT_TOKEN_EXPIRED_STOP, isAgentProcessOomError, WORKSPACE_GONE_PREFIX } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, deployTargets, deploys, runs } from "../db/schema.js";
import { record } from "./activity.js";
import { accountOutage } from "./loop-guards.js";
import type { AlertInput } from "./alert-ladder.js";

export const RUN_ERROR_RESUME_KIND = "run_error_resume";
/** Automatic resumes allowed per ticket in the window. */
export const RUN_ERROR_RESUMES_PER_HOUR = 2;
const WINDOW_MS = 3_600_000;
export const AGY_SIGNIN_RESUME_KIND = "agy_signin_resume";
/** BOS-3379: restarts allowed per ticket an hour for a Google run that started signed in and still said it needs a sign-in. */
export const AGY_SIGNIN_RESUMES_PER_HOUR = 3;
export const CHATGPT_TOKEN_RESUME_KIND = "chatgpt_token_resume";
/** BOS-4886: automatic resumes allowed per ticket in an hour when a ChatGPT plan run stops for 1-hour access-token renewal. */
export const CHATGPT_TOKEN_RESUMES_PER_HOUR = 2;
export const CHATGPT_SIGNIN_RESUME_KIND = "chatgpt_signin_resume";
/** BOS-4886: restarts allowed per ticket in an hour for a ChatGPT plan run that started signed in and still said it needs a sign-in. */
export const CHATGPT_SIGNIN_RESUMES_PER_HOUR = 2;
export const CHATGPT_RENEWAL_WAIT_RESUME_KIND = "chatgpt_renewal_wait_resume";
/** BOS-4886: delayed retries allowed per ticket in an hour when OpenAI's token renewal endpoint has a transient outage (try_later). */
export const CHATGPT_RENEWAL_WAIT_RESUMES_PER_HOUR = 6;
const CHATGPT_RENEWAL_WAIT_MAX_MS = 30 * 60_000;
export const CHATGPT_RATE_LIMIT_RESUME_KIND = "chatgpt_rate_limit_resume";
/** BOS-4886: delayed retries allowed per ticket in an hour when OpenAI rate-limits a ChatGPT plan run (429 / concurrent-run refusal). */
export const CHATGPT_RATE_LIMIT_RESUMES_PER_HOUR = 4;
const CHATGPT_RATE_LIMIT_MAX_MS = 10 * 60_000;

/** The wording of errors that pass by themselves: stream and SSE read timeouts, resets, 5xx and overloaded (529). */
const TRANSIENT =
  /SSE read timed out|stream(?:ing)? (?:read )?(?:timed out|timeout|ended unexpectedly|closed)|read timed out|request timed out|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|connection (?:was )?(?:reset|closed|terminated|lost)|other side closed|fetch failed|overloaded|\b(?:status|code|error|http)[:\s]*(?:5\d\d)\b|\b5\d\d (?:internal server error|bad gateway|service unavailable|gateway timeout)|internal server error|bad gateway|service unavailable|gateway timeout|api_error/i;

export type RunErrorClass = "transient" | "account" | "other";

/** What kind of ending an `error:` outcome is. */
export function classifyRunError(error: string): RunErrorClass {
  const text = error.replace(/^error:\s*/i, "");
  // BOS-4616: the runner wouldn't start agy. Its reading holds the resumed wake with the reason and makes the one card.
  if (text.startsWith(AGY_RUN_STOPPED)) return "transient";
  // BOS-4305: the run's working copy went missing. The next run rebuilds it from the branch, so a resume is the cure.
  if (text.startsWith(WORKSPACE_GONE_PREFIX)) return "transient";
  // BOS-4036: killed for memory. Often another run or a check filled the runner, so the work is resumed under the same cap; past
  // it the ticket gets its own card. Before accountOutage: the end of the text is the agent program's own output.
  if (isAgentProcessOomError(text)) return "transient";
  if (accountOutage(text)) return "account";
  return TRANSIENT.test(text) ? "transient" : "other";
}

type ResumeOpts = { defer?: { until: Date; why: string; keepWhenUrgent?: boolean } };
type Deps = {
  now: () => Date;
  /** recovery.onInterrupted: queues the resume wake. */
  resume: (runId: string, opts?: ResumeOpts) => Promise<unknown>;
  alert: (input: AlertInput) => Promise<{ id: string } | null>;
};

export function runErrorRetry(db: Db, deps: Deps) {
  return {
    /** Called once when a run ends on its own error (not interrupted). Resumes it or raises the CEO card. */
    async afterRun(runId: string): Promise<"resumed" | "card" | "skipped"> {
      const [run] = await db.select().from(runs).where(eq(runs.id, runId));
      if (!run?.agentId || !run.outcome || !/^error:/i.test(run.outcome) || run.purpose === "chat") return "skipped";
      const at = deps.now();
      const error = run.outcome.replace(/^error:\s*/i, "").replace(/\s+/g, " ").trim().slice(0, 300);
      const scope = run.ticketId ? eq(activity.ticketId, run.ticketId) : and(sql`${activity.ticketId} is null`, eq(activity.agentId, run.agentId));
      const card = (question: string, key: string) =>
        deps.alert({
          companyId: run.companyId,
          kind: "repeated_failure",
          from: "ceo",
          ticketId: run.ticketId,
          about: [run.agentId],
          question,
          dedupeKey: key,
          ...(run.ticketId ? { clearWhen: [{ kind: "ticketDone" as const, ticketId: run.ticketId }] } : {}),
        });
      // BOS-3379: agy said it needs a sign-in. The work is put back at once: while the runner's reading says signed
      // out the scheduler holds its wake and the owner has the one Google sign-in card, so such a run never starts
      // and never counts here. A run that did start and still said so means the reading is healthy but this run
      // could not use the sign-in (Freddy's round 3 blocker), so the resumes are capped like a passing error's and
      // the CEO gets one card past the cap, instead of the run restarting forever with nobody told.
      if (run.outcome.includes(AGY_SIGNIN_NEEDED)) {
        const recentSignIn = await db
          .select({ id: activity.id })
          .from(activity)
          .where(and(eq(activity.kind, AGY_SIGNIN_RESUME_KIND), scope, gt(activity.at, new Date(at.getTime() - WINDOW_MS))));
        if (recentSignIn.length >= AGY_SIGNIN_RESUMES_PER_HOUR) {
          await card(
            `Google runs on this ticket said agy needs a sign-in ${recentSignIn.length + 1} times in the last hour, although the runner's reading said signed in when each one started, so Boss Man stopped restarting it. The run may not be reaching agy's sign-in on the runner. Latest error: ${error}`,
            `agy-signin-limit:${run.ticketId ?? run.agentId}:${Math.floor(at.getTime() / WINDOW_MS)}`,
          );
          return "card";
        }
        const woke = (await deps.resume(runId)) as { outcome?: string } | null;
        if (!woke || woke.outcome === "dropped") return "skipped";
        await record(db, { companyId: run.companyId, agentId: run.agentId, ticketId: run.ticketId, kind: AGY_SIGNIN_RESUME_KIND, summary: `A Google run found agy signed out; put it back to wait for the sign-in: ${error}`, detail: { runId, error }, at });
        return "resumed";
      }
      // BOS-2362: a deploy's run is never restarted by itself (steps may have half-run; only a new approval restarts it,
      // BOS-480). Whatever the error (including ChatGPT token expiry or renewal waits), the CEO gets one card naming the
      // target. A deploy that already reported success is left alone.
      const checkDeploy = async (): Promise<"card" | "skipped" | null> => {
        const [dep] = await db
          .select({ id: deploys.id, status: deploys.status, target: deployTargets.name })
          .from(deploys)
          .innerJoin(deployTargets, eq(deployTargets.id, deploys.targetId))
          .where(eq(deploys.runId, runId))
          .limit(1);
        if (!dep) return null;
        if (dep.status === "succeeded") return "skipped";
        await card(
          `The deploy to ${dep.target} ended on an error and was not restarted, because a deploy step may have half run and only a new approval restarts it: ${error}`,
          `run-error:${runId}`,
        );
        return "card";
      };
      // BOS-4886: a ChatGPT plan run stopped cleanly before its 1-hour access token ran out. Queue an automatic resume with
      // a fresh token, bounded to CHATGPT_TOKEN_RESUMES_PER_HOUR per hour so short-lived or misbehaving tokens pause cleanly instead of looping.
      if (run.outcome.includes(CHATGPT_TOKEN_EXPIRED_STOP)) {
        const deployOutcome = await checkDeploy();
        if (deployOutcome) return deployOutcome;
        const recentToken = await db
          .select({ id: activity.id })
          .from(activity)
          .where(and(eq(activity.kind, CHATGPT_TOKEN_RESUME_KIND), scope, gt(activity.at, new Date(at.getTime() - WINDOW_MS))));
        if (recentToken.length >= CHATGPT_TOKEN_RESUMES_PER_HOUR) {
          await card(
            `ChatGPT plan runs on this ticket hit the one-hour access-token expiry ${recentToken.length + 1} times in the last hour, so Boss Man paused it instead of looping. Check the ChatGPT sign-in in Settings → Funding, then wake the ticket again.`,
            `chatgpt-token-limit:${run.ticketId ?? run.agentId}:${Math.floor(at.getTime() / WINDOW_MS)}`,
          );
          return "card";
        }
        const woke = (await deps.resume(runId)) as { outcome?: string } | null;
        if (!woke || woke.outcome === "dropped") return "skipped";
        await record(db, { companyId: run.companyId, agentId: run.agentId, ticketId: run.ticketId, kind: CHATGPT_TOKEN_RESUME_KIND, summary: "The ChatGPT plan sign-in's one-hour pass ran out; resumed the run with a fresh one.", detail: { runId }, at });
        return "resumed";
      }
      // BOS-4886: transient token-renewal failure (try_later, e.g. OpenAI briefly unreachable during an hour-mark resume).
      // Wait with exponential backoff (1, 2, 4, 8, 15, 30 min) instead of spinning immediately or raising a sign-in card.
      if (run.outcome.includes(CHATGPT_RENEWAL_WAIT)) {
        const deployOutcome = await checkDeploy();
        if (deployOutcome) return deployOutcome;
        const recentRenewal = await db
          .select({ id: activity.id })
          .from(activity)
          .where(and(eq(activity.kind, CHATGPT_RENEWAL_WAIT_RESUME_KIND), scope, gt(activity.at, new Date(at.getTime() - WINDOW_MS))));
        if (recentRenewal.length >= CHATGPT_RENEWAL_WAIT_RESUMES_PER_HOUR) {
          await card(
            `ChatGPT plan token renewal was unavailable ${recentRenewal.length + 1} times in the last hour, so Boss Man paused this ticket instead of retrying further. Check Settings → Funding once OpenAI is reachable, then wake the ticket again (Boss Man won't switch to a paid key by itself). Latest error: ${error}`,
            `chatgpt-renewal-limit:${run.ticketId ?? run.agentId}:${Math.floor(at.getTime() / WINDOW_MS)}`,
          );
          return "card";
        }
        const delayMs = Math.min(CHATGPT_RENEWAL_WAIT_MAX_MS, 60_000 * 2 ** recentRenewal.length);
        const until = new Date(at.getTime() + delayMs);
        const woke = (await deps.resume(runId, {
          defer: { until, why: `${CHATGPT_RENEWAL_WAIT} ${CHATGPT_ERRORS.try_later}`, keepWhenUrgent: true },
        })) as { outcome?: string } | null;
        if (!woke || woke.outcome === "dropped") return "skipped";
        await record(db, {
          companyId: run.companyId,
          agentId: run.agentId,
          ticketId: run.ticketId,
          kind: CHATGPT_RENEWAL_WAIT_RESUME_KIND,
          summary: `ChatGPT token renewal was briefly unavailable; scheduled a retry in ${Math.round(delayMs / 60_000)} minute(s).`,
          detail: { runId, error, retryAt: until.toISOString() },
          at,
        });
        return "resumed";
      }
      // BOS-4886: a ChatGPT plan run found the sign-in missing or lapsed. Put it back so the scheduler holds it until the owner signs in again;
      // bound repeats in case the runner's stored reading still says signed_in.
      if (run.outcome.includes(CHATGPT_SIGNIN_NEEDED)) {
        const deployOutcome = await checkDeploy();
        if (deployOutcome) return deployOutcome;
        const recentChatgpt = await db
          .select({ id: activity.id })
          .from(activity)
          .where(and(eq(activity.kind, CHATGPT_SIGNIN_RESUME_KIND), scope, gt(activity.at, new Date(at.getTime() - WINDOW_MS))));
        if (recentChatgpt.length >= CHATGPT_SIGNIN_RESUMES_PER_HOUR) {
          await card(
            `ChatGPT plan runs on this ticket said the ChatGPT sign-in is needed ${recentChatgpt.length + 1} times in the last hour, so Boss Man stopped restarting it. Check Settings → Funding (Boss Man won't switch to a paid key by itself). Latest error: ${error}`,
            `chatgpt-signin-limit:${run.ticketId ?? run.agentId}:${Math.floor(at.getTime() / WINDOW_MS)}`,
          );
          return "card";
        }
        const woke = (await deps.resume(runId)) as { outcome?: string } | null;
        if (!woke || woke.outcome === "dropped") return "skipped";
        await record(db, { companyId: run.companyId, agentId: run.agentId, ticketId: run.ticketId, kind: CHATGPT_SIGNIN_RESUME_KIND, summary: `A ChatGPT plan run needs a working ChatGPT sign-in; put it back to wait: ${error}`, detail: { runId, error }, at });
        return "resumed";
      }
      // BOS-4886: a ChatGPT plan run was rate-limited (HTTP 429 rate_limit_exceeded / concurrent-run refusal).
      // Queue it to retry shortly with backoff and a plain reason instead of dropping the wake or switching to a paid key.
      if (run.outcome.includes(CHATGPT_PLAN_RATE_LIMIT_PREFIX)) {
        const deployOutcome = await checkDeploy();
        if (deployOutcome) return deployOutcome;
        const recentRateLimit = await db
          .select({ id: activity.id })
          .from(activity)
          .where(and(eq(activity.kind, CHATGPT_RATE_LIMIT_RESUME_KIND), scope, gt(activity.at, new Date(at.getTime() - WINDOW_MS))));
        if (recentRateLimit.length >= CHATGPT_RATE_LIMIT_RESUMES_PER_HOUR) {
          await card(
            `ChatGPT plan runs on this ticket were rate-limited by OpenAI ${recentRateLimit.length + 1} times in the last hour, so Boss Man paused it instead of retrying further (Boss Man never switches to a paid key by itself). Latest error: ${error}`,
            `chatgpt-ratelimit-limit:${run.ticketId ?? run.agentId}:${Math.floor(at.getTime() / WINDOW_MS)}`,
          );
          return "card";
        }
        const delayMs = Math.min(CHATGPT_RATE_LIMIT_MAX_MS, 60_000 * 2 ** recentRateLimit.length);
        const until = new Date(at.getTime() + delayMs);
        const woke = (await deps.resume(runId, {
          defer: {
            until,
            why: `${CHATGPT_PLAN_RATE_LIMIT_PREFIX} (too many requests or concurrent runs); queued to retry in ${Math.round(delayMs / 60_000)} minute(s) without switching to a paid key.`,
            keepWhenUrgent: true,
          },
        })) as { outcome?: string } | null;
        if (!woke || woke.outcome === "dropped") return "skipped";
        await record(db, {
          companyId: run.companyId,
          agentId: run.agentId,
          ticketId: run.ticketId,
          kind: CHATGPT_RATE_LIMIT_RESUME_KIND,
          summary: `ChatGPT plan run was rate-limited; queued to retry in ${Math.round(delayMs / 60_000)} minute(s).`,
          detail: { runId, error, retryAt: until.toISOString() },
          at,
        });
        return "resumed";
      }
      const kind = classifyRunError(run.outcome);
      if (kind === "account") return "skipped";
      const deployOutcome = await checkDeploy();
      if (deployOutcome) return deployOutcome;
      if (kind === "other") {
        await card(`A run ended on an error and Boss Man does not know it as a passing one, so it did not restart it: ${error}`, `run-error:${runId}`);
        return "card";
      }
      const recent = await db
        .select({ id: activity.id })
        .from(activity)
        .where(and(eq(activity.kind, RUN_ERROR_RESUME_KIND), scope, gt(activity.at, new Date(at.getTime() - WINDOW_MS))));
      const memory = isAgentProcessOomError(run.outcome);
      if (recent.length >= RUN_ERROR_RESUMES_PER_HOUR) {
        await card(
          `Runs on this ticket ended on a passing error${memory ? " or were killed for memory" : ""} ${recent.length + 1} times in the last hour, and Boss Man resumes it only ${RUN_ERROR_RESUMES_PER_HOUR} times an hour, so it stopped. Latest error: ${error}`,
          `run-error-limit:${run.ticketId ?? run.agentId}:${Math.floor(at.getTime() / WINDOW_MS)}`,
        );
        return "card";
      }
      // onInterrupted answers null when it queues nothing (a deploy's run, BOS-480); that is not a resume and does not count.
      const woke = (await deps.resume(runId)) as { outcome?: string } | null;
      if (!woke || woke.outcome === "dropped") return "skipped";
      await record(db, { companyId: run.companyId, agentId: run.agentId, ticketId: run.ticketId, kind: RUN_ERROR_RESUME_KIND, summary: `${memory ? "Run was killed for memory" : "Run ended on a passing error"}; resumed it: ${error}`, detail: { runId, error }, at });
      return "resumed";
    },
  };
}
