// Row 70a (BOS-2958): direct tests for two small server predicates used by the sweeps.
//  - `nothingRunningHolds` is the "nothing is running" alert's condition (BOS-2358): no non-chat work run while at
//    least one Ready or In-progress ticket of an unpaused agent waits.
//  - `workerPolicy` reads a check worker's stored split (BOS-1602) the way the queue does: the owner's `takes` and
//    `mergeKept` fields, normalised so a junk row can never starve a machine.
// Both are pure; no database, network or clock is involved.
import { describe, expect, it } from "vitest";
import { nothingRunningHolds, type NothingRunningFacts, type WaitingTicket } from "../src/services/idle-slots-alert.js";
import { MAX_CHECK_SLOTS } from "../src/services/check-queue.js";
import { workerPolicy } from "../src/services/check-workers.js";

const waiter = (over: Partial<WaitingTicket> = {}): WaitingTicket => ({
  id: "ticket-1",
  number: 12,
  title: "Do the thing",
  agent: "Ivy",
  agentId: "agent-1",
  why: "no wake queued and nothing booked: not started",
  ...over,
});
const facts = (workRuns: number, waiting: WaitingTicket[]): NothingRunningFacts => ({ workRuns, waiting });

describe("nothingRunningHolds: no work run while a ticket waits (BOS-2358)", () => {
  it("holds when nothing is running and one ticket waits", () => {
    expect(nothingRunningHolds(facts(0, [waiter()]))).toBe(true);
  });

  it("still holds with several tickets waiting", () => {
    expect(nothingRunningHolds(facts(0, [waiter(), waiter({ id: "ticket-2", number: 13, agent: "Jo" })]))).toBe(true);
  });

  it("does not hold while a work run is live, however many tickets wait", () => {
    expect(nothingRunningHolds(facts(1, [waiter()]))).toBe(false);
    expect(nothingRunningHolds(facts(3, [waiter(), waiter({ id: "ticket-2" })]))).toBe(false);
  });

  it("does not hold with no ticket waiting, even when nothing is running", () => {
    expect(nothingRunningHolds(facts(0, []))).toBe(false);
  });

  it("does not hold when work is running and nothing waits", () => {
    expect(nothingRunningHolds(facts(2, []))).toBe(false);
  });
});

describe("workerPolicy: a worker's stored split as the queue reads it (BOS-1602)", () => {
  it("passes a both-kinds worker's kept slot count through", () => {
    expect(workerPolicy({ takes: "both", mergeKept: 2 })).toEqual({ takes: "both", mergeKept: 2 });
    expect(workerPolicy({ takes: "both", mergeKept: 0 })).toEqual({ takes: "both", mergeKept: 0 });
  });

  it("drops kept slots on a merges-only worker: every slot already takes merges", () => {
    expect(workerPolicy({ takes: "merge", mergeKept: 3 })).toEqual({ takes: "merge", mergeKept: 0 });
  });

  it("drops kept slots on a checks-only worker: it never runs a merge", () => {
    expect(workerPolicy({ takes: "checks", mergeKept: 5 })).toEqual({ takes: "checks", mergeKept: 0 });
  });

  it("caps kept slots at the most slots a machine may have", () => {
    expect(workerPolicy({ takes: "both", mergeKept: MAX_CHECK_SLOTS })).toEqual({ takes: "both", mergeKept: MAX_CHECK_SLOTS });
    expect(workerPolicy({ takes: "both", mergeKept: MAX_CHECK_SLOTS + 5 })).toEqual({ takes: "both", mergeKept: MAX_CHECK_SLOTS });
  });

  it("reads a negative or fractional kept count as none", () => {
    for (const mergeKept of [-1, -3, 2.5, Number.NaN]) {
      expect(workerPolicy({ takes: "both", mergeKept })).toEqual({ takes: "both", mergeKept: 0 });
    }
  });

  it("reads an unknown takes value as both, keeping a valid kept count", () => {
    // A stored text value from an older or hand-edited row: the normaliser falls back to both, and the kept
    // count still applies (it is clamped like any other).
    expect(workerPolicy({ takes: "sometimes" as never, mergeKept: 3 })).toEqual({ takes: "both", mergeKept: 3 });
  });

  it("reads an unknown takes value with junk kept slots as the default policy", () => {
    expect(workerPolicy({ takes: "sometimes" as never, mergeKept: 0 })).toEqual({ takes: "both", mergeKept: 0 });
    expect(workerPolicy({ takes: "sometimes" as never, mergeKept: -2 })).toEqual({ takes: "both", mergeKept: 0 });
  });
});
