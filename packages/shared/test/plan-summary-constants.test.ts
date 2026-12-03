// BOS-3401: the label and bounds a plan's owner summary is judged by (row 173 of the untested-helpers sweep).
import { describe, expect, it } from "vitest";
import { OWNER_SUMMARY_LABEL, OWNER_SUMMARY_MAX_SENTENCES, OWNER_SUMMARY_MIN_CHARS } from "../src/plan-summary.js";

describe("OWNER_SUMMARY_LABEL", () => {
  it("is the exact phrase a plan opens its summary paragraph with", () => {
    expect(OWNER_SUMMARY_LABEL).toBe("For the owner:");
  });

  it("ends with a colon and has no surrounding whitespace, so it reads at the start of a paragraph", () => {
    expect(OWNER_SUMMARY_LABEL).toBe(OWNER_SUMMARY_LABEL.trim());
    expect(OWNER_SUMMARY_LABEL.endsWith(":")).toBe(true);
    expect(OWNER_SUMMARY_LABEL).not.toMatch(/\s:$/);
  });
});

describe("OWNER_SUMMARY_MAX_SENTENCES", () => {
  it("allows three plain sentences", () => {
    expect(OWNER_SUMMARY_MAX_SENTENCES).toBe(3);
  });

  it("is a positive whole number, so a summary has at least one sentence", () => {
    expect(Number.isInteger(OWNER_SUMMARY_MAX_SENTENCES)).toBe(true);
    expect(OWNER_SUMMARY_MAX_SENTENCES).toBeGreaterThan(0);
  });
});

describe("OWNER_SUMMARY_MIN_CHARS", () => {
  it("needs 30 characters", () => {
    expect(OWNER_SUMMARY_MIN_CHARS).toBe(30);
  });

  it("is a positive whole number short enough for a real one-sentence summary", () => {
    expect(Number.isInteger(OWNER_SUMMARY_MIN_CHARS)).toBe(true);
    expect(OWNER_SUMMARY_MIN_CHARS).toBeGreaterThan(0);
    const oneSentence = "You will see one plain card per stuck job instead of finding it hours later.";
    expect(oneSentence.length).toBeGreaterThanOrEqual(OWNER_SUMMARY_MIN_CHARS);
  });

  it("still rejects a throwaway line that says nothing", () => {
    expect("It helps.".length).toBeLessThan(OWNER_SUMMARY_MIN_CHARS);
  });
});
