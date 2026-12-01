import { describe, expect, it } from "vitest";
import { NOTHING_LINE } from "../src/blocked-groups.js";

// BOS-3186 (row 116): the one sentence for the "no blocker recorded" group, from the count it is given.
describe("NOTHING_LINE", () => {
  it("says 'has' for one ticket", () => {
    expect(NOTHING_LINE(1)).toBe(
      "1 has no blocker recorded. Boss Man frees these by itself within a few minutes; if they stay, tell the CEO.",
    );
  });

  it("says 'have' for several tickets", () => {
    expect(NOTHING_LINE(7)).toBe(
      "7 have no blocker recorded. Boss Man frees these by itself within a few minutes; if they stay, tell the CEO.",
    );
  });

  it("treats zero as plural ('have'), so an empty group still reads correctly", () => {
    expect(NOTHING_LINE(0)).toBe(
      "0 have no blocker recorded. Boss Man frees these by itself within a few minutes; if they stay, tell the CEO.",
    );
  });
});
