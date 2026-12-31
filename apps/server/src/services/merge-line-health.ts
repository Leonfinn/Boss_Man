// The one decision about the merge line's health (BOS-1594). Three states, from live data only:
//  - stuck: nothing is moving and somebody has to act. The only state that pages or flags the owner.
//  - over_capacity: merges are landing, but the queue is long, so the wait is long. A banner in a calm colour, no page.
//  - healthy: no banner.
// The Merge queue view carries the answer (`line`), and the Dashboard/Decisions banner and the jam notifier both read it,
// so they can never disagree. Before this, any approved ticket that had waited an hour counted as "stuck", so a line
// that landed every 15 to 30 minutes with 17 tickets behind 3 slots paged the owner.
import { figureText, slowEstimateClause, slowLineCounts, type EstimateUnreliable } from "@boss-man/shared";
import type { MergeQueueView, RunningNow } from "./merge-queue.js";
import { PHASE_LABEL, waitedText } from "./merge-queue.js";
import { faultFixText, type LineFault } from "./line-faults.js";
import type { QuietWaitEnd } from "./update-waits.js";
import { DEFAULT_NO_OUTPUT_MINUTES } from "./check-queue.js";
import { EMPTY_MERGE_SLOT_MIN, MERGE_SLOT_STALL_FACTOR } from "./stuck-line-rules.js";

/** Why a running row looks stuck: `forMin` is the silent or running time, `limitMin` what it went past. */
export type CheckStall = { why: "silent" | "too_long" | "push"; forMin: number; limitMin: number };

/**
 * Pure. Whether a running merge check looks stuck (BOS-4671); null while it is working. A long check that still writes
 * output is slow, not stuck. With no record of full checks on its machine there is no usual time, so none is called late
 * (the runner's own time limit and the check-over-limit fault still cover a check that never ends).
 */
export function mergeCheckStall(c: { elapsedMs: number; silentMs: number; typicalMs: number | null }): CheckStall | null {
  if (c.silentMs >= DEFAULT_NO_OUTPUT_MINUTES * 60_000) return { why: "silent", forMin: Math.round(c.silentMs / 60_000), limitMin: DEFAULT_NO_OUTPUT_MINUTES };
  if (c.typicalMs === null) return null;
  const limit = c.typicalMs * MERGE_SLOT_STALL_FACTOR;
  return c.elapsedMs > limit ? { why: "too_long", forMin: Math.round(c.elapsedMs / 60_000), limitMin: Math.round(limit / 60_000) } : null;
}

function stallWords(r: RunningNow): { title: string; reason: string } {
  const doing = PHASE_LABEL[r.phase as keyof typeof PHASE_LABEL] ?? "working on it";
  if (r.stall?.why === "silent") {
    return { title: `The merge check of ${refOf(r)} has written nothing for ${waitedText(r.stall.forMin)}`, reason: `${refOf(r)} has stopped making progress: its check looks hung` };
  }
  if (r.stall?.why === "push") {
    return { title: `${refOf(r)} has been pushing to main for ${waitedText(r.stall.forMin)}`, reason: `The push of ${refOf(r)} to main is not finishing` };
  }
  const past = r.stall ? `has run past ${waitedText(r.stall.limitMin)}, well over the usual time for a full check on that machine` : "is taking much longer than a merge check should";
  return { title: `${refOf(r)} has been ${r.phase === "merging" ? "merging" : "in its check"} for ${waitedText(r.minutes)}`, reason: `${refOf(r)} ${past}, and Boss Man is still ${doing}` };
}

/** A seat empty this long with work waiting: stuck (the merge stall alarm's own limit). */
export const EMPTY_SEAT_MIN = 3;
/** Over capacity when the queue would take longer than this to clear at the current rate, or something has waited this long. */
export const SLOW_AFTER_MIN = 60;

export type StuckCause = "check_too_long" | "gate_fault" | "empty_seat" | "no_landing" | "fix_stalled" | "main_red" | "fault";

