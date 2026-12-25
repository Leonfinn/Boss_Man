// BOS-2058: every wait in a server or runner update is one row in this table, and nothing else may add one.
//
// Why it exists. Five updates stuck or were mis-explained in about 15 hours (19 to 20 Nov). Each had a different wait,
// and each wait's three parts were written in separate places that disagreed:
//   - what it WAITS FOR (the quiet-machine test) and what its hold BLOCKS (the gates that stop new starts) were two
//     lists. A server update counted a check worker's quick check as "not quiet" while its own hold let a worker start
//     one, so a new one began as each ended and the update never went in (the 10:05 update).
//   - its END, its CEO wake and its words on screen were hand-written per wait, and most had none.
//   - waits counted records, not live work: a merge record that had stopped beating held a swap (the 11:44 hold).
// A WaitRule says all of it once. `waitsFor` must be a subset of `blocks` (rule a: nothing the wait would then have to
// wait for may start while it waits), `endMin` is finite for every kind (rule b), `words` is what the screen says (rule
// c), `expectedMin` is when the CEO is woken (rule d) and `forUpdate` says which update a wrap-up belongs to (rule e).
// update-waits-guard.test.ts fails when a kind is missing, has no end or no words, or waits for what it does not block.
// Adding a hold or wait means adding a kind here: `WAIT_RULES` is a Record over `WaitKind`, so a kind with no rule does
// not compile, and scripts/check-guards.sh keeps the hold readers in the few files that know about this table.
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { settings } from "../db/schema.js";
import type { AutoWrap, WrapTie } from "./update-chain.js";

/**
 * The settings key of a server update's wait (deploy-wait.ts). Defined here, not in deploy-wait-hold.ts, so the soft hold
 * can take its end from `serverWaitOf` below without an import cycle (BOS-4330); deploy-wait-hold.ts re-exports it.
 */
export const DEPLOY_WAIT_KEY = "deploy_wait";

/** What can be started while an update waits. The same list names what a wait counts and what its hold stops. */
export type WorkClass = "agent-run" | "chat" | "update-alert" | "quick-check-runner" | "quick-check-worker" | "merge-check" | "full-check" | "merge-landing";

export type WaitKind =
  | "server-quiet"
  | "server-behind-runner"
  | "server-host-memory"
  | "server-build"
  | "server-window"
  | "server-handover"
  | "runner-queued"
  | "runner-building"
  | "runner-drain"
  | "runner-landing"
  | "runner-settle"
  | "runner-launcher"
  | "runner-reconnect"
  | "owner-force"
  | "wrapup";

export type WaitRule = {
  forUpdate: "server" | "runner" | "none";
  /** What the wait counts as "still going" before it may continue. */
  waitsFor: WorkClass[];
  /** What the wait's hold stops from starting. Always a superset of `waitsFor` (rule a). */
  blocks: WorkClass[];
  /**
   * BOS-3654: with "quick-check-runner" in `blocks`, how many quick checks may still run at once on the company runner
   * under this hold (none when left out). Only for a kind that waits for no quick check, so they never stretch its wait.
   */
  runnerQuick?: number;
  /** Minutes after `since` when the CEO is woken (rule d). BOS-3714: the stuck-work fault waits for `endMin`, not this. */
  expectedMin: number;
  /** Minutes after `since` when the wait ends by itself (rule b). */
  endMin: number;
  /** At the end: carry on with the update through its existing stop option, or lift the hold and tell the CEO. */
  atEnd: "go-ahead" | "give-up";
  /** What the screen says it waits on, in plain words (rule c). */
  words: string;
};

const ALL_CHECKS: WorkClass[] = ["quick-check-runner", "merge-check", "full-check"];

