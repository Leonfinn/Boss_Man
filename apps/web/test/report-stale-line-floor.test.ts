import { describe, expect, it } from "vitest";
import { reportStaleLine } from "../src/pages/settings/ThisHost";

describe("reportStaleLine age floor (BOS-3291)", () => {
  it("never says a negative age when the browser clock is ahead of the host", () => {
    const line = reportStaleLine({ ageMs: -30_000, reportedAt: "2026-12-01T10:00:00.000Z" });
    expect(line).toContain("0 minutes ago");
    expect(line).not.toContain("-1 minutes");
  });

  it("still reports a normal age in minutes", () => {
    const line = reportStaleLine({ ageMs: 5 * 60_000, reportedAt: "2026-12-01T10:00:00.000Z" });
    expect(line).toContain("5 minutes ago");
  });
});
