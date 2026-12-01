import { describe, expect, it } from "vitest";
import { blockBucket, blockedHeading, groupBlocked, type BlockWaitInput } from "../src/blocked-groups.js";

// BOS-3106: what counts as Blocked, and how the Blocked lane groups its tickets.
const NOW = Date.parse("2026-11-30T10:00:00Z");
const ref = (n: number | null | undefined) => (n ? `BOS-${n}` : null);
const blocked = (over: Partial<BlockWaitInput> = {}): BlockWaitInput => ({ systemState: "blocked", blockedBy: [], ...over });
const on = (n: number, state = "review") => ({ ticketId: `t${n}`, ticketNumber: n, ticketState: state, engagementId: null, decisionId: null });

describe("blockBucket", () => {
  it("recurring jobs parked by date are not blocked (merged work is in the Watching state, not here)", () => {
    expect(blockBucket(blocked({ recurring: true, blockedUntil: "2026-12-01T00:00:00Z" }), NOW)).toBe("parked");
    expect(blockBucket(blocked(), NOW)).toBe("waiting");
  });
  it("a recurring job whose date has passed, and a one-off with a date, still count", () => {
    expect(blockBucket(blocked({ recurring: true, blockedUntil: "2026-11-29T00:00:00Z" }), NOW)).toBe("waiting");
    expect(blockBucket(blocked({ blockedUntil: "2026-12-01T00:00:00Z" }), NOW)).toBe("waiting");
  });
});

describe("groupBlocked", () => {
  const tickets = [
    blocked({ blockedBy: [on(2890)] }),
    blocked({ blockedBy: [on(2890)] }),
    blocked({ blockedBy: [on(2000, "in_progress")] }),
    blocked({ blockedUntil: "2026-12-01T00:00:00Z" }),
    blocked({ blockedBy: [{ ticketId: null, engagementId: null, decisionId: "d1" }] }),
    blocked(),
  ];
  const groups = groupBlocked(tickets, NOW, ref);
  it("groups tickets that wait for an event ('6 wait for the next runner update'), and a named ticket still wins", () => {
    const ev = [1, 2, 3].map(() => blocked({ watchTrigger: "runner_update" }));
    const g = groupBlocked([...ev, blocked({ watchTrigger: "runner_update", blockedBy: [on(7)] })], NOW, ref);
    expect(g.map((x) => x.line)).toEqual(["3 wait for the next runner update", "1 waits on BOS-7 (in review)"]);
    expect(blockedHeading(g)).toBe("waiting on 2 things");
  });
  it("BOS-3161: a Watching blocker shows '(merged, watching)'", () => {
    const g = groupBlocked([blocked({ blockedBy: [on(10, "watching")] })], NOW, ref);
    expect(g[0]!.line).toBe("1 waits on BOS-10 (merged, watching)");
  });
  it("BOS-3161: the 'no blocker recorded' group comes first and reads in plain words", () => {
    expect(groups.map((g: { line: string }) => g.line)).toEqual(["1 has no blocker recorded. Boss Man frees these by itself within a few minutes; if they stay, tell the CEO.", "2 wait on BOS-2890 (in review)", "1 until 1 Dec", "1 waits on an answer on a card", "1 waits on BOS-2000 (in progress)"]);
  });
  it("puts every ticket in exactly one group", () => {
    expect(groups.reduce((n: number, g: { tickets: unknown[] }) => n + g.tickets.length, 0)).toBe(tickets.length);
  });
  it("BOS-3161: the heading says the count once (no number) and counts things waited on, not the fault group", () => {
    expect(blockedHeading(groups)).toBe("waiting on 4 things");
    expect(blockedHeading(groupBlocked([blocked({ blockedBy: [on(5)] })], NOW, ref))).toBe("waiting on 1 thing");
    expect(blockedHeading(groupBlocked([blocked()], NOW, ref))).toBe("");
  });
});
