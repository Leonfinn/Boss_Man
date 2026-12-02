import { describe, expect, it } from "vitest";
import { NOTIFY_LEVELS } from "../src/notify.js";

describe("NOTIFY_LEVELS (row 130)", () => {
  it("is the four-rung ladder note, flag, page, ask, quietest first", () => {
    expect(NOTIFY_LEVELS).toEqual(["note", "flag", "page", "ask"]);
  });

  it("has four entries, each a lowercase word, all unique", () => {
    expect(NOTIFY_LEVELS).toHaveLength(4);
    for (const level of NOTIFY_LEVELS) {
      expect(level).toMatch(/^[a-z]+$/);
    }
    expect(new Set(NOTIFY_LEVELS).size).toBe(NOTIFY_LEVELS.length);
  });

  it("keeps note at the bottom and ask (needs an answer) at the top", () => {
    expect(NOTIFY_LEVELS[0]).toBe("note");
    expect(NOTIFY_LEVELS[NOTIFY_LEVELS.length - 1]).toBe("ask");
  });
});
