import { describe, expect, it } from "vitest";
import { changedWorkflowFiles, workflowWarningLine } from "../src/workflow-warning.js";

describe("workflow warning (BOS-3123)", () => {
  it("picks only files under .github/workflows, sorted and once", () => {
    expect(changedWorkflowFiles(["apps/web/src/a.tsx", ".github/workflows/ci.yml", ".github/workflows/ci.yml", ".github/workflows/a.yml", ".github/CODEOWNERS", "docs/.github/workflows/x.yml"])).toEqual([".github/workflows/a.yml", ".github/workflows/ci.yml"]);
  });

  it("says nothing when no workflow changed", () => {
    expect(workflowWarningLine([])).toBe("");
  });

  it("names the file and says its steps have not run, the first run being the merge copy", () => {
    const line = workflowWarningLine([".github/workflows/ci.yml"]);
    expect(line).toContain(".github/workflows/ci.yml");
    expect(line).toContain("have not run on GitHub yet");
    expect(line).toContain("joined with main to merge");
    expect(line).not.toContain("merge copy");
  });

  it("names the first three files and counts the rest", () => {
    const files = ["a", "b", "c", "d", "e"].map((n) => `.github/workflows/${n}.yml`);
    expect(workflowWarningLine(files)).toContain("c.yml and 2 more");
  });
});
