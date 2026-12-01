import { describe, expect, it } from "vitest";
import { CHECK_TOOLS, NO_CHECK, STANDARD_CHECKS } from "../src/checks.js";

const ALL_PRESETS = [...STANDARD_CHECKS, NO_CHECK];

describe("merge check presets (R57)", () => {
  it("gives every preset a unique id", () => {
    const ids = ALL_PRESETS.map((preset) => preset.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("only asks the runner for tools it knows about", () => {
    for (const preset of ALL_PRESETS) {
      for (const tool of preset.needs) {
        expect(CHECK_TOOLS, `${preset.id} needs ${tool}`).toContain(tool);
      }
    }
  });

  it("merges the Nothing preset with no command", () => {
    expect(NO_CHECK.command).toBeNull();
    expect(NO_CHECK.needs).toEqual([]);
  });

  it("describes every preset in plain words", () => {
    for (const preset of ALL_PRESETS) {
      expect(preset.plain.trim(), `${preset.id} plain`).not.toBe("");
    }
  });
});
