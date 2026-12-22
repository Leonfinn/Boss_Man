import { describe, expect, it } from "vitest";
import { saysStillWrong } from "../src/acceptance.js";

// BOS-4264: an owner's answer or note that says the problem remains must never be read as a pass. The proven case is
// BOS-3970, where "it's changed but still wrong, the account is $0 at the moment" was recorded as a pass.

describe("saysStillWrong", () => {
  it("reads the BOS-3970 answer as still wrong", () => {
    expect(saysStillWrong("it's changed but still wrong, the account is $0 at the moment")).toBe(true);
  });

  it("reads the ticket's other examples as still wrong", () => {
    for (const t of ["still broken", "not fixed", "it still shows $0", "still fails on the phone", "the same problem", "no change", "it doesn't work", "not working", "still not fixed"]) {
      expect(saysStillWrong(t), t).toBe(true);
    }
  });

  it("does not fire on an answer that says it is fixed or fine", () => {
    for (const t of ["It works now", "Fixed, thanks", "Pass", "Yes", "It shows the right figure now", "All good", "still works", "still working fine"]) {
      expect(saysStillWrong(t), t).toBe(false);
    }
  });

  // BOS-4264 review: "still shows" and "no change" read as passes when the owner is saying the card is right.
  it("does not fire on a pass that uses the same words as a fail", () => {
    for (const t of ["Pass, no change needed", "No change required", "it still shows the account name correctly", "still has the right figure", "does it still show it? yes it does", "not right now, all fine"]) {
      expect(saysStillWrong(t), t).toBe(false);
    }
  });

  it("still fires when the owner says it is not right, however they word it", () => {
    for (const t of ["it's still not right", "not right yet", "it doesn't work", "it does not display the figure", "pass, but it still shows $0", "it still shows the account name correctly. The total still shows $0."]) {
      expect(saysStillWrong(t), t).toBe(true);
    }
  });

  it("does not fire when the words are negated", () => {
    for (const t of ["It is no longer wrong", "not wrong now", "no longer shows $0", "it is not broken any more", "not broken"]) {
      expect(saysStillWrong(t), t).toBe(false);
    }
  });

  it("treats an empty or blank note as nothing", () => {
    expect(saysStillWrong("")).toBe(false);
    expect(saysStillWrong("   ")).toBe(false);
    expect(saysStillWrong(null)).toBe(false);
    expect(saysStillWrong(undefined)).toBe(false);
  });
});
