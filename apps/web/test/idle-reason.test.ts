import { describe, expect, it } from "vitest";
import { idleReason, isWorkingNow } from "../src/idle-reason";

const ref = (n: number) => `BOS-${n}`;

describe("BOS-3531: In progress without a live run", () => {
  it("only a live run counts as working now", () => {
    expect(isWorkingNow({ working: ["Zippy"] })).toBe(true);
    expect(isWorkingNow({ working: [] })).toBe(false);
    expect(isWorkingNow({})).toBe(false);
  });

  it("names the cases the card already knows", () => {
    expect(idleReason({ wipExempt: "plan" }, ref)).toBe("waiting on a plan approval");
    expect(idleReason({ wipExempt: "busy", busyOnNumber: 3526 }, ref)).toBe("agent busy on BOS-3526");
    expect(idleReason({ wipExempt: "waits" }, ref)).toBe("waiting on other work");
    expect(idleReason({ quotaHeldUntil: "2026-12-04T12:00:00Z" }, ref)).toBe("held by the quota hold");
    expect(idleReason({ ownCheck: true }, ref)).toContain("quick check");
  });

  // BOS-3531: the two reasons the server adds, which used to read "no reason recorded".
  it("names an update hold and a failed check", () => {
    expect(idleReason({ idleReason: "update_hold" }, ref)).toBe("held back by a server or runner update");
    expect(idleReason({ idleReason: "failed_check" }, ref)).toBe("waiting to be woken after a failed check");
  });

  it("falls back to 'unknown' when nothing explains it", () => {
    expect(idleReason({ idleReason: null }, ref)).toContain("no reason recorded");
    expect(idleReason({}, ref)).toContain("no reason recorded");
  });
});
