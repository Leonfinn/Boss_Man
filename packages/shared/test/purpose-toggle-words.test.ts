import { describe, expect, it } from "vitest";
import { PURPOSE_TOGGLES, TOGGLE_INFO, toggleWords } from "../src/purpose.js";

// Row 152 (BOS-3309/BOS-3317): toggleWords turns a toggle value into plain words for the changes list and
// Settings, and TOGGLE_INFO must cover every toggle so the Settings screen never shows a blank row.
describe("toggleWords (row 152)", () => {
  it("turns a boolean into On or Off", () => {
    expect(toggleWords(true)).toBe("On");
    expect(toggleWords(false)).toBe("Off");
  });

  it("joins a list with commas", () => {
    expect(toggleWords(["Senior Developer", "QA"])).toBe("Senior Developer, QA");
    expect(toggleWords(["Writer"])).toBe("Writer");
  });

  it("says None for an empty list", () => {
    expect(toggleWords([])).toBe("None");
  });
});

describe("TOGGLE_INFO (row 152)", () => {
  it("has an entry for every toggle, with a label and help", () => {
    for (const toggle of PURPOSE_TOGGLES) {
      const info = TOGGLE_INFO[toggle];
      expect(info, toggle).toBeTruthy();
      expect(info.label.trim(), `${toggle} label`).not.toBe("");
      expect(info.help.trim(), `${toggle} help`).not.toBe("");
    }
  });

  it("covers exactly the toggles, with no stray entries", () => {
    expect(new Set(Object.keys(TOGGLE_INFO))).toEqual(new Set(PURPOSE_TOGGLES));
    expect(Object.keys(TOGGLE_INFO)).toHaveLength(PURPOSE_TOGGLES.length);
  });
});