export const WAIT_RULES: Record<WaitKind, WaitRule> = {
  // A worker's quick checks are NOT blocked by the server wait's hold (BOS-1748), so they are not waited for either.
  "server-quiet": { forUpdate: "server", waitsFor: ["agent-run", ...ALL_CHECKS], blocks: ["agent-run", ...ALL_CHECKS], expectedMin: 30, endMin: 60, atEnd: "go-ahead", words: "the machine to be quiet (merge checks and runs finishing)" },
  "server-behind-runner": { forUpdate: "server", waitsFor: ["agent-run", ...ALL_CHECKS, "merge-landing"], blocks: ["agent-run", ...ALL_CHECKS, "quick-check-worker", "merge-landing"], expectedMin: 30, endMin: 70, atEnd: "go-ahead", words: "the runner update that goes first" },
  "server-host-memory": { forUpdate: "server", waitsFor: [], blocks: ["agent-run", ...ALL_CHECKS], expectedMin: 30, endMin: 60, atEnd: "give-up", words: "the host to have enough free memory" },
  "server-build": { forUpdate: "server", waitsFor: [], blocks: ["agent-run", ...ALL_CHECKS], expectedMin: 15, endMin: 45, atEnd: "give-up", words: "the host to build and switch to the new server" },
  // BOS-3654: the update is live, so its wait no longer counts checks and the window ends at its own time. One quick check at
  // a time may run on the company runner: on 4 Dec the window held 3 idle slots 17:28-17:43 with 18 quick checks queued.
  // Not in "server-quiet" (a quick check there, 1 to 18 min on 4 Dec, delays the update and the whole hold with it) nor
  // "server-build" (the build needs the memory, BOS-420). Merges and full checks stay parked (they outlast the window).
  "server-window": { forUpdate: "server", waitsFor: [], blocks: ["agent-run", ...ALL_CHECKS], runnerQuick: 1, expectedMin: 15, endMin: 30, atEnd: "go-ahead", words: "the new server's trial to end" },
  "server-handover": { forUpdate: "server", waitsFor: [], blocks: ["agent-run", ...ALL_CHECKS], expectedMin: 15, endMin: 30, atEnd: "go-ahead", words: "the runner update to start" },
  "runner-queued": { forUpdate: "runner", waitsFor: [], blocks: [], expectedMin: 60, endMin: 180, atEnd: "give-up", words: "the update in front of it" },
  "runner-building": { forUpdate: "runner", waitsFor: [], blocks: ["agent-run", ...ALL_CHECKS], expectedMin: 15, endMin: 45, atEnd: "give-up", words: "the new runner image to be built" },
  "runner-drain": { forUpdate: "runner", waitsFor: ["agent-run", "chat", "quick-check-runner", "merge-check", "full-check"], blocks: ["agent-run", "quick-check-runner", "merge-check", "full-check"], expectedMin: 30, endMin: 60, atEnd: "go-ahead", words: "running agents and checks to finish" },
  "runner-landing": { forUpdate: "runner", waitsFor: ["merge-landing"], blocks: ["merge-landing"], expectedMin: 10, endMin: 20, atEnd: "go-ahead", words: "a merge that is going into main" },
  "runner-settle": { forUpdate: "runner", waitsFor: [], blocks: ["agent-run"], expectedMin: 3, endMin: 5, atEnd: "go-ahead", words: "a scheduling pass to end" },
  "runner-launcher": { forUpdate: "runner", waitsFor: [], blocks: ["agent-run"], expectedMin: 5, endMin: 15, atEnd: "give-up", words: "the runner launcher to answer" },
  "runner-reconnect": { forUpdate: "runner", waitsFor: [], blocks: ["agent-run"], expectedMin: 3, endMin: 5, atEnd: "go-ahead", words: "the new runner to connect" },
  "owner-force": { forUpdate: "runner", waitsFor: ["agent-run", "chat"], blocks: ["agent-run", ...ALL_CHECKS], expectedMin: 15, endMin: 30, atEnd: "go-ahead", words: "the runs you chose to stop to end" },
  // A wrap-up with no update waiting lifts after an hour; one tied to an update ends with that update (activeWaits reads
  // `forUpdate` and the tie on the hold for its end).
  wrapup: { forUpdate: "none", waitsFor: ["agent-run"], blocks: ["agent-run", ...ALL_CHECKS], expectedMin: 30, endMin: 60, atEnd: "give-up", words: "agents to wrap up their work" },
};

