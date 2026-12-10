// BOS-2957: the merge-train registry, the module-level map of one train per project that serverMerge, the check queue and the
// stall sweep read. In-memory only (cleared by a restart), so every test starts from resetTrains().
import { beforeEach, describe, expect, it } from "vitest";
import {
  frontWaiting,
  mainGen,
  mainMoved,
  resetTrains,
  retierWaiting,
  setTrainLaneAge,
  trainFacts,
  trainFor,
  trainProjects,
  trainView,
} from "../src/services/merge-train.js";

const P = "project-1";
const Q = "project-2";

beforeEach(() => resetTrains());

describe("trainView: what the check queue reads from a project's train", () => {
  it("is null until this server has a train for the project", () => {
    expect(trainView(P)).toBeNull();
  });

  it("reports the seated tickets, the waiting tickets, and holds back only a waiting one's merge job", () => {
    const { train } = trainFor(P, 1);
    train.join("a", { priority: 1, place: 1 });
    train.join("b", { priority: 1, place: 2 });
    train.seated("a");

    const view = trainView(P)!;
    expect(view.seated).toEqual(["a"]);
    expect(view.waiting).toEqual(["b"]);
    expect(view.withheld("a")).toBe(false); // seated: its job may check
    expect(view.withheld("b")).toBe(true); // waiting for a seat: a check now would be wasted
    expect(view.withheld("elsewhere")).toBe(false); // not part of this train
  });
});

describe("trainFacts: the state server_status and the stall alarm read", () => {
  it("is null until this server has a train for the project", () => {
    expect(trainFacts(P)).toBeNull();
  });

  it("reports the seats, who is seated and waiting, and no landing yet", () => {
    const { train } = trainFor(P, 2);
    train.join("a", { priority: 1, place: 1 });

    expect(trainFacts(P)).toMatchObject({
      seats: 2,
      seated: [],
      waiting: ["a"],
      lastLandingAt: null,
      seeding: false,
      thrashSince: null,
    });
  });

  it("counts an empty seat only while a ticket could take it, and not during the restart seed wait", () => {
    const { train } = trainFor(P, 2);
    train.join("a", { priority: 1, place: 1 });
    expect(typeof trainFacts(P)!.emptySeatSince).toBe("number");

    // After a restart the empty seat is expected while the old tickets re-join, so it is not a stall.
    train.seedOrder(["a"], 60_000);
    const facts = trainFacts(P)!;
    expect(facts.seeding).toBe(true);
    expect(facts.emptySeatSince).toBeNull();
  });
});

describe("trainProjects: the projects the stall sweep walks", () => {
  it("is empty after a restart clears the trains", () => {
    expect(trainProjects()).toEqual([]);
  });

  it("lists each project once, however often its train is asked for", () => {
    trainFor(P, 1);
    trainFor(Q, 1);
    trainFor(P, 2); // the same train, with new seats
    expect(trainProjects()).toEqual([P, Q]);
  });
});

describe("retierWaiting: raising a waiting ticket's tier", () => {
  it("is false when this server has no train for the project", () => {
    expect(retierWaiting(P, "a", 0)).toBe(false);
  });

  it("is false for a ticket that is not waiting for a seat", () => {
    const { train } = trainFor(P, 1);
    train.join("a", { priority: 1, place: 1 });
    train.join("b", { priority: 1, place: 2 });
    train.seated("a");

    expect(retierWaiting(P, "unknown", 0)).toBe(false);
    expect(retierWaiting(P, "a", 0)).toBe(false); // seated: members are never pushed out
  });

  it("moves a waiting ticket up when its priority rises, and refuses anything else", () => {
    const { train } = trainFor(P, 1);
    train.join("a", { priority: 1, place: 1 });
    train.join("b", { priority: 1, place: 2 });
    expect(trainView(P)!.waiting).toEqual(["a", "b"]);

    expect(retierWaiting(P, "b", 0)).toBe(true);
    expect(trainView(P)!.waiting).toEqual(["b", "a"]);

    expect(retierWaiting(P, "b", 0)).toBe(false); // already that high
    expect(retierWaiting(P, "a", 2)).toBe(false); // only a lower tier number moves it up
  });
});

