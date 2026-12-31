/**
 * The merge train (BOS-1366, DR-059 option C): approved tickets land in order, each checked on main plus the tickets ahead of it.
 *
 * This file is the coordinator only: in-memory, per project, pure (an injectable clock, no database, no runner), so its rules are
 * unit-tested on their own. serverMerge (review.ts) drives it: it joins, waits for a seat, asks for its base, reports what it
 * prepared and how its check went, and asks whether it is stale.
 *
 * Main's safety never depends on this state. The runner's finish pushes only when main's tip is exactly the base the checked tree
 * was prepared on (expectBase) and the merge still gives the checked tree. A wrong train (a bad rebuild after a restart, a race)
 * costs a round of checks, never a wrong push. That is why the train is rebuilt after a restart rather than stored (no migration).
 *
 * Words used here:
 * - seat: a place in the train. Up to `seats()` members that still need a check slot (the check capacity, read at each landing),
 *   and up to TRAIN_SEAT_CEILING times that in all: a member whose own check has passed (BOS-4015) waits on GitHub or the member
 *   ahead and needs no slot.
 * - base: the commit a member was prepared on: main's tip for the head, the member ahead's prepared commit for the others.
 * - stale: a member whose base is no longer right: the member ahead re-prepared or left, or (the head) its base was a member's
 *   commit that never landed. A stale member prepares again on its new base (a same tree reuses its passed check for free).
 */

export type TrainStatus = "preparing" | "checking" | "passed" | "failed";

export type TrainMember = {
  ticketId: string;
  /** checkPriority: 0 (urgent, a fix for the merge check) before 1. */
  priority: number;
  /** Place in line (ms): the earliest queue time of the ticket's merge jobs (BOS-1328), else when it was approved. */
  place: number;
  /** Commit this member was prepared on (main's tip for the head), and what it prepared; null until prepared. */
  base: string | null;
  commit: string | null;
  tree: string | null;
  status: TrainStatus;
  /** Restacks this landing has had (the cap stops a loop), and whether its failed check got its one flaky re-run. */
  restacks: number;
  rerun: boolean;
  /** BOS-1604: when it last prepared, and how many restacks in a row came sooner than TRAIN_QUICK_RESTACK_MS after a prepare. */
  preparedAt: number | null;
  quick: number;
  /** BOS-2360: GitHub CI on this member's prepared commit (only while CI gating is on; "none" otherwise). Reset on every prepare. */
  ci: TrainCi;
  /** BOS-4239: its merge check on the current commit has started (a runner took the job). Reset on every prepare. */
  checkStarted: boolean;
  /** BOS-4239: since when it has been preparing (seated or restacked, no commit yet); null once prepared. */
  preparingAt: number | null;
  /** BOS-4336: the merge attempt (landing) that holds this place; null when the caller named none. See `join` and `leave`. */
  attempt?: string | null;
};

/**
 * BOS-2360: GitHub CI on a member's current commit. "accepted": it may land without a pass of its own (main's known red R40,
 * no workflows, or no run started); it covers nobody. "failed": its run failed and the train hasn't decided whose fault it is.
 * BOS-4239: "deferred": it pushed nothing of its own; a member behind it, stacked on it, runs on GitHub for it (ciPlan).
 */
export type TrainCi = "none" | "pending" | "passed" | "accepted" | "failed" | "deferred";

/**
 * BOS-4239 (amends DR-073 rule 2): whether a member pushes its merge copy to GitHub now. push: it is the last member of its
 * unbroken stack and the stack's checks have begun. defer: a member behind it (`to`), stacked on it, runs (or will run) on
 * GitHub on a tree that holds this change, so its pass covers this one. hold: push nothing yet (its own check failed, or it is
 * the last member and no check of its stack has started).
 */
export type CiPlan = { kind: "push" } | { kind: "defer"; to: string } | { kind: "hold" };

/**
 * BOS-4239: how long a member still preparing behind counts as the one that will run on GitHub. A prepare takes seconds to a
 * minute; past this the stack counts as broken (a clash, a slow host) and the member ahead pushes its own.
 */
export const TRAIN_CI_DEFER_PREP_MS = 3 * 60_000;

/**
 * BOS-2360: what a member's failed GitHub run means right now. covered: a member behind it, stacked on it, passed, so its change
 * passed GitHub inside a larger tree (a one-off failure) and it may land. wait: a member ahead hasn't finished on GitHub. restack:
 * a member ahead left or changed, so the failure may be theirs. stands: everything ahead is through, so the failure is its own.
 */
export type CiFailureVerdict = "covered" | "wait" | "restack" | "stands";

/** Why a member has to prepare again: the member ahead left or changed, or main moved outside the train. */
/** fix_first (BOS-3983): the member was moved back to waiting so the fix for a red main lands first, on main alone. */
export type RestackWhy = "ahead_left" | "ahead_changed" | "main_moved" | "fix_first";
/** As recorded on the merge line: a restack, or the cap reached (the member gave up its seat for land()'s back-off). */
export type RestackRecord = RestackWhy | "cap";

/** What a member's failed check means right now (attribution, DR-059): wait for those ahead, restack without them, or it stands. */
export type FailureVerdict = "wait" | "restack" | "stands";

/** How many restacks one landing may have before it falls back to today's main_moved back-off (land() retries later). */
export const TRAIN_RESTACK_CAP = 10;
/**
 * BOS-1604: a restack this soon after its prepare is "quick": no check could have run (the quickest merge check takes minutes).
 * From the second quick restack in a row the member backs off before preparing again, doubling up to the max; at
 * TRAIN_THRASH_QUICK in a row the train reports thrash and the stall alarm tells the CEO once.
 */
export const TRAIN_QUICK_RESTACK_MS = 60_000;
export const TRAIN_RESTACK_BACKOFF_MS = 15_000;
export const TRAIN_RESTACK_BACKOFF_MAX_MS = 2 * 60_000;
export const TRAIN_THRASH_QUICK = 3;
/** After a server start, how long admissions wait for the tickets that had live merge jobs to re-join in their old order. */
export const TRAIN_SEED_WAIT_MS = 3 * 60_000;
/**
 * BOS-3859: at most this many seated members may still be unproven (own check not passed yet, or GitHub's run still pending or
 * failed); the next ticket waits for a seat until one of them proves itself. A member that leaves without landing makes every
 * member behind it restack and drop its running check (about 72% of the check time lost to cancelled merge checks on 6 Dec,
 * 630 of 877 slot-minutes, in cascades of 2 to 4 checks 15 to 45 minutes in). With two unproven at most, a leave costs one
 * stacked check, not four, and the seats left free serve the checks finished work waits on. A member that has passed doesn't
 * count, so the line keeps moving. Raise it to the check slot count to get the old behaviour back.
 */
export const TRAIN_UNPROVEN_CAP = 2;
/**
 * BOS-4015: a seat counts against the check slots only while its member needs one (preparing, checking, or a failed check not
 * yet decided). A member whose own check passed waits only on GitHub CI or on the member ahead to land: it uses no slot, so it
 * no longer fills the train. On 7-8 Dec such seats filled the train for 125 min while approved merges waited (BOS-3951).
 * The train still holds at most this many times the slot count in all, so the stack behind a slow GitHub run stays bounded;
 * the unproven cap (BOS-3859) still counts a member whose GitHub run is pending, as a failed run there restacks everyone behind.
 */
