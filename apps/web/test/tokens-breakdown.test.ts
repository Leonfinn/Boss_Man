// BOS-3428: a token figure on the Dashboard and the Development spend page counts all four kinds, cache tokens included.
import { describe, expect, it } from "vitest";
import { tokenBreakdown, tokenTotal } from "../src/tokens";

describe("tokenTotal", () => {
  it("adds the four kinds a run records", () => {
    expect(tokenTotal({ input: 8, output: 1_329, cacheRead: 2_147_755, cacheWrite: 35_039 })).toBe(2_184_131);
  });

  it("treats a missing cache figure as zero, so an older server still works", () => {
    expect(tokenTotal({ input: 1200, output: 300 })).toBe(1500);
  });
});

describe("tokenBreakdown", () => {
  it("shows the whole total with its four-way split, biggest share first", () => {
    expect(tokenBreakdown({ input: 8, output: 1_329, cacheRead: 2_147_755, cacheWrite: 35_039 })).toBe(
      "2.2M tokens: 2.1M cached read · 35.0k cached write · 1.3k output · 8 input",
    );
  });

  it("says a small all-cache total as the cache read it is", () => {
    expect(tokenBreakdown({ input: 0, output: 0, cacheRead: 100_000, cacheWrite: 0 })).toBe(
      "100.0k tokens: 100.0k cached read · 0 cached write · 0 output · 0 input",
    );
  });
});
