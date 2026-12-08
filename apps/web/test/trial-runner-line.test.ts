// BOS-3515 row 207: the trial banner's runner-update sentence.
import { describe, expect, it } from "vitest";
import { trialRunnerLine, type SelfDeployView } from "../src/pages/settings/updates";

type RunnerUpdate = NonNullable<SelfDeployView["runnerUpdate"]>;

const ru = (over: Partial<RunnerUpdate> = {}): RunnerUpdate => ({
  state: "not_needed",
  words: "The server can't tell whether the runners need updating.",
  tickets: [],
  ...over,
});

describe("trialRunnerLine (row 207)", () => {
  it("says nothing when there is no runner answer", () => {
    expect(trialRunnerLine(null)).toBeNull();
    expect(trialRunnerLine(undefined)).toBeNull();
  });

  it("passes the server's own fault words through when the answer is unknown", () => {
    expect(trialRunnerLine(ru({ state: "unknown", words: "Runner status not reported yet." }))).toBe(
      "Runner status not reported yet.",
    );
  });

  it("invites a press when a runner update is needed", () => {
    expect(trialRunnerLine(ru({ state: "needed" }))).toBe(
      "Runner update needed. Press Build and update runners now to queue it for when the trial ends, or Boss Man raises a card for it then.",
    );
  });

  it("names the tickets that need the runner update", () => {
    expect(trialRunnerLine(ru({ state: "needed", tickets: ["BOS-1", "BOS-2"] }))).toBe(
      "Runner update needed: BOS-1, BOS-2. Press Build and update runners now to queue it for when the trial ends, or Boss Man raises a card for it then.",
    );
  });

  it("keeps the list to ten tickets and counts the rest", () => {
    const tickets = Array.from({ length: 12 }, (_, i) => `BOS-${i + 1}`);
    expect(trialRunnerLine(ru({ state: "needed", tickets }), true)).toContain(
      ": BOS-1, BOS-2, BOS-3, BOS-4, BOS-5, BOS-6, BOS-7, BOS-8, BOS-9, BOS-10 and 2 more. Boss Man raises a card",
    );
  });

  it("says the card follows, not a press, when the button is blocked", () => {
    expect(trialRunnerLine(ru({ state: "needed", tickets: ["BOS-1"] }), true)).toBe(
      "Runner update needed: BOS-1. Boss Man raises a card for it when the trial ends.",
    );
  });

  it("says the change is server-only when no runner update is needed", () => {
    expect(trialRunnerLine(ru({ state: "not_needed", tickets: ["BOS-1", "BOS-2"] }))).toBe(
      "No runner update needed: the changes in this update (BOS-1, BOS-2) are server-only.",
    );
  });

  it("says the runners already have everything when no ticket touches them", () => {
    expect(trialRunnerLine(ru({ state: "not_needed", tickets: [] }))).toBe(
      "No runner update needed: the runners were already built from a version that has everything this one runs.",
    );
  });
});