/** A ticket marked as fixing the merge check that holds approved work (R28): who, what state, and whether it is stuck. */
export type HeldFix = {
  ticketId: string;
  ref: string | null;
  title: string;
  /** The fix's state in plain words: "in review", "merged, waiting for the server update". */
  stateText: string;
  /** The fix is merged and only the owner's server update (or runner rebuild) is left. */
  ownerUpdate: boolean;
  /** With ownerUpdate: the owner's open update card, to link; null when none is open (no new card is raised for this line). */
  updateCardId?: string | null;
  /** The fix was sent back or parked, is past GitHub CI's limit, or has waited over an hour with nothing moving it (set by the caller). */
  stalled: { reason: string } | null;
};

/** What mergeWaits holds, read by the Merge queue from the same call that holds (mergeHolds): approved work held behind fixes. */
export type HeldBehindFix = { held: number; fixes: HeldFix[]; since: string | null };

export type HeldLine = {
  state: "held_behind_fix";
  held: number;
  fixes: HeldFix[];
  /** When the earliest hold began (main went red), or null when unknown. */
  since: string | null;
};

export type StuckLine = {
  state: "stuck";
  cause: StuckCause;
  /** One line: what is stuck. */
  title: string;
  /** Why, in plain words. */
  reason: string;
  /** The one step that fixes it, and who takes it. */
  fix: string;
  /** How many other pieces of work are stuck or waiting behind it. */
  others: number;
  /** BOS-3247: with cause "fault": the card may reach the owner (a fault_owner card); only then does the jam alert page them. */
  ownerLevel?: boolean;
};

export type SlowLine = {
  state: "over_capacity";
  waiting: number;
  /** Everything in the merge line, waiting or running (the sidebar badge, `lineCount`); only present when more than `waiting` (the rest are merging now, or wait on an agent or the owner). */
  inQueue?: number;
  /** Minutes to clear the queue at the current landing rate; null when the rate can't be told yet (too few recent landings over too short a time). */
  etaMinutes: number | null;
  /** BOS-2505: the same estimate as a time (ISO): when the last one is expected to land. Null with etaMinutes. */
  etaAt?: string | null;
  /** BOS-3477: how many tickets the time covers (running checks, those queued for a slot or seat, those on GitHub); the rest of the line has no time. Absent when not known. */
  covered?: number;
  /** BOS-3477: the last recorded estimates were off by too much, so etaAt/etaMinutes are null on purpose and the words say so. */
  unreliable?: EstimateUnreliable | null;
  lastLandedAt: string | null;
  /** What adds capacity, or null when nothing would (every slot is in use, or the install can't tell). */
  advice: string | null;
};

/** R44: new checks are paused on purpose (a server update waits for a quiet machine). No estimate, no alarm while it lasts. */
export type PausedLine = {
  state: "paused";
  /** What the pause is for, as a noun phrase: "a server update". */
  reason: string;
  since: string;
  /** BOS-4330: when the wait it is in now ends, the same time server_status updateWaits gives (softHoldReason). */
  until: string;
  /** BOS-4330: who or what started it, in plain words, when the wait recorded it. */
  startedBy?: string;
  /** BOS-4330: what happens at `until` while the update waits to start; absent once it is under way (the build, the trial). */
  endsBy?: QuietWaitEnd;
  /** Check slots in use and in total, for the slot line "2 of 5 in use: new checks paused". */
  inUse: number;
  slots: number;
};

export type MergeLineHealth = { state: "healthy" } | StuckLine | SlowLine | HeldLine | PausedLine;

/** A deliberate pause on new checks: from the soft hold (softHoldReason); null when none. */
export type LinePause = { reason: string; since: string; until: string; startedBy?: string; endsBy?: QuietWaitEnd };

export type HealthInput = Pick<MergeQueueView, "running" | "waiting" | "recent" | "slots">;

