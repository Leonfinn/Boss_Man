// The refusal strings an outside-service ticket gets when its "pass" is only a receipt or an unread count
// (BOS-2598, BOS-2740, BOS-2741). The gate functions themselves are covered by host-fact-gate.test.ts; these
// tests pin what each string tells the author to do.
import { describe, expect, it } from "vitest";
import { OWNER_TEXT_RECEIPT_REFUSAL, RECEIPT_REFUSAL, ZERO_ERRORS_REFUSAL } from "../src/services/host-fact-gate.js";

describe("RECEIPT_REFUSAL", () => {
  it("names a receipt as not the outcome", () => {
    expect(RECEIPT_REFUSAL).toContain("receipt, not the outcome");
  });

  it("points at Blocked and schedule_check", () => {
    expect(RECEIPT_REFUSAL).toContain("Blocked");
    expect(RECEIPT_REFUSAL).toContain("schedule_check");
  });
});

describe("ZERO_ERRORS_REFUSAL", () => {
  it("asks for a read date", () => {
    expect(ZERO_ERRORS_REFUSAL).toContain("read date");
    expect(ZERO_ERRORS_REFUSAL.toLowerCase()).toContain("quote the date");
  });

  it("names lastDownloaded as the Search Console reading", () => {
    expect(ZERO_ERRORS_REFUSAL).toContain("lastDownloaded");
  });
});

describe("OWNER_TEXT_RECEIPT_REFUSAL", () => {
  it("starts by saying it was Not sent", () => {
    expect(OWNER_TEXT_RECEIPT_REFUSAL.startsWith("Not sent.")).toBe(true);
  });

  it("names the Outside-service readings wiki page", () => {
    expect(OWNER_TEXT_RECEIPT_REFUSAL).toContain('wiki page "Outside-service readings"');
  });
});
