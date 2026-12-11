// BOS-4168: per-agent model quota hold (e.g. Antigravity's third-party quota for Claude models on a Google
// subscription while Gemini models on that same subscription still have room).
//
// When a run ends with a provider quota or limit message — including a 0-token "end_turn" whose only output is
// that message — we record the reset time on the agent for its current model, hold its non-chat wakes as BOS-3701
// does (spread over SPREAD_MS after reset, or a 30-minute probe when no reset is given), move every open review
// it holds to the next eligible reviewer for that kind (Settings → Reviews) or the CEO, drop its review wakes so
// it is not woken for them, and raise one CEO alert per agent and period naming the agent, model, reset time and
// moved reviews. Changing the agent's model or finishing a clean run ends the hold.
import { and, eq, inArray, isNotNull, isNull, like, lt, sql } from "drizzle-orm";
import { isAgentProcessExitedError, isModelSpecificQuotaMessage, isProviderQuotaMessage, ruleFor, slotRef, ticketRef, type ReviewSlot } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, companies, decisions, reviewRequests, runs, tickets, wakes } from "../db/schema.js";
import { record } from "./activity.js";
import type { AlertInput } from "./alert-ladder.js";
import { agentModelLimitView, isAgentModelLimitHit, modelLimitReason, parseLimitReset, PROBE_MS, resetWords, USED_UP_LIKE, usedUpLimit, windowCapMs, type AgentModelLimitRow, type AgentModelLimitView } from "./account-used-up.js";
import { activeRows, dropAnsweredReviewWakes, latestRows, REVIEW_REASON, wakeReviewers, type Notify } from "./review-kinds.js";
import { effectivePolicy, otherReviewers, resolveActor } from "./review-policy.js";

export { agentModelLimitView, isAgentModelLimitHit, modelLimitReason, type AgentModelLimitRow, type AgentModelLimitView };

/** The activity row that says the CEO was told about one model-limit period of one agent. */
export const MODEL_LIMIT_ALERT_KIND = "agent_model_limit_alert";

/** Short human-readable summary of a provider quota refusal for DB storage and review fallback notes. */
export function modelLimitShortReason(text: string): string {
  const cleaned = text
    .replace(/^error:\s*/i, "")
    .replace(/^[⚠⚠️❗❌🚫\s*-]+/u, "")
    .replace(/\s+/g, " ")
    .trim();
  const firstSentence = cleaned.split(/(?<=[.!?])\s+/)[0] ?? cleaned;
  return firstSentence.slice(0, 120) || "provider quota reached";
}

/**
 * Whether a run's quota/limit failure should be recorded as a per-agent model limit (BOS-4168) rather than a
 * whole-account BOS-3701 funding-source hold.
 * - Any 0-token run whose output was a provider quota message (any harness);
 * - Any third-party / model-specific quota refusal (e.g. Antigravity's Claude quota);
 * - Any usage/quota limit on a Google (Antigravity) funding source (so Gemini agents on the same subscription keep running);
 * - Any usage/quota limit when the run has no funding source.
 * Ordinary account-wide refusals on non-Google sources (Claude Max, Ollama, Synthetic) keep BOS-3701's account hold
 * so ranked Claude fallbacks continue working unchanged.
 */
export function isModelLimitOutcome(input: {
  text: string | null | undefined;
  sourceProvider?: string | null;
  fromZeroTokenMessage?: boolean;
  hasFundingSource?: boolean;
}): boolean {
  if (!input.text) return false;
  if (!usedUpLimit(input.text) && !isProviderQuotaMessage(input.text)) return false;
  if (input.fromZeroTokenMessage) return true;
  if (isModelSpecificQuotaMessage(input.text)) return true;
  if (input.sourceProvider === "google") return true;
  if (input.hasFundingSource === false) return true;
  return false;
}

/**
 * Records a provider quota/limit hit on the agent for its current model inside the run-end transaction.
 * Follows BOS-3741's security rules: never trusts a reset time parsed from a dead process's stderr, and applies
 * window caps when a window is named.
 */
