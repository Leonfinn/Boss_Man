// "Nothing is running" alert (BOS-2358, replaces BOS-1881's free-slots rule). It judges the outcome the owner sees:
// no non-chat work run in the company while a Ready or In-progress ticket of an unpaused agent waits. After 15 minutes
// the CEO gets one card listing why each ticket isn't running; if it is still true 30 minutes after that, the owner
// gets one info notice. Both close by themselves (DR-016, clearWhen idleSlotsGone) when a work run starts or no open
// ticket is left. It counts during quiet hours too: the card names the hold instead of staying silent. BOS-3714: not during
// an update hold, or for agents whose account is used up: those causes have their own alerts.
// The waiting clock lives in `settings`, so a server restart does not restart the quarter hour.
import { and, asc, desc, eq, inArray, isNull, like, notInArray, or } from "drizzle-orm";
import { SHARE_HELD_LIKE, ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, runs, settings, tickets, wakes } from "../db/schema.js";
import type { ClearWhen } from "./alert-clearing.js";
import { inHandHold, inHandReads, isWorkingRun, queueStartHold, ticketIsBlocked } from "./agent-wip.js";
import { USED_UP_LIKE } from "./account-used-up.js";
import { openTicketNaming, ownerFollowUp } from "./owner-follow-up.js";
import { faultFoldKey, idleSlotsStretchKey, idleSlotsStretchOwnerKey, openFault, type DetectedFault } from "./stuck-ledger-detectors.js";
import { NO_PLAN_REASON } from "./wake-reasons.js";

export const NOTHING_RUNNING_AFTER_MS = 15 * 60_000;
/** How long the CEO card has stood before the owner gets a notice. */
export const NOTHING_RUNNING_OWNER_AFTER_MS = 30 * 60_000;
const CLOCK_KEY = "idle_slots_since:";
/** BOS-3397: the word the CEO's card asks to be put in a ticket about the alert; an open ticket with it means the CEO has dealt with it. */
export const IDLE_SLOTS_CAUSE = "idle-slots-cause";


const hhmm = (d: Date) => `${d.toISOString().slice(11, 16)} UTC`;

export type WaitingTicket = { id: string; number: number | null; title: string; agent: string; agentId: string; why: string };
export type NothingRunningFacts = { workRuns: number; waiting: WaitingTicket[] };

/**
 * The facts the alert and its closer both judge: live non-chat runs in the company, and each Ready or In-progress
 * ticket of an unpaused agent with the reason it isn't running (the same predicates the sweeps use).
 */
export async function nothingRunningFacts(db: Db, companyId: string, now: Date): Promise<NothingRunningFacts> {
  const live = await db.select({ purpose: runs.purpose }).from(runs).where(and(eq(runs.companyId, companyId), isNull(runs.endedAt)));
  const workRuns = live.filter(isWorkingRun).length;
  const open = await db
    .select({ ticket: tickets, agent: agents.name })
    .from(tickets)
    .innerJoin(agents, eq(agents.id, tickets.assigneeAgentId))
    .where(and(eq(tickets.companyId, companyId), inArray(tickets.systemState, ["ready", "in_progress"]), eq(agents.paused, false), isNull(agents.retiredAt)))
    .orderBy(asc(tickets.createdAt));
  const waiting: WaitingTicket[] = [];
  const handReads = inHandReads(db);
  for (const { ticket: t, agent } of open) {
    // BOS-4284 / BOS-4468: a ticket Boss Man itself is holding in Ready (the BOS-1489 queue limit or the BOS-4466
    // work-in-hand limit) is not waiting for work: Boss Man starts it by itself when there is room.
    // Counting it here raised "no work run" cards the CEO could do nothing about (seen 13 Dec, BOS-4283).
    if (t.systemState === "ready" && (await queueStartHold(db, t))) continue;
    if (t.systemState === "ready" && !t.firstStartedAt && !t.mergedAt && (await inHandHold(db, t, handReads)).hold) continue;
    waiting.push({ id: t.id, number: t.number ?? null, title: t.title, agent, agentId: t.assigneeAgentId!, why: await whyNotRunning(db, t, now) });
  }
  return { workRuns, waiting };
}

/** Agents of the company with a wake held for a used-up account (BOS-3714), the company's share (DR-099) or a missing AI account (BOS-5187). */
async function accountHeldAgentIds(db: Db, companyId: string): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ agentId: wakes.agentId })
    .from(wakes)
    .where(
      and(
        eq(wakes.companyId, companyId),
        inArray(wakes.status, ["queued", "deferred"]),
        or(eq(wakes.statusReason, NO_PLAN_REASON), like(wakes.statusReason, USED_UP_LIKE), like(wakes.statusReason, SHARE_HELD_LIKE)),
      ),
    );
  return new Set(rows.map((r) => r.agentId));
}

