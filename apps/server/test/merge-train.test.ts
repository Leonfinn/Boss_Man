// The merge train coordinator (BOS-1366, DR-059): pure rules, no database or runner. Who gets a seat and in what order, where each
// member prepares, when it is stale, and when a failed check counts against it.
import { describe, expect, it } from "vitest";
import { MergeTrain, TRAIN_CI_DEFER_PREP_MS, TRAIN_QUICK_RESTACK_MS, TRAIN_RESTACK_BACKOFF_MAX_MS, TRAIN_RESTACK_BACKOFF_MS, TRAIN_RESTACK_CAP, TRAIN_UNPROVEN_CAP } from "../src/services/merge-train.js";

// The rules below are about seats, bases and attribution, so these trains turn the unproven cap (BOS-3859) off by making it as big
// as the seats; the cap has its own describe at the end.
const train = (seats = 3, clock = { t: 0 }) => new MergeTrain({ seats: () => seats, now: () => clock.t, unprovenCap: () => seats });
const prep = (tr: MergeTrain, id: string, base: string, commit: string) => tr.prepared(id, { base, commit, tree: `tree-${commit}` });

describe("merge train: seats and order", () => {
  it("seats up to one member per check slot, by priority then place, and never pushes a member out", () => {
    const tr = train(2);
    tr.join("a", { priority: 1, place: 100 });
    tr.join("b", { priority: 1, place: 50 });
    tr.join("c", { priority: 1, place: 10 });
    expect(tr.seated("a")).toBe(false); // c and b are earlier in line
    expect(tr.list().map((m) => m.ticketId)).toEqual(["c", "b"]);
    // An urgent ticket arriving later waits for the next free seat, at the front of the queue.
    tr.join("u", { priority: 0, place: 999 });
    expect(tr.seated("u")).toBe(false);
    expect(tr.queue()).toEqual(["u", "a"]);
    tr.landed("c");
    expect(tr.seated("u")).toBe(true);
    expect(tr.list().map((m) => m.ticketId)).toEqual(["b", "u"]);
  });

  it("seats a head-only ticket (a clash with a member ahead) as the head only; later tickets pass it a few times, then it holds the line", () => {
    const tr = train(2);
    tr.join("a", { priority: 1, place: 1 });
    expect(tr.seated("a")).toBe(true);
    tr.join("h", { priority: 1, place: 2, headOnly: true });
    // Later tickets take free seats past it (it keeps its place: still first in the queue)...
    tr.join("y", { priority: 1, place: 3 });
    expect(tr.seated("y")).toBe(true);
    expect(tr.queue()).toEqual(["h"]);
    tr.landed("a");
    tr.join("z", { priority: 1, place: 4 });
    expect(tr.seated("z")).toBe(true); // passed twice now: seats = 2
    tr.landed("y");
    tr.join("w", { priority: 1, place: 5 });
    // ...but no more: it waits for the train to drain, and w waits behind it.
    expect(tr.seated("w")).toBe(false);
    tr.landed("z");
    expect(tr.seated("h")).toBe(true);
    expect(tr.isHead("h")).toBe(true);
    expect(tr.seated("w")).toBe(true);
  });

  it("joining twice keeps the first place", () => {
    const tr = train(1);
    tr.join("a", { priority: 1, place: 10 });
    tr.join("b", { priority: 1, place: 20 });
    tr.join("b", { priority: 0, place: 1 });
    expect(tr.queue()).toEqual(["a", "b"]);
  });
});

describe("merge train: bases and staleness", () => {
  it("prepares the head on main and each member on the one ahead, waiting until it has prepared", () => {
    const tr = train();
    for (const [id, place] of [["a", 1], ["b", 2], ["c", 3]] as const) tr.join(id, { priority: 1, place });
    tr.seated("a");
    expect(tr.baseFor("a")).toEqual({ wait: false, base: null });
    expect(tr.baseFor("b")).toEqual({ wait: true });
    prep(tr, "a", "main0", "A1");
    expect(tr.baseFor("b")).toEqual({ wait: false, base: "A1" });
    prep(tr, "b", "A1", "B1");
    expect(tr.baseFor("c")).toEqual({ wait: false, base: "B1" });
    expect(tr.place("c")).toEqual({ place: 3, ahead: ["a", "b"] });
  });

  it("marks everyone behind stale when a member ahead re-prepares, and the head stale when the member it stacked on left", () => {
    const tr = train();
    for (const [id, place] of [["a", 1], ["b", 2], ["c", 3]] as const) tr.join(id, { priority: 1, place });
    tr.seated("a");
    prep(tr, "a", "main0", "A1");
    prep(tr, "b", "A1", "B1");
    prep(tr, "c", "B1", "C1");
    expect([tr.stale("a"), tr.stale("b"), tr.stale("c")]).toEqual([null, null, null]);
    // A re-prepares (main moved outside the train): B is stale at once; C becomes stale when B restacks.
    tr.restack("a");
    expect(tr.stale("b")).toBe("ahead_changed");
    expect(tr.stale("c")).toBeNull();
    tr.restack("b");
    expect(tr.stale("c")).toBe("ahead_changed");
    // A leaves without landing: B, now the head, was based on nothing that landed.
    const tr2 = train();
    for (const [id, place] of [["a", 1], ["b", 2]] as const) tr2.join(id, { priority: 1, place });
    tr2.seated("a");
    prep(tr2, "a", "main0", "A1");
    prep(tr2, "b", "A1", "B1");
    tr2.leave("a");
    expect(tr2.isHead("b")).toBe(true);
    expect(tr2.stale("b")).toBe("ahead_left");
  });

  it("a landing ahead is not a restack: the member behind is now on main", () => {
    const tr = train();
    for (const [id, place] of [["a", 1], ["b", 2]] as const) tr.join(id, { priority: 1, place });
    tr.seated("a");
    prep(tr, "a", "main0", "A1");
    prep(tr, "b", "A1", "B1");
    tr.passed("a");
    tr.landed("a");
    expect(tr.isHead("b")).toBe(true);
    expect(tr.stale("b")).toBeNull();
  });

  it("caps restacks per landing; the member then gives up its seat and the one behind carries on without it", () => {
    const tr = train();
    for (const [id, place] of [["a", 1], ["b", 2]] as const) tr.join(id, { priority: 1, place });
    tr.seated("a");
    for (let i = 0; i < TRAIN_RESTACK_CAP; i++) expect(tr.restack("a")).toBe(true);
    prep(tr, "a", "main0", "A9");
    prep(tr, "b", "A9", "B1");
    expect(tr.restack("a")).toBe(false);
    tr.leave("a"); // serverMerge's finally
    expect(tr.isHead("b")).toBe(true);
    expect(tr.stale("b")).toBe("ahead_left");
    expect(tr.baseFor("b")).toEqual({ wait: false, base: null });
  });
});

describe("merge train: failure attribution", () => {
  it("a failure counts only once everyone ahead has passed", () => {
    const tr = train();
    for (const [id, place] of [["a", 1], ["b", 2]] as const) tr.join(id, { priority: 1, place });
    tr.seated("a");
    prep(tr, "a", "main0", "A1");
    prep(tr, "b", "A1", "B1");
    tr.failed("b");
    expect(tr.failure("b")).toBe("wait");
    tr.passed("a");
    expect(tr.failure("b")).toBe("stands");
  });

  it("facts name the seats whose failed check waits on the seat ahead, until it stands (BOS-4023)", () => {
    const tr = train();
    for (const [id, place] of [["a", 1], ["b", 2]] as const) tr.join(id, { priority: 1, place });
    tr.seated("a");
    prep(tr, "a", "main0", "A1");
    prep(tr, "b", "A1", "B1");
    tr.failed("b");
    expect(tr.facts().failedWaiting).toEqual(["b"]);
    tr.passed("a");
    expect(tr.facts().failedWaiting).toEqual([]); // the failure now stands: B's own, not a wait
  });

  it("drops the failure of the member behind when the one ahead fails too: it restacks, charged nothing", () => {
    const tr = train();
    for (const [id, place] of [["a", 1], ["b", 2]] as const) tr.join(id, { priority: 1, place });
    tr.seated("a");
    prep(tr, "a", "main0", "A1");
    prep(tr, "b", "A1", "B1");
    tr.failed("b");
    tr.failed("a");
    expect(tr.failure("a")).toBe("stands"); // nobody ahead of the head
    expect(tr.failure("b")).toBe("wait");
    tr.leave("a"); // A is sent back
    expect(tr.failure("b")).toBe("restack");
  });

  it("the one flaky re-run keeps those behind waiting, and is given only once", () => {
    const tr = train();
    for (const [id, place] of [["a", 1], ["b", 2]] as const) tr.join(id, { priority: 1, place });
    tr.seated("a");
    prep(tr, "a", "main0", "A1");
    prep(tr, "b", "A1", "B1");
    tr.failed("b");
    tr.failed("a");
    expect(tr.rerun("a")).toBe(true);
    expect(tr.failure("b")).toBe("wait");
    // The re-run passed: A goes on, B's failure now stands and B is not restacked.
    tr.passed("a");
    expect(tr.failure("b")).toBe("stands");
    expect(tr.stale("b")).toBeNull();
    tr.failed("a");
    expect(tr.rerun("a")).toBe(false);
  });
});

describe("merge train: restart (BOS-1289)", () => {
  it("seats the tickets that had live merge jobs in their old order, whatever order they re-join in", () => {
    const clock = { t: 0 };
    const tr = train(3, clock);
    tr.seedOrder(["x", "y"]);
    tr.join("new", { priority: 1, place: 0 }); // a newcomer earlier in line still waits for the old train
    tr.join("y", { priority: 1, place: 5 });
    expect(tr.seated("y")).toBe(false); // x was ahead of y and hasn't re-joined yet
    tr.join("x", { priority: 1, place: 9 });
    expect(tr.seated("y")).toBe(true);
    expect(tr.list().map((m) => m.ticketId)).toEqual(["x", "y", "new"]);
  });

  it("never holds a merge-line fix (priority 0) for the restart's old order", () => {
    const tr = train(3, { t: 0 });
    tr.seedOrder(["x", "y"]);
    tr.join("fix", { priority: 0, place: 99 });
    expect(tr.seated("fix")).toBe(true);
    tr.join("other", { priority: 1, place: 1 });
    expect(tr.seated("other")).toBe(false); // ordinary tickets still wait for x and y
  });

  it("stops waiting for a seeded ticket after the deadline, or once it has left", () => {
    const clock = { t: 0 };
    const tr = train(3, clock);
    tr.seedOrder(["x", "y"], 1000);
    tr.join("y", { priority: 1, place: 5 });
    expect(tr.seated("y")).toBe(false);
    clock.t = 1000;
    expect(tr.seated("y")).toBe(true);

    const tr2 = train(3, { t: 0 });
    tr2.seedOrder(["x", "y"]);
    tr2.join("y", { priority: 1, place: 5 });
    tr2.leave("x"); // x left review while the server was down
    expect(tr2.seated("y")).toBe(true);
  });
});