/** BOS-2058: a merge landing counts as "being pushed" for at most this long. Past it the swap goes ahead (DR-014: a restart fails an in-flight merge at once, and the gate retries it). */
export const LANDING_END_MS = WAIT_RULES["runner-landing"].endMin * 60_000;
/**
 * Which running landings a runner swap waits on for their push, before the heartbeat test (merge-status.ts countedLandings).
 * BOS-4360 added one more kind beside it, on purpose and bounded: a check that has just passed (justPassedLandings below).
 * BOS-2479: one positive rule. A landing counts here only while its call that can push to main is going (`pushingSince`, set by
 * merge-rounds.ts whilePushing), and for at most LANDING_END_MS from that call's start. Everything before the push (a train
 * seat, a landing turn, a check slot, the check, GitHub CI) is not counted: the swap's own hold can stall each of those, so
 * waiting for them made the swap wait on a merge that waited on the swap. This replaces the list of exceptions that grew one
 * at a time: GitHub CI (BOS-1991, 20 Nov 11:44), a queued merge check (BOS-1954, 19 Nov 22:13), and the train-seat wait
 * none of them caught (24 Nov 10:11 BOS-2408; 17:22 BOS-2484 and BOS-2521).
 */
export function landingsThatCount(ids: string[], facts: { pushingSince: (id: string) => number | undefined; now: number }): string[] {
  return ids.filter((id) => {
    const since = facts.pushingSince(id);
    return since !== undefined && !(facts.now - since > LANDING_END_MS);
  });
}

/**
 * BOS-4360: how long a running landing whose merge check has just passed holds a runner swap before its push has begun. The gate
 * reads the job row every few seconds (CHECK_JOB_POLL_MS) and then starts the push, which landingsThatCount counts. In that gap
 * nothing counted: on 17 Dec 04:49 UTC a setting-change recreate came 3 s after BOS-4331's full check passed and cut its push
 * off. Short on purpose: a passed head normally pushes within seconds, and a member behind it, or one waiting for GitHub CI,
 * stops holding the swap after this (BOS-2479: the swap must not wait on merges its own hold stalls).
 *
 * This takes back part of BOS-2479, whose rule was "only a push holds the swap": a passed merge that then waits for its turn
 * now holds it too, but for these 5 minutes from its pass at most, never the 20 that BOS-2479 fixed. The hold stops new
 * checks from starting, so no new passes can keep it going. It holds a forced swap ("update now", or the drain's own end)
 * as well, and that is intended: a push does the same (BOS-1645), and 5 minutes costs less than a check of 30 minutes or more
 * run again with every merge behind it.
 */
export const PASS_TO_PUSH_MS = 5 * 60_000;
/** BOS-4360: the running landings whose merge check passed less than PASS_TO_PUSH_MS ago (passedAt: the job's end, from check_jobs). */
export function justPassedLandings(ids: string[], facts: { passedAt: (id: string) => number | undefined; now: number }): string[] {
  return ids.filter((id) => {
    const at = facts.passedAt(id);
    return at !== undefined && facts.now - at < PASS_TO_PUSH_MS;
  });
}

/** BOS-1982: how long "Swap as soon as these finish" holds, counted from the answer. */
export const SWAP_WHEN_DONE_CAP_MINUTES = 60;
/**
 * When a runner drain goes ahead by itself (maintenance.ts step): its own end from the hold's start, or later if the owner
 * chose "Wait 10 more minutes" (deadline) or "Swap as soon as these finish" (its own bound). Shared by the drain and the
 * screen, so what the screen says is when it happens.
 */
