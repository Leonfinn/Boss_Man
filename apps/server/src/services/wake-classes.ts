// Every reason a wake can have belongs to exactly one class, and the class decides how the
// scheduler treats it (DR-002). The table is the one place to say so: a new reason that isn't
// here fails wake-classes.test.ts, instead of quietly falling under someone else's cap.
//
//  - waiting:   a person or a card is waiting on this run. Never dropped; loop protection raises an alert instead.
//  - scheduled: Boss Man set it up itself. Never dropped; a newer one replaces an unstarted one; ages in the queue.
//  - agent:     started by an agent's own action. Rate-limited when it has no ticket; ages in the queue like scheduled (DR-031).
//
// The reasons are written out here rather than imported from the modules that define them,
// because those modules import the scheduler; the test checks each constant against this table.
export type WakeClass = "waiting" | "scheduled" | "agent";

const WAKE_TABLE = {
  // Someone is waiting.
  decision: "waiting",
  alert: "waiting",
  "review requested": "waiting",
  owner_chat: "waiting",
  "woken by owner": "waiting",
  message: "waiting",
  "rule request": "waiting",
  "decision answered": "waiting",
  // BOS-3745: the owner answered a proposed milestone date; the PM who proposed it is told. Never dropped.
  "milestone date answered": "waiting",
  // BOS-3513: the owner took back an answer they gave by mistake; the raiser must treat it as not given. Never dropped.
  "decision taken back": "waiting",
  "deploy approved": "waiting",
  "deploy rejected": "waiting",
  "staging deploy finished": "waiting",
  "ceo reply": "waiting",
  // BOS-3703: the CEO's one open batch of colleagues' notes (CEO_WAKE_TREATMENT below). Never dropped, like the notes it holds.
  "ceo batch": "waiting",
  // BOS-2058: the CEO is told an update is late or gave up. Runs in the reply lane and passes the update's own hold.
  "update alert": "waiting",
  // BOS-2609: a server or runner update failed: the diagnosis ticket's assignee and the CEO are woken, and the CEO again if
  // nobody has started 15 minutes later. Passes every update and wrap-up hold, like the owner's chat (DR-074).
  "failed update": "waiting",
  // Priority watch (BOS-1514): the CEO is told an urgent ticket has no next step under way. Never dropped.
  "priority watch": "waiting",
  // Merge stall (BOS-1515): the CEO is told the merge queue has an empty slot or no landing while tickets wait. Never dropped.
  "merge queue stalled": "waiting",
  // BOS-4118: the old name, kept so a wake queued before the rename still gets its class.
  "merge line stalled": "waiting",
  // BOS-3667: report-only note that a live run repeats itself or spends with nothing to show; once per run. Never dropped.
  "run repeating": "waiting",
  // A milestone the owner put in the CEO's hands turned At risk or Late (BOS-2581): the CEO plans a remedy. Never dropped.
  "milestone at risk": "waiting",
  // A ticket three or more finished ones wait on is marked urgent and the CEO is told once (BOS-3715). Never dropped.
  "blocker marked urgent": "waiting",
  // Idle check capacity (R46, BOS-1814): a free check slot has not taken a queued job for 5 minutes. The CEO must hear it. Never dropped.
  "idle check slot": "waiting",
  // Line holder sent back (BOS-1669): a ticket others wait on to merge failed the gate; the CEO may have promised the owner word.
  "line holder sent back": "waiting",
  // Line holder stuck (R40, BOS-1685): a main fix has held the merge line over 2 hours; the CEO picks quarantine or revert, once per fix.
  "line holder stuck": "waiting",
  // BOS-4386: a ticket was marked as the fix for the merge check: the CEO hears it was moved to Ready and its assignee woken. Never dropped.
  "merge fix marked": "waiting",
  // BOS-3569: main is red and Boss Man picked a ticket as its fix (its checks now go first); the CEO hears which and why, once per ticket.
  "fix first picked": "waiting",
  // BOS-4234: a prioritised or fixesLive ticket's next check ended (pass, fail or stuck); the CEO hears at once. Never dropped.
  "live check result": "waiting",
  // The start brake has no limit and the merge line has grown for an hour (R47): the CEO hears once per stretch. Never dropped.
  "merge start brake off": "waiting",
  // Nothing can start (BOS-1662): free slots and idle agents, but every open ticket waits on another. The CEO must hear it.
  "nothing startable": "waiting",
  // A planned or urgent ticket was moved off its plan or backwards by someone else (BOS-1509). The CEO must hear it.
  "ticket moved off plan": "waiting",
  // A ticket parked by date three times in a row with no link (BOS-1679): the CEO must hear it. Never dropped.
  "parked by date again and again": "waiting",
  // A split-out after-merge check ticket closed and its result was written on this ticket (BOS-1794). Never dropped.
  "after-merge check reported": "waiting",
  // The owner's note on a card nobody watches (a Boss Man card, or one whose ticket is done) goes to the CEO (BOS-2077). Never dropped.
  "owner hand-back": "waiting",
  // BOS-2555: no result reached the owner after their answer to a card that asked them for information; the CEO posts it. Never dropped.
  "a result for the owner": "waiting",
  // BOS-2288: a merged ticket's named watch trigger happened (a gate CI failure, a main CI failure). Never dropped.
  "watch trigger": "waiting",
  // BOS-2863: an event check ends within a day; the assignee may still report a real reading. Never dropped.
  "event check ending": "waiting",
  // BOS-2934: an open check ticket with no assignee was given its build's assignee, and the build is already live. Never dropped.
  "check ticket assigned": "waiting",
  // DR-080 (BOS-3108): a ticket in Watching had an after-merge check reported as a fail; Boss Man moved it back to In progress. Never dropped.
  "watched check failed": "waiting",
  // BOS-4269: a watch ended with a criterion that needs the owner's reading (or whose owner card failed) left not reported; the assignee takes the reading. Never dropped.
  "watch needs a reading": "waiting",
  // DR-085 (BOS-3245): a stuck-work fault card wakes its fixer (on the ticket) or the CEO. The ledger checks the wake
  // started and climbs the card if it did not. BOS-3363: an update hold holds it (the receipt waits for the swap).
  fault: "waiting",
  // BOS-3363: a fault card about the update itself ("update-wait-overdue"); passes update holds, since the hold is the stall.
  "update fault": "waiting",
  // BOS-3369: a host-warning card (host-warnings.ts) wakes the CEO in the reply lane, passing update holds: the two live
  // warnings of 2 Dec both came from an update's swap, and a plain "decision" wake started no CEO run for either.
  "host warning": "waiting",
  // BOS-3565: the CEO's chat reply promised later work and no ticket backs it (mcp-common.ts UNBACKED_PROMISE_REASON); the
  // reply was already sent, so the CEO is woken to file the ticket. The owner was told it would happen: never dropped.
  "unbacked promise": "waiting",
  // BOS-4290: an owner sign-off or plan approval ended a named hold, and old hold wording is still in instructions, notes,
  // tickets, plans or wiki pages. The CEO clears it, once. Never dropped.
  "stale hold wording": "waiting",
  // Scheduled by Boss Man.
  "ticket watch": "scheduled",
  "tree stopped": "scheduled",
  "check due": "scheduled",
  // BOS-3450: the event an agent asked schedule_check to wake them for (waitFor) was recorded. Boss Man's own, never dropped.
  "event arrived": "scheduled",
  "missed work": "scheduled",
  "urgent idle": "scheduled",
  "idle slot": "scheduled",
  "idle agents": "scheduled",
  // BOS-4301: the daily idle-engagement check woke the CEO with one list of open engagements nobody has touched for 3 days.
  // Boss Man's own clock, so it is never dropped; it starts no work of its own.
  "idle engagements": "scheduled",
  // BOS-2997: a Backlog ticket's re-check date passed; its assignee (or the CEO) decides. Boss Man moves nothing.
  "backlog re-check": "scheduled",
  // BOS-3263: a regular job's next time came; Boss Man reopened the ticket and its assignee does the round.
  "regular job due": "scheduled",
  "spare capacity": "scheduled",
  "status check": "scheduled",
  resume: "scheduled",
  watchdog: "scheduled",
  "watchdog re-wake": "scheduled",
  "watchdog escalation": "scheduled",
  retro: "scheduled",
  "ci passed": "scheduled",
  check_result: "scheduled",
  // BOS-3682: nothing books this any more; kept so a wake queued before the update still has a class.
  "checking an old card": "scheduled",
  "live release": "scheduled",
  "review hold ready": "scheduled",
  // The merge queue tells the CEO a card holding a merge looks stale (BOS-1078).
  "merge held by a stale card": "scheduled",
  // The GitHub watcher filed new notes (BOS-1393): one wake per pass, never dropped, merged while it waits.
  "github feedback": "scheduled",
  // BOS-4261: a feedback note was saved (log, log_feedback, portal) and Support is woken to triage it; notes
  // arriving close together merge into one wake naming every note id. Never dropped.
  "feedback note": "scheduled",
  // A GitHub post that looks like a security report goes to the CEO at once (BOS-1393).
  "github security": "scheduled",
  // The GitHub watcher opened a ticket for a Dependabot or secret-scanning alert, or can't read them (BOS-1929): once per alert, never dropped.
  "github security alert": "scheduled",
  "github secret alert": "scheduled",
  "github alerts unreadable": "scheduled",
  // The runner-update answer is "can't tell" (BOS-1648): a fault the CEO must hear, once per cause, never dropped.
  "runner update: can't tell": "scheduled",
  // The live commit still can't be placed after the missed-merge sweep (BOS-1645): once per commit, never dropped.
  "live commit not placed": "scheduled",
  // The owner's approved server update left the live commit unchanged (BOS-1805): once per deploy, never dropped.
  "deploy left the server unchanged": "scheduled",
  // The nightly secrets pass found a key-shaped string on main, or one whose closed ticket is still there (BOS-1932). Never dropped.
  "secret scan": "scheduled",
  // BOS-2356: Boss Man tells an agent its nudge was dropped, and why. Ticketless; scheduled so it never takes the
  // agent's hourly allowance of ticketless wakes or is itself dropped as stale (it would be silent again).
  "nudge dropped": "scheduled",
  // BOS-4900: Boss Man's automatic move into review was refused because the plan-first ticket has no approved plan; assignee told once.
  "plan approval needed": "scheduled",
  // Started by agents.
  nudge: "agent",
  chased: "agent",
  // Boss Man's own wake for a merged ticket's live after-merge checks (BOS-1021): it ran in this class before BOS-4355 named it.
  "after merge": "agent",
  feedback: "agent",
  "skill decided": "agent",
  "wiki upkeep": "agent",
  unblocked: "agent",
  assigned: "agent",
  engagement: "agent",
  "note request": "agent",
  // A merged ticket's setup steps were corrected before go-live (BOS-2075): each reviewer who approved it is told, on the ticket.
  "setup steps corrected": "agent",
} satisfies Record<string, WakeClass>;

