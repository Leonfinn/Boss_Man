// BOS-3128: isWorkingRun (agent-wip.ts) is the one rule for "a run that makes an agent busy": every live run counts
// except a chat. A null purpose is an older run, before purpose was recorded, and counts as work.
import { describe, expect, it } from "vitest";
import { isWorkingRun } from "../src/services/agent-wip.js";

describe("isWorkingRun", () => {
  it("a chat run is not work", () => {
    expect(isWorkingRun({ purpose: "chat" })).toBe(false);
  });

  it("a run with no purpose recorded is work", () => {
    expect(isWorkingRun({ purpose: null })).toBe(true);
  });

  it("other purposes are work", () => {
    expect(isWorkingRun({ purpose: "work" })).toBe(true);
    expect(isWorkingRun({ purpose: "ticket" })).toBe(true);
    expect(isWorkingRun({ purpose: "wake" })).toBe(true);
  });
});
