// BOS-3538: the one place that stops short of a wake because the owner turned that kind of work down. scheduler.notify()
// and scheduler.wake() both ask it, so no sender has to know the setting exists.
//
//   ask()    gathers what the shared rule (stepDownFor) needs and returns its answer: null means wake as always.
//   apply()  does what happens instead, with no agent run. It returns null when it can't, and then the wake goes ahead:
//            the owner's choice can make work slower or quieter, never lose it.
//   pass()   runs with the scheduler's slow checks: the wiki keeper's one run a day, and messages unread after 24 hours.
//
// A stepped-down wake leaves no wake row. It is not "dropped": nothing went wrong, so nothing retries it or raises it.
import { and, asc, eq, gt, isNull, like, ne, or, sql } from "drizzle-orm";
import { positionOf, stepDownFor, STEP_DOWN_REASONS, WAKE_REASON_KIND, type QuietHours, type StepDown, type StepDownFacts } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, nudges, runs, settings } from "../db/schema.js";
import { record } from "./activity.js";
import { dayIn } from "./notification-week.js";
import { findWikiKeeper } from "./project-brief.js";
import { serverCompany } from "./server-company.js";
import { recordUndeliveredMessage, wakeForPassedOnMessages } from "./undelivered-messages.js";
import { DAILY_KEY_PREFIX, markDailyWiki, readSavedPositions } from "./work-kind-settings.js";

/** The scheduler's result when a wake was stepped down. `id` is null: there is no wake to look up, cancel or wait for. */
export type SteppedDown = { id: null; status: "stepped_down"; outcome: "stepped_down"; step: StepDown; statusReason: string; notBefore?: undefined };

/** What the gate reads of a wake (scheduler.ts WakeInput has more). */
export type GateInput = {
  agentId: string;
  reason: string;
  ticketId?: string | null;
  note?: string | null;
  causedByRunId?: string | null;
  resumeRunId?: string | null;
  undeliveredText?: string | null;
  /** The nudge row this wake delivers, so it isn't counted as an earlier message. */
  nudgeId?: string;
  /** Raises the card the owner gets in place of this wake; false when it couldn't. */
  ownerCard?: () => Promise<boolean>;
};

const WHY: Record<StepDown, string> = {
  pass_on: "kept for their next run, because it names no ticket",
  once_a_day: "left for the day's one wiki run",
  off: "wiki upkeep is off",
  scorecard_only: "the workflow report is set to “Scorecard only”",
  owner_card: "sent to the owner as a card",
};

const HOUR = 3_600_000;
/** The hour of the owner's day the wiki keeper's one run starts at. */
const DAILY_HOUR = 3;
/** How far back a colleague's question still counts as the one being answered. */
const QUESTION_DAYS = 7;
/** Activity line saying work was not done because it is turned off; at most one per kind per day. */
const NOT_DONE_KIND = "work_kind_off";