export const TRAIN_SEAT_CEILING = 2;

/** BOS-1515: why a head-only ticket waits to land alone: the members it clashed with (ticket ids) and the files, and when. */
export type TrainClash = { with: string[]; files: string[]; at: number };

/** BOS-1515: a waiting head-only ticket, with its clash and how many tickets have taken a seat past it (it holds the line at `seats`). */
export type HeldAlone = { ticketId: string; clash: TrainClash | null; passed: number; holdsLine: boolean };

/** BOS-4217: why a waiting ticket has no seat yet (see MergeTrain.waitWhy). */
export type TrainWaitWhy = "full" | "cap" | "seeding" | "fix" | "failed_ahead" | "held_alone" | "behind_held_alone" | "none";

/** BOS-1515: the train's state for server_status and the stall alarm. Times are ms; null when not so. */
export type TrainFacts = {
  seats: number;
  seated: string[];
  waiting: string[];
  heldAlone: HeldAlone[];
  /** Since when a ticket that could take a seat has waited while one is free (outside the restart seed wait). */
  emptySeatSince: number | null;
  /** The last landing since this server built the train; null when none yet. */
  lastLandingAt: number | null;
  /** While tickets are in the train: since when nothing has landed (the later of the last landing and the line getting busy). */
  noLandingSince: number | null;
  /** True during the restart seed wait (BOS-1289): empty seats are expected then. */
  seeding: boolean;
  /** BOS-1604: since when members have restacked in a loop, faster than a check can run; null when not so. */
  thrashSince: number | null;
  /**
   * BOS-4023: seated members whose own check failed and that wait for the seats ahead before the failure is attributed to them
   * (`failure` is not "stands"). That wait is the train's design, not a seat without a check.
   */
  failedWaiting?: string[];
  /**
   * BOS-4239: seated members whose GitHub CI rides on the run of a member behind them (ci "deferred"). They have no GitHub wait
   * of their own; the member they ride on has, with its limits.
   */
  ciDeferred?: string[];
};

export class MergeTrain {
  /** Seated members, head first. */
  private members: TrainMember[] = [];
  /** Joined but not seated yet. */
  private waiting = new Map<string, { priority: number; place: number; seq: number; headOnly: boolean; passed: number; clash: TrainClash | null; attempt?: string | null }>();
  /** BOS-1515 stall clocks, kept by track() after every change and on each read. */
  private emptySince: number | null = null;
  private busySince: number | null = null;
  private lastLanding: number | null = null;
  /** BOS-3192: seedClocks' busy time, for the busy spell the next join starts. */
  private busySeed: number | null = null;
  private seq = 0;
  /** Prepared commits of members that left without landing (or re-prepared): a head based on one is stale. */
  private lost = new Set<string>();
  /** After a restart: tickets to seat first, in their old order, until they've re-joined or the deadline passes. */
  private seed: { order: string[]; until: number } | null = null;
  /** BOS-3983: the fix for a red main, seated alone as the head; nobody else is seated until it lands or leaves. */
  private fix: string | null = null;
  /**
   * BOS-4550: seated members whose own check failed while they still waited on a member ahead. Their commit may be sent back
   * without ever landing, so nobody behind them stacks on it: they stack on the member ahead (or main) instead. Kept when the
   * automatic re-run starts, so members already moved off it aren't restacked back onto it; cleared when it passes, restacks
   * fresh, lands or leaves.
   */
  private bypassed = new Set<string>();
  /**
   * BOS-3983: members moved back to waiting for the fix. Each stays stale ("fix_first"), seated again or not, until its own
   * landing has dropped what it held (movedBackSeen) or it leaves: a member re-seated before its next poll still holds a
   * check and a GitHub run on the broken main, and must stop them before it prepares again.
   */
  private bumped = new Set<string>();

  /** `laneAgeMs`: BOS-1803 background-lane ageing (see agedTier); missing or 0 = no ageing. */
  constructor(private readonly opts: { seats: () => number; now?: () => number; laneAgeMs?: () => number; unprovenCap?: () => number; spare?: () => number }) {}

  private now() {
    return (this.opts.now ?? Date.now)();
  }

  /** The members, head first (a copy, for the landing view and the tests). */
  list(): TrainMember[] {
    return this.members.map((m) => ({ ...m }));
  }

  /** Tickets waiting for a seat, in the order they'd be seated. */
  queue(): string[] {
    // BOS-1803: a background-lane ticket (2) that has waited the lane age since its place (first merge job's queue time) ranks
    // as ordinary, by that place. Its stored priority is left as is, so a later setting change re-ranks it on the next read.
    const t = this.now();
    const ageMs = this.opts.laneAgeMs?.() ?? 0;
    const tier = (w: { priority: number; place: number }) => agedTier(w.priority, t - w.place, ageMs);
    return [...this.waiting.entries()].sort(([, a], [, b]) => tier(a) - tier(b) || a.place - b.place || a.seq - b.seq).map(([id]) => id);
  }

  /** Restart (BOS-1289): seat these first, in this order (their old merge jobs' queue order), until all re-joined or `waitMs`. */
  seedOrder(order: string[], waitMs = TRAIN_SEED_WAIT_MS) {
    this.seed = order.length ? { order: [...order], until: this.now() + waitMs } : null;
    this.seenSince = new Set();
  }

  /**
   * BOS-3192: a train rebuilt after a server start (a takeover on every update) took its stall clocks from that moment, so a
   * line stalled across an update never reached the 45-minute no-landing alarm. Seeds them from the database instead: the
   * last landing (the newest merged merge-line row) and when the line became busy (the oldest live merge job's queue time).
   * The busy seed is used only by the busy spell the next join starts (an empty line has no stall); a later spell starts fresh.
   */
  seedClocks(seed: { busySince: number | null; lastLandingAt: number | null }) {
    if (seed.lastLandingAt !== null && seed.lastLandingAt > (this.lastLanding ?? -Infinity)) this.lastLanding = seed.lastLandingAt;
    if (seed.busySince === null) return;
    if (this.busySince !== null) this.busySince = Math.min(this.busySince, seed.busySince);
    else this.busySeed = seed.busySince;
  }

  /**
   * A landing that reached the merge (past every hold) asks for a place. Joining twice keeps the first place. `headOnly`: a
   * ticket whose merge on the tickets ahead wasn't clean (a conflict with one that may never land) is seated only as the head,
   * on main alone, where its result is the real one. It keeps its place; later tickets may take free seats past it a few
   * times (see admit), then it holds the line until the train ahead has drained.
   *
   * BOS-4336: `attempt` names the landing that joins. A place still held by another attempt of the same ticket (one the CEO
   * stopped, whose landing hasn't noticed yet) is given up first, as `leave` does, and this attempt joins afresh; that older
   * landing's own `leave` then changes nothing (see there). Before, the train was keyed by ticket only: on 16 Dec a retry 11 to
   * 16 s after a cancel_merge joined, then the stopped landing's exit removed the new attempt's place, and it waited for ever
   * (BOS-4303) or failed with "is not in the merge train" (BOS-4258).
   */
  join(ticketId: string, at: { priority: number; place: number; headOnly?: boolean; clash?: TrainClash | null; fixesMain?: boolean; attempt?: string }) {
    const held = this.attemptOf(ticketId);
    if (at.attempt !== undefined && held !== undefined && held !== at.attempt) this.leave(ticketId);
    if (this.index(ticketId) < 0 && !this.waiting.has(ticketId)) this.waiting.set(ticketId, { priority: at.priority, place: at.place, seq: this.seq++, headOnly: !!at.headOnly, passed: 0, clash: at.clash ?? null, attempt: at.attempt ?? null });
    if (at.fixesMain) this.fixFirst(ticketId);
    this.track();
  }