export async function recordAgentModelLimit(
  tx: Db,
  input: { agentId: string; model: string | null; text: string; at: Date },
): Promise<{ until: Date; known: boolean; since: Date; model: string | null; newPeriod: boolean } | null> {
  const limit = usedUpLimit(input.text);
  if (!limit && !isProviderQuotaMessage(input.text)) return null;
  const [agent] = await tx.select().from(agents).where(eq(agents.id, input.agentId));
  if (!agent) return null;
  const at = input.at;
  const fromStderr = isAgentProcessExitedError(input.text);
  const stated = fromStderr ? null : parseLimitReset(input.text, at);
  const cap = limit ? windowCapMs(limit.window, input.text) : null;
  const parsed = stated && (cap === null || stated.getTime() - at.getTime() <= cap) ? stated : null;
  const model = input.model ?? agent.model ?? null;
  const samePeriod =
    !!agent.modelLimitSince &&
    !!agent.modelLimitUntil &&
    (agent.modelLimitModel ?? null) === model &&
    (agent.modelLimitUntil > at || !agent.modelLimitResetKnown);
  let until = parsed ?? new Date(at.getTime() + PROBE_MS);
  let known = !!parsed;
  if (!known && samePeriod && agent.modelLimitResetKnown && agent.modelLimitUntil! > at) {
    until = agent.modelLimitUntil!;
    known = true;
  }
  const since = samePeriod ? agent.modelLimitSince! : at;
  const reason = modelLimitShortReason(input.text);
  await tx
    .update(agents)
    .set({
      modelLimitUntil: until,
      modelLimitResetKnown: known,
      modelLimitSince: since,
      modelLimitModel: model,
      modelLimitReason: reason,
    })
    .where(eq(agents.id, agent.id));
  return { until, known, since, model, newPeriod: !samePeriod };
}

/** A clean run started after the model-limit period began ends the hold, releasing held wakes on the next tick. */
export async function endAgentModelLimitOnCleanRun(tx: Db, run: { agentId: string | null; startedAt: Date }, at: Date): Promise<boolean> {
  if (!run.agentId) return false;
  const ended = await tx
    .update(agents)
    .set({ modelLimitUntil: at, modelLimitResetKnown: true, modelLimitSince: null, modelLimitReason: null })
    .where(and(eq(agents.id, run.agentId), isNotNull(agents.modelLimitSince), lt(agents.modelLimitSince, run.startedAt)))
    .returning({ id: agents.id });
  return ended.length > 0;
}

/** Clears an agent's model-limit hold (e.g. when its model, harness or funding source changes) and releases held wakes. */
export async function clearAgentModelLimit(db: Db, agentId: string): Promise<void> {
  await db
    .update(agents)
    .set({
      modelLimitUntil: null,
      modelLimitSince: null,
      modelLimitResetKnown: false,
      modelLimitModel: null,
      modelLimitReason: null,
    })
    .where(eq(agents.id, agentId));
  await db
    .update(wakes)
    .set({ status: "queued", statusReason: null, notBefore: null })
    .where(and(eq(wakes.agentId, agentId), eq(wakes.status, "deferred"), like(wakes.statusReason, USED_UP_LIKE), isNull(wakes.runId)));
}

/** Atomically claims the 30-minute probe for an agent whose model-limit reset time is unknown. */
export async function claimAgentModelLimitProbe(db: Db, agent: { id: string; modelLimitUntil: Date | null }, t: Date): Promise<boolean> {
  if (!agent.modelLimitUntil) return false;
  const rows = await db
    .update(agents)
    .set({ modelLimitUntil: new Date(t.getTime() + PROBE_MS) })
    .where(and(eq(agents.id, agent.id), eq(agents.modelLimitUntil, agent.modelLimitUntil), eq(agents.modelLimitResetKnown, false)))
    .returning({ id: agents.id });
  return rows.length > 0;
}

export type MovedReview = {
  ticketId: string;
  ref: string | null;
  title: string;
  kind: string;
  toAgentId: string;
  toName: string;
};

/**
 * Moves every open active review held by a limit-hit agent (across tickets in `review`) to the next eligible
 * reviewer listed for that kind (Settings → Reviews), or the CEO if none. Drops the limit-hit agent's pending
 * review wakes for each moved ticket and wakes the new reviewer.
 */