async function whyNotRunning(db: Db, t: typeof tickets.$inferSelect, now: Date): Promise<string> {
  if (await ticketIsBlocked(db, t.id)) return "blocked on an unfinished ticket, card or engagement";
  if (t.planFirst && !t.planApprovedAt) return "its plan is not approved yet";
  const [wake] = await db
    .select({ status: wakes.status, notBefore: wakes.notBefore, why: wakes.statusReason, reason: wakes.reason })
    .from(wakes)
    .where(and(eq(wakes.agentId, t.assigneeAgentId!), inArray(wakes.status, ["queued", "deferred"])))
    .orderBy(asc(wakes.createdAt))
    .limit(1);
  if (wake?.status === "deferred") {
    const until = wake.notBefore && wake.notBefore.getTime() > now.getTime() ? `deferred until ${hhmm(wake.notBefore)}` : "deferred and due now";
    return `wake ${until}${wake.why ? ` (${wake.why})` : ` (${wake.reason})`}`;
  }
  if (wake?.status === "queued") return `wake queued (${wake.why ?? wake.reason}), not started yet`;
  if (t.monitorAt && t.monitorAt.getTime() > now.getTime()) return `check booked for ${hhmm(t.monitorAt)}`;
  const [last] = await db.select({ outcome: runs.outcome, endedAt: runs.endedAt }).from(runs).where(eq(runs.ticketId, t.id)).orderBy(desc(runs.startedAt)).limit(1);
  if (last?.endedAt && last.outcome?.startsWith("error")) return `last run errored at ${hhmm(last.endedAt)} (${last.outcome.slice(0, 120)})`;
  return "no wake queued and nothing booked: not started";
}

/** True while the alert's condition holds. */
export const nothingRunningHolds = (f: NothingRunningFacts) => f.workRuns === 0 && f.waiting.length > 0;

/** For the closer: why the condition is over, or null while it still holds. */
export async function idleSlotsGoneReason(db: Db, companyId: string, now: Date = new Date()): Promise<string | null> {
  const f = await nothingRunningFacts(db, companyId, now);
  if (nothingRunningHolds(f)) return null;
  return f.workRuns > 0 ? `${f.workRuns} work run${f.workRuns === 1 ? " is" : "s are"} running again` : "no Ready or In-progress ticket of an active agent is waiting";
}

