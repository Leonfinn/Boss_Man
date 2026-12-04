// BOS-3500 row 193: the web's own risk-tier and review-kind option lists.
import { describe, expect, it } from "vitest";
import { REVIEW_KINDS, RISKS } from "../src/api";

describe("RISKS (row 193)", () => {
  it("lists the five risk tiers from lowest to highest", () => {
    expect(RISKS).toEqual(["trivial", "low", "medium", "high", "critical"]);
  });

  it("has no duplicate or empty tier", () => {
    expect(new Set(RISKS).size).toBe(RISKS.length);
    for (const risk of RISKS) expect(risk.length).toBeGreaterThan(0);
  });
});

describe("REVIEW_KINDS (row 193)", () => {
  it("lists the three extra review kinds in order", () => {
    expect(REVIEW_KINDS).toEqual(["security", "infra", "adversarial"]);
  });

  it("names each extra review kind once", () => {
    expect(REVIEW_KINDS).toHaveLength(3);
    expect(new Set(REVIEW_KINDS).size).toBe(REVIEW_KINDS.length);
  });
});
