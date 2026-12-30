import { describe, expect, it } from "vitest";
import { foldersOnThisDisk, INSIDE_MAX, SMALLER_PARTS, topParts, type InsidePart } from "../src/disk-breakdown.js";
import { ceilingFor, FOLDER_CEILINGS } from "../src/folder-ceilings.js";

const GB = 1024 ** 3;
const total = (parts: readonly InsidePart[]) => parts.reduce((a, p) => a + p.bytes, 0);

// BOS-3475: what a folder on the disk card says is inside it. The parts must always come to the folder's own figure.
describe("topParts", () => {
  it("keeps the biggest parts and adds the rest up as one last line", () => {
    const parts = Array.from({ length: 12 }, (_, i) => ({ name: `p${i}`, bytes: (i + 1) * 10 }));
    const top = topParts(parts);
    expect(top).toHaveLength(INSIDE_MAX);
    expect(top[0]).toEqual({ name: "p11", bytes: 120 });
    expect(top.at(-1)).toEqual({ name: SMALLER_PARTS, bytes: 10 + 20 + 30 + 40 + 50 });
    expect(total(top)).toBe(total(parts));
  });

  it("lists exactly as many parts as fit without a rest line, and drops empty ones", () => {
    const parts = Array.from({ length: INSIDE_MAX }, (_, i) => ({ name: `p${i}`, bytes: 10 + i }));
    expect(topParts([...parts, { name: "empty", bytes: 0 }]).map((p) => p.name)).toEqual(parts.map((p) => p.name).reverse());
    expect(topParts([{ name: "empty", bytes: 0 }])).toEqual([]);
  });

  it("folds a rest line that is already there into the new one, last even when it is the biggest", () => {
    const parts = [{ name: SMALLER_PARTS, bytes: 500 }, ...Array.from({ length: INSIDE_MAX }, (_, i) => ({ name: `p${i}`, bytes: 10 + i }))];
    const top = topParts(parts);
    expect(top).toHaveLength(INSIDE_MAX);
    expect(top.at(-1)).toEqual({ name: SMALLER_PARTS, bytes: 510 });
    expect(topParts(top)).toEqual(top); // cutting a cut list again changes nothing
  });
});

describe("two runners on one disk (one per company)", () => {
  // Each runner's list as it sends it: already cut, with its own rest line, and with folders the other does not have.
  const one = topParts([
    { name: "OpenCode history in agent homes", bytes: 34 * GB },
    { name: "Claude run history in agent homes", bytes: 20 * GB },
    { name: "download caches in agent homes", bytes: 15 * GB },
    { name: "the rest of the agent homes", bytes: 12 * GB },
    ...Array.from({ length: 6 }, (_, i) => ({ name: `one-${i}`, bytes: (i + 1) * GB })),
  ]);
  const two = topParts([
    { name: "OpenCode history in agent homes", bytes: 3 * GB },
    { name: "Claude run history in agent homes", bytes: 2 * GB },
    { name: "download caches in agent homes", bytes: 1.5 * GB },
    { name: "the rest of the agent homes", bytes: 1 * GB },
    ...Array.from({ length: 5 }, (_, i) => ({ name: `two-${i}`, bytes: 0.1 * GB })),
  ]);
  const report = (inside: InsidePart[]) => ({ totalBytes: 500 * GB, folders: [{ key: "runnerData" as const, bytes: total(inside), inDockerVolume: false, inside }] });

  it("lists each part once, at most eight, and drops nothing", () => {
    const here = foldersOnThisDisk([report(one), report(two)], 500 * GB).here[0]!;
    const names = here.inside!.map((p) => p.name);
    expect(new Set([...one, ...two].map((p) => p.name)).size).toBeGreaterThan(INSIDE_MAX); // the merged list has to be cut
    expect(names).toHaveLength(INSIDE_MAX);
    expect(new Set(names).size).toBe(names.length);
    expect(here.inside!.find((p) => p.name === "OpenCode history in agent homes")!.bytes).toBe(37 * GB);
    expect(names.at(-1)).toBe(SMALLER_PARTS);
    expect(here.bytes).toBe(total(one) + total(two));
    expect(total(here.inside!)).toBeCloseTo(here.bytes, -1); // within a few bytes: 0.1 GB is not a whole number
  });

  it("a folder's ceiling is for one runner, so two runners' folders may hold twice as much", () => {
    const opencode = (gb: number) => ({ totalBytes: 500 * GB, folders: [{ key: "opencode" as const, bytes: gb * GB, inDockerVolume: false }] });
    const both = foldersOnThisDisk([opencode(9), opencode(9)], 500 * GB).here[0]!;
    expect(both.runners).toBe(2);
    expect(ceilingFor("opencode", both.runners)).toBe(2 * ceilingFor("opencode")!);
    expect(foldersOnThisDisk([opencode(9)], 500 * GB).here[0]).not.toHaveProperty("runners");
    // A runner on another disk is not in this disk's sum, so it does not raise the ceiling either.
    expect(foldersOnThisDisk([opencode(9), { ...opencode(9), totalBytes: 900 * GB }], 500 * GB).here[0]).not.toHaveProperty("runners");
    expect(ceilingFor("workspaces", 2)).toBeNull(); // no ceiling stays no ceiling
  });

  it("Claude's run history has a ceiling of 3 GB for each runner, and names its clean-up (BOS-4102)", () => {
    expect(ceilingFor("claude")).toBe(3 * GB);
    expect(ceilingFor("claude", 2)).toBe(6 * GB);
    expect(FOLDER_CEILINGS.claude.cleanUp).toContain("agent-history.ts");
  });
});
