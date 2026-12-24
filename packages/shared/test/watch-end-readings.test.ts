// BOS-4269: the watch end may write "pass: not observed" only where an agent can see the result itself. A criterion that
// needs the owner's own reading (their paste, a screenshot they send, a figure they quote on the ticket) never passes that
// way, and a criterion whose owner card said the check did not work (a timeout, "same result", "still wrong") never passes
// either. These two helpers are the wording the watch end (apps/server/src/services/event-check-end.ts) reads.
import { describe, expect, it } from "vitest";
import { failShapedOwnerAnswer, needsOwnerReading } from "../src/go-live.js";

describe("BOS-4269: needsOwnerReading", () => {
  it("is true only for a criterion that needs the owner's own reading", () => {
    for (const t of [
      // The BOS-3415 criterion 3 that was wrongly passed.
      "On the live server the owner's paste of the readout is quoted on the ticket: per-month totals and the audit's three counts",
      "A screenshot of the Settings page shows the new control",
      "The owner's figures for the month are quoted on the ticket",
      "The readout the owner pastes shows November's totals",
      "The owner's own readout shows the January figure",
      // BOS-4626: a measured count or a figure the watch must see, not a fault that never came.
      "A week after go-live, the stuck-work check's in-progress-no-run count stays at 3 or fewer",
      "A week after the fixes are live, the disk growth per day is low enough that the disk does not fill within 60 days",
    ]) expect(needsOwnerReading(t), t).toBe(true);
  });

  it("is false for an event check an agent can see for itself, and for a fault that never came", () => {
    for (const t of [
      "On the next real server update, the update card closes by itself",
      "After the next beta release, a real image install shows the new-release note",
      "The board shows the new lane wording",
      "For 7 days live, no new stuck alerts appear",
      "Over 3 days live, nothing fails",
      // BOS-4626: ordinary operational wording that merely mentions a number, count or "under" is not a measured reading.
      "The update card names the PR number and closes by itself",
      "The footer shows the new version number",
      "The Board's count badge matches the lane",
      "No run is stopped for memory while the runner is under its limit",
      "The note names the ticket number",
      "The release note shows the version number",
      "The merge queue page counts no ticket twice",
      "No number is missing from the ticket list after the next update",
    ]) expect(needsOwnerReading(t), t).toBe(false);
  });
});

describe("BOS-4269: failShapedOwnerAnswer", () => {
  it("reads a timeout, the same result or still wrong as no reading, and a real figure or pass as a reading", () => {
    for (const t of ["tried twice, same result", "it timed out", "Boss Man took too long to answer", "still wrong", "not fixed", "didn't work", "remains broken"]) expect(failShapedOwnerAnswer(t), t).toBe(true);
    for (const t of ["It shows November at $12,340 and the audit's counts are 2, 0, 1", "Done, looks right now", "Pass", "no change", "unchanged", "still shows the old number", "not working", "the problem remains"]) expect(failShapedOwnerAnswer(t), t).toBe(false);
  });
});
