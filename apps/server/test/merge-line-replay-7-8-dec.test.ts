import { describe, expect, it } from "vitest";
import { MergeTrain, type TrainCi, type TrainStatus } from "../src/services/merge-train.js";
import { DEC7_CAPACITY, DEC7_JOBS, DEC7_LINE, DEC7_LIVE_AT, DEC7_WINDOW_SEC } from "./fixtures/merge-line-7-8-dec.js";

/**
 * BOS-4013: replay of the merge line in the 24 hours after BOS-3950 went live (7-8 Dec, BOS-3951's reading). BOS-3951 found 8
 * spells over 5 minutes (126 minutes in all) where an approved ticket waited for a train seat while a seat and a check slot were
 * both free: capHolds() counted the seated members' running checks twice (unproven < cap + spare, where spare already leaves
 * those checks out).
 *
 * The replay rebuilds, from the recorded rows, at every moment: who waits for a seat, who is seated and in what state (preparing,
 * checking, passed or failed; GitHub pending, passed, failed), and how many check slots are running or queued. At each moment a
 * seat and a slot are free while a ticket waits, it asks the real MergeTrain (members set to those states, the spare count the
 * landing would read) whether the waiting ticket is seated. The fixed train must never leave such a spell standing for more than
 * 5 minutes. The rule before BOS-4013 is checked over the same replay too, so the test shows the replay finds BOS-3951's waits.
 *
 * It replays decisions over the recorded states, not a different history: under the fix the ticket would have been seated at
 * the start of the spell, which ends it.
 */

type Member = { seat: "waiting" | "seated"; status: TrainStatus; ci: TrainCi };

const SEED_WAIT_SEC = 180; // TRAIN_SEED_WAIT_MS: after a takeover the train waits for its old members on purpose
const LIMIT_SEC = 5 * 60;

function capacityAt(t: number): number {
  for (const [from, to, n] of DEC7_CAPACITY) if (t >= from && t < to) return n;
  return 5;
}

/** Slots running and queued at `t`, from check_jobs (a job that never started holds a queue place until it finished). */
function slotsAt(t: number): { running: number; queued: number } {
  let running = 0;
  let queued = 0;
  for (const [q, s, f] of DEC7_JOBS) {
    const end = f ?? Infinity;
    if (s !== null && s <= t && t < end) running++;
    else if (q <= t && t < (s ?? end)) queued++;
  }
  return { running, queued };
}

const unproven = (m: Member) => !(m.status === "passed" && m.ci !== "pending" && m.ci !== "failed");

/** Asks the real train: with these members seated and this spare count, is a ticket waiting for a seat seated? */
function trainSeats(seats: number, members: Member[], spare: number): boolean {
  const s = { v: 99 };
  const tr = new MergeTrain({ seats: () => seats, now: () => 0, spare: () => s.v });
  members.forEach((m, i) => {
    const id = `m${i}`;
    tr.join(id, { priority: 1, place: i });
    if (!tr.seated(id)) throw new Error("replay: a recorded member could not be seated");
    if (m.status === "preparing") return;
    tr.prepared(id, { base: "base", commit: `c${i}`, tree: `t${i}` });
    if (m.status === "passed") tr.passed(id);
    if (m.status === "failed") tr.failed(id);
    if (m.ci !== "none") tr.ciState(id, `c${i}`, m.ci);
  });
  s.v = spare;
  tr.join("waiter", { priority: 1, place: members.length });
  return tr.seated("waiter");
}

/** The rule before BOS-4013 (cap 2): unproven < 2 + spare. */
const oldRuleSeats = (members: Member[], spare: number) => members.filter(unproven).length < 2 + spare;

type Spell = { from: number; to: number };

