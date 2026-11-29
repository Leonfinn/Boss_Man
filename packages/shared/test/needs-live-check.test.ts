import { describe, expect, it } from "vitest";
import { needsLiveCheck, type Criterion } from "../src/acceptance.js";

// BOS-2927: a criterion that can only be settled on live work keeps a follow-up from carrying it before merge.
// Three things make it live-only: the after-merge mark, a watch (a duration of a day or more, or a future event),
// or wording that says the check happens once the work is live. Plain wording that a review can check stays false.

describe("needsLiveCheck", () => {
  it("is true for a criterion marked after merge, whatever it says", () => {
    const criteria: Criterion[] = [
      { text: "The tests pass", after: "merge" },
      { text: "The live page shows the new line", after: "merge" },
    ];
    expect(criteria.map(needsLiveCheck)).toEqual([true, true]);
  });

  it("is true for a watch of a day or more, even before it is marked after merge", () => {
    const criteria: Criterion[] = [
      "Over 3 days live, no main CI run is cancelled",
      "The queue stays under 5 jobs for 48 hours",
      "A week after go-live, no CEO permission card sets its own shell variable",
      { text: "No new stuck alerts a week on", after: "merge" },
    ];
    expect(criteria.map(needsLiveCheck)).toEqual([true, true, true, true]);
  });

  it("is true for a future-event watch, even before it is marked after merge", () => {
    const criteria: Criterion[] = [
      "After the next beta release, a real image install shows the new-release note",
      "On the next real update the card closes by itself",
      "One real install from published images works",
      "The push arrives on the owner's phone",
    ];
    expect(criteria.map(needsLiveCheck)).toEqual([true, true, true, true]);
  });

  it("is true for wording that puts the check after the work is live", () => {
    const criteria: Criterion[] = [
      "Once it is merged, the page shows the new line",
      "Once it's deployed, the health check is ok",
      "Post-merge, no stray permission card appears",
      "After the merge the board shows Done",
      "On a real host, Settings → Updates shows the commit",
      "On the production host the server starts",
      "On your own machine the install completes",
      "On the owner's server the card closes by itself",
      "The live deploy leaves no error",
    ];
    expect(criteria.map(needsLiveCheck)).toEqual(criteria.map(() => true));
  });

  it("is false for plain text that a review can check, with no live wording", () => {
    const criteria: Criterion[] = [
      "The tests pass",
      "The page shows the new line",
      "The button is labelled Save",
      "Runs every Monday at 09:00",
      "The log has no error",
      "Settings → Updates shows the commit",
      "The merge lands within 2 days",
      "No error for 12 hours after the switch",
      "The live page shows the new line",
      "Logs older than 30 days are deleted",
    ];
    expect(criteria.map(needsLiveCheck)).toEqual(criteria.map(() => false));
  });

  it("is false for a plain string criterion", () => {
    expect(needsLiveCheck("The tests pass")).toBe(false);
  });

  it("is true for a plain string criterion worded as a live check", () => {
    expect(needsLiveCheck("Once it is merged the page shows the new line")).toBe(true);
  });

  it("is empty with no criteria", () => {
    expect(([] as Criterion[]).map(needsLiveCheck)).toEqual([]);
  });
});