export type HealthOpts = {
  now: Date;
  /** When a merge-train seat went empty, as epoch ms; null when none is. Read from the train (merge-stall.ts), the seed wait excluded. */
  emptySeatSince?: number | null;
  /** Whether a check worker is connected and ready for this company; undefined when it can't be told (then no worker advice). */
  workerReady?: boolean;
  /** Approved work held behind a merge-check fix (R28); from mergeWaits, the same call that holds it. */
  heldBehindFix?: HeldBehindFix | null;
  /** BOS-4671: merges a red main holds, with the tickets that are fixing it (none: nobody is). */
  mainRed?: HeldBehindFix | null;
  /** R44: a deliberate pause on new checks. While it lasts the verdict is "paused": no stuck, slow or jam verdict. */
  pause?: LinePause | null;
  /** BOS-3247: the open stuck-work faults that mean merges are not moving (line-faults.ts). The banner's words come from the first. */
  faults?: LineFault[] | null;
  /** BOS-4671: when merges were last at work, or every slot one could use was taken (epoch ms); null/absent when that isn't known. */
  busyAt?: number | null;
  /** BOS-4671: the longest-waiting ticket a free merge slot would take, since when both have been so, and how many wait. */
  emptySlot?: { ref: string | null; title: string; since: number; waiting: number } | null;
  /** BOS-2505: when the last ticket of the line is expected to land (epoch ms, from lineClearAt); null/absent when it can't be told yet. */
  clearAt?: number | null;
  /** BOS-3477: how many tickets clearAt covers (merge-queue.ts counts the ones lineClearAt used). */
  covered?: number;
  /** BOS-3477: the recorded estimates' verdict (merge-estimates.ts): set when the last ones were off by more than 15 minutes on average. */
  estimateUnreliable?: EstimateUnreliable | null;
};

const fixName = (f: HeldFix) => f.ref ?? `"${f.title}"`;
/** "BOS-1641 (merged, waiting for the server update)": the fix and its state. */
export function fixText(f: HeldFix): string {
  return `${fixName(f)} (${f.stateText})`;
}

/** The waiting states that are the line's own capacity at work, not a fault: a slot or a seat to come. */
const CAPACITY_STATES = new Set(["waiting_for_check_capacity", "waiting_for_seat"]);
/** Rows Boss Man itself moves: neither a card, an agent nor the owner is the next step. */
const SYSTEM_WAIT_STATES = new Set(["waiting_for_check_capacity", "waiting_for_seat", "waiting_for_slot", "waiting_host", "waiting_for_other_ticket", "checking"]);

const upFirst = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
const refOf = (r: { ref: string | null; title: string }) => r.ref ?? `"${r.title}"`;

/** Split a fault's words at the first sentence end outside a quoted ticket title; the whole words stay the headline when there is only one sentence. */
function faultHeadline(words: string): { title: string; reason: string } {
  let inQuote = false;
  let end = -1;
  for (let i = 0; i < words.length; i++) {
    const ch = words[i]!;
    if (ch === '"') inQuote = !inQuote;
    else if (!inQuote && /[.!?]/.test(ch) && (i + 1 === words.length || /\s/.test(words[i + 1]!))) {
      end = i + 1;
      break;
    }
  }
  if (end < 0) return { title: upFirst(words), reason: "" };
  return { title: upFirst(words.slice(0, end).trim()), reason: words.slice(end).trim() };
}

/** Work held behind fixes: stuck when one of them has stalled, else calm, expected waiting. */
function heldVerdict(hb: HeldBehindFix): StuckLine | HeldLine {
  const stalled = hb.fixes.find((f) => f.stalled);
  if (!stalled) return { state: "held_behind_fix", held: hb.held, fixes: hb.fixes, since: hb.since };
  return {
    state: "stuck",
    cause: "fix_stalled",
    title: `The fix for main, ${fixName(stalled)}, has stalled`,
    reason: `${figureText("mergeQueue.heldBehindFix", hb.held)} it, and ${stalled.stalled!.reason}`,
    fix: `Get ${fixName(stalled)} moving again; the work held behind it merges once it lands.`,
    others: hb.held,
  };
}