export function drainEndsAt(hold: { since: string; deadline?: string; swapWhenDone?: boolean; swapWhenDoneAt?: string }): Date {
  const own = Date.parse(hold.since) + WAIT_RULES["runner-drain"].endMin * 60_000;
  const deadline = hold.deadline ? Date.parse(hold.deadline) : 0;
  const swd = hold.swapWhenDone && hold.swapWhenDoneAt ? Date.parse(hold.swapWhenDoneAt) + SWAP_WHEN_DONE_CAP_MINUTES * 60_000 : 0;
  return new Date(Math.max(own, Number.isFinite(deadline) ? deadline : 0, Number.isFinite(swd) ? swd : 0));
}

/** A wrap-up with no update behind it lifts by itself after this long. */
export const STANDALONE_WRAPUP_MS = WAIT_RULES.wrapup.endMin * 60_000;

/**
 * BOS-2786: a runner update queued behind a server update's trial gets Boss Man's own wrap-up (maintenance.ts autoWrap).
 * New work and checks are held from the press: a merge check on the company runner takes 18 min at the median and 26 at
 * the 90th percentile (270 merge checks, 24 to 27 Nov), longer than the whole 15-minute trial, so no shorter lead lets one
 * that starts in the trial end with it (on 27 Nov four started 09:59 to 10:03, inside 62e77f40's trial). Running agents
 * are asked to finish this many minutes before the trial ends: a told agent ends within about a minute of reading the
 * message (15 of 15 runs since 11 Nov), and reads it when the tool call it is in ends, which is minutes for an ordinary
 * step such as a test file in the quick lane. Until then they keep working.
 * BOS-3963: new agent runs are held only from then too (maintenance.ts holdBlocksStarts with "runs"); only checks are held
 * from the press. An owner's wrap-up pressed before the server update went live becomes this wrap-up at go-live.
 */
export const AUTO_WRAPUP_TELL_LEAD_MIN = 10;
/**
 * BOS-2786: Boss Man's own wrap-up gives up when its runner update is still only queued this long after the trial's end
 * (something else holds it back, such as a failed update being diagnosed): the host takes a request within a minute or
 * two, and all work must not stay held for the runner-queued wait's 180 minutes for a press that is not moving.
 */
export const AUTO_WRAPUP_QUEUED_GRACE_MIN = 10;

/** Does this wait's hold stop `cls` from starting? Gates call this instead of keeping their own list. */
export const blocksClass = (kind: WaitKind, cls: WorkClass): boolean => WAIT_RULES[kind].blocks.includes(cls);

/** The wait a runner hold (not a wrap-up) is: the owner's stop-and-update choice, or the plain drain. The screen and the check dispatcher (BOS-2108) both read it here. */
export const runnerHoldWait = (hold: { force?: boolean; ignoreChecks?: boolean }): "owner-force" | "runner-drain" => (hold.force || hold.ignoreChecks ? "owner-force" : "runner-drain");

/** Is `cls` one the server update's quiet wait counts? Same list as what its hold blocks, by the invariant above. */
export const serverQuietCounts = (cls: WorkClass): boolean => WAIT_RULES["server-quiet"].waitsFor.includes(cls);

/** The rule every kind must meet; the guard test runs it over `WAIT_RULES`. Returns what is wrong, empty when fine. */
export function ruleProblems(kind: WaitKind, rule: WaitRule = WAIT_RULES[kind]): string[] {
  const out: string[] = [];
  const missing = rule.waitsFor.filter((c) => !rule.blocks.includes(c) && c !== "chat");
  // Chat is the one class a wait may wait for without blocking: the owner's chat is let through while work still runs (BOS-349).
  if (missing.length) out.push(`${kind} waits for ${missing.join(", ")} but its hold does not stop them from starting`);
  if (!Number.isFinite(rule.endMin) || rule.endMin <= 0) out.push(`${kind} has no end of its own`);
  if (!(rule.expectedMin < rule.endMin)) out.push(`${kind} wakes the CEO at ${rule.expectedMin} min, which is not before its end at ${rule.endMin} min`);
  if (!rule.words.trim()) out.push(`${kind} has no words for the screen`);
  if (rule.runnerQuick && rule.waitsFor.includes("quick-check-runner")) out.push(`${kind} lets quick checks start on the company runner but waits for them to finish`);
  return out;
}

