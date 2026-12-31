// The alert ladder (BOS-64). Boss Man's own alerts (a wake chain that looks like a loop, a review
// that keeps bouncing, two agents nudging each other) go to the Scrum Master first, then the CEO,
// and reach the owner only when neither can settle them.
//
// An alert is one decision row that climbs, so the owner's queue, the CEO's decisions tool and
// every answer hook keep working unchanged: tier "ceo" with forAgentId = the Scrum Master on the
// first rung, tier "ceo" on the second, tier "owner" on the last. context.ladder says where it is
// and keeps every hop. The owner is only notified once it reaches them (notifications.ts).
//
// A rung is skipped, and the alert falls through, when its agent is missing or paused, is one of
// the agents the alert is about (it may be the one looping), is over its hourly cap, or its wake
// is dropped; when the company is paused it goes straight to the owner. A card whose kind stops at
// the CEO does not fall through, though (DR-017 A, BOS-469): when the CEO can't take it, for any
// reason, it parks on the CEO's rung with its clock stopped and is offered again when the reason
// is gone. Only a kind allowed to reach the owner goes past the CEO.
import { and, asc, eq, gt, gte, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { actsNext, cleanRecommendedWhy, readWatchdogSettings, sinceHours, splitOwnerSteps, untrusted } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, decisions, runs, watchdogActions } from "../db/schema.js";
import { record } from "./activity.js";
import type { ClearWhen } from "./alert-clearing.js";
import { releaseAnsweredKey, type Repeat } from "./card-keys.js";
import { adviceOf, CANCEL_RUN, checkAsk } from "./decisions.js";
import { projectNames } from "./go-live-wait.js";
import { openWorkflowReds } from "./ci-red-cards.js";
import type { LintOverrideInput } from "./lint-override.js";
import type { HostFacts } from "./steps.js";
import type { Addon, AddonFacts } from "./addons.js";
import { mergeContext } from "./decision-context.js";
import { type AlertCause, type AlertKind, type AlertRung, faultWakeReason, HOST_WARNING_REASON, isAlertKind, isFaultLadder, kindCeiling, kindRow, kindStart, NOT_A_FAULT, UPDATE_FAULT_REASON } from "./alert-kinds.js";
import type { CeoStartCause } from "./ceo-start-cause.js";
import { ALERT_REASON, SCRUM_MASTER_DUTY, WATCHDOG_REWAKE_REASON, WatchdogError, watchdogPausedUntil, type watchdogService } from "./watchdog.js";
import { isStraightToOwner } from "./work-kind-settings.js";

/** The most a card waits with the CEO, counted from when it was raised, whether or not a CEO run has started (BOS-180). */
export const CEO_OUTER_CAP_MINUTES = 20;

export type Rung = AlertRung;
// DR-085 (BOS-3245): "fixer" sits below the Scrum Master. Only fault cards (kind fault/fault_owner) use it, and they skip the
// Scrum Master's rung: the rule already names who fixes it, and the next step up is the CEO (design 3.3).
const RUNGS: Rung[] = ["fixer", "scrum_master", "ceo", "owner"];
const RANK: Record<Rung, number> = { fixer: 0, scrum_master: 1, ceo: 2, owner: 3 };
// BOS-3447: who holds a rung is actsNext's answer (packages/shared/src/acts-next.ts), here without a name: the card's own
// forAgentId is not at hand where a hop or a refusal names a rung. The guard (acts-next-guard.test.ts) refuses another writer.
const LABEL = Object.fromEntries(RUNGS.map((r) => [r, actsNext({ open: true, rung: r }, new Date(0)).label])) as Record<Rung, string>;
export const GOT_IT = "Got it";
/** A skip that only happens because the watchdog is rehearsing (BOS-166). */
const RECORD_SKIP = /record-only/i;
/** A run end that says the account couldn't run it (DR-015 A): a usage limit, an auth error, identity verification. */
export const USAGE_OR_AUTH_OUTCOME = /error:.*(usage limit|rate limit|weekly limit|5-hour limit|five-hour limit|quota|limit reached|authentication|unauthori[sz]ed|forbidden|identity verification|invalid api key|credit balance)/i;

export type Ladder = {
  rung: Rung;
  /** When it reached this rung; the timeout counts from here. */
  since: string;
  /** Overrides the company's alert time, e.g. a permission or plan request, which must reach the owner before the runner gives up (BOS-111, BOS-119). */
  minutes?: number;
  ticketId: string | null;
  /** Agents the alert is about: a rung they hold is skipped. */
  about: string[];
  /** A duty alert (a stalled run): the Scrum Master takes it even when the watchdog is switched off (BOS-119). */
  duty?: boolean;
  /** The wake that was dropped, which the Scrum Master may start again with a fresh chain. */
  rewake?: { agentId: string; ticketId: string | null; reason: string } | null;
  /** The alert's kind (DR-017 A): the table row that sets its top rung, its cause key and its closer. */
  kind?: AlertKind;
  /** The highest rung the card may reach; it never moves above this. */
  topRung?: Rung;
  /** The cause key: raises with the same key fold into one card (DR-017 B). */
  groupBy?: string | null;
  /** Why the CEO isn't holding it right now (DR-017 A, BOS-469 point 7); the clock is stopped while set. */
  parked?: string | null;
  /** DR-085: the agent the fault's rule names to fix it; holds the "fixer" rung. */
  fixerAgentId?: string | null;
  /** BOS-3677: what closes the fault, in the rule's own words ("the verdict is given"); the fixer's wake quotes it. */
  closesWhen?: string;
  /** BOS-3677: the fault can only close some time after the fixer's part is done, so the end of their run does not move it on. */
  settlesLater?: true;
  /** DR-085: the wake that delivered the card to its current rung, which the ledger checks for a receipt. */
  delivery?: { wakeId: string; rung: Rung; at: string; /** Set when the receipt failed on a rung it can't climb from. */ failed?: string } | null;
  /** DR-085: the time the holder said its plan is done by (the `fault` tool); it is the rung's new deadline. */
  planBy?: string;
  /** BOS-3447: the rung the plan was made on; actsNext shows a plan only while the card is still on that rung. */
  planRung?: Rung;
  hops: Array<{ to: Rung; at: string; why: string }>;
};

export type AlertInput = {
  companyId: string;
  question: string;
  ticketId?: string | null;
  about?: Array<string | null | undefined>;
  /** The lowest rung allowed to settle it: "ceo" when the fix is beyond the Scrum Master (stopping work, a review outcome, host access). */
  from?: Rung;
  /** Why it starts on that rung, said on the card's ladder (e.g. "the CEO is the target"). */
  why?: string;
  /** The kind of alert (DR-017 A). Every raise names one; a raise without one is checked by alert-kinds.test.ts. */
  kind?: AlertKind;
  /** The account, run or agents the alert is about, for its cause key and closer (DR-017 B, DR-016). */
  cause?: AlertCause;
  /** The decisions-table kind ("question", "approval", "stalled_run"); defaults to a plain question. */
  cardKind?: "question" | "approval" | "stalled_run";
  rewake?: Ladder["rewake"];
  /** A duty alert goes to the Scrum Master even while the watchdog is off. */
  duty?: boolean;
  raisedByAgentId?: string | null;
  /** Defaults to a plain "Got it" question; the review loop and the stall sweep bring their own context. */
  options?: string[];
  recommended?: string;
  /** BOS-3855: one-line reason for the recommended answer, shown as "Why: …" under it. */
  recommendedWhy?: string;
  context?: Record<string, unknown>;
  dedupeKey?: string;
  /** BOS-4788: how soon after its answer the same key may raise again (default a day, or the kind's own). "once": never. */
  repeat?: Repeat;
  /**
   * When the card's cause is gone, in a form the server can check (DR-016, BOS-470). The closer
   * (alert-clearing.ts) closes the card on any tier, the owner's included, with the reason. A raise
   * without one is filled in from the dedupe key where that names the cause exactly (stalled run,
   * start failure, runner-offline, self/chain/ticketless loop, usage limit); anything else stays as
   * it was rather than guessing.
   */
  clearWhen?: ClearWhen[];
  /** DR-085: a fault card's fixer (the "fixer" rung) and its act-by minutes (the rung's time limit instead of the company's). */
  fixerAgentId?: string | null;
  minutes?: number;
  /** BOS-3677: what closes the fault, in words that follow "It closes by itself when". */
  closesWhen?: string;
  /** BOS-3677: ExpectRule.settlesLater, which changes what the fixer's wake says about the end of the run. */
  settlesLater?: true;
};