/** Pure. The state of the merge line, from the Merge queue read and (optionally) the train and worker facts. */
export function mergeLineHealth(view: HealthInput, opts: HealthOpts): MergeLineHealth {
  const nowMs = opts.now.getTime();
  const running = (view.running ?? []).filter((r) => r.what === "merge_check");
  const waiting = view.waiting ?? [];
  // Work Boss Man itself has to move. A card, an agent or the owner holds the rest, and has its own notice.
  const mergeable = waiting.filter((w) => w.actor === "system" && !w.decisionId && SYSTEM_WAIT_STATES.has(w.state));
  const oldestWait = mergeable.reduce((m, w) => Math.max(m, w.minutes), 0);

  const merged = (view.recent ?? []).filter((r) => r.result === "merged").map((r) => new Date(r.at).getTime()).filter(Number.isFinite).sort((a, b) => b - a);
  const lastLanded = merged[0] ?? null;
  const sinceLandingMin = lastLanded === null ? null : Math.max(0, Math.round((nowMs - lastLanded) / 60_000));

  // R44: a deliberate pause is a verdict of its own. Nothing waits too long or stalls while checks are held on purpose.
  if (opts.pause) return { state: "paused", ...opts.pause, inUse: running.length, slots: view.slots };

  // BOS-3247: an open stuck-work fault is the line's own finding, so the banner reads it: what is stuck (the fault's words), who
  // has it and whether they have started a run on it, or that nobody has picked it up yet. The checks below stay for what no
  // fault covers yet (a deadline not reached).
  const overLimit = running.filter((r) => r.overLimit);
  // BOS-4671: a grown queue, or a long gap since the last landing, is slow and not stuck while the checks work, unless a
  // slot stays empty that a waiting ticket could use. Just after a runner swap or restart none is running yet, so work a
  // moment ago counts too.
  const sinceBusyMin = opts.busyAt == null ? Infinity : Math.round((nowMs - opts.busyAt) / 60_000);
  const slot = opts.emptySlot;
  const slotEmptyMin = slot ? Math.round((nowMs - Math.max(slot.since, lastLanded ?? 0)) / 60_000) : 0;
  const slotLeftEmpty = slotEmptyMin >= EMPTY_MERGE_SLOT_MIN;
  const working = !overLimit.length && !slotLeftEmpty && (running.length > 0 || sinceBusyMin < EMPTY_MERGE_SLOT_MIN);
  const open = (opts.faults ?? []).filter((f) => !(working && !f.ciWait && (f.kind === "queue-growing" || f.kind === "no-landing")));
  if (open.length) {
    const f = open[0]!;
    const { title, reason } = faultHeadline(f.words.trim());
    return { state: "stuck", cause: "fault", title, reason, fix: faultFixText(f), others: open.length - 1, ownerLevel: f.ownerLevel };
  }

  // A stuck waiting row that is not simply waiting its turn for a slot or seat: no runner, a host fault, a carried-work wait.
  const faults = mergeable.filter((w) => w.stuck && !CAPACITY_STATES.has(w.state));

  if (overLimit.length) {
    const r = overLimit[0]!;
    return {
      state: "stuck",
      cause: "check_too_long",
      ...stallWords(r),
      fix: "The CEO opens the ticket's check log and, if the check has hung, stops it so the line moves on.",
      others: overLimit.length + mergeable.length - 1,
    };
  }
  if (faults.length) {
    const w = faults[0]!;
    return {
      state: "stuck",
      cause: "gate_fault",
      title: `${refOf(w)} has waited ${waitedText(w.minutes)} to merge`,
      reason: upFirst(w.label),
      fix: w.next ?? "Boss Man keeps working on it by itself.",
      others: mergeable.length - 1,
    };
  }
  // BOS-4671: a red main is its own answer, ahead of the empty-place and slow ones: held while a fix is in work, stuck
  // while nobody has one.
  const red = opts.mainRed;
  if (red && red.held > 0) {
    if (red.fixes.length) return heldVerdict(red);
    const redMin = red.since === null ? null : Math.round((nowMs - Date.parse(red.since)) / 60_000);
    if (redMin !== null && redMin < EMPTY_MERGE_SLOT_MIN) return { state: "healthy" };
    return {
      state: "stuck",
      cause: "main_red",
      title: "Main is failing its check and nobody is fixing it",
      reason: `${figureText("mergeQueue.forBossMan", red.held)} until main is fixed${redMin === null ? "" : `; it has been failing for ${waitedText(redMin)}`}`,
      fix: "A ticket has to fix main's failing check, marked as fixing the merge check so it goes first.",
      others: red.held - 1,
    };
  }
  if (opts.emptySeatSince != null && mergeable.length && nowMs - opts.emptySeatSince >= EMPTY_SEAT_MIN * 60_000) {
    return {
      state: "stuck",
      cause: "empty_seat",
      title: `A merge slot has been empty for ${waitedText(Math.round((nowMs - opts.emptySeatSince) / 60_000))}`,
      reason: `${figureText("mergeQueue.forBossMan", mergeable.length)} while a merge slot sits unused (a merge slot is one of the merges Boss Man can run at once)`,
      fix: "The CEO sends back or moves the ticket that is in the way, so the place fills.",
      others: mergeable.length - 1,
    };
  }
  // BOS-3243 (settled fact who-is-acting): says what fixes it, never a fixed "the CEO looks at", which no run backs.
  const getMoving = "Get the line moving again: check its places, running checks, runner and the ticket that holds the landing turn.";
  if (slot && slotLeftEmpty) {
    return {
      state: "stuck",
      cause: "no_landing",
      title: `A merge slot has been empty for ${waitedText(slotEmptyMin)} while ${refOf(slot)} waits to merge`,
      reason: `${figureText("mergeQueue.forBossMan", slot.waiting)}, and ${refOf(slot)} has not started its check although a slot could take it`,
      fix: getMoving,
      others: slot.waiting - 1,
    };
  }
  // Nothing at all at work while tickets wait. A fresh approval after a quiet night is not stuck. Rows that wait on main,
  // an update, the runner or another ticket are left out: a free slot would not take them.
  // BOS-2361: merges waiting for another ticket's landing turn count here too: a turn held long with nothing landing is
  // this stall (they were left out, so a line where every merge waited on the holder read healthy).
  // BOS-4499: a running merge check is judged by its own run time (the merge-slot-stalled fault, or check_too_long above),
  // never this fixed clock; a free slot beside running checks is the empty-slot rule above.
  const turnWaiting = waiting.filter((w) => w.actor === "system" && !w.decisionId && w.state === "waiting_for_turn");
  const forSlot = [...mergeable.filter((w) => CAPACITY_STATES.has(w.state) || w.state === "checking"), ...turnWaiting];
  const stalled = forSlot.length;
  const stalledOldest = forSlot.reduce((m, w) => Math.max(m, w.minutes), 0);
  // BOS-4671: empty since the later of the last landing and the last busy slot, never since the last landing alone.
  const quietMin = Math.min(sinceLandingMin ?? stalledOldest, sinceBusyMin);
  if (!running.length && stalled && quietMin >= EMPTY_MERGE_SLOT_MIN && stalledOldest >= EMPTY_MERGE_SLOT_MIN) {
    return {
      state: "stuck",
      cause: "no_landing",
      title: sinceLandingMin === null ? `Nothing has merged lately, with ${figureText("mergeQueue.forBossMan", stalled)}` : `Nothing has merged for ${waitedText(sinceLandingMin)}`,
      reason: `${figureText("mergeQueue.forBossMan", stalled)}, and none has landed in that time; no check is running${turnWaiting.length ? `; ${turnWaiting.length} wait${turnWaiting.length === 1 ? "s" : ""} for another ticket's landing turn` : ""}`,
      fix: getMoving,
      others: stalled - 1,
    };
  }

  // R28: approved work is held behind a merge-check fix. A fix that stalled is the line's fault; otherwise it is calm, expected waiting.
  const hb = opts.heldBehindFix;
  if (hb && hb.held > 0 && hb.fixes.length) return heldVerdict(hb);

  // Not stuck. Over capacity: landing, but the queue is long.
  // BOS-2505: when the last one lands comes from the line's own times (lineClearAt: checks left, GitHub waits, the train),
  // not a landing rate, which a burst of landings made far too fast. Null when the usual times are not known yet.
  const clearAt = opts.clearAt ?? null;
  const eta = clearAt === null ? null : Math.max(0, Math.round((clearAt - nowMs) / 60_000));
  if (mergeable.length && ((eta !== null && eta > SLOW_AFTER_MIN) || oldestWait >= SLOW_AFTER_MIN)) {
    // Capacity is only advised when it would add something: a check worker, on an install with none connected.
    const advice = opts.workerReady === false ? "A check worker would add check slots: Settings → Server and runner → Limits and checks → Check workers." : null;
    // inQueue: the sidebar badge's figure, mergeQueue.inLine (R43: everything on the Merges tab, waiting or running);
    // `waiting` is mergeQueue.forBossMan, only those Boss Man itself has to move.
    const inLine = waiting.length + (view.running ?? []).length;
    // BOS-3477: when the last recorded estimates were far off, no time is given at all (the verdict still shows, with the words).
    const unreliable = opts.estimateUnreliable ?? null;
    const shown = unreliable ? null : clearAt;
    return { state: "over_capacity", waiting: mergeable.length, ...(inLine !== mergeable.length ? { inQueue: inLine } : {}), ...(opts.covered !== undefined ? { covered: opts.covered } : {}), ...(unreliable ? { unreliable } : {}), etaMinutes: shown === null ? null : eta, etaAt: shown === null ? null : new Date(shown).toISOString(), lastLandedAt: lastLanded === null ? null : new Date(lastLanded).toISOString(), advice };
  }
  return { state: "healthy" };
}