// BOS-3879: an urgent ticket is already tier 0, so retierWaiting(0) had nothing to change and prioritise_merge said "nothing to
// move" (BOS-3859, BOS-3873). frontWaiting makes it the very next ticket seated, at any tier.
describe("frontWaiting: moving a waiting ticket to the front of the line", () => {
  it("is false when no train on this server has the ticket waiting", () => {
    expect(frontWaiting("a")).toBe(false);
    const { train } = trainFor(P, 1);
    train.join("a", { priority: 1, place: 1 });
    train.join("b", { priority: 1, place: 2 });
    train.seated("a");
    expect(frontWaiting("a")).toBe(false); // seated: a member is never pushed out
    expect(frontWaiting("unknown")).toBe(false);
  });

  it("puts an urgent ticket (already tier 0) that waits behind an older tier-0 one next in line", () => {
    // A full line: the two seats are taken, so the two waiters below are not admitted (the unproven cap is lifted as in the
    // check-queue tests, so both seats can be filled).
    const { train } = trainFor(P, 2, undefined, 20);
    train.join("seat1", { priority: 1, place: 1 });
    train.join("seat2", { priority: 1, place: 2 });
    // BOS-3859: the urgent ticket waited behind an older ticket that was also tier 0 (a fix, or another urgent one).
    train.join("fix", { priority: 0, place: 3 });
    train.join("urgent", { priority: 0, place: 4 });
    expect(train.seated("seat1")).toBe(true);
    expect(train.seated("seat2")).toBe(true);
    // Both waiters are tier 0, so the tier-only raise changes nothing and the urgent one stays behind the older fix.
    expect(trainView(P)!.waiting).toEqual(["fix", "urgent"]);
    expect(retierWaiting(P, "urgent", 0)).toBe(false);

    expect(frontWaiting("urgent")).toBe(true);
    expect(trainView(P)!.waiting).toEqual(["urgent", "fix"]);
    // A second move leaves it alone: it is already first.
    expect(frontWaiting("urgent")).toBe(false);
  });

  it("finds the ticket in whichever project's train it waits in", () => {
    trainFor(P, 1);
    const { train } = trainFor(Q, 1);
    train.join("x", { priority: 1, place: 1 });
    train.join("y", { priority: 1, place: 2 });
    expect(frontWaiting("y")).toBe(true);
    expect(trainView(Q)!.waiting).toEqual(["y", "x"]);
  });
});

describe("mainGen: how often main moved for a project", () => {
  it("starts at zero per project and counts mainMoved, until a restart clears it", () => {
    expect(mainGen(P)).toBe(0);
    mainMoved(P);
    mainMoved(P);
    expect(mainGen(P)).toBe(2);
    expect(mainGen(Q)).toBe(0); // the counts are per project

    resetTrains();
    expect(mainGen(P)).toBe(0);
  });
});

describe("setTrainLaneAge: how long a background wait keeps its lane", () => {
  it("ages a background-lane wait into the ordinary tier after the age, by its earlier place", () => {
    const { train } = trainFor(P, 1);
    const now = Date.now();
    train.join("bg", { priority: 2, place: now - 600_000 }); // waiting ten minutes in the background lane
    train.join("norm", { priority: 1, place: now - 1_000 }); // an ordinary wait, a second old
    expect(trainView(P)!.waiting).toEqual(["norm", "bg"]); // fresh, the background ticket stays behind

    setTrainLaneAge(60_000);
    expect(trainView(P)!.waiting).toEqual(["bg", "norm"]); // aged past an hour: it ranks ordinary, and its place is earlier
  });

  it("never ages anything when the age is zero or negative", () => {
    const { train } = trainFor(P, 1);
    const now = Date.now();
    train.join("bg", { priority: 2, place: now - 600_000 });
    train.join("norm", { priority: 1, place: now - 1_000 });

    setTrainLaneAge(-60_000);
    expect(trainView(P)!.waiting).toEqual(["norm", "bg"]);
    setTrainLaneAge(0);
    expect(trainView(P)!.waiting).toEqual(["norm", "bg"]);
  });

  it("is cleared by a restart, so a new server ages nothing until the setting is read again", () => {
    setTrainLaneAge(60_000);
    resetTrains();

    const { train } = trainFor(P, 1);
    const now = Date.now();
    train.join("bg", { priority: 2, place: now - 600_000 });
    train.join("norm", { priority: 1, place: now - 1_000 });
    expect(trainView(P)!.waiting).toEqual(["norm", "bg"]);
  });
});
