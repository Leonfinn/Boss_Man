// The updater's fixed stage tables: every stage a move can be in, the ones before the first live change,
// and the ones that count as a move running. Plain data, so no disk, Docker or clock is touched.
import { describe, expect, test } from "vitest";
import { ALL_STAGES, PRE_SWAP_STAGES, RUNNING_STAGES, type Stage } from "../src/state.js";

const asStrings = (stages: readonly Stage[]): readonly string[] => stages;

describe("ALL_STAGES", () => {
  test("lists each stage once", () => expect(new Set(ALL_STAGES).size).toBe(ALL_STAGES.length));

  test("starts idle and ends with the three ways a move can finish", () => {
    expect(ALL_STAGES[0]).toBe("idle");
    expect(ALL_STAGES.slice(-3)).toEqual(["done", "rolled-back", "failed"]);
  });
});

describe("PRE_SWAP_STAGES", () => {
  test.each(PRE_SWAP_STAGES)("%s is a known stage", (stage) => {
    expect(ALL_STAGES).toContain(stage);
  });

  test.each(PRE_SWAP_STAGES)("%s counts as running", (stage) => {
    expect(RUNNING_STAGES).toContain(stage);
  });

  test("has no duplicates", () => expect(new Set(PRE_SWAP_STAGES).size).toBe(PRE_SWAP_STAGES.length));
});

describe("RUNNING_STAGES", () => {
  test("starts with every pre-swap stage, in order", () => {
    expect(asStrings(RUNNING_STAGES.slice(0, PRE_SWAP_STAGES.length))).toEqual(asStrings(PRE_SWAP_STAGES));
  });

  test("adds the four stages after a swap starts", () => {
    expect(RUNNING_STAGES.slice(PRE_SWAP_STAGES.length)).toEqual(["flipping", "soaking", "stopping-old", "updating-updater"]);
  });

  test("every running stage is a known stage", () => {
    for (const stage of RUNNING_STAGES) expect(ALL_STAGES).toContain(stage);
  });

  test.each(["idle", "done", "failed", "rolled-back"] as const)("%s is not running", (stage) => {
    expect(RUNNING_STAGES).not.toContain(stage);
  });
});