export function idleSlotsSweep(
  db: Db,
  opts: {
    /** BOS-3345: raises the card through the stuck-work ledger (stuck-ledger.ts raiseDetected), one key per stretch. */
    fault: (input: DetectedFault) => Promise<unknown>;
    /** Why new runs are held right now (an update hold), or null. BOS-3714: while it holds, no card (the update has its own fault). */
    holdReason?: () => Promise<string | null>;
    now: () => Date;
  },
) {
  return {
    /** One pass: at most one CEO card per company, and later one owner notice. Returns how many it raised. */
    run: async (): Promise<{ raised: number }> => {
      const t = opts.now();
      const cos = await db.select({ id: companies.id, prefix: companies.ticketPrefix }).from(companies).where(eq(companies.paused, false));
      const holding: string[] = [];
      let raised = 0;
      for (const c of cos) {
        const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, c.id), eq(agents.role, "ceo"), eq(agents.paused, false), isNull(agents.retiredAt)));
        if (!ceo) continue;
        const facts = await nothingRunningFacts(db, c.id, t);
        if (!nothingRunningHolds(facts)) continue;
        // BOS-3714: nothing runs for a cause Boss Man already names elsewhere, so no card, and the quarter hour starts afresh
        // once the cause is over. An update hold stops every run on purpose (its own fault comes if it outlives its end,
        // stuck-ledger.ts update-wait-overdue); on 2-5 Dec nearly every update's drain raised this card, 83 in all. Agents
        // whose account is used up wait for its reset, which the used-up alert (BOS-3701) names, and those their company's share
        // holds (DR-099) start by themselves, as each ticket says. A ticket of any other agent still counts.
        const hold = (await opts.holdReason?.().catch(() => null)) ?? null;
        if (hold) continue;
        const accountHeld = await accountHeldAgentIds(db, c.id);
        if (facts.waiting.every((w) => accountHeld.has(w.agentId))) continue;
        holding.push(c.id);
        const key = `${CLOCK_KEY}${c.id}`;
        const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key));
        const sinceAt = (row?.value as { since?: string } | undefined)?.since ?? "";
        const since = Date.parse(sinceAt);
        if (!Number.isFinite(since)) {
          await db.insert(settings).values({ key, value: { since: t.toISOString() } }).onConflictDoUpdate({ target: settings.key, set: { value: { since: t.toISOString() } } });
          continue;
        }
        const waited = t.getTime() - since;
        if (waited < NOTHING_RUNNING_AFTER_MS) continue;
        const mins = Math.round(waited / 60_000);
        const lines = facts.waiting.slice(0, 12).map((w) => `- ${w.number != null ? `${ticketRef(c.prefix, w.number) ?? w.id} ` : ""}"${w.title}" (${w.agent}): ${w.why}`);
        const body = [
          `No work run has been going for ${mins} minutes, and ${facts.waiting.length} Ready or In-progress ticket${facts.waiting.length === 1 ? " waits" : "s wait"}.`,
          ...lines,
          facts.waiting.length > lines.length ? `...and ${facts.waiting.length - lines.length} more.` : "",
        ].filter(Boolean);
        // The CEO card first.
        // BOS-3345: one fault key per stretch (the stretch starts when its clock does), one for the CEO's card and one for the
        // owner's notice. A card open under the key stops repeats; the ledger folds a second find into it all the same.
        const ceoKey = idleSlotsStretchKey(c.id, sinceAt);
        const ceoCard = await openFault(db, c.id, ceoKey);
        if (!ceoCard) {
          await opts.fault({
            companyId: c.id,
            kind: "idle-slots",
            key: ceoKey,
            ticketId: null,
            evidence: [...body, `Wake the agent that should carry on, fix what holds it, or move the ticket. If it needs a ticket, put the exact word ${IDLE_SLOTS_CAUSE} in its title or body, so the owner is not also told. This closes by itself once a work run starts.`].join("\n"),
            why: "nothing running while work waits is the CEO's to settle first",
            clearWhen: { kind: "idleSlotsGone", companyId: c.id },
          });
          raised++;
          continue;
        }
        // BOS-3397: still true 30 minutes after the CEO's card, with that card still open and no ticket naming the cause:
        // one info notice on the owner's queue. It shows what is happening now, and closes when the card is answered or a ticket opens.
        // The notice is a ledger fault card (BOS-3345): its fold key is the one the open card is found by, and the raise goes through `fault`.
        const ownerFaultKey = idleSlotsStretchOwnerKey(c.id, sinceAt);
        const followUp = ownerFollowUp(db, {
          now: opts.now,
          raise: (input) =>
            opts.fault({
              companyId: c.id,
              kind: "idle-slots",
              key: ownerFaultKey,
              ticketId: null,
              evidence: String(input.question),
              why: String(input.why),
              toOwner: true,
              clearWhen: input.clearWhen as ClearWhen[],
            }),
        });
        const owner = await followUp({
          companyId: c.id,
          ceoCard: { id: ceoCard.id, status: "open", createdAt: ceoCard.createdAt, answer: null },
          afterMs: NOTHING_RUNNING_OWNER_AFTER_MS,
          ownerKey: faultFoldKey(c.id, ownerFaultKey),
          ticket: await openTicketNaming(db, IDLE_SLOTS_CAUSE, c.id),
          question: (handling) =>
            [
              `No work run has been going since ${hhmm(new Date(since))}, and ${facts.waiting.length} Ready or In-progress ticket${facts.waiting.length === 1 ? " waits" : "s wait"}.`,
              ...lines,
              facts.waiting.length > lines.length ? `...and ${facts.waiting.length - lines.length} more.` : "",
              `The CEO's card has been open for over 30 minutes. ${handling} Nothing for you to do unless you want to look: this closes by itself once a work run starts, the CEO answers the card, or a ticket for it is opened.`,
            ]
              .filter(Boolean)
              .join("\n"),
          alert: { kind: "idle_slots_owner", why: "still nothing running after the CEO was told, so the owner should know", clearWhen: [{ kind: "idleSlotsGone", companyId: c.id }] },
        });
        if (owner === "raised") raised++;
      }
      // The condition ended (or never held) everywhere else: its clock starts afresh next time.
      await db.delete(settings).where(and(like(settings.key, `${CLOCK_KEY}%`), holding.length ? notInArray(settings.key, holding.map((id) => `${CLOCK_KEY}${id}`)) : undefined));
      return { raised };
    },
  };
}
