// BOS-3050 (N4c): the review's "delivered" line is worded from what the assignee's wake booked.
import { describe, expect, it } from "vitest";
import { deliveredWords } from "../src/services/review-ctx.js";

describe("deliveredWords", () => {
  it("a steered wake was sent into the live run", () => {
    expect(deliveredWords({ status: "steered" })).toBe("sent to the running agent");
  });
  it("queued, deferred and merged wakes start a run later", () => {
    for (const status of ["queued", "deferred", "merged"]) expect(deliveredWords({ status })).toBe("the assignee will be woken with it");
  });
  it("a dropped wake never promises a wake, and says why it was dropped", () => {
    const words = deliveredWords({ status: "dropped", statusReason: "chain of 9 wake-ups exceeds 8" });
    expect(words).toBe("not delivered: the assignee's wake was dropped (chain of 9 wake-ups exceeds 8), so nothing will wake them with it");
    expect(words).not.toMatch(/will be woken/);
    expect(deliveredWords({ status: "dropped" })).toMatch(/\(no reason given\)/);
  });
});
