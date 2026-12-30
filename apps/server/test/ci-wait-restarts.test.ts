// BOS-3945: unit tests for reading a seat's GitHub CI restarts from the merge records.
// Pure: made-up rows and a fixed clock; no database, no server.
import { describe, expect, it } from "vitest";
import { ciOutcomeText, ciWaitRestarts, restartReasonOf, type MergeLineRow } from "../src/services/ci-wait-restarts.js";

const at = (min: number) => new Date(Date.UTC(2026, 11, 7, 12, 0) + min * 60_000);
const row = (ticketId: string | null, min: number, detail: Record<string, unknown>): MergeLineRow => ({ ticketId, at: at(min), detail });
const minutes = (specs: Array<[string | null, number, Record<string, unknown>]>) => specs.map(([id, min, d]) => row(id, min, d));
const same = (got: Array<{ at: Date; reason: string }>) => got.map((r) => ({ at: r.at.toISOString(), reason: r.reason }));

describe("ciWaitRestarts (BOS-3945)", () => {
  it("a seat that never restarted has no restarts, and its wait began at the approval", () => {
    const rows = minutes([
      ["t1", 0, { event: "approved", by: "Kit" }],
      ["t1", 3, { event: "attempt", by: "Kit" }],
      ["t1", 5, { event: "ci_wait_started", commit: "a".repeat(40) }],
    ]);
    const got = ciWaitRestarts(rows, "t1", at(5));
    expect(got.restarts).toEqual([]);
    expect(got.since?.toISOString()).toBe(at(0).toISOString());
  });

  it("one restart shows when the current run began and the recorded cause", () => {
    const rows = minutes([
      ["t1", 0, { event: "approved", by: "Kit" }],
      ["t1", 5, { event: "ci_wait_started", commit: "a".repeat(40) }],
      ["t1", 20, { event: "ci_wait_ended", commit: "a".repeat(40), outcome: "stopped", waitedMs: 15 * 60_000 }],
      ["t1", 21, { event: "restacked", why: "ahead_changed", restacks: 1 }],
      ["t1", 22, { event: "ci_wait_started", commit: "b".repeat(40) }],
    ]);
    const got = ciWaitRestarts(rows, "t1", at(22));
    expect(same(got.restarts)).toEqual([{ at: at(22).toISOString(), reason: "the ticket ahead changed" }]);
  });

  it("three restarts keep each time and reason, oldest first, so the newest can be shown and two rolled up", () => {
    const rows = minutes([
      ["t1", 0, { event: "approved", by: "Kit" }],
      ["t1", 5, { event: "ci_wait_started", commit: "a".repeat(40) }],
      // Run 1 failed on GitHub with nothing else recorded.
      ["t1", 12, { event: "ci_wait_ended", commit: "a".repeat(40), outcome: "failed", waitedMs: 7 * 60_000 }],
      ["t1", 15, { event: "ci_wait_started", commit: "b".repeat(40) }],
      // Run 2 ended because the ticket ahead left the merge queue.
      ["t1", 23, { event: "restacked", why: "ahead_left", restacks: 2 }],
      ["t1", 25, { event: "ci_wait_started", commit: "c".repeat(40) }],
      // The server restarted between run 3 and run 4 (a company takeover row, no ticket).
      [null, 33, { event: "takeover", by: "restart", commit: "d".repeat(40) }],
      ["t1", 35, { event: "ci_wait_started", commit: "e".repeat(40) }],
    ]);
    const got = ciWaitRestarts(rows, "t1", at(35));
    expect(same(got.restarts)).toEqual([
      { at: at(15).toISOString(), reason: "its GitHub run failed" },
      { at: at(25).toISOString(), reason: "the ticket ahead left the merge queue" },
      { at: at(35).toISOString(), reason: "the server restarted" },
    ]);
  });

  it("a cause that was not recorded reads 'reason not recorded', never a guess", () => {
    const rows = minutes([
      ["t1", 0, { event: "approved", by: "Kit" }],
      ["t1", 5, { event: "ci_wait_started", commit: "a".repeat(40) }],
      ["t1", 15, { event: "ci_wait_started", commit: "b".repeat(40) }],
    ]);
    const got = ciWaitRestarts(rows, "t1", at(15));
    expect(same(got.restarts)).toEqual([{ at: at(15).toISOString(), reason: "reason not recorded" }]);
  });

  it("ignores a run from before the ticket was approved again (a new seat is not a restart)", () => {
    const rows = minutes([
      ["t1", 0, { event: "approved", by: "Kit" }],
      ["t1", 5, { event: "ci_wait_started", commit: "a".repeat(40) }],
      ["t1", 10, { event: "left", to: "in_progress" }],
      ["t1", 50, { event: "approved", by: "Kit" }],
      ["t1", 55, { event: "ci_wait_started", commit: "b".repeat(40) }],
    ]);
    const got = ciWaitRestarts(rows, "t1", at(55));
    expect(got.restarts).toEqual([]);
    expect(got.since?.toISOString()).toBe(at(50).toISOString());
  });

  it("takes the newest recorded cause between the two runs", () => {
    const rows = minutes([
      ["t1", 0, { event: "approved", by: "Kit" }],
      ["t1", 5, { event: "ci_wait_started", commit: "a".repeat(40) }],
      ["t1", 10, { event: "restacked", why: "ahead_changed", restacks: 1 }],
      ["t1", 11, { event: "rebuilt", rebuilds: 1 }],
      ["t1", 12, { event: "ci_wait_started", commit: "b".repeat(40) }],
    ]);
    expect(same(ciWaitRestarts(rows, "t1", at(12)).restarts)).toEqual([{ at: at(12).toISOString(), reason: "main moved and the merge copy was rebuilt" }]);
  });

  it("reads a seat's rows apart from another ticket's", () => {
    const rows = minutes([
      ["t1", 0, { event: "approved", by: "Kit" }],
      ["t1", 5, { event: "ci_wait_started", commit: "a".repeat(40) }],
      ["t2", 6, { event: "ci_wait_started", commit: "z".repeat(40) }],
      ["t1", 8, { event: "rebuilt", rebuilds: 1 }],
      ["t1", 9, { event: "ci_wait_started", commit: "b".repeat(40) }],
    ]);
    expect(ciWaitRestarts(rows, "t2", at(6)).restarts).toEqual([]);
    expect(ciWaitRestarts(rows, "t1", at(9)).restarts).toHaveLength(1);
  });
});