/** The first part of a raise's cause key, e.g. "start-fail" from "start-fail:<agent>:<wake>". */
const keyPrefix = (key: string | undefined) => (key ?? "").split(":")[0] ?? "";

/**
 * BOS-5088: the failure cards that stop at the CEO. When one would park with a CEO that can't run for a
 * cause only the owner can fix, the owner gets one card saying what is wrong and the next step.
 */
const CEO_FAILURE_KINDS: ReadonlySet<AlertKind> = new Set(["could_not_start", "no_serving_source", "repeated_failure"]);

type Notify = (agentId: string, input: { ticketId?: string | null; reason: string; note?: string | null; priority?: number; replyLane?: boolean }) => Promise<{ id: string | null; status: string; statusReason?: string | null }>;

/**
 * The condition for a raise that didn't give one, where its cause key says exactly what would
 * clear it (DR-017's alert kinds table). Anything else gets none: a condition that is true too
 * early would hide a live problem, so nothing is guessed from the question's words or a timeout.
 */
async function inferClearWhen(input: AlertInput): Promise<ClearWhen[]> {
  const key = input.dedupeKey;
  if (!key) return [];
  const parts = key.split(":");
  switch (keyPrefix(key)) {
    case "stalled":
      return parts[1] ? [{ kind: "runActive", runId: parts[1] }] : [];
    case "start-fail": {
      if (!parts[1] || !parts[2]) return [];
      // The card names the runner-offline case in its question (flagFailedStart only raises it for "runner offline").
      // The key is "start-fail:<agentId>:<wakeId>"; a wake id has no colons, so the rest is the wake.
      if (!/runner offline/i.test(input.question)) return [];
      return [{ kind: "runnerConnected", companyId: input.companyId, wakeId: parts.slice(2).join(":") }];
    }
    case "alert": {
      // The agent is in both the key and `about`; the key is the one this card was built from.
      const agentId = parts[2];
      const what = parts[1];
      return agentId && (what === "self" || what === "chain" || what === "ticketless") ? [{ kind: "agentRanOk", agentId }] : [];
    }
    case "limit":
      return parts[1] ? [{ kind: "limitReset", fundingSourceId: parts[1] }] : [];
    default:
      return [];
  }
}

