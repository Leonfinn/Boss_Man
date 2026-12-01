// BOS-3280: the "This host" stale report line names how long the host has been quiet, and says what to try.
import { describe, expect, it } from "vitest";
import { reportStaleLine } from "../src/pages/settings/ThisHost";

describe("reportStaleLine", () => {
  const at = "2026-11-21T03:00:00.000Z";

  it("says minutes while the report is under two hours old", () => {
    expect(reportStaleLine({ ageMs: 0, reportedAt: at })).toContain("stopped updating this report 0 minutes ago");
    expect(reportStaleLine({ ageMs: 5 * 60_000, reportedAt: at })).toContain("stopped updating this report 5 minutes ago");
    expect(reportStaleLine({ ageMs: 119 * 60_000, reportedAt: at })).toContain("stopped updating this report 119 minutes ago");
  });

  it("switches to whole hours at two hours, and keeps the advice", () => {
    const line = reportStaleLine({ ageMs: 120 * 60_000, reportedAt: at });
    expect(line).toContain("stopped updating this report 2 hours ago");
    expect(line).toContain("It should update every minute, so the panel may be out of date.");
    expect(line).toContain("Check for updates now usually wakes it");
    expect(reportStaleLine({ ageMs: 7 * 3_600_000 + 59 * 60_000, reportedAt: at })).toContain("stopped updating this report 7 hours ago");
  });

  it("shows the time it last reported", () => {
    const line = reportStaleLine({ ageMs: 5 * 60_000, reportedAt: at });
    expect(line).toContain(`last at ${new Date(at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}`);
  });

  // Known gap (BOS-3291): a clock skew (ageMs < 0) currently renders "-1 minutes ago".
  // No assertion here until the fix lands; this test must not encode the buggy wording.
});
