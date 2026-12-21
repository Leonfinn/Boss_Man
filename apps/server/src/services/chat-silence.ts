// BOS-3659: an owner chat message nobody has answered for 180 s gets a Boss Man line in that chat saying why, read from the
// record (the chat run it waits behind, the held wake, how the last run ended), and a chat run that was cut off before it
// replied is started again at once. It repeats every 5 minutes while the message stays unanswered, with the reason as it is
// now, and never more than one line in 5 minutes. The owner needs to do nothing and nothing pages them: the lines sit in the chat.
//
// It only reads runs, wakes and messages and writes chat lines (plus one `notify` to start a run), so it runs in every sweep, update
// hold included: a restart or an update is itself a named reason. It keeps no state of its own: the lines it posted are the memory.
import { and, asc, count, desc, eq, gt, gte, inArray, isNotNull, isNull, like, not, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, companies, ownerChatMessages, runs, wakes } from "../db/schema.js";
import { CHAT_REASON, CHAT_RETRY_GIVE_UP_MS, NO_REPLY_NOTE, RUNNER_OFFLINE, stopWords } from "./chat.js";
import { HELD_CHAT } from "./fair-share.js";
import { swapUntilForScreen } from "./maintenance.js";
import { PA_BRIEF_START } from "./pa.js";
import type { ChatTraceService } from "./chat-trace.js";

/** A message unanswered this long gets its first line (the owner's rule, 4 Dec: "more than 180s you need to explain why"). */
export const SILENCE_AFTER_MS = 180_000;
/** One line per this long while it stays unanswered. */
export const SILENCE_EVERY_MS = 300_000;
/** After an hour unanswered the lines thin to one an hour, so a message left for days doesn't fill the chat. */
const SLOW_AFTER_MS = 60 * 60_000;
const SLOW_EVERY_MS = 60 * 60_000;
/** Beyond a day nothing more is said: the owner has plainly left it. */
const GIVE_UP_AFTER_MS = 24 * 60 * 60_000;
/** A chat run that was cut off, with no run or wake left for the message, is started again once the message is this old. */
export const RESTART_AFTER_MS = 60_000;
/** Runs Boss Man starts again for one waiting message (one per line) before it says it has stopped. */
export const MAX_RESTARTS = 3;

/** Every line this step posts starts with this, so the next pass can find its own lines in the chat. */
export const SILENCE_MARK = "Boss Man: no reply yet.";
/** The words that say a line started the chat run again (counted against MAX_RESTARTS). */
export const RESTARTED_WORDS = "I started it again";
export const SILENCE_RESTART_NOTE = "A chat message sat unanswered with no run working on it; started again.";

/** A run the model ended on its own without a reply: BOS-1734 asks again once and then keeps the message, so this step doesn't loop it. */
const MODEL_SILENT = new Set(["end_turn", "max_tokens", "max_turn_requests", "refusal"]);

