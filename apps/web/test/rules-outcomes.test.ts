import { describe, expect, it } from "vitest";
import { OUTCOMES } from "../src/pages/Rules";

describe("permission outcomes shown on Rules (row 185)", () => {
  it("keeps the four outcomes in order", () => {
    expect(OUTCOMES.map((o) => o.value)).toEqual(["allow", "ceo", "owner", "deny"]);
  });

  it("gives each outcome its label and tone", () => {
    expect(OUTCOMES).toEqual([
      { value: "allow", label: "Allow", tone: "green" },
      { value: "ceo", label: "Ask the CEO", tone: "blue" },
      { value: "owner", label: "Ask me", tone: "amber" },
      { value: "deny", label: "Deny", tone: "red" },
    ]);
  });

  it("has one entry per outcome and per label, with no blanks", () => {
    expect(new Set(OUTCOMES.map((o) => o.value)).size).toBe(OUTCOMES.length);
    expect(new Set(OUTCOMES.map((o) => o.label)).size).toBe(OUTCOMES.length);
    for (const o of OUTCOMES) {
      expect(o.label.trim()).not.toBe("");
      expect(o.tone.trim()).not.toBe("");
    }
  });
});