  /**
   * BOS-3983: main is red and this ticket fixes it. It becomes the only seated member, the head, prepared on main's tip alone:
   * every member seated before it was built on the broken main, so each would fail on the same red and force a restack of
   * whatever sat behind it (4 Dec: BOS-3563 waited in seat 3 behind BOS-3246, whose GitHub run failed only on the test it
   * fixed). The members it displaces go back to waiting with their tier and place kept (ahead of anyone who joins later at
   * the same place), and are stale ("fix_first") until seated again, so their landings drop their checks and GitHub runs.
   * Nobody else is seated until the fix lands or leaves. A second fix while one holds waits at its tier like any other
   * ticket. True when the train changed.
   */
  fixFirst(ticketId: string): boolean {
    if (this.fix !== null) return false;
    const i = this.index(ticketId);
    const w = this.waiting.get(ticketId);
    if (i < 0 && !w) return false;
    if (i === 0) {
      // Already the head, on main: the members behind it were prepared on its commit, which holds the fix, so they are not
      // built on the broken main and keep their seats. Only admissions stop until it lands (nothing new is seated on a red main).
      this.fix = ticketId;
      this.track();
      return true;
    }
    const others = this.members.filter((m) => m.ticketId !== ticketId);
    for (const m of others) {
      if (m.commit) this.lose(m.commit);
      // A negative seq sorts a displaced member before later joiners with the same tier and place, in its old seat order.
      this.waiting.set(m.ticketId, { priority: m.priority, place: m.place, seq: -1e9 + this.seq++, headOnly: false, passed: 0, clash: null, attempt: m.attempt ?? null });
      this.bumped.add(m.ticketId);
    }
    if (w) {
      this.waiting.delete(ticketId);
      this.members = [this.fresh(ticketId, w)];
      this.seenSince.add(ticketId);
    } else {
      // Already seated: it keeps what it prepared. Off the head, its base was a displaced member's commit, now lost, so it is
      // stale (ahead_left) and prepares again on main.
      this.members = this.members.filter((m) => m.ticketId === ticketId);
    }
    this.bumped.delete(ticketId);
    this.fix = ticketId;
    this.track();
    return true;
  }

  /** BOS-3983: the fix for a red main that holds the train alone, or null. */
  fixHolding(): string | null {
    return this.fix;
  }

  /** BOS-3983: this member was moved back for the fix and its landing hasn't dropped what it held on the broken main yet. */
  movedBack(ticketId: string): boolean {
    return this.bumped.has(ticketId);
  }

  /** BOS-3983: the landing has stopped its check and GitHub run on the broken main; from here it prepares like any seat. */
  movedBackSeen(ticketId: string) {
    this.bumped.delete(ticketId);
  }

  /**
   * BOS-1516: a waiting ticket's tier changes after it joined (the owner set Priority 1, or "Move to front" on a ticket with no
   * check job yet). Only a waiting member is touched: a seated one keeps its seat (members are never pushed out), and a lower
   * tier number (0 = first) can only move a ticket up. Returns true when the order changed.
   */
  retier(ticketId: string, priority: number): boolean {
    const w = this.waiting.get(ticketId);
    if (!w || priority >= w.priority) return false;
    w.priority = priority;
    this.track();
    return true;
  }

  /**
   * BOS-3879: "Move to front" for a ticket waiting for a seat. `retier` only lowers a tier, so an urgent ticket (already tier 0)
   * kept its join order and the move did nothing (BOS-3859, BOS-3873 on 6 Dec). This makes it the very next ticket seated:
   * the head of the waiting queue's tier (so it goes ahead of it among equal tiers) and a place before every other waiter. A
   * seated member keeps its seat, and the ticket already first in line (and already at the head's tier) is left as it is.
   * True when the order changed.
   */
  front(ticketId: string): boolean {
    const w = this.waiting.get(ticketId);
    if (!w) return false;
    const order = this.queue();
    const head = order[0];
    const headW = head && head !== ticketId ? this.waiting.get(head) : undefined;
    const tier = headW ? Math.min(w.priority, headW.priority) : w.priority;
    const place = [...this.waiting.values()].reduce((min, x) => Math.min(min, x.place), w.place) - 1;
    if (head === ticketId && w.priority <= tier) return false;
    w.priority = tier;
    w.place = place;
    this.track();
    return true;
  }

  /** Seats waiting tickets while seats are free; true when this ticket has a seat. Members are never pushed out by a later arrival. */
  seated(ticketId: string): boolean {
    this.admit();
    this.track();
    return this.index(ticketId) >= 0;
  }

  private seeding() {
    return !!this.seed && this.now() < this.seed.until && this.seed.order.some((id) => this.wanted(id));
  }

  /**
   * BOS-1515: keeps the stall clocks. An empty seat counts only while a ticket that could take it waits: a head-only ticket
   * alone, waiting for the members ahead to land, is the design (B2 sends it back if its clash reaches main), not a stall. It
   * does count when the head-only ticket has been passed `seats` times and holds the line for others (14 Nov).
   */
  private track() {
    const t = this.now();
    const blocked = [...this.waiting.values()].some((w) => !w.headOnly);
    // BOS-3983: seats left empty while the fix for a red main holds the train alone are the design, not a stall.
    const empty = this.seatFree() && blocked && !this.seeding() && !this.capHolds() && this.fix === null;
    if (!empty) this.emptySince = null;
    else this.emptySince ??= t;
    if (!this.size) this.busySince = this.thrashSince = null;
    else if (this.busySince === null) {
      this.busySince = Math.min(t, this.busySeed ?? t);
      this.busySeed = null;
    }
  }

  /** BOS-1515: waiting head-only tickets, in line order, with their clash and whether they hold the line now. */
  heldAlone(): HeldAlone[] {
    const seats = Math.max(1, this.opts.seats());
    return this.queue()
      .map((id) => [id, this.waiting.get(id)!] as const)
      .filter(([, w]) => w.headOnly)
      .map(([id, w]) => ({ ticketId: id, clash: w.clash ? { ...w.clash, with: [...w.clash.with], files: [...w.clash.files] } : null, passed: w.passed, holdsLine: w.passed >= seats && this.members.length > 0 }));
  }

  /** BOS-1515: the clash a waiting ticket was held alone for, if any. */
  clashOf(ticketId: string): TrainClash | null {
    return this.waiting.get(ticketId)?.clash ?? null;
  }

