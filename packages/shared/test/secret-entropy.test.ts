import { describe, expect, it } from "vitest";
import { entropy } from "../src/secret-rules.mjs";

// Made-up strings only: this file must never hold a real token.
describe("entropy (BOS-2951)", () => {
  it("is zero for the empty string and for a single repeated character", () => {
    expect(entropy("")).toBe(0);
    expect(entropy("a")).toBe(0);
    expect(entropy("aaaaaaaaaaaaaaaa")).toBe(0);
  });

  it("is one bit per character when two characters are equally common", () => {
    expect(entropy("ab")).toBeCloseTo(1, 12);
    expect(entropy("aabb")).toBeCloseTo(1, 12);
    expect(entropy("aaaaabbbbb")).toBeCloseTo(1, 12);
  });

  it("is log2(n) when n different characters are used equally often", () => {
    const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
    for (const n of [2, 4, 8, 16, 32]) {
      expect(entropy(alphabet.slice(0, n))).toBeCloseTo(Math.log2(n), 12);
    }
  });

  it("matches the Shannon value for an uneven split", () => {
    expect(entropy("aaab")).toBeCloseTo(0.8112781244591328, 12);
    expect(entropy("abcabcabc")).toBeCloseTo(Math.log2(3), 12);
  });

  it("depends only on how often each character appears, not on their order", () => {
    expect(entropy("abcabc")).toBeCloseTo(entropy("aabbcc"), 12);
    expect(entropy("aabbccdd")).toBeCloseTo(entropy("ddccbbaa"), 12);
  });

  it("stays the same when the same text is repeated", () => {
    expect(entropy("aabbccdd")).toBeCloseTo(entropy("aabbccddaabbccdd"), 12);
  });

  it("treats case, spaces and punctuation as ordinary distinct characters", () => {
    expect(entropy("aA")).toBeCloseTo(1, 12);
    expect(entropy("    ")).toBe(0);
    expect(entropy("a b ")).toBeCloseTo(1.5, 12);
  });

  it("is highest when all characters differ and lowest when all are the same", () => {
    const allSame = entropy("aaaaaaaa");
    const mixed = entropy("aabbccdd");
    const allDifferent = entropy("abcdefgh");
    expect(allSame).toBe(0);
    expect(mixed).toBeGreaterThan(allSame);
    expect(allDifferent).toBeGreaterThan(mixed);
    expect(allDifferent).toBeCloseTo(Math.log2(8), 12);
  });

  it("separates a varied made-up token from a repeated one around the rules' 3.5-bit filter", () => {
    // The token rules keep a value only when entropy(v) > 3.5.
    expect(entropy("aB3dE5gH7jK9mN1pQ3sT5vX7zC2fG4hJ6kL8")).toBeGreaterThan(3.5);
    expect(entropy("abcabcabcabcabcabcabcabcabcabcabcabc")).toBeLessThan(3.5);
    expect(entropy("x".repeat(64))).toBeLessThan(3.5);
  });

  it("never returns less than zero or more than log2 of the string's length", () => {
    for (const text of ["a", "ab", "aabb", "aaab", "Mississippi", "0123456789abcdef"]) {
      const h = entropy(text);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThanOrEqual(Math.log2(text.length) + 1e-12);
    }
  });
});
