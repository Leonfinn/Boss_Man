// BOS-3424: a Synthetic plan is tracked by its weekly allowance %, not dollars, so it carries on past 100%
// on any paid top-up credit by default. Every other source keeps the server's own default (pause).
import { describe, expect, it } from "vitest";
import { defaultQuotaOverage, FUNDING_KINDS, FUNDING_PROVIDERS } from "../src/funding.js";

describe("defaultQuotaOverage", () => {
  it("lets a Synthetic plan carry on past its weekly allowance", () => {
    expect(defaultQuotaOverage("subscription", "synthetic")).toBe("urgent");
  });

  it("leaves other plans and every non-subscription kind on the server's own default", () => {
    for (const provider of FUNDING_PROVIDERS) {
      if (provider !== "synthetic") expect(defaultQuotaOverage("subscription", provider)).toBeNull();
    }
    for (const kind of FUNDING_KINDS) {
      if (kind !== "subscription") expect(defaultQuotaOverage(kind, "synthetic")).toBeNull();
    }
  });
});