describe("merge train: what the check queue holds back (BOS-1504)", () => {
  it("withholds a ticket waiting for a seat, and a seeded one not seated yet; never a member, a leaver or a stranger", () => {
    const clock = { t: 0 };
    const tr = train(1, clock);
    tr.seedOrder(["x", "y"], 1000);
    expect(tr.withheld("x")).toBe(true); // seeded, its landing hasn't re-joined yet
    expect(tr.withheld("stranger")).toBe(false); // never joined: the queue serves it as before
    tr.join("x", { priority: 1, place: 1 });
    tr.join("y", { priority: 1, place: 2 });
    expect(tr.seated("x")).toBe(true);
    expect(tr.seated("y")).toBe(false); // one seat
    expect(tr.withheld("x")).toBe(false);
    expect(tr.withheld("y")).toBe(true);
    expect(tr.seatedIds()).toEqual(["x"]);
    tr.leave("y");
    expect(tr.withheld("y")).toBe(false);

    // The seed stops holding back once its deadline has passed.
    const tr2 = train(3, clock);
    tr2.seedOrder(["a"], 1000);
    expect(tr2.withheld("a")).toBe(true);
    clock.t = 1000;
    expect(tr2.withheld("a")).toBe(false);
  });

  it("lists seated tickets head first", () => {
    const tr = train(3);
    tr.join("b", { priority: 1, place: 20 });
    tr.join("a", { priority: 1, place: 10 });
    tr.join("c", { priority: 2, place: 0 });
    tr.seated("a");
    expect(tr.seatedIds()).toEqual(["a", "b", "c"]);
    tr.landed("a");
    expect(tr.seatedIds()).toEqual(["b", "c"]);
  });
});

describe("merge train: background lane ages up (BOS-1803)", () => {
  const H = 60 * 60_000;
  it("a lane ticket yields to newer ordinary ones until it has waited the lane age, then ranks by when it joined", () => {
    const clock = { t: 10 * H };
    let age = 2 * H;
    const tr = new MergeTrain({ seats: () => 1, now: () => clock.t, laneAgeMs: () => age });
    tr.join("head", { priority: 1, place: 9 * H });
    expect(tr.seated("head")).toBe(true);
    tr.join("lane", { priority: 2, place: 9 * H }); // joined 1 h ago
    tr.join("new", { priority: 1, place: 10 * H - 5 * 60_000 });
    expect(tr.queue()).toEqual(["new", "lane"]);
    clock.t = 11 * H; // waited 2 h: ordinary now, and it joined first
    expect(tr.queue()).toEqual(["lane", "new"]);
    tr.join("urgent", { priority: 0, place: 11 * H });
    expect(tr.queue()).toEqual(["urgent", "lane", "new"]); // urgent still first
    age = 0; // the owner turned ageing off: back to last
    expect(tr.queue()).toEqual(["urgent", "new", "lane"]);
  });

  it("with no lane age given (older callers) nothing ages", () => {
    const clock = { t: 100 * H };
    const tr = train(1, clock);
    tr.join("head", { priority: 1, place: 0 });
    tr.seated("head");
    tr.join("lane", { priority: 2, place: 0 });
    tr.join("new", { priority: 1, place: 99 * H });
    expect(tr.queue()).toEqual(["new", "lane"]);
  });
});

describe("merge train: re-tier (BOS-1516)", () => {
  it("moves a waiting ticket up, never a seated one, and never down", () => {
    const tr = train(1);
    tr.join("a", { priority: 1, place: 1 });
    tr.join("b", { priority: 1, place: 2 });
    tr.join("c", { priority: 1, place: 3 });
    expect(tr.seated("a")).toBe(true);
    expect(tr.queue()).toEqual(["b", "c"]);
    expect(tr.retier("c", 0)).toBe(true); // Priority 1 set after joining
    expect(tr.queue()).toEqual(["c", "b"]);
    expect(tr.retier("a", 0)).toBe(false); // seated: untouched
    expect(tr.retier("b", 2)).toBe(false); // lower tier never pushes down
    expect(tr.retier("nobody", 0)).toBe(false);
    expect(tr.list().map((m) => m.ticketId)).toEqual(["a"]);
    tr.landed("a");
    expect(tr.seated("c")).toBe(true);
  });
});

describe("merge train: a landing cut off after its push (BOS-1604, 15 Nov)", () => {
  it("a commit that is main's tip is never lost: the next head is not stale", () => {
    const tr = train(2);
    tr.join("a", { priority: 1, place: 1 });
    tr.join("b", { priority: 1, place: 2 });
    tr.seated("b");
    tr.prepared("a", { base: "m0", commit: "A", tree: "tA", onMain: true });
    prep(tr, "b", "A", "B");
    // a's push reached main (main = A), but the runner update cut off the answer: its landing ends as a failure and leaves.
    tr.leave("a");
    // b was stacked on A: it is now the head on a lost base, so it restacks once...
    expect(tr.stale("b")).toBe("ahead_left");
    tr.restack("b");
    // ...and prepares on main, whose tip is A. Before the fix it was "ahead_left" again at every poll, for over an hour.
    tr.prepared("b", { base: "A", commit: "B2", tree: "tB", onMain: true });
    expect(tr.stale("b")).toBeNull();
    // A new ticket stacked behind b is fine too.
    tr.join("c", { priority: 1, place: 3 });
    tr.seated("c");
    prep(tr, "c", "B2", "C");
    expect(tr.stale("c")).toBeNull();
  });

  it("a member leaving whose commit is already seen as main's tip doesn't mark it lost", () => {
    const tr = train(2);
    tr.join("a", { priority: 1, place: 1 });
    tr.join("b", { priority: 1, place: 2 });
    tr.seated("b");
    tr.prepared("a", { base: "m0", commit: "A", tree: "tA", onMain: true });
    tr.onMain("A"); // seen on main (another prepare on main fetched it) before a's landing gave up
    tr.leave("a");
    tr.prepared("b", { base: "A", commit: "B", tree: "tB", onMain: true });
    expect(tr.stale("b")).toBeNull();
  });

  it("a landed commit is main's tip: a later prepare can't be stale on it", () => {
    const tr = train(2);
    tr.join("a", { priority: 1, place: 1 });
    tr.seated("a");
    tr.prepared("a", { base: "m0", commit: "A", tree: "tA", onMain: true });
    tr.restack("a"); // A lost
    tr.prepared("a", { base: "m0", commit: "A", tree: "tA", onMain: true }); // the same commit again (same tree, same parents)
    tr.landed("a");
    tr.join("b", { priority: 1, place: 2 });
    tr.seated("b");
    tr.prepared("b", { base: "A", commit: "B", tree: "tB" });
    expect(tr.stale("b")).toBeNull();
  });

  it("a member restacking faster than a check can run backs off, and the train reports thrash once; a landing clears it", () => {
    const clock = { t: 0 };
    const tr = train(2, clock);
    tr.join("a", { priority: 1, place: 1 });
    tr.seated("a");
    const loop = () => {
      tr.prepared("a", { base: "m", commit: `c${clock.t}`, tree: `t${clock.t}`, onMain: true });
      clock.t += 3_000; // stale at the first poll
      tr.restack("a");
    };
    loop();
    expect(tr.backoffMs("a")).toBe(0); // one quick restack: the member ahead really changed
    expect(tr.facts().thrashSince).toBeNull();
    loop();
    expect(tr.backoffMs("a")).toBe(TRAIN_RESTACK_BACKOFF_MS);
    loop();
    expect(tr.backoffMs("a")).toBe(TRAIN_RESTACK_BACKOFF_MS * 2);
    const since = tr.facts().thrashSince;
    expect(since).not.toBeNull();
    for (let i = 0; i < 5; i++) loop();
    expect(tr.backoffMs("a")).toBe(TRAIN_RESTACK_BACKOFF_MAX_MS); // capped
    expect(tr.facts().thrashSince).toBe(since); // one episode, not one per restack
    // A restack after a check had time to run is not quick: no back-off.
    tr.prepared("a", { base: "m", commit: "slow", tree: "tslow", onMain: true });
    clock.t += TRAIN_QUICK_RESTACK_MS;
    tr.restack("a");
    expect(tr.backoffMs("a")).toBe(0);
    tr.prepared("a", { base: "m", commit: "L", tree: "tL", onMain: true });
    tr.landed("a");
    expect(tr.facts().thrashSince).toBeNull();
  });
});

// BOS-2360: with GitHub CI gating, each member's stacked commit runs on GitHub, and a pass further back covers the members ahead.
describe("merge train: GitHub CI coverage (BOS-2360)", () => {
  /** Three members a, b, c in an unbroken stack on main m: a on m, b on A, c on B. */
  const three = () => {
    const tr = train(3);
    for (const [id, place] of [["a", 1], ["b", 2], ["c", 3]] as const) {
      tr.join(id, { priority: 1, place });
      tr.seated(id);
    }
    tr.prepared("a", { base: "m", commit: "A", tree: "tA", onMain: true });
    prep(tr, "b", "A", "B");
    prep(tr, "c", "B", "C");
    for (const [id, c] of [["a", "A"], ["b", "B"], ["c", "C"]] as const) tr.ciState(id, c, "pending");
    return tr;
  };

  it("a pass on the tail covers every member ahead of it; nothing is cleared before that", () => {
    const tr = three();
    expect(["a", "b", "c"].map((id) => tr.ciCleared(id))).toEqual([false, false, false]);
    tr.ciState("c", "C", "passed");
    expect(["a", "b", "c"].map((id) => tr.ciCoveredBy(id))).toEqual([{ ticketId: "c", commit: "C" }, { ticketId: "c", commit: "C" }, { ticketId: "c", commit: "C" }]);
    expect(["a", "b", "c"].map((id) => tr.ciCleared(id))).toEqual([true, true, true]);
  });

  it("a pass in the middle covers the head and itself, not the tail", () => {
    const tr = three();
    tr.ciState("b", "B", "passed");
    expect(tr.ciCoveredBy("a")).toEqual({ ticketId: "b", commit: "B" });
    expect(tr.ciCleared("b")).toBe(true);
    expect(tr.ciCleared("c")).toBe(false);
  });

  it("a broken stack covers nothing past the break, and a report for an old commit is dropped", () => {
    const tr = three();
    tr.restack("b"); // b prepares again: c's base (B) no longer holds
    tr.ciState("c", "C", "passed");
    expect(tr.ciCoveredBy("a")).toBeNull();
    // b's old run passing after its restack says nothing about its new commit.
    tr.ciState("b", "B", "passed");
    expect(tr.ciCleared("b")).toBe(false);
    prep(tr, "b", "A", "B2");
    expect(tr.ciCoveredBy("a")).toBeNull(); // c is still on B
  });

  it("a new prepare resets the member's GitHub state; the same commit keeps it", () => {
    const tr = three();
    tr.ciState("a", "A", "passed");
    tr.prepared("a", { base: "m", commit: "A", tree: "tA", onMain: true });
    expect(tr.ciCleared("a")).toBe(true);
    tr.prepared("a", { base: "m2", commit: "A2", tree: "tA2", onMain: true });
    expect(tr.ciCleared("a")).toBe(false);
  });

  it("accepted (known red, no run) lets a member land but covers nobody ahead", () => {
    const tr = three();
    tr.ciState("b", "B", "accepted");
    expect(tr.ciCleared("b")).toBe(true);
    expect(tr.ciCleared("a")).toBe(false);
  });

  it("ciFailure: covered by a pass behind, wait for one ahead, restack once it left, stands when all ahead are through", () => {
    // The head fails once and the tail passes: covered, it lands.
    let tr = three();
    tr.ciState("a", "A", "failed");
    expect(tr.ciFailure("a")).toBe("stands"); // nobody ahead, nobody behind passed yet
    tr.ciState("c", "C", "passed");
    expect(tr.ciFailure("a")).toBe("covered");

    // The tail fails while the head is still running: it waits.
    tr = three();
    tr.ciState("c", "C", "failed");
    expect(tr.ciFailure("c")).toBe("wait");
    // The head fails for real and leaves: the tail restacks without it (uncharged).
    tr.ciState("a", "A", "failed");
    expect(tr.ciFailure("c")).toBe("wait"); // a failed member ahead hasn't left yet
    tr.leave("a");
    expect(tr.ciFailure("b")).toBe("restack");
    expect(tr.ciFailure("c")).toBe("wait"); // b, ahead of it, is still not through

    // The middle fails, the head passed: the failure is the middle's own.
    tr = three();
    tr.ciState("a", "A", "passed");
    tr.ciState("b", "B", "failed");
    expect(tr.ciFailure("b")).toBe("stands");
    // A failed tail behind it waits for the middle to leave, then restacks.
    tr.ciState("c", "C", "failed");
    expect(tr.ciFailure("c")).toBe("wait");
    tr.leave("b");
    expect(tr.ciFailure("c")).toBe("restack");
  });
});

