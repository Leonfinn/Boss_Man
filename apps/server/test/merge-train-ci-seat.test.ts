// BOS-4015: a train seat held by a member that has passed its own check and only waits on GitHub CI (or on the member ahead to
// land) uses no check slot, so it no longer fills the train. On 7-8 Dec such seats filled the train for 125 minutes while
// approved merges waited (BOS-3951). Pure rules, as merge-train.test.ts; the restart case goes through the per-project registry.
import { afterEach, describe, expect, it } from "vitest";
import { MergeTrain, TRAIN_SEAT_CEILING, resetTrains, setTrainSpare, trainFor } from "../src/services/merge-train.js";

afterEach(() => resetTrains());

/** A train with `slots` check slots, the default unproven cap (BOS-3859) and `spare` idle slots (BOS-3940). */
const trainOf = (slots: number, spare: { v: number }, clock = { t: 0 }) => new MergeTrain({ seats: () => slots, now: () => clock.t, spare: () => spare.v });

/**
 * Seats `ids` in order and puts each in a state: "ci" passed its own check and waits on GitHub, "done" passed both and waits for
 * the member ahead to land, "check" prepared and checking. Stacked: each member is prepared on the commit of the one ahead.
 */
function fill(tr: MergeTrain, members: Array<[string, "ci" | "done" | "check"]>, spare: { v: number }) {
  const was = spare.v;
  spare.v = 1_000; // seat them all whatever the cap; the scenario's own spare count is put back below
  let base = "main0";
  members.forEach(([id, state], i) => {
    tr.join(id, { priority: 1, place: i });
    expect(tr.seated(id)).toBe(true);
    tr.prepared(id, { base, commit: `${id}1`, tree: `t-${id}1`, onMain: i === 0 });
    base = `${id}1`;
    if (state === "check") return;
    tr.passed(id);
    tr.ciState(id, `${id}1`, state === "ci" ? "pending" : "passed");
  });
  spare.v = was;
}

