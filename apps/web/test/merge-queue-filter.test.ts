import { describe, expect, it } from "vitest";
import { filterWords, matchesFilter, searchableText, shownCountText, shownOfTotalText } from "../src/merge-queue-filter";

describe("filterWords", () => {
  it("is empty for empty or all-space text", () => {
    expect(filterWords("")).toEqual([]);
    expect(filterWords("   \t ")).toEqual([]);
  });
  it("splits on runs of spaces and trims the ends", () => {
    expect(filterWords("  3379   george ")).toEqual(["3379", "george"]);
  });
  it("lower-cases every word", () => {
    expect(filterWords("BOS-3379 George")).toEqual(["bos-3379", "george"]);
  });
});

describe("searchableText", () => {
  it("joins ref, title and agent with spaces, lower-cased", () => {
    expect(searchableText("BOS-1", "Fix The Thing", "George")).toBe("bos-1 fix the thing george");
  });
  it("leaves out null, undefined and empty parts", () => {
    expect(searchableText(null, "Title", null)).toBe("title");
    expect(searchableText("BOS-2", undefined, "Ann")).toBe("bos-2 ann");
    expect(searchableText("", "", "")).toBe("");
    expect(searchableText(null, null, null)).toBe("");
  });
});

describe("matchesFilter", () => {
  const text = searchableText("BOS-3379", "Merge queue search", "George");
  it("matches when no words are typed", () => {
    expect(matchesFilter([], text)).toBe(true);
    expect(matchesFilter([], "")).toBe(true);
  });
  it("matches when every word is present, in any order", () => {
    expect(matchesFilter(["3379", "george"], text)).toBe(true);
    expect(matchesFilter(["george", "bos-3379"], text)).toBe(true);
  });
  it("fails when one word is missing", () => {
    expect(matchesFilter(["3379", "ann"], text)).toBe(false);
  });
  it("ignores case when the words come from filterWords", () => {
    expect(matchesFilter(filterWords("GEORGE Search"), text)).toBe(true);
  });
});

describe("shownCountText", () => {
  it("shows just the total when every row is shown", () => {
    expect(shownCountText(0, 0)).toBe("0");
    expect(shownCountText(1, 1)).toBe("1");
    expect(shownCountText(12, 12)).toBe("12");
  });
  it("reads 'x of y' when a filter hides rows", () => {
    expect(shownCountText(0, 5)).toBe("0 of 5");
    expect(shownCountText(1, 12)).toBe("1 of 12");
    expect(shownCountText(3, 12)).toBe("3 of 12");
  });
});

describe("shownOfTotalText", () => {
  it("always reads 'x of y'", () => {
    expect(shownOfTotalText(0, 0)).toBe("0 of 0");
    expect(shownOfTotalText(1, 1)).toBe("1 of 1");
    expect(shownOfTotalText(3, 12)).toBe("3 of 12");
  });
});