// BOS-4239 (amends DR-073 rule 2): who pushes a merge copy to GitHub. Only the last member of an unbroken stack, once a check of
// the stack has started; the members ahead ride on its run until it fails, leaves or the stack breaks.
describe("merge train: one GitHub push per stack (BOS-4239)", () => {
  /** Three members a, b, c in an unbroken stack on main m, nothing pushed and no check started. */
  const three = (clock = { t: 0 }) => {
    const tr = train(3, clock);
    for (const [id, place] of [["a", 1], ["b", 2], ["c", 3]] as const) {
      tr.join(id, { priority: 1, place });
      tr.seated(id);
    }
    tr.prepared("a", { base: "m", commit: "A", tree: "tA", onMain: true });
    prep(tr, "b", "A", "B");
    prep(tr, "c", "B", "C");
    return tr;
  };
  const plans = (tr: MergeTrain) => ["a", "b", "c"].map((id) => tr.ciPlan(id));

  it("the members ahead defer to the last; the last holds until a check of its stack starts, then pushes", () => {
    const tr = three();
    expect(plans(tr)).toEqual([{ kind: "defer", to: "c" }, { kind: "defer", to: "c" }, { kind: "hold" }]);
    // A report for a commit the member no longer has is dropped.
    tr.checkStarted("a", "OLD");
    expect(tr.ciPlan("c")).toEqual({ kind: "hold" });
    tr.checkStarted("a", "A");
    expect(plans(tr)).toEqual([{ kind: "defer", to: "c" }, { kind: "defer", to: "c" }, { kind: "push" }]);
  });

  it("a deferring member counts as unproven for the cap and is listed for the stuck-line reconcile", () => {
    const tr = three();
    for (const id of ["a", "b"]) {
      tr.passed(id);
      tr.ciState(id, id.toUpperCase(), "deferred");
    }
    expect(tr.facts().ciDeferred).toEqual(["a", "b"]);
    expect(tr.ciCleared("a")).toBe(false);
    tr.ciState("c", "C", "passed");
    expect(tr.ciCoveredBy("a")).toEqual({ ticketId: "c", commit: "C" });
    expect(tr.ciCleared("b")).toBe(true);
    // Covered by that pass, they are passed seats that should land: the stuck-line rules (passed-not-landed) see them again.
    expect(tr.facts().ciDeferred).toEqual([]);
  });

  it("a member that stops deferring (hold or push) is no longer listed as deferred", () => {
    const tr = three();
    tr.ciState("a", "A", "deferred");
    tr.ciState("b", "B", "deferred");
    expect(tr.facts().ciDeferred).toEqual(["a", "b"]);
    tr.ciUndefer("b");
    expect(tr.facts().ciDeferred).toEqual(["a"]);
    expect(tr.ciOf("b")).toBe("none");
    // Only a deferral is undone: a pending run stays pending.
    tr.ciState("c", "C", "pending");
    tr.ciUndefer("c");
    expect(tr.ciOf("c")).toBe("pending");
  });

  it("a deferred member counts against the unproven cap until the pass behind covers it", () => {
    const clock = { t: 0 };
    const tr = new MergeTrain({ seats: () => 4, now: () => clock.t, unprovenCap: () => 2 });
    for (const [id, place] of [["a", 1], ["b", 2]] as const) {
      tr.join(id, { priority: 1, place });
      tr.seated(id);
    }
    tr.prepared("a", { base: "m", commit: "A", tree: "tA", onMain: true });
    tr.prepared("b", { base: "A", commit: "B", tree: "tB" });
    tr.passed("a");
    tr.passed("b");
    tr.ciState("a", "A", "deferred");
    tr.ciState("b", "B", "pending");
    tr.join("c", { priority: 1, place: 3 });
    expect(tr.seated("c")).toBe(false);
    tr.ciState("b", "B", "passed");
    expect(tr.seated("c")).toBe(true);
  });

  it("the last fails on GitHub: the one ahead of it is now the last and pushes its own; the head still defers to it", () => {
    const tr = three();
    tr.checkStarted("a", "A");
    tr.ciState("c", "C", "pending");
    tr.ciState("c", "C", "failed");
    expect(plans(tr).slice(0, 2)).toEqual([{ kind: "defer", to: "b" }, { kind: "push" }]);
    // Its own check failing does the same.
    const tr2 = three();
    tr2.checkStarted("a", "A");
    tr2.failed("c");
    expect(tr2.ciPlan("b")).toEqual({ kind: "push" });
    expect(tr2.ciPlan("c")).toEqual({ kind: "hold" });
  });

  it("the member behind leaves or restacks: the stack breaks there and the member ahead pushes", () => {
    const tr = three();
    tr.checkStarted("a", "A");
    tr.leave("c");
    expect(tr.ciPlan("b")).toEqual({ kind: "push" });
    // b restacks: while it prepares again it still counts (it will be built on A), for TRAIN_CI_DEFER_PREP_MS.
    const clock = { t: 0 };
    const tr2 = three(clock);
    tr2.checkStarted("a", "A");
    tr2.restack("b");
    expect(tr2.ciPlan("a")).toEqual({ kind: "defer", to: "b" });
    clock.t = TRAIN_CI_DEFER_PREP_MS - 1;
    expect(tr2.ciPlan("a")).toEqual({ kind: "defer", to: "b" });
    clock.t = TRAIN_CI_DEFER_PREP_MS;
    expect(tr2.ciPlan("a")).toEqual({ kind: "push" });
  });

  it("a member behind still on the old commit of the one ahead (about to restack onto it) counts as preparing, for the same limit", () => {
    const clock = { t: 0 };
    const tr = three(clock);
    tr.checkStarted("a", "A");
    // b is prepared again (as after main moved); c is still built on b's old commit B until the train restacks it.
    clock.t = 1000;
    tr.restack("b");
    prep(tr, "b", "A", "B2");
    expect(tr.ciPlan("b")).toEqual({ kind: "defer", to: "c" });
    clock.t = 1000 + TRAIN_CI_DEFER_PREP_MS;
    expect(tr.ciPlan("b")).toEqual({ kind: "push" });
  });

  it("a member behind whose run is 'accepted' (no run, known red) covers nobody, so the one ahead pushes its own", () => {
    const tr = three();
    tr.checkStarted("a", "A");
    tr.ciState("c", "C", "accepted");
    expect(tr.ciPlan("b")).toEqual({ kind: "push" });
    expect(tr.ciPlan("a")).toEqual({ kind: "defer", to: "b" });
  });

  it("a ticket not seated pushes, as before", () => {
    expect(train(1).ciPlan("x")).toEqual({ kind: "push" });
  });
});

// BOS-3859: a member that leaves without landing makes every member behind it restack and drop its running check. On 6 Dec that
// threw away about 630 of 877 slot-minutes of cancelled merge checks, in cascades of 2 to 4 checks. At most TRAIN_UNPROVEN_CAP
// seated members may be unproven, so a leave costs one stacked check at most.
describe("merge train: the unproven cap (BOS-3859)", () => {
  const capped = (seats = 5, clock = { t: 0 }) => new MergeTrain({ seats: () => seats, now: () => clock.t });
  const join = (tr: MergeTrain, ids: string[], priority = 1) => ids.forEach((id, i) => tr.join(id, { priority, place: 10 + i }));

  it("holds the third ticket while two seated members are unproven, though seats are free", () => {
    expect(TRAIN_UNPROVEN_CAP).toBe(2);
    const tr = capped();
    join(tr, ["a", "b", "c", "d"]);
    expect(tr.seated("c")).toBe(false);
    expect(tr.seatedIds()).toEqual(["a", "b"]);
    expect(tr.queue()).toEqual(["c", "d"]);
  });

  it("seats the next ticket once a member's own check has passed, so the line keeps moving before anyone lands", () => {
    const tr = capped();
    join(tr, ["a", "b", "c", "d"]);
    tr.seated("a");
    prep(tr, "a", "main0", "A1");
    prep(tr, "b", "A1", "B1");
    tr.passed("a");
    expect(tr.seated("c")).toBe(true);
    expect(tr.seated("d")).toBe(false); // b and c are unproven
    expect(tr.seatedIds()).toEqual(["a", "b", "c"]);
  });

  it("a member whose GitHub run is pending or failed still counts as unproven, and counts as proven once GitHub passed or accepted it", () => {
    const tr = capped();
    join(tr, ["a", "b", "c"]);
    tr.seated("a");
    prep(tr, "a", "main0", "A1");
    prep(tr, "b", "A1", "B1");
    tr.passed("a");
    tr.ciState("a", "A1", "pending");
    expect(tr.seated("c")).toBe(false);
    tr.ciState("a", "A1", "failed");
    expect(tr.seated("c")).toBe(false);
    tr.ciState("a", "A1", "passed");
    expect(tr.seated("c")).toBe(true);
    const tr2 = capped();
    join(tr2, ["a", "b", "c"]);
    tr2.seated("a");
    prep(tr2, "a", "main0", "A1");
    tr2.passed("a");
    tr2.ciState("a", "A1", "accepted");
    expect(tr2.seated("c")).toBe(true);
  });

  it("a leave ahead restacks only the one member stacked on it, not the whole line", () => {
    const tr = capped();
    join(tr, ["a", "b", "c", "d"]);
    tr.seated("a");
    prep(tr, "a", "main0", "A1");
    prep(tr, "b", "A1", "B1");
    tr.leave("a"); // its check failed: sent back
    expect(tr.stale("b")).toBe("ahead_left");
    expect(tr.seated("c")).toBe(true); // c took the free seat and has not prepared on anything yet
    expect(tr.stale("c")).toBeNull(); // nothing of c's was checked on the leaver
    expect(tr.seatedIds()).toEqual(["b", "c"]);
  });

  it("a fix for the merge check (priority 0) is never held by the cap, and a held-back ticket keeps its place", () => {
    const tr = capped();
    join(tr, ["a", "b", "c"]);
    expect(tr.seated("c")).toBe(false);
    tr.join("fix", { priority: 0, place: 999 });
    expect(tr.seated("fix")).toBe(true);
    expect(tr.seatedIds()).toEqual(["a", "b", "fix"]);
    expect(tr.queue()).toEqual(["c"]);
  });

  it("does not change anything when seats are no more than the cap", () => {
    const tr = capped(2);
    join(tr, ["a", "b", "c"]);
    tr.seated("a");
    expect(tr.seatedIds()).toEqual(["a", "b"]);
    tr.landed("a");
    expect(tr.seated("c")).toBe(true);
  });

  it("the empty-seat stall clock does not run on a seat the cap holds back on purpose", () => {
    const clock = { t: 1000 };
    const tr = capped(4, clock);
    join(tr, ["a", "b", "c"]);
    tr.seated("a");
    expect(tr.facts()).toMatchObject({ seated: ["a", "b"], waiting: ["c"], emptySeatSince: null });
    clock.t = 5000;
    expect(tr.facts().emptySeatSince).toBeNull();
    // Once a member has proven itself the next ticket takes the seat, so nothing sits idle.
    tr.passed("a");
    expect(tr.seated("c")).toBe(true);
    expect(tr.facts().emptySeatSince).toBeNull();
  });
});