/** One line of "what is waiting now", for Settings, the banner and server_status: every screen reads this one list. */
export type ActiveWait = {
  kind: WaitKind;
  forUpdate: "server" | "runner" | "none";
  since: string;
  /** In plain words: what it waits on, with the counts. */
  waitingOn: string;
  expectedAt: string;
  endsAt: string;
  atEnd: "go-ahead" | "give-up";
  /** When it ends: goes ahead, or gives up and lifts the hold. */
  endsWords: string;
};

const plus = (since: string, min: number) => new Date(Date.parse(since) + min * 60_000).toISOString();
const hhmm = (iso: string) => `${iso.slice(11, 16)} UTC`;

/**
 * BOS-4330: what happens at the end of a server update's quiet wait, which its rule alone can't say (deploy-wait.ts step):
 *  - "go-ahead": an approved update with only checks or runs in the way is sent then.
 *  - "if-memory": an approved update while memory is short (or the host has not reported): it is sent only if that has
 *    cleared by then, else it is marked "Not sent" and the hold lifts.
 *  - "by-hand": the owner applies it by hand. Boss Man never sends it, so the hold just lifts.
 */
export type QuietWaitEnd = "go-ahead" | "if-memory" | "by-hand";

/** Is anything but running checks and runs in the way: memory short, or a host that has not reported? The update is not sent then. */
export const memoryInTheWay = (why: string[]): boolean => why.some((x) => !/merge checks? (is|are) running|runs are going/.test(x));

/** How the wait a server update is in now ends; undefined past the quiet wait (the build, the trial and the hand-over end as their rules say). */
export function quietWaitEnd(deploy: DeployWaitRow): QuietWaitEnd | undefined {
  if (deploy.phase === "sent" || deploy.phase === "window" || deploy.phase === "handover") return undefined;
  return deploy.origin === "hand" ? "by-hand" : memoryInTheWay(deploy.quiet?.why ?? []) ? "if-memory" : "go-ahead";
}

export function describeWait(kind: WaitKind, since: string, detail?: string, endsAtOverride?: string, forUpdateOverride?: ActiveWait["forUpdate"], endsBy?: QuietWaitEnd): ActiveWait {
  const rule = WAIT_RULES[kind];
  const r = endsBy && endsBy !== "go-ahead" ? { ...rule, atEnd: "give-up" as const } : rule;
  const endsAt = endsAtOverride ?? plus(since, r.endMin);
  return {
    kind,
    forUpdate: forUpdateOverride ?? r.forUpdate,
    since,
    waitingOn: `${r.words}${detail ? ` (${detail})` : ""}`,
    expectedAt: plus(since, r.expectedMin),
    endsAt,
    atEnd: r.atEnd,
    endsWords: endsBy === "if-memory" ? `at ${hhmm(endsAt)} it goes ahead only if the machine reports enough free memory; if not, it is not sent and the hold is lifted` : r.atEnd === "go-ahead" ? `goes ahead at ${hhmm(endsAt)} at the latest` : `ends at ${hhmm(endsAt)} and the hold is lifted`,
  };
}

/** The shape of the two settings rows this reads; only the fields it needs. */
export type DeployWaitRow = { phase?: string; origin?: string; approvedAt?: string; sentAt?: string; windowUntil?: string; handoverSince?: string; quiet?: { why?: string[] } };

/**
 * BOS-4330: the wait a server update's row is in now, when it began and when it ends, from WAIT_RULES. The one place this is
 * worked out: activeWaits (Settings, server_status updateWaits) and the soft hold's `until` (the merge queue banner, runLimits)
 * both read it. On 16 Dec the banner said 20:42 (the start plus the soft hold's 3-hour cap) while updateWaits said the same
 * wait went ahead at 18:42 (its own 60 minutes).
 */
