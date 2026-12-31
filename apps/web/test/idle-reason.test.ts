import { describe, expect, it } from "vitest";
import { shareHeldReason } from "@boss-man/shared";
import { idleReason, isWorkingNow } from "../src/idle-reason";

const ref = (n: number) => `BOS-${n}`;

describe("BOS-3527: In progress without a live run", () => {
  it("only a live run counts as working now", () => {
    expect(isWorkingNow({ working: ["Zippy"] })).toBe(true);
    expect(isWorkingNow({ working: [] })).toBe(false);
    expect(isWorkingNow({})).toBe(false);
  });

  it("names why nothing is running", () => {
    expect(idleReason({ wipExempt: "plan" }, ref)).toBe("waiting on a plan approval");
    expect(idleReason({ wipExempt: "busy", busyOnNumber: 3526 }, ref)).toBe("agent busy on BOS-3526");
    expect(idleReason({ wipExempt: "waits" }, ref)).toBe("waiting on other work");
    expect(idleReason({ quotaHeldUntil: "2026-12-04T12:00:00Z" }, ref)).toBe("held by the quota hold");
    const quotaHeldReason = shareHeldReason({ company: "Acme", plan: "Claude Max", why: "over_share", lending: true });
    expect(idleReason({ quotaHeldUntil: "2026-12-04T12:00:00Z", quotaHeldReason }, ref)).toBe("held: Acme has used its share of Claude Max");
    expect(idleReason({ ownCheck: true }, ref)).toContain("quick check");
    expect(idleReason({}, ref)).toContain("no reason recorded");
  });

  // BOS-3531: the two reasons the server adds, which used to read "no reason recorded".
  it("names an update hold and a failed check", () => {
    expect(idleReason({ idleReason: "update_hold" }, ref)).toBe("held back by a server or runner update");
    expect(idleReason({ idleReason: "failed_check" }, ref)).toBe("waiting to be woken after a failed check");
    expect(idleReason({ idleReason: null }, ref)).toContain("no reason recorded");
  });
});
