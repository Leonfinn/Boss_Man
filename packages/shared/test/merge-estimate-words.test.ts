import { describe, expect, it } from "vitest";
import { lineEstimateText, slowEstimateClause, uncoveredCount, uncoveredText } from "../src/merge-estimate-words.js";

// BOS-3477: one set of words for "the last one expected by", for the server's note, the web banner and the Merge queue page.
const clock = (iso: string) => iso.slice(11, 16);
const etaAt = "2026-12-03T19:48:00.000Z";

describe("slowEstimateClause", () => {
  it("says the time covers only the tickets Boss Man handles, and that the others have no time yet", () => {
    expect(slowEstimateClause({ waiting: 3, inQueue: 10, covered: 3, etaAt }, clock)).toBe(
      ", the last one Boss Man is checking or merging expected by about 19:48; the other 7 are still in review or with an agent or you, so no time for those yet",
    );
  });

  it("keeps the short wording when the time covers the whole line, or an older server does not say what it covers", () => {
    expect(slowEstimateClause({ waiting: 3, covered: 3, etaAt }, clock)).toBe(", the last one expected by about 19:48");
    expect(slowEstimateClause({ waiting: 3, inQueue: 10, etaAt }, clock)).toBe(", the last one expected by about 19:48");
  });

  it("one left over is worded as one", () => {
    expect(uncoveredText(1)).toBe("the other 1 is still in review or with an agent or you, so no time for that one yet");
  });

  it("no time: says so; an unreliable record withholds the time and gives the figures", () => {
    expect(slowEstimateClause({ waiting: 3, etaAt: null }, clock)).toBe(", no estimate yet");
    expect(slowEstimateClause({ waiting: 3, inQueue: 10, covered: 3, etaAt, unreliable: { count: 10, avgGapMin: 23 } }, clock)).toBe(", no reliable estimate yet (the last 10 were off by 23 min on average)");
  });

  it("never reads a covered count above the line as a negative rest", () => {
    expect(uncoveredCount({ waiting: 3, inQueue: 4, covered: 6 })).toBe(0);
  });
});

describe("lineEstimateText (the Merge queue page)", () => {
  it("carries the same split as the banner", () => {
    expect(lineEstimateText({ waiting: 3, inQueue: 10, covered: 3, etaAt }, clock)).toBe(
      "The 3 Boss Man is checking or merging are expected to have landed by about 19:48 (from the usual check time and GitHub wait). The other 7 are still in review or with an agent or you, so no time for those yet.",
    );
  });

  it("is the old sentence when everything in the line is covered", () => {
    expect(lineEstimateText({ waiting: 3, covered: 3, etaAt }, clock)).toBe("Everything in the line is expected to have landed by about 19:48 (from the usual check time and GitHub wait).");
  });

  it("says no reliable estimate yet in place of the time, and is empty with no estimate at all", () => {
    expect(lineEstimateText({ waiting: 3, etaAt, unreliable: { count: 4, avgGapMin: 31 } }, clock)).toBe("No reliable estimate yet: the last 4 were off by 31 min on average.");
    expect(lineEstimateText({ waiting: 3, etaAt: null }, clock)).toBeNull();
  });
});
