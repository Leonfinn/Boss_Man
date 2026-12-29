// BOS-3515 row 206: the Setup-Claude page's fixed hint for the funding step.
import { describe, expect, it } from "vitest";
import { fundingHint } from "../src/pages/SetupClaude";

describe("fundingHint (row 206)", () => {
  it("points the owner back to the connect step that sets funding up", () => {
    expect(fundingHint()).toBe("No account is connected yet, so your CEO has nothing to run on. Connect one and this step is done for you.");
  });

  it("returns the same fixed sentence every call", () => {
    expect(fundingHint()).toBe(fundingHint());
    expect(fundingHint().trim()).not.toBe("");
  });
});