export function serverWaitOf(deploy: DeployWaitRow): { kind: WaitKind; since: string; endsAt: string } | null {
  if (!deploy.approvedAt) return null;
  const kind: WaitKind = deploy.phase === "sent" ? "server-build" : deploy.phase === "window" ? "server-window" : deploy.phase === "handover" ? "server-handover" : "server-quiet";
  // The window's own end is the trial's end; it began endMin before that.
  if (kind === "server-window" && deploy.windowUntil) return { kind, since: plus(deploy.windowUntil, -WAIT_RULES[kind].endMin), endsAt: new Date(Date.parse(deploy.windowUntil)).toISOString() };
  const since = kind === "server-build" ? (deploy.sentAt ?? deploy.approvedAt) : kind === "server-handover" ? (deploy.handoverSince ?? deploy.approvedAt) : deploy.approvedAt;
  return { kind, since, endsAt: plus(since, WAIT_RULES[kind].endMin) };
}
type HoldRow = { kind?: string; since?: string; deadline?: string; swapWhenDoneAt?: string; force?: boolean; ignoreChecks?: boolean; swapWhenDone?: boolean; wrapSince?: string; forUpdate?: string; settleSince?: string; launcherDownSince?: string; tie?: WrapTie; auto?: AutoWrap };

/**
 * BOS-4476: the end of a wrap-up tied to an update is the tied update chain's own end, never the standalone 60 minutes.
 * Candidates are the active server wait's end, the tied server/runner step's own limit (a queued runner update past the
 * trial's end plus the grace, a build past its build limit, a queued press past the runner-queued end) and the latest of
 * them is when the chain can still be running.
 */
function tiedWrapupEndsAt(hold: HoldRow, wrapSince: string, serverEndsAt?: string): string {
  const ends: number[] = [];
  const add = (iso: string | null | undefined, minutes = 0) => {
    if (!iso) return;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) ends.push(ms + minutes * 60_000);
  };
  add(serverEndsAt);
  const s = hold.tie?.server;
  if (s) {
    if (s.doneAt) add(s.doneAt);
    else {
      add(s.trialEndsAt);
      add(s.liveAt);
      if (!s.liveAt && !s.trialEndsAt) add(s.approvedAt, WAIT_RULES["server-quiet"].endMin);
    }
    if (!ends.length) add(s.joinedAt, WAIT_RULES["server-quiet"].endMin);
  }
  const r = hold.tie?.runner;
  if (r) {
    if (r.buildingSince) add(r.buildingSince, WAIT_RULES["runner-building"].endMin);
    else if (hold.auto?.startsAt) add(hold.auto.startsAt, AUTO_WRAPUP_QUEUED_GRACE_MIN);
    else add(r.joinedAt, WAIT_RULES["runner-queued"].endMin);
  } else if (hold.auto?.startsAt) add(hold.auto.startsAt, AUTO_WRAPUP_QUEUED_GRACE_MIN);
  // A tied wrap-up with no readable wait or tie still gets a bound from the tied update's own wait, never the standalone hour.
  if (!ends.length) return plus(wrapSince, hold.forUpdate === "server" ? WAIT_RULES["server-quiet"].endMin : WAIT_RULES["runner-queued"].endMin);
  return new Date(Math.max(...ends)).toISOString();
}

/** A running check as the drain's words name it: its ticket reference and what kind of check it is. */
export type NamedCheck = { ticket: string | null; kind: string; scope: string };
/**
 * BOS-2479: what the runner drain waits on now, from the same reads the drain itself uses (runner-busy.ts runnerBusy with
 * onRunnerOnly, runnerChecks), plus the check-worker checks it lets run and does not wait for (BOS-2108).
 */
export type DrainFacts = { runs: number; runnerChecks: NamedCheck[]; workerChecks: NamedCheck[] };