/** The line must have grown for this long before the start-brake warning shows (R47). */
export const BRAKE_GROWN_MIN = 60;
/** The suggested limit is this many hours of the landing rate: a line the team clears in about that time. */
export const BRAKE_SUGGEST_HOURS = 2.5;
/** The landing rate is read over this many hours (a day, so one quiet night doesn't read as a zero rate beyond the floor below). */
const BRAKE_RATE_HOURS = 24;
/** Never suggest a limit below this: a limit of 1 or 2 would hold starts for no reason. */
const BRAKE_MIN_SUGGEST = 3;

export type StartBrakeOff = { waiting: number; suggestedLimit: number };

/**
 * R47: the start brake (BOS-1489) has no limit and the merge line has grown for an hour: say so, with a limit to set. Pure.
 * "Grown" = more tickets joined the line in the last hour than landed in it (the line's rows carry how long each has waited).
 * Null when a limit is set, the line has not grown, or the line is no longer than the suggested limit.
 * `landed` is the landing times (epoch ms) of the last day.
 */
export function startBrakeOff(i: { brakeLimit: number | null; waiting: Array<{ minutes: number }>; landed: number[]; now: Date }): StartBrakeOff | null {
  if (i.brakeLimit != null) return null;
  const nowMs = i.now.getTime();
  const joined = i.waiting.filter((w) => w.minutes < BRAKE_GROWN_MIN).length;
  const landed = i.landed.filter((t) => nowMs - t <= BRAKE_GROWN_MIN * 60_000).length;
  if (joined <= landed) return null;
  const perDay = i.landed.filter((t) => nowMs - t <= BRAKE_RATE_HOURS * 3_600_000).length;
  const suggestedLimit = Math.max(BRAKE_MIN_SUGGEST, Math.round((perDay / BRAKE_RATE_HOURS) * BRAKE_SUGGEST_HOURS));
  if (i.waiting.length <= suggestedLimit) return null;
  return { waiting: i.waiting.length, suggestedLimit };
}