describe.each([1, 3, 5])("merge train with %i check slot(s): seats held only by a GitHub CI wait (BOS-4015)", (slots) => {
  it("seats an approved merge while every seated member only waits on GitHub CI", () => {
    // Every slot is idle: the seated members' own checks have passed, so nothing runs.
    const spare = { v: slots };
    const tr = trainOf(slots, spare);
    fill(tr, Array.from({ length: slots }, (_, i) => [`m${i}`, "ci"] as [string, "ci"]), spare);
    tr.join("x", { priority: 1, place: 100 });
    // Before BOS-4015: `slots` members filled `slots` seats, so x waited until a GitHub run ended and its member landed.
    expect(tr.seated("x")).toBe(true);
    expect(tr.place("x")).toEqual({ place: slots + 1, ahead: Array.from({ length: slots }, (_, i) => `m${i}`) });
  });

  it("seats up to one ticket per idle slot, and no more than the slots once they all need one", () => {
    const spare = { v: slots };
    const tr = trainOf(slots, spare);
    fill(tr, Array.from({ length: slots }, (_, i) => [`m${i}`, "ci"] as [string, "ci"]), spare);
    const late = Array.from({ length: slots + 2 }, (_, i) => `w${i}`);
    late.forEach((id, i) => tr.join(id, { priority: 1, place: 100 + i }));
    tr.seated(late[0]!);
    // One new member per idle slot (each is preparing, so it has claimed one), up to the slot count.
    expect(tr.seatedIds()).toEqual([...Array.from({ length: slots }, (_, i) => `m${i}`), ...late.slice(0, slots)]);
    expect(tr.queue()).toEqual(late.slice(slots));
  });

  it("a member still checking keeps its seat counted, as before", () => {
    const spare = { v: 0 };
    const tr = trainOf(slots, spare);
    fill(tr, Array.from({ length: slots }, (_, i) => [`m${i}`, "check"] as [string, "check"]), spare);
    tr.join("x", { priority: 1, place: 100 });
    expect(tr.seated("x")).toBe(false);
    // The head passes and waits on GitHub: its slot frees, and so does its seat.
    tr.passed("m0");
    tr.ciState("m0", "m01", "pending");
    spare.v = 1;
    expect(tr.seated("x")).toBe(true);
  });

  it(`holds at most ${TRAIN_SEAT_CEILING}x the slots in all, however many wait only on GitHub`, () => {
    const spare = { v: 1_000 };
    const tr = trainOf(slots, spare);
    const n = slots * TRAIN_SEAT_CEILING;
    fill(tr, Array.from({ length: n }, (_, i) => [`m${i}`, i % 2 ? "done" : "ci"] as [string, "ci" | "done"]), spare);
    tr.join("x", { priority: 1, place: 1_000 });
    expect(tr.seated("x")).toBe(false);
    // The stall clock doesn't read a train at its ceiling as an empty seat.
    expect(tr.facts().emptySeatSince).toBeNull();
    tr.landed("m0");
    expect(tr.seated("x")).toBe(true);
  });

  it("the stall clock sees a free seat when only GitHub waits fill the train and nobody takes it", () => {
    const clock = { t: 1_000 };
    const spare = { v: slots };
    const tr = trainOf(slots, spare, clock);
    fill(tr, Array.from({ length: slots }, (_, i) => [`m${i}`, "ci"] as [string, "ci"]), spare);
    tr.join("x", { priority: 1, place: 100 });
    // Nothing has polled for a seat yet (seated() admits): the free seat is a stall from now, which the old count never saw.
    expect(tr.facts().emptySeatSince).toBe(1_000);
    tr.seated("x");
    expect(tr.facts().emptySeatSince).toBeNull();
  });

  it("a server restart mid-wait: the rebuilt train re-seats the old members first, then frees their seats once they pass again", () => {
    const project = "p1";
    const { train: before } = trainFor(project, slots);
    setTrainSpare(project, slots);
    const old = Array.from({ length: slots }, (_, i) => `m${i}`);
    fill(before, old.map((id) => [id, "ci"] as [string, "ci"]), { v: slots });
    // The restart: the train is lost (it is never stored) and rebuilt by the first landing, seeded with the old order.
    resetTrains();
    const { train, created } = trainFor(project, slots);
    expect(created).toBe(true);
    setTrainSpare(project, slots);
    train.seedOrder(old);
    // A new approval arrives before the old landings re-join: it waits behind the seed.
    train.join("x", { priority: 1, place: 1_000 });
    expect(train.seated("x")).toBe(false);
    old.forEach((id, i) => train.join(id, { priority: 1, place: i }));
    for (const id of old) train.seated(id);
    expect(train.seatedIds()).toEqual(old);
    // They prepare again (a check job each, so they need their slots again) and x waits.
    let base = "main1";
    old.forEach((id, i) => {
      train.prepared(id, { base, commit: `${id}2`, tree: `t-${id}2`, onMain: i === 0 });
      base = `${id}2`;
    });
    setTrainSpare(project, 0);
    expect(train.seated("x")).toBe(false);
    // Their passed trees are reused (a pass in seconds), and each GitHub wait starts again: the seats free and x is seated.
    for (const id of old) {
      train.passed(id);
      train.ciState(id, `${id}2`, "pending");
    }
    setTrainSpare(project, slots);
    expect(train.seated("x")).toBe(true);
    expect(train.place("x")?.ahead).toEqual(old);
  });
});

// At one slot two GitHub waits already reach the 2x ceiling (tested above), so the cap shows from three slots.
describe.each([3, 5])("merge train with %i check slots: the unproven cap still counts GitHub waits (BOS-3859, BOS-4013)", (slots) => {
  it("holds the next ticket while no slot is idle, and seats it once one is", () => {
    const spare = { v: 0 };
    const tr = trainOf(slots, spare);
    fill(tr, [["a", "ci"], ["b", "ci"]], spare);
    tr.join("x", { priority: 1, place: 100 });
    // A pending GitHub run is unproven: if it fails, everyone stacked behind it restacks.
    expect(tr.seated("x")).toBe(false);
    spare.v = 1;
    expect(tr.seated("x")).toBe(true);
  });
});