const checkWord = (c: NamedCheck) => (c.kind === "merge" ? "merge check" : c.scope === "full" ? "full check" : c.scope === "quick" ? "quick check" : "check");

/** "2 quick checks: BOS-2456, BOS-2468; 1 merge check: BOS-2408", grouped by kind in first-seen order. */
export function namedChecksText(checks: NamedCheck[]): string {
  const groups = new Map<string, string[]>(); // not state: local to this call
  for (const c of checks) groups.set(checkWord(c), [...(groups.get(checkWord(c)) ?? []), c.ticket ?? "no ticket"]);
  return [...groups].map(([word, tickets]) => `${tickets.length} ${word}${tickets.length === 1 ? "" : "s"}: ${tickets.join(", ")}`).join("; ");
}

/**
 * BOS-2479: the drain line's detail. On 24 Nov the line always read "running agents and checks to finish", with no counts,
 * while the drain was waiting on nothing of its own, and the CEO read the two quick checks running on a check worker as what
 * it waited for. It now says what is left (with counts and tickets), says plainly when nothing is, and names the worker's
 * checks as not waited for.
 */
export function drainDetail(d: DrainFacts, otherWaits: boolean): string {
  const left = [...(d.runs > 0 ? [`${d.runs} agent run${d.runs === 1 ? "" : "s"}`] : []), ...(d.runnerChecks.length ? [namedChecksText(d.runnerChecks)] : [])];
  const own = left.length ? left.join("; ") : otherWaits ? "nothing left of its own; it now waits only for the waits below" : "nothing left; the swap happens on the next pass";
  return d.workerChecks.length ? `${own}. Not waited for: ${namedChecksText(d.workerChecks)} on a check worker` : own;
}

/**
 * BOS-2861: which waits that count running checks are on now, read from the same rows as activeWaits: the runner drain
 * (not the owner's "stop and update now", which waits for no check, and not a wrap-up or a build, which swap nothing) and
 * the server update's quiet wait. The Merge queue marks each running check from these (runner-busy.ts updateCheckMarks).
 */
export async function checkCountingWaits(db: Db): Promise<{ runner: boolean; server: boolean }> {
  const rows = await db.select().from(settings);
  const deploy = rows.find((r) => r.key === DEPLOY_WAIT_KEY)?.value as DeployWaitRow | undefined;
  const hold = rows.find((r) => r.key === "maintenance")?.value as HoldRow | undefined;
  const runner = !!hold?.since && hold.kind !== "wrapup" && hold.kind !== "building" && runnerHoldWait(hold) === "runner-drain";
  const server = !!deploy?.approvedAt && deploy.phase !== "sent" && deploy.phase !== "window" && deploy.phase !== "handover";
  return { runner, server };
}

/**
 * Every wait that is on now, from the rows that exist today (`deploy_wait`, `maintenance`) plus the live landing ids
 * the runner swap waits on. No table of its own: a restart keeps every `since`.
 */