function replay(seats: (cap: number, members: Member[], spare: number) => boolean): Spell[] {
  const line = [...DEC7_LINE].sort((a, b) => a[0] - b[0]);
  const times = new Set<number>([0]);
  for (const [t] of line) if (t >= 0 && t <= DEC7_WINDOW_SEC) times.add(t);
  for (const [q, s, f] of DEC7_JOBS) for (const t of [q, s, f]) if (t !== null && t >= 0 && t <= DEC7_WINDOW_SEC) times.add(t);
  for (const [from, to] of DEC7_CAPACITY) times.add(from).add(to);
  const takeovers = line.filter(([, , e]) => e === "takeover").map(([t]) => t);
  for (const t of takeovers) times.add(t + SEED_WAIT_SEC);
  const order = [...times].sort((a, b) => a - b);

  const state = new Map<string, Member>();
  const enter = (id: string) => {
    const m: Member = { seat: "seated", status: "preparing", ci: "none" };
    state.set(id, m);
    return m;
  };
  let i = 0;
  const spells: Spell[] = [];
  let open: number | null = null;
  for (const t of order) {
    for (; i < line.length && line[i]![0] <= t; i++) {
      const [, id, event, extra] = line[i]!;
      const m = state.get(id);
      switch (event) {
        case "hold_started":
          state.set(id, { seat: "waiting", status: "preparing", ci: "none" });
          break;
        case "hold_ended":
          enter(id);
          break;
        case "check_queued": {
          const s = m && m.seat === "seated" ? m : enter(id);
          s.status = "checking";
          break;
        }
        case "check_ended":
          if (m?.seat === "seated") m.status = extra === "true" ? "passed" : extra === "false" ? "failed" : "preparing";
          break;
        case "restacked":
          if (m?.seat === "seated") Object.assign(m, { status: "preparing", ci: "none" });
          break;
        case "rerun":
          if (m?.seat === "seated") m.status = "checking";
          break;
        case "ci_wait_started":
          if (m?.seat === "seated") m.ci = "pending";
          break;
        case "ci_wait_ended":
          if (m?.seat === "seated") m.ci = extra === "passed" ? "passed" : extra === "failed" ? "failed" : extra === "none" ? "accepted" : "none";
          break;
        case "ci_covered":
          if (m?.seat === "seated") m.ci = "passed";
          break;
        case "merged":
        case "left":
        case "attempt_failed":
          state.delete(id);
          break;
      }
    }
    const cap = capacityAt(t);
    const members = [...state.values()].filter((m) => m.seat === "seated");
    const waiting = [...state.values()].some((m) => m.seat === "waiting");
    const { running, queued } = slotsAt(t);
    const seeding = takeovers.some((k) => t >= k && t < k + SEED_WAIT_SEC);
    const free = waiting && members.length < cap && running + queued < cap && !seeding;
    const held = free && !seats(cap, members, Math.max(0, cap - running - queued));
    if (held) open ??= t;
    else if (open !== null) {
      spells.push({ from: open, to: t });
      open = null;
    }
  }
  if (open !== null) spells.push({ from: open, to: DEC7_WINDOW_SEC });
  return spells;
}

const long = (spells: Spell[]) => spells.filter((s) => s.to - s.from > LIMIT_SEC);
const minutes = (spells: Spell[]) => Math.round(spells.reduce((n, s) => n + (s.to - s.from), 0) / 6) / 10;

describe("merge line replay, 7-8 Dec (BOS-4013)", () => {
  it("the rule before BOS-4013 leaves tickets waiting over 5 minutes with a seat and a slot free, as BOS-3951 measured", () => {
    const old = long(replay((_cap, members, spare) => oldRuleSeats(members, spare)));
    // BOS-3951 counted 8 spells, 125.8 minutes (its 14:31-14:58 spell is two here, split by a seat change at 14:46).
    const at = (s: Spell) => new Date(Date.parse(DEC7_LIVE_AT) + s.from * 1000).toISOString().slice(5, 16);
    expect(old.map((s) => `${at(s)} ${Math.round((s.to - s.from) / 6) / 10}m`)).toEqual([
      "12-07T23:04 7m",
      "12-08T05:47 25m",
      "12-08T10:53 17m",
      "12-08T14:31 14.8m",
      "12-08T14:46 11.9m",
      "12-08T15:11 6.5m",
      "12-08T15:24 11.9m",
      "12-08T15:37 16.7m",
      "12-08T15:56 7.2m",
    ]);
    expect(minutes(old)).toBe(118);
  });

  it("the fixed train leaves no ticket waiting over 5 minutes while a seat and a check slot are both free", () => {
    const spells = replay(trainSeats);
    expect(long(spells)).toEqual([]);
    // What is left is a ticket just seated and still preparing, which has claimed the idle slot (20 s and 1 s on the day).
    expect(Math.max(...spells.map((s) => s.to - s.from))).toBeLessThanOrEqual(60);
  });
});
