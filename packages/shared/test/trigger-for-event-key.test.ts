// BOS-3184 (row 114 of the untested-helpers list): direct tests for triggerForEventKey in go-live.ts. Given a watch
// trigger's own name it returns that trigger, given a known event key it returns the trigger that fires it, and
// anything else is null (no source), never a guess.
import { describe, expect, it } from "vitest";
import { triggerForEventKey, WATCH_TRIGGERS } from "../src/go-live.js";

describe("triggerForEventKey (BOS-3111, BOS-3184)", () => {
  it.each(WATCH_TRIGGERS)("returns the trigger for its own name: %s", (trigger) => {
    expect(triggerForEventKey(trigger)).toBe(trigger);
  });

  it.each([
    ["update", "server_update"],
    ["next update", "server_update"],
    ["runner update", "runner_update"],
    ["next runner update", "runner_update"],
    ["runner rebuild", "runner_update"],
    ["next runner rebuild", "runner_update"],
  ])("returns the trigger that fires the event key %j", (key, trigger) => {
    expect(triggerForEventKey(key)).toBe(trigger);
  });

  it.each([
    ["release", "an event key with no firing point yet"],
    ["install", "an event key with no firing point yet"],
    ["beta release", "an event key with no firing point yet"],
    ["stuck alert", "an event key with no firing point yet"],
    ["Update", "wrong case, the keys are lower case"],
    ["server_update ", "trailing space"],
    ["", "an empty key"],
    ["anything else", "an unknown key"],
  ])("returns null for %j (%s)", (key) => {
    expect(triggerForEventKey(key)).toBeNull();
  });

  it("never returns a key outside WATCH_TRIGGERS", () => {
    const keys = ["update", "next update", "runner update", "next runner update", "runner rebuild", "next runner rebuild"];
    for (const key of keys) {
      expect(WATCH_TRIGGERS).toContain(triggerForEventKey(key));
    }
  });
});