/**
 * The 7-8 Dec replay (BOS-3951's window, 7 Dec 17:58 to 8 Dec 17:58 UTC), ticket ids as letters. Each row is a spell in which
 * an approved merge waited for a seat while the train was full and at least one seat was held only by a GitHub CI wait: when it
 * started, minutes, check slots, idle slots (spare: slots minus running and servable queued checks), the seated members with
 * their state, and the first waiters. Rebuilt from merge_line_records (merge_line + check_jobs) by the recount on BOS-4015.
 * A first-order replay: each spell is put to the new rule on its own; seats given earlier are not fed into later spells.
 */
const SPELLS: Array<[string, number, number, number, string, string]> = [
  ["12-07 20:28", 2.42, 4, 0, "A:ci B:check C:check D:check", "E F G"],
  ["12-07 20:38", 5.67, 4, 0, "B:check C:ci D:check H:check", "E F G"],
  ["12-07 20:45", 0.58, 4, 1, "B:check D:ci H:check I:check", "E F G"],
  ["12-07 20:45", 2, 4, 2, "B:ci D:ci H:check I:check", "E F G"],
  ["12-07 20:47", 0.42, 4, 1, "B:ci D:ci H:check I:check", "E F G"],
  ["12-07 20:48", 0.75, 4, 2, "B:ci D:ci H:check I:check", "E F G"],
  ["12-07 20:49", 13, 4, 2, "B:ci D:ci H:check I:check", "E F G"],
  ["12-07 21:02", 11.92, 4, 3, "B:ci D:ci H:ci I:check", "E F G"],
  ["12-07 21:13", 0.67, 4, 2, "B:ci D:ci H:ci I:check", "E F G"],
  ["12-07 21:14", 0.08, 4, 3, "B:ci D:ci H:ci I:check", "E F G"],
  ["12-07 21:14", 9.33, 4, 3, "B:ci D:ci H:ci I:check", "E F G"],
  ["12-07 21:24", 0.17, 4, 3, "B:done D:ci H:done I:check", "E F G"],
  ["12-07 21:46", 0.33, 4, 0, "L:check J:ci K:check M:check", "E F G"],
  ["12-07 21:47", 0.25, 4, 1, "L:check J:ci K:ci M:check", "E F G"],
  ["12-07 21:47", 5, 4, 2, "L:check J:ci K:ci M:check", "E F G"],
  ["12-07 21:52", 8.67, 4, 1, "L:check J:ci K:ci M:check", "E F G"],
  ["12-07 22:01", 0.08, 4, 0, "L:check J:ci K:ci M:check", "E F G"],
  ["12-07 22:01", 0.5, 4, 1, "L:check J:ci K:ci M:check", "E F G"],
  ["12-07 22:01", 2.08, 4, 0, "L:check J:ci K:ci M:check", "E F G"],
  ["12-07 22:03", 0.08, 4, 0, "L:check J:done K:ci M:check", "E F G"],
  ["12-08 00:36", 0.33, 5, 1, "Q:ci R:ci S:ci T:check U:check", "E F G"],
  ["12-08 00:36", 0.83, 5, 1, "Q:ci R:ci S:ci T:check U:check", "E F G"],
  ["12-08 00:37", 0.58, 5, 1, "Q:ci R:ci S:ci T:check U:check", "E F G"],
  ["12-08 00:38", 6.58, 5, 0, "Q:ci R:ci S:ci T:check U:check", "E F G"],
  ["12-08 00:44", 0.33, 5, 0, "Q:ci R:ci S:done T:check U:check", "E F G"],
  ["12-08 00:44", 0.17, 5, 0, "Q:ci R:done S:done T:check U:check", "E F G"],
  ["12-08 04:44", 1.33, 5, 0, "G:ci AC:ci AD:ci AE:check AF:check", "F Y Z"],
  ["12-08 04:45", 0.25, 5, 0, "G:done AC:ci AD:ci AE:check AF:check", "F Y Z"],
  ["12-08 04:50", 1.5, 5, 0, "AC:ci AD:ci AE:check AF:check AO:check", "F Y Z"],
  ["12-08 05:28", 1.83, 5, 0, "AD:ci AE:ci AF:check AO:check AP:check", "F Y Z"],
  ["12-08 05:30", 1.92, 5, 0, "AD:ci AE:ci AF:check AO:ci AP:check", "F Y Z"],
  ["12-08 05:32", 3.08, 5, 0, "AD:ci AE:done AF:check AO:ci AP:check", "F Y Z"],
  ["12-08 11:19", 8.58, 5, 2, "AA:ci AQ:check F:ci Z:ci AR:check", "AB AG AH"],
  ["12-08 11:27", 0.08, 5, 2, "AA:ci AQ:check F:ci Z:done AR:check", "AB AG AH"],
  ["12-08 14:58", 0.58, 5, 1, "BE:done BF:ci BG:check BH:check BI:check", "AK AL AM"],
  ["12-08 15:03", 1.33, 5, 2, "BF:ci BG:ci BH:ci BI:check BJ:check", "AK AL AM"],
  ["12-08 15:04", 7.17, 5, 1, "BF:ci BG:ci BH:ci BI:check BJ:check", "AK AL AM"],
  ["12-08 15:18", 2.58, 5, 2, "AK:check BG:ci BH:ci BI:check BJ:check", "AL AM AN"],
  ["12-08 15:21", 0.08, 5, 2, "AK:check BG:done BH:ci BI:check BJ:check", "AL AM AN"],
  ["12-08 15:36", 0.25, 5, 1, "AK:check AL:check BI:ci BJ:done BK:check", "AM AN AS"],
  ["12-08 16:04", 6.58, 5, 2, "AL:ci AM:ci BK:ci BL:check BM:check", "AN AS AT"],
  ["12-08 16:10", 0.33, 5, 2, "AL:ci AM:ci BK:done BL:check BM:check", "AN AS AT"],
  ["12-08 16:10", 0.25, 5, 2, "AL:done AM:ci BK:done BL:check BM:check", "AN AS AT"],
  ["12-08 16:11", 0.58, 5, 0, "AL:done AM:ci AN:check BL:check BM:check", "AS AT AU"],
  ["12-08 17:11", 10.5, 5, 0, "AN:check BM:ci BN:check BO:check BP:check", "AS AT AU"],
  ["12-08 17:22", 0.75, 5, 1, "AN:check BM:ci BN:check BO:check BP:check", "AS AT AU"],
  ["12-08 17:22", 2.75, 5, 2, "AN:check BM:ci BN:ci BO:check BP:check", "AS AT AU"],
  ["12-08 17:25", 0.17, 5, 2, "AN:check BM:done BN:ci BO:check BP:check", "AS AT AU"],
];

