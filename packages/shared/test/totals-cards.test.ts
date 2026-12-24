// BOS-3472: the one reconciliation test across every owner-facing totals card. Each TOTALS_CARDS entry's builder runs on its
// made-up fixture: the parts plus the leftover are the total, and a part measured somewhere else is apart, never subtracted.
import { describe, expect, it } from "vitest";
import { breakdown, leftoverLine, mostlyNotItemisedText } from "../src/breakdown.js";
import { boardLaneBreakdown, byCompanyBreakdown, FIGURES_READING_FILES, TOTALS_CARDS, whoUsedItBreakdown } from "../src/totals-cards.js";

const sum = (vs: number[]) => vs.reduce((a, b) => a + b, 0);

describe("TOTALS_CARDS", () => {
  it("lists every owner-facing total with parts the design names", () => {
    expect(TOTALS_CARDS.map((c) => c.key)).toEqual(expect.arrayContaining(["disk", "funding-tokens", "funding-by-company", "funding-who-used-it", "spend-page", "dashboard-spend", "board-lanes"]));
    expect(new Set(TOTALS_CARDS.map((c) => c.key)).size).toBe(TOTALS_CARDS.length);
  });

  for (const c of TOTALS_CARDS) {
    it(`${c.key}: the parts plus the leftover are the total`, () => {
      const b = c.fixture();
      expect(b.sum).toBe(sum(b.parts.map((p) => p.value)));
      expect(b.sum + b.remainder).toBe(b.total);
      // A negative leftover is an overlap, never clipped to 0.
      expect(b.overlap).toBe(b.remainder < 0 ? -b.remainder : 0);
      // A plan's own reading also holds use outside Boss Man, which the card says in the same line (BOS-4674).
      expect(b.remainderLabel).toBe(c.key === "funding-week-by-company" ? "Outside Boss Man or not itemised" : "Not itemised");
    });
  }

  for (const c of TOTALS_CARDS.filter((x) => x.elsewhere)) {
    it(`${c.key}: a part measured somewhere else is listed apart and not subtracted`, () => {
      const plain = c.fixture();
      const b = c.elsewhere!.build();
      const part = b.apart.find((p) => p.key === c.elsewhere!.key);
      expect(part, "the elsewhere part is listed apart").toBeDefined();
      expect(part!.value).toBeGreaterThan(0);
      expect(b.parts.some((p) => p.key === c.elsewhere!.key)).toBe(false);
      expect(b.remainder).toBe(b.total - sum(b.parts.map((p) => p.value)));
      if (plain.total === b.total) expect(b.remainder).toBe(plain.remainder);
    });
  }

  it("at least the disk card and the Funding token figure have an elsewhere fixture", () => {
    expect(TOTALS_CARDS.filter((c) => c.elsewhere).map((c) => c.key)).toEqual(expect.arrayContaining(["disk", "funding-tokens"]));
  });

  it("every card's files exist as repo paths and the reading list names the shared pieces", () => {
    for (const c of TOTALS_CARDS) for (const f of c.files) expect(f).toMatch(/^(apps|packages)\/[\w-]+\/src\//);
    expect(FIGURES_READING_FILES).toEqual(expect.arrayContaining(["packages/shared/src/breakdown.ts", "packages/shared/src/totals-cards.ts", "apps/web/src/components/Breakdown.tsx"]));
  });
});

// The gaps main's cards hid (the "fails on main" proof, in made-up figures with main's arithmetic).
describe("the gaps the register makes visible", () => {
  it("Who used it: a cost row with no run is in the total but in no agent; the card now says so", () => {
    const b = whoUsedItBreakdown(
      { totalTokens: { total: 0 }, totalMicros: 1_000, agents: [{ id: "a", name: "Ada", tokens: { total: 0 }, costMicros: 600 }], projects: [], bossCalls: [] },
      "agents",
    );
    // Main showed Ada at 60% and nothing else: the shares added to 60%.
    expect(b.remainder).toBe(400);
    expect(leftoverLine(b)).toMatchObject({ kind: "remainder", label: "Not itemised", value: 400, mostly: true });
  });

  it("by company: a subscription's Boss Man calls are a part, so the company rows reconcile with the source's tokens", () => {
    const b = byCompanyBreakdown([{ companyId: "c", name: "Fernleaf", tokens: { total: 900 }, costMicros: 0 }], true, { totalTokens: { total: 1_000 }, totalMicros: 0, bossCalls: [{ caller: "x", label: "x", tokens: { total: 100 }, costMicros: 0 }] });
    expect(b.remainder).toBe(0);
    expect(leftoverLine(b)).toBeNull();
  });

  it("board: done tasks not loaded are their own part, so Show N agrees with the lane headings", () => {
    const b = boardLaneBreakdown([{ key: "done", label: "Done", count: 20 }], 180);
    expect(b.total).toBe(200);
  });
});

describe("leftoverLine", () => {
  const p = (key: string, value: number) => ({ key, label: key, value });
  it("shows nothing when the parts cover the total to within a unit", () => {
    expect(leftoverLine(breakdown(100, [p("a", 100)]))).toBeNull();
    expect(leftoverLine(breakdown(100, [p("a", 99.9999)]))).toBeNull();
  });
  it("says Not itemised for a leftover and Overlap when the parts come to more", () => {
    expect(leftoverLine(breakdown(100, [p("a", 90)]))).toMatchObject({ kind: "remainder", label: "Not itemised", value: 10, mostly: false });
    expect(leftoverLine(breakdown(100, [p("a", 130)]))).toMatchObject({ kind: "overlap", label: "Overlap", value: 30, mostly: false });
  });
  it("a leftover over 25% of the total gets its own 'most of this is not itemised' line", () => {
    const b = breakdown(100, [p("a", 70)]);
    expect(leftoverLine(b)?.mostly).toBe(true);
    expect(mostlyNotItemisedText(b, String)).toBe("Most of this is not itemised: 30 of 100 is not broken down above.");
    expect(leftoverLine(breakdown(100, [p("a", 75)]))?.mostly).toBe(false);
  });
});