  /** BOS-1515: the facts the stall alarm and server_status read. Reading also brings the clocks up to date (seats can change). */
  facts(): TrainFacts {
    this.track();
    const noLandingSince = this.busySince === null ? null : Math.max(this.busySince, this.lastLanding ?? 0);
    return {
      seats: Math.max(1, this.opts.seats()),
      seated: this.seatedIds(),
      waiting: this.queue(),
      heldAlone: this.heldAlone(),
      emptySeatSince: this.emptySince,
      lastLandingAt: this.lastLanding,
      noLandingSince,
      seeding: this.seeding(),
      thrashSince: this.thrashSince,
      failedWaiting: this.members.filter((m) => m.status === "failed" && this.failure(m.ticketId) !== "stands").map((m) => m.ticketId),
      // A deferred member already covered by the pass behind it has its proof: it is a passed seat that should land, so the
      // stuck-line rules (passed-not-landed) see it again.
      ciDeferred: this.members.filter((m) => this.deferredOpen(m)).map((m) => m.ticketId),
    };
  }

  /**
   * BOS-4015: a seat is free while fewer than `seats` members need a check slot and the train is under its ceiling. A member
   * whose own check passed (status "passed": waiting on GitHub CI, or on the member ahead to land) needs no slot.
   */
  private seatFree(): boolean {
    const seats = Math.max(1, this.opts.seats());
    const needSlot = this.members.filter((m) => m.status !== "passed").length;
    return needSlot < seats && this.members.length < seats * TRAIN_SEAT_CEILING;
  }

  /** BOS-4239: a member that rides on the run of a member behind it and isn't covered by a pass yet. */
  private deferredOpen(m: TrainMember): boolean {
    return m.ci === "deferred" && !this.ciCleared(m.ticketId);
  }

  /** BOS-3859: seated members that haven't proven themselves: their own check hasn't passed, or GitHub's run is pending or failed. */
  private unproven(): number {
    // BOS-4239: a deferred member's GitHub proof is still to come (on the run of the member behind), so it counts as a pending
    // one until that run passes and covers it.
    return this.members.filter((m) => !(m.status === "passed" && m.ci !== "pending" && m.ci !== "failed" && !this.deferredOpen(m))).length;
  }

  /** BOS-4550: a seated member whose check has failed while it still waits on a member ahead (and may be sent back). */
  private failedWaiting(m: TrainMember): boolean {
    return m.status === "failed" && this.bypassed.has(m.ticketId);
  }

  /**
   * BOS-4550: the member a ticket at `i` stacks on: the nearest member ahead whose commit is not bypassed, or null for main
   * when every member ahead is skipped (after the head landed, a failed member can be the head and still skipped).
   */
  private baseMember(i: number): TrainMember | null {
    let j = i - 1;
    while (j >= 0 && this.bypassed.has(this.members[j]!.ticketId)) j--;
    return j < 0 ? null : this.members[j]!;
  }

  /** The member at `i` is built, directly or through members between, on a skipped member's commit. */
  private onBypassed(i: number): boolean {
    let base = this.members[i]!.base;
    for (let j = i - 1; j >= 0; j--) {
      const x = this.members[j]!;
      if (!base || x.commit !== base) continue;
      if (this.bypassed.has(x.ticketId)) return true;
      base = x.base;
    }
    return false;
  }

  /**
   * BOS-3859: true while the unproven cap keeps the next ticket out of a free seat, so the stall clock doesn't read it as an
   * empty seat. A merge-line fix (priority 0, not head-only) is never held by the cap.
   */
  private capHolds(): boolean {
    if (this.capVerdict() === "cap") return true;
    // BOS-4550: while a seated member's check has failed and it waits on the member ahead, nobody new is seated behind it (a
    // priority-0 fix still goes first and skips the failed member's commit, as baseMember does). Otherwise the next ticket
    // would repeat its failure: on 22 Dec three tickets were seated on a member whose check had failed 38 to 46 minutes
    // earlier. Once its re-run starts it is no longer "failed", so new tickets aren't held; they skip its commit too.
    if (this.members.some((m) => this.failedWaiting(m))) return ![...this.waiting.values()].some((w) => w.priority === 0 && !w.headOnly);
    return false;
  }

  /**
   * BOS-4217: why a ticket waiting for a seat is not seated yet: "full" (every seat taken), "cap" (an empty seat the unproven
   * cap keeps it out of), "seeding" (seats are held for the tickets that were in the line before a restart), "fix" (the fix
   * for a red main holds the line alone), "failed_ahead" (a seated merge's check failed and it waits on the ticket ahead),
   * "held_alone" (a head-only ticket, waiting to land on main alone while members are seated), "behind_held_alone" (behind a
   * head-only ticket that has passed the line and holds it), or "none" (free, about to be seated). Read the same way as admit
   * and track.
   */
  waitWhy(ticketId?: string): TrainWaitWhy {
    const seats = Math.max(1, this.opts.seats());
    if (this.fix !== null) return "fix";
    if (this.seeding()) return "seeding";
    if (!this.seatFree()) return "full";
    if (this.members.some((m) => this.failedWaiting(m))) {
      if ([...this.waiting.values()].some((w) => w.priority === 0 && !w.headOnly)) return "none";
      return "failed_ahead";
    }
    if (this.members.length > 0) {
      const order = this.queue();
      if (ticketId === undefined) {
        if (order.some((id) => this.waiting.get(id)?.headOnly)) return "held_alone";
      } else {
        if (this.waiting.get(ticketId)?.headOnly) return "held_alone";
        const idx = order.indexOf(ticketId);
        const ahead = idx < 0 ? [] : order.slice(0, idx);
        if (ahead.some((id) => { const w = this.waiting.get(id); return w?.headOnly === true && w.passed >= seats; })) return "behind_held_alone";
      }
    }
    return this.capVerdict() === "cap" ? "cap" : "none";
  }

  /** The unproven cap's verdict: "cap" while it keeps the next ticket out, "free" otherwise (see capHolds). */
  private capVerdict(): "cap" | "free" {
    // BOS-3940: a free check slot with no queued check to take it is capacity going to waste (7 Dec 10:00: two members waited
    // on GitHub, three tickets waited for a seat, most slots idle). Each such slot lets one more member be unproven; the caller
    // reads it again on every poll.
    // BOS-4013: the spare count already leaves out every running and queued check, members' own included, so it is not added to
    // the unproven count (which holds those same members: 4 unproven with 3 running was 4 < 2 + 2, a held seat beside an idle
    // slot, 8 times over 5 minutes on 7-8 Dec). Past the cap, a ticket is seated while an idle slot is left unclaimed: a member
    // still preparing has no check job yet, so the spare count doesn't know it, but it will take one of those slots. That also
    // stops one admit pass, which reads spare once, from seating more tickets than there are idle slots.
    if (this.unproven() < Math.max(1, this.opts.unprovenCap?.() ?? TRAIN_UNPROVEN_CAP)) return "free";
    const spare = Math.max(0, Math.floor(this.opts.spare?.() ?? 0));
    const claimed = this.members.filter((m) => m.status === "preparing").length;
    if (spare > claimed) return "free";
    return [...this.waiting.values()].some((w) => w.priority === 0 && !w.headOnly) ? "free" : "cap";
  }