export function alertLadder(
  db: Db,
  deps: {
    notify: Notify;
    answer: (decisionId: string, answer: string, extra?: { settledBy?: { agentId: string }; note?: string }) => Promise<unknown>;
    watchdog: ReturnType<typeof watchdogService>;
    /** Passes the Scrum Master's nudge to a colleague; used on stalled-run alerts. */
    nudge?: (input: { runId: string; fromAgentId: string; to: string; ticketId?: string | null; why: string }) => Promise<{ ok: true; delivered: string } | { ok: false; error: string }>;
    /**
     * Whether the CEO could run right now (DR-015 A, BOS-469 point 1): an account with room and no
     * usage/auth error standing in the way. A card that stops at the CEO waits while this says no.
     * Left out, the CEO is taken to be able to run.
     */
    ceoCanRun?: (companyId: string) => Promise<boolean>;
    /**
     * BOS-5088: what stops the CEO starting that only the owner can fix (the shared "can this start"
     * answer's owner-action causes), or null when nothing qualifies. A cause still being retried is
     * not the owner's. Absent: the failure card parks with the CEO as before.
     */
    ceoStartCause?: (companyId: string) => Promise<CeoStartCause | null>;
    /** The one closer for Boss Man's own cards (DR-016, BOS-469 point 2): closes a card whose cause is gone, on any tier. */
    clearExpired?: () => Promise<number>;
    /** The host facts Boss Man recorded (BOS-427), for R6 on a CEO escalation with owner steps. Absent: only the host/account check runs. */
    hosts?: () => Promise<HostFacts[]>;
    /** The name the host deployer reports for the server itself (BOS-774), for the card lint's R6: a CEO escalation
     * that names another host is refused. Absent: only the name the facts carry stands in. */
    serverHost?: () => Promise<string | null>;
    /** Add-on facts for the card lint's R9 (DR-023). Absent: R9 is not checked. */
    addons?: () => Promise<AddonFacts>;
    now?: () => Date;
  },
) {
  const now = deps.now ?? (() => new Date());

  async function log(companyId: string, row: { kind: "alert_hop" | "alert_resolved"; ticketId: string | null; actorAgentId?: string | null; targetAgentId?: string | null; decisionId: string; reason: string; summary: string }) {
    await db.insert(watchdogActions).values({ companyId, kind: row.kind, ticketId: row.ticketId, actorAgentId: row.actorAgentId ?? null, targetAgentId: row.targetAgentId ?? null, reason: row.reason.slice(0, 500), after: { decisionId: row.decisionId }, createdAt: now() });
    await record(db, { companyId, agentId: row.actorAgentId ?? null, ticketId: row.ticketId, kind: "watchdog", summary: row.summary, at: now() });
  }

  /** A rehearsal entry (BOS-166): what the ladder would have done. It reached nobody, so the caps never count it. */
  async function recordRehearsal(companyId: string, row: { kind: "record_alert_skip"; ticketId: string | null; decisionId: string; reason: string; summary: string }) {
    await db.insert(watchdogActions).values({ companyId, kind: row.kind, ticketId: row.ticketId, reason: row.reason.slice(0, 500), after: { decisionId: row.decisionId, recorded: true }, createdAt: now() });
    await record(db, { companyId, agentId: null, ticketId: row.ticketId, kind: "watchdog", summary: row.summary, at: now() });
  }

  /**
   * When a card on its rung is due to move up. The Scrum Master's rung counts from the hop. The CEO's
   * minutes count from when a CEO run that can see the card starts (one that began after it was
   * raised), not from the raise: the CEO may be queued behind other runs. Outer cap: CEO_OUTER_CAP_MINUTES
   * from the raise, so a card nobody picks up still reaches the owner (BOS-180).
   */
  async function dueAt(companyId: string, ladder: Ladder, minutes: number): Promise<number> {
    const raised = new Date(ladder.since).getTime();
    // A CEO-ceiling card that is parked, or whose time is up but cannot go higher, never falls through
    // to the owner (DR-017 A, DR-015): its clock stops where it is.
    if (ladder.rung === "ceo" && (ladder.parked || !canClimb(ladder))) return Infinity;
    if (ladder.rung !== "ceo") return raised + minutes * 60_000;
    const cap = raised + Math.max(minutes, CEO_OUTER_CAP_MINUTES) * 60_000;
    const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
    if (!ceo) return raised + minutes * 60_000;
    // A CEO run that failed to start, or ended on a usage/auth error, doesn't start the clock (DR-015 A).
    // Only a run that began, and didn't end that way, can have the card steered into it.
    const [run] = await db
      .select({ startedAt: runs.startedAt, endedAt: runs.endedAt, outcome: runs.outcome })
      .from(runs)
      .where(and(eq(runs.agentId, ceo.id), gte(runs.startedAt, new Date(raised)), or(isNull(runs.purpose), ne(runs.purpose, "chat"))))
      .orderBy(asc(runs.startedAt))
      .limit(1);
    // A ticketless CEO run already live at the raise gets the card steered in, so the clock starts at the raise.
    const [live] = await db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.agentId, ceo.id), isNull(runs.ticketId), lt(runs.startedAt, new Date(raised)), or(isNull(runs.endedAt), gte(runs.endedAt, new Date(raised))), or(isNull(runs.purpose), ne(runs.purpose, "chat"))))
      .limit(1);
    const start = live ? raised : run && !USAGE_OR_AUTH_OUTCOME.test(run.outcome ?? "") ? run.startedAt.getTime() : undefined;
    return start === undefined ? cap : Math.min(cap, start + minutes * 60_000);
  }

  /** Whether a card may move above the rung it is on now: never above its kind's highest rung. */
  function canClimb(ladder: Ladder): boolean {
    const top = ladder.topRung ?? "owner";
    return RANK[top] > RANK[ladder.rung];
  }

  /** Why the CEO can't take a card right now, or null when the CEO rung can. */
  async function ceoBlocked(companyId: string): Promise<string | null> {
    if (!deps.ceoCanRun) return null;
    return (await deps.ceoCanRun(companyId)) ? null : "the CEO can't run right now (usage or auth)";
  }

  /** Who holds this rung now, or why nobody can. */
  async function holder(companyId: string, rung: Exclude<Rung, "owner">, about: string[], duty = false, fixerAgentId?: string | null): Promise<{ agent: typeof agents.$inferSelect } | { skip: string }> {
    const [c] = await db.select().from(companies).where(eq(companies.id, companyId));
    if (!c || c.paused) return { skip: "the company is paused" };
    if (rung === "fixer") {
      // DR-085: the rule's named agent, if it can act. No cap of its own: the ledger caps new fault cards per company.
      if (!fixerAgentId) return { skip: "the rule names no agent to fix it" };
      const [a] = await db.select().from(agents).where(and(eq(agents.id, fixerAgentId), eq(agents.companyId, companyId)));
      if (!a || a.retiredAt) return { skip: "the agent named to fix it is gone" };
      if (a.paused) return { skip: `${a.name} is paused` };
      if (about.includes(a.id)) return { skip: `the alert is about ${a.name}` };
      return { agent: a };
    }
    if (rung === "scrum_master") {
      const s = readWatchdogSettings(c.watchdog);
      // Record only (BOS-166): the Scrum Master can't act in this mode, so an alert waiting here would
      // sit forever. Treat it like "watchdog off" and let the alert climb to the CEO and then the owner.
      if (s.recordOnly) return { skip: "the watchdog is in record-only mode" };
      // A stalled run is the Scrum Master's duty whether or not the watchdog is switched on (BOS-119).
      if ((!s.enabled || watchdogPausedUntil(c, now())) && !duty) return { skip: "the watchdog is off" };
      const [sm] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.duty, SCRUM_MASTER_DUTY), isNull(agents.retiredAt)));
      if (!sm) return { skip: "there is no Scrum Master" };
      if (sm.paused) return { skip: "the Scrum Master is paused" };
      if (about.includes(sm.id)) return { skip: "the alert is about the Scrum Master" };
      // Alert wakes share the sweep's hourly run cap; past it the CEO takes them rather than the watchdog tripping.
      const [n] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(watchdogActions)
        .where(and(eq(watchdogActions.companyId, companyId), inArray(watchdogActions.kind, ["sweep_wake", "alert_hop"]), eq(watchdogActions.targetAgentId, sm.id), gt(watchdogActions.createdAt, sinceHours(now()))));
      if ((n?.n ?? 0) >= s.maxSmRunsPerHour) return { skip: "the Scrum Master is at its hourly limit" };
      return { agent: sm };
    }
    // The CEO's account test (DR-015 A): while the CEO can't run, a card waiting on it would only time out.
    const cannotRun = await ceoBlocked(companyId);
    if (cannotRun) return { skip: cannotRun };
    const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
    if (!ceo) return { skip: "there is no CEO" };
    if (ceo.paused) return { skip: "the CEO is paused" };
    if (about.includes(ceo.id)) return { skip: "the alert is about the CEO" };
    // Each hop starts a CEO run, so a loop raising alerts on many tickets could feed itself; past the cap the
    // CEO is skipped, and place() then holds a CEO-ceiling card with it (or passes an owner kind on).
    const [n] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(watchdogActions)
      .where(and(eq(watchdogActions.companyId, companyId), eq(watchdogActions.kind, "alert_hop"), eq(watchdogActions.targetAgentId, ceo.id), gt(watchdogActions.createdAt, sinceHours(now()))));
    if ((n?.n ?? 0) >= readWatchdogSettings(c.watchdog).maxCeoAlertsPerHour) return { skip: "the CEO has had its hourly limit of alerts" };
    return { agent: ceo };
  }

  function note(rung: Exclude<Rung, "owner">, d: { id: string; question: string; context: unknown }, ladder: Ladder, minutes: number) {
    const last = ladder.hops.at(-1);
    if (rung === "fixer") {
      // DR-085: the fixer is a worker; it acts on the cause. BOS-3677: a run of its own closes only some kinds, so the note says
      // what closes this one (the rule's closesWhen) and what happens when the run ends without it.
      const found = [`Boss Man's stuck-work check found something for you to fix (fault ${d.id}).`, untrusted("Boss Man alert", d.question)];
      if (ladder.settlesLater) {
        const limit = ladder.minutes ?? minutes;
        return [
          ...found,
          `It closes by itself when ${ladder.closesWhen ?? "its cause is gone"}. That can come some time after your part is done, so do your part now; the fault may still be open when your run ends.`,
          `If it is still open in ${limit} minutes, it goes to ${LABEL.ceo}. If it needs longer than that, file a plan with the fault tool (action plan: what you will do and by when, at most 24 hours ahead).`,
        ].join("\n");
      }
      return [
        ...found,
        `It closes by itself when ${ladder.closesWhen ?? "its cause is gone"}. Get that done in this run${ladder.ticketId ? " and carry on with the ticket's work" : ""}.`,
        "If it can't be done now, file a plan with the fault tool (action plan: what you will do and by when, at most 24 hours ahead).",
        `If your run ends with the fault still open and no plan filed, it goes to ${LABEL.ceo} at once with your last reply. It also goes there if nothing changes within ${ladder.minutes ?? minutes} minutes.`,
      ].join("\n");
    }
    if (rung === "ceo" && isFaultLadder(ladder)) {
      const tried = (d.context as { triedFirst?: unknown } | null)?.triedFirst;
      return [
        `A stuck-work fault Boss Man found is with you (decision ${d.id})${last?.why ? `: ${last.why}` : ""}.`,
        untrusted("Boss Man alert", d.question),
        ...(typeof tried === "string" ? ["What was tried first:", untrusted("agent reply", tried)] : []),
        `Get it moving (reassign, start or park the work), then answer it with the decisions tool (action answer): "${GOT_IT}", or "${NOT_A_FAULT}" if nothing was stuck. It also closes by itself once its cause is gone.`,
      ].join("\n");
    }
    const head = rung === "scrum_master" ? `Boss Man raised an alert and it's yours to settle first (alert ${d.id}).` : `An alert Boss Man raised is with you (decision ${d.id})${last?.why ? `: ${last.why}` : ""}.`;
    const how =
      rung === "scrum_master"
        ? [
            "If you can fix it with your watchdog actions, do, then call the watchdog tool with action resolve_alert (alertId, reason)" +
              (ladder.rewake ? `; add rewake: true to wake the agent again with a fresh chain once you've checked it isn't really looping` : "") +
              ".",
            "If it needs more than your actions allow (stopping work, changing a review outcome, a secret or host access), call pass_alert (alertId, reason) and it goes to the CEO.",
          ]
        : [
            "Settle it if you can, then answer it with the decisions tool (action answer).",
            "If only the owner can settle it (a secret, host access, sign-off, an owner-only choice), use the decisions tool's action escalate (id, triedFirst: what you and the team tried, steps: what the owner must do).",
          ];
    return [head, untrusted("Boss Man alert", d.question), ...how, `If nothing happens within ${minutes} minutes it moves up to ${rung === "scrum_master" ? LABEL.ceo : LABEL.owner}.`].join("\n");
  }

  /**
   * The CEO's wake for a card that is not a fault. Every such card shares one ticketless "decision" wake (BOS-180), except
   * a host warning (BOS-3369): its own reply-lane reason, which passes update holds and is never steered into a busy run,
   * so the CEO gets a run for it even while an update's swap holds other work (the cause of both 2 Dec warnings).
   */
  function ceoWake(ladder: Ladder, text: string) {
    return ladder.kind === "host_warning"
      ? { ticketId: null, reason: HOST_WARNING_REASON, priority: 4, note: text }
      : { ticketId: null, reason: "decision", priority: 3, replyLane: true, note: text };
  }

  /**
   * BOS-5039: which "Straight to me" switch governs the CEO rung of this alert card, or null when the card belongs to
   * stuck-work watch (normal faults, which follow the Scrum Master switch instead).
   */
  function ceoRungWorkKind(ladder: Pick<Ladder, "kind">, context: unknown): "update_alerts" | "manager_cards" | null {
    if (ladder.kind === "host_warning") return "update_alerts";
    if (isFaultLadder(ladder)) return faultWakeReason(context) === UPDATE_FAULT_REASON ? "update_alerts" : null;
    return "manager_cards";
  }

  /**
   * Puts the alert on the first rung from `start` that can take it, waking that agent, and logs
   * each hop (and each rung skipped) on the ticket. Returns the rung it landed on, or null when
   * the alert was answered meanwhile (each update only touches an open row, so nobody is woken for it).
   */
  async function place(d: typeof decisions.$inferSelect, ladder: Ladder, start: Rung, why: string, extra: Record<string, unknown> = {}): Promise<Rung | null> {
    const [c] = await db.select({ watchdog: companies.watchdog }).from(companies).where(eq(companies.id, d.companyId));
    const minutes = readWatchdogSettings(c?.watchdog).alertMinutes;
    let reason = why;
    const fault = isFaultLadder(ladder);
    const failure = !!ladder.kind && CEO_FAILURE_KINDS.has(ladder.kind);
    // BOS-5039: when this alert's kind is set to "Straight to me", the CEO rung is skipped and any CEO-only ceiling is
    // lifted to the owner so the card never parks with nobody.
    const straightKind = ceoRungWorkKind(ladder, d.context);
    const straightToOwner = straightKind ? await isStraightToOwner(db, d.companyId, straightKind) : false;
    const effectiveLadder: Ladder = straightToOwner && ladder.topRung !== "owner" ? { ...ladder, topRung: "owner" } : ladder;
    // BOS-5088: asked once per placement, only for the failure cards.
    let cause: CeoStartCause | null | undefined;
    const causeFor = async () => {
      if (cause === undefined) cause = failure && deps.ceoStartCause ? await deps.ceoStartCause(d.companyId) : null;
      return cause;
    };
    for (const rung of RUNGS.slice(RUNGS.indexOf(start))) {
      // DR-085: only a fault card has a fixer, and a fault card goes from its fixer straight to the CEO.
      if (rung === "fixer" && !fault) continue;
      if (rung === "scrum_master" && fault) continue;
      const hop = (to: Rung, w: string): Ladder => ({ ...effectiveLadder, rung: to, since: now().toISOString(), parked: null, ...(fault ? { delivery: null } : {}), hops: [...effectiveLadder.hops, { to, at: now().toISOString(), why: w }] });
      // A card whose kind stops at the CEO never passes it (DR-017 A, BOS-469 point 7): when the CEO can't
      // take it, for any reason, it parks on the CEO rung with its clock stopped rather than going to the
      // owner. It is offered to the CEO again each sweep once the reason has gone.
      if (rung === "owner" && effectiveLadder.topRung !== "owner" && effectiveLadder.topRung !== undefined) {
        const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, d.companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
        const next: Ladder = { ...effectiveLadder, rung: "ceo", parked: reason, topRung: effectiveLadder.topRung, hops: [...effectiveLadder.hops, { to: "ceo", at: now().toISOString(), why: reason }] };
        const held = await db
          .update(decisions)
          .set({ tier: "ceo", forAgentId: null, context: mergeContext({ ...extra, ladder: next }) })
          .where(and(eq(decisions.id, d.id), eq(decisions.status, "open")))
          .returning({ id: decisions.id });
        if (!held.length) return null;
        await log(d.companyId, { kind: "alert_hop", ticketId: effectiveLadder.ticketId, targetAgentId: ceo?.id ?? null, decisionId: d.id, reason, summary: `Held with the CEO: ${reason}` });
        await openOwnerCardForCeoBlock(d, effectiveLadder, await causeFor());
        return "ceo";
      }
      if (rung === "owner") {
        const next = hop("owner", reason);
        const tried = (extra.triedFirst as string | undefined) ?? (effectiveLadder.hops.length ? `Boss Man tried the team first: ${effectiveLadder.hops.map((h) => `${LABEL[h.to]} (${h.why})`).join(", then ")}. Neither could settle it.` : undefined);
        // The card carries the CEO's advice down to the owner (BOS-233): what it's needed for and what a
        // Deny stops. When the handover ran out the card says so, so the owner knows why the advice may lag.
        const handoverRanOut = !!extra.handoverRanOut;
        const moved = await db
          .update(decisions)
          .set({ tier: "owner", forAgentId: null, context: mergeContext({ ...extra, ...(tried ? { triedFirst: tried } : {}), ...(handoverRanOut ? { handoverRanOut: { at: now().toISOString() } } : {}), ladder: next }) })
          .where(and(eq(decisions.id, d.id), eq(decisions.status, "open")))
          .returning({ id: decisions.id });
        if (!moved.length) return null;
        await log(d.companyId, { kind: "alert_hop", ticketId: effectiveLadder.ticketId, decisionId: d.id, reason, summary: `Alert sent to the owner: ${reason}` });
        return "owner";
      }
      // BOS-5039: skip the CEO rung when the owner chose "Straight to me"; topRung is already lifted to "owner" above.
      if (rung === "ceo" && straightToOwner) {
        reason = `${LABEL[rung]} was skipped: set to “Straight to me”`;
        continue;
      }
      // BOS-5088: for a failure card, a CEO stopped by a cause only the owner can fix cannot take it either.
      if (rung === "ceo" && failure) {
        const blocked = await causeFor();
        if (blocked) {
          reason = `${LABEL[rung]} was skipped: the CEO can't start right now (${blocked.code})`;
          continue;
        }
      }
      const h = await holder(d.companyId, rung, ladder.about, ladder.duty, ladder.fixerAgentId);
      if ("skip" in h) {
        reason = `${LABEL[rung]} was skipped: ${h.skip}`;
        // Record only (BOS-166): the rehearsal would have passed it up, so write that down, but nothing is sent.
        if (RECORD_SKIP.test(h.skip)) await recordRehearsal(d.companyId, { kind: "record_alert_skip", ticketId: ladder.ticketId, decisionId: d.id, reason, summary: `Record only: would have passed Boss Man's alert past ${LABEL[rung]} and up the ladder (${h.skip}). Nothing was sent.` });
        continue;
      }
      const next = hop(rung, reason);
      const moved = await db
        .update(decisions)
        .set({ tier: "ceo", forAgentId: rung === "scrum_master" || rung === "fixer" ? h.agent.id : null, context: mergeContext({ ladder: next }) })
        .where(and(eq(decisions.id, d.id), eq(decisions.status, "open")))
        .returning({ id: decisions.id });
      if (!moved.length) return null;
      // High priority: the owner would otherwise have been told now, quiet hours or not.
      // Every card waiting on the CEO shares one ticketless "decision" wake (or the CEO's live run), so a busy CEO is woken once for all of them (BOS-180).
      // DR-085: a fault card wakes with its own reason instead, on the ticket for the fixer and ticketless for the CEO. It is
      // not the reply lane. BOS-3363: an update hold holds it, except a fault about the update itself ("update fault").
      const w = await deps.notify(
        h.agent.id,
        fault
          ? { ticketId: rung === "fixer" ? ladder.ticketId : null, reason: faultWakeReason(d.context), priority: 3, note: note(rung, d, next, minutes) }
          : rung === "ceo"
            ? ceoWake(ladder, note(rung, d, next, minutes))
            : { ticketId: ladder.ticketId, reason: ALERT_REASON, priority: 3, note: note(rung, d, next, minutes) },
      );
      // DR-085, the receipt: for a fault card a held wake ("deferred": an update hold, quiet hours, a usage limit) is not
      // delivered either. Every other card keeps today's rule, where only a dropped wake is a skip.
      if (w.status === "dropped" || (fault && w.status === "deferred")) {
        reason = `${LABEL[rung]} was skipped: its wake was ${w.status === "dropped" ? "dropped" : "held"} (${w.statusReason ?? "no reason given"})`;
        if (rung === "ceo" && ladder.topRung !== undefined && ladder.topRung !== "owner") {
          // The CEO couldn't be woken: a CEO-ceiling card is held there, not passed on (DR-017 A, BOS-469 point 7).
          const held: Ladder = { ...ladder, rung: "ceo", parked: reason, topRung: ladder.topRung, hops: [...ladder.hops, { to: "ceo", at: now().toISOString(), why: reason }] };
          const kept = await db
            .update(decisions)
            .set({ tier: "ceo", forAgentId: null, context: mergeContext({ ladder: held }) })
            .where(and(eq(decisions.id, d.id), eq(decisions.status, "open")))
            .returning({ id: decisions.id });
          if (!kept.length) return null;
          await log(d.companyId, { kind: "alert_hop", ticketId: ladder.ticketId, targetAgentId: h.agent.id, decisionId: d.id, reason, summary: `Held with the CEO: ${reason}` });
          await openOwnerCardForCeoBlock(d, ladder, await causeFor());
          return "ceo";
        }
        continue;
      }
      // DR-085: the wake that delivered a fault card, so the ledger can check it started (stuck-ledger.ts receipts).
      if (fault && w.id) await db.update(decisions).set({ context: mergeContext({ ladder: { ...next, delivery: { wakeId: w.id, rung, at: now().toISOString() } } }) }).where(and(eq(decisions.id, d.id), eq(decisions.status, "open")));
      await log(d.companyId, { kind: "alert_hop", ticketId: ladder.ticketId, targetAgentId: h.agent.id, decisionId: d.id, reason, summary: `Alert handed to ${h.agent.name}: ${reason}` });
      return rung;
    }
    return "owner";
  }

  /**
   * The Scrum Master may act on an alert while the watchdog is off (BOS-119): a stalled run is
   * their duty either way. Still refuse anyone who isn't the company's active Scrum Master.
   */
  async function dutyActor(companyId: string, agentId: string) {
    if (await deps.watchdog.recordOnly(companyId)) throw new WatchdogError(409, "The watchdog is in record-only mode: it writes down what it would do and reaches nobody. The owner switches it to full action in Settings.");
    const [sm] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.duty, SCRUM_MASTER_DUTY), isNull(agents.retiredAt)));
    if (!sm || sm.id !== agentId) throw new WatchdogError(403, "Only the company's Scrum Master can settle these alerts.");
    return { sm };
  }

  async function openAlert(companyId: string, decisionId: string) {
    const [d] = await db.select().from(decisions).where(and(eq(decisions.id, decisionId), eq(decisions.companyId, companyId), eq(decisions.status, "open")));
    const ladder = (d?.context as { ladder?: Ladder } | undefined)?.ladder;
    if (!d || !ladder) throw new WatchdogError(404, "No open card with that ID (an alert, or a team question waiting with the CEO).");
    return { d, ladder };
  }

  /** True when the reason a card is parked with the CEO has gone: the CEO can run, and the cap has room for one more. */
  async function ceoTakesAgain(companyId: string): Promise<boolean> {
    const h = await holder(companyId, "ceo", []);
    return !("skip" in h);
  }

  /**
   * Offers a card parked with the CEO to it again, once the reason it was held has gone (BOS-469 point 7).
   * It keeps the CEO's rung with a fresh clock and wakes the CEO once for all such cards, as place() does.
   */
  async function offerAgain(d: typeof decisions.$inferSelect, ladder: Ladder): Promise<boolean> {
    // BOS-5039: if the owner switched this kind to "Straight to me" while the card was parked with the CEO, send it to the owner now.
    const straightKind = ceoRungWorkKind(ladder, d.context);
    if (straightKind && (await isStraightToOwner(db, d.companyId, straightKind))) {
      return (await place(d, { ...ladder, topRung: "owner" }, "owner", "set to “Straight to me”")) !== null;
    }
    const [c] = await db.select({ watchdog: companies.watchdog }).from(companies).where(eq(companies.id, d.companyId));
    const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, d.companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
    if (!ceo) return false;
    const failure = !!ladder.kind && CEO_FAILURE_KINDS.has(ladder.kind);
    const cause = failure && deps.ceoStartCause ? await deps.ceoStartCause(d.companyId) : null;
    // BOS-5088: a CEO stopped by a cause only the owner can fix cannot take its failure card back either.
    const back = cause ? false : await ceoTakesAgain(d.companyId);
    const why = ladder.parked ?? "it waited for the CEO";
    if (!back) {
      // Still blocked. The reason can change (the cap frees and the account becomes the next one), so name
      // the current one on the card without waking anyone. The clock is stopped either way.
      const h = await holder(d.companyId, "ceo", []);
      const blocked = "skip" in h ? `${LABEL.ceo} was skipped: ${h.skip}` : cause ? `${LABEL.ceo} was skipped: the CEO can't start right now (${cause.code})` : why;
      if (blocked !== why) {
        const kept: Ladder = { ...ladder, parked: blocked, hops: [...ladder.hops, { to: "ceo", at: now().toISOString(), why: blocked }] };
        const [row] = await db.update(decisions).set({ context: mergeContext({ ladder: kept }) }).where(and(eq(decisions.id, d.id), eq(decisions.status, "open"))).returning({ id: decisions.id });
        if (!row) return false;
        await log(d.companyId, { kind: "alert_hop", ticketId: ladder.ticketId, targetAgentId: ceo.id, decisionId: d.id, reason: blocked, summary: `Held with the CEO: ${blocked}` });
      }
      await openOwnerCardForCeoBlock(d, ladder, cause);
      return false;
    }
    const minutes = readWatchdogSettings(c?.watchdog).alertMinutes;
    const next: Ladder = { ...ladder, rung: "ceo", since: now().toISOString(), parked: null, hops: [...ladder.hops, { to: "ceo", at: now().toISOString(), why: "the CEO can take it again" }] };
    const [moved] = await db
      .update(decisions)
      .set({ tier: "ceo", forAgentId: null, context: mergeContext({ ladder: next }) })
      .where(and(eq(decisions.id, d.id), eq(decisions.status, "open")))
      .returning({ id: decisions.id });
    if (!moved) return false;
    // High priority, as a hand-over: it waited for the CEO, so quiet hours must not delay it further.
    const fault = isFaultLadder(ladder);
    const w = await deps.notify(ceo.id, fault ? { ticketId: null, reason: faultWakeReason(d.context), priority: 3, note: note("ceo", d, next, minutes) } : ceoWake(ladder, note("ceo", d, next, minutes)));
    // DR-085: the receipt for a fault card offered again; a held or dropped one is caught by the ledger's next pass.
    if (fault && w.id) await db.update(decisions).set({ context: mergeContext({ ladder: { ...next, delivery: { wakeId: w.id, rung: "ceo", at: now().toISOString() } } }) }).where(and(eq(decisions.id, d.id), eq(decisions.status, "open")));
    await log(d.companyId, { kind: "alert_hop", ticketId: ladder.ticketId, targetAgentId: ceo.id, decisionId: d.id, reason: "the CEO can take it again", summary: `Alert handed to ${ceo.name}: the CEO can take it again` });
    return w.status !== "dropped";
  }

  /**
   * Adds a raise to the open card with the same cause (DR-017 B, BOS-469 point 6): its text and count are
   * rewritten, no second card and no new wake. The kinds table supplies a heading for the folded card;
   * without one the original question stays and only the list of items is added.
   */
  async function appendAlert(open: typeof decisions.$inferSelect, input: AlertInput, heading?: (cause: AlertCause, count: number) => string | undefined, clearWhen?: ClearWhen[]): Promise<void> {
    const ctx = open.context as { items?: Array<{ question: string; at: string; agents?: string[] }>; pageUrl?: string; cause?: AlertCause } & Record<string, unknown>;
    const items = [...(ctx.items ?? []), { question: input.question, at: now().toISOString(), ...(input.cause?.agents?.length ? { agents: input.cause.agents.filter((x): x is string => !!x) } : {}) }];
    // The cause carries every agent named so far, so the heading says how many, not just the last one.
    const agents = [...new Set(items.flatMap((i) => i.agents ?? []))];
    // A resetsAt is a fact as of the raise that reported it (BOS-1425): the folded card names the latest, not
    // the one on its first raise. Other cause facts (the account, the window) stay as the card was raised.
    // BOS-5088: an auth or credit refusal already on the card also stays when a usage limit comes back, and a
    // refusal joining a usage-limit card replaces that card's question and closing rule so it cannot hide.
    const priorAuth = !!ctx.cause?.account?.auth;
    const broughtAuth = !!input.cause?.account?.auth;
    const cause = input.cause
      ? {
          ...input.cause,
          ...(input.cause.account
            ? {
                account: {
                  ...input.cause.account,
                  ...(priorAuth ? { auth: true } : {}),
                  ...("resetsAt" in input.cause.account ? { resetsAt: input.cause.account.resetsAt ?? null } : {}),
                },
              }
            : {}),
        }
      : undefined;
    const question = broughtAuth && !priorAuth ? input.question : ((heading && cause ? heading({ ...cause, agents }, items.length) : undefined) ?? open.question);
    await db
      .update(decisions)
      .set({
        question,
        context: mergeContext({
          items,
          lastAppendedAt: now().toISOString(),
          ...(cause ? { cause } : {}),
          ...(broughtAuth && !priorAuth && clearWhen?.length ? { clearWhen } : {}),
        }),
      })
      .where(and(eq(decisions.id, open.id), eq(decisions.status, "open")));
  }

  /** Raises one of Boss Man's own alerts on the ladder. Null when the dedupe key says it's already open. */
  async function raiseAlert(input: AlertInput): Promise<{ id: string; rung: Rung } | null> {
    const kindId: AlertKind | undefined = isAlertKind(input.kind) ? input.kind : undefined;
    const cause: AlertCause = { ...input.cause, companyId: input.companyId, agents: input.cause?.agents?.length ? input.cause.agents : input.about };
    const row = kindRow(kindId, input.from);
    const start = kindStart(input.from);
    const rawCeiling = kindCeiling(kindId, input.from);
    const straightKind = ceoRungWorkKind({ kind: kindId }, input.context);
    const ceiling = straightKind && (await isStraightToOwner(db, input.companyId, straightKind)) ? "owner" : rawCeiling;
    // `foldKey` is the cause key (only kinds with a groupBy fold, DR-017 B); `groupKey` is that or the
    // caller's own dedupe key, so a repeat of one alert never raises a second card.
    const foldKey = row.groupBy?.(cause) ?? null;
    const groupKey = foldKey ?? input.dedupeKey ?? null;
    /** The card's own kind, kept in its context as `decisionsKind` so a fold finds only its own kind. */
    const decisionsKind = foldKey ? `alert:${kindId ?? "alert"}` : (input.context?.decisionsKind as string | undefined);
    const ladder: Ladder = {
      rung: start,
      since: now().toISOString(),
      ticketId: input.ticketId ?? null,
      about: [...new Set(input.about?.filter((x): x is string => !!x) ?? [])],
      duty: input.duty ?? false,
      rewake: input.rewake ?? null,
      ...(kindId ? { kind: kindId } : {}),
      topRung: ceiling,
      groupBy: groupKey,
      parked: null,
      ...(input.fixerAgentId !== undefined ? { fixerAgentId: input.fixerAgentId } : {}),
      ...(input.minutes !== undefined ? { minutes: input.minutes } : {}),
      ...(input.closesWhen !== undefined ? { closesWhen: input.closesWhen } : {}),
      ...(input.settlesLater ? { settlesLater: true as const } : {}),
      hops: [],
    };
    const clearWhen = input.clearWhen ?? (row.clearWhen && kindId ? row.clearWhen(cause) : await inferClearWhen(input));
    // One cause, one card (DR-017 B, BOS-469 points 3 and 6): a raise whose cause key matches an open card
    // adds its item to that card and no wake is sent. Only cards of the same kind fold together.
    if (foldKey) {
      const [open] = await db
        .select()
        .from(decisions)
        .where(and(eq(decisions.companyId, input.companyId), eq(decisions.status, "open"), sql`${decisions.context}->>'decisionsKind' = ${decisionsKind}`, sql`${decisions.context}->'ladder'->>'groupBy' = ${foldKey}`))
        .limit(1);
      if (open) {
        await appendAlert(open, input, row.title, clearWhen);
        return { id: open.id, rung: ((open.context as { ladder: Ladder }).ladder.rung) };
      }
    }
    if (groupKey) await releaseAnsweredKey(db, groupKey, input.repeat ?? row.repeat, now());
    const [d] = await db
      .insert(decisions)
      .values({
        companyId: input.companyId,
        kind: input.cardKind ?? "question",
        question: input.question,
        options: input.options ?? [GOT_IT],
        recommendedOption: input.recommended ?? GOT_IT,
        recommendedWhy: cleanRecommendedWhy(input.recommendedWhy),
        raisedByAgentId: input.raisedByAgentId ?? null,
        // Not on any rung's queue until place() puts it there; the owner is not notified before.
        tier: "ceo",
        dedupeKey: groupKey,
        context: {
          type: "question",
          ...(decisionsKind ? { decisionsKind } : {}),
          ...(groupKey ? { items: [{ question: input.question, at: now().toISOString(), ...(cause.agents?.length ? { agents: cause.agents.filter((x): x is string => !!x) } : {}) }] } : {}),
          ...input.context,
          // BOS-5088: a newly raised folded card must keep its cause too, so a later raise (for example a
          // usage limit joining a refused-login card) can see the auth flag and cannot replace its words.
          ...(cause ? { cause } : {}),
          ladder,
          ...(clearWhen.length ? { clearWhen } : {}),
        },
        createdAt: now(),
      })
      .onConflictDoNothing()
      .returning();
    if (!d) return null;
    const rung = await place(d, ladder, ladder.rung, input.why ?? (start === "ceo" ? "only the CEO or the owner can act on it" : start === "owner" ? "only the owner can act on it" : "raised by Boss Man"));
    return rung ? { id: d.id, rung } : null;
  }

  /**
   * BOS-5088: when a failure card would park with a CEO that can't run for a cause that will not clear by
   * itself, open one owner card named for the cause. Repeats and several failure kinds with the same cause
   * fold into the one card, and it closes by itself when that cause is gone.
   */
  async function openOwnerCardForCeoBlock(d: typeof decisions.$inferSelect, ladder: Ladder, cause: CeoStartCause | null): Promise<void> {
    if (!ladder.kind || !CEO_FAILURE_KINDS.has(ladder.kind) || !cause || cause.retrying) return;
    const key = `ceo-blocked:${d.companyId}:${cause.code}`;
    // Already told: a sweep that offers the parked failure card again must not add another item to the owner card.
    const [open] = await db
      .select({ id: decisions.id })
      .from(decisions)
      .where(and(eq(decisions.companyId, d.companyId), eq(decisions.status, "open"), sql`${decisions.context}->'ladder'->>'groupBy' = ${key}`))
      .limit(1);
    if (open) return;
    await raiseAlert({
      companyId: d.companyId,
      kind: "ceo_blocked_owner",
      from: "owner",
      why: `the CEO can't start: ${cause.code}`,
      question: cause.question,
      ticketId: ladder.ticketId,
      about: ladder.about,
      cause: { ceoBlockedCause: cause.code, agents: ladder.about },
      dedupeKey: key,
      context: { type: "question", ceoBlockedCause: cause.code },
    });
  }

  return {
    append: appendAlert,
    raise: raiseAlert,

    /** Moves alerts that sat on a rung past the time limit up one rung. Run on the leader's timer. */
    async sweep() {
      // Cards whose cause has gone close themselves first, on any tier, with a logged reason (DR-016, BOS-469 point 2).
      if (deps.clearExpired) await deps.clearExpired();
      const open = await db
        .select({ d: decisions, watchdog: companies.watchdog })
        .from(decisions)
        .innerJoin(companies, eq(companies.id, decisions.companyId))
        .where(and(eq(decisions.status, "open"), sql`${decisions.context}->'ladder'->>'rung' in ('fixer', 'scrum_master', 'ceo')`));
      let moved = 0;
      for (const { d, watchdog } of open) {
        const ladder = (d.context as { ladder: Ladder }).ladder;
        const minutes = ladder.minutes ?? readWatchdogSettings(watchdog).alertMinutes;
        // A card parked with the CEO is offered to it again as soon as the reason has gone (BOS-469 point 7).
        // Its clock is stopped, so this is checked before the timeout rather than after it.
        if (ladder.parked) {
          if (await offerAgain(d, ladder)) moved++;
          continue;
        }
        if ((await dueAt(d.companyId, ladder, minutes)) > now().getTime()) continue;
        // A permission card whose CEO handover ran out still reaches the owner, but it says so, and the
        // CEO is woken again to add the advice (BOS-233 item 2). The card marks the event itself.
        const ranOut = ladder.rung === "ceo" && d.kind === "permission" && !(d.context as { advice?: { state?: string } }).advice?.state;
        // BOS-1318: a team question that waited out its time with the CEO says so, keeping what the asking agent tried.
        const ctx = d.context as { type?: string; triedFirst?: string };
        const teamQuestion = ladder.rung === "ceo" && d.kind === "question" && ctx.type === "question" && ladder.hops.length === 1 && ladder.hops[0]!.why === "a team question goes to the CEO first";
        const extra: Record<string, unknown> = ranOut ? { handoverRanOut: true } : teamQuestion ? { triedFirst: `${ctx.triedFirst ? `${ctx.triedFirst} ` : ""}Tried by the CEO first: it didn't settle this within ${minutes} minutes.` } : {};
        const to = await place(d, ladder, RUNGS[RUNGS.indexOf(ladder.rung) + 1]!, `${LABEL[ladder.rung]} didn't settle it within ${minutes} minutes`, extra);
        if (!to) continue;
        moved++;
        if (ranOut && to === "owner") {
          const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, d.companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
          if (ceo) {
            await deps.notify(ceo.id, {
              ticketId: null,
              reason: "decision",
              priority: 2,
              note: [
                `A permission request reached the owner without your advice because the handover ran out (decision ${d.id}).`,
                untrusted("Boss Man alert", d.question),
                "Add the advice now with the decisions tool (action advise, outcome advice): what it's needed for (which ticket, what step) and what wouldn't get done if the owner denies it. The owner can still answer it either way.",
              ].join("\n").slice(0, 4000),
            });
          }
        }
      }
      return { moved };
    },

    /**
     * DR-085 (BOS-3245): moves an open card one rung up now, without waiting for its time: the ledger calls it when a
     * fault card's delivering wake was held, dropped or never started. It goes through place(), so a fault card skips the
     * Scrum Master, and a CEO-ceiling card parks with the CEO instead of passing it (its one climb). Null when the card is
     * closed, parked, or can go no higher.
     */
    async climbNow(decisionId: string, why: string): Promise<Rung | null> {
      const [d] = await db.select().from(decisions).where(and(eq(decisions.id, decisionId), eq(decisions.status, "open")));
      const ladder = (d?.context as { ladder?: Ladder } | undefined)?.ladder;
      if (!d || !ladder || ladder.parked || ladder.rung === "owner") return null;
      if (!canClimb(ladder)) {
        // Its top rung already (a fault card with the CEO): nothing higher may take it, so the failed delivery is written on
        // the card, for server_status and the CEO's next look, and is not checked again.
        if (ladder.delivery && !ladder.delivery.failed) {
          await db.update(decisions).set({ context: mergeContext({ ladder: { ...ladder, delivery: { ...ladder.delivery, failed: why } } }) }).where(and(eq(decisions.id, d.id), eq(decisions.status, "open")));
          await log(d.companyId, { kind: "alert_hop", ticketId: ladder.ticketId, decisionId: d.id, reason: why, summary: `Not delivered to ${LABEL[ladder.rung]}, and it goes no higher: ${why}` });
        }
        return null;
      }
      return place(d, ladder, RUNGS[RUNGS.indexOf(ladder.rung) + 1]!, why);
    },

    /** The Scrum Master's open alerts. */
    async mine(companyId: string, agentId: string) {
      await dutyActor(companyId, agentId);
      const rows = await db
        .select()
        .from(decisions)
        .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), eq(decisions.forAgentId, agentId), sql`${decisions.context}->'ladder'->>'rung' = 'scrum_master'`))
        .orderBy(decisions.createdAt);
      return rows.map((d) => {
        const l = (d.context as { ladder: Ladder }).ladder;
        return { alertId: d.id, question: d.question, ticketId: l.ticketId, since: l.since, canRewake: !!l.rewake };
      });
    },

    /** The Scrum Master settled it (and may wake the dropped agent again, with a fresh chain). */
    async resolve(companyId: string, agentId: string, input: { alertId: string; reason: string; rewake?: boolean; answer?: string; nudge?: boolean; runId?: string }) {
      const reason = input.reason.replace(/\s+/g, " ").trim().slice(0, 240);
      if (reason.length < 3) throw new WatchdogError(422, "Give a one-line reason.");
      const { sm } = await dutyActor(companyId, agentId);
      const { d, ladder } = await openAlert(companyId, input.alertId);
      if (ladder.rung !== "scrum_master" || d.forAgentId !== sm.id) throw new WatchdogError(409, `That alert is with ${LABEL[ladder.rung]} now.`);
      // A plain alert is settled by acknowledging it. A stalled run also offers a choice the
      // Scrum Master may make (BOS-119): keep waiting, or cancel the run. Anything else goes to the CEO.
      const options = d.options as string[];
      const ctx = d.context as { type?: string; runId?: string };
      const plain = options.length === 1 && options[0] === GOT_IT;
      const canChoose = ctx.type === "stalled_run" && input.answer !== undefined && options.includes(input.answer);
      if (!plain && !canChoose) throw new WatchdogError(409, "This alert needs a choice the Scrum Master can't make: pass it to the CEO.");
      if (input.rewake) {
        if (!ladder.rewake) throw new WatchdogError(409, "This alert has no dropped wake to start again.");
        const [c] = await db.select({ watchdog: companies.watchdog }).from(companies).where(eq(companies.id, companyId));
        await deps.watchdog.capOrFail(companyId, readWatchdogSettings(c?.watchdog));
        // No causedByRunId: the point is a fresh chain, which the owner used to start by hand.
        const w = await deps.notify(ladder.rewake.agentId, {
          ticketId: ladder.rewake.ticketId,
          reason: WATCHDOG_REWAKE_REASON,
          note: `Boss Man dropped your last wake ("${ladder.rewake.reason}") because the chain of wake-ups looked like a loop. The Scrum Master checked it and is waking you again.\n${untrusted(`agent ${sm.name}`, `${sm.name} says: ${reason}`)}\nCarry on, and avoid waking colleagues back and forth: put what they need on the ticket.`,
        });
        if (w.status === "dropped") throw new WatchdogError(409, w.statusReason ?? "The wake was dropped.");
        await deps.watchdog.log({ companyId, kind: "rewake", ticketId: ladder.rewake.ticketId, actorAgentId: sm.id, targetAgentId: ladder.rewake.agentId, reason, after: { wakeIds: w.id ? [w.id] : [], decisionId: d.id }, undoable: true, summary: `${sm.name} woke the agent again after checking the wake chain: ${reason}` });
      }
      const answer = input.answer ?? d.recommendedOption;
      // Asking the agent to say why it is quiet is a nudge; it only makes sense if the run carries on.
      if (input.nudge && ctx.type === "stalled_run" && answer !== CANCEL_RUN) {
        const [run] = ctx.runId ? await db.select({ agentId: runs.agentId, ticketId: runs.ticketId }).from(runs).where(eq(runs.id, ctx.runId)) : [];
        if (!run?.agentId || !deps.nudge) throw new WatchdogError(409, "That stalled run has no agent to nudge.");
        const n = await deps.nudge({ runId: input.runId ?? ctx.runId!, fromAgentId: sm.id, to: run.agentId, ticketId: run.ticketId, why: reason });
        if (!n.ok) throw new WatchdogError(409, n.error);
      }
      // Recorded as the Scrum Master's, so the owner sees who settled it and why (BOS-111, BOS-119).
      await deps.answer(d.id, answer, { settledBy: { agentId: sm.id }, note: reason });
      await log(companyId, { kind: "alert_resolved", ticketId: ladder.ticketId, actorAgentId: sm.id, decisionId: d.id, reason, summary: `${sm.name} settled the alert (${answer}): ${reason}` });
      return { id: d.id };
    },

    /** The Scrum Master hands it to the CEO: beyond its actions, or it couldn't fix it. */
    async pass(companyId: string, agentId: string, input: { alertId: string; reason: string }) {
      const reason = input.reason.replace(/\s+/g, " ").trim().slice(0, 240);
      if (reason.length < 3) throw new WatchdogError(422, "Give a one-line reason.");
      const { sm } = await dutyActor(companyId, agentId);
      const { d, ladder } = await openAlert(companyId, input.alertId);
      if (ladder.rung !== "scrum_master" || d.forAgentId !== sm.id) throw new WatchdogError(409, `That alert is with ${LABEL[ladder.rung]} now.`);
      const to = await place(d, ladder, "ceo", `${sm.name} passed it on: ${reason}`);
      if (!to) throw new WatchdogError(409, "That alert was answered meanwhile.");
      return { id: d.id, to };
    },

    /** The CEO can't settle it: it goes to the owner with what was tried and the steps (the raise_decision rules). */
    async escalate(companyId: string, ceoId: string, input: { alertId: string; triedFirst: string; /** The owner must act now (BOS-1097): the card also reaches their phone. */ urgentWhy?: string; steps?: string[]; /** BOS-1660: the opening of a card with steps. */ why?: string; minutes?: number; ownerMustDo?: boolean; lintOverride?: LintOverrideInput; setsUp?: Addon; proof?: string; adviceNeeded?: string; adviceDeny?: string }) {
      const [ceo] = await db.select().from(agents).where(and(eq(agents.id, ceoId), eq(agents.companyId, companyId), eq(agents.role, "ceo")));
      if (!ceo) throw new WatchdogError(403, "Only the CEO passes cards to the owner.");
      const { d, ladder } = await openAlert(companyId, input.alertId);
      if ((d.context as { type?: string }).type === "stale_blocker") throw new WatchdogError(409, "Stale-blocker alerts are the CEO's alone and never go to the owner. Answer Chase, Reassign, Drop dependency or Leave it, or withdraw the card.");
      if (ladder.rung === "owner") throw new WatchdogError(409, "It's already with the owner.");
      // BOS-4483: a card naming a host nobody has confirmed reaches the owner only by the reissue that confirms it.
      const newHost = (d.context as { hostConfirm?: { host?: string } } | null)?.hostConfirm?.host;
      if (newHost) throw new WatchdogError(409, `The new host "${newHost}" on this card hasn't been confirmed, so it can't be passed on as it is. Check it is the owner's machine, then reissue it (action advise, outcome reissue, newHost: "${newHost}") or withdraw it.`);
      // The card's own options are buttons the owner sees, so R7 accepts "press <option>" (BOS-421).
      const ask = checkAsk({ ...input, cardQuestion: d.question, options: d.options as string[], byCeo: true, hosts: deps.hosts ? await deps.hosts() : undefined, ...(deps.serverHost ? { serverHost: await deps.serverHost() } : {}), addons: input.steps?.length ? await deps.addons?.() : undefined, ...(input.steps?.length ? { projects: await projectNames(db, companyId) } : {}), ...(await openWorkflowReds(db, companyId, input.steps).then((workflowReds) => (workflowReds ? { workflowReds } : {}))) });
      if (ask.error) throw new WatchdogError(422, ask.error);
      // Every permission card that reaches the owner carries the CEO's advice (BOS-233 item 2): what it's
      // needed for and what wouldn't get done if the owner denies it. Start from any advice the CEO already
      // added (BOS-636), so the recommendation and why given earlier aren't lost when the card is escalated;
      // the fields passed here win over the earlier ones.
      let advice: Record<string, unknown> | null = null;
      if (d.kind === "permission") {
        const neededFor = (input.adviceNeeded ?? "").trim();
        const denyStops = (input.adviceDeny ?? "").trim();
        if (neededFor.length < 10 || denyStops.length < 10) throw new WatchdogError(422, "A permission card needs the CEO's advice before it goes to the owner: adviceNeeded (what it's needed for: which ticket, what step) and adviceDeny (what wouldn't get done if the owner denies it).");
        const earlier = adviceOf(d.context);
        advice = { ...earlier, state: "advised", at: now().toISOString(), what: neededFor, denyStops };
      }
      // The CEO has looked at it and decided only the owner can settle it: that is the one way a CEO-ceiling
      // card may reach the owner (DR-017 A), so the ceiling doesn't apply to a deliberate escalation.
      if (!(await place(d, { ...ladder, topRung: "owner" }, "owner", `${ceo.name} couldn't settle it`, { triedFirst: input.triedFirst.trim(), ...(input.urgentWhy ? { urgentPush: { by: ceo.name, at: now().toISOString(), why: input.urgentWhy } } : {}), ...(input.steps?.length ? splitOwnerSteps(input.steps) : {}), ...(input.steps?.length && ask.opening ? { opening: ask.opening } : {}), ...(ask.lint ? { lint: ask.lint } : {}), ...(advice ? { advice } : {}) }))) throw new WatchdogError(409, "That alert was answered meanwhile.");
      return { id: d.id };
    },
  };
}
