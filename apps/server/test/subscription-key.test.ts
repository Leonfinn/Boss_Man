// BOS-3185 (row 115 of the untested-helpers list): direct tests for subscriptionKey in event-subscriptions.ts. It picks
// the event a ticket is subscribed to: a known watch trigger wins over the watch's words, else the shared eventKey() of
// the words, else null. Row 114 covers triggerForEventKey/eventKey themselves; event-subscriptions.test.ts covers the
// BOS-3111 subscription rows end to end.
import { describe, expect, it } from "vitest";
import { subscriptionKey } from "../src/services/event-subscriptions.js";

describe("subscriptionKey (BOS-3111, BOS-3185)", () => {
  it("returns a known trigger as given", () => {
    for (const trigger of ["server_update", "runner_update", "gate_ci_failed", "github_main_failed", "host_script_live"]) {
      expect(subscriptionKey(null, trigger)).toBe(trigger);
      expect(subscriptionKey("when someone looks at it", trigger)).toBe(trigger);
    }
  });

  it("returns a known event key used as the trigger, not the trigger it maps to", () => {
    expect(subscriptionKey(null, "next update")).toBe("next update");
    expect(subscriptionKey(null, "next runner update")).toBe("next runner update");
    expect(subscriptionKey(null, "runner rebuild")).toBe("runner rebuild");
  });

  it("lets a known trigger win over words that name a different event", () => {
    expect(subscriptionKey("the next real update", "runner_update")).toBe("runner_update");
    expect(subscriptionKey("the next runner update", "server_update")).toBe("server_update");
  });

  it("falls back to the shared eventKey() of the words when the trigger is unknown", () => {
    expect(subscriptionKey("the next release", "not-a-trigger")).toBe("next release");
    expect(subscriptionKey("one real install", "release")).toBe("install");
    expect(subscriptionKey("the next real update", null)).toBe("next update");
    expect(subscriptionKey("the next real upgrade", null)).toBe("next update");
  });

  it("returns null when neither the trigger nor the words name an event", () => {
    expect(subscriptionKey(null, null)).toBeNull();
    expect(subscriptionKey(null, "")).toBeNull();
    expect(subscriptionKey("", "")).toBeNull();
    expect(subscriptionKey(null, "not-a-trigger")).toBeNull();
    expect(subscriptionKey("when someone looks at it", "not-a-trigger")).toBeNull();
    expect(subscriptionKey("when someone looks at it", null)).toBeNull();
  });

  it("treats an empty trigger as no trigger", () => {
    expect(subscriptionKey("the next release", "")).toBe("next release");
  });

  it("ignores an unknown trigger even when the words name something", () => {
    expect(subscriptionKey("the next runner update", "not-a-trigger")).toBe("next runner update");
  });
});