  private admit() {
    const seats = Math.max(1, this.opts.seats());
    while (this.seatFree() && this.waiting.size) {
      // BOS-3983: the fix for a red main lands alone first.
      if (this.fix !== null) return;
      if (this.capHolds()) return;
      if (this.seed && (this.now() >= this.seed.until || this.seed.order.every((id) => !this.wanted(id)))) this.seed = null;
      let next: string | undefined;
      const order = this.queue();
      // A merge-line fix (priority 0) never waits for the restart hold (Brains' build point 5).
      const fix = order.find((id) => this.waiting.get(id)!.priority === 0 && !this.waiting.get(id)!.headOnly);
      if (this.seed && !fix) {
        // Old order first: the first seeded ticket not seated yet. If it hasn't re-joined, nobody is seated until it does (or time's up).
        next = this.seed.order.find((id) => this.index(id) < 0 && this.wanted(id));
        if (!next || !this.waiting.has(next)) return;
      } else {
        // A head-only ticket is seated when the train is empty. Others may pass it meanwhile (it keeps its place), but each only
        // `seats` times: then it holds the line until the train drains, so it can't be starved (Brains' build point 2).
        for (const id of order) {
          const w = this.waiting.get(id)!;
          if (!w.headOnly || !this.members.length) {
            next = id;
            break;
          }
          if (w.passed >= seats) break;
        }
        if (!next) return;
        for (const id of order) {
          if (id === next) break;
          this.waiting.get(id)!.passed++;
        }
      }
      const w = this.waiting.get(next)!;
      this.waiting.delete(next);
      this.members.push(this.fresh(next, w));
      this.seenSince.add(next);
    }
  }

  /** A newly seated member, preparing from now. */
  private fresh(ticketId: string, w: { priority: number; place: number; attempt?: string | null }): TrainMember {
    this.bypassed.delete(ticketId);
    return { ticketId, priority: w.priority, place: w.place, base: null, commit: null, tree: null, status: "preparing", restacks: 0, rerun: false, preparedAt: null, quick: 0, ci: "none", checkStarted: false, preparingAt: this.now(), attempt: w.attempt ?? null };
  }

  /** Tickets seated (or gone) since the seed: a seeded ticket is waited for only until it has been seated once or left. */
  private seenSince = new Set<string>();
  private wanted(id: string) {
    return !this.seenSince.has(id);
  }

  private index(ticketId: string) {
    return this.members.findIndex((m) => m.ticketId === ticketId);
  }

  private member(ticketId: string) {
    const m = this.members[this.index(ticketId)];
    if (!m) throw new Error(`Ticket ${ticketId} is not in the merge queue.`);
    return m;
  }

  isHead(ticketId: string) {
    return this.index(ticketId) === 0;
  }

  /** Position (0 = head) and the members whose commits this one is built on, for the merge-line record; null when not seated. */
  place(ticketId: string): { place: number; ahead: string[] } | null {
    const i = this.index(ticketId);
    if (i < 0) return null;
    // BOS-4550: a member whose commit is skipped (a failed check waiting on the member ahead) is not in the base.
    return { place: i + 1, ahead: this.members.slice(0, i).filter((m) => !this.bypassed.has(m.ticketId)).map((m) => m.ticketId) };
  }

  /**
   * Where to prepare: null = on main (the head), otherwise the prepared commit of the member ahead. `wait` while the member
   * ahead hasn't prepared yet. BOS-4550: a failed member is skipped, so the ticket is prepared on the member ahead of the
   * failed one, or on main when the failed member is the head.
   */
  baseFor(ticketId: string): { wait: true } | { wait: false; base: string | null } {
    const i = this.index(ticketId);
    if (i < 0) throw new Error(`Ticket ${ticketId} is not in the merge queue.`);
    if (i === 0) return { wait: false, base: null };
    const ahead = this.baseMember(i);
    if (!ahead) return { wait: false, base: null };
    // A copy holding a skipped member's commit is about to be rebuilt: wait for the new one.
    return ahead.commit && !this.onBypassed(this.index(ahead.ticketId)) ? { wait: false, base: ahead.commit } : { wait: true };
  }

  /**
   * BOS-4943: the git tree of the seated member whose prepared commit is `commit`, or null when `commit` is main's tip or
   * unknown. Used to key narrowed merge-check reuse on the base's content rather than a timestamp-sensitive prepared commit id.
   */
  treeOf(commit: string | null | undefined): string | null {
    if (!commit) return null;
    return this.members.find((m) => m.commit === commit)?.tree ?? null;
  }

  /**
   * Prepare came back: `base` is the commit it was really built on (the runner's targetSha). `onMain`: it was prepared on main
   * (no base asked for), so `base` is main's tip as the runner just fetched it.
   */
  prepared(ticketId: string, p: { base: string; commit: string; tree: string; onMain?: boolean }) {
    if (p.onMain) this.onMain(p.base);
    // BOS-3983: moved back for a red main's fix while this prepare (or a queued job's retarget) was in flight: the copy is for a
    // seat it no longer has. Dropped here; stale() says fix_first, and the landing cancels the job and waits for a seat again.
    if (this.bumped.has(ticketId) || this.index(ticketId) < 0) return;
    const m = this.member(ticketId);
    if (m.commit && m.commit !== p.commit) this.lose(m.commit);
    // A new commit is one GitHub hasn't seen: its CI starts again (a same tree is reused by publishAndWait's passed trees).
    if (m.commit !== p.commit) m.ci = "none";
    // BOS-4239: a new commit means a new check job (or a retargeted one, queued again).
    Object.assign(m, { base: p.base, commit: p.commit, tree: p.tree, status: "checking" as const, preparedAt: this.now(), checkStarted: false, preparingAt: null });
  }

  /** The check job was moved to a new tree while queued (BOS-1344 retarget): same as a prepare. */
  retargeted(ticketId: string, p: { base: string; commit: string; tree: string; onMain?: boolean }) {
    this.prepared(ticketId, p);
  }

  /**
   * BOS-1604: `sha` is main's tip, so it landed, whatever the train thought. On 15 Nov BOS-1549's push reached main while the
   * runner update cut off the answer: its landing ended as a failure, leave() put its commit in `lost`, and that commit was
   * main's tip. Every head then prepared on main, was "stale" (ahead_left) at the first poll and restacked, for over an hour.
   * A commit seen on main is never lost.
   */
  onMain(sha: string) {
    if (!sha) return;
    if (!this.superseded.has(sha)) this.tip = sha;
    this.lost.delete(sha);
  }

  /** Main's tip as last seen by a prepare on main; a commit equal to it is never marked lost. */
  private tip: string | null = null;

  /**
   * BOS-4550: main tips that a landing has moved past. A late answer about main (a clash's land-alone probe, or a prepare on
   * main behind a skipped head) can name an older tip; it must not roll `tip` back and falsely mark the new head stale.
   */
  private superseded = new Set<string>();

  private lose(commit: string) {
    if (commit !== this.tip) this.lost.add(commit);
  }