export const WAKE_CLASS: Record<string, WakeClass> = WAKE_TABLE;
export type WakeReason = keyof typeof WAKE_TABLE;

/**
 * BOS-4118: old names of renamed wake reasons, kept so a wake queued before the rename keeps its class and treatment.
 * Not kinds of their own: panels list only the current name, and a saved setting under an old name follows the new one.
 */
export const WAKE_REASON_ALIASES: Readonly<Record<string, string>> = {
  "merge line stalled": "merge queue stalled",
};

/**
 * BOS-2058 (rule: an alert about a wait is never held by it). While a server or runner update holds new starts, every
 * queued wake is held with "update pending" except the owner's chat and the CEO's one-off reply (while work still runs),
 * and the reasons listed here: wakes that REPORT on an update. Today that is "update alert" (scheduler.ts
 * UPDATE_ALERT_REASON), which is how every "update is late" or "update gave up" note reaches the CEO, in the reply lane.
 * The generic "ceo reply" is NOT listed: routine replies stay held once nothing else runs (DR-048 A). A reason not listed is held, the safe default (work started now would only push
 * the swap back). Typed against the table above, so a name that is not a wake reason fails typecheck, and
 * update-waits-guard.test.ts starts each of them while a hold is on. A run one of these starts is the "update alert"
 * class: no wait counts it, so it cannot hold the update it reports on. Since BOS-2088 a wake about an open, unmerged
 * urgent or fixes-live ticket passes as well, whatever its reason (`passesForTicket` below).
 *
 * BOS-2609: "failed update" (self-deploy.ts FAILED_UPDATE_REASON) is listed too: a wake about a failed update must never
 * be held by the next update or wrap-up, or nobody looks at the failure until the owner asks (25 Nov 16:02). Unlike
 * "update alert" it starts a work run (the diagnosis needs one); the scheduler marks that run `passed_update_hold`.
 * Reasons listed here pass a wrap-up with no update behind it as well (scheduler.ts checks this list first).
 *
 * BOS-3363: "fault" (every stuck-work fault card, DR-085) was listed by BOS-3245 and is not any more: on 2 Dec 18:36 a
 * fault wake about an unanswered review started a new work run during a runner update hold. Only a fault about the update
 * itself passes, under its own reason "update fault" (alert-kinds.ts faultWakeReason).
 *
 * BOS-3369: "host warning" passes too: a short CEO reply-lane run about a host warning, which an update's swap raises.
 */