export async function moveReviewsForLimitHit(
  db: Db,
  agent: typeof agents.$inferSelect,
  t: Date,
  notify: Notify,
): Promise<MovedReview[]> {
  const openTickets = await db
    .selectDistinct({ ticket: tickets })
    .from(reviewRequests)
    .innerJoin(tickets, eq(tickets.id, reviewRequests.ticketId))
    .where(and(eq(reviewRequests.reviewerAgentId, agent.id), eq(reviewRequests.status, "pending"), eq(tickets.systemState, "review")));
  if (!openTickets.length) return [];

  const [company] = await db.select({ ticketPrefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, agent.companyId));
  const modelLabel = agent.modelLimitModel ?? agent.model ?? "its model";
  const whenWords = agent.modelLimitResetKnown && agent.modelLimitUntil ? `until ${resetWords(agent.modelLimitUntil)}` : "with no reset time given";
  const moved: MovedReview[] = [];

  for (const { ticket } of openTickets) {
    const mine = activeRows(await latestRows(db, ticket.id)).filter((r) => r.reviewerAgentId === agent.id);
    if (!mine.length) continue;
    const rule = ruleFor(await effectivePolicy(db, ticket), ticket.risk);
    const newlyAssigned: typeof mine = [];

    for (const r of mine) {
      const ref = slotRef(rule, r.kind as ReviewSlot);
      // Next eligible listed reviewer for that kind (otherReviewers skips paused, retired, author/workers and limit-hit agents).
      const candidates = ref ? await otherReviewers(db, ticket, r.kind as ReviewSlot, ref, [agent.id], t) : [];
      let to = candidates[0] ?? null;
      if (!to) {
        // No other listed reviewer is available: fall back to the CEO (unless the CEO itself is the limit-hit agent).
        const fallback = await resolveActor(db, ticket.companyId, "ceo", ticket.assigneeAgentId, t);
        if (fallback.agent && fallback.agent.id !== agent.id) to = fallback.agent;
      }
      if (!to) continue;

      await db.update(reviewRequests).set({ reviewerAgentId: to.id }).where(eq(reviewRequests.id, r.id));
      await record(db, {
        companyId: ticket.companyId,
        agentId: agent.id,
        ticketId: ticket.id,
        kind: "review_handover",
        summary: `${agent.name} hit a provider quota on ${modelLabel} (${whenWords}), so ${to.name} takes the ${r.kind} review`,
        at: t,
      });
      newlyAssigned.push({ ...r, reviewerAgentId: to.id });
      moved.push({
        ticketId: ticket.id,
        ref: ticketRef(company?.ticketPrefix, ticket.number),
        title: ticket.title,
        kind: r.kind,
        toAgentId: to.id,
        toName: to.name,
      });
    }

    if (newlyAssigned.length) {
      await dropAnsweredReviewWakes(db, agent.id, ticket.id);
      await wakeReviewers(db, ticket, newlyAssigned, notify);
    }
  }
  return moved;
}

