// BOS-3983, under the BOS-3955 review rule: 24 hours of the live merge line (7 Dec 2026, up to 30 tickets in the train at once;
// fixtures/merge-line-replay-24h.ts, ids as letters) replayed through the merge train's own rules at 1, 3 and 5 seats.
//
// The rows don't record seats, so the replay plays the train's side from them: a "train" hold starting is a join (at the place
// of the ticket's first join, as mergePlace keeps it), a hold ending is a landing asking for its seat, a passed check marks the
// member passed, and merged or left takes it out (landed when it is the head, else left). Every row also lets the waiting
// landings poll for a seat, as they do every few seconds.
//
// What it checks:
// - green main (the day as it was): the fix-first rule never fires; nobody is ever marked fix_first, and every ticket that
//   joined is seated at some point or taken out by a row while it waited (no ticket is stranded);
// - at the busiest moment of the day main turns red and a fix joins: it is seated alone at once; the members it displaces wait
//   ahead of everyone who was already waiting, in their old seat order; for the next 30 minutes of real traffic (joins, sends
//   back, other landings) nobody else is seated and the empty-seat stall clock stays quiet; once it lands, the displaced members
//   still in line take the first seats in their old order, and every ticket is still seated or taken out by the end.
// Not replayed: check-queue ordering (a merge check behind a later pre-review check). This change doesn't touch how the queue
// orders jobs; it only adds FIX_FIRST_TEXT to the cancels mergePlace lends a place from (merge-train-ci.test.ts covers that).
import { describe, expect, it } from "vitest";
import { MergeTrain } from "../src/services/merge-train.js";
import { REPLAY_ROWS } from "./fixtures/merge-line-replay-24h.js";

const FIX = "FIX";
const HOLD_MS = 30 * 60_000;

type Inject = { at: number };
type Result = {
  joined: Set<string>;
  seatedEver: Set<string>;
  outWhileWaiting: Set<string>;
  stranded: string[];
  fixFirstSeen: number;
  busiest: { at: number; seated: number; waiting: number };
  held?: { displaced: string[]; waitingBefore: string[]; rowsWhileHeld: number; joinsWhileHeld: number; reseated: string[] };
};