  /** Why this member must prepare again, or null when its base still holds. */
  stale(ticketId: string): RestackWhy | null {
    if (this.bumped.has(ticketId)) return "fix_first";
    const i = this.index(ticketId);
    if (i < 0) return null;
    const m = this.members[i]!;
    if (!m.base) return null;
    if (i === 0) {
      if (this.lost.has(m.base)) return "ahead_left";
      // BOS-4550: a member that skipped a failed one is on main when the head lands; if the skipped member then passes and lands
      // first, this member is still on the old main and must prepare on the new one rather than stay stale-free.
      if (this.tip !== null && m.base !== this.tip) return "main_moved";
      return null;
    }
    const ahead = this.baseMember(i);
    if (!ahead) {
      // Every member ahead is skipped: this member is built on main. It stays valid while main hasn't moved past its base.
      return this.tip !== null && m.base !== this.tip ? "main_moved" : null;
    }
    if (!ahead.commit) return "ahead_changed";
    if (ahead.commit === m.base) return null;
    return this.lost.has(m.base) && !this.members.some((x) => x.commit === m.base) ? "ahead_left" : "ahead_changed";
  }

  /** The member starts again on a new base: it drops what it prepared. False once the cap is reached (fall back to land()'s back-off). */
  restack(ticketId: string): boolean {
    const m = this.member(ticketId);
    this.bypassed.delete(ticketId);
    if (m.commit) this.lose(m.commit);
    // BOS-1604: a restack sooner than a check could have run counts as quick; a run of them is a loop, not a busy train.
    m.quick = m.preparedAt !== null && this.now() - m.preparedAt < TRAIN_QUICK_RESTACK_MS ? m.quick + 1 : 0;
    if (m.quick >= TRAIN_THRASH_QUICK) this.thrashSince ??= this.now();
    Object.assign(m, { base: null, commit: null, tree: null, status: "preparing" as const, rerun: false, preparedAt: null, ci: "none" as const, checkStarted: false, preparingAt: this.now() });
    m.restacks++;
    return m.restacks <= TRAIN_RESTACK_CAP;
  }

  /**
   * BOS-1604: how long this member waits before it prepares again. The first quick restack is free (the member ahead really
   * did change); from the second in a row it doubles from TRAIN_RESTACK_BACKOFF_MS up to the max, so a train whose base keeps
   * going stale costs a prepare every few minutes, not every 3 s, and the check queue isn't flooded meanwhile.
   */
  backoffMs(ticketId: string): number {
    const m = this.members[this.index(ticketId)];
    if (!m || m.quick < 2) return 0;
    return Math.min(TRAIN_RESTACK_BACKOFF_MS * 2 ** (m.quick - 2), TRAIN_RESTACK_BACKOFF_MAX_MS);
  }

  /** BOS-1604: since when members have restacked in a loop (TRAIN_THRASH_QUICK quick restacks in a row); cleared by a landing. */
  private thrashSince: number | null = null;

  // A member moved back to waiting for a red main's fix (BOS-3983) while its check ran is no longer seated: the result is for a
  // tree that won't land, so it is dropped here and stale() sends the landing back to wait for a seat.
  passed(ticketId: string) {
    const m = this.members[this.index(ticketId)];
    if (m && !this.bumped.has(ticketId)) {
      m.status = "passed";
      this.bypassed.delete(ticketId);
    }
  }

  failed(ticketId: string) {
    const m = this.members[this.index(ticketId)];
    if (!m || this.bumped.has(ticketId)) return;
    m.status = "failed";
    // BOS-4550: only a failure still waiting on a member ahead makes this commit a base to skip. A failure whose turn has come
    // (every member ahead passed) is re-run once (DR-059 3b) or sent back: those behind keep waiting on it and are not restacked.
    const i = this.index(ticketId);
    if (this.members.slice(0, i).every((x) => x.status === "passed") || this.stale(ticketId) || this.onBypassed(i)) return;
    this.bypassed.add(ticketId);
    // A failure behind, built on this commit, was inherited from it, even when it was reported first. Left skipped, those
    // further back rebuilt without it and then again once it rebuilt, and the second restack backed off 15 s.
    for (let k = i + 1; k < this.members.length; k++) if (this.onBypassed(k)) this.bypassed.delete(this.members[k]!.ticketId);
  }

  /**
   * The one flaky re-run (DR-059 answer 3b) is running: those behind keep waiting on this member. BOS-4550: a member already
   * moved off a failed commit stays skipped while the re-run runs, so it isn't restacked back onto it; new tickets are not held
   * during the re-run and skip it too. Returns false if it already had it.
   */
  rerun(ticketId: string): boolean {
    const m = this.member(ticketId);
    if (m.rerun) return false;
    m.rerun = true;
    m.status = "checking";
    return true;
  }

  /**
   * Attribution: a failed check is this member's only once every member ahead has passed on its current tree. If this member is
   * stale (one ahead failed and left, or changed), it restacks without it: no bounce charged. Otherwise it waits.
   */
  failure(ticketId: string): FailureVerdict {
    if (this.stale(ticketId)) return "restack";
    const i = this.index(ticketId);
    if (i < 0) return "stands";
    return this.members.slice(0, i).every((m) => m.status === "passed") ? "stands" : "wait";
  }

  /**
   * BOS-2360: GitHub CI on a member's commit, as the gate's wait reports it. `commit` is the commit the wait was for: a report
   * for a commit the member has since replaced (a restack raced the wait's end) is dropped.
   */
  ciState(ticketId: string, commit: string, state: Exclude<TrainCi, "none">) {
    const m = this.members[this.index(ticketId)];
    if (m && m.commit === commit) m.ci = state;
  }

  /**
   * BOS-4239: the member no longer rides on the run of a member behind it (ciPlan moved to hold or push): back to "none", so
   * the stuck-line rules and the BOS-3859 cap read it as a member with no GitHub run, not one covered by another's.
   */
  ciUndefer(ticketId: string) {
    const m = this.members[this.index(ticketId)];
    if (m && m.ci === "deferred") m.ci = "none";
  }

  /** BOS-4239: GitHub CI on a member's current commit, for the members ahead deciding whether its run is under way. */
  ciOf(ticketId: string): TrainCi | null {
    const m = this.members[this.index(ticketId)];
    return m ? m.ci : null;
  }

  /**
   * BOS-2360: the member whose GitHub pass covers this one: itself when its own run passed, else the nearest member behind it
   * in an unbroken stack (each one prepared on the commit of the one ahead) whose run passed. That member's tree holds this
   * member's change, so GitHub passed it. Null when none has.
   */
  ciCoveredBy(ticketId: string): { ticketId: string; commit: string } | null {
    const i = this.index(ticketId);
    if (i < 0) return null;
    const self = this.members[i]!;
    if (!self.commit) return null;
    if (self.ci === "passed") return { ticketId: self.ticketId, commit: self.commit };
    let ahead = self;
    for (let j = i + 1; j < this.members.length; j++) {
      const m = this.members[j]!;
      // BOS-4550: a skipped failed member's commit is not in a stack behind it; the member behind is built on the one ahead.
      if (this.bypassed.has(m.ticketId)) continue;
      if (!m.commit) return null;
      if (m.base !== ahead.commit) return null;
      if (m.ci === "passed") return { ticketId: m.ticketId, commit: m.commit };
      ahead = m;
    }
    return null;
  }