export function agentModelLimit(
  db: Db,
  deps: {
    now: () => Date;
    alert: (input: AlertInput) => Promise<{ id: string } | null>;
    notify: Notify;
  },
) {
  async function alreadyTold(companyId: string, agentId: string, since: Date): Promise<boolean> {
    const [row] = await db
      .select({ id: activity.id })
      .from(activity)
      .where(
        and(
          eq(activity.companyId, companyId),
          eq(activity.kind, MODEL_LIMIT_ALERT_KIND),
          sql`${activity.detail}->>'agentId' = ${agentId}`,
          sql`${activity.detail}->>'since' = ${since.toISOString()}`,
        ),
      )
      .limit(1);
    return !!row;
  }

  function alertText(agent: typeof agents.$inferSelect, moved: MovedReview[]): string {
    const model = agent.modelLimitModel ?? agent.model ?? "its configured model";
    const reset =
      agent.modelLimitResetKnown && agent.modelLimitUntil
        ? `resets at ${resetWords(agent.modelLimitUntil)}`
        : "no reset time given (Boss Man probes every 30 minutes)";
    const movedPart = moved.length
      ? `${moved.length} review${moved.length === 1 ? "" : "s"} moved (${moved.map((m) => `${m.ref ?? m.title} ${m.kind} → ${m.toName}`).join("; ")}).`
      : "0 reviews moved.";
    return `${agent.name} hit a provider quota on ${model} (${reset}). ${movedPart} ${agent.name}'s wakes are held until the reset; propose a model change if you want them working sooner.`;
  }

  return {
    /**
     * After a run ends: if the run recorded a model-limit hit on its agent, moves any open reviews to the next
     * reviewer or CEO, defers non-review work wakes to the reset time (never re-waking moved reviews), and raises
     * one CEO alert for this limit-hit period. Returns true when handled as a model-limit hit.
     */
    async afterRun(runId: string): Promise<boolean> {
      const [run] = await db.select().from(runs).where(eq(runs.id, runId));
      if (!run?.agentId || run.purpose === "chat") return false;
      if (!run.outcome?.startsWith("error:")) return false;
      if (!usedUpLimit(run.outcome) && !isProviderQuotaMessage(run.outcome)) return false;

      const [agent] = await db.select().from(agents).where(eq(agents.id, run.agentId));
      if (!agent?.modelLimitSince || !agent.modelLimitUntil) return false;
      const runEnd = run.endedAt ?? deps.now();
      // Only handle runs that belong to this active model-limit period.
      if (agent.modelLimitSince.getTime() > runEnd.getTime()) return false;
      if (agent.modelLimitModel != null && (agent.model ?? null) !== agent.modelLimitModel) return false;

      const t = deps.now();
      const moved = await moveReviewsForLimitHit(db, agent, t, deps.notify);

      // Requeue the run's wake if it was non-review work (held until reset), and drop any review wakes for moved reviews.
      const [w] = await db.select().from(wakes).where(eq(wakes.runId, runId));
      if (w) {
        if (w.reason === REVIEW_REASON) {
          for (const m of moved) await dropAnsweredReviewWakes(db, agent.id, m.ticketId);
        } else {
          const [existing] = await db
            .select({ id: wakes.id })
            .from(wakes)
            .where(
              and(
                eq(wakes.agentId, agent.id),
                w.ticketId ? eq(wakes.ticketId, w.ticketId) : isNull(wakes.ticketId),
                inArray(wakes.status, ["queued", "deferred"]),
                isNull(wakes.runId),
              ),
            )
            .limit(1);
          if (!existing) {
            await db.insert(wakes).values({
              companyId: w.companyId,
              agentId: w.agentId,
              ticketId: w.ticketId,
              reason: w.reason,
              note: w.note,
              priority: w.priority,
              causationDepth: w.causationDepth,
              causedByRunId: w.causedByRunId,
              causedByAgentId: w.causedByAgentId,
              status: "deferred",
              statusReason: modelLimitReason(agent.modelLimitModel ?? agent.model, agent.modelLimitUntil, agent.modelLimitResetKnown),
              notBefore: agent.modelLimitUntil,
            });
          }
        }
      }

      if (await alreadyTold(agent.companyId, agent.id, agent.modelLimitSince)) return true;
      const question = alertText(agent, moved);
      const model = agent.modelLimitModel ?? agent.model ?? null;
      // Record in Activity first so concurrent run endings cannot raise two CEO alerts, and so live checks can read Activity.
      await record(db, {
        companyId: agent.companyId,
        agentId: agent.id,
        kind: MODEL_LIMIT_ALERT_KIND,
        summary: question,
        detail: {
          agentId: agent.id,
          agentName: agent.name,
          model,
          since: agent.modelLimitSince.toISOString(),
          until: agent.modelLimitUntil.toISOString(),
          known: agent.modelLimitResetKnown,
          movedCount: moved.length,
          moved: moved.map((m) => ({ ticketId: m.ticketId, ref: m.ref, title: m.title, kind: m.kind, toAgentId: m.toAgentId, toName: m.toName })),
        },
        at: t,
      });
      // Free answered cards' dedupeKey so a later limit-hit period raises a fresh CEO card.
      await db
        .update(decisions)
        .set({ dedupeKey: null })
        .where(and(eq(decisions.dedupeKey, `model-limit:${agent.companyId}:${agent.id}`), sql`${decisions.status} <> 'open'`));
      await deps.alert({
        companyId: agent.companyId,
        kind: "agent_model_limit",
        from: "ceo",
        why: "an agent hit its model's provider quota",
        question,
        about: [agent.id],
        cause: { agents: [agent.id] },
        clearWhen: [{ kind: "agentRanOk", agentId: agent.id }],
      });
      return true;
    },
  };
}
