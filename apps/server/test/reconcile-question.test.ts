// BOS-3277 (row 135): the flagged month's card text. The card rides with the agent whose recorded figure is the
// biggest (spend-reconcile.ts reconcileQuestion), and it names who owns the check.
import { describe, expect, it } from "vitest";
import { reconcileQuestion, type ReconcileAgent, type ReconcileMonth } from "../src/services/spend-reconcile.js";

const agent = (name: string, recordedMicros: number, pricedMicros: number, flagged: boolean): ReconcileAgent => ({
  agentId: null,
  agent: name,
  recordedMicros,
  pricedMicros,
  ratio: pricedMicros > 0 ? recordedMicros / pricedMicros : null,
  unpriced: false,
  flagged,
});

const month = (agents: ReconcileAgent[]): ReconcileMonth => ({
  month: "2026-11",
  recordedMicros: agents.reduce((sum, a) => sum + a.recordedMicros, 0),
  pricedMicros: agents.reduce((sum, a) => sum + a.pricedMicros, 0),
  ratio: 3.1,
  unpriced: false,
  flagged: true,
  notTiedToRunMicros: 0,
  agents,
});

describe("reconcileQuestion", () => {
  it("names the flagged agent with the biggest recorded figure, not the first or the worst ratio", () => {
    // Three flagged agents. Quill has the worst ratio (10x) but the smallest recorded figure; Wren has the biggest
    // recorded figure (5x) and must be the one named.
    const m = month([
      agent("Quill", 3_000_000, 300_000, true),
      agent("Wren", 54_843_000, 10_968_600, true),
      agent("Moss", 9_000_000, 2_000_000, true),
      agent("Fern", 1_000_000, 1_000_000, false),
    ]);

    const text = reconcileQuestion(m);

    expect(text).toContain("Most of it is Wren: $54.84 recorded against $10.97 at list prices.");
    expect(text).not.toContain("Quill");
    expect(text).not.toContain("Moss");
  });

  it("pins the full card text", () => {
    const m = month([agent("Wren", 54_843_000, 10_968_600, true), agent("Fern", 1_000_000, 1_000_000, false)]);

    expect(reconcileQuestion(m)).toBe(
      "Nov 2026's recorded cost does not match its runs' tokens at list price: Nov 2026: $55.84 recorded, $11.97 at list prices (3.1x). The spend page says so beside its plan-use figure. " +
        "Most of it is Wren: $54.84 recorded against $10.97 at list prices. " +
        "the CEO owns this check: look at that month's cost rows, say what the cost counter did, and open a ticket for a fix if it is still live. It closes by itself once the month is back in band, or if it is still flagged a month later.",
    );
  });

  it("names the owner it is given", () => {
    const m = month([agent("Wren", 5_000_000, 1_000_000, true)]);

    expect(reconcileQuestion(m, "Marlow")).toContain("Marlow owns this check:");
  });

  it("leaves the agent line out when no agent is flagged", () => {
    const m = month([agent("Wren", 1_000_000, 1_000_000, false)]);

    const text = reconcileQuestion(m);

    expect(text).not.toContain("Most of it is");
    expect(text).toContain("Nov 2026: $1.00 recorded, $1.00 at list prices (3.1x)");
  });
});
