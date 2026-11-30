// BOS-3058 (background lane): the two pure helpers behind every owner-answer quote. `day` renders a
// Date as a UTC "YYYY-MM-DD HH:MM" stamp; `clip` redacts secrets, collapses whitespace, trims, then
// cuts long text with an ellipsis. No database and no clock: every value is passed in.
import { describe, expect, it } from "vitest";
import { clip, day } from "../src/services/owner-answers.js";

describe("day: a UTC YYYY-MM-DD HH:MM stamp", () => {
  it("drops seconds and turns the T into a space", () => {
    expect(day(new Date("2026-11-30T09:05:42.123Z"))).toBe("2026-11-30 09:05");
  });

  it("reads the instant in UTC, not the string's own offset", () => {
    expect(day(new Date("2026-11-30T23:05:00-02:00"))).toBe("2026-12-01 01:05");
  });

  it("zero-pads month, day, hour and minute", () => {
    expect(day(new Date("2026-01-02T03:04:00Z"))).toBe("2026-01-02 03:04");
  });

  it("gives the same stamp for the same instant written in different offsets", () => {
    expect(day(new Date("2026-06-01T00:00:00Z"))).toBe(day(new Date("2026-05-31T20:00:00-04:00")));
  });
});

describe("clip: redact, collapse, trim, then cut", () => {
  it("collapses runs of whitespace and trims the ends", () => {
    expect(clip("  hello \n\t  world  ", 200)).toBe("hello world");
  });

  it("returns text shorter than n whole", () => {
    expect(clip("hi", 5)).toBe("hi");
  });

  it("returns text of exactly n characters whole", () => {
    expect(clip("abcde", 5)).toBe("abcde");
  });

  it("cuts longer text to n-1 characters plus an ellipsis, so the result is n long", () => {
    expect(clip("abcdef", 5)).toBe("abcd…");
    expect(clip("abcdef", 5)).toHaveLength(5);
  });

  it("counts after collapsing, so padded text that fits comes back whole", () => {
    // Nine raw characters, but "a b" after collapsing and trimming is three.
    expect(clip("  a   b  ", 3)).toBe("a b");
  });

  describe("redacts secrets before it collapses and cuts", () => {
    it("redacts an sk- token", () => {
      expect(clip("my key is sk-abcdefghijklmnop1234 ok", 200)).toBe("my key is sk-[redacted] ok");
    });

    it("redacts a Bearer token", () => {
      expect(clip("auth Bearer abc.def-123_ghi ok", 200)).toBe("auth Bearer [redacted] ok");
    });

    it("redacts a password= value", () => {
      expect(clip("login password=hunter2secret now", 200)).toBe("login password=[redacted] now");
    });

    it("never leaks a secret when the cut lands inside it", () => {
      const out = clip("sk-abcdefghijklmnop1234", 5);
      expect(out).not.toContain("abcdefghijklmnop");
      expect(out).toHaveLength(5);
      expect(out.endsWith("…")).toBe(true);
    });
  });
});
