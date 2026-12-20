import { describe, expect, it } from "vitest";
import { TRACE_CLIP, TRACE_KIND_WORD, TraceKind } from "../src/thinking.js";

// Row 209 of the BOS-3516 helper sweep: the trace clip sizes and the one label per step kind.
// The sentence and headline builders in the same file are covered elsewhere; these tables were not.

describe("TRACE_CLIP", () => {
  it("keeps 2,000 characters of reasoning and clips tool input and output harder", () => {
    expect(TRACE_CLIP).toEqual({ reasoning: 2_000, input: 300, output: 500 });
  });

  it("keeps reasoning longest and every limit a positive whole number", () => {
    expect(TRACE_CLIP.reasoning).toBeGreaterThan(TRACE_CLIP.output);
    expect(TRACE_CLIP.output).toBeGreaterThan(TRACE_CLIP.input);
    for (const value of Object.values(TRACE_CLIP)) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThan(0);
    }
  });
});

describe("TRACE_KIND_WORD", () => {
  it("names every trace kind exactly once, in the enum's order", () => {
    expect(Object.keys(TRACE_KIND_WORD)).toEqual(TraceKind.options);
    expect(Object.keys(TRACE_KIND_WORD)).toEqual(["reasoning", "look", "action", "command", "other"]);
  });

  it("gives each kind a short, plain, capitalised label", () => {
    for (const [kind, word] of Object.entries(TRACE_KIND_WORD)) {
      expect(word.trim()).not.toBe("");
      expect(word).not.toBe(kind);
      expect(word[0]).toBe(word[0]!.toUpperCase());
      expect(word.length).toBeLessThanOrEqual(12);
    }
  });

  it("uses a different label for every kind", () => {
    expect(new Set(Object.values(TRACE_KIND_WORD)).size).toBe(Object.values(TRACE_KIND_WORD).length);
  });
});
