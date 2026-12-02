// reconcileLine (spend-reconcile.ts): the one-line month summary on the spend card, built from a hand-made ReconcileMonth.
import { describe, expect, it } from "vitest";
import { reconcileLine, type ReconcileMonth } from "../src/services/spend-reconcile.js";

const month = (over: Partial<ReconcileMonth> = {}): ReconcileMonth => ({
  month: "2026-11",
  recordedMicros: 54_843_000_000,
  pricedMicros: 17_500_000_000,
  ratio: 3.134,
  unpriced: false,
  flagged: true,
  notTiedToRunMicros: 0,
  agents: [],
  ...over,
});

describe("reconcileLine", () => {
  it("writes the month name, both figures in dollars and the ratio to one decimal", () => {
    expect(reconcileLine(month())).toBe("Nov 2026: $54843.00 recorded, $17500.00 at list prices (3.1x)");
  });

  it("says 'no tokens priced' instead of a ratio when the ratio is null", () => {
    const line = reconcileLine(month({ recordedMicros: 2_000_000, pricedMicros: 0, ratio: null }));
    expect(line).toBe("Nov 2026: $2.00 recorded, $0.00 at list prices (no tokens priced)");
    expect(line).not.toContain("null");
    expect(line).not.toContain("NaN");
  });

  it("still prints a ratio of 0 as 0.0x, not as 'no tokens priced'", () => {
    expect(reconcileLine(month({ recordedMicros: 0, pricedMicros: 5_000_000, ratio: 0 }))).toBe("Nov 2026: $0.00 recorded, $5.00 at list prices (0.0x)");
  });

  it("maps every month number to its three-letter name, January and December included", () => {
    expect(reconcileLine(month({ month: "2027-01" }))).toMatch(/^Jan 2027: /);
    expect(reconcileLine(month({ month: "2026-02" }))).toMatch(/^Feb 2026: /);
    expect(reconcileLine(month({ month: "2026-12" }))).toMatch(/^Dec 2026: /);
  });

  it("rounds dollars to cents and the ratio to one decimal", () => {
    expect(reconcileLine(month({ recordedMicros: 1_234_567, pricedMicros: 999_999, ratio: 1.2345 }))).toBe("Nov 2026: $1.23 recorded, $1.00 at list prices (1.2x)");
  });

  it("does not look at the agents list or the flag", () => {
    const plain = reconcileLine(month({ flagged: false, agents: [] }));
    const busy = reconcileLine(month({ flagged: true, agents: [{ agentId: "a1", agent: "Kit", recordedMicros: 1, pricedMicros: 1, ratio: 1, unpriced: false, flagged: true }] }));
    expect(busy).toBe(plain);
  });
});