export const PASSES_UPDATE_HOLD: ReadonlyArray<WakeReason> = ["update alert", "failed update", "update fault", "host warning"];

/** What duringUpdate needs to know about a wake's ticket (BOS-2088). */
export type HoldTicketFacts = { urgent: boolean; fixesLive: string | null; systemState: string; mergeCommit: string | null };

/**
 * BOS-2088: a wake about a ticket that is urgent or fixes a live problem (`fixesLive`) passes the hold too, whatever its
 * reason: it may be the very fix the update waits to deliver, or a live problem. Only while the ticket is open and not
 * merged: both flags stay set after the merge, and a wake about a merged fix (live release, watch) is not the fix. Its
 * run is marked `passed_update_hold` and is the same "update alert" work class: no wait counts it (runner-busy.ts
 * updateWaitCountsRun), so it never holds the update; the swap cuts it off and the interrupted-run recovery resumes it.
 */
export const passesForTicket = (t: HoldTicketFacts | null | undefined): boolean =>
  !!t && t.systemState !== "done" && !t.mergeCommit && (t.urgent || !!t.fixesLive?.trim());

export const duringUpdate = (reason: string, ticket?: HoldTicketFacts | null): "held" | "passes" =>
  (PASSES_UPDATE_HOLD as readonly string[]).includes(reason) || passesForTicket(ticket) ? "passes" : "held";

