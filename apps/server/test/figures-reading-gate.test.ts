// BOS-3472 point 5: which branches are asked for a real-data figures reading, and what counts as one. Pure.
import { describe, expect, it } from "vitest";
import { figuresCardFiles, figuresReadingProblem, figuresReadingRefusal, summaryHasFiguresReading } from "../src/services/figures-reading-gate.js";

const diff = (...paths: string[]) => ({ files: paths.map((path) => ({ path, added: 1, removed: 0 })) });

describe("figuresCardFiles", () => {
  it("names the figures card files a branch changes, and nothing else", () => {
    expect(figuresCardFiles(diff("apps/web/src/pages/SpendReport.tsx", "apps/web/src/pages/Agents.tsx", "packages/shared/src/breakdown.ts"))).toEqual(["apps/web/src/pages/SpendReport.tsx", "packages/shared/src/breakdown.ts"]);
    expect(figuresCardFiles(diff("apps/server/src/services/funding.ts"))).toEqual(["apps/server/src/services/funding.ts"]);
    expect(figuresCardFiles(diff("apps/web/test/funding.test.tsx", "apps/web/src/pages/Board.tsx"))).toEqual([]);
  });
});

describe("figuresReadingProblem", () => {
  it("accepts parts + leftover = total with the leftover's share", () => {
    for (const ok of ["49.6 GB + 203.4 GB = 253 GB, leftover 80%", "Spend: $41.20 + $0.00 = $41.20, leftover 0%", "1.9B + 0 = 1.9B tokens, leftover: 0.4 %", "a = b, leftover ~31%"]) expect(figuresReadingProblem(ok), ok).toBeNull();
  });
  it("refuses a line with no sum or no leftover share, or more than one line", () => {
    expect(figuresReadingProblem("looked fine")).toContain("parts + leftover = total, leftover N%");
    expect(figuresReadingProblem("leftover 3%")).toContain("parts + leftover = total");
    expect(figuresReadingProblem("1 + 2 = 3")).toContain("leftover N%");
    expect(figuresReadingProblem("1 + 2 = 3,\nleftover 0%")).toBe("figuresReading must be one line.");
  });
});

describe("summaryHasFiguresReading and the refusal", () => {
  it("finds a reading in the summary", () => {
    expect(summaryHasFiguresReading("Built it. Disk: 50 + 203 = 253 GB, leftover 80%")).toBe(true);
    expect(summaryHasFiguresReading("Built it.")).toBe(false);
    expect(summaryHasFiguresReading(undefined)).toBe(false);
  });
  it("names the files and the shape to give, and the tool only for cards it reads", () => {
    const r = figuresReadingRefusal(["apps/web/src/pages/Funding.tsx"]);
    expect(r).toContain("apps/web/src/pages/Funding.tsx");
    expect(r).toContain("figures_reading tool");
    expect(r).toContain("funding-week-by-company");
    expect(r).toContain('figuresReading: "parts + leftover = total, leftover N%"');
    const planShare = figuresReadingRefusal(["apps/server/src/services/plan-share.ts"]);
    expect(planShare).toContain("figures_reading tool");
    expect(planShare).toContain("funding-week-by-company");
    const disk = figuresReadingRefusal(["apps/server/src/services/disk-breakdown.ts"]);
    expect(disk).toContain("changes a figures card");
    expect(disk).not.toContain("figures_reading");
    expect(disk).toContain('figuresReading: "parts + leftover = total, leftover N%"');
  });
});
