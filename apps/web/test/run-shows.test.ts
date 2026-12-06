// BOS-3562 row 215: the Run page's "Show" choices and their labels.
import { describe, expect, it } from "vitest";
import { RUN_SHOWS, parseRunShow } from "../src/run-find";

describe("RUN_SHOWS (row 215)", () => {
  it("lists every choice with its label in page order", () => {
    expect(RUN_SHOWS).toEqual([
      { value: "all", label: "Everything" },
      { value: "messages", label: "Messages" },
      { value: "tools", label: "Tool calls" },
      { value: "problems", label: "Problems" },
    ]);
  });

  it("has no repeated value or label, and no blank label", () => {
    expect(new Set(RUN_SHOWS.map((s) => s.value)).size).toBe(RUN_SHOWS.length);
    expect(new Set(RUN_SHOWS.map((s) => s.label)).size).toBe(RUN_SHOWS.length);
    for (const s of RUN_SHOWS) expect(s.label.trim()).not.toBe("");
  });

  it("round-trips every choice through the page link", () => {
    for (const s of RUN_SHOWS) {
      expect(parseRunShow(new URLSearchParams({ show: s.value }))).toBe(s.value);
    }
  });
});