function replay(seats: number, inject?: Inject): Result {
  const clock = { t: 0 };
  const tr = new MergeTrain({ seats: () => seats, now: () => clock.t, unprovenCap: () => seats });
  const places = new Map<string, number>();
  const joined = new Set<string>();
  const seatedEver = new Set<string>();
  const outWhileWaiting = new Set<string>();
  let fixFirstSeen = 0;
  let busiest = { at: 0, seated: 0, waiting: 0 };
  let held: Result["held"];
  let holdEnd: number | null = null;
  const present = (id: string) => tr.seatedIds().includes(id) || tr.queue().includes(id);
  const poll = () => {
    const q = tr.queue();
    if (q.length) tr.seated(q[0]!);
    for (const id of tr.seatedIds()) seatedEver.add(id);
  };
  const out = (id: string) => {
    if (!present(id)) return;
    if (tr.queue().includes(id)) outWhileWaiting.add(id);
    if (tr.isHead(id)) tr.landed(id);
    else tr.leave(id);
  };
  for (const row of REPLAY_ROWS) {
    clock.t = Date.parse(row.at);
    if (row.who === FIX) throw new Error("the fixture must not use the injected ticket's name");
    if (row.event === "hold_started" && row.hold === "train" && !present(row.who)) {
      if (!places.has(row.who)) places.set(row.who, clock.t);
      tr.join(row.who, { priority: 1, place: places.get(row.who)! });
      joined.add(row.who);
    } else if (row.event === "hold_ended" && row.hold === "train" && present(row.who)) {
      tr.seated(row.who);
    } else if (row.event === "check_ended" && row.passed === true) {
      tr.passed(row.who);
    } else if (row.event === "merged" || row.event === "left") {
      out(row.who);
    }
    poll();
    for (const id of [...tr.seatedIds(), ...tr.queue()]) if (tr.stale(id) === "fix_first") fixFirstSeen++;
    const f = tr.facts();
    if (f.waiting.length > busiest.waiting && f.seated.length >= Math.min(2, seats)) busiest = { at: clock.t, seated: f.seated.length, waiting: f.waiting.length };

    if (inject && !held && clock.t >= inject.at) {
      // Main turns red now and the fix for it joins.
      const displaced = tr.seatedIds();
      const waitingBefore = tr.queue();
      tr.join(FIX, { priority: 0, place: clock.t, fixesMain: true });
      expect(tr.seatedIds()).toEqual([FIX]);
      expect(tr.queue()).toEqual([...displaced, ...waitingBefore]);
      for (const id of displaced) expect(tr.stale(id)).toBe("fix_first");
      held = { displaced, waitingBefore, rowsWhileHeld: 0, joinsWhileHeld: 0, reseated: [] };
      holdEnd = clock.t + HOLD_MS;
      // The displaced landings poll, drop their broken-main check and GitHub run, and go back to the seat wait.
      for (const id of displaced) tr.movedBackSeen(id);
    } else if (held && holdEnd !== null && clock.t < holdEnd) {
      held.rowsWhileHeld++;
      if (row.event === "hold_started" && row.hold === "train") held.joinsWhileHeld++;
      expect(tr.seatedIds()).toEqual([FIX]);
      expect(tr.facts().emptySeatSince).toBeNull();
    } else if (held && holdEnd !== null && clock.t >= holdEnd) {
      // The fix lands; the displaced members still in line take the first seats, in their old order.
      expect(tr.isHead(FIX)).toBe(true);
      tr.landed(FIX);
      holdEnd = null;
      const still = held.displaced.filter((id) => tr.queue().includes(id));
      poll();
      held.reseated = tr.seatedIds();
      expect(held.reseated).toEqual(still.slice(0, seats).concat(held.reseated.slice(Math.min(still.length, seats))));
    }
  }
  // End of the window: the line drains (each head lands in turn); nobody is left waiting.
  for (let guard = 0; tr.size && guard < 1000; guard++) {
    poll();
    const head = tr.seatedIds()[0];
    if (head) tr.landed(head);
  }
  const stranded = [...joined].filter((id) => !seatedEver.has(id) && !outWhileWaiting.has(id));
  return { joined, seatedEver, outWhileWaiting, stranded, fixFirstSeen, busiest, ...(held ? { held } : {}) };
}

describe("merge train: 24 hours of the live merge line replayed (BOS-3983, BOS-3955)", () => {
  it("the fixture is the busy day it says: 5 or more waiting for a seat at once", () => {
    expect(REPLAY_ROWS.length).toBeGreaterThan(500);
    const r = replay(5);
    expect(r.busiest.waiting).toBeGreaterThanOrEqual(5);
    expect(r.joined.size).toBeGreaterThan(40);
  });

  for (const seats of [1, 3, 5]) {
    it(`${seats} seat${seats > 1 ? "s" : ""}, main green all day: the fix-first rule never fires and no ticket is stranded`, () => {
      const r = replay(seats);
      expect(r.fixFirstSeen).toBe(0);
      expect(r.stranded).toEqual([]);
    });

    it(`${seats} seat${seats > 1 ? "s" : ""}, main red at the busiest moment: the fix holds the train alone for 30 minutes of real traffic, then the displaced go first`, () => {
      const at = replay(seats).busiest.at;
      const r = replay(seats, { at });
      expect(r.held).toBeDefined();
      expect(r.held!.displaced.length).toBeLessThanOrEqual(seats);
      expect(r.held!.displaced.length).toBeGreaterThanOrEqual(1);
      expect(r.held!.waitingBefore.length).toBeGreaterThanOrEqual(1);
      expect(r.held!.rowsWhileHeld).toBeGreaterThan(0);
      expect(r.stranded).toEqual([]);
      if (process.env.REPLAY_REPORT) console.info(JSON.stringify({ seats, at: new Date(at).toISOString(), busiest: r.busiest, displaced: r.held!.displaced, waitingBefore: r.held!.waitingBefore.length, rowsWhileHeld: r.held!.rowsWhileHeld, joinsWhileHeld: r.held!.joinsWhileHeld, reseated: r.held!.reseated, joined: r.joined.size, outWhileWaiting: r.outWhileWaiting.size }));
    });
  }
});