describe("restart reasons (BOS-3945)", () => {
  it("maps each recorded event to plain words, and says nothing for an event with no cause", () => {
    expect(restartReasonOf(row("t1", 0, { event: "restacked", why: "main_moved" }))).toBe("main moved outside the merge queue");
    expect(restartReasonOf(row("t1", 0, { event: "attempt_failed", reason: "restart" }))).toBe("the runner restarted or went away under the merge");
    expect(restartReasonOf(row("t1", 0, { event: "attempt_failed", reason: "made_up" }))).toBe("the merge attempt failed (made_up)");
    expect(restartReasonOf(row("t1", 0, { event: "ci_wait_ended", outcome: "timeout" }))).toBe("its GitHub run timed out");
    expect(restartReasonOf(row("t1", 0, { event: "ci_wait_ended", outcome: "something_new" }))).toBe("its GitHub run ended (something_new)");
    expect(restartReasonOf(row("t1", 0, { event: "check_started" }))).toBeNull();
  });

  it("the CI outcome words keep unknown outcomes as recorded, never invented", () => {
    expect(ciOutcomeText("failed")).toBe("its GitHub run failed");
    expect(ciOutcomeText("stopped")).toBe("its GitHub run was stopped, so the merge was rebuilt");
    expect(ciOutcomeText("odd")).toBe("its GitHub run ended (odd)");
  });
});