/**
 * BOS-3703: what happens to a wake for the CEO that is not the owner's, an urgent ticket's or a card a run waits on.
 *  - batched:   a colleague's or Boss Man's state-change note. It waits in the CEO's one open "ceo batch" wake (at most one
 *               window, `settings.ceo_batch`), and one CEO run reads the whole batch, grouped by ticket.
 *  - if marked: batched only when the caller says the note can wait (`WakeInput.batch`); otherwise immediate. "decision" has
 *               many callers (permission and plan cards a run waits on, merge cards, the owner's advice request), so only the
 *               lesson cards are marked.
 *  - immediate: someone is waiting, the owner wrote, or the CEO must hear it now. Starts a run as before.
 *  - clock:     Boss Man's own timer or sweep. Not a reply: left as it is (resume and security wakes must never slip).
 * Typed against the wake table: a new reason fails typecheck until it is placed here, and wake-classes.test.ts checks the
 * table. Whatever is unsure is "immediate". A wake of priority 3 or more, on an urgent or fixes-live ticket, with a reply
 * lane, or resuming a run, is never batched, whatever its reason (`ceoBatchable` below).
 */
export type CeoTreatment = "batched" | "if marked" | "immediate" | "clock";
const CEO_TREATMENT = {
  // Owner and cards: the owner or a run is waiting.
  decision: "if marked",
  alert: "immediate",
  "review requested": "immediate",
  owner_chat: "immediate",
  "woken by owner": "immediate",
  message: "immediate",
  "rule request": "immediate",
  "decision answered": "immediate",
  // BOS-3745: the owner answered a proposed milestone date; the PM who proposed it is told the result. Never dropped.
  "milestone date answered": "immediate",
  "decision taken back": "immediate",
  "deploy approved": "immediate",
  "deploy rejected": "immediate",
  "staging deploy finished": "immediate",
  "ceo reply": "immediate",
  "ceo batch": "immediate",
  "update alert": "immediate",
  "failed update": "immediate",
  fault: "immediate",
  "update fault": "immediate",
  "host warning": "immediate",
  "unbacked promise": "immediate",
  "stale hold wording": "immediate",
  // "The CEO must hear it", often against a deadline.
  "priority watch": "immediate",
  "merge queue stalled": "immediate",
  // BOS-4118: the old name, kept so a wake queued before the rename gets the same "immediate" treatment.
  "merge line stalled": "immediate",
  // BOS-3667: a live run is repeating or spending with nothing to show; the CEO should hear while it is still running.
  "run repeating": "immediate",
  "milestone at risk": "immediate",
  "blocker marked urgent": "immediate",
  "idle check slot": "immediate",
  "line holder sent back": "immediate",
  "line holder stuck": "immediate",
  "merge fix marked": "immediate",
  "fix first picked": "immediate",
  "live check result": "immediate",
  "merge start brake off": "immediate",
  "nothing startable": "immediate",
  "ticket moved off plan": "immediate",
  "parked by date again and again": "immediate",
  "owner hand-back": "immediate",
  "a result for the owner": "immediate",
  "watch trigger": "immediate",
  // A note from a colleague or a state change: one window's delay is harmless.
  nudge: "batched",
  chased: "batched",
  "after merge": "immediate",
  feedback: "batched",
  "skill decided": "batched",
  engagement: "batched",
  "note request": "batched",
  "setup steps corrected": "batched",
  // Starting work the CEO was given (or got back), often by the owner: kept at once until the live split of the CEO's wakes shows these can wait.
  unblocked: "immediate",
  assigned: "immediate",
  "after-merge check reported": "batched",
  "check ticket assigned": "batched",
  "watched check failed": "batched",
  "watch needs a reading": "batched",
  "event arrived": "batched",
  "event check ending": "batched",
  check_result: "batched",
  "ci passed": "batched",
  // Boss Man's own clocks and sweeps.
  "ticket watch": "clock",
  "tree stopped": "clock",
  "check due": "clock",
  "missed work": "clock",
  "urgent idle": "clock",
  "idle slot": "clock",
  "idle agents": "clock",
  "idle engagements": "clock",
  "backlog re-check": "clock",
  "regular job due": "clock",
  "spare capacity": "clock",
  "status check": "clock",
  resume: "clock",
  watchdog: "clock",
  "watchdog re-wake": "clock",
  "watchdog escalation": "clock",
  retro: "clock",
  "checking an old card": "clock",
  "live release": "clock",
  "review hold ready": "clock",
  "merge held by a stale card": "clock",
  "github feedback": "clock",
  // BOS-4261: the wake for a new feedback note (Support, or the CEO fallback), never batched by the CEO's batch; merged bounded in notify().
  "feedback note": "immediate",
  "github security": "clock",
  "github security alert": "clock",
  "github secret alert": "clock",
  "github alerts unreadable": "clock",
  "runner update: can't tell": "clock",
  "live commit not placed": "clock",
  "deploy left the server unchanged": "clock",
  "secret scan": "clock",
  "nudge dropped": "clock",
  "plan approval needed": "clock",
  "wiki upkeep": "clock",
} satisfies Record<WakeReason, CeoTreatment>;
export const CEO_WAKE_TREATMENT: Record<string, CeoTreatment> = CEO_TREATMENT;

