// BOS-3471 row 188: pins the workflow retro's fixed scorecard lists and the sample floor before a
// change is checked (docs/19-workflow-retros.md part 4), so a metric added or renamed fails here.
import { describe, expect, it } from "vitest";
import {
  CHECK_MIN_SAMPLES,
  COMPANY_METRICS,
  HANDOFF_METRICS,
  ROLE_METRICS,
  WORKFLOW_METRICS,
  type WorkflowMetric,
} from "../src/retro.js";

describe("the retro scorecard's fixed metric lists", () => {
  it("pins the role metrics in order", () => {
    expect(ROLE_METRICS).toEqual([
      "firstPassRate",
      "meanRework",
      "medianCycleMs",
      "costPerDoneMicros",
      "watchdogFlags",
    ]);
  });

  it("pins the hand-off metrics in order", () => {
    expect(HANDOFF_METRICS).toEqual(["medianWaitMs", "bounceRate"]);
  });

  it("pins the company-wide metrics in order", () => {
    expect(COMPANY_METRICS).toEqual(["tailLagMs"]);
  });

  it("builds WORKFLOW_METRICS from the three lists, with no repeats", () => {
    expect(WORKFLOW_METRICS).toEqual([...ROLE_METRICS, ...HANDOFF_METRICS, ...COMPANY_METRICS]);
    expect(new Set(WORKFLOW_METRICS).size).toBe(WORKFLOW_METRICS.length);
  });

  it("names every metric as a plain camelCase word", () => {
    for (const metric of WORKFLOW_METRICS) {
      expect(metric).toMatch(/^[a-z][A-Za-z]*$/);
    }
  });

  it("narrows every list entry to a WorkflowMetric", () => {
    const metrics: WorkflowMetric[] = [...ROLE_METRICS, ...HANDOFF_METRICS, ...COMPANY_METRICS];
    expect(metrics).toHaveLength(WORKFLOW_METRICS.length);
  });
});

describe("CHECK_MIN_SAMPLES: the floor before a change is checked", () => {
  it("is ten relevant tickets", () => {
    expect(CHECK_MIN_SAMPLES).toBe(10);
  });

  it("is a positive whole number", () => {
    expect(Number.isInteger(CHECK_MIN_SAMPLES)).toBe(true);
    expect(CHECK_MIN_SAMPLES).toBeGreaterThan(0);
  });
});
