import { describe, expect, it } from "vitest";
import { blockBucket, blockedHeading, groupBlocked, type BlockWaitInput } from "../src/blocked-groups.js";

// BOS-3106: what counts as Blocked, and how the Blocked lane groups its tickets.
const NOW = Date.parse("2026-11-30T10:00:00Z");
const ref = (n: number | null | undefined) => (n ? `BOS-${n}` : null);
const blocked = (over: Partial<BlockWaitInput> = {}): BlockWaitInput => ({ systemState: "blocked", blockedBy: [], ...over });
const on = (n: number, state = "review") => ({ ticketId: `t${n}`, ticketNumber: n, ticketState: state, engagementId: null, decisionId: null });

describe("blockBucket", () => {
  it("merged work and recurring jobs parked by date are not blocked", () => {
    expect(blockBucket(blocked({ mergeCommit: "a".repeat(40) }), NOW)).toBe("merged");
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
    expect(blockedHeading(4, g)).toBe("Blocked: 4, waiting on 2 things");
  });
  it("shows 'waits on nothing named' first, then the biggest group", () => {
    expect(groups.map((g: { line: string }) => g.line)).toEqual(["1 waits on nothing named", "2 wait on BOS-2890 (in review)", "1 until 1 Dec", "1 waits on an answer on a card", "1 waits on BOS-2000 (in progress)"]);
  });
  it("puts every ticket in exactly one group", () => {
    expect(groups.reduce((n: number, g: { tickets: unknown[] }) => n + g.tickets.length, 0)).toBe(tickets.length);
  });
  it("the heading counts things waited on, not the fault group", () => {
    expect(blockedHeading(6, groups)).toBe("Blocked: 6, waiting on 4 things");
    expect(blockedHeading(1, groupBlocked([blocked({ blockedBy: [on(5)] })], NOW, ref))).toBe("Blocked: 1, waiting on 1 thing");
    expect(blockedHeading(1, groupBlocked([blocked()], NOW, ref))).toBe("Blocked: 1");
  });
});