/** The wake's facts that decide whether it may wait in the CEO's batch. */
export type CeoBatchFacts = { reason: string; priority: number; highPriority: number; urgentTicket: boolean; replyLane: boolean; resume: boolean; marked: boolean };

/** BOS-3703: whether a wake for the CEO waits in the open batch. A reason nobody placed is immediate. */
export function ceoBatchable(f: CeoBatchFacts): boolean {
  if (f.urgentTicket || f.replyLane || f.resume || f.priority >= f.highPriority) return false;
  const t = CEO_WAKE_TREATMENT[f.reason];
  return t === "batched" || (t === "if marked" && f.marked);
}

/** A reason nobody classified is treated as the agent class, today's rate-limited behaviour. */
export const wakeClass = (reason: string): WakeClass => WAKE_CLASS[reason] ?? "agent";

export const reasonsOfClass = (c: WakeClass) => Object.keys(WAKE_CLASS).filter((r) => WAKE_CLASS[r] === c);

/** What wake() and notify() say happened to the wake. */
export type WakeOutcome = "queued" | "deferred" | "steered" | "merged" | "dropped";

/** Queue ageing for the scheduled and agent classes: +1 rank for every 15 minutes waited. */
export const AGE_STEP_MS = 15 * 60_000;

/**
 * Ageing stops at this rank (BOS-579, DR-031): above every stored priority, and reached by a
 * priority-2 wake after 2 hours. Once wakes reach it they are equal, and the oldest goes first, so
 * no class or priority can keep a wake waiting for ever, however much newer work keeps arriving.
 */
