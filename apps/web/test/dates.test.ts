// BOS-3138 (BOS-3052 P5, P16): "until" and "Blocked until" dates in words, never a numeric date and never seconds.
import { describe, expect, it } from "vitest";
import { dayAndTimeWords, dayWords } from "../src/dates";

describe("until dates in words (BOS-3138)", () => {
  it("a day is '1 Dec', not '12/1/2026' (which reads as 1 December or 12 January)", () => {
    expect(dayWords("2026-12-01T09:00:00Z", new Date("2026-06-01T12:00:00Z"))).toBe("1 Dec");
  });

  it("a day and time has no seconds", () => {
    const at = new Date(2026, 11, 2, 17, 37, 53);
    const words = dayAndTimeWords(at.toISOString(), new Date(2026, 5, 1));
    // The time is in the machine's locale (a 12- or 24-hour clock), so only the few fixed parts are asserted.
    expect(words).toMatch(/^2 Dec, .*37( (AM|PM))?$/);
    expect(words).not.toMatch(/\b53\b/);
  });

  it("a date in another year names the year, so the day is never alone and wrong", () => {
    const now = new Date(2026, 5, 1);
    const at = new Date(2027, 0, 5, 8, 0);
    expect(dayWords(at.toISOString(), now)).toBe("5 Jan 2027");
    expect(dayAndTimeWords(at.toISOString(), now)).toMatch(/^5 Jan 2027, .*00( (AM|PM))?$/);
  });
});