describe("merge train: replay of the 7-8 Dec merge line (BOS-4015)", () => {
  it("CI-only seats no longer keep an approved merge out of the train while a check slot is idle", () => {
    const min = (n: number) => Math.round(n * 10) / 10;
    let total = 0;
    let blockedIdle = 0;
    let slotBound = 0;
    for (const [at, minutes, slots, idle, seatedText, waitingText] of SPELLS) {
      const spare = { v: idle };
      const tr = trainOf(slots, spare);
      const members = seatedText.split(" ").map((s) => s.split(":") as [string, "ci" | "done" | "check"]);
      // Every spell is one the old rule blocked: the train full, a seat held only by a GitHub wait.
      expect(members.length, at).toBe(slots);
      expect(members.some(([, s]) => s === "ci"), at).toBe(true);
      fill(tr, members, spare);
      const [first, ...rest] = waitingText.split(" ");
      [first!, ...rest].forEach((id, i) => tr.join(id, { priority: 1, place: 100 + i }));
      total += minutes;
      if (tr.seated(first!)) continue;
      // Still out: by the seat count (never, now) or by the unproven cap, which holds only with no idle slot left.
      if (idle > 0) blockedIdle += minutes;
      else slotBound += minutes;
    }
    // Before: 125.3 minutes (BOS-3951 read 125.5, 61.5 of them at 5 slots).
    expect(min(total)).toBe(125.3);
    // After: none with an idle slot (the criterion is under 15 a day). What is left waited for a check slot, not a seat: every
    // slot was running or had a check queued for it, so a seat would only have queued.
    expect(min(blockedIdle)).toBe(0);
    expect(min(slotBound)).toBe(38.8);
  });
});