  /** BOS-2360: GitHub CI lets this member land: its own run passed or was accepted, or a pass behind it covers it. */
  ciCleared(ticketId: string): boolean {
    const i = this.index(ticketId);
    if (i < 0) return false;
    return this.members[i]!.ci === "accepted" || this.ciCoveredBy(ticketId) !== null;
  }

  /**
   * BOS-2360: a member's GitHub run failed (after the gate's own flake handling). Like failure() for the gate's check, but
   * a pass behind it decides first: it covers this member, whatever is ahead.
   */
  ciFailure(ticketId: string): CiFailureVerdict {
    if (this.ciCoveredBy(ticketId)) return "covered";
    if (this.stale(ticketId)) return "restack";
    const i = this.index(ticketId);
    if (i < 0) return "stands";
    return this.members.slice(0, i).every((m) => this.ciCleared(m.ticketId)) ? "stands" : "wait";
  }

  /** BOS-4239: a runner took this member's merge check on `commit` (a report for a commit it has since replaced is dropped). */
  checkStarted(ticketId: string, commit: string) {
    const m = this.members[this.index(ticketId)];
    if (m && m.commit === commit) m.checkStarted = true;
  }

  /**
   * BOS-4239 (amends DR-073 rule 2): push this member's merge copy to GitHub now, defer to a member behind it, or hold. Before,
   * every member pushed its own copy the moment it was prepared, though a pass on the last member of an unbroken stack covers
   * every member ahead (ciCoveredBy): 166 of 1,008 GitHub waits on 1 to 11 Dec ended "covered", and a server takeover or a
   * main move re-seated whole stacks at once, each member pushing (11 Dec 10:13:34 to 10:13:54, five pushes). Now:
   * 1. its own check failed: hold (the train's failure attribution decides; a re-run makes it "checking" again);
   * 2. a member behind it in an unbroken stack will run on GitHub for it: defer to the furthest such member. One will when its
   *    run is pending or passed, or it has pushed nothing yet and neither its check nor its GitHub run failed. A member right
   *    behind that is still preparing, or still on this member's previous commit (it is about to restack onto this one),
   *    counts for TRAIN_CI_DEFER_PREP_MS (it will be built on this commit);
   * 3. otherwise it is the last of its stack: push once any member of that stack has had its check start (the queue serves
   *    seats head first, so normally the head's), else hold: a push before any check runs is the one a restack wastes.
   * Read again on every poll, so a member behind that fails on GitHub, leaves or restacks ends the deferral at once and this one
   * pushes its own (DR-073 rule 4's failure handling then runs as before). A ticket not seated pushes, as before.
   */
  ciPlan(ticketId: string): CiPlan {
    const i = this.index(ticketId);
    if (i < 0) return { kind: "push" };
    const m = this.members[i]!;
    if (m.status === "failed") return { kind: "hold" };
    let to: string | null = null;
    if (!this.bypassed.has(m.ticketId)) {
      let ahead = m;
      for (let j = i + 1; j < this.members.length; j++) {
        const b = this.members[j]!;
        // BOS-4550: a skipped failed member is not in the stack; the member behind it is built on `ahead` instead.
        if (this.bypassed.has(b.ticketId)) continue;
        if (!ahead.commit) break;
        if (b.status === "preparing" && !b.commit) {
          if (b.preparingAt !== null && this.now() - b.preparingAt < TRAIN_CI_DEFER_PREP_MS) to = b.ticketId;
          break;
        }
        if (!b.commit) break;
        if (b.base !== ahead.commit) {
          // Still on the commit the member ahead had before it was prepared again (main moved, or one further ahead left): the
          // train restacks it onto `ahead` on its next poll, so it counts as preparing, from when `ahead` got its new commit.
          // Seen in the main-moved test: the restacks go one member at a time, and D pushed while E still waited to restack.
          if (b.status !== "failed" && ahead.preparedAt !== null && this.now() - ahead.preparedAt < TRAIN_CI_DEFER_PREP_MS) to = b.ticketId;
          break;
        }
        // "accepted" covers nobody (it lands with no pass of its own), so it never runs for the members ahead.
        const runs = b.ci === "pending" || b.ci === "passed" || ((b.ci === "none" || b.ci === "deferred") && b.status !== "failed");
        if (runs) to = b.ticketId;
        ahead = b;
      }
    }
    if (to) return { kind: "defer", to };
    const stack: TrainMember[] = [m];
    let k = i;
    while (k > 0) {
      let p = k - 1;
      while (p >= 0 && this.bypassed.has(this.members[p]!.ticketId)) p--;
      if (p < 0) break;
      const prev = this.members[p]!;
      if (this.members[k]!.base === null || this.members[k]!.base !== prev.commit) break;
      stack.unshift(prev);
      k = p;
    }
    const begun = stack.some((x) => x.checkStarted || x.status === "passed" || x.status === "failed");
    return begun ? { kind: "push" } : { kind: "hold" };
  }

  /** The head pushed `commit` (its prepared commit): it leaves, and the member behind's base is now main. */
  landed(ticketId: string) {
    const i = this.index(ticketId);
    if (i < 0) return;
    const [m] = this.members.splice(i, 1);
    this.bypassed.delete(ticketId);
    // BOS-4550: the base it landed on is now behind main; a late answer naming it must not roll `tip` back.
    if (m?.base && m.base !== m.commit) this.superseded.add(m.base);
    if (m?.commit) this.onMain(m.commit);
    if (this.fix === ticketId) this.fix = null;
    this.lastLanding = this.now();
    this.thrashSince = null;
    this.track();
  }

  /**
   * Leaves without landing (sent back, an error, the ticket left review, the switch was turned off for it). Its commit is lost, so
   * the member behind is stale. Safe to call twice, and for a ticket that is only waiting.
   *
   * BOS-4336: with `attempt`, only that attempt's place is given up: a ticket whose place a newer attempt already holds (see
   * `join`) keeps it, and the call changes nothing.
   */
  leave(ticketId: string, attempt?: string) {
    if (attempt !== undefined) {
      const held = this.attemptOf(ticketId);
      if (held !== undefined && held !== attempt) return;
    }
    this.waiting.delete(ticketId);
    this.seenSince.add(ticketId);
    this.bumped.delete(ticketId);
    this.bypassed.delete(ticketId);
    if (this.fix === ticketId) this.fix = null;
    const i = this.index(ticketId);
    if (i >= 0) {
      const [m] = this.members.splice(i, 1);
      if (m?.commit) this.lose(m.commit);
    }
    this.track();
  }

  get size() {
    return this.members.length + this.waiting.size;
  }

  /**
   * BOS-4336: the attempt that holds this ticket's place, seated or waiting: its id, null for a place joined without one, and
   * undefined when the ticket is not in the train at all.
   */
  attemptOf(ticketId: string): string | null | undefined {
    const m = this.members[this.index(ticketId)];
    if (m) return m.attempt ?? null;
    const w = this.waiting.get(ticketId);
    return w ? (w.attempt ?? null) : undefined;
  }