export async function activeWaits(db: Db, opts: { landingSince?: string | null; landingNames?: string[]; drain?: DrainFacts } = {}): Promise<ActiveWait[]> {
  const rows = await db.select().from(settings);
  const deploy = rows.find((r) => r.key === DEPLOY_WAIT_KEY)?.value as DeployWaitRow | undefined;
  const hold = rows.find((r) => r.key === "maintenance")?.value as HoldRow | undefined;
  const out: ActiveWait[] = [];
  const server = deploy ? serverWaitOf(deploy) : null;
  // BOS-4476: a wrap-up tied to the server update ends no earlier than the server wait's own end.
  const serverEndsAt = server?.endsAt;
  if (deploy && server) {
    const why = deploy.quiet?.why?.join("; ");
    out.push(describeWait(server.kind, server.since, server.kind === "server-quiet" ? why : undefined, server.endsAt, undefined, quietWaitEnd(deploy)));
  }
  if (hold?.since) {
    const isWrap = hold.kind === "wrapup";
    // The drain goes ahead at drainEndsAt (maintenance.ts step), with checks ignored or not; once forced, only a merge
    // being pushed is left, on its own end. A wrap-up carried by the drain ends with it (BOS-4476).
    const goAt = isWrap ? undefined : drainEndsAt({ ...hold, since: hold.since }).toISOString();
    if (isWrap || hold.wrapSince) {
      const wrapSince = hold.wrapSince ?? hold.since;
      const forUpdate: ActiveWait["forUpdate"] = isWrap ? (hold.forUpdate === "server" || hold.forUpdate === "runner" ? hold.forUpdate : "none") : hold.forUpdate === "server" ? "server" : "runner";
      const detail = forUpdate === "none" ? "no update is waiting, so it lifts by itself" : `for the ${forUpdate} update`;
      const endsAt = isWrap ? (forUpdate === "none" ? new Date(Date.parse(wrapSince) + STANDALONE_WRAPUP_MS).toISOString() : tiedWrapupEndsAt(hold, wrapSince, serverEndsAt)) : goAt;
      out.push(describeWait("wrapup", wrapSince, detail, endsAt, forUpdate));
    }
    if (!isWrap) {
      const kind = runnerHoldWait(hold);
      // BOS-2479: the plain drain says what it still waits on; "other waits" are the rows pushed after it.
      const others = !!opts.landingSince || !!hold.settleSince || !!hold.launcherDownSince;
      const detail = kind === "runner-drain" && opts.drain ? drainDetail(opts.drain, others) : undefined;
      out.push(kind === "owner-force" && hold.force ? describeWait(kind, hold.since) : describeWait(kind, hold.since, detail, goAt));
      if (hold.settleSince) out.push(describeWait("runner-settle", hold.settleSince));
      if (hold.launcherDownSince) out.push(describeWait("runner-launcher", hold.launcherDownSince));
    }
  }
  if (opts.landingSince) out.push(describeWait("runner-landing", opts.landingSince, opts.landingNames?.length ? opts.landingNames.join(", ") : undefined));
  return out;
}

/** Stored floor per work class: whether an update hold blocked it on the last pass, and when it was last held or ended (BOS-3937). */
export const UPDATE_HOLD_FLOOR_KEY = (cls: WorkClass) => `update_hold_floor:${cls}`;

/**
 * BOS-3937: records when an update hold blocking `cls` was last on and when it ended, in `settings` (no in-memory state,
 * so a server restart or takeover keeps the floor). Returns `floor` (when the hold ended, or `at` while held, or null if
 * no hold has been seen) and `justEnded` on the first pass after a hold lifts.
 */
export async function trackUpdateHoldFloor(db: Db, cls: WorkClass, heldNow: boolean, at: Date): Promise<{ floor: Date | null; justEnded: boolean }> {
  const key = UPDATE_HOLD_FLOOR_KEY(cls);
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key));
  const prev = row?.value as { held?: boolean; at?: string } | undefined;
  if (heldNow) {
    const value = { held: true, at: at.toISOString() };
    await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    return { floor: at, justEnded: false };
  }
  if (prev?.held) {
    const value = { held: false, at: at.toISOString() };
    await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    return { floor: at, justEnded: true };
  }
  const ms = prev?.at ? Date.parse(prev.at) : NaN;
  return { floor: Number.isFinite(ms) ? new Date(ms) : null, justEnded: false };
}

/** Read-only counterpart to trackUpdateHoldFloor: returns the stored floor (or null) without mutating settings. */
export async function readUpdateHoldFloor(db: Db, cls: WorkClass): Promise<Date | null> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, UPDATE_HOLD_FLOOR_KEY(cls)));
  const prev = row?.value as { held?: boolean; at?: string } | undefined;
  const ms = prev?.at ? Date.parse(prev.at) : NaN;
  return Number.isFinite(ms) ? new Date(ms) : null;
}
