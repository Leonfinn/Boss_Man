import { describe, expect, it } from "vitest";
import { cleanRecommendedWhy, effectiveRecommendation, RECOMMENDED_WHY_MAX, recommendedMissingFromOptions, recommendedWhyLine, taggedRecommendation, whyUnderRecommended } from "../src/recommended-why.js";

// BOS-3849: the one place that decides which button is "Recommended" and how its Why line reads, for the Decisions page,
// the Dashboard's short line, the phone's Approve message and the agents' lists.
describe("cleanRecommendedWhy", () => {
  it("is one line of at most 160 characters", () => {
    expect(RECOMMENDED_WHY_MAX).toBe(160);
    expect(cleanRecommendedWhy("  The merge line is\nquiet,   so now is cheapest.  ")).toBe("The merge line is quiet, so now is cheapest.");
    expect(cleanRecommendedWhy("x".repeat(160))).toBe("x".repeat(160));
    const cut = cleanRecommendedWhy("y".repeat(161))!;
    expect(cut).toHaveLength(160);
    expect(cut.endsWith("…")).toBe(true);
  });

  it("is null for nothing, blank or not text, and drops a typed 'Why:' so the line never reads 'Why: Why: …'", () => {
    for (const v of [undefined, null, "", "  \n ", 42, {}]) expect(cleanRecommendedWhy(v)).toBeNull();
    expect(cleanRecommendedWhy("Why: it is quiet")).toBe("it is quiet");
    expect(cleanRecommendedWhy("why:")).toBeNull();
  });

  it("never cuts an emoji in half before the ellipsis", () => {
    expect(cleanRecommendedWhy(`${"a".repeat(158)}😀b`)).toBe(`${"a".repeat(158)}…`);
  });
});

describe("taggedRecommendation", () => {
  it("tags the recommended answer of a card with two or more buttons", () => {
    expect(taggedRecommendation({ options: ["Yes", "No"], recommendedOption: "No" })).toBe("No");
  });

  it("tags nothing on a card with one button, or when the answer is not among the buttons", () => {
    expect(taggedRecommendation({ options: ["Got it"], recommendedOption: "Got it" })).toBeNull();
    expect(taggedRecommendation({ options: ["Yes", "No"], recommendedOption: "Maybe" })).toBeNull();
    expect(taggedRecommendation({ options: ["Yes", "No"], recommendedOption: null })).toBeNull();
    expect(taggedRecommendation({ options: [], recommendedOption: "Yes" })).toBeNull();
    expect(taggedRecommendation({ options: null, recommendedOption: "Yes" })).toBeNull();
  });
});

describe("recommendedWhyLine", () => {
  const card = { options: ["Yes", "No"], recommendedOption: "Yes" };

  it("reads 'Why: …'", () => {
    expect(recommendedWhyLine({ ...card, recommendedWhy: "The cheaper one." })).toBe("Why: The cheaper one.");
  });

  it("is null for a card with no reason, with one button, or with no tagged button", () => {
    expect(recommendedWhyLine(card)).toBeNull();
    expect(recommendedWhyLine({ ...card, recommendedWhy: "  " })).toBeNull();
    expect(recommendedWhyLine({ options: ["Got it"], recommendedOption: "Got it", recommendedWhy: "Reason" })).toBeNull();
    expect(recommendedWhyLine({ ...card, recommendedOption: "Maybe", recommendedWhy: "Reason" })).toBeNull();
  });
});

describe("recommendedMissingFromOptions", () => {
  it("is true only for an answer that is no button of a card that has buttons", () => {
    expect(recommendedMissingFromOptions({ options: ["Yes", "No"], recommendedOption: "Maybe" })).toBe(true);
    expect(recommendedMissingFromOptions({ options: ["Yes", "No"], recommendedOption: "Yes" })).toBe(false);
    expect(recommendedMissingFromOptions({ options: ["Got it"], recommendedOption: "Got it" })).toBe(false);
    expect(recommendedMissingFromOptions({ options: [], recommendedOption: "Yes" })).toBe(false);
    expect(recommendedMissingFromOptions({ options: ["Yes"], recommendedOption: null })).toBe(false);
  });
});

describe("effectiveRecommendation and whyUnderRecommended", () => {
  const perm = { kind: "permission", options: ["Allow once", "Deny"], recommendedOption: "Deny", recommendedWhy: "Reaches outside the checkout." };

  it("follows the CEO's advice on a permission card and hides Boss Man's Why under it", () => {
    const d = { ...perm, context: { advice: { state: "advised", recommendation: "allow" } } };
    const eff = effectiveRecommendation(d);
    expect(eff).toEqual({ option: "Allow once", rule: "Deny" });
    expect(whyUnderRecommended(d, eff.option)).toBeNull();
  });

  it("keeps Boss Man's Why under its own answer when the CEO agrees or has not advised", () => {
    expect(whyUnderRecommended(perm, "Deny")).toBe("Why: Reaches outside the checkout.");
    const agree = { ...perm, recommendedOption: "Allow once", context: { advice: { state: "advised", recommendation: "allow" } } };
    expect(effectiveRecommendation(agree)).toEqual({ option: "Allow once", rule: null });
    expect(whyUnderRecommended(agree, "Allow once")).toBe("Why: Reaches outside the checkout.");
  });
});
