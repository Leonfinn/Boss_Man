import { describe, expect, it } from "vitest";
import { blockGroupKey, type BlockWaitInput } from "../src/blocked-groups.js";

// BOS-3175: the group key and words for a really-blocked ticket, first match wins.
const NOW = Date.parse("2026-11-30T10:00:00Z");
const ref = (n: number | null | undefined) => (n ? `BOS-${n}` : null);
const blocked = (over: Partial<BlockWaitInput> = {}): BlockWaitInput => ({ systemState: "blocked", blockedBy: [], ...over });
type By = NonNullable<BlockWaitInput["blockedBy"]>[number];
const by = (over: Partial<By> = {}): By => ({ ticketId: null, ticketNumber: null, ticketState: null, engagementId: null, decisionId: null, ...over });
const ticket = (n: number, state: string | null = "review", id = `t${n}`): By => by({ ticketId: id, ticketNumber: n, ticketState: state });

describe("blockGroupKey", () => {
  it("returns the group key and words for an open ticket", () => {
    expect(blockGroupKey(blocked({ blockedBy: [ticket(2890)] }), NOW, ref)).toEqual({
      kind: "ticket",
      key: "ticket:t2890",
      what: "BOS-2890 (in review)",
    });
  });

  it("names the lowest-numbered ticket when several are listed, whatever the order", () => {
    expect(blockGroupKey(blocked({ blockedBy: [ticket(3000), ticket(2000, "in_progress"), ticket(2500)] }), NOW, ref)).toEqual({
      kind: "ticket",
      key: "ticket:t2000",
      what: "BOS-2000 (in progress)",
    });
  });

  it("falls back to 'another task' when ref knows no number, and leaves out a state it has no words for", () => {
    expect(blockGroupKey(blocked({ blockedBy: [by({ ticketId: "t1" })] }), NOW, ref)).toEqual({
      kind: "ticket",
      key: "ticket:t1",
      what: "another task",
    });
    expect(blockGroupKey(blocked({ blockedBy: [by({ ticketId: "t2", ticketNumber: 7, ticketState: "parked" })] }), NOW, ref)).toEqual({
      kind: "ticket",
      key: "ticket:t2",
      what: "BOS-7",
    });
    expect(blockGroupKey(blocked({ blockedBy: [by({ ticketId: "t3", ticketNumber: 8, ticketState: null })] }), NOW, ref)).toEqual({
      kind: "ticket",
      key: "ticket:t3",
      what: "BOS-8",
    });
  });

  it("uses the friendly words for each known ticket state", () => {
    expect(blockGroupKey(blocked({ blockedBy: [ticket(5, "backlog")] }), NOW, ref).what).toBe("BOS-5 (not started)");
    expect(blockGroupKey(blocked({ blockedBy: [ticket(5, "ready")] }), NOW, ref).what).toBe("BOS-5 (ready)");
    expect(blockGroupKey(blocked({ blockedBy: [ticket(5, "in_progress")] }), NOW, ref).what).toBe("BOS-5 (in progress)");
    expect(blockGroupKey(blocked({ blockedBy: [ticket(5, "review")] }), NOW, ref).what).toBe("BOS-5 (in review)");
    expect(blockGroupKey(blocked({ blockedBy: [ticket(5, "blocked")] }), NOW, ref).what).toBe("BOS-5 (blocked)");
    expect(blockGroupKey(blocked({ blockedBy: [ticket(5, "watching")] }), NOW, ref).what).toBe("BOS-5 (merged, watching)");
    expect(blockGroupKey(blocked({ blockedBy: [ticket(5, "done")] }), NOW, ref).what).toBe("BOS-5 (done)");
  });

  // BOS-3636: the label names the Board lane the blocker's card is in, not its stored state.
  it("BOS-3636: a blocker approved and held says 'approved, waiting to merge', never 'in review'", () => {
    const heldApproved = by({ ticketId: "t3246", ticketNumber: 3246, ticketState: "review", ticketReviewStage: "held", ticketWaitingOnOwner: false });
    expect(blockGroupKey(blocked({ blockedBy: [heldApproved] }), NOW, ref).what).toBe("BOS-3246 (approved, waiting to merge)");
    const merging = by({ ticketId: "t1", ticketNumber: 1, ticketState: "review", ticketReviewStage: "merging" });
    expect(blockGroupKey(blocked({ blockedBy: [merging] }), NOW, ref).what).toBe("BOS-1 (approved, waiting to merge)");
  });

  it("BOS-3636: an awaiting-review blocker keeps 'in review'; a being-checked blocker says 'being checked'", () => {
    const awaiting = by({ ticketId: "t2", ticketNumber: 2, ticketState: "review", ticketReviewStage: "awaiting_review" });
    expect(blockGroupKey(blocked({ blockedBy: [awaiting] }), NOW, ref).what).toBe("BOS-2 (in review)");
    const checking = by({ ticketId: "t3", ticketNumber: 3, ticketState: "review", ticketReviewStage: "checking" });
    expect(blockGroupKey(blocked({ blockedBy: [checking] }), NOW, ref).what).toBe("BOS-3 (being checked)");
  });

  it("BOS-3636: a blocker waiting for the owner says so, not 'in review'", () => {
    const onOwner = by({ ticketId: "t4", ticketNumber: 4, ticketState: "review", ticketReviewStage: null, ticketWaitingOnOwner: true });
    expect(blockGroupKey(blocked({ blockedBy: [onOwner] }), NOW, ref).what).toBe("BOS-4 (waiting for you)");
  });

  it("waits on an answer on a card when a decision is listed", () => {
    expect(blockGroupKey(blocked({ blockedBy: [by({ decisionId: "d1" })] }), NOW, ref)).toEqual({
      kind: "decision",
      key: "decision",
      what: "an answer on a card",
    });
  });

  it("waits on another company's engagement", () => {
    expect(blockGroupKey(blocked({ blockedBy: [by({ engagementId: "e1" })] }), NOW, ref)).toEqual({
      kind: "engagement",
      key: "engagement",
      what: "another company's engagement",
    });
  });

  it("waits for a named event, with words for each known trigger", () => {
    expect(blockGroupKey(blocked({ watchTrigger: "runner_update" }), NOW, ref)).toEqual({
      kind: "event",
      key: "event:runner_update",
      what: "the next runner update",
    });
    expect(blockGroupKey(blocked({ watchTrigger: "gate_ci_failed" }), NOW, ref).what).toBe("the next merge check failure");
    expect(blockGroupKey(blocked({ watchTrigger: "github_main_failed" }), NOW, ref).what).toBe("the next GitHub failure on main");
    expect(blockGroupKey(blocked({ watchTrigger: "host_script_live" }), NOW, ref).what).toBe("the next host script going live");
    expect(blockGroupKey(blocked({ watchTrigger: "server_update" }), NOW, ref).what).toBe("the next server update");
  });

  it("falls back to 'an event' for a trigger it has no words for", () => {
    expect(blockGroupKey(blocked({ watchTrigger: "new_trigger" }), NOW, ref)).toEqual({
      kind: "event",
      key: "event:new_trigger",
      what: "an event",
    });
  });

  it("waits until a date that is still ahead", () => {
    expect(blockGroupKey(blocked({ blockedUntil: "2026-12-01T00:00:00Z" }), NOW, ref)).toEqual({
      kind: "date",
      key: "date:1 Dec",
      what: "1 Dec",
    });
  });

  it("treats a date at or behind now as nothing named", () => {
    expect(blockGroupKey(blocked({ blockedUntil: "2026-11-30T10:00:00Z" }), NOW, ref)).toEqual({
      kind: "nothing",
      key: "nothing",
      what: "",
    });
    expect(blockGroupKey(blocked({ blockedUntil: "2026-11-29T00:00:00Z" }), NOW, ref)).toEqual({
      kind: "nothing",
      key: "nothing",
      what: "",
    });
  });

  it("records no blocker when there is no wait at all", () => {
    expect(blockGroupKey(blocked(), NOW, ref)).toEqual({ kind: "nothing", key: "nothing", what: "" });
  });

  it("first match wins: ticket, then card, then engagement, then event, then date", () => {
    const card = by({ decisionId: "d1" });
    const engagement = by({ engagementId: "e1" });
    const ahead = "2026-12-01T00:00:00Z";

    expect(blockGroupKey(blocked({ blockedBy: [card, ticket(9)], watchTrigger: "runner_update", blockedUntil: ahead }), NOW, ref).kind).toBe("ticket");
    expect(blockGroupKey(blocked({ blockedBy: [card], watchTrigger: "runner_update", blockedUntil: ahead }), NOW, ref).kind).toBe("decision");
    expect(blockGroupKey(blocked({ blockedBy: [engagement], watchTrigger: "runner_update", blockedUntil: ahead }), NOW, ref).kind).toBe("engagement");
    expect(blockGroupKey(blocked({ watchTrigger: "runner_update", blockedUntil: ahead }), NOW, ref).kind).toBe("event");
    expect(blockGroupKey(blocked({ blockedUntil: ahead }), NOW, ref).kind).toBe("date");
  });
});