export const AGE_RANK_CAP = 10;

/**
 * A queued wake's rank (DR-002, DR-031). A wake someone is waiting on keeps its priority: its class
 * already goes first. Scheduled and agent wakes both gain 1 for every 15 minutes waited, up to the
 * cap; a stored priority above the cap is kept as it is.
 */
export function agedRank(priority: number, cls: WakeClass, waitedMs: number): number {
  if (cls === "waiting") return priority;
  const steps = Math.max(0, Math.floor(waitedMs / AGE_STEP_MS));
  return Math.max(priority, Math.min(priority + steps, AGE_RANK_CAP));
}

/**
 * BOS-4706: an agent who also reviews gets a fair turn at its own queued work. A new "review requested"
 * wake is class waiting, so it always sorts ahead of the agent's own work wakes (assigned, nudge, review
 * sent back, unblocked, check result, and a resume of the agent's own cut-off run). After an own-work wake
 * has waited this long, or after this many work runs in a row were reviews, that agent's own-work wakes go
 * ahead of its ordinary review requests, within the queue positions that agent already holds. Reviews still
 * go first otherwise; urgent and fixes-live tickets keep their place.
 *
 * Rollback: set OWN_WORK_FAIR_TURN to false to switch the fair turn off and restore the old order.
 */
export const OWN_WORK_FAIR_TURN = true;
/** How long an own-work wake may wait before it gets the next run ahead of a review request. */
export const FAIR_TURN_WAIT_MS = 60 * 60_000;
/** How many review runs in a row give the agent's oldest own-work wake the next run. */
export const FAIR_TURN_REVIEWS_IN_A_ROW = 3;

/** Whether an own-work wake is owed the next run (BOS-4706). */
export function fairTurnDue(waitedMs: number, reviewsInARow: number): boolean {
  return waitedMs >= FAIR_TURN_WAIT_MS || reviewsInARow >= FAIR_TURN_REVIEWS_IN_A_ROW;
}

/**
 * A wake for work on the agent's own ticket: not a review request or a watch report. A resume of the agent's
 * own cut-off run counts as its own work (BOS-4706 round 2); BOS-3133 still keeps it ahead of fresh work.
 */
export function isOwnWorkWake(w: { agentId: string; ticketId: string | null; reason: string }, assignee: string | null | undefined): boolean {
  return !!w.ticketId && assignee === w.agentId && w.reason !== "review requested" && w.reason !== "ticket watch";
}
