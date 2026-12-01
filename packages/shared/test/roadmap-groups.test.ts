// BOS-3221: pins the roadmap column names and the "What's left" groups, so a rename or a group
// added without a label fails here rather than on the roadmap page.
import { describe, expect, it } from "vitest";
import { HORIZONS, LEFT_GROUPS, LEFT_GROUP_LABEL } from "../src/index.js";

describe("roadmap constants", () => {
  it("keeps the three roadmap columns, in order", () => {
    expect(HORIZONS).toEqual(["now", "next", "later"]);
  });

  it("keeps the What's left groups, in display order", () => {
    expect(LEFT_GROUPS).toEqual(["owner", "held", "look", "running", "building"]);
  });

  it("gives every group a non-empty label", () => {
    for (const group of LEFT_GROUPS) {
      const label = LEFT_GROUP_LABEL[group];
      expect(typeof label, `group "${group}"`).toBe("string");
      expect(label.trim(), `group "${group}"`).not.toBe("");
    }
  });

  it("has a label for every group and no extra keys", () => {
    expect(Object.keys(LEFT_GROUP_LABEL).sort()).toEqual([...LEFT_GROUPS].sort());
  });
});