const clock = (d: Date) => `${d.toISOString().slice(11, 16)} UTC`;
function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m} min` : `${Math.round(m / 6) / 10} h`;
}

/** How a run's recorded outcome reads to the owner, for a run that ended before it replied. */
export function endedWords(outcome: string | null): string {
  if (outcome?.startsWith("lost: never started")) return "the runner never confirmed it had started, within 3 minutes";
  if (outcome === "lost: runner restarted" || outcome === "lost: runner offline" || outcome === "lost: runner doesn't have it") return "the runner restarted or went offline under it";
  return stopWords(outcome);
}

export type SilenceReason = { text: string; restart: boolean };

export function chatSilenceService(db: Db, deps: { notify: (agentId: string, input: { reason: string; priority: number; note?: string; causedByRunId?: string }) => Promise<unknown>; trace?: ChatTraceService; now?: () => Date }) {
  const now = deps.now ?? (() => new Date());

  /** Why this agent's chat hasn't answered the owner's oldest unanswered message, from the record only; never a guess. */
  async function reasonFor(companyId: string, agent: typeof agents.$inferSelect, waitingSince: Date, firstMessage: { runId: string | null }, t: Date): Promise<SilenceReason> {
    const name = agent.name;
    const [company] = await db.select({ paused: companies.paused }).from(companies).where(eq(companies.id, companyId));
    if (company?.paused) return { text: `the company is paused, so no run starts. Your message is kept and is answered once you resume it.`, restart: false };
    if (agent.paused) return { text: `${name} is paused, so no run starts. Your message is kept and is answered once you resume ${name}.`, restart: false };

    const [live] = await db
      .select()
      .from(runs)
      .where(and(eq(runs.companyId, companyId), eq(runs.agentId, agent.id), eq(runs.purpose, "chat"), isNull(runs.endedAt)))
      .orderBy(desc(runs.startedAt))
      .limit(1);
    if (live) {
      const since = `${name}'s chat run started at ${clock(live.startedAt)} (${ago(t.getTime() - live.startedAt.getTime())} ago)`;
      const doing = !live.lastEventAt
        ? "the runner has not confirmed that it started yet"
        : (() => {
            const step = deps.trace?.live(live.id)?.steps.at(-1)?.summary;
            return step ? `it is working: its latest step is "${step.slice(0, 160)}"` : `it last reported ${ago(t.getTime() - live.lastEventAt.getTime())} ago`;
          })();
      const mine = firstMessage.runId === live.id;
      return {
        text: mine ? `${since} and is working on your message, and has not replied yet; ${doing}.` : `your message came in while ${since}; it waits for that run, which is busy: ${doing}.`,
        restart: false,
      };
    }

    const [queued] = await db
      .select({ status: wakes.status, reason: wakes.statusReason, notBefore: wakes.notBefore, createdAt: wakes.createdAt })
      .from(wakes)
      .where(and(eq(wakes.agentId, agent.id), eq(wakes.reason, CHAT_REASON), inArray(wakes.status, ["queued", "deferred"])))
      .orderBy(desc(wakes.createdAt))
      .limit(1);
    if (queued) {
      const r = queued.reason;
      if (r === RUNNER_OFFLINE) {
        const until = await swapUntilForScreen(db, t);
        return { text: `the runner is offline, in a restart or an update swap${until ? ` (back by ${clock(until)} at the latest)` : ""}. Your message is kept and starts when it is back.`, restart: false };
      }
      if (r === HELD_CHAT) return { text: `${name} is already on another chat message; yours is next.`, restart: false };
      if (!r) return { text: `a chat run for ${name} is queued and waits for a free place on the runner.`, restart: false };
      return { text: `${name}'s chat run is ${queued.status === "deferred" ? "held" : "waiting"}: ${r}${queued.notBefore ? `, until ${clock(queued.notBefore)}` : ""}.`, restart: false };
    }

    // Nothing running and nothing queued: say how the last chat run for this message ended.
    const [last] = await db
      .select({ id: runs.id, outcome: runs.outcome, startedAt: runs.startedAt, endedAt: runs.endedAt, cancelRequestedAt: runs.cancelRequestedAt, stopReason: runs.stopReason })
      .from(runs)
      .where(and(eq(runs.companyId, companyId), eq(runs.agentId, agent.id), eq(runs.purpose, "chat"), isNotNull(runs.endedAt), gte(runs.endedAt, waitingSince)))
      .orderBy(desc(runs.endedAt))
      .limit(1);
    if (last) {
      const when = `at ${clock(last.endedAt!)}`;
      const kept = "Your message is kept; sending another message starts a new run.";
      if (last.cancelRequestedAt && !last.stopReason) return { text: `${name}'s chat run was stopped by hand ${when}, so I did not start it again. ${kept}`, restart: false };
      if (last.outcome && MODEL_SILENT.has(last.outcome)) return { text: `${name}'s chat run ended ${when} without a reply (${endedWords(last.outcome)}). ${kept}`, restart: false };
      if (last.outcome?.startsWith("lost: ")) {
        // chat.ts keeps its own back-off chain for a run that never started (BOS-4404) and tells the owner "Boss Man has stopped trying" after
        // CHAT_RETRY_GIVE_UP_MS: past that this step must not start one more.
        if (t.getTime() - waitingSince.getTime() >= CHAT_RETRY_GIVE_UP_MS) return { text: `${name}'s chat run ended ${when} before it replied (${endedWords(last.outcome)}), and Boss Man has stopped trying to start it. ${kept}`, restart: false };
      } else {
        // chat.ts asks again once after a silent end (BOS-1734), and a run started by that one, or by this step, carries NO_REPLY_NOTE:
        // a second silent end is not asked again, so this step doesn't start a third run and set chat.ts off on yet another.
        const [asked] = await db.select({ id: wakes.id }).from(wakes).where(and(eq(wakes.runId, last.id), sql`position(${NO_REPLY_NOTE} in coalesce(${wakes.note}, '')) > 0`)).limit(1);
        if (asked) return { text: `${name}'s chat run ended ${when} before it replied (${endedWords(last.outcome)}), and it was already a second try, so I did not start it again. ${kept}`, restart: false };
      }
      return { text: `${name}'s chat run ended ${when} before it replied (${endedWords(last.outcome)}).`, restart: true };
    }
    const [dropped] = await db
      .select({ reason: wakes.statusReason })
      .from(wakes)
      .where(and(eq(wakes.agentId, agent.id), eq(wakes.reason, CHAT_REASON), eq(wakes.status, "dropped"), gte(wakes.createdAt, waitingSince)))
      .orderBy(desc(wakes.createdAt))
      .limit(1);
    if (dropped) return { text: `${name}'s chat run was dropped before it started${dropped.reason ? ` (${dropped.reason})` : ""}.`, restart: true };
    return { text: `I can't tell why from the record: no chat run for ${name} is running or waiting, and none ended since your message.`, restart: true };
  }

  /** One thread: the owner's messages with no reply. Returns what it did. */
  async function thread(companyId: string, agentId: string, t: Date): Promise<"line" | "restarted" | null> {
    const [agent] = await db.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)));
    if (!agent || agent.retiredAt) return null;
    const [reply] = await db
      .select({ at: ownerChatMessages.createdAt })
      .from(ownerChatMessages)
      .where(and(eq(ownerChatMessages.companyId, companyId), eq(ownerChatMessages.agentId, agentId), eq(ownerChatMessages.role, "assistant")))
      .orderBy(desc(ownerChatMessages.createdAt))
      .limit(1);
    // A message the PA passed on to the CEO is the PA's, not the owner's own: the owner already read the PA's "passed on" line.
    const waiting = await db
      .select()
      .from(ownerChatMessages)
      .where(and(eq(ownerChatMessages.companyId, companyId), eq(ownerChatMessages.agentId, agentId), eq(ownerChatMessages.role, "owner"), not(like(ownerChatMessages.text, `${PA_BRIEF_START}%`)), ...(reply ? [gt(ownerChatMessages.createdAt, reply.at)] : [])))
      .orderBy(asc(ownerChatMessages.createdAt))
      .limit(1);
    const first = waiting[0];
    if (!first) return null;
    const waited = t.getTime() - first.createdAt.getTime();
    if (waited < RESTART_AFTER_MS || waited > GIVE_UP_AFTER_MS) return null;

    const [lastLine] = await db
      .select({ at: ownerChatMessages.createdAt })
      .from(ownerChatMessages)
      .where(and(eq(ownerChatMessages.companyId, companyId), eq(ownerChatMessages.agentId, agentId), eq(ownerChatMessages.role, "system"), like(ownerChatMessages.text, `${SILENCE_MARK}%`), gte(ownerChatMessages.createdAt, first.createdAt)))
      .orderBy(desc(ownerChatMessages.createdAt))
      .limit(1);
    // Never more than one line per 5 minutes (per hour once it has waited an hour).
    if (lastLine && t.getTime() - lastLine.at.getTime() < (waited > SLOW_AFTER_MS ? SLOW_EVERY_MS : SILENCE_EVERY_MS)) return null;

    const why = await reasonFor(companyId, agent, first.createdAt, first, t);
    // Before 180 s only a run that was cut off is acted on: a message that is merely waiting its turn is not yet silent.
    if (waited < SILENCE_AFTER_MS && !why.restart) return null;

    let restarted = false;
    let tail = "";
    if (why.restart) {
      const [tries] = await db
        .select({ n: count() })
        .from(ownerChatMessages)
        .where(and(eq(ownerChatMessages.companyId, companyId), eq(ownerChatMessages.agentId, agentId), eq(ownerChatMessages.role, "system"), like(ownerChatMessages.text, `${SILENCE_MARK}%${RESTARTED_WORDS}%`), gte(ownerChatMessages.createdAt, first.createdAt)));
      if ((tries?.n ?? 0) >= MAX_RESTARTS) {
        tail = ` I started it ${MAX_RESTARTS} times and it did not answer, so I have stopped. Your message is kept; sending another message starts a new run.`;
      } else {
        // NO_REPLY_NOTE too: if this run also ends without a reply, chat.ts treats it as the second try and doesn't ask a third time.
        await deps.notify(agentId, { reason: CHAT_REASON, priority: 4, note: `${SILENCE_RESTART_NOTE} ${NO_REPLY_NOTE}` });
        restarted = true;
        tail = ` ${RESTARTED_WORDS} just now.`;
      }
    }
    const waitedFor = `Your message from ${clock(first.createdAt)} has waited ${ago(waited)}.`;
    await db.insert(ownerChatMessages).values({ companyId, agentId, role: "system", text: `${SILENCE_MARK} ${waitedFor} The reason: ${why.text}${tail}`, createdAt: t });
    return restarted ? "restarted" : "line";
  }

  return {
    /** The minute sweep: every thread with an unanswered owner message from the last day. Never throws for one thread's sake. */
    async sweep(t: Date = now()): Promise<{ lines: number; restarted: number; failed: number }> {
      const since = new Date(t.getTime() - GIVE_UP_AFTER_MS);
      // One query per company, on (company_id, created_at): without the company the filter is a scan of the whole table every minute.
      const threads: Array<{ companyId: string; agentId: string | null }> = [];
      for (const co of await db.select({ id: companies.id }).from(companies)) {
        const rows = await db
          .selectDistinct({ agentId: ownerChatMessages.agentId })
          .from(ownerChatMessages)
          .where(and(eq(ownerChatMessages.companyId, co.id), gt(ownerChatMessages.createdAt, since), eq(ownerChatMessages.role, "owner"), isNotNull(ownerChatMessages.agentId)));
        threads.push(...rows.map((r) => ({ companyId: co.id, agentId: r.agentId })));
      }
      const out = { lines: 0, restarted: 0, failed: 0 };
      for (const th of threads) {
        try {
          const did = await thread(th.companyId, th.agentId!, t);
          if (did) out.lines++;
          if (did === "restarted") out.restarted++;
        } catch {
          out.failed++;
        }
      }
      return out;
    },
  };
}
