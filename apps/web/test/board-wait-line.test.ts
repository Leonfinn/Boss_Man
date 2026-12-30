// BOS-1546: the one-sentence merge status a board card shows.
import { describe, expect, it } from "vitest";
import { statusLineText } from "../src/pages/MergeQueue";

describe("statusLineText", () => {
  it("says the step, since when, and what is in the way", () => {
    const text = statusLineText({ step: "waiting for a check slot (2 ahead)", since: "2026-11-15T09:10:00Z", next: "x", blocker: "BOS-7 must merge first." });
    expect(text).toMatch(/^Waiting for a check slot \(2 ahead\) · since .+\. In the way: BOS-7 must merge first\.$/);
  });

  it("leaves out the in-the-way part when nothing is", () => {
    expect(statusLineText({ step: "running the merge check", since: "2026-11-15T09:10:00Z", next: "", blocker: null })).not.toContain("In the way");
  });

  // BOS-4217: the Board card shows the same seat-wait reason beside the ticket, and the blocker matches that reason.
  it("shows why a merge waits for a place, with the blocker from the same reason", () => {
    const text = statusLineText({
      step: "waiting for a place in the merge queue (2 ahead)",
      since: new Date(Date.now() - 20 * 60_000).toISOString(),
      next: "It gets a place as soon as one frees; its check then starts by itself.",
      blocker: "Only a few restarted merges go at once after a server update.",
      message: "the server restarted during its merge, so it is waiting to start again",
    });
    expect(text).toContain("Why: the server restarted during its merge, so it is waiting to start again.");
    expect(text).toContain("In the way: Only a few restarted merges go at once after a server update.");
    expect(text).not.toMatch(/merge line|\bseat\b|\btrain\b/i);
  });
});