// BOS-3940 (7 Dec 10:00): two seated members waited on GitHub CI, three tickets waited for a seat, and 4 of 5 check slots were idle.
// A free check slot with no queued check to take it lets one more member be unproven.
describe("merge train: idle check slots lift the unproven cap (BOS-3940)", () => {
  const spared = (n: { v: number }, seats = 5, clock = { t: 0 }) => new MergeTrain({ seats: () => seats, now: () => clock.t, spare: () => n.v });
  const join = (tr: MergeTrain, ids: string[]) => ids.forEach((id, i) => tr.join(id, { priority: 1, place: 10 + i }));

  it("seats the waiting tickets while two members wait on GitHub and slots are idle, then holds again when the slots fill", () => {
    const spare = { v: 3 };
    const tr = spared(spare);
    join(tr, ["a", "b", "c", "d", "e"]);
    tr.seated("a");
    prep(tr, "a", "main0", "A1");
    prep(tr, "b", "A1", "B1");
    tr.passed("a");
    tr.ciState("a", "A1", "pending");
    tr.passed("b");
    tr.ciState("b", "B1", "pending");
    // Both seated members have passed their own check and wait for GitHub: two unproven, the cap, seats free, three slots idle.
    expect(tr.seated("c")).toBe(true);
    expect(tr.seated("d")).toBe(true);
    expect(tr.seated("e")).toBe(true);
    expect(tr.seatedIds()).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("lets in no more than the idle slots allow: with one idle slot only one more ticket is seated", () => {
    const spare = { v: 1 };
    const tr = spared(spare);
    join(tr, ["a", "b", "c", "d", "e"]);
    tr.seated("a");
    prep(tr, "a", "main0", "A1");
    prep(tr, "b", "A1", "B1");
    tr.passed("a");
    tr.ciState("a", "A1", "pending");
    tr.passed("b");
    tr.ciState("b", "B1", "pending");
    expect(tr.seated("c")).toBe(true);
    expect(tr.seated("d")).toBe(false);
    expect(tr.seatedIds()).toEqual(["a", "b", "c"]);
  });

  it("with no idle slot the cap holds exactly as before (BOS-3859)", () => {
    const spare = { v: 0 };
    const tr = spared(spare);
    join(tr, ["a", "b", "c"]);
    expect(tr.seated("c")).toBe(false);
    expect(tr.seatedIds()).toEqual(["a", "b"]);
    // a and b start their checks; then a slot frees up: the held ticket is seated on the next poll. (Before they prepared, an idle
    // slot was theirs to take: BOS-4013.)
    prep(tr, "a", "main0", "A1");
    prep(tr, "b", "A1", "B1");
    spare.v = 1;
    expect(tr.seated("c")).toBe(true);
  });

  it("the empty-seat stall clock does not run while the cap holds a ticket and no slot is idle", () => {
    const clock = { t: 1000 };
    const tr = spared({ v: 0 }, 4, clock);
    join(tr, ["a", "b", "c"]);
    tr.seated("a");
    clock.t = 9000;
    expect(tr.facts()).toMatchObject({ seated: ["a", "b"], waiting: ["c"], emptySeatSince: null });
  });
});

// BOS-3983 (4 Dec: BOS-3563, the fix for a broken main, sat in seat 3 behind BOS-3246 and BOS-3526, both built on the broken main;
// BOS-3246's GitHub run failed only on the test BOS-3563 fixed and forced it to restack). Before this the fix only went to the
// front of the waiting list, so it got seat 3.
describe("merge train: the fix for a red main lands first, alone (BOS-3983)", () => {
  it("main red, two seated members, fix approved: the fix is the head on main's tip and lands first; the two wait with their places kept", () => {
    const clock = { t: 1000 };
    const tr = train(3, clock);
    tr.join("a", { priority: 1, place: 10 });
    tr.join("b", { priority: 1, place: 20 });
    expect(tr.seated("b")).toBe(true);
    prep(tr, "a", "main0", "A1");
    prep(tr, "b", "A1", "B1");
    tr.passed("a");
    // A later ordinary ticket is waiting too, so the kept places are visible.
    tr.join("z", { priority: 1, place: 30 });
    tr.join("fix", { priority: 0, place: 40, fixesMain: true });
    expect(tr.seated("fix")).toBe(true);
    expect(tr.seatedIds()).toEqual(["fix"]);
    expect(tr.place("fix")).toEqual({ place: 1, ahead: [] });
    expect(tr.baseFor("fix")).toEqual({ wait: false, base: null }); // prepared on main's tip, not on A or B
    expect(tr.fixHolding()).toBe("fix");
    // The displaced members wait in their old seat order, ahead of z; each is stale, so its landing drops its check and GitHub run.
    expect(tr.queue()).toEqual(["a", "b", "z"]);
    expect([tr.stale("a"), tr.stale("b"), tr.stale("z")]).toEqual(["fix_first", "fix_first", null]);
    expect(tr.failure("a")).toBe("restack");
    expect(tr.ciFailure("b")).toBe("restack");
    expect(tr.withheld("a")).toBe(true); // the check queue holds their merge jobs back meanwhile
    // Nobody else is seated until the fix lands, and those empty seats are not a stall.
    clock.t = 99_000;
    expect([tr.seated("a"), tr.seated("b"), tr.seated("z")]).toEqual([false, false, false]);
    expect(tr.facts()).toMatchObject({ seated: ["fix"], waiting: ["a", "b", "z"], emptySeatSince: null });
    prep(tr, "fix", "main0", "F1");
    tr.passed("fix");
    expect(tr.isHead("fix")).toBe(true);
    expect(tr.stale("fix")).toBeNull();
    tr.landed("fix");
    // Landed first; the others are seated again in their old order, on the fixed main. Each stays stale until its own landing
    // has dropped its check and GitHub run on the broken main (the seat wait calls movedBackSeen), then it is an ordinary seat.
    expect(tr.fixHolding()).toBeNull();
    expect(tr.seated("z")).toBe(true);
    expect(tr.seatedIds()).toEqual(["a", "b", "z"]);
    expect(tr.baseFor("a")).toEqual({ wait: false, base: null });
    expect([tr.stale("a"), tr.stale("b")]).toEqual(["fix_first", "fix_first"]);
    tr.movedBackSeen("a");
    tr.movedBackSeen("b");
    expect([tr.stale("a"), tr.stale("b")]).toEqual([null, null]);
  });

  it("a fix already seated behind members built on the broken main takes the head alone and restacks onto main", () => {
    const tr = train(3);
    for (const [id, place] of [["a", 1], ["b", 2], ["fix", 3]] as const) tr.join(id, { priority: 1, place });
    tr.seated("a");
    prep(tr, "a", "main0", "A1");
    prep(tr, "b", "A1", "B1");
    prep(tr, "fix", "B1", "F1");
    expect(tr.fixFirst("fix")).toBe(true);
    expect(tr.seatedIds()).toEqual(["fix"]);
    expect(tr.queue()).toEqual(["a", "b"]);
    // Its base (B's commit) won't land: it prepares again, on main.
    expect(tr.stale("fix")).toBe("ahead_left");
    tr.restack("fix");
    expect(tr.baseFor("fix")).toEqual({ wait: false, base: null });
  });

  it("the hold ends when the fix leaves without landing; a second fix waits its turn", () => {
    const tr = train(3);
    tr.join("a", { priority: 1, place: 1 });
    tr.seated("a");
    tr.join("fix", { priority: 0, place: 2, fixesMain: true });
    tr.join("fix2", { priority: 0, place: 3, fixesMain: true });
    expect(tr.seatedIds()).toEqual(["fix"]);
    expect(tr.fixFirst("fix2")).toBe(false);
    expect(tr.queue()).toEqual(["fix2", "a"]); // tier 0 first, then the displaced member
    tr.leave("fix"); // sent back
    expect(tr.fixHolding()).toBeNull();
    expect(tr.seated("a")).toBe(true);
    expect(tr.seatedIds()).toEqual(["fix2", "a"]);
    // A displaced member that was seated again counts as an ordinary member once its landing has seen the move back.
    tr.movedBackSeen("a");
    expect(tr.stale("a")).toBeNull();
  });

  // Dougal's review point 1: the fix leaves (or lands) and the displaced member is seated again before its landing's next poll.
  it("a displaced member seated again before its landing polls is still stale until the landing has seen it", () => {
    const tr = train(3);
    tr.join("a", { priority: 1, place: 1 });
    tr.seated("a");
    prep(tr, "a", "main0", "A1");
    tr.join("fix", { priority: 0, place: 2, fixesMain: true });
    tr.leave("fix"); // a quick conflict: the hold ends at once
    tr.join("z", { priority: 1, place: 3 });
    expect(tr.seated("z")).toBe(true); // another landing's poll seats a again, as { base: null, commit: null }
    expect(tr.seatedIds()).toEqual(["a", "z"]);
    // a's landing still holds a check and a GitHub run on the broken main: stale says so, so it stops them.
    expect(tr.stale("a")).toBe("fix_first");
    expect(tr.failure("a")).toBe("restack");
    expect(tr.ciFailure("a")).toBe("restack");
    // Results for the old tree are dropped: no "passed" on the new seat, no prepared copy of the old one.
    tr.passed("a");
    tr.failed("a");
    prep(tr, "a", "main0", "A1-late");
    expect(tr.list()[0]).toMatchObject({ ticketId: "a", status: "preparing", commit: null, base: null });
    // z waits for a's commit rather than stacking on the broken-main copy.
    expect(tr.baseFor("z")).toEqual({ wait: true });
    tr.movedBackSeen("a");
    expect(tr.stale("a")).toBeNull();
    prep(tr, "a", "main1", "A2");
    expect(tr.baseFor("z")).toEqual({ wait: false, base: "A2" });
  });

  // Dougal's review point 2: a head displaced while its retarget (or prepare) is in flight doesn't throw.
  it("a prepare or retarget that comes back after the member was displaced is dropped, not thrown", () => {
    const tr = train(3);
    tr.join("a", { priority: 1, place: 1 });
    tr.seated("a");
    prep(tr, "a", "main0", "A1");
    tr.join("fix", { priority: 0, place: 2, fixesMain: true });
    expect(() => tr.retargeted("a", { base: "main1", commit: "A2", tree: "t", onMain: true })).not.toThrow();
    expect(() => prep(tr, "a", "main1", "A3")).not.toThrow();
    expect(tr.stale("a")).toBe("fix_first");
    expect(tr.seatedIds()).toEqual(["fix"]);
  });

  // Dougal's review point 4: main turns red while the fix is already the head.
  it("a fix already at the head keeps the members behind it (built on it) and stops new admissions until it lands", () => {
    const clock = { t: 0 };
    const tr = train(3, clock);
    for (const [id, place] of [["fix", 1], ["b", 2]] as const) tr.join(id, { priority: 1, place });
    tr.seated("fix");
    prep(tr, "fix", "main0", "F1");
    prep(tr, "b", "F1", "B1");
    expect(tr.fixFirst("fix")).toBe(true);
    expect(tr.seatedIds()).toEqual(["fix", "b"]);
    expect([tr.stale("fix"), tr.stale("b")]).toEqual([null, null]); // b is built on the fix, not on the broken main
    tr.join("c", { priority: 1, place: 3 });
    clock.t = 60_000;
    expect(tr.seated("c")).toBe(false);
    expect(tr.facts()).toMatchObject({ seated: ["fix", "b"], waiting: ["c"], emptySeatSince: null });
    tr.landed("fix");
    expect(tr.seated("c")).toBe(true);
    expect(tr.seatedIds()).toEqual(["b", "c"]);
  });
});

// BOS-3955 review rule: one test per earlier rule the fix-first change touches.
describe("merge train: the fix-first hold against the earlier train rules (BOS-3983, BOS-3955)", () => {
  // BOS-1366 / BOS-1504: seats = check slots, order by tier then place. At 1 seat the fix still takes the only seat; at 5 the
  // displaced members come back in their old seat order, before the tickets that were waiting, whatever their places.
  for (const seats of [1, 3, 5]) {
    it(`at ${seats} seat${seats > 1 ? "s" : ""}: the fix is alone at the head, and afterwards the line is the old seats then the old waiting order`, () => {
      const tr = train(seats);
      const ids = ["a", "b", "c", "d", "e", "f", "g"];
      ids.forEach((id, i) => tr.join(id, { priority: 1, place: (i + 1) * 10 }));
      tr.seated("a");
      const before = tr.seatedIds();
      const waitingBefore = tr.queue();
      expect(before).toEqual(ids.slice(0, seats));
      tr.join("fix", { priority: 0, place: 999, fixesMain: true });
      expect(tr.seatedIds()).toEqual(["fix"]);
      expect(tr.queue()).toEqual([...before, ...waitingBefore]);
      for (const id of before) expect(tr.seated(id)).toBe(false);
      tr.landed("fix");
      for (const id of before) tr.movedBackSeen(id);
      tr.seated("a");
      expect(tr.seatedIds()).toEqual(ids.slice(0, seats));
    });
  }

  // BOS-1289 / BOS-1504: after a restart the train is rebuilt; `fix` and the negative seq are gone. The displaced members kept
  // their places through mergePlace (their cancelled jobs carry FIX_FIRST_TEXT), the fix's live job seeds it, and its landing
  // claims the head again as it re-joins (claimFix reads the red and the mark from the database).
  it("a restart partway through the hold: the fix takes the head alone again and the displaced members keep their places", () => {
    const tr = train(3);
    tr.seedOrder(["fix"]); // only the fix still has a live merge job
    // The displaced members re-join first, at their kept places; a later ticket at a later place.
    tr.join("a", { priority: 1, place: 10 });
    tr.join("b", { priority: 1, place: 20 });
    tr.join("z", { priority: 1, place: 30 });
    expect(tr.seated("a")).toBe(false); // the seed waits for the fix
    tr.join("fix", { priority: 0, place: 40, fixesMain: true });
    expect(tr.seatedIds()).toEqual(["fix"]);
    expect(tr.queue()).toEqual(["a", "b", "z"]);
    expect(tr.facts().emptySeatSince).toBeNull();
    tr.landed("fix");
    tr.seated("a");
    expect(tr.seatedIds()).toEqual(["a", "b", "z"]);
  });

  it("a restart with the displaced members re-joining after the fix took the head: still the old order", () => {
    const tr = train(3);
    tr.join("fix", { priority: 0, place: 40, fixesMain: true });
    tr.join("z", { priority: 1, place: 30 });
    tr.join("b", { priority: 1, place: 20 });
    tr.join("a", { priority: 1, place: 10 });
    expect(tr.seatedIds()).toEqual(["fix"]);
    expect(tr.queue()).toEqual(["a", "b", "z"]);
  });

  // BOS-1366 (attribution, sent back) and the restack cap: the hold must end when the fix fails or gives up its seat.
  it("the fix fails its check: it leaves, the hold ends and the displaced members are seated again in order", () => {
    const tr = train(3);
    for (const [id, place] of [["a", 1], ["b", 2]] as const) tr.join(id, { priority: 1, place });
    tr.seated("a");
    tr.join("fix", { priority: 0, place: 3, fixesMain: true });
    prep(tr, "fix", "main0", "F1");
    tr.failed("fix");
    expect(tr.failure("fix")).toBe("stands"); // nothing ahead of it: its failure is its own
    tr.leave("fix");
    expect(tr.fixHolding()).toBeNull();
    expect(tr.seated("a")).toBe(true);
    expect(tr.seatedIds()).toEqual(["a", "b"]);
    for (const id of ["a", "b"]) tr.movedBackSeen(id);
    expect([tr.stale("a"), tr.stale("b")]).toEqual([null, null]); // not left stale forever
  });

  it("the fix reaches the restack cap: it gives up its seat (the landing's back-off), the hold ends and the others are seated", () => {
    const tr = train(3);
    tr.join("a", { priority: 1, place: 1 });
    tr.seated("a");
    tr.join("fix", { priority: 0, place: 2, fixesMain: true });
    let ok = true;
    for (let i = 0; i <= TRAIN_RESTACK_CAP && ok; i++) {
      prep(tr, "fix", "main0", `F${i}`);
      ok = tr.restack("fix");
    }
    expect(ok).toBe(false);
    tr.leave("fix"); // merge-rounds returns main_moved; `finally` leaves
    expect(tr.fixHolding()).toBeNull();
    expect(tr.seated("a")).toBe(true);
  });

  // BOS-3859 / BOS-3940 / BOS-1515: the unproven cap, its spare-slot lift and the empty-seat stall clock.
  it("while the fix holds, the empty-seat stall clock stays quiet and spare slots seat nobody; afterwards the unproven cap applies again", () => {
    const clock = { t: 0 };
    const spare = { v: 4 };
    const tr = new MergeTrain({ seats: () => 5, now: () => clock.t, unprovenCap: () => 1, spare: () => spare.v });
    for (const [id, place] of [["a", 1], ["b", 2], ["c", 3], ["d", 4]] as const) tr.join(id, { priority: 1, place });
    tr.seated("a");
    // Past the cap of 1, each preparing member claims one of the 4 idle slots (BOS-4013), so all four are seated.
    expect(tr.seatedIds()).toEqual(["a", "b", "c", "d"]);
    tr.join("fix", { priority: 0, place: 5, fixesMain: true });
    for (const t of [1, 10 * 60_000, 60 * 60_000]) {
      clock.t = t;
      expect(tr.seated("a")).toBe(false);
      expect(tr.facts()).toMatchObject({ seated: ["fix"], emptySeatSince: null });
    }
    prep(tr, "fix", "main0", "F1");
    tr.landed("fix");
    spare.v = 0;
    tr.seated("a");
    expect(tr.seatedIds()).toEqual(["a"]); // the cap of 1 unproven, no spare
    // The cap holding is not a stall either (BOS-3859); with nothing seated and nothing holding it, it would be.
    expect(tr.facts().emptySeatSince).toBeNull();
  });

  // Rod's point 4: a member moved back again and again (one fix after another) keeps its place each time and is never
  // pushed past the restack cap by it (the move isn't its doing; each one needs a new fix to claim the train).
  it("two fixes in turn: the displaced member keeps its place both times and its restack count is untouched", () => {
    const tr = train(3);
    tr.join("a", { priority: 1, place: 1 });
    tr.join("b", { priority: 1, place: 2 });
    tr.seated("a");
    prep(tr, "a", "main0", "A1");
    tr.restack("a");
    tr.join("fix1", { priority: 0, place: 3, fixesMain: true });
    tr.join("fix2", { priority: 0, place: 4, fixesMain: true });
    expect(tr.queue()).toEqual(["fix2", "a", "b"]);
    tr.landed("fix1");
    // fix2 is tier 0, so it is seated first, as the head on the main fix1 landed on; a and b get the seats behind it, in their
    // old order. When fix2's landing claims the train it is already the head, so they stay: they will be built on fix2.
    expect(tr.seated("fix2")).toBe(true);
    expect(tr.seatedIds()).toEqual(["fix2", "a", "b"]);
    expect(tr.fixFirst("fix2")).toBe(true);
    expect(tr.seatedIds()).toEqual(["fix2", "a", "b"]);
    // Still marked from fix1's move until their landings have dropped the broken-main copies.
    expect([tr.stale("a"), tr.stale("b")]).toEqual(["fix_first", "fix_first"]);
    tr.movedBackSeen("a");
    tr.movedBackSeen("b");
    prep(tr, "fix2", "main1", "F2");
    expect(tr.baseFor("a")).toEqual({ wait: false, base: "F2" });
    expect(tr.list()[1]!.restacks).toBe(0); // a fresh seat; the fix moves never counted toward the cap
    tr.landed("fix2");
    expect(tr.fixHolding()).toBeNull();
    expect(tr.seatedIds()).toEqual(["a", "b"]);
  });
});

// BOS-4013 (BOS-3951's reading, 7-8 Dec): spare is capacity - running - queued, so it already leaves out the seated members' own
// running checks; the old test (unproven < cap + spare) counted them a second time. 4 unproven members with 3 checks running and
// none queued (5 slots, spare 2) read 4 < 4: seat 5 stayed empty beside 2 idle slots, 8 times over 5 minutes (126 min in all).
describe("merge train: idle slots are counted once (BOS-4013)", () => {
  const line = (slots: number, spare: { v: number }) => new MergeTrain({ seats: () => slots, now: () => 0, spare: () => spare.v });
  let place = 10;
  const join = (tr: MergeTrain, ids: string[]) => ids.forEach((id) => tr.join(id, { priority: 1, place: place++ }));
  /** Joins and seats `ids` one at a time and starts each one's check, stacked in order: all unproven, all "checking". */
  const checking = (tr: MergeTrain, spare: { v: number }, ids: string[]) => {
    const was = spare.v;
    spare.v = 99;
    let base = "main0";
    for (const id of ids) {
      join(tr, [id]);
      expect(tr.seated(id)).toBe(true);
      prep(tr, id, base, `${id}1`);
      base = `${id}1`;
    }
    spare.v = was;
  };

  it("1 slot: the one seat is filled whenever it is free, idle slots or not", () => {
    const spare = { v: 0 };
    const tr = line(1, spare);
    checking(tr, spare, ["a"]);
    join(tr, ["b"]);
    expect(tr.seated("b")).toBe(false); // the seat is taken; that is not the cap
    tr.landed("a");
    expect(tr.seated("b")).toBe(true);
    expect(tr.facts().emptySeatSince).toBeNull();
  });

  it("3 slots: past the cap, one admit pass seats no more tickets than there are idle slots", () => {
    // Nothing seated, 1 idle slot (2 slots busy with other tickets' checks). The cap lets 2 in; both will want a slot, and only
    // one is idle, so the third waits. The old test (unproven < 2 + 1) seated all 3 in one pass: 2 more checks than slots.
    const spare = { v: 1 };
    const tr = line(3, spare);
    join(tr, ["a", "b", "c"]);
    expect(tr.seated("c")).toBe(false);
    expect(tr.seatedIds()).toEqual(["a", "b"]);
    // a and b queue their checks: the queue's count now holds them (spare 0), then one slot frees up and c takes it.
    prep(tr, "a", "main0", "A1");
    prep(tr, "b", "A1", "B1");
    spare.v = 1;
    expect(tr.seated("c")).toBe(true);
  });

  it("3 slots: 2 unproven with both checks running and the third slot idle seats the third ticket", () => {
    const spare = { v: 1 };
    const tr = line(3, spare);
    checking(tr, spare, ["a", "b"]);
    join(tr, ["c"]);
    expect(tr.seated("c")).toBe(true);
  });

  it("5 slots: 4 unproven members, 3 checks running, 0 queued (spare 2) seats the fifth ticket", () => {
    const spare = { v: 5 - 3 - 0 };
    const tr = line(5, spare);
    checking(tr, spare, ["a", "b", "c", "d"]); // three of their checks running, the fourth's just finished preparing
    join(tr, ["e"]);
    expect(tr.seated("e")).toBe(true);
    expect(tr.facts().emptySeatSince).toBeNull();
  });

  it("5 slots: 4 unproven members, 4 checks running, 0 queued (spare 1) seats the fifth ticket", () => {
    const spare = { v: 5 - 4 - 0 };
    const tr = line(5, spare);
    checking(tr, spare, ["a", "b", "c", "d"]);
    join(tr, ["e"]);
    expect(tr.seated("e")).toBe(true);
  });

  it("5 slots: 3 unproven members, 4 checks running, 0 queued (spare 1) seats the fourth ticket, and not a fifth in the same pass", () => {
    const spare = { v: 5 - 4 - 0 }; // a, b, c and one other ticket's check
    const tr = line(5, spare);
    checking(tr, spare, ["a", "b", "c"]);
    join(tr, ["d", "e"]);
    expect(tr.seated("d")).toBe(true);
    expect(tr.seated("e")).toBe(false); // d, still preparing, has claimed the one idle slot
    expect(tr.seatedIds()).toEqual(["a", "b", "c", "d"]);
  });

  it("5 slots: no idle slot (all 5 running) holds the ticket past the cap, as before", () => {
    const spare = { v: 0 };
    const tr = line(5, spare);
    checking(tr, spare, ["a", "b", "c", "d"]);
    join(tr, ["e"]);
    expect(tr.seated("e")).toBe(false);
    expect(tr.facts().emptySeatSince).toBeNull(); // held on purpose: not an empty-seat stall
  });
});

// BOS-4217: why a ticket waits for a place, told apart (every seat taken, the unproven cap keeping it out of a free one, the
// seed after a restart, the fix for a red main holding the line), so a reading can tell a cap wait from an update or a restart.
describe("merge train: why a ticket waits for a seat (BOS-4217)", () => {
  it("every seat taken reads as full (slots full), not as the unproven cap, at 1, 3 and 5 slots", () => {
    for (const seats of [1, 3, 5]) {
      const tr = train(seats);
      for (let i = 0; i < seats; i++) {
        tr.join(`s${i}`, { priority: 1, place: i + 1 });
        expect(tr.seated(`s${i}`)).toBe(true);
      }
      tr.join("waiter", { priority: 1, place: seats + 1 });
      expect(tr.seated("waiter")).toBe(false);
      expect(tr.waitWhy()).toBe("full");
    }
  });

  it("passed members waiting on GitHub with no spare check place read as the cap, not full, at 1, 3 and 5 slots", () => {
    for (const seats of [1, 3, 5]) {
      const spare = { v: 99 };
      const tr = new MergeTrain({ seats: () => seats, now: () => 0, unprovenCap: () => seats, spare: () => spare.v });
      for (let i = 0; i < seats; i++) {
        const id = `s${i}`;
        tr.join(id, { priority: 1, place: i + 1 });
        expect(tr.seated(id)).toBe(true);
        prep(tr, id, i === 0 ? "main0" : `s${i - 1}1`, `${id}1`);
        tr.passed(id);
        tr.ciState(id, `${id}1`, "pending");
      }
      spare.v = 0;
      tr.join("waiter", { priority: 1, place: seats + 1 });
      expect(tr.seated("waiter")).toBe(false);
      expect(tr.waitWhy()).toBe("cap");
    }
  });

  it("a free seat kept in by the unproven cap also reads as the cap", () => {
    const spare = { v: 0 };
    const tr = new MergeTrain({ seats: () => 3, now: () => 0, unprovenCap: () => 2, spare: () => spare.v });
    // Two seated members unproven (preparing, no check yet) reach the cap with no idle slot; the third waits for a free one.
    tr.join("a", { priority: 1, place: 1 });
    tr.join("b", { priority: 1, place: 2 });
    expect(tr.seated("a")).toBe(true);
    expect(tr.seated("b")).toBe(true);
    tr.join("c", { priority: 1, place: 3 });
    expect(tr.seated("c")).toBe(false);
    expect(tr.waitWhy()).toBe("cap");
  });

  it("free seats and no cap holding reads as free", () => {
    const tr = train(3);
    expect(tr.waitWhy()).toBe("none");
  });

  it("the seed after a restart reads as seeding", () => {
    const clock = { t: 0 };
    const tr = new MergeTrain({ seats: () => 2, now: () => clock.t, unprovenCap: () => 2 });
    tr.seedOrder(["a", "b"], 60_000);
    tr.join("c", { priority: 1, place: 3 });
    expect(tr.waitWhy()).toBe("seeding");
  });

  it("the fix for a red main holding the line alone reads as fix", () => {
    const tr = train(2);
    tr.join("head", { priority: 1, place: 1 });
    tr.join("fix", { priority: 0, place: 2 });
    tr.join("waiter", { priority: 1, place: 3 });
    expect(tr.fixFirst("fix")).toBe(true);
    expect(tr.waitWhy()).toBe("fix");
  });

  it("a head-only (clash) ticket waiting while members are seated reads as held_alone", () => {
    const tr = train(2);
    tr.join("a", { priority: 1, place: 1 });
    expect(tr.seated("a")).toBe(true);
    tr.join("h", { priority: 1, place: 2, headOnly: true });
    expect(tr.waitWhy("h")).toBe("held_alone");
  });

  it("a ticket behind a head-only ticket that has passed the line reads as behind_held_alone", () => {
    const tr = train(2);
    tr.join("a", { priority: 1, place: 1 });
    expect(tr.seated("a")).toBe(true);
    tr.join("h", { priority: 1, place: 2, headOnly: true });
    tr.join("c", { priority: 1, place: 3 });
    expect(tr.seated("c")).toBe(true); // passes h once
    tr.landed("a");
    expect(tr.waitWhy("h")).toBe("held_alone");
    tr.join("d", { priority: 1, place: 4 });
    expect(tr.seated("d")).toBe(true); // passes h twice: h now holds the line
    tr.landed("c");
    tr.join("e", { priority: 1, place: 5 });
    expect(tr.seated("e")).toBe(false);
    expect(tr.waitWhy("h")).toBe("held_alone");
    expect(tr.waitWhy("e")).toBe("behind_held_alone");
  });
});

// BOS-4336: on 16 Dec a cancel_merge then a retry_merge 11 to 16 s later put a second landing of the same ticket in the train
// while the stopped one was still running; the stopped one's exit (`finally { leave }`) then removed the new one's place.
// BOS-4303 then waited for a head turn for ever; BOS-4258's flaky re-run threw "is not in the merge train".
describe("merge train: each landing holds its place under its own attempt (BOS-4336)", () => {
  it("a stopped attempt's leave keeps the place a newer attempt of the same ticket took over", () => {
    const tr = train(2);
    tr.join("t", { priority: 1, place: 1, attempt: "old" });
    expect(tr.seated("t")).toBe(true);
    expect(tr.attemptOf("t")).toBe("old");
    // The retry joins while the stopped landing hasn't noticed its stop yet: it takes the place over, afresh.
    tr.join("t", { priority: 1, place: 1, attempt: "new" });
    expect(tr.attemptOf("t")).toBe("new");
    // The stopped landing sees its stop and leaves: the new attempt keeps its place.
    tr.leave("t", "old");
    expect(tr.attemptOf("t")).toBe("new");
    expect(tr.seated("t")).toBe(true);
    // ...so the flaky re-run still finds it (BOS-4258's gate_fault), and it is the head that can land (BOS-4303).
    prep(tr, "t", "main1", "c1");
    tr.failed("t");
    expect(() => tr.rerun("t")).not.toThrow();
    expect(tr.isHead("t")).toBe(true);
    // Its own leave does give the place up.
    tr.leave("t", "new");
    expect(tr.attemptOf("t")).toBeUndefined();
    expect(tr.size).toBe(0);
  });

  it("holds for an attempt still waiting for a seat too; a leave naming no attempt still empties the place", () => {
    const tr = train(1);
    tr.join("a", { priority: 1, place: 1, attempt: "a1" });
    tr.join("t", { priority: 1, place: 2, attempt: "old" });
    expect(tr.isWaiting("t")).toBe(true);
    tr.join("t", { priority: 1, place: 2, attempt: "new" });
    tr.leave("t", "old");
    expect(tr.isWaiting("t")).toBe(true);
    expect(tr.attemptOf("t")).toBe("new");
    tr.leave("t");
    expect(tr.attemptOf("t")).toBeUndefined();
  });

  it("joining again under the same attempt keeps its seat and what it prepared", () => {
    const tr = train(2);
    tr.join("t", { priority: 1, place: 1, attempt: "x" });
    expect(tr.seated("t")).toBe(true);
    prep(tr, "t", "main1", "c1");
    tr.join("t", { priority: 1, place: 1, attempt: "x" });
    expect(tr.seated("t")).toBe(true);
    expect(tr.list()[0]).toMatchObject({ ticketId: "t", commit: "c1", attempt: "x" });
  });
});

// BOS-4550 (Brains, cock-ups 22 Dec 12:27): a member whose merge check had failed while it waited on the ticket ahead was still
// used as a base: BOS-4536, BOS-4205 and 59f896bf were seated behind it 38 to 46 minutes after its check failed, and all three
// failed on its test within four minutes. Its commit may never land, so nobody new is seated behind it, a ticket already
// stacked on it is rebuilt on the member ahead of it, and its old check is not kept.
describe("merge train: a failed member is not a base to stack on (BOS-4550)", () => {
  const join = (tr: MergeTrain, ids: string[]) => ids.forEach((id, i) => tr.join(id, { priority: 1, place: 10 + i }));

  it("22 Dec 10:38-11:33 replay: head checking, member 2 failed and waiting, an idle slot, a ticket waiting for a place", () => {
    const clock = { t: 0 };
    const spare = { v: 3 };
    const tr = new MergeTrain({ seats: () => 5, now: () => clock.t, spare: () => spare.v });
    join(tr, ["head"]);
    tr.seated("head");
    prep(tr, "head", "main0", "H1");
    join(tr, ["second"]);
    tr.seated("second");
    prep(tr, "second", "H1", "S1");
    tr.failed("second");
    expect(tr.failure("second")).toBe("wait");
    // Old code: two unproven (head checking, second failed), cap 2, spare 3 > preparing 0, so third was seated on S1.
    join(tr, ["third"]);
    expect(tr.seated("third")).toBe(false);
    expect(tr.seatedIds()).toEqual(["head", "second"]);
    // BOS-3983: a merge-line fix is still never held by the cap, and it is prepared on the head's commit, not the failed one.
    tr.join("fix", { priority: 0, place: 999 });
    expect(tr.seated("fix")).toBe(true);
    expect(tr.baseFor("fix")).toEqual({ wait: false, base: "H1" });
    // BOS-1515 / BOS-3859: held on purpose while the failed member resolves, not an empty-seat stall.
    clock.t = 60_000;
    expect(tr.facts().emptySeatSince).toBeNull();
  });

  it("a member behind the failed one that has not prepared gets the member ahead as its base", () => {
    const tr = train(5);
    join(tr, ["head", "failed", "behind"]);
    tr.seated("head");
    prep(tr, "head", "main0", "H1");
    prep(tr, "failed", "H1", "F1");
    tr.failed("failed");
    expect(tr.baseFor("behind")).toEqual({ wait: false, base: "H1" }); // old code: F1
  });

  it("a ticket stacked on the failed member that hasn't started its check is rebuilt on the member ahead of the failed one", () => {
    const tr = train(5);
    join(tr, ["head", "failed", "stacked"]);
    tr.seated("head");
    prep(tr, "head", "main0", "H1");
    prep(tr, "failed", "H1", "F1");
    prep(tr, "stacked", "F1", "S1");
    expect(tr.stale("stacked")).toBeNull();
    tr.failed("failed");
    expect(tr.stale("stacked")).toBe("ahead_changed");
    tr.restack("stacked");
    expect(tr.baseFor("stacked")).toEqual({ wait: false, base: "H1" });
    prep(tr, "stacked", "H1", "S2");
    expect(tr.stale("stacked")).toBeNull();
  });

  /** bad's code is in c1's and c2's copies, so all three checks fail while `second` is still being checked. */
  const threeFail = () => {
    const tr = train(5);
    join(tr, ["head", "second", "bad", "c1", "c2"]);
    tr.seated("head");
    [["head", "main0", "H"], ["second", "H", "S"], ["bad", "S", "X"], ["c1", "X", "Y"], ["c2", "Y", "Z"]].forEach(([id, base, commit]) => prep(tr, id!, base!, commit!));
    const restacks: Record<string, number> = { c1: 0, c2: 0 };
    /** The landings' polls, the one further back first. */
    const poll = () => {
      for (let pass = 0; pass < 3; pass++)
        for (const id of ["c2", "c1"]) {
          if (tr.stale(id)) {
            tr.restack(id);
            restacks[id]!++;
          }
          const b = tr.baseFor(id);
          if (!b.wait && !tr.list().find((m) => m.ticketId === id)!.commit) prep(tr, id, b.base!, `${id} on ${b.base}`);
        }
    };
    const built = () => tr.list().slice(3).map((m) => m.commit);
    return { tr, restacks, poll, built };
  };

  it.each([
    ["bad", "c1", "c2"],
    ["bad", "c2", "c1"],
    ["c1", "bad", "c2"],
    ["c1", "c2", "bad"],
    ["c2", "bad", "c1"],
    ["c2", "c1", "bad"],
  ])("replay of 25 Dec: failures reported as %s, %s, %s rebuild each member behind once, with no back-off", (...order) => {
    const { tr, restacks, poll, built } = threeFail();
    for (const id of order) tr.failed(id);
    poll();
    expect(restacks).toEqual({ c1: 1, c2: 1 });
    expect(built()).toEqual(["c1 on S", "c2 on c1 on S"]);
    expect(tr.backoffMs("c2")).toBe(0);
  });

  it("a member moved off a failure that turns out inherited waits for the rebuild, not the old copy", () => {
    const { tr, restacks, poll, built } = threeFail();
    tr.failed("c1");
    poll(); // c2 leaves c1's copy for bad's, the only news so far
    tr.failed("bad");
    poll();
    expect(restacks).toEqual({ c1: 1, c2: 2 });
    expect(built()).toEqual(["c1 on S", "c2 on c1 on S"]);
  });

  it("drops a passed or running stacked check when the member ahead fails, so it can't be kept or reused", () => {
    const tr = train(5);
    join(tr, ["head", "failed", "stacked"]);
    tr.seated("head");
    prep(tr, "head", "main0", "H1");
    prep(tr, "failed", "H1", "F1");
    prep(tr, "stacked", "F1", "S1");
    tr.checkStarted("stacked", "S1");
    tr.passed("stacked");
    tr.ciState("stacked", "S1", "passed");
    tr.failed("failed");
    expect(tr.stale("stacked")).toBe("ahead_changed");
    expect(tr.failure("stacked")).toBe("restack");
    tr.restack("stacked");
    expect(tr.list().find((m) => m.ticketId === "stacked")).toMatchObject({ status: "preparing", commit: null, base: null, ci: "none", checkStarted: false });
  });

  it("a pass behind a rebuilt member no longer covers the failed member's stack (BOS-4239)", () => {
    const tr = train(5);
    join(tr, ["head", "failed", "behind"]);
    tr.seated("head");
    prep(tr, "head", "main0", "H1");
    prep(tr, "failed", "H1", "F1");
    prep(tr, "behind", "F1", "B1");
    tr.ciState("behind", "B1", "passed");
    expect(tr.ciCoveredBy("failed")).toEqual({ ticketId: "behind", commit: "B1" });
    tr.failed("failed");
    tr.restack("behind");
    prep(tr, "behind", "H1", "B2");
    expect(tr.ciCoveredBy("failed")).toBeNull();
  });

  it("the spare-slot exception still seats tickets as today when no seated member has a failed check (BOS-3940, BOS-4013)", () => {
    const spare = { v: 3 };
    const tr = new MergeTrain({ seats: () => 5, now: () => 0, spare: () => spare.v });
    join(tr, ["a", "b", "c", "d", "e"]);
    tr.seated("a");
    prep(tr, "a", "main0", "A1");
    prep(tr, "b", "A1", "B1");
    tr.passed("a");
    tr.ciState("a", "A1", "pending");
    tr.passed("b");
    tr.ciState("b", "B1", "pending");
    expect(tr.seated("c")).toBe(true);
    expect(tr.seated("d")).toBe(true);
    expect(tr.seated("e")).toBe(true);
    expect(tr.seatedIds()).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("once the failed member reruns, spare slots and the unproven cap behave as before (BOS-3859, BOS-3940)", () => {
    const spare = { v: 2 };
    const tr = new MergeTrain({ seats: () => 5, now: () => 0, spare: () => spare.v });
    join(tr, ["head"]);
    tr.seated("head");
    prep(tr, "head", "main0", "H1");
    join(tr, ["second"]);
    tr.seated("second");
    prep(tr, "second", "H1", "S1");
    tr.failed("second");
    join(tr, ["third"]);
    expect(tr.seated("third")).toBe(false);
    tr.rerun("second");
    expect(tr.seated("third")).toBe(true);
    expect(tr.baseFor("third")).toEqual({ wait: false, base: "H1" });
  });

  it("a failure that stands is re-run without restacking anyone behind (DR-059 3b, BOS-4356)", () => {
    const tr = train(5);
    join(tr, ["head", "second", "third"]);
    tr.seated("head");
    prep(tr, "head", "main0", "H1");
    tr.passed("head");
    prep(tr, "second", "H1", "S1");
    prep(tr, "third", "S1", "T1");
    tr.failed("second");
    expect(tr.failure("second")).toBe("stands");
    expect(tr.stale("third")).toBeNull();
    expect(tr.baseFor("third")).toEqual({ wait: false, base: "S1" });
    expect(tr.rerun("second")).toBe(true);
    expect(tr.stale("third")).toBeNull();
    expect(tr.baseFor("third")).toEqual({ wait: false, base: "S1" });
    // New tickets aren't held during the re-run; they stack behind it as usual.
    tr.join("late", { priority: 1, place: 99 });
    expect(tr.seated("late")).toBe(true);
    expect(tr.baseFor("late")).toEqual({ wait: false, base: "T1" });
    // The re-run passes: third stays on the member ahead.
    tr.passed("second");
    expect(tr.stale("third")).toBeNull();
  });

  it("the re-run fails: one re-run only (BOS-4356), third stays until second leaves, then rebuilds on head", () => {
    const tr = train(5);
    join(tr, ["head", "second", "third"]);
    tr.seated("head");
    prep(tr, "head", "main0", "H1");
    tr.passed("head");
    prep(tr, "second", "H1", "S1");
    prep(tr, "third", "S1", "T1");
    tr.failed("second");
    expect(tr.rerun("second")).toBe(true);
    expect(tr.rerun("second")).toBe(false); // BOS-4356: one automatic re-run per tree
    expect(tr.stale("third")).toBeNull();
    tr.failed("second");
    expect(tr.failure("second")).toBe("stands");
    expect(tr.stale("third")).toBeNull();
    tr.leave("second");
    expect(tr.stale("third")).toBe("ahead_left");
    tr.restack("third");
    expect(tr.baseFor("third")).toEqual({ wait: false, base: "H1" });
  });

  it("while a failed member waits on the member ahead, new tickets are held; its re-run releases them and they skip it", () => {
    const tr = train(5);
    join(tr, ["head", "second"]);
    tr.seated("head");
    prep(tr, "head", "main0", "H1");
    prep(tr, "second", "H1", "S1");
    tr.failed("second");
    expect(tr.failure("second")).toBe("wait");
    tr.join("third", { priority: 1, place: 99 });
    expect(tr.seated("third")).toBe(false);
    tr.passed("head");
    expect(tr.failure("second")).toBe("stands");
    expect(tr.seated("third")).toBe(false); // still failed before the re-run starts
    tr.rerun("second");
    expect(tr.seated("third")).toBe(true); // not held during the re-run...
    expect(tr.baseFor("third")).toEqual({ wait: false, base: "H1" }); // ...and it skips the re-running member
  });

  it("a member already rebuilt past a failed one stays off its commit when it lands ahead and when the re-run starts", () => {
    const tr = train(5);
    join(tr, ["head", "failed", "behind"]);
    tr.seated("head");
    prep(tr, "head", "main0", "H1");
    prep(tr, "failed", "H1", "F1");
    prep(tr, "behind", "F1", "B1");
    tr.failed("failed");
    expect(tr.failure("failed")).toBe("wait");
    expect(tr.stale("behind")).toBe("ahead_changed");
    tr.restack("behind");
    prep(tr, "behind", "H1", "B2");
    tr.passed("behind");
    // Head lands: F is now the head, failed; X is on H1, which is main.
    tr.passed("head");
    tr.landed("head");
    expect(tr.isHead("failed")).toBe(true);
    expect(tr.stale("behind")).toBeNull();
    expect(tr.baseFor("behind")).toEqual({ wait: false, base: null });
    // F's failure now stands; its re-run starts and must not bounce X back onto F1.
    expect(tr.failure("failed")).toBe("stands");
    expect(tr.rerun("failed")).toBe(true);
    expect(tr.stale("behind")).toBeNull();
    expect(tr.baseFor("behind")).toEqual({ wait: false, base: null });
    // Only once F passes does X stack on its commit.
    tr.passed("failed");
    expect(tr.stale("behind")).toBe("ahead_changed");
    tr.restack("behind");
    expect(tr.baseFor("behind")).toEqual({ wait: false, base: "F1" });
  });

  it("if the skipped member passes and lands before the member behind reprepares, the behind member is stale on main_moved", () => {
    const tr = train(5);
    join(tr, ["head", "failed", "behind"]);
    tr.seated("head");
    prep(tr, "head", "main0", "H1");
    prep(tr, "failed", "H1", "F1");
    prep(tr, "behind", "F1", "B1");
    tr.failed("failed");
    tr.restack("behind");
    prep(tr, "behind", "H1", "B2");
    tr.passed("behind");
    tr.passed("head");
    tr.landed("head");
    tr.passed("failed");
    tr.landed("failed");
    expect(tr.isHead("behind")).toBe(true);
    expect(tr.stale("behind")).toBe("main_moved");
  });

  it("a late answer about main after the head lands does not roll main back and restack the new head (BOS-4550)", () => {
    const tr = train(5);
    join(tr, ["head", "behind", "tail"]);
    tr.seated("head");
    tr.prepared("head", { base: "main0", commit: "H1", tree: "tH", onMain: true });
    prep(tr, "behind", "H1", "B1");
    prep(tr, "tail", "B1", "T1");
    tr.passed("head");
    tr.passed("behind");
    tr.landed("head");
    expect(tr.isHead("behind")).toBe(true);
    // A clashing member's land-alone probe fetched main0 just before the landing answered: the answer arrives late.
    tr.onMain("main0");
    expect(tr.stale("behind")).toBeNull();
    expect(tr.stale("tail")).toBeNull();
  });

  it("a prepare on main that fetched the old tip before a skipped head landed is stale on main_moved (BOS-4550)", () => {
    const tr = train(5);
    join(tr, ["head", "failed", "behind"]);
    tr.seated("head");
    tr.prepared("head", { base: "main0", commit: "H1", tree: "tH", onMain: true });
    prep(tr, "failed", "H1", "F1");
    prep(tr, "behind", "F1", "B1");
    tr.failed("failed");
    tr.restack("behind");
    tr.passed("head");
    tr.landed("head");
    expect(tr.baseFor("behind")).toEqual({ wait: false, base: null });
    // The skipped head passes and lands F1 while behind's prepare on main still fetches H1.
    tr.passed("failed");
    tr.landed("failed");
    tr.prepared("behind", { base: "H1", commit: "B2", tree: "tB2", onMain: true });
    expect(tr.stale("behind")).toBe("main_moved");
  });

  it("a priority-0 fix behind a failed head skips its commit and prepares on main (BOS-3983, BOS-4550)", () => {
    const tr = train(5);
    join(tr, ["head", "failed"]);
    tr.seated("head");
    prep(tr, "head", "main0", "H1");
    prep(tr, "failed", "H1", "F1");
    tr.failed("failed");
    tr.passed("head");
    tr.landed("head");
    tr.join("normal", { priority: 1, place: 50 });
    expect(tr.seated("normal")).toBe(false);
    tr.join("fix", { priority: 0, place: 99 });
    expect(tr.seated("fix")).toBe(true);
    expect(tr.seatedIds()).toEqual(["failed", "fix"]);
    expect(tr.baseFor("fix")).toEqual({ wait: false, base: null });
  });

  it("GitHub CI defer and cover skip the failed member together (BOS-4239)", () => {
    const tr = train(5);
    join(tr, ["H", "F", "X"]);
    tr.seated("H");
    tr.prepared("H", { base: "main0", commit: "H1", tree: "tH", onMain: true });
    prep(tr, "F", "H1", "F1");
    prep(tr, "X", "F1", "X1");
    tr.checkStarted("H", "H1");
    tr.failed("F");
    expect(tr.stale("X")).toBe("ahead_changed");
    tr.restack("X");
    prep(tr, "X", "H1", "X2");
    expect(tr.ciPlan("H")).toEqual({ kind: "defer", to: "X" });
    tr.ciState("X", "X2", "passed");
    expect(tr.ciCoveredBy("H")).toEqual({ ticketId: "X", commit: "X2" });
    expect(tr.ciCleared("H")).toBe(true);
    expect(tr.ciCoveredBy("F")).toBeNull(); // X isn't built on F's commit
    expect(tr.place("X")).toEqual({ place: 3, ahead: ["H"] });
  });
});

// BOS-4550 against the earlier train rules (BOS-3955 review rule): one test per rule, ordering and slot rules at 1, 3 and 5.
describe("merge train: the failed-member hold against earlier rules (BOS-4550, BOS-3955)", () => {
  const ids = ["a", "b", "c", "d", "e"];

  for (const seats of [1, 3, 5]) {
    // BOS-1366 / BOS-1504: seats = check slots, order by tier then place; base is the member ahead unless it is skipped.
    it(`at ${seats} seat${seats > 1 ? "s" : ""}: order is by place and a failed member waiting ahead is skipped as a base`, () => {
      const tr = train(seats);
      ids.forEach((id, i) => tr.join(id, { priority: 1, place: (i + 1) * 10 }));
      expect(tr.seated("a")).toBe(true);
      expect(tr.seatedIds()).toEqual(ids.slice(0, seats));
      expect(tr.queue()).toEqual(ids.slice(seats));
      let base = "main0";
      tr.seatedIds().forEach((id) => {
        prep(tr, id, base, `${id}1`);
        base = `${id}1`;
      });
      if (seats > 1) {
        const failed = tr.seatedIds()[1]!;
        tr.failed(failed);
        expect(tr.failure(failed)).toBe("wait");
        tr.join("z", { priority: 1, place: 1 });
        expect(tr.seated("z")).toBe(false);
        expect(tr.queue()[0]).toBe("z");
        if (seats > 2) {
          const behind = tr.seatedIds()[2]!;
          expect(tr.stale(behind)).toBe("ahead_changed");
          expect(tr.baseFor(behind)).toEqual({ wait: false, base: tr.list()[0]!.commit });
        }
      }
    });

    // BOS-3859 / BOS-3940 / BOS-4013: the unproven cap and its spare-slot lift still apply, but spare slots don't beat the hold.
    it(`at ${seats} seat${seats > 1 ? "s" : ""}: cap and spare slots still work and spare slots seat nobody behind a failed member`, () => {
      const spare = { v: seats * 2 };
      const tr = new MergeTrain({ seats: () => seats, now: () => 0, spare: () => spare.v });
      tr.join("head", { priority: 1, place: 1 });
      expect(tr.seated("head")).toBe(true);
      prep(tr, "head", "main0", "H1");
      if (seats === 1) {
        tr.join("next", { priority: 1, place: 2 });
        expect(tr.seated("next")).toBe(false);
        tr.landed("head");
        expect(tr.seated("next")).toBe(true);
        expect(tr.baseFor("next")).toEqual({ wait: false, base: null });
        return;
      }
      tr.join("second", { priority: 1, place: 2 });
      expect(tr.seated("second")).toBe(true);
      prep(tr, "second", "H1", "S1");
      tr.failed("second");
      expect(tr.failure("second")).toBe("wait");
      tr.join("third", { priority: 1, place: 3 });
      expect(tr.seated("third")).toBe(false);
      tr.rerun("second");
      expect(tr.seated("third")).toBe(true);
      expect(tr.baseFor("third")).toEqual({ wait: false, base: "H1" });
    });

    // BOS-4015: a seat whose own check passed needs no check slot, so it doesn't fill the train.
    it(`at ${seats} seat${seats > 1 ? "s" : ""}: passed seats waiting on GitHub need no slot and still admit one more`, () => {
      const spare = { v: 1_000 };
      const tr = new MergeTrain({ seats: () => seats, now: () => 0, spare: () => spare.v, unprovenCap: () => seats });
      let base = "main0";
      for (let i = 0; i < seats; i++) {
        const id = `m${i}`;
        tr.join(id, { priority: 1, place: i + 1 });
        expect(tr.seated(id)).toBe(true);
        tr.prepared(id, { base, commit: `${id}1`, tree: `t-${id}`, onMain: i === 0 });
        base = `${id}1`;
        tr.passed(id);
        tr.ciState(id, `${id}1`, "pending");
      }
      tr.join("x", { priority: 1, place: 100 });
      expect(tr.seated("x")).toBe(true);
      expect(tr.place("x")).toEqual({ place: seats + 1, ahead: Array.from({ length: seats }, (_, i) => `m${i}`) });
    });

    // BOS-1515: the empty-seat clock stays quiet while the failed-member hold keeps a waiting ticket out of a free seat.
    it(`at ${seats} seat${seats > 1 ? "s" : ""}: a hold on a failed member is not an empty-seat stall`, () => {
      const clock = { t: 1_000 };
      const spare = { v: seats * 2 };
      const tr = new MergeTrain({ seats: () => seats, now: () => clock.t, spare: () => spare.v, unprovenCap: () => seats });
      tr.join("head", { priority: 1, place: 1 });
      tr.seated("head");
      prep(tr, "head", "main0", "H1");
      tr.join("second", { priority: 1, place: 2 });
      tr.seated("second");
      if (seats > 1) {
        prep(tr, "second", "H1", "S1");
        tr.failed("second");
        tr.join("third", { priority: 1, place: 3 });
        expect(tr.seated("third")).toBe(false);
        clock.t = 2_000;
        expect(tr.facts().emptySeatSince).toBeNull();
        tr.passed("head");
        tr.rerun("second");
        expect(tr.seated("third")).toBe(true);
      }
      expect(tr.facts().emptySeatSince).toBeNull();
    });
  }

  // BOS-3983: the fix-first hold still displaces and later re-seats members; a bypassed failed member is cleared on re-seating.
  it("a fix-first hold still ends the hold on landing and re-seats the displaced members in order (BOS-3983)", () => {
    const tr = train(5);
    tr.join("a", { priority: 1, place: 1 });
    tr.join("b", { priority: 1, place: 2 });
    tr.seated("a");
    prep(tr, "a", "main0", "A1");
    prep(tr, "b", "A1", "B1");
    tr.failed("b");
    tr.join("fix", { priority: 0, place: 3, fixesMain: true });
    expect(tr.seatedIds()).toEqual(["fix"]);
    expect(tr.queue()).toEqual(["a", "b"]);
    tr.landed("fix");
    tr.movedBackSeen("a");
    tr.movedBackSeen("b");
    expect(tr.seated("a")).toBe(true);
    expect(tr.seatedIds()).toEqual(["a", "b"]);
    expect(tr.facts().seated).toEqual(["a", "b"]);
  });

  // BOS-1604: restacks off a failed base count normally toward the cap and thrash alarm; starting a re-run doesn't bounce them.
  it("restacks off a failed base count toward the cap and thrash, and the re-run doesn't bounce them (BOS-1604)", () => {
    const clock = { t: 0 };
    const tr = train(5, clock);
    tr.join("head", { priority: 1, place: 1 });
    tr.join("failed", { priority: 1, place: 2 });
    tr.join("behind", { priority: 1, place: 3 });
    tr.seated("head");
    prep(tr, "head", "main0", "H1");
    prep(tr, "failed", "H1", "F1");
    prep(tr, "behind", "F1", "B1");
    tr.failed("failed");
    clock.t = 120_000;
    expect(tr.restack("behind")).toBe(true);
    prep(tr, "behind", "H1", "B2");
    expect(tr.list().find((m) => m.ticketId === "behind")).toMatchObject({ restacks: 1 });
    tr.passed("head");
    expect(tr.rerun("failed")).toBe(true);
    expect(tr.stale("behind")).toBeNull();
    expect(tr.facts().thrashSince).toBeNull();
    let stopped = false;
    for (let i = 0; i < TRAIN_RESTACK_CAP + 5; i++) {
      prep(tr, "behind", "H1", `B${i + 3}`);
      if (!tr.restack("behind")) {
        stopped = true;
        break;
      }
    }
    expect(stopped).toBe(true);
    expect(tr.facts().thrashSince).not.toBeNull();
  });

  // BOS-1289: failed/bypassed are memory only. A rebuilt train has no memory of the hold and seats by its seed order and cap.
  it("a server restart partway through the hold: the rebuilt train has no failed state and seats by seed order and cap", () => {
    const spare = { v: 3 };
    const before = new MergeTrain({ seats: () => 5, now: () => 0, spare: () => spare.v });
    before.join("head", { priority: 1, place: 0 });
    before.join("second", { priority: 1, place: 1 });
    before.seated("head");
    prep(before, "head", "main0", "H1");
    prep(before, "second", "H1", "S1");
    before.failed("second");
    before.join("third", { priority: 1, place: 2 });
    expect(before.seated("third")).toBe(false);

    const rebuilt = new MergeTrain({ seats: () => 5, now: () => 0, spare: () => spare.v });
    rebuilt.seedOrder(["head"]); // only head's merge job is still live; second's failed job is finished
    rebuilt.join("third", { priority: 1, place: 2 });
    expect(rebuilt.seated("third")).toBe(false); // waits for the seed
    rebuilt.join("head", { priority: 1, place: 0 });
    expect(rebuilt.seated("head")).toBe(true);
    expect(rebuilt.seated("third")).toBe(true); // no memory of second's failure: normal cap/spare applies
    expect(rebuilt.baseFor("third")).toEqual({ wait: true }); // waits for head's commit, no failed commit skipped
    prep(rebuilt, "head", "main0", "H1");
    expect(rebuilt.baseFor("third")).toEqual({ wait: false, base: "H1" });
  });
});