export function startBrakeText(b: StartBrakeOff): string {
  return `Start brake off, ${b.waiting} waiting; suggested limit ${b.suggestedLimit}`;
}

/** "Merging, but slowly: ..." as one plain sentence; `clock` turns the last landing into HH:MM (the server uses UTC). */
export function slowText(s: SlowLine, clock: (iso: string) => string): string {
  const eta = slowEstimateClause(s, clock);
  const last = s.lastLandedAt ? `, last landed ${clock(s.lastLandedAt)}` : "";
  // R43: the counts in the shared words the web's banner also uses.
  return `Merging, but slowly: ${slowLineCounts(s)}${eta}${last}.${s.advice ? ` ${s.advice}` : ""}`;
}

/**
 * The stuck verdict in the banner's words: what is stuck, why, and the one step that fixes it, then how many wait behind it.
 * BOS-4386: the jam alert and the CEO's brief both read this, so the CEO never tells the owner something the banner contradicts.
 */
export function stuckWords(s: StuckLine): { title: string; body: string } {
  const end = (t: string) => (/[.!?]$/.test(t) ? t : `${t}.`);
  // R43: the banner's own words for this figure (mergeQueue.behindIt). A fault whose words are only its headline has no
  // body reason, so the body starts with the fix and never a stray full stop (BOS-4118).
  const parts = [s.reason.trim() ? end(s.reason.trim()) : "", `Fix: ${end(s.fix.trim())}`, s.others > 0 ? `${figureText("mergeQueue.behindIt", s.others)}.` : ""];
  return { title: s.title, body: parts.filter(Boolean).join(" ") };
}

