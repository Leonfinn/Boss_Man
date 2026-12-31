// Runner updates by "drain, then swap" (docs/09-self-deploy.md, phase 2). One server-wide hold,
// separate from a company's Pause: while it is on, the scheduler starts no new run anywhere.
// Runs already going finish. Each company's runner is recreated on the new image as soon as that
// company has no run, and when every runner is on it the hold lifts by itself.
// The hold is one `settings` row, so there is no migration and a restart keeps it.
import { rm, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { and, asc, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, checkWorkers, companies, decisions, runnerEvents, runs, settings, tickets } from "../db/schema.js";
import { CANCEL_RUNNER_UPDATE, CANCEL_UPDATE, DEADLINE_WAIT_MINUTES, STOP_AND_UPDATE, STOP_CHECKS_UPDATE_NOW, STOP_THESE_CARRY_ON, SWAP_WHEN_DONE, WAIT_TEN_MORE } from "./decisions.js";
import type { NotifyInput } from "./notifications.js";
import { notifyCeoPlansCardClosed } from "./plan-refs.js";
import { expectRestart } from "./runner-restarts.js";
import { cleanRecommendedWhy, untrusted, wrapUpEndWords, wrapUpWords, type WrapEnd, type WrapTieView } from "@boss-man/shared";
import { autoWrapDue, autoWrapStuck, EMPTY_CHAIN, forUpdateOf, handsOverAtGoLive, stepTie, tieView, type AutoWrap, type UpdateChain, type WrapTie } from "./update-chain.js";
import { chatRunsByCompany, checkJobsByCompany, runnerBusy, runnerChecks, runsByCompany, serverWaitCheckList, updateWaitCountsRun, workerChecks, type RunnerCheck } from "./runner-busy.js";
import { TEXT_MAX as HOLD_EVENT_TEXT_MAX, updateHoldHistory } from "./update-hold-history.js";
import { runnerImageCommit } from "./runner-image.js";
import { oldestCompany, serverCompany } from "./server-company.js";
import { wakeUpdateWatchers, type WatchNotify } from "./watch-triggers.js";
import { switchText } from "./update-stages.js";
import { AUTO_WRAPUP_QUEUED_GRACE_MIN, AUTO_WRAPUP_TELL_LEAD_MIN, drainEndsAt, runnerHoldWait, STANDALONE_WRAPUP_MS, SWAP_WHEN_DONE_CAP_MINUTES, WAIT_RULES } from "./update-waits.js";
import { isStraightToOwner, raiseStraightCard } from "./work-kind-settings.js";

export const MAINTENANCE_KEY = "maintenance";

/**
 * The words a failed swap's note carries (BOS-382), shared with runner-report.ts, which reads them back to pick the
 * panel's wording. Reword them here and both sides move together.
 */
export const SWAP_PUT_BACK = "put back on the previous runner image";
export const SWAP_PUT_BACK_RUNNING = `${SWAP_PUT_BACK} and is running that`;
export const SWAP_PUT_BACK_FAILED = "going back to the previous runner image failed";
/** How long a recreated runner has to dial in (the drain's reconnect wait), and how long it still counts as mid-swap. */
export const SWAP_WINDOW_MS = 5 * 60_000;
/** Said to every running agent when a runner update starts waiting, and after each ticket move while it waits. */
export const WRAP_UP = "A runner update is waiting for your run to end. Commit your work, update your ticket, then end your turn now. Don't start anything new: you'll be woken again once the update is done, if your run is on a ticket (a run with no ticket is not resumed: say in your last message what is left).";
/** The same, for a runner restart that applies new runner settings (BOS-594). */
export const WRAP_UP_SETTINGS = "A runner restart for a setting change is waiting for your run to end. Commit your work, update your ticket, then end your turn now. Don't start anything new: you'll be woken again once the runner is back, if your run is on a ticket (a run with no ticket is not resumed: say in your last message what is left).";
/** The owner pressed "Ask agents to wrap up" (BOS-929): the same clean stop, before an update or a runner rebuild. */
export const WRAP_UP_ASKED = "The owner asked every agent to wrap up before an update. Finish the step you are on, commit your work on the ticket branch, write the ticket's state note with the next step, reply to anything pending, then end your turn now. Don't start anything new: no new checks either. If a command you were running was moved to the background, don't wait for a long check: say in the state note that it needs running again. You'll be woken again once it is done, if your run is on a ticket (a run with no ticket is not resumed: say in your last message what is left).";
/**
 * The owner pressed "Ask agents to wrap up" while an update already waits (BOS-988). The update's own message only
 * reaches the runs going when the hold started; this one reaches every run still going now, and keeps the update's
 * message too, so an agent that reads only the last message still knows an update is behind it.
 */
export const WRAP_UP_DURING_UPDATE = `${WRAP_UP_ASKED} A runner update is already waiting: it goes ahead by itself as soon as the running agents have finished.`;
/**
 * BOS-2786: Boss Man's own wrap-up for a runner update queued behind a server update's trial, said to each running agent
 * AUTO_WRAPUP_TELL_LEAD_MIN before the trial ends. The same clean stop as the owner's ask, so it reads the same.
 */
export const WRAP_UP_AUTO = "Boss Man is wrapping up every agent for a runner update that starts when the server update's trial ends. Finish the step you are on, commit your work on the ticket branch, write the ticket's state note with the next step, reply to anything pending, then end your turn now. Don't start anything new: no new checks either. If a command you were running was moved to the background, don't wait for a long check: say in the state note that it needs running again. You'll be woken again once it is done, if your run is on a ticket (a run with no ticket is not resumed: say in your last message what is left).";
/** BOS-3731: the messages that tell a run to wrap up; a run counts as told (wrapTold) when one of them is delivered to it. */
const WRAP_UP_TEXTS = [WRAP_UP_ASKED, WRAP_UP_AUTO];
/** BOS-2786: the press (its queuedAt, "" when it has none) the owner cancelled Boss Man's wrap-up for; it is not started again for it. */
export const AUTO_WRAP_OFF_KEY = "maintenance:auto_wrap_off";
/** BOS-2786: how often a drain pass with no hold on reads the update chain for a runner update queued behind a trial. */
export const AUTO_WRAP_EVERY_MS = 30_000;
/** BOS-5186: how often a drain pass with no hold on checks the launcher for outdated runners on an image install. */
export const IMAGE_RUNNER_CHECK_EVERY_MS = 30_000;
/** What a drain is for. "update": swap each runner not on the current image. "settings": recreate every runner once,
 * whatever its image, so new launcher settings (memory, check slots, CPU) reach it without cutting runs off (BOS-594).
 * "wrapup": the owner asked every agent to stop cleanly (BOS-929); nothing is swapped, so there is no runner to wait
 * for: the hold only keeps new runs from starting until the owner cancels it or the update it was for finishes. */
export type HoldKind = "update" | "settings" | "wrapup" | "building";
/**
 * BOS-1955: update-runner.sh asks for a "building" hold before its first docker build (drain.json with reason "building"),
 * so a run that starts while the image is built, checked and the launcher rebuilt is not waited on in full afterwards.
 * It blocks new starts, swaps nothing and asks nobody to stop. The real drain takes it over and keeps its `since`. It ends
 * by itself: drain-cancel.json (the script's EXIT trap when the build fails), the owner's Cancel, or this many minutes.
 */
export const BUILD_HOLD_MAX_MINUTES = 45;
/** The reason drain.json carries for the early hold (scripts/update-runner.sh). */
export const BUILDING_REASON = "building";
/**
 * How long the "Ask agents to wrap up" panel lets a run go before flagging it "still going" (BOS-929). Never stopped
 * automatically. 30, not 10 (BOS-1016): a merge check takes 15 minutes or more and a full check 30 to 50, and an agent
 * that can't be steered (OpenCode) only reads the message when such a step ends.
 */
export const WRAPUP_NOT_RESPONDING_MINUTES = 30;
/** The reason drain.json carries for a setting change (scripts/update-runner.sh --settings). */
export const SETTINGS_REASON = "setting change";
/** How the last runner update ended, for Settings (BOS-465). `swapped` says which companies it swapped, so a later Settings visit knows which history belongs to which runner. */
export type LastUpdate = { at: string; startedAt: string | null; ok: boolean; title: string; body: string; swapped?: Record<string, string> };
export const MAINTENANCE_LAST_KEY = "maintenance:last";
/** The status_reason a held wake carries; it stays queued (like a paused company's) and launches once the hold lifts. */
export const HOLD_REASON = "update pending";
/** BOS-2610: the status_reason a wake held by the owner's wrap-up carries, so the label names the real hold. */
export const WRAPUP_HOLD_REASON = "wrap-up pending";
/** The label a held wake gets under this hold: a wrap-up (alone) says so, anything else is an update. */
export const holdReasonFor = (hold: { kind?: HoldKind }): string => (hold.kind === "wrapup" ? WRAPUP_HOLD_REASON : HOLD_REASON);

export type Hold = {
  reason: string;
  /** Absent on a hold saved before BOS-594: an update. */
  kind?: HoldKind;
  since: string;
  deadline: string;
  /** How long one wait is: the first deadline, and each "Keep waiting". */
  minutes: number;
  /** The owner chose "Stop the remaining runs and update now". */
  force?: boolean;
  /** BOS-1807: the owner chose "Swap as soon as these finish": the hold stays (no cap, no more questions) until the swap. */
  swapWhenDone?: boolean;
  /** BOS-1982: when the owner chose "Swap as soon as these finish": that answer holds new work for SWAP_WHEN_DONE_CAP_MINUTES from here, not for ever. */
  swapWhenDoneAt?: string;
  /** BOS-1807: the owner chose "Stop the checks and update now" while runs still go: checks are not waited for, runs are. */
  ignoreChecks?: boolean;
  /** BOS-1807: the hard cap passed with work still going, the hold lifted and the owner was told (once). */
  capNotified?: boolean;
  /** BOS-1954: when the CEO was woken because the swap waited past its expected finish (once per hold). */
  ceoWokenAt?: string;
  /** BOS-2058 (rule b): when the drain reached its own end and went ahead by itself (stopped what was going, then swapped). */
  wentAheadAt?: string;
  /** BOS-2058 (rule b): since when a scheduling pass has kept a swap waiting; past the runner-settle end the swap goes ahead without it. */
  settleSince?: string;
  /** BOS-2058 (rule b): since when the launcher has not answered; past the runner-launcher end the update gives up and the hold lifts. */
  launcherDownSince?: string;
  /** slug -> when its runner was recreated; the hold waits for these to reconnect. */
  swapped?: Record<string, string>;
  /** slug -> why its runner could not be recreated. */
  failed?: Record<string, string>;
  /** slug -> a swap that failed and is tried again after `next` (BOS-382): the hold stays on while it is retried. */
  tries?: Record<string, { n: number; next: string; last: string }>;
  /** The "update is stuck" page has been sent for this hold (once). */
  stalledPaged?: boolean;
  /**
   * When the owner asked agents to wrap up (BOS-988). Cleared when the hold lifts. A hold whose kind is not
   * "wrapup" may still carry this: the owner pressed the button while an update was waiting, which is more than
   * the update's own start message.
   */
  wrapSince?: string;
  /**
   * BOS-2672 (RCA-011): the update chain the owner's wrap-up is tied to: the server update at whatever stage it was, and
   * the runner update queued after it. Steps that start while the wrap-up is on join it (update-chain.ts stepTie); the
   * wrap-up ends when the last one is in, or at once when one fails, is cancelled or gives up. Kept when the runner
   * drain takes the wrap-up over, so the screen still names the chain.
   */
  tie?: WrapTie;
  /**
   * BOS-2786: Boss Man started this wrap-up itself, for a runner update queued behind a trial (autoWrapDue): the press, the
   * trial's end, and when running agents are asked to finish. Kept when the drain takes it over.
   */
  auto?: AutoWrap;
  /** BOS-2786: the owner pressed "Ask agents to wrap up" too, during Boss Man's own wrap-up (agents were told then). */
  ownerPressedAt?: string;
  /** BOS-3963: when the owner's wrap-up, pressed before the server update went live, became Boss Man's own at go-live. */
  handedOverAt?: string;
  /**
   * BOS-2058 (rule e), derived from `tie` since BOS-2672 (forUpdateOf): "runner", "server", or "none" (tied to nothing:
   * it lifts by itself after STANDALONE_WRAPUP_MS). update-waits.ts and the chat screen read it.
   * Absent on a hold saved before this: read as "none" from `since`.
   */
  forUpdate?: "server" | "runner" | "none";
  /** The still-running-list timeout for the owner's wrap-up ask (BOS-929/988): only a flag, never an automatic stop. */
  wrapNotRespondingAfter?: number;
  /**
   * runId -> when the owner's wrap-up message reached the run (BOS-3731): set only when the runner reports
   * `message_delivered` for it, not when the send is accepted. An agent that can't be steered gets the message at
   * its next step, so the gap between `wrapSent` and this is what the panel calls "hasn't received it yet".
   */
  wrapTold?: Record<string, string>;
  /** runId -> when the wrap-up message was sent to it (BOS-988), so a drain pass never tells a run twice. A hold saved before BOS-3731 has only wrapTold, read as sent. */
  wrapSent?: Record<string, string>;
  /** runId -> when this hold's own update/settings message went to it, so a later run gets it once too (BOS-988). */
  startTold?: Record<string, string>;
};

/** BOS-3731: every run the hold sent a message to, with when it was sent (a delivered one keeps its send time). */
export const wrapAsked = (h: Pick<Hold, "wrapSent" | "wrapTold">): Record<string, string> => ({ ...h.wrapTold, ...h.wrapSent });

export async function getHold(db: Db): Promise<Hold | null> {
  const [row] = await db.select().from(settings).where(eq(settings.key, MAINTENANCE_KEY));
  return (row?.value as Hold | null | undefined) ?? null;
}

/**
 * A runner update already waiting for runs (DR-046 part 2), or null (BOS-1010). A wrap-up hold (BOS-929) swaps
 * no image, so it is not a pending runner update. This is what the owner-card lint's R16 reads, so a card that
 * asks the owner to press Build and update runners again is refused while one is under way.
 */
export const runnerCardHold = (hold: Hold | null): Hold | null => (hold && hold.kind !== "wrapup" ? hold : null);

/**
 * BOS-1807 (reverses BOS-1414's "lift at the deadline"): the longest a drain holds new runs and checks, counted from
 * when the hold started. BOS-1414's reason stays: an unanswered card must not freeze background agents overnight, so
 * past this cap the hold lifts by itself and says so. On 18 Nov the hold lifted at the 30-minute deadline and two
 * 30 to 50 minute merge checks plus six runs started at once, so the swap moved back by another hour.
 */
export const HOLD_CAP_MINUTES = 90;
/** When the cap ends, for a hold: the later of its cap and its deadline (a "Wait 10 more minutes" the owner chose is honoured). */
export const holdCapAt = (hold: Hold): Date => new Date(Math.max(new Date(hold.since).getTime() + HOLD_CAP_MINUTES * 60_000, new Date(hold.deadline).getTime()));

/**
 * BOS-4473: the checks a hold's banner and status count and name: exactly the ones the step it waits for next waits on.
 * A wrap-up tied to a server update that has not gone live yet waits for that update's quiet machine, which counts
 * serverWaitCheckList (every check on the runner, and a merge or full check on a check worker) plus `gateRunning`, the
 * in-process gate's checks with no job row (a pull-request landing), the same sum as the deploy wait's checksRunning in
 * app.ts. Otherwise the runner swap's set (runnerChecks): a wrap-up tied to a runner update, or a drain. A wrap-up tied
 * to nothing, a build, or a hold that forces or ignores checks names none. On 20 Dec 10:50 the banner read only the
 * runner's set and said "1 check (BOS-3472)" while the quiet wait counted 3; two ran on the check worker.
 * `extra` is the unnamed count (gate checks); the total is list.length + extra.
 */
export async function holdWaitChecks(db: Db, h: Hold, at: Date, gateRunning = 0): Promise<{ list: RunnerCheck[]; extra: number }> {
  if (h.kind === "building" || h.force || h.ignoreChecks) return { list: [], extra: 0 };
  const s = h.kind === "wrapup" ? h.tie?.server : undefined;
  const serverWaiting = !!s && !s.doneAt && (s.stage === "approved" || s.stage === "going-in");
  const runnerWaiting = h.kind === "wrapup" ? !!h.tie?.runner : true;
  if (!serverWaiting) return { list: runnerWaiting ? await runnerChecks(db, at) : [], extra: 0 };
  const [server, runner] = await Promise.all([serverWaitCheckList(db, at), runnerWaiting ? runnerChecks(db, at) : Promise.resolve([] as RunnerCheck[])]);
  const seen = new Set(server.map((c) => c.id)); // not state: local to this call
  const list = [...server, ...runner.filter((c) => !seen.has(c.id))].sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
  return { list, extra: Math.max(0, gateRunning) };
}

/**
 * BOS-1877: when the checks the swap waits on should be done, and whether the wait has run past what was said.
 * `expectedFinishAt` is the latest "started + usual time" among the checks, and only when no agent run is waited on
 * (a run has no usual time) and every check has a usual time. `overdue`: a check ran longer than usual, or the hold's
 * own deadline passed with work still going. Pure, so the status and its tests share it.
 */
export function drainForecast(input: { runs: number; checks: RunnerCheck[]; deadline: string; now: Date; merges?: number; unknownWait?: boolean }): { phase: "waiting" | "swapping"; expectedFinishAt: string | null; overdue: boolean } {
  const { runs: n, checks, deadline } = input;
  const merges = input.merges ?? 0;
  // BOS-1951: nothing named is left and the swap still has not happened: it is waiting on something Boss Man can't name,
  // which is "running late" from the first minute, never a quiet "swapping now".
  if (n === 0 && checks.length === 0 && merges === 0) return input.unknownWait ? { phase: "waiting", expectedFinishAt: null, overdue: true } : { phase: "swapping", expectedFinishAt: null, overdue: false };
  const ends = checks.map((c) => (c.startedAt && c.usuallyMinutes ? new Date(c.startedAt).getTime() + c.usuallyMinutes * 60_000 : null));
  const checkLate = ends.some((e) => e !== null && e < input.now.getTime());
  const overdue = checkLate || input.now >= new Date(deadline);
  // A push to main has no usual length, so a wait that includes one has no forecast (only the hold's own deadline).
  const known = n === 0 && merges === 0 && checks.length > 0 && ends.every((e) => e !== null) && !checkLate;
  return { phase: "waiting", expectedFinishAt: known ? new Date(Math.max(...(ends as number[]))).toISOString() : null, overdue };
}

/**
 * BOS-1951: the swap itself takes seconds, so a hold that still stands this long after it began, with no run, check or
 * merge going and no runner recently recreated or retrying, is waiting on something Boss Man can't name. The banner
 * reads it (late, with the stop/cancel options). The chat no longer depends on it (BOS-2404: chat passes every hold).
 */
export const UNKNOWN_WAIT_MS = 2 * 60_000;
export function unknownWait(hold: Hold, at: Date, reconnectMs = SWAP_WINDOW_MS): boolean {
  if (hold.kind === "wrapup") return false;
  if (at.getTime() - new Date(hold.since).getTime() < UNKNOWN_WAIT_MS) return false;
  if (Object.values(hold.tries ?? {}).length) return false; // a failed swap on its retry schedule is a swap, not a mystery
  return !Object.values(hold.swapped ?? {}).some((s) => at.getTime() - new Date(s).getTime() < reconnectMs); // a runner still dialling in
}

/**
 * BOS-2533: the one rule for "this company's runner is mid-swap": it is being recreated (inside the reconnect window
 * after its recreate) or is on its retry schedule, AND it is not connected yet. A runner that is back, a failed swap,
 * a wrap-up hold and a building hold are never mid-swap. swapFor, swappingFor and swapInProgressUntil all use it.
 */
export function midSwap(hold: Hold | null, slug: string | undefined, nowMs: number, connected: boolean, reconnectMs = SWAP_WINDOW_MS): boolean {
  if (!hold || !slug || connected || hold.kind === "wrapup" || hold.kind === "building") return false;
  if (hold.failed?.[slug]) return false;
  if (hold.tries?.[slug]) return true;
  const at = hold.swapped?.[slug];
  return !!at && nowMs - new Date(at).getTime() < reconnectMs;
}

/**
 * BOS-2404: the one time the owner's chat waits during an update: a runner was recreated and has not dialled back in.
 * Returns when that wait ends at the latest (the recreate plus the reconnect window), or null when no runner is mid-swap.
 * `isBack(slug)` says a runner is already connected again; without it every recent recreate counts. Pure, so the
 * banner, the chat screen and their tests share it.
 */
export function swapInProgressUntil(hold: Hold | null, at: Date, reconnectMs = SWAP_WINDOW_MS, isBack: (slug: string) => boolean = () => false): Date | null {
  if (!hold) return null;
  const ends = Object.entries(hold.swapped ?? {})
    .map(([slug, s]) => ({ slug, end: new Date(s).getTime() + reconnectMs }))
    .filter(({ slug, end }) => end > at.getTime() && midSwap(hold, slug, at.getTime(), isBack(slug), reconnectMs))
    .map(({ end }) => end);
  return ends.length ? new Date(Math.max(...ends)) : null;
}

/**
 * BOS-2404: swapInProgressUntil on the saved hold, for the chat screen's words only (chat.ts state()). It holds nothing
 * back: the chat's one wait is launch() finding the runner offline. Kept here so the hold stays read only by the files
 * the update-waits guard lists (BOS-2058).
 */
export async function swapUntilForScreen(db: Db, at: Date): Promise<Date | null> {
  return swapInProgressUntil(await getHold(db), at);
}

/** BOS-1954: the longest a drain pass waits for a scheduling pass to end before it tries again on the next pass. */
export const SETTLE_WAIT_MS = 60_000;
/** BOS-1954: how long past a check's usual finish the swap may wait before the CEO is woken. */
export const OVERDUE_GRACE_MS = 5 * 60_000;

/** A clock time for a card: 24-hour UTC, so it reads the same on any host. */
const fmtTime = (d: Date) => `${d.toISOString().slice(11, 16)} UTC`;

/** BOS-2811: what a wrap-up is tied to, in plain words, for the hold's record. */
export function wrapTieWords(tie: WrapTie | undefined): string {
  const parts = [tie?.server ? `the server update (${tie.server.stage})` : "", tie?.runner ? `the runner update (${tie.runner.stage})` : ""].filter(Boolean);
  return `Wrap-up tied to: ${parts.length ? parts.join(" and ") : "nothing (no update was waiting)"}`;
}

/**
 * Whether the hold keeps new runs and checks from starting right now. While a drain is under way (before its
 * deadline), and after the deadline until the owner answers or the hard cap passes (HOLD_CAP_MINUTES): work that
 * starts then would outlast the drain and push the swap back. The owner's own choices (a wrap-up, "update now",
 * "swap as soon as these finish") hold until the hold ends.
 *
 * `what` (BOS-3963): new agent runs ("runs", the scheduler and sweeps) or new checks on the runner ("checks", the check
 * dispatcher and gate). They differ only under Boss Man's own wrap-up for a runner update queued behind a trial: checks are
 * held from its start (a merge check outlasts the whole trial, AUTO_WRAPUP_TELL_LEAD_MIN's note), while agent runs keep
 * starting until its `tellAt`, when running agents are asked to finish. A run is told within a minute of reading the message,
 * so holding runs for the whole trial only idled agents: 15 to 19 minutes after go-live in 21 of 32 updates, 30 Nov to 7 Dec.
 */
export const holdBlocksStarts = (hold: Hold | null, at: Date, what: "runs" | "checks" = "runs"): boolean => {
  if (!hold) return false;
  // A building hold (BOS-1955) holds until its own limit, whether or not the server pass that ends it has run yet.
  if (hold.kind === "building") return at < new Date(hold.deadline);
  if (what === "runs" && autoWrapLetsRunsStart(hold, at)) return false;
  if (hold.kind === "wrapup" || hold.wrapSince || hold.force || hold.ignoreChecks) return true;
  return at < holdEndsAt(hold);
};
/**
 * BOS-3963: Boss Man's own wrap-up (not the owner's press during it) before its `tellAt`: agent runs still start. Once the
 * owner presses "Ask agents to wrap up" too, or a runner drain takes the hold over, everything is held as before.
 */
export const autoWrapLetsRunsStart = (hold: Hold, at: Date): boolean => hold.kind === "wrapup" && !!hold.auto && !hold.ownerPressedAt && at.getTime() < Date.parse(hold.auto.tellAt);
/**
 * The check dispatcher's `drainPending` (app.ts): which runner hold, if any, keeps new checks off the company runner now.
 * BOS-1471 (a drain), BOS-2108 (named by its wait, so a worker keeps its quick checks), BOS-2786 (a wrap-up holds every check),
 * BOS-3963 (asked as "checks": Boss Man's own wrap-up holds checks from its start, though agent runs start until its tellAt).
 * Here rather than inline in app.ts so the dispatcher's tests run the same rule.
 */
export const checkHoldWait = (db: Db, now: () => Date) => async (): Promise<"wrapup" | "owner-force" | "runner-drain" | null> => {
  const h = await getHold(db);
  if (!h || !holdBlocksStarts(h, now(), "checks")) return null;
  return h.kind === "wrapup" ? "wrapup" : runnerHoldWait(h);
};
/** BOS-1982: how long "Swap as soon as these finish" holds new work, counted from the answer (it used to have no end). */
export { SWAP_WHEN_DONE_CAP_MINUTES };
/** When the hold stops keeping new work out by itself: the cap, or for "swap as soon as these finish" the later of that and its own bound. */
export const holdEndsAt = (hold: Hold): Date => {
  const cap = holdCapAt(hold);
  if (!hold.swapWhenDone || !hold.swapWhenDoneAt) return cap;
  return new Date(Math.max(cap.getTime(), new Date(hold.swapWhenDoneAt).getTime() + SWAP_WHEN_DONE_CAP_MINUTES * 60_000));
};
/**
 * BOS-2058 (rule b): the drain's own end. Past it, with work still going, the update goes ahead by itself through the
 * existing stop options: the work runs still going are stopped with the per-run Stop (they were told to wrap up when the
 * hold began), and the swap no longer waits for runs or checks (`force`, as "Stop the remaining runs and update now";
 * a runner check cut off goes back in line and starts again). It replaces BOS-1807's "lift at 90 minutes and wait for
 * luck" (20 Nov 06:23 to 09:03). Counted from the hold's start; an owner's "Wait 10 more minutes" deadline and
 * "Swap as soon as these finish" bound (BOS-1982) are honoured. A merge being pushed is still waited for (its own end).
 */
export const DRAIN_GO_AHEAD_MINUTES = WAIT_RULES["runner-drain"].endMin;
export const drainGoAheadAt = (hold: Hold): Date => drainEndsAt(hold);
/** What a wake released after the cap shows in place of "update pending". */
export const HOLD_RELEASED_REASON = `released: the runner update waited ${HOLD_CAP_MINUTES} minutes with work still going, so new runs are no longer held for it`;

export type FleetRunner = { slug: string; companyId: string | null; current: boolean | undefined };

export type MaintenanceDeps = {
  /** The launcher's runners, each with its company and whether it runs the current image. */
  fleet: () => Promise<FleetRunner[]>;
  recreate: (slug: string) => Promise<unknown>;
  /** Puts a company's runner back on the image it ran before, when the new one would not start (BOS-382). */
  rollback?: (slug: string) => Promise<unknown>;
  /** How many times a swap is tried before going back to the previous image (default 3), and the first wait between tries (doubles each time). */
  swapTries?: number;
  swapRetryMs?: number;
  connected: (companyId: string) => Promise<boolean>;
  /**
   * BOS-1645: merges past their check, being pushed and recorded, per company. A swap waits for them even when the owner
   * chose "update now" (that stops checks, not a push): on 16 Nov a swap cut the gate off between BOS-1635's push and
   * its record, so main had the merge and the ticket said "not merged". The phase ends when the runner answers the push.
   * BOS-4360: a merge whose check has just passed counts too, for at most PASS_TO_PUSH_MS (merge-status.ts countedLandings).
   */
  landingMerges?: () => Promise<Map<string, number>>;
  /** BOS-1951: the same merges as ticket ids, so the banner can name them. */
  landingMergeIds?: () => Promise<string[]>;
  /** BOS-4473: the in-process merge gate's running checks (no job row), which a server update's quiet wait counts too. */
  gateChecksRunning?: () => number;
  /** BOS-2479: when the last counted push stops holding the swap at the latest (null when none), for the banner's go-ahead time. */
  landingEndsAt?: () => Promise<string | null>;
  /**
   * BOS-2672: the update chain now (server deploy wait, queued or running runner update, the host's last report), which
   * the owner's wrap-up is tied to. `tied`: the server request the wrap-up already follows. Absent: nothing is under way.
   */
  updateChain?: (tied: string | null) => Promise<UpdateChain>;
  /** Resolves when no scheduling pass is mid-flight, so a count of runs taken after it cannot be outdated by a launch. */
  settled: () => Promise<unknown>;
  /** BOS-1954: how long to wait for `settled` (default SETTLE_WAIT_MS); a test makes it short. */
  settleWaitMs?: number;
  /** BOS-1955: the scheduling pass running now (kind and how long), so the log names the pass that did not end. */
  passInfo?: () => { kind: string; runningMs: number } | null;
  tick: () => Promise<unknown>;
  /** The per-run Stop (runs.ts cancel): BOS-1377's "Stop these and carry on" and BOS-1238's button stop runs through it. */
  cancelRun?: (runId: string) => Promise<unknown>;
  notify: (n: NotifyInput) => Promise<unknown>;
  /** Sends a message into every run still going, so agents wrap up instead of looking for more work. */
  tellRunning?: (text: string) => Promise<unknown>;
  /** BOS-988: sends the message to just these runs and answers with the ids it reached, so a run is told once. */
  tellRuns?: (text: string, runIds: string[]) => Promise<string[]>;
  /** BOS-1954: wakes the CEO with this note (the swap waited past its expected finish). Once per hold. */
  /** Wakes one company's CEO; the note only ever holds that company's own work (BOS-1954, security round 1). */
  wakeCeo?: (companyId: string, note: string, owner?: { dedupeKey: string; question: string }) => Promise<unknown>;
  /** The hold has lifted: wake the agents who ended their runs for it, as WRAP_UP promised (BOS-574). */
  afterHold?: (since: Date, toldRunIds?: string[]) => Promise<unknown>;
  /** BOS-2755: wakes one agent on a ticket; a runner update's end wakes the tickets watching for one. */
  wake?: WatchNotify;
  /** The deployer folder; update-runner.sh drops inbox/drain.json there to ask for a drain. */
  dir?: string;
  /** BOS-5186: on an image install, the server's running release version (BOSSMAN_VERSION); null/absent on a source install. */
  imageInstallVersion?: () => string | null;
  /** BOS-5186: how often to poll the launcher for outdated runners on an image install (default IMAGE_RUNNER_CHECK_EVERY_MS). */
  imageCheckEveryMs?: number;
  drainMinutes?: number;
  /** A recreated runner that has not reconnected after this long is reported, and the hold lifts anyway. */
  reconnectMs?: number;
  now?: () => Date;
  log?: (msg: string) => void;
};

export function maintenanceService(db: Db, deps: MaintenanceDeps) {
  const now = deps.now ?? (() => new Date());
  const reconnectMs = deps.reconnectMs ?? SWAP_WINDOW_MS;
  const swapTries = Math.max(1, deps.swapTries ?? 3);
  const swapRetryMs = deps.swapRetryMs ?? 30_000;

  /** BOS-382: the new runner would not start after every try. Go back to the previous image; say plainly what happened either way. */
  async function goBack(slug: string, why: string, n: number): Promise<string> {
    const tried = `the new runner would not start (${n} tr${n === 1 ? "y" : "ies"}: ${why})`;
    if (!deps.rollback) return tried;
    try {
      await deps.rollback(slug); // leader-only
      deps.log?.(`drain: ${slug} is back on the previous runner image`);
      return `${tried}, so it was ${SWAP_PUT_BACK_RUNNING}`;
    } catch (err) {
      return `${tried}, and ${SWAP_PUT_BACK_FAILED} too (${(err as Error).message}). Press Start runner in Settings > Runner`;
    }
  }
  const trigger = deps.dir && path.join(deps.dir, "inbox", "drain.json");
  /** BOS-1955: update-runner.sh drops this when its build fails; it ends a building hold and never a real drain. */
  const cancelTrigger = deps.dir && path.join(deps.dir, "inbox", "drain-cancel.json");

  /** BOS-2408: each hold's own record, kept after its settings row is deleted. */
  const history = updateHoldHistory(db, now, deps.log);
  const save = async (h: Hold) => {
    await db.insert(settings).values({ key: MAINTENANCE_KEY, value: h }).onConflictDoUpdate({ target: settings.key, set: { value: h } });
    await history.upsert(h);
  };

  /**
   * BOS-2811: records what a wrap-up is tied to and the exact banner wrapUpWords gives now, once per text, so a later
   * "the banner named the update" check reads it from the hold's record. Never throws; no error text goes in.
   */
  async function noteWrap(h: Hold) {
    const since = h.wrapSince;
    if (!since) return;
    try {
      // BOS-2933: a wrap-up pressed during a runner update joins that hold with no tie of its own; it is tied to the swap.
      await history.event(h.since, h.kind !== "wrapup" && !h.tie ? "Wrap-up tied to: the runner update (swapping)" : wrapTieWords(h.tie));
      await noteWrapBanner(h);
    } catch (err) {
      deps.log?.(`wrap-up record failed: ${(err as Error).message}`);
    }
  }

  /**
   * BOS-4043: records the banner's exact words again whenever they differ from every line already kept. The words carry
   * "Waiting for N runs to finish", and the figure used to be written once, when the wrap-up started: on 9 Dec the record
   * read "Waiting for 3 runs to finish" from 13:27 to 14:00 although the last run had ended at 13:31. Each pass of the
   * drain calls this, so the record follows the count down and the line that drops the sentence shows when the runs ended.
   * Never throws.
   */
  async function noteWrapBanner(h: Hold) {
    const since = h.wrapSince;
    if (!since) return;
    try {
      const view = h.kind === "wrapup" ? tieView(h.tie, since, { liftsAt: new Date(Date.parse(since) + STANDALONE_WRAPUP_MS).toISOString(), auto: h.auto && !h.ownerPressedAt ? h.auto : null }) : tieView(h.tie, since, { swapping: true });
      const runs = (await liveWorkRuns(db, since, wrapAsked(h))).length;
      // BOS-4091: the checks are counted as the live banner counts them (BOS-4473: holdWaitChecks, the one rule status()
      // reads too). On 10 Dec the record read "Waiting for 1 run to finish" from 09:16 to 09:39 while only a merge check ran.
      const checks = await holdWaitChecks(db, h, now(), gateRunning());
      const words = wrapUpWords(view, runs, (iso) => fmtTime(new Date(iso)), checks.list.length + checks.extra, now().getTime(), checks.list.map((c) => c.ticket));
      // BOS-3139: the record keeps the words the owner reads, linked pieces and all.
      // The record keeps 300 characters a line and the run count is the banner's last sentence, so a long banner is cut in
      // the middle, never at the count (a cut there would make every count read the same and none be kept).
      const line = `Wrap-up banner said: ${words.banner}`;
      const tail = / Waiting for [^.]* to finish\.$/.exec(line)?.[0] ?? "";
      await history.event(h.since, line.length > HOLD_EVENT_TEXT_MAX && tail ? `${line.slice(0, HOLD_EVENT_TEXT_MAX - tail.length - 1)}…${tail}` : line);
    } catch (err) {
      deps.log?.(`wrap-up record failed: ${(err as Error).message}`);
    }
  }

  /**
   * Live runs per company. `workOnly` leaves out the owner's chat and the CEO's reply lane (BOS-349):
   * those never hold a runner swap, and they are what the banner's "N agents" counts.
   */
  const activeByCompany = (workOnly = false) => runsByCompany(db, workOnly);
  /**
   * What holds a swap (BOS-1471): work runs plus running check jobs, so a recreate never kills a merge check
   * in flight. The shared function is also what a server update's quiet-host wait reads (runner-busy.ts).
   */
  /** BOS-4473: the in-process gate's running checks; 0 when the reader is missing or throws. */
  const gateRunning = () => {
    try {
      return deps.gateChecksRunning?.() ?? 0;
    } catch {
      return 0;
    }
  };
  const landing = async () => (deps.landingMerges ? await deps.landingMerges().catch(() => new Map<string, number>()) : new Map<string, number>());

  /**
   * The wrap-up panel's list (BOS-929): every work run still going, with its agent, ticket reference and when it
   * started. A run with an open permission card is named as waiting for an answer, with who it waits on (Brains's
   * part B), so the panel never calls a run stuck when it is really waiting on the owner. `told` (runId -> when it
   * was messaged, BOS-988) gives each run its own "asked N min ago": a run that started after the ask is told at the
   * next drain pass, and its own time says so.
   */
  async function liveWorkRuns(db: Db, since: string, told: Record<string, string> = {}) {
    const live = await db
      .select({
        runId: runs.id,
        companyId: runs.companyId,
        agentId: runs.agentId,
        agentName: agents.name,
        ticketId: runs.ticketId,
        ticketRef: sql<string | null>`(select case when t."number" is null then null else coalesce(nullif(c."ticket_prefix", ''), 'T') || '-' || t."number"::text end from "tickets" t left join "companies" c on c."id" = t."company_id" where t."id" = ${runs.ticketId})`,
        ticketTitle: tickets.title,
        startedAt: runs.startedAt,
      })
      .from(runs)
      .leftJoin(agents, eq(agents.id, runs.agentId))
      .leftJoin(tickets, eq(tickets.id, runs.ticketId))
      // BOS-2088: only runs the update waits for (runner-busy.ts updateWaitCountsRun); a run that passed the hold is
      // cut off by the swap and resumed, so it is not listed, stopped at the go-ahead or named to the CEO as late work.
      .where(and(isNull(runs.endedAt), updateWaitCountsRun()))
      .orderBy(asc(runs.startedAt));
    // An open permission card names the run it holds (BOS-932/DR-048). One per run is enough to say it is waiting.
    const waiters = new Map<string, { question: string; tier: string | null }>();
    if (live.length) {
      const cards = await db
        .select({ runId: sql<string>`${decisions.context}->>'runId'`, question: decisions.question, tier: decisions.tier })
        .from(decisions)
        .where(and(eq(decisions.kind, "permission"), eq(decisions.status, "open"), sql`${decisions.context}->>'runId' is not null`));
      for (const c of cards) if (c.runId && !waiters.has(c.runId)) waiters.set(c.runId, { question: c.question, tier: c.tier });
    }
    // BOS-1016: what each run is doing, from its own events (the runner_events_run index serves both queries),
    // so a run inside one long step is shown as that, not as stuck. `gotMessage`: a Boss Man message reached the
    // agent after it was told (steered mid-step, or at the end of its turn). `step`: the tool call it is in, if any.
    const activity = new Map<string, { gotMessage: boolean; step: { title: string; sinceMinutes: number } | null }>();
    for (const r of live) {
      const toldAt = new Date(told[r.runId] ?? since);
      const [got] = await db
        .select({ one: sql<number>`1` })
        .from(runnerEvents)
        .where(and(sql`(${runnerEvents.payload}->>'runId') = ${r.runId}`, eq(runnerEvents.type, "run.update"), sql`${runnerEvents.payload}->'update'->>'kind' = 'message_delivered'`, sql`${runnerEvents.payload}->'update'->>'text' like 'Message from Boss Man:%'`, gte(runnerEvents.receivedAt, toldAt)))
        .limit(1);
      // The newest tool events, newest first. Updates carry no call id, so the newest one says whether a step is
      // running; the step's title and start come from the run of pending/in-progress events it ends.
      const tools = await db
        .select({ payload: runnerEvents.payload, at: runnerEvents.occurredAt })
        .from(runnerEvents)
        .where(and(sql`(${runnerEvents.payload}->>'runId') = ${r.runId}`, eq(runnerEvents.type, "run.update"), sql`${runnerEvents.payload}->'update'->>'kind' in ('tool_call', 'tool_call_update')`))
        .orderBy(desc(runnerEvents.seq))
        .limit(20);
      const open = (p: unknown) => ["pending", "in_progress"].includes(String((p as { update?: { status?: unknown } }).update?.status));
      let step: { title: string; sinceMinutes: number } | null = null;
      if (tools[0] && open(tools[0].payload)) {
        let i = 0;
        while (i + 1 < tools.length && open(tools[i + 1]!.payload)) i++;
        const title = tools.slice(0, i + 1).map((t) => (t.payload as { update?: { title?: unknown } }).update?.title).find((t): t is string => typeof t === "string" && t.length > 0);
        step = { title: (title ?? "a tool").slice(0, 120), sinceMinutes: Math.max(0, Math.round((now().getTime() - new Date(tools[i]!.at).getTime()) / 60_000)) };
      }
      activity.set(r.runId, { gotMessage: !!got, step });
    }
    return live.map((r) => {
      const w = r.runId ? waiters.get(r.runId) : undefined;
      const own = r.runId ? told[r.runId] : undefined;
      return {
        ...(activity.get(r.runId) ?? { gotMessage: false, step: null }),
        runId: r.runId,
        companyId: r.companyId,
        agentId: r.agentId,
        agent: r.agentName,
        ticketId: r.ticketId,
        ticket: r.ticketRef,
        ticketTitle: r.ticketTitle,
        runningForMinutes: Math.max(0, Math.round((now().getTime() - new Date(r.startedAt).getTime()) / 60_000)),
        sinceWrapUpMinutes: Math.max(0, Math.round((now().getTime() - new Date(own ?? since).getTime()) / 60_000)),
        waitingOn: w ? { question: w.question, tier: w.tier } : null,
      };
    });
  }

  /** Every work run still going, as ids: whoever started before an ask and is still going gets told, once (BOS-988). */
  async function liveWorkRunIds(leavePassedHold = false) {
    const live = await db
      .select({ id: runs.id })
      .from(runs)
      .where(and(isNull(runs.endedAt), sql`${runs.purpose} is distinct from 'chat'`, sql`${runs.purpose} is distinct from 'reply'`, leavePassedHold ? sql`not ${runs.passedUpdateHold}` : undefined));
    return live.map((r) => r.id);
  }

  async function withdrawQuestion() {
    const closed = await db
      .update(decisions)
      .set({ status: "withdrawn", answeredAt: now(), dedupeKey: null })
      .where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'maintenance'`))
      .returning({ id: decisions.id, companyId: decisions.companyId });
    for (const c of closed) await notifyCeoPlansCardClosed(db, c.companyId, c.id, { how: "closed by Boss Man", detail: "the maintenance question no longer applies" });
  }

  /** Whether this runner still needs recreating in this drain. */
  function needsSwap(h: Hold, r: FleetRunner, swapped: Record<string, string>) {
    return h.kind === "settings" ? !swapped[r.slug] : !r.current;
  }

  /** What drain.json asks for: a setting change when it says so, else an image update. Unreadable or odd contents count as an update, as before. */
  function kindOf(text: string): HoldKind {
    try {
      const reason = (JSON.parse(text) as { reason?: unknown })?.reason;
      return reason === SETTINGS_REASON ? "settings" : reason === BUILDING_REASON ? "building" : "update";
    } catch {
      return "update";
    }
  }

  /**
   * BOS-1437 (DR-060): check workers run on other hosts, so this swap doesn't touch them, and a worker built from an older commit
   * than the runner sits idle until it is updated. The done card says so with the steps; empty when no worker is set up.
   */
  async function workerUpdateSteps(): Promise<string> {
    const rows = await db.select({ name: checkWorkers.name }).from(checkWorkers).where(eq(checkWorkers.enabled, true));
    if (!rows.length) return "";
    const names = rows.map((w) => w.name).join(", ");
    return ` Check workers are not swapped by this update and take no checks until they match (${names}). On each worker host: in its compose.yaml, replace the 40-character commit on the two lines marked "CHANGE THIS (commit)" with the new runner commit, and run docker compose up -d next to it (it rebuilds the worker by itself). The steps are in docs/34-check-workers.md; the Checks panel shows which workers are out of date.`;
  }

  /** `update`: set when a runner update (an image swap) ended, to how it ended; its watchers are woken (BOS-2755). */
  async function end(title: string, level: NotifyInput["level"], bodyIn: string, update?: "deployed" | "partial" | "failed", wrapLift?: string, notifyExtra?: { companyId?: string | null; decisionId?: string }) {
    let body = bodyIn;
    const h = await getHold(db);
    // BOS-2811: the lift line goes on the record before it is closed (a closed record takes no events). Fixed words only.
    if (h && (h.kind === "wrapup" || h.wrapSince)) {
      const how = update === "deployed" ? "update live" : update ? "update failed" : "cancelled by the owner";
      await history.event(h.since, wrapLift ?? (h.kind === "wrapup" ? `Wrap-up lifted (${how}): ${title}. ${bodyIn}` : `Wrap-up lifted (${how}): it ended with the runner update. Work has restarted.`));
    }
    // BOS-2056: a wrap-up that joined this update's hold ends with it, and the owner is told so once, here.
    // BOS-2672: one taken over from a wrap-up tied to a server update names both steps.
    if (h && h.kind !== "wrapup" && h.wrapSince) body = `${body} The wrap-up ${h.auto && !h.ownerPressedAt && !h.handedOverAt ? "Boss Man started" : "you asked for"}${h.tie?.server ? " (for the server update and this runner update)" : ""} ended with it: work has restarted.`;
    const last: LastUpdate = { at: now().toISOString(), startedAt: h?.since ?? null, ok: level !== "page", title, body, ...(h?.swapped ? { swapped: h.swapped } : {}) };
    await db.insert(settings).values({ key: MAINTENANCE_LAST_KEY, value: last }).onConflictDoUpdate({ target: settings.key, set: { value: last } });
    if (h) await history.close(h.since, { ok: last.ok, title, body, swapped: h.swapped, failed: h.failed });
    await db.delete(settings).where(eq(settings.key, MAINTENANCE_KEY));
    await withdrawQuestion();
    await deps.notify({ companyId: notifyExtra?.companyId ?? null, level, title, body, link: "#/settings/updates", ...(notifyExtra?.decisionId ? { decisionId: notifyExtra.decisionId } : {}) });
    // BOS-2755: after the hold is gone, so the watchers' wakes are not held by it. The commit is the home runner's image.
    if (update && deps.wake) {
      // BOS-3461: Boss Man's own runner image is recorded on its repo company (the oldest), not the one getting cards.
      const home = await oldestCompany(db);
      const commit = home ? ((await runnerImageCommit(db, home).catch(() => null)) ?? "") : "";
      await wakeUpdateWatchers(db, deps.wake, { what: "runner", commit, result: update, started: h ? new Date(h.since) : null, ended: now(), ...(h?.wrapSince ? { wrapUpAt: new Date(h.wrapSince) } : {}) }, deps.log);
    }
    // The agents that wrapped up for the update are woken again, as they were told they would be (BOS-574).
    if (h && deps.afterHold) await deps.afterHold(new Date(h.wrapSince ?? h.since), Object.keys({ ...h.startTold, ...wrapAsked(h) })).catch((err) => deps.log?.(`waking agents after the update failed: ${(err as Error).message}`));
    // Held wakes were only waiting; one pass starts them.
    await deps.tick();
  }

  /** BOS-2672: a wrap-up ends by itself, with the one notice wrap-up-words.ts gives for how it ended. */
  async function endWrap(e: WrapEnd) {
    const w = wrapUpEndWords(e, fmtTime(now()));
    const why = { in: "update live", failed: "update failed", cancelled: "update cancelled", "gave-up": "update gave up", standalone: "nothing was waiting for it" }[e.how];
    const blocker = e.how === "gave-up" ? e.why?.trim().replace(/\.$/, "") : null;
    const lift = blocker
      ? `Wrap-up lifted (${why}): ${blocker}. ${w.title}. ${w.body}`
      : e.how === "cancelled"
        ? `Wrap-up lifted (${why}): ${w.title}.`
        : `Wrap-up lifted (${why}): ${w.title}. ${w.body}`;
    await end(w.title, "note", w.body, undefined, lift);
  }

  /** The one question at a deadline. The key names the deadline, so "Keep waiting" earns a new one at the next. */
  async function askAtDeadline(h: Hold, n: number, inCompanies: number, checksN = 0) {
    // BOS-3461: the card goes to the company the owner chose to look after this server (the oldest by default).
    const homeId = await serverCompany(db, { notify: deps.notify });
    if (!homeId) return;
    const home = { id: homeId };
    // BOS-1377: the runs this card shows are the ones told at wrap-up that are still going; "Stop these" touches only them.
    // BOS-1807: every work run still going is listed and can be stopped from this card, told at wrap-up or not.
    const told = { ...h.startTold, ...wrapAsked(h) };
    const shown = await liveWorkRuns(db, h.wrapSince ?? h.since, told);
    const checks = await runnerChecks(db, now());
    // Each stop option shows whenever its work is still going (Brains's point 2), beside "Swap as soon as these finish".
    const options = [...(shown.length ? [STOP_THESE_CARRY_ON] : []), ...(checks.length ? [STOP_CHECKS_UPDATE_NOW] : []), ...(h.swapWhenDone ? [] : [SWAP_WHEN_DONE]), WAIT_TEN_MORE, CANCEL_RUNNER_UPDATE];
    const checkLine = (c: (typeof checks)[number]) => `${c.kind} check${c.ticket ? ` for ${c.ticket}` : ""} (${c.scope}): running ${c.runningForMinutes} min${c.usuallyMinutes === null ? ", no usual length known" : `, usually ${c.usuallyMinutes} min, about ${Math.max(0, c.usuallyMinutes - c.runningForMinutes)} min left`}`;
    const runLine = (r: (typeof shown)[number]) => `${r.agent ?? "an agent"} (${r.ticket ?? "no ticket"}): running ${r.runningForMinutes} min, an agent run has no usual length`;
    const stillGoing = [...checks.map(checkLine), ...shown.map(runLine)].map((l) => `- ${l}`).join("\n");
    // The swap is expected when the last check ends at its usual length; with runs going it cannot be forecast.
    const lefts = checks.map((c) => (c.usuallyMinutes === null ? null : Math.max(0, c.usuallyMinutes - c.runningForMinutes)));
    const forecastAt = !shown.length && lefts.length && lefts.every((m): m is number => m !== null) ? new Date(now().getTime() + Math.max(0, ...lefts) * 60_000) : null;
    const expected = shown.length ? "when the last run ends (agent runs have no fixed length)" : forecastAt ? `about ${fmtTime(forecastAt)} if the checks take their usual time` : "when the last check ends (no usual length is known)";
    const canSwap = !h.swapWhenDone && options.includes(SWAP_WHEN_DONE);
    const recommended = canSwap ? SWAP_WHEN_DONE : WAIT_TEN_MORE;
    const why = canSwap
      ? "nothing is stopped now. The work going finishes, then the runners swap by themselves"
      : forecastAt
        ? `the checks should finish about ${fmtTime(forecastAt)}; waiting lets them finish instead of starting again`
        : "the safe choice. Nothing is stopped; stopping the runs now loses what they haven't saved";
    const goAt = drainGoAheadAt(h);
    const swapLine = h.swapWhenDone ? `You chose "${SWAP_WHEN_DONE}", and the work is still going.` : `"${SWAP_WHEN_DONE}" keeps new runs and checks held and swaps by itself, with nothing more to press (for at most ${SWAP_WHEN_DONE_CAP_MINUTES} minutes).`;
    const stopText = [
      shown.length ? ` "Stop these and carry on" stops ${shown.map((r) => `${r.agent ?? "an agent"} (${r.ticket ?? "no ticket"})`).join(", ")}: anything they haven't saved is lost, and their tickets wake again after the update. No other run is touched.` : "",
      checks.length ? ` "Stop the checks and update now" ends ${checks.length === 1 ? "the check" : "the checks"} running on the runner; ${checks.length === 1 ? "it starts" : "they start"} again from the beginning after the update, so the time already spent is lost.` : "",
    ].join("");
    await db
      .insert(decisions)
      .values({
        companyId: home.id,
        kind: "approval",
        question: `The runner update has waited ${h.minutes} minutes and ${n ? `${n} run${n === 1 ? " is" : "s are"}` : ""}${n && checksN ? " and " : ""}${checksN ? `${checksN} check${checksN === 1 ? " is" : "s are"}` : ""} still going in ${inCompanies} compan${inCompanies === 1 ? "y" : "ies"}:\n${stillGoing}\nThe swap is expected ${expected}. ${swapLine}${stopText} Or wait ${DEADLINE_WAIT_MINUTES} more minutes, or cancel the runner update (the work going carries on). Until you answer, new runs and checks stay held; if you don't answer, the update goes ahead by itself at ${fmtTime(goAt)}: the runs still going are stopped (their tickets wake again after the update) and any check cut off starts again after the swap.`,
        options,
        recommendedOption: recommended,
        recommendedWhy: cleanRecommendedWhy(why),
        dedupeKey: `maintenance:${h.since}:${h.deadline}`,
        context: { type: "maintenance", since: h.since, runIds: shown.map((r) => r.runId) },
      })
      .onConflictDoNothing();
  }

  /**
   * BOS-1982: what the CEO's wake says the owner can do right now. Only a card that is open is named, with its own buttons;
   * under "Swap as soon as these finish" the first card is closed, so the wake says when the hold ends instead.
   */
  async function ceoWakeOptions(h: Hold): Promise<string> {
    const [card] = await db.select({ options: decisions.options }).from(decisions).where(and(eq(decisions.dedupeKey, `maintenance:${h.since}:${h.deadline}`), eq(decisions.status, "open")));
    const buttons = ((card?.options as string[] | undefined) ?? []).filter((o) => o !== WAIT_TEN_MORE);
    const ends = h.force ? "" : ` If the work is still going at ${fmtTime(drainGoAheadAt(h))}, the update goes ahead by itself then and stops it.`;
    if (buttons.length) return `The owner has a card open in Settings > Server and runner > Updates with these options: ${buttons.map((b) => `"${b}"`).join(", ")}.${ends}`;
    return `No question to the owner is open right now; the owner can cancel the update in Settings > Server and runner > Updates.${ends}`;
  }

  /**
   * Tells the message to every work run still going that this hold has not told yet, and answers with
   * runId -> when it was told, merged into the earlier ones. One pass, so two asks close together can't tell a
   * run twice (BOS-988). Returns nothing to merge when nobody was told.
   */
  async function tell(text: string, h: Hold, field: "startTold" | "wrapTold"): Promise<Record<string, string>> {
    // BOS-3731: the owner's wrap-up records who it was SENT to in wrapSent; wrapTold is set later, by the run's message_delivered.
    const into = field === "wrapTold" ? "wrapSent" : field;
    const already = field === "wrapTold" ? wrapAsked(h) : (h[field] ?? {});
    // BOS-2577: a run that passed the hold (urgent / fixes-live) is never told to wrap up: it keeps its own prompt line.
    const live = await liveWorkRunIds(true);
    const fresh = live.filter((id) => !already[id]);
    const nowIso = now().toISOString();
    const reached = deps.tellRuns ? await deps.tellRuns(text, fresh).catch((err) => (deps.log?.(`telling running agents to wrap up failed: ${(err as Error).message}`), [])) : (await deps.tellRunning?.(text).catch((err) => (deps.log?.(`telling running agents to wrap up failed: ${(err as Error).message}`), null)), fresh);
    const told = { ...(h[into] ?? {}) };
    for (const id of reached ?? fresh) told[id] = nowIso;
    // Kept on the saved hold, so a drain pass or another press sees who was already told. Read again first: a run's
    // message_delivered may have set wrapTold while the sends were going out, and a saved copy from before it would drop that.
    await save({ ...((await getHold(db)) ?? h), [into]: told });
    return told;
  }

  /**
   * BOS-3731: the runner reported `message_delivered` for a run. If the text is one of the owner's or Boss Man's wrap-up
   * messages and the hold is asking for a wrap-up, the run counts as told from now. Nothing else sets `wrapTold`: a send the
   * runner accepted proves nothing about an agent that can't be steered, whose message waits for its next step.
   * // leader-only
   */
  async function messageDelivered(runId: string, text: string) {
    if (!WRAP_UP_TEXTS.some((t) => text.startsWith(`Message from Boss Man: ${t}`))) return;
    const h = await getHold(db);
    if (!h?.wrapSince || h.wrapTold?.[runId]) return;
    await save({ ...h, wrapTold: { ...h.wrapTold, [runId]: now().toISOString() } });
  }

  /** Tells every work run still going this hold has not told yet, once; the hold was just saved. */
  async function tellOnce(text: string, h: Hold) {
    return tell(text, h, h.kind === "wrapup" ? "wrapTold" : "startTold");
  }

  /**
   * BOS-2404: swapInProgressUntil, leaving out the runners already dialled back in and any the launcher no longer lists.
   * If the launcher can't say, every recent recreate counts. Server-wide, like the banner; each company's chat screen
   * names its own runner's swap (chat.ts state()).
   */
  async function swappingUntil(h: Hold): Promise<Date | null> {
    if (!Object.keys(h.swapped ?? {}).length) return null;
    let notSwapping: ((slug: string) => boolean) | undefined;
    try {
      const fleet = await deps.fleet();
      const away = new Set<string>();
      for (const r of fleet) if (!r.companyId || !(await deps.connected(r.companyId))) away.add(r.slug);
      notSwapping = (slug) => !away.has(slug);
    } catch {
      // The launcher didn't answer: no runner is known to be back.
    }
    return swapInProgressUntil(h, now(), reconnectMs, notSwapping);
  }

  /**
   * BOS-2672: the update chain now, or null when it can't be read this pass (a tied step must never look "ended" because
   * a read failed). With no source wired, nothing is under way.
   */
  async function chainNow(tied: string | null): Promise<UpdateChain | null> {
    if (!deps.updateChain) return EMPTY_CHAIN;
    try {
      return await deps.updateChain(tied);
    } catch (err) {
      deps.log?.(`wrap-up: reading the update chain failed: ${(err as Error).message}`);
      return null;
    }
  }

  // lost on restart, harmless because it only spaces out autoWrap's chain reads (a restart reads at once).
  let autoCheckedAt = 0;
  // lost on restart, harmless because it only spaces out image-install outdated-runner checks (a restart checks at once).
  let imageCheckedAt = 0;
  // lost on restart, harmless: per-slug backoff when an automatic idle-runner recreate fails (so a broken runner is not hammered every 30 s).
  const imageRetry = new Map<string, { n: number; next: number }>();
  const imageCheckEveryMs = deps.imageCheckEveryMs ?? IMAGE_RUNNER_CHECK_EVERY_MS;
  /**
   * BOS-5186: on an image install, once the updater finishes its 15-minute watch and moves release-current.json to the new
   * release, the launcher reports `current: false` for runners still on the previous image. Recreate ONLY idle runners
   * (no maintenance hold, no WRAP_UP, no new-run blocking, never cutting off a busy run even past 60 minutes). Busy
   * runners are skipped and picked up on a later pass once they go idle (or if the owner presses Update runners).
   */
  async function autoImageRunnerUpdate(): Promise<void> {
    const version = deps.imageInstallVersion?.()?.trim() || null;
    if (!version) return;
    const t = now().getTime();
    if (t - imageCheckedAt < imageCheckEveryMs) return;
    imageCheckedAt = t;
    const fleet = await deps.fleet().catch(() => null);
    if (!fleet?.length) return;
    const outdated = fleet.filter((r) => r.current === false);
    const outdatedSlugs = new Set(outdated.map((r) => r.slug));
    for (const slug of imageRetry.keys()) if (!outdatedSlugs.has(slug)) imageRetry.delete(slug);
    if (!outdated.length) return;

    const isCompanyBusy = async (companyId: string): Promise<boolean> => {
      const [liveRuns, liveChecks, landings] = await Promise.all([
        runsByCompany(db, false),
        checkJobsByCompany(db, true, now()),
        landing(),
      ]);
      return (liveRuns.get(companyId) ?? 0) > 0 || (liveChecks.get(companyId) ?? 0) > 0 || (landings.get(companyId) ?? 0) > 0;
    };

    for (const r of outdated) {
      if (await getHold(db)) return;
      const retry = imageRetry.get(r.slug);
      if (retry && now().getTime() < retry.next) continue;
      if (r.companyId && (await isCompanyBusy(r.companyId))) continue;

      let timer: NodeJS.Timeout | undefined;
      const settledInTime = await Promise.race([
        deps.settled().then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), deps.settleWaitMs ?? SETTLE_WAIT_MS);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      if (!settledInTime) continue;

      // Re-check after settled() so a run, check, chat or merge launching mid-pass is never cut off.
      if (await getHold(db)) return;
      if (r.companyId && (await isCompanyBusy(r.companyId))) continue;

      try {
        if (r.companyId) await expectRestart(db, r.companyId, "update", now());
        deps.log?.(`image-update: runner ${r.slug} is idle on an older image (server ${version}); recreating on the new image`);
        await deps.recreate(r.slug); // leader-only
        imageRetry.delete(r.slug);
      } catch (err) {
        const why = (err as Error).message;
        const n = (imageRetry.get(r.slug)?.n ?? 0) + 1;
        const delayMs = swapRetryMs * 2 ** Math.min(n - 1, 5);
        imageRetry.set(r.slug, { n, next: now().getTime() + delayMs });
        deps.log?.(`image-update: could not recreate idle runner ${r.slug} (try ${n}): ${why}`);
      }
    }
  }
  /**
   * BOS-2786: starts Boss Man's own wrap-up when a runner update is queued behind a trial (update-chain.ts autoWrapDue),
   * unless the owner cancelled it for that press. Only called with no hold on, so an owner's wrap-up, a build or a drain
   * already under way is never replaced. A chain that can't be read starts nothing.
   */
  async function autoWrap(): Promise<void> {
    // The chain read touches the host's files; with no hold on, once every AUTO_WRAP_EVERY_MS is plenty for a 15-minute trial.
    const t = now().getTime();
    if (t - autoCheckedAt < AUTO_WRAP_EVERY_MS) return;
    autoCheckedAt = t;
    const chain = await chainNow(null);
    if (!chain?.runner) return;
    const [off] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, AUTO_WRAP_OFF_KEY));
    const due = autoWrapDue(chain, now(), { offFor: typeof off?.value === "string" ? off.value : null, leadMin: AUTO_WRAPUP_TELL_LEAD_MIN });
    if (!due) return;
    deps.log?.(`wrap-up: Boss Man starts its own wrap-up for the runner update queued behind the trial ending ${due.startsAt}; agents are asked to finish at ${due.tellAt}`);
    await self.start({ kind: "wrapup", auto: due });
  }

  const self = {
    /** BOS-2408: the past holds, newest first. */
    history: (limit?: number) => history.list(limit),

    /** BOS-3731: a run's message_delivered came in; a wrap-up text counts it as told. */
    messageDelivered,

    /** Turns the hold on. Idempotent: a second call returns the hold that is already on. // leader-only */
    async start(opts: { reason?: string; minutes?: number; kind?: HoldKind; auto?: AutoWrap; why?: string } = {}): Promise<Hold> {
      const kind = opts.kind ?? "update";
      const have = await getHold(db);
      if (have) {
        // BOS-2786: the owner presses "Ask agents to wrap up" during Boss Man's own wrap-up: it becomes theirs and every
        // running agent is told now (not at Boss Man's later time). Same hold, same tie, same end: nothing to fight.
        if (kind === "wrapup" && have.kind === "wrapup" && have.auto && !opts.auto && !have.ownerPressedAt) {
          const t = now().toISOString();
          const up: Hold = { ...have, ownerPressedAt: t, auto: { ...have.auto, tellAt: Date.parse(have.auto.tellAt) < Date.parse(t) ? have.auto.tellAt : t } };
          await save(up);
          const sent = await tell(WRAP_UP_ASKED, up, "wrapTold");
          return { ...up, wrapSent: sent };
        }
        // BOS-1955: the image is built and the real drain asks: it takes over the early hold and KEEPS its start, so the
        // hard cap and the "waited too long" clock count from when new work was first held. Its own wait starts now.
        if ((kind === "update" || kind === "settings") && have.kind === "building") {
          const minutes = opts.minutes ?? (deps.drainMinutes ?? 30);
          const up: Hold = { ...have, kind, reason: kind === "settings" ? SETTINGS_REASON : "runner update", minutes, deadline: new Date(now().getTime() + minutes * 60_000).toISOString() };
          await save(up);
          if (opts.why) await history.event(up.since, `Why: ${opts.why}`); // BOS-4330: a takeover keeps what asked for it too
          if (kind === "update") await history.drainBegins(up.since);
          await tellOnce(kind === "settings" ? WRAP_UP_SETTINGS : WRAP_UP, up);
          return (await getHold(db)) ?? up;
        }
        // A building hold asked for again, or while another hold is on: that one already holds.
        // A re-run's request refreshes the old building hold's deadline (keeps `since`), so it can't lift mid-build.
        if (kind === "building") {
          if (have.kind !== "building") return have;
          const up: Hold = { ...have, deadline: new Date(now().getTime() + have.minutes * 60_000).toISOString() };
          await save(up);
          return (await getHold(db)) ?? up;
        }
        // The owner's wrap-up asked for while an update or setting change is waiting (BOS-988): the update is exactly
        // when they need it, so it joins the hold instead of being refused. The update keeps its own kind, start and
        // deadline, so it still goes ahead by itself when the runs end; the wrap-up adds only its ask, its timeout and
        // who it told. Runs already told keep their time, so pressing again tells only the runs that came after.
        if (kind === "wrapup" && have.kind !== "wrapup") {
          const asked = have.wrapSince ?? now().toISOString();
          const up: Hold = { ...have, wrapSince: asked, wrapNotRespondingAfter: WRAPUP_NOT_RESPONDING_MINUTES, forUpdate: "runner" };
          await save(up);
          const sent = await tell(WRAP_UP_DURING_UPDATE, up, "wrapTold");
          await noteWrap({ ...up, wrapSent: sent });
          return { ...up, wrapSent: sent };
        }
        // A setting change asked for during an image update: recreate every runner from now on, including any
        // already swapped, since they were made with the old settings. The recreate also puts them on the new image.
        if (kind === "settings" && have.kind !== "settings") {
          const up: Hold = { ...have, kind, reason: SETTINGS_REASON, swapped: {} };
          await save(up);
          // BOS-4360: what asked for the setting change, kept in the update's record (Settings → Updates).
          if (opts.why) await history.event(up.since, `Setting change asked for during this hold: ${opts.why}`);
          return up;
        }
        // A real update asked for while the owner's wrap-up hold is on (BOS-929): the update takes over, since it
        // carries the same "nothing new starts" and lifts by itself when the runners are swapped. Its own
        // start message goes out below, so an agent that missed the wrap-up is told again by the update.
        if ((kind === "update" || kind === "settings") && have.kind === "wrapup") {
          // BOS-2672: the wrap-up's ask, its tie and who it told are kept, so the screen still names the update it was
          // pressed for while the runners swap, and the swap's end says the wrap-up ended with it (they used to be dropped).
          const up: Hold = { ...have, kind, reason: kind === "settings" ? SETTINGS_REASON : "runner update", since: now().toISOString(), wrapSince: have.wrapSince ?? have.since, wrapNotRespondingAfter: have.wrapNotRespondingAfter ?? WRAPUP_NOT_RESPONDING_MINUTES, forUpdate: "runner" };
          // The wrap-up's own record ends here (its start time is the key); the update opens a new one below.
          await history.close(have.since, { ok: true, title: "Taken over by a runner update (the wrap-up carries on as part of it)", body: "" });
          await save(up);
          if (opts.why) await history.event(up.since, `Why: ${opts.why}`);
          if (kind === "update") await history.drainBegins(up.since);
          await noteWrap(up);
          await tellOnce(kind === "settings" ? WRAP_UP_SETTINGS : WRAP_UP, up);
          return up;
        }
        return have;
      }
      // A wrap-up has no deadline: nothing is waiting on a swap, so it never asks "stop them now?". The panel's
      // "still going" timeout is only a flag for the owner (WRAPUP_NOT_RESPONDING_MINUTES).
      const minutes = opts.minutes ?? (kind === "building" ? BUILD_HOLD_MAX_MINUTES : kind === "wrapup" ? WRAPUP_NOT_RESPONDING_MINUTES : (deps.drainMinutes ?? 30));
      const t = now();
      if (kind === "building") {
        // Nobody is told to stop: runs going carry on, only new starts wait. The deadline is the hold's own limit.
        const b: Hold = { reason: "building the new runner image", kind, since: t.toISOString(), deadline: new Date(t.getTime() + minutes * 60_000).toISOString(), minutes };
        await save(b);
        await deps.notify({ companyId: null, level: "note", title: "Runner update building: new work held", body: `The new runner image is being built and checked. New runs and checks wait from now, so the swap does not have to wait for work that starts during the build. Runs already going carry on. If the build fails the hold lifts by itself; it also lifts after ${minutes} minutes at the latest. You can cancel it in Settings > Server and runner > Updates.`, link: "#/settings/updates" });
        return b;
      }
      // BOS-2672 (RCA-011): a wrap-up is tied to every step of the update under way when it is pressed: the server update
      // at any stage (approved, going in, on trial, handing over) and a runner update queued or under way. BOS-2058 tied it
      // only to a server update waiting for a quiet machine, so on 26 Nov a press while the update was going in read "none".
      const tie = kind === "wrapup" ? stepTie({}, (await chainNow(null)) ?? EMPTY_CHAIN, t, { buildMaxMin: BUILD_HOLD_MAX_MINUTES }).tie : undefined;
      const forUpdate = forUpdateOf(tie);
      // BOS-2786: Boss Man's own wrap-up (step's autoWrap) is only ever for a runner update; the owner's keeps its words.
      const auto = kind === "wrapup" ? opts.auto : undefined;
      const h: Hold = { reason: opts.reason ?? (kind === "settings" ? SETTINGS_REASON : kind === "wrapup" ? (auto ? "Boss Man is wrapping up for the runner update" : forUpdate !== "none" ? `asking agents to wrap up for the ${forUpdate} update` : "asking agents to wrap up") : "runner update"), kind, since: t.toISOString(), deadline: new Date(t.getTime() + minutes * 60_000).toISOString(), minutes, ...(kind === "wrapup" ? { forUpdate, tie, wrapSince: t.toISOString(), ...(auto ? { auto } : {}) } : {}) };
      await save(h);
      if (kind === "update") await history.drainBegins(h.since);
      // BOS-4360: on 17 Dec nobody could say which setting the 04:49 recreate applied. The caller says what is off, and it is
      // kept in the update's record (Settings → Updates) and in the note below.
      if (opts.why) await history.event(h.since, `Why: ${opts.why}`);
      const said = kind === "settings" ? WRAP_UP_SETTINGS : kind === "wrapup" ? (auto ? WRAP_UP_AUTO : WRAP_UP_ASKED) : WRAP_UP;
      // Boss Man's own wrap-up asks agents to finish only from its tellAt (the wrapup pass in step tells them then).
      const later = !!auto && Date.parse(auto.tellAt) > t.getTime();
      const told = later ? {} : kind === "wrapup" ? await tell(said, h, "wrapTold") : await tell(said, h, "startTold");
      if (kind === "wrapup") await noteWrap({ ...h, wrapSent: told });
      await deps.notify({
        companyId: null,
        level: "note",
        title: kind === "settings" ? "Setting change pending: waiting for runs to finish" : auto ? "Boss Man is wrapping up for the runner update" : kind === "wrapup" ? "Agents asked to wrap up" : "Update pending: waiting for runs to finish",
        body: auto
          ? `The runner update you queued starts when the server update's trial ends (${fmtTime(new Date(auto.startsAt))}). ${later ? `New checks are held from now. Agents keep working until ${fmtTime(new Date(auto.tellAt))}: then running agents are asked to finish their step and stop cleanly, and new runs are held` : "New runs and checks are held from now, and running agents were asked to finish their step and stop cleanly"}; urgent work and live fixes still start. It lifts by itself when the runners are updated, or if the update is switched back or cancelled. Nothing for you to press.`
          : kind === "wrapup"
            ? `Every running agent was asked to finish its step and stop cleanly. Nothing new starts in any company until you cancel the wrap-up or the update it was for finishes. Runs still going after ${minutes} minutes are only flagged, never stopped for you.`
            : `Nothing new starts in any company. Each runner is ${kind === "settings" ? "recreated with the new settings" : "swapped"} as its company goes idle. If runs are still going after ${minutes} minutes, you will be asked.${opts.why ? ` Why: ${opts.why}` : ""}`,
        link: "#/settings/updates",
      });
      return kind === "wrapup" ? { ...h, wrapSince: h.since, wrapNotRespondingAfter: WRAPUP_NOT_RESPONDING_MINUTES, wrapSent: told } : { ...h, startTold: told };
    },

    /** What the banner shows. */
    async status() {
      const h = await getHold(db);
      const [l] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, MAINTENANCE_LAST_KEY));
      const last = (l?.value ?? null) as LastUpdate | null;
      // A past failure is history once every runner is connected on the new image: say so, not the old problem.
      let healthy = false;
      if (!h && last && !last.ok) {
        try {
          const fleet = await deps.fleet();
          healthy = fleet.length > 0 && (await Promise.all(fleet.map(async (r) => r.current === true && !!r.companyId && (await deps.connected(r.companyId))))).every(Boolean);
        } catch {
          healthy = false;
        }
      }
      if (!h) return last && !last.ok ? { on: false as const, last, healthy } : { on: false as const, last };
      // BOS-1600 (criterion A): the same runnerBusy result the swap's own drain waits on, so text and swap never disagree.
      const busyNow = await runnerBusy(db, true, now());
      const active = busyNow.runs;
      const runsTotal = busyNow.runsTotal;
      // BOS-1600: the checks on a runner that a swap waits on (not those on a check worker), so the banner can name them.
      // A "stop the checks and update now" answer (force) means nothing is waited for any more.
      // BOS-2786: a wrap-up tied to a runner update names the runner's checks too: the swap after it waits for them.
      // BOS-4473: one tied to a server update not live yet names the checks its quiet wait counts (holdWaitChecks).
      const waitChecks = await holdWaitChecks(db, h, now(), gateRunning());
      const checksList = waitChecks.list;
      // BOS-1951: merges going into main (being pushed, or just passed: countedLandings) hold the swap too, so the banner names them.
      // Not for a wrap-up hold: it swaps nothing. The same count the drain waits on, so text and swap never disagree.
      const mergeIds = h.kind === "wrapup" || h.kind === "building" || !deps.landingMergeIds ? [] : await deps.landingMergeIds().catch(() => [] as string[]);
      const mergesList = mergeIds.length
        ? await db
            .select({ ticket: sql<string | null>`case when ${tickets.number} is null then null else coalesce(nullif(c."ticket_prefix", ''), 'T') || '-' || ${tickets.number}::text end` })
            .from(tickets)
            .leftJoin(sql`"companies" c`, sql`c."id" = ${tickets.companyId}`)
            .where(inArray(tickets.id, mergeIds))
        : [];
      const mergesN = Math.max(mergeIds.length, mergesList.length);
      // Nothing named is going and the swap still has not happened: late and unnamed (see unknownWait).
      const unknown = h.kind !== "building" && runsTotal === 0 && checksList.length + waitChecks.extra === 0 && mergesN === 0 && unknownWait(h, now(), reconnectMs);
      // BOS-1955: a building hold is never "swapping": nothing is built yet.
      const forecast = h.kind === "building" ? { phase: "waiting" as const, expectedFinishAt: null, overdue: false } : drainForecast({ runs: runsTotal, checks: checksList, deadline: h.deadline, now: now(), merges: mergesN, unknownWait: unknown });
      // BOS-2404: the chat is open through every hold; it waits only while a runner is being recreated and not back yet.
      const swapUntil = await swappingUntil(h);
      // BOS-2479: the checks on a check worker, which the drain lets run and never waits for (BOS-2108), named so the owner
      // doesn't read them as what the update waits on (24 Nov 10:24). And the latest time it goes ahead: the drain's own end,
      // or the end of the last push being waited for, if later. Not for a wrap-up or a build: neither swaps on a timer.
      const swaps = h.kind !== "wrapup" && h.kind !== "building";
      const workerChecksList = swaps ? (await workerChecks(db)).map(({ ticket, kind, scope }) => ({ ticket, kind, scope })) : [];
      const landingEnd = swaps && mergesN > 0 && deps.landingEndsAt ? await deps.landingEndsAt().catch(() => null) : null;
      const goAheadAt = swaps ? new Date(Math.max(drainGoAheadAt(h).getTime(), landingEnd ? Date.parse(landingEnd) : 0)).toISOString() : null;
      const base = { on: true as const, kind: h.kind ?? "update", reason: h.reason, since: h.since, deadline: h.deadline, ...forecast, runs: runsTotal, companies: active.size, chatOpen: !swapUntil, chatBackBy: swapUntil?.toISOString() ?? null, blocking: holdBlocksStarts(h, now()), checks: checksList.length + waitChecks.extra, checksList, merges: mergesN, mergesList, workerChecksList, goAheadAt, unknownWait: unknown, last };
      // The wrap-up panel's list (BOS-929): each work run still going, with its ticket and a run waiting on an open
      // permission card named as waiting for an answer (Brains's part B), so it is never called "not responding".
      // A wrap-up asked for while an update waits (BOS-988) keeps the update's kind but carries the ask, so it shows
      // the same list here; each run's own "asked N min ago" comes from when it was told.
      if (h.kind !== "wrapup" && !h.wrapSince) return base;
      const wrapSince = h.wrapSince ?? h.since;
      // BOS-2786: under Boss Man's own wrap-up a run not told yet is asked at tellAt, so its line says when, not "asked 0 min ago".
      const askLater = h.auto && Date.parse(h.auto.tellAt) > now().getTime() ? h.auto.tellAt : null;
      const asked = wrapAsked(h);
      const list = (await liveWorkRuns(db, wrapSince, asked)).map((r) => (askLater && !asked[r.runId] ? { ...r, sinceWrapUpMinutes: 0, askAt: askLater } : r));
      return {
        ...base,
        wrapAsked: true,
        // BOS-2056: which update the wrap-up is for, and since when, so the banner and status box can name it.
        wrapSince,
        wrapForUpdate: h.kind === "wrapup" ? (h.forUpdate ?? "none") : "runner",
        // BOS-2672: the chain it is tied to, which the banner and the status box both word with wrapUpWords.
        // BOS-2786: Boss Man's own wrap-up says so, with when agents are asked to finish, until the owner presses too.
        wrapTie: (h.kind === "wrapup"
          ? tieView(h.tie, wrapSince, { liftsAt: new Date(Date.parse(wrapSince) + STANDALONE_WRAPUP_MS).toISOString(), auto: h.auto && !h.ownerPressedAt ? h.auto : null })
          : tieView(h.tie, wrapSince, { swapping: true })) satisfies WrapTieView,
        ...(h.kind === "wrapup" ? { minutes: h.minutes } : {}),
        notRespondingAfter: h.wrapNotRespondingAfter ?? WRAPUP_NOT_RESPONDING_MINUTES,
        runsList: list,
      };
    },

    /**
     * "Stop the checks and update now" (BOS-1600): the owner's choice when only checks on a runner are left. The swap
     * then ignores them; each one goes back in line and starts again from the beginning once its runner is back.
     * Refused while agent runs are still going (those have their own wrap-up) and when no check is waited on. // leader-only
     */
    async updateNow(): Promise<{ ok: true } | { ok: false; reason: "no_update" | "agents_running" | "no_checks" }> {
      const h = await getHold(db);
      if (!h || h.kind === "wrapup" || h.kind === "building") return { ok: false, reason: "no_update" };
      const busy = await runnerBusy(db, true, now());
      if (busy.runsTotal > 0) return { ok: false, reason: "agents_running" };
      if (busy.checksTotal === 0) return { ok: false, reason: "no_checks" };
      await save({ ...h, force: true });
      return { ok: true };
    },

    /** Lifts the hold without finishing the swap; runners already swapped stay on the new image. // leader-only */
    async cancel() {
      const h = await getHold(db);
      if (!h) return false;
      // BOS-2786: the owner cancelled a wrap-up while a runner update is queued: Boss Man does not start its own wrap-up
      // again for that press. BOS-2808: whoever started the hold. The press is read as autoWrap reads it, so the marker
      // matches what autoWrapDue compares (an owner hold's tie may carry a stand-in queuedAt); Boss Man's own hold names
      // its press when the chain can't be read.
      let off: string | null = null;
      if (h.kind === "wrapup") {
        const r = (await chainNow(null))?.runner;
        off = r?.stage === "queued" ? (r.queuedAt ?? "") : h.auto ? (h.auto.queuedAt ?? "") : null;
        if (off !== null) await db.insert(settings).values({ key: AUTO_WRAP_OFF_KEY, value: off }).onConflictDoUpdate({ target: settings.key, set: { value: off } });
      }
      if (h.kind === "wrapup" && off !== null) await end("Wrap-up cancelled", "note", "New runs start again. Boss Man won't wrap up again for this runner update: it now waits for the work going to finish, as before. Agents that ended cleanly are woken on their tickets.");
      else if (h.kind === "wrapup") await end("Wrap-up cancelled", "note", "New runs start again. Agents that were still going finish on their own; any that ended cleanly are woken on their tickets.");
      else if (h.kind === "building") await end("Runner update build hold cancelled", "note", "New runs start again. If the image build is still going, the swap will wait for work again once it is built.");
      else await end("Runner update cancelled", "note", "New runs start again. Runners not swapped yet still run the old image; start the update again when you like.");
      return true;
    },

    /**
     * "Cancel wrap-up" (BOS-988) while an update is waiting: only the owner's ask is taken back, so the update keeps
     * waiting and goes ahead as normal when the runs end. The runs were already told once and are not told again.
     * With no update, this is the same as cancel(): the whole wrap-up hold goes. // leader-only
     */
    async cancelWrap() {
      const h = await getHold(db);
      if (!h) return false;
      if (h.kind === "wrapup") return self.cancel();
      if (!h.wrapSince) return false;
      const { wrapSince: _s, wrapNotRespondingAfter: _n, wrapTold: _t, wrapSent: _w, ...rest } = h;
      await save(rest);
      await history.event(h.since, "Wrap-up lifted (cancelled by the owner): the update keeps waiting. New runs start again once it is in.");
      return true;
    },

    /**
     * "Stop N and carry on with the update" (BOS-1238): which of the runs the owner was shown may be stopped. The
     * scope is fixed here, not by the page: only runs that were told to wrap up (`wrapTold`), only once the hold's
     * deadline has passed, and only those still going now. A run that has since ended is skipped; an id that was
     * never told is never returned, whatever the request says. It stops nothing itself: the caller ends each id
     * through the same per-run stop as BOS-929's Stop this run.
     */
    async stragglers(shown: string[]): Promise<{ ok: true; ids: string[]; skipped: number } | { ok: false; reason: "no_wrapup" | "too_early" }> {
      const h = await getHold(db);
      if (!h || !(h.kind === "wrapup" || h.wrapSince)) return { ok: false, reason: "no_wrapup" };
      if (now() < new Date(h.deadline)) return { ok: false, reason: "too_early" };
      const told = new Set(Object.keys(wrapAsked(h)));
      const asked = [...new Set(shown)].filter((id) => told.has(id));
      if (!asked.length) return { ok: true, ids: [], skipped: shown.length };
      const live = await db.select({ id: runs.id }).from(runs).where(and(inArray(runs.id, asked), isNull(runs.endedAt)));
      const ids = live.map((r) => r.id);
      return { ok: true, ids, skipped: shown.length - ids.length };
    },

    /**
     * Stops exactly these runs through the per-run Stop (BOS-1377; BOS-1238's button calls this too): only ids the hold
     * told at wrap-up that are still going are stopped, so a run that ended since is skipped and a run that started later
     * is never touched. No lane pause, no ticket moves, no dropped wakes: the stopped tickets wake after the hold lifts.
     * Answers which runs it stopped and which it skipped. // leader-only
     */
    async stopRuns(runIds: string[], cardRunIds: string[] = []) {
      const h = await getHold(db);
      // `cardRunIds` are the runs the owner's deadline card listed (written by askAtDeadline, never by a request), BOS-1807.
      const told = new Set([...Object.keys(h?.startTold ?? {}), ...Object.keys(h ? wrapAsked(h) : {}), ...cardRunIds]);
      const stopped: string[] = [];
      const skipped: string[] = [];
      const going = new Set(await liveWorkRunIds());
      for (const id of new Set(runIds)) {
        if (!told.has(id) || !going.has(id) || !deps.cancelRun) {
          skipped.push(id);
          continue;
        }
        try {
          await deps.cancelRun(id);
          stopped.push(id);
        } catch (err) {
          skipped.push(id); // it ended just now, or could not be stopped: the rest are still tried
          deps.log?.(`wrap-up stop: run ${id} was not stopped: ${(err as Error).message}`);
        }
      }
      return { stopped, skipped };
    },

    /** The owner's answer to the deadline question. `ctx.runIds` are the runs the card listed (BOS-1377). */
    async answered(answer: string, ctx: { runIds?: string[] } = {}) {
      const h = await getHold(db);
      if (!h) return;
      // A wrap-up never asks the deadline question, so its answers are for an old card: nothing to do.
      if (h.kind === "wrapup" || h.kind === "building") return;
      const later = (minutes: number) => new Date(now().getTime() + minutes * 60_000).toISOString();
      if (answer === STOP_THESE_CARRY_ON) {
        await self.stopRuns(ctx.runIds ?? [], ctx.runIds ?? []);
        // Give the stops time to land; the hold keeps new runs out meanwhile and asks again if some are still going.
        await save({ ...(await getHold(db) ?? h), deadline: later(DEADLINE_WAIT_MINUTES) });
      } else if (answer === SWAP_WHEN_DONE) {
        // BOS-1982: the answer holds for at most SWAP_WHEN_DONE_CAP_MINUTES; one more question comes half way, with the stop options.
        await save({ ...h, swapWhenDone: true, swapWhenDoneAt: now().toISOString(), deadline: later(SWAP_WHEN_DONE_CAP_MINUTES / 2) });
      }
      else if (answer === STOP_CHECKS_UPDATE_NOW) {
        // BOS-1807: checks are not waited for; runs still going are (and the card asks again about them at the new deadline).
        await save({ ...h, ignoreChecks: true, deadline: later(DEADLINE_WAIT_MINUTES) });
      } else if (answer === WAIT_TEN_MORE) await save({ ...h, deadline: later(DEADLINE_WAIT_MINUTES) });
      else if (answer === CANCEL_RUNNER_UPDATE || answer === CANCEL_UPDATE) await self.cancel();
      // Cards raised before BOS-1377 keep their old meanings.
      else if (answer === STOP_AND_UPDATE) await save({ ...h, force: true });
      else await save({ ...h, deadline: later(h.minutes) });
    },

    /**
     * One pass of the drain, called every few seconds. // leader-only: phase 3 runs this on the leader alone.
     * It starts a drain when update-runner.sh asked for one, swaps each idle company's runner,
     * asks at the deadline, and lifts the hold once every runner is on the new image.
     */
    async step() {
      let asked: HoldKind | null = null;
      if (trigger && (await stat(trigger).then(() => true, () => false))) {
        // The file's existence is the request; its "reason" says whether it is a setting change (BOS-594).
        asked = kindOf(await readFile(trigger, "utf8").catch(() => ""));
        await rm(trigger, { force: true });
        if (asked === "building") await history.build(true);
      }
      // BOS-1955: update-runner.sh's build failed: lift its early hold. Only a building hold: a real drain, a settings
      // change and a wrap-up are never ended by this file, so a stale one can't cut off a swap that is under way.
      if (cancelTrigger && (await stat(cancelTrigger).then(() => true, () => false))) {
        await rm(cancelTrigger, { force: true });
        if (asked !== "update") await history.build(false);
        // Both files in one pass (a build that failed fast): the cancel wins, so no hold starts that nothing would end.
        if (asked === "building") asked = null;
        const cur = await getHold(db);
        if (cur?.kind === "building" && asked !== "update" && asked !== "settings") await end("Runner update build stopped", "note", "The new runner image was not built, so nothing is swapped. New runs have started again.");
        // BOS-2610: a wrap-up tied to this build ends with it: the update failed, so nothing is waiting any more.
        else if (cur?.kind === "wrapup" && cur.tie?.runner?.buildingSince && asked !== "update" && asked !== "settings") await endWrap({ how: "failed", step: "runner" });
      }
      let h = await getHold(db);
      // A real update or setting change takes over a wrap-up hold here too, not only from the button (BOS-929): its
      // trigger file must end the wrap-up and swap, or new work stays held until the owner cancels by hand.
      // BOS-1955: it takes over a building hold the same way, but keeps that hold's start.
      const takesOver = !!h && (h.kind === "wrapup" || h.kind === "building") && (asked === "update" || asked === "settings");
      const refreshes = asked === "building" && h?.kind === "building";
      if (asked && (!h || (asked === "settings" && h.kind !== "settings") || takesOver || refreshes)) {
        await self.start({ kind: asked });
        // Re-read, so the hold carries who its start message already reached (BOS-988): the pass below tells the rest.
        h = await getHold(db);
      }
      if (!h) {
        // BOS-2408: no live hold, so a record still open is one that lost its end (a restart): close it, don't leave it open.
        await history.closeOrphans("runner");
        // BOS-2786: a runner update queued behind a trial gets Boss Man's own wrap-up, so the host is quiet when the trial
        // ends without the owner pressing anything. The same wrap-up as the owner's button: same hold, tie and ends.
        await autoWrap();
        // BOS-5186: on an image install, swap idle runners still on the previous release's image without starting a drain hold.
        if (!(await getHold(db))) await autoImageRunnerUpdate();
        return;
      }
      // BOS-1955: the early hold ends by itself when the build never reached a drain (the script was killed, a host reboot).
      if (h.kind === "building") {
        if (now() >= new Date(h.deadline)) await end("Runner update build hold ended", "note", `The new image was not ready within ${h.minutes} minutes, so new runs have started again. Press Build and update runners again when you like.`);
        return;
      }

      // A wrap-up hold (BOS-929) swaps nothing and asks nothing: it only keeps new runs from starting until the
      // owner cancels it, or a real update takes it over in start() above. The scheduler's hold already does that.
      if (h.kind === "wrapup") {
        // BOS-2672 (RCA-011): the wrap-up follows the update chain it is tied to (update-chain.ts stepTie): a step that
        // starts now joins it (update-runner.sh's "building" request is the runner build starting), and it ends when the
        // last step is in, or at once when one fails, is cancelled or gives up. Tied to nothing, it lifts after an hour.
        // It never waits for a press. A chain that can't be read this pass changes nothing.
        const t = now();
        const chain = await chainNow(h.tie?.server?.decisionId ?? null);
        if (chain) {
          const r = stepTie(h.tie ?? {}, chain, t, { building: asked === "building", buildMaxMin: BUILD_HOLD_MAX_MINUTES });
          if (r.end) return endWrap(r.end);
          const next: Hold = { ...h, tie: r.tie, forUpdate: forUpdateOf(r.tie) };
          if (JSON.stringify(next) !== JSON.stringify(h)) {
            await save(next);
            await noteWrap(next);
          }
          h = next;
          // BOS-3963: the owner's wrap-up for a server update that is now live, with a runner update queued behind its
          // trial, becomes Boss Man's own for that runner update: agents start again now and are asked to finish only
          // AUTO_WRAPUP_TELL_LEAD_MIN before the trial ends (holdBlocksStarts). New checks stay held, as under any wrap-up.
          // With the trial already over, or the owner's cancel marker on this press, it stays the owner's, as before.
          if (handsOverAtGoLive(h.tie, h)) {
            const [off] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, AUTO_WRAP_OFF_KEY));
            const due = autoWrapDue(chain, t, { offFor: typeof off?.value === "string" ? off.value : null, leadMin: AUTO_WRAPUP_TELL_LEAD_MIN });
            if (due) {
              const live = h.tie?.server?.liveAt;
              h = { ...h, auto: due, handedOverAt: t.toISOString(), reason: "Boss Man is wrapping up for the runner update" };
              await save(h);
              await noteWrap(h);
              deps.log?.(`wrap-up: the server update is live, so the owner's wrap-up becomes Boss Man's own for the runner update queued behind its trial (ending ${due.startsAt}); agents start again now and are asked to finish at ${due.tellAt}`);
              await deps.notify({
                companyId: null,
                level: "note",
                title: "Server update live: agents back at work until the runner update",
                body: `The server update is live${live ? ` (since ${fmtTime(new Date(live))})` : ""}, so the wrap-up you asked for has done its job and agents start work again now. The runner update queued behind its trial starts when the trial ends (${fmtTime(new Date(due.startsAt))}): new checks stay held until then, and Boss Man asks running agents to finish their step at ${fmtTime(new Date(due.tellAt))}. Nothing for you to press.`,
                link: "#/settings/updates",
              });
            } else if (chain.runner?.blocker) {
              // BOS-4751: the server update is live, but the queued runner update it was tied to cannot start (a merged
              // update-runner.sh fix not live, a failed update's hold, another wait). The owner's wrap-up has done its
              // job once the server is live, so lift it now and name why the runner step waits; never freeze work for it.
              return endWrap({ how: "gave-up", step: "runner", didNot: "start", why: chain.runner.blocker });
            }
          }
        }
        // BOS-4043: the record follows the banner's run count down (a no-op while the words are the same).
        await noteWrapBanner(h);
        if (h.auto) {
          // BOS-2786: Boss Man's own wrap-up gives up when its runner update is still only queued well after the trial.
          if (autoWrapStuck(h.tie, h.auto, t, AUTO_WRAPUP_QUEUED_GRACE_MIN))
            return endWrap({ how: "gave-up", step: "runner", didNot: `start within ${AUTO_WRAPUP_QUEUED_GRACE_MIN} minutes of the trial's end`, why: h.tie?.runner?.blocker ?? null });
          // From its tellAt, every running agent not told yet is asked to finish (once each; runs that passed the hold never).
          if (t.getTime() >= Date.parse(h.auto.tellAt)) await tell(h.ownerPressedAt ? WRAP_UP_ASKED : WRAP_UP_AUTO, h, "wrapTold");
        }
        if (forUpdateOf(h.tie) === "none" && t.getTime() - Date.parse(h.wrapSince ?? h.since) > STANDALONE_WRAPUP_MS) await endWrap({ how: "standalone" });
        return;
      }

      // BOS-988: the hold's own message went only to the runs going when it started, and the runner puts a message
      // behind the run's current turn. A run that started just before the hold (its start already on the wire) or
      // just after it would never hear it, so each pass tells the still-running runs once. A wrap-up the owner asked
      // for during the update keeps its own promise too: a run that starts now still gets its wrap-up message.
      const startTold = await tell(h.kind === "settings" ? WRAP_UP_SETTINGS : WRAP_UP, h, "startTold");
      h = (await getHold(db)) ?? h;
      if (h.wrapSince) await tell(WRAP_UP_DURING_UPDATE, h, "wrapTold");
      h = (await getHold(db)) ?? h;
      if (h.wrapSince) await noteWrapBanner(h); // BOS-4043: same as the wrap-up branch above
      // Merge in the run -> told map from this pass, so the hold saved at the end of the pass keeps them.
      h = { ...h, startTold };

      let fleet: FleetRunner[];
      try {
        fleet = await deps.fleet();
      } catch (err) {
        deps.log?.(`drain: the launcher did not answer: ${(err as Error).message}`);
        // BOS-2058 (rule b): a launcher that never answers again must not hold every company for ever. Past the
        // runner-launcher end the update gives up: the hold lifts, the owner is told, and each company's CEO is woken.
        const t = now();
        const downSince = h.launcherDownSince ?? t.toISOString();
        if (t.getTime() - Date.parse(downSince) >= WAIT_RULES["runner-launcher"].endMin * 60_000) {
          const minutes = Math.round((t.getTime() - Date.parse(downSince)) / 60_000);
          const launcherOwner = {
            dedupeKey: `drain-launcher-down:${h.since}`,
            question: `The runner launcher has not answered for ${minutes} minutes, so the runner update stopped waiting and new runs start again on the existing runner image. Start the update again from Settings → Server and runner → Updates once the launcher is back. No agent checked this first because “Update and host alerts” is set to “Straight to me”.`,
          };
          const homeCo = await serverCompany(db);
          const straightUpdate = homeCo ? await isStraightToOwner(db, homeCo, "update_alerts") : false;
          const launcherCardId = straightUpdate && homeCo ? await raiseStraightCard(db, { companyId: homeCo, ...launcherOwner }) : null;
          await end(
            "Runner update gave up: the launcher does not answer",
            "page",
            `The runner launcher has not answered for ${minutes} minutes, so the update stopped waiting and new runs start again on the runners as they are. Once the launcher is back, start the update again from Settings > Server and runner > Updates.`,
            h.kind === "settings" ? undefined : "failed",
            undefined,
            launcherCardId ? { companyId: homeCo, decisionId: launcherCardId } : undefined,
          );
          if (deps.wakeCeo) {
            for (const co of await db.select({ id: companies.id }).from(companies).where(eq(companies.paused, false))) {
              await deps.wakeCeo(co.id, `The runner update gave up: the runner launcher did not answer for ${minutes} minutes, so the hold lifted and new runs start again on the old runner image. Nothing was stopped. The owner was told; the update needs starting again once the launcher answers.`, launcherOwner).catch((e) => deps.log?.(`drain: waking the CEO failed: ${(e as Error).message}`));
            }
          }
          return;
        }
        if (!h.launcherDownSince) await save({ ...h, launcherDownSince: downSince });
        return;
      }
      if (h.launcherDownSince) h = { ...h, launcherDownSince: undefined };
      if (fleet.some((r) => r.current === undefined)) {
        await end("Runner update stopped", "page", "The launcher is older than the server and cannot say which runners are on the new image. Update the launcher (scripts/deploy.sh --runner), then start the update again.", h.kind === "settings" ? undefined : "failed");
        return;
      }
      const t = now();
      // BOS-1471: running check jobs hold a swap like agent runs do, with the same deadline and the same ask.
      const first = await runnerBusy(db, true, t); // BOS-1600: checks on a separate check worker do not hold a swap
      // BOS-1807: "Stop the checks and update now" with runs still going: the swap waits for the runs only.
      const waitedOn = (b: Awaited<ReturnType<typeof runnerBusy>>) => (h!.ignoreChecks ? b.runs : b.byCompany);
      // BOS-1877: a chat or CEO-reply run is let through while checks run, so the swap waits for it too (never killed).
      // It is not counted in the totals above: it is short and is not what the owner's ask or banner is about.
      const withChat = async (m: Map<string, number>) => {
        const out = new Map(m);
        for (const [id, n] of await chatRunsByCompany(db, new Date(h!.since))) out.set(id, (out.get(id) ?? 0) + n);
        return out;
      };
      let active = await withChat(waitedOn(first));
      const total = h.ignoreChecks ? first.runsTotal : first.runsTotal + first.checksTotal;
      // BOS-2058 (rule b): the drain's own end passed with work still going: go ahead through the existing stop options,
      // never "lift and wait for luck". Every work run still going is stopped with the per-run Stop, then the swap stops
      // waiting for runs and checks (force); a merge going into main is still waited for below, on its own end (a push 20
      // minutes, a check that has just passed 5).
      if (!h.force && t >= drainGoAheadAt(h) && (total > 0 || [...active.values()].some((n) => n > 0))) {
        const going = await liveWorkRuns(db, h.since, { ...h.startTold, ...wrapAsked(h), ...startTold });
        const checksNow = h.ignoreChecks ? [] : await runnerChecks(db, t);
        const ids = going.map((r) => r.runId);
        const { stopped } = await self.stopRuns(ids, ids);
        // The go-ahead wake below is this hold's one CEO note; the "still waiting" wake must not follow it in the same pass.
        h = { ...h, force: true, wentAheadAt: t.toISOString(), ceoWokenAt: h.ceoWokenAt ?? t.toISOString() };
        await save(h);
        await withdrawQuestion();
        const minutes = Math.round((t.getTime() - new Date(h.since).getTime()) / 60_000);
        const stoppedSet = new Set(stopped);
        const runLine = (r: (typeof going)[number]) => `${r.agent ?? "an agent"} (${r.ticket ?? "no ticket"})${stoppedSet.has(r.runId) ? "" : " (could not be stopped; it ends with the swap)"}`;
        const checkLine = (c: (typeof checksNow)[number]) => `${c.kind} check${c.ticket ? ` for ${c.ticket}` : ""} (${c.scope})`;
        const parts = [going.length ? `stopped ${going.map(runLine).join(", ")}` : "", checksNow.length ? `restarts ${checksNow.map(checkLine).join(", ")} after the swap` : ""].filter(Boolean);
        await deps.notify({ companyId: null, level: "note", title: "Runner update went ahead by itself", body: `The update waited ${minutes} minutes, its own limit, with work still going, so it went ahead without anyone pressing anything: it ${parts.join(" and ") || "stopped what was still going"}. Stopped tickets wake again after the update.`, link: "#/settings/updates" });
        if (deps.wakeCeo) {
          const byCompany = new Map<string, string[]>();
          const add = (companyId: string, line: string) => byCompany.set(companyId, [...(byCompany.get(companyId) ?? []), line]);
          for (const r of going) add(r.companyId, `- stopped: ${runLine(r)}`);
          for (const c of checksNow) add(c.companyId, `- ${checkLine(c)}: cut off by the swap, goes back in line`);
          for (const [companyId, lines] of byCompany) {
            await deps.wakeCeo(
              companyId,
              `The runner update waited ${minutes} minutes, its own limit, so it went ahead by itself. Of yours:\n${lines.join("\n")}\nStopped tickets wake again after the update; check that their state notes say where they stopped. Boss Man tells you this once per update.`,
              {
                dedupeKey: `drain-went-ahead:${h.since}`,
                question: `The runner update waited ${minutes} minutes and went ahead by itself: it ${parts.join(" and ") || "stopped what was still going"}. Stopped tickets wake again after the update. No agent checked this first because “Update and host alerts” is set to “Straight to me”.`,
              },
            ).catch((err) => deps.log?.(`drain: waking the CEO failed: ${(err as Error).message}`));
          }
        }
      }
      // BOS-1982: "Swap as soon as these finish" holds for at most SWAP_WHEN_DONE_CAP_MINUTES; the deadline it set asks once more, with the stop options.
      if (!h.force && total > 0 && t >= new Date(h.deadline)) await askAtDeadline(h, first.runsTotal, waitedOn(first).size, h.ignoreChecks ? 0 : first.checksTotal);
      // BOS-1807: the hard cap passed with work still going: new work is no longer held; say so once.
      if (!h.capNotified && total > 0 && !holdBlocksStarts(h, t)) {
        h = { ...h, capNotified: true };
        await deps.notify({ companyId: null, level: "note", title: "Runner update: new work is no longer held", body: `The update waited for ${first.runsTotal} run${first.runsTotal === 1 ? "" : "s"} and ${first.checksTotal} check${first.checksTotal === 1 ? "" : "s"} and ${h.swapWhenDone ? `they did not finish within ${SWAP_WHEN_DONE_CAP_MINUTES} minutes of "${SWAP_WHEN_DONE}"` : `you did not answer within ${HOLD_CAP_MINUTES} minutes`}, so new runs and checks start again. The update still goes ahead by itself once a company has none going. Open Settings > Server and runner > Updates to hold again or cancel.`, link: "#/settings/updates" });
      }

      // BOS-1954: the swap waited past when it should have finished: wake the CEO once (not the owner), naming what it waits on.
      if (!h.ceoWokenAt && deps.wakeCeo && (total > 0 || (await landing()).size > 0)) {
        const checksNow = h.ignoreChecks ? [] : await runnerChecks(db, t);
        const forecast = drainForecast({ runs: first.runsTotal, checks: checksNow, deadline: h.deadline, now: t });
        // Checks only: their usual finish plus a few minutes. Anything with an agent run in it has no usual time: the hold's deadline.
        const due = forecast.expectedFinishAt ? new Date(new Date(forecast.expectedFinishAt).getTime() + OVERDUE_GRACE_MS) : new Date(h.deadline);
        if (t >= due) {
          const live = await liveWorkRuns(db, h.since, { ...h.startTold, ...startTold });
          const landings = await landing();
          // One note per company, with only that company's own work (security round 1: no other company's agents,
          // tickets or step text). The step title is agent-written, so it is wrapped as untrusted.
          const byCompany = new Map<string, string[]>();
          const add = (companyId: string, line: string) => byCompany.set(companyId, [...(byCompany.get(companyId) ?? []), line]);
          for (const r of live) add(r.companyId, `- ${r.agent ?? "an agent"} (${r.ticket ?? "no ticket"}): running ${r.runningForMinutes} min${r.gotMessage ? "" : ", has not received the wrap-up message yet (the runner cancels an agent that can't be steered, such as OpenCode, at its next step, within 2 minutes, so it reads it)"}${r.step ? `, inside a tool step for ${r.step.sinceMinutes} min: ${untrusted("tool step", r.step.title)}` : ""}`);
          for (const c of checksNow) add(c.companyId, `- ${c.kind} check${c.ticket ? ` for ${c.ticket}` : ""} (${c.scope}): running ${c.runningForMinutes} min${c.usuallyMinutes === null ? "" : `, usually ${c.usuallyMinutes} min`}`);
          for (const [companyId, n] of landings) if (n > 0) add(companyId, `- ${n} merge${n === 1 ? "" : "s"} going into main`);
          if (byCompany.size) {
            h = { ...h, ceoWokenAt: t.toISOString() };
            await save(h);
            const minutes = Math.round((t.getTime() - new Date(h.since).getTime()) / 60_000);
            for (const [companyId, lines] of byCompany) {
              await deps.wakeCeo(
                companyId,
                `The runner update started ${minutes} minutes ago and is still waiting. No new runs or checks start meanwhile, so your company is held. It waits on this of yours:\n${lines.join("\n")}\nNothing is stopped for you. ${await ceoWakeOptions(h)} Boss Man tells you this once per update.`,
                {
                  dedupeKey: `drain-overdue:${h.since}`,
                  question: `The runner update started ${minutes} minutes ago and is still waiting for running work to finish. New runs and checks are held meanwhile. Open Settings → Server and runner → Updates to see what it is waiting on, stop runs, or cancel the update. No agent checked this first because “Update and host alerts” is set to “Straight to me”.`,
                },
              ).catch((err) => deps.log?.(`drain: waking the CEO failed: ${(err as Error).message}`));
            }
          }
        }
      }

      const failed = { ...h.failed };
      const swapped = { ...h.swapped };
      const tries = { ...h.tries };
      for (const r of fleet) {
        if (!needsSwap(h, r, swapped) || failed[r.slug]) continue;
        if (swapped[r.slug] && t.getTime() - new Date(swapped[r.slug]!).getTime() < 60_000) continue;
        if (tries[r.slug] && t < new Date(tries[r.slug]!.next)) continue; // a failed swap, waiting for its next try
        if (!h.force && r.companyId && (active.get(r.companyId) ?? 0) > 0) continue;
        // BOS-1645: a merge being pushed holds the swap even under force, and so (BOS-4360) does one whose check has just
        // passed, for at most PASS_TO_PUSH_MS from its pass; the record is written as soon as the push answers.
        if (r.companyId && ((await landing()).get(r.companyId) ?? 0) > 0) continue;
        // A pass that began before the hold may still be launching; wait for it, then look again.
        // BOS-1954: a scheduling pass that never ends must not freeze the drain (a loop never starts a second pass while one
        // runs, so one hang would last until the next restart). Wait a bounded time, then look again on the next pass.
        let timer: NodeJS.Timeout | undefined;
        const settledInTime = await Promise.race([deps.settled().then(() => true), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), deps.settleWaitMs ?? SETTLE_WAIT_MS); timer.unref?.(); })]);
        clearTimeout(timer);
        if (!settledInTime) {
          const pass = deps.passInfo?.();
          // BOS-2058 (rule b): the scheduling pass gets the runner-settle end, counted from the first pass it held up. Past
          // it the swap goes ahead without it: the runs are counted again just below, so a launch that did land is waited for.
          const settleSince: string = h.settleSince ?? t.toISOString();
          if (now().getTime() - Date.parse(settleSince) < WAIT_RULES["runner-settle"].endMin * 60_000) {
            h = { ...h, settleSince };
            deps.log?.(`drain: a scheduling pass has not ended after ${Math.round((deps.settleWaitMs ?? SETTLE_WAIT_MS) / 1000)} s${pass ? ` (a ${pass.kind} pass, running for ${Math.round(pass.runningMs / 1000)} s)` : ""}; ${r.slug} is looked at again on the next pass`);
            continue;
          }
          deps.log?.(`drain: a scheduling pass has held the swap since ${settleSince}; ${r.slug} goes ahead without it`);
        } else if (h.settleSince) {
          h = { ...h, settleSince: undefined };
        }
        active = await withChat(waitedOn(await runnerBusy(db, true, now())));
        if (!h.force && r.companyId && (active.get(r.companyId) ?? 0) > 0) continue;
        if (r.companyId && ((await landing()).get(r.companyId) ?? 0) > 0) continue;
        try {
          // Said before the call, so the runner's next hello is recorded as this, not as a crash (BOS-594).
          if (r.companyId) await expectRestart(db, r.companyId, h.kind === "settings" ? "setting change" : "update", now());
          await history.event(h.since, switchText(r.slug));
          await deps.recreate(r.slug); // leader-only
          swapped[r.slug] = now().toISOString();
          await history.swapTry(h.since, { slug: r.slug, n: (tries[r.slug]?.n ?? 0) + 1, outcome: "recreated" });
          delete tries[r.slug];
        } catch (err) {
          const why = (err as Error).message;
          const n = (tries[r.slug]?.n ?? 0) + 1;
          await history.swapTry(h.since, { slug: r.slug, n, outcome: "failed", error: why });
          deps.log?.(`drain: could not recreate ${r.slug} (try ${n} of ${swapTries}): ${why}`);
          // A network guard failure is not the new image's fault: the previous image starts behind the same guard,
          // so trying again or going back can't help. It is reported at once.
          const guardFault = /network guard/i.test(why);
          if (!guardFault && n < swapTries) {
            tries[r.slug] = { n, next: new Date(now().getTime() + swapRetryMs * 2 ** (n - 1)).toISOString(), last: why };
            continue;
          }
          delete tries[r.slug];
          failed[r.slug] = guardFault ? why : await goBack(r.slug, why, n);
        }
      }
      h = { ...h, swapped, failed, tries };
      // No swap for twice the reconnect time while runners still wait: say so once, so a hold is never silently stuck.
      // A runner whose swap failed and is being tried again is not stuck: it is on its retry schedule (BOS-382), and the end of it pages.
      const waiting = fleet.filter((r) => !r.current && !failed[r.slug] && !swapped[r.slug] && !tries[r.slug]);
      // BOS-1982: nothing counted (no run, check or merge) and runners still wait: the swap is held up by something Boss Man
      // can't name (a scheduling pass that never ends). The wake above needs counted work, so wake each such company's CEO once.
      // BOS-2408: the record keeps that the wait was on nothing Boss Man could name (once per hold), with how long it had waited.
      if (waiting.length && total === 0 && (await landing()).size === 0 && unknownWait(h, t, reconnectMs)) {
        await history.event(h.since, `Waiting on nothing Boss Man can name (no run, check or merge going); ${waiting.map((r) => r.slug).join(", ")} not swapped yet`);
      }
      if (waiting.length && !h.ceoWokenAt && deps.wakeCeo && total === 0 && (await landing()).size === 0) {
        const lastProgress = Math.max(new Date(h.since).getTime(), ...Object.values(swapped).map((s) => new Date(s).getTime()));
        const idleCompanies = [...new Set(waiting.map((r) => r.companyId).filter((id): id is string => !!id && !(active.get(id) ?? 0)))];
        if (t.getTime() - lastProgress >= 2 * reconnectMs && idleCompanies.length) {
          h = { ...h, ceoWokenAt: t.toISOString() };
          await save(h);
          const minutes = Math.round((t.getTime() - lastProgress) / 60_000);
          const options = await ceoWakeOptions(h);
          for (const companyId of idleCompanies) {
            await deps.wakeCeo(
              companyId,
              `The runner update has waited ${minutes} minutes with nothing of yours running, and your runner is still not swapped. No new runs or checks start meanwhile, so your company is held. Boss Man can't name what it waits on (a scheduling pass may not have ended). Nothing is stopped for you. ${options} Boss Man tells you this once per update.`,
              {
                dedupeKey: `drain-idle-wait:${h.since}`,
                question: `The runner update has waited ${minutes} minutes with no runs, checks, or merges going, and runners have not swapped yet. New runs and checks are held meanwhile. Open Settings → Server and runner → Updates to check or cancel the update. No agent checked this first because “Update and host alerts” is set to “Straight to me”.`,
              },
            ).catch((err) => deps.log?.(`drain: waking the CEO failed: ${(err as Error).message}`));
          }
        }
      }
      if (waiting.length && !h.stalledPaged) {
        const lastProgress = Math.max(new Date(h.since).getTime(), ...Object.values(swapped).map((s) => new Date(s).getTime()));
        if (t.getTime() - lastProgress >= 2 * reconnectMs) {
          h = { ...h, stalledPaged: true };
          const minutes = Math.round((t.getTime() - lastProgress) / 60_000);
          // A company with work runs going is waited for on purpose (BOS-497): say so, rather than call the update stuck.
          const busy = (r: FleetRunner) => !h!.force && !!r.companyId && (active.get(r.companyId) ?? 0) > 0;
          const idle = waiting.filter((r) => !busy(r));
          const busyList = waiting.filter(busy).map((r) => r.slug);
          if (!idle.length)
            await deps.notify({ companyId: null, level: "page", title: "Runner update is waiting for running work", body: `No runner has been swapped for ${minutes} minutes because ${busyList.join(", ")} still ${busyList.length === 1 ? "has" : "have"} work runs or checks going. This wait is on purpose: each runner is swapped as soon as its runs finish, and at the deadline you are asked whether to stop them. New runs are held everywhere until then. To stop waiting, open Settings > Server and runner > Updates and cancel the update.`, link: "#/settings/updates" });
          else
            await deps.notify({ companyId: null, level: "page", title: "Runner update is stuck", body: `No runner has been swapped for ${minutes} minutes. Still waiting on: ${idle.map((r) => r.slug).join(", ")}${busyList.length ? ` (and on ${busyList.join(", ")}, which still ${busyList.length === 1 ? "has" : "have"} work runs or checks going)` : ""}. New runs are held everywhere. Open Settings > Server and runner > Updates: wait for that company to finish, or cancel the update.`, link: "#/settings/updates" });
        }
      }
      await save(h);

      if (fleet.some((r) => needsSwap(h!, r, swapped) && !failed[r.slug] && !swapped[r.slug])) return; // still waiting for an idle company
      // Everything is swapped or failed. Re-read what runs the new image before judging.
      const after = await deps.fleet().catch(() => fleet);
      if (h.kind !== "settings" && after.some((r) => !r.current && !failed[r.slug])) return;
      const slow: string[] = [];
      for (const r of after) {
        const at = swapped[r.slug];
        if (!at || !r.companyId || (await deps.connected(r.companyId))) continue;
        if (now().getTime() - new Date(at).getTime() < reconnectMs) return; // give it time to dial in
        slow.push(r.slug);
      }
      // A runner that failed to swap but came back by itself on the new image needs nothing from the owner.
      for (const r of after) if (failed[r.slug] && r.current && r.companyId && (await deps.connected(r.companyId))) delete failed[r.slug];
      const bad = [...Object.entries(failed).map(([s, m]) => `${s}: ${m}`), ...slow.map((s) => `${s}: has not reconnected`)];
      // The hold lifts either way: keeping every company stopped for one runner would cost more than it protects.
      const settingsDone = h.kind === "settings";
      if (bad.length) await end(settingsDone ? "Runner restart for a setting change finished with problems" : "Runner update finished with problems", "page", `${bad.join("; ")}. New runs have started again. Check Settings > Runner for those companies.`, settingsDone ? undefined : "partial");
      else if (settingsDone) await end("Runners restarted with the new settings", "note", `${after.length ? `All ${after.length} runner${after.length === 1 ? " was" : "s were"}` : "No runners were"} recreated after their runs finished. New runs have started again.`);
      else await end("Runners updated", "note", `${after.length ? `All ${after.length} runner${after.length === 1 ? " is" : "s are"}` : "No runners were"} on the new image. New runs have started again.${await workerUpdateSteps()}`, "deployed");
    },
  };
  return self;
}
export type Maintenance = ReturnType<typeof maintenanceService>;