  /** BOS-4010: true while this ticket has joined and waits for a seat (not seated, not left). */
  isWaiting(ticketId: string): boolean {
    return this.waiting.has(ticketId);
  }

  /** Seated tickets, head first (BOS-1504: the check queue serves their merge jobs in this order). */
  seatedIds(): string[] {
    return this.members.map((m) => m.ticketId);
  }

  /**
   * BOS-1504: a merge job of this ticket must not take a check slot now. True while it waits for a seat, and after a restart
   * while the seed still names it and it hasn't been seated or left (its landing may not have re-joined yet). A slot spent on
   * it would check a tree no landing uses: when it is seated, it prepares again on the train's base.
   */
  withheld(ticketId: string): boolean {
    if (this.index(ticketId) >= 0) return false;
    if (this.waiting.has(ticketId)) return true;
    return !!this.seed && this.now() < this.seed.until && this.seed.order.includes(ticketId) && this.wanted(ticketId);
  }
}

/** One train per project, on the server in charge. Cleared only by a restart (the train is rebuilt, never stored). */
// lost on restart, harmless because the train is rebuilt from the live merge jobs in their old order (BOS-1289), and the runner's expectBase + tree check refuse any push a wrong rebuild would make.
const trains = new Map<string, MergeTrain>();

// lost on restart, harmless because every trainFor() call sets it again from the check_slots setting.
const seatCounts = new Map<string, number>();

// lost on restart, harmless because every landing's trainFor() call sets it again from the merge_train_unproven_cap setting (BOS-3859).
const unprovenCaps = new Map<string, number>();

// lost on restart, harmless because a landing waiting for a seat sets it again on every poll (BOS-3940), and without it the cap holds as before.
const spares = new Map<string, number>();

/** BOS-3940: free check slots with nothing queued to use them, for the project's train (see MergeTrain's `spare`). */
export function setTrainSpare(projectId: string, n: number) {
  spares.set(projectId, Math.max(0, n));
}

/**
 * BOS-1803: the tier a wait ranks at: background lane (2) once it has waited `ageMs` ranks as ordinary (1); `ageMs` <= 0 never
 * ages. Here (pure) so the train and the check queue rank the same way; the setting lives beside checkPriority in check-gate.ts.
 */
export function agedTier(tier: number, waitedMs: number, ageMs: number): number {
  return tier === 2 && ageMs > 0 && waitedMs >= ageMs ? 1 : tier;
}

// lost on restart, harmless because every trainFor() call sets it again from the background_lane_age_minutes setting.
let laneAge = 0;

/** BOS-1803: the background-lane age every train ranks its waiting tickets by (the owner's setting changed, or a landing read it). */
export function setTrainLaneAge(ms: number) {
  laneAge = Math.max(0, ms);
}

/** The project's train; `seats` (check_slots, read by the caller) and `laneAgeMs` (BOS-1803) apply from now on. `created`: first use since the server started. */
export function trainFor(projectId: string, seats: number, laneAgeMs?: number, unprovenCap?: number): { train: MergeTrain; created: boolean } {
  seatCounts.set(projectId, seats);
  if (unprovenCap !== undefined) unprovenCaps.set(projectId, unprovenCap);
  if (laneAgeMs !== undefined) setTrainLaneAge(laneAgeMs);
  const had = trains.get(projectId);
  if (had) return { train: had, created: false };
  const train = new MergeTrain({ seats: () => seatCounts.get(projectId) ?? 1, laneAgeMs: () => laneAge, unprovenCap: () => unprovenCaps.get(projectId) ?? TRAIN_UNPROVEN_CAP, spare: () => spares.get(projectId) ?? 0 });
  trains.set(projectId, train);
  return { train, created: true };
}

/**
 * BOS-1516: raise a ticket waiting for a seat in this project's train to a higher tier (Priority 1 set, or "Move to front").
 * False when this server has no train, or the ticket isn't waiting for a seat (not joined yet, already seated, or already that high).
 * lost on restart, harmless because the landing's wait loop re-reads the ticket's urgent mark every poll and calls this again.
 */
export function retierWaiting(projectId: string, ticketId: string, priority: number): boolean {
  return trains.get(projectId)?.retier(ticketId, priority) ?? false;
}

/**
 * BOS-3879: make a ticket waiting for a seat (in any project's train on this server) the very next one seated, whatever its
 * tier. The CEO's prioritise_merge and the owner's Move to front use it for a ticket with no check job yet. False when this
 * server has no train or the ticket isn't waiting for a seat (it hasn't joined, is already seated, or is already first).
 */
export function frontWaiting(ticketId: string): boolean {
  for (const train of trains.values()) if (train.front(ticketId)) return true;
  return false;
}

/**
 * BOS-1504: what the check queue needs from a project's train: the seated tickets (head first) and which tickets' merge jobs to
 * hold back. Null when this server has no train for the project (a standby copy, or no landing since it started): then the
 * queue serves as it did before. Runners connect only to the server in charge, so the queue's pump runs beside the trains.
 */
export function trainView(projectId: string): { seated: string[]; waiting: string[]; withheld: (ticketId: string) => boolean; waitingWhy: (ticketId: string) => TrainWaitWhy | null } | null {
  const train = trains.get(projectId);
  return train ? { seated: train.seatedIds(), waiting: train.queue(), withheld: (id) => train.withheld(id), waitingWhy: (id) => (train.isWaiting(id) ? train.waitWhy(id) : null) } : null;
}

/**
 * BOS-4010: true while the ticket's landing waits for a seat in any project's train on this server. Such a merge holds no check
 * slot (its check starts once it is seated), so the restart cap after a server start must not count it: on 8 Dec restarted
 * merges sat 2 to 2.5 hours in this wait, each holding one of the 4 restart places, while later approvals passed the held ones.
 */
export function waitingForSeat(ticketId: string): boolean {
  for (const train of trains.values()) if (train.isWaiting(ticketId)) return true;
  return false;
}

/** BOS-1515: the train's facts (seats, who waits, held-alone clashes, stall clocks); null when this server has no train for it. */
export function trainFacts(projectId: string): TrainFacts | null {
  return trains.get(projectId)?.facts() ?? null;
}

/** BOS-1515: the projects this server has a train for (the stall sweep walks these). */
export function trainProjects(): string[] {
  return [...trains.keys()];
}

// lost on restart, harmless: a waiting ticket's first trial runs whatever the count is (its last-seen value starts unset).
const mainGens = new Map<string, number>();

/**
 * BOS-1515 (B2): main moved for this project (a ticket landed through Boss Man). Waiting tickets try a merge on main again when
 * this changes. A merge made outside Boss Man doesn't count here; the waiting loop's fallback trial catches it.
 */
export function mainMoved(projectId: string) {
  mainGens.set(projectId, (mainGens.get(projectId) ?? 0) + 1);
}

export function mainGen(projectId: string): number {
  return mainGens.get(projectId) ?? 0;
}

/** Tests only: forget every train, as a restart does. */
export function resetTrains() {
  trains.clear();
  seatCounts.clear();
  unprovenCaps.clear();
  spares.clear();
  mainGens.clear();
  laneAge = 0;
}