/** The held line as one plain sentence; `clock` turns the start into HH:MM (the server uses UTC). Amber, never "stuck". */
export function heldText(h: HeldLine, clock: (iso: string) => string): string {
  const fixes = h.fixes.map(fixText).join(" and ");
  const owner = h.fixes.some((f) => f.ownerUpdate) ? " It goes on once you run the server update." : " They merge by themselves once it is merged and live.";
  return `Merges are held: ${figureText("mergeQueue.heldBehindFix", h.held)} the fix ${fixes}${h.since ? `, since ${clock(h.since)}` : ""}.${owner}`;
}

/**
 * BOS-4386: the red or amber banner the owner sees, as the one text the CEO's brief carries: "Merges are stuck: <title>. <why> Fix: ..."
 * for a stuck line, the held sentence for a line held behind a fix, null when the line shows no banner. `clock` turns a time into HH:MM.
 */
export function lineBannerText(line: MergeLineHealth, clock: (iso: string) => string): string | null {
  if (line.state === "stuck") {
    const w = stuckWords(line);
    return `Merges are stuck: ${w.title}. ${w.body}`;
  }
  if (line.state === "held_behind_fix") return heldText(line, clock);
  return null;
}

/** The paused line as one plain sentence; `clock` turns a time into HH:MM (the server uses UTC). */
export function pausedText(p: PausedLine, clock: (iso: string) => string): string {
  return `${pausedHead(p, clock)} ${p.inUse} of ${p.slots} ${p.slots === 1 ? "slot" : "slots"} in use: new checks paused.`;
}

/**
 * BOS-4330: the pause's first sentence, with who started it and the one end time updateWaits also gives. The web banner's
 * pausedText (MergesStuckBanner.tsx) says the same in the viewer's clock. What comes after the time depends on how the
 * wait ends (quietWaitEnd): only an approved update goes ahead by itself, and only with enough memory. Once it is under
 * way the time is the end of the step it is on, not of the pause: the hold carries on into the trial.
 */
export function pausedHead(p: Pick<PausedLine, "reason" | "since" | "until" | "startedBy" | "endsBy">, clock: (iso: string) => string): string {
  const by = p.startedBy ? `, started by ${p.startedBy}` : "";
  const at = clock(p.until);
  const end =
    p.endsBy === "go-ahead"
      ? `it goes ahead by ${at} at the latest, and new checks start once it is done.`
      : p.endsBy === "if-memory"
        ? `it goes ahead by ${at} only if the machine reports enough free memory; if not, it is not sent and new checks start again.`
        : p.endsBy === "by-hand"
          ? `it waits to be applied by hand, and if it hasn't been by ${at}, new checks start again.`
          : `new checks start once it is done; the step it is on ends by ${at} at the latest.`;
  return `Paused for ${p.reason} since ${clock(p.since)}${by}; ${end}`;
}