export function createWorkKindGate(db: Db, deps: { now: () => Date; log?: (m: string) => void; quietHours?: () => Promise<QuietHours | null> }) {
  /** Whether the agent being woken is owed an answer by this sender: the last question between the two is theirs. */
  async function answersThem(senderId: string, recipientId: string, nudgeId?: string): Promise<boolean> {
    const between = await db
      .select({ from: nudges.fromAgentId })
      .from(nudges)
      .where(
        and(
          or(and(eq(nudges.fromAgentId, senderId), eq(nudges.toAgentId, recipientId)), and(eq(nudges.fromAgentId, recipientId), eq(nudges.toAgentId, senderId))),
          eq(nudges.dropped, false),
          gt(nudges.createdAt, new Date(deps.now().getTime() - QUESTION_DAYS * 24 * HOUR)),
          nudgeId ? ne(nudges.id, nudgeId) : undefined,
        ),
      )
      .orderBy(asc(nudges.createdAt));
    // A message to whoever asked is the answer; any other message is a question of its own.
    let asker: string | null = null;
    for (const m of between) asker = asker && asker !== m.from ? null : m.from;
    return asker === recipientId;
  }

  async function notDone(companyId: string, agentId: string, workKind: string, summary: string) {
    const [told] = await db
      .select({ id: activity.id })
      .from(activity)
      .where(and(eq(activity.companyId, companyId), eq(activity.kind, NOT_DONE_KIND), sql`${activity.detail}->>'workKind' = ${workKind}`, gt(activity.at, new Date(deps.now().getTime() - 24 * HOUR))))
      .limit(1);
    if (!told) await record(db, { companyId, agentId, kind: NOT_DONE_KIND, summary, detail: { workKind }, at: deps.now() });
  }

  return {
    /** What happens instead of this wake, or null to wake as always. If the choice can't be read, the wake goes ahead. */
    async ask(input: GateInput): Promise<StepDown | null> {
      if (!STEP_DOWN_REASONS.includes(input.reason)) return null;
      try {
        const [agent] = await db.select({ companyId: agents.companyId }).from(agents).where(eq(agents.id, input.agentId));
        if (!agent) return null;
        // BOS-5039: update and host alerts follow the setting of the company chosen to look after this server.
        const settingsCompanyId = WAKE_REASON_KIND[input.reason] === "update_alerts" ? ((await serverCompany(db)) ?? agent.companyId) : agent.companyId;
        const saved = await readSavedPositions(db, settingsCompanyId);
        if (!Object.keys(saved).length) return null;
        const [sender] = input.causedByRunId ? await db.select({ id: runs.agentId, companyId: agents.companyId }).from(runs).innerJoin(agents, eq(agents.id, runs.agentId)).where(eq(runs.id, input.causedByRunId)) : [];
        const facts: StepDownFacts = {
          onTicket: !!input.ticketId,
          fromColleague: !!sender?.id && sender.companyId === agent.companyId && sender.id !== input.agentId,
          answersThem: false,
          hasOwnerCard: !!input.ownerCard,
          resumes: !!input.resumeRunId,
        };
        const step = stepDownFor(input.reason, facts, saved);
        // Only a message that would be kept needs the look back through the conversation.
        if (step !== "pass_on") return step;
        return stepDownFor(input.reason, { ...facts, answersThem: await answersThem(sender!.id!, input.agentId, input.nudgeId) }, saved);
      } catch (err) {
        deps.log?.(`reading how far work outside tickets is turned down failed, so the "${input.reason}" wake goes ahead: ${(err as Error).message}`);
        return null;
      }
    },

    /** Does the step-down. Null: it couldn't be done, so wake the agent after all. */
    async apply(step: StepDown, input: GateInput): Promise<SteppedDown | null> {
      const done: SteppedDown = { id: null, status: "stepped_down", outcome: "stepped_down", step, statusReason: WHY[step] };
      try {
        const [agent] = await db.select({ id: agents.id, name: agents.name, companyId: agents.companyId }).from(agents).where(eq(agents.id, input.agentId));
        if (!agent) return null;
        switch (step) {
          case "pass_on": {
            const [sender] = await db.select({ id: agents.id, name: agents.name }).from(runs).innerJoin(agents, eq(agents.id, runs.agentId)).where(eq(runs.id, input.causedByRunId!));
            const kept = await recordUndeliveredMessage(db, {
              companyId: agent.companyId,
              toAgentId: agent.id,
              toName: agent.name,
              fromAgentId: sender?.id ?? null,
              fromName: sender?.name ?? null,
              ticketId: null,
              dropKind: "passed_on",
              dropReason: "no ticket named",
              reason: input.reason,
              text: input.undeliveredText ?? input.note ?? "",
              at: deps.now(),
            });
            return kept ? done : null;
          }
          case "once_a_day":
            if (await markDailyWiki(db, agent.companyId, deps.now()))
              await record(db, { companyId: agent.companyId, agentId: agent.id, kind: "wiki_daily", summary: `Wiki upkeep is set to “Once a day”: ${agent.name} will file the newly finished work in the next daily run.`, at: deps.now() });
            return done;
          case "off":
            await notDone(agent.companyId, agent.id, "wiki_upkeep", "Wiki upkeep is off, so documents from finished tickets were not filed.");
            return done;
          case "scorecard_only":
            await notDone(agent.companyId, agent.id, "workflow_report", "The workflow report is set to “Scorecard only”, so no written review was started.");
            return done;
          case "owner_card":
            return input.ownerCard && (await input.ownerCard()) ? done : null;
        }
      } catch (err) {
        deps.log?.(`stepping down a "${input.reason}" wake failed, so it goes ahead: ${(err as Error).message}`);
        return null;
      }
    },

    /** The timed half: wakes the wiki keeper for the day's one run, and agents whose passed-on messages waited too long. */
    async pass(wake: (input: { agentId: string; reason: string; note?: string; priority?: number }) => Promise<{ outcome: string }>): Promise<void> {
      const t = deps.now();
      const waiting = await db.select({ key: settings.key, value: settings.value }).from(settings).where(like(settings.key, `${DAILY_KEY_PREFIX.replaceAll("_", "\\_")}%`));
      for (const row of waiting) {
        const companyId = row.key.slice(DAILY_KEY_PREFIX.length);
        const askedAt = String((row.value as { askedAt?: unknown } | null)?.askedAt ?? "");
        const clear = () => db.delete(settings).where(and(eq(settings.key, row.key), sql`coalesce(${settings.value}->>'askedAt', '') = ${askedAt}`));
        const position = positionOf(WAKE_REASON_KIND["wiki upkeep"]!, await readSavedPositions(db, companyId));
        const keeper = await findWikiKeeper(db, companyId);
        if (position === "off" || !keeper) {
          await clear();
          continue;
        }
        if (position === "once_a_day") {
          const timeZone = (await deps.quietHours?.())?.timeZone ?? "UTC";
          // The owner's day starts at DAILY_HOUR here, so work finished at 01:00 is filed at 03:00 and work finished at 04:00 a day later.
          const day = (at: Date) => dayIn(timeZone, new Date(at.getTime() - DAILY_HOUR * HOUR));
          const asked = new Date(askedAt);
          if (Number.isFinite(asked.getTime()) && day(t) <= day(asked)) continue;
        }
        const { outcome } = await wake({ agentId: keeper.id, reason: "wiki upkeep", priority: 1 });
        if (outcome !== "dropped") await clear();
      }
      await wakeForPassedOnMessages(db, t, (agentId, n) =>
        wake({ agentId, reason: "nudge", note: `${n === 1 ? "A message from a colleague has" : `${n} messages from colleagues have`} waited a day for you. Read what is listed as not having woken you earlier, and answer what still needs an answer.` }),
      );
    },
  };
}
