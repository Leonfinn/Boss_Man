// @vitest-environment jsdom
// BOS-3381: one way to show a run-derived money total. A run on a model Boss Man has no price for is stored at $0
// (BOS-3208), so a total that includes it must never read as complete.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MoneyFigure, moneyParts, moneyText, runCoverage } from "../src/components/MoneyFigure";
import type { PricedCoverage } from "../src/api";

afterEach(cleanup);

const cov = (p: Partial<PricedCoverage>): PricedCoverage => ({ runs: 0, pricedRuns: 0, unpricedRuns: 0, unpricedModels: [], unpricedTokens: 0, ...p });

describe("moneyParts / moneyText (BOS-3381)", () => {
  it("with every run priced (or no coverage) shows just the figure", () => {
    expect(moneyParts(12_340_000)).toEqual({ priced: "$12.34", note: null });
    expect(moneyParts(12_340_000, cov({ runs: 5, pricedRuns: 5 }))).toEqual({ priced: "$12.34", note: null });
  });

  it("with some unpriced runs shows the counted figure and names them, never a bare total", () => {
    const { priced, note } = moneyParts(12_340_000, cov({ runs: 5, pricedRuns: 3, unpricedRuns: 2, unpricedModels: ["kimi-k3.1-pro"] }));
    expect(priced).toBe("$12.34");
    expect(note).toBe("2 runs on kimi-k3.1-pro have no price: not counted");
    expect(moneyText(12_340_000, cov({ runs: 5, pricedRuns: 3, unpricedRuns: 2, unpricedModels: ["kimi-k3.1-pro"] }))).toBe("$12.34 counted · 2 runs on kimi-k3.1-pro have no price: not counted");
  });

  it("says a price is being looked up, not 'no price known', while Boss Man reads it from the provider (BOS-3485)", () => {
    const looking = cov({ runs: 5, pricedRuns: 3, unpricedRuns: 2, unpricedModels: ["kimi-k3.1-pro"], lookingUp: ["kimi-k3.1-pro"] });
    expect(moneyParts(12_340_000, looking).note).toBe("2 runs on kimi-k3.1-pro not counted yet: price being looked up");
    expect(moneyText(0, cov({ runs: 4, unpricedRuns: 4, unpricedModels: ["m"], lookingUp: ["m"] }))).toBe("price being looked up: cost not counted yet");
    expect(moneyText(12_340_000, cov({ runs: 3, pricedRuns: 1, unpricedRuns: 2, unpricedModels: ["ergo", "acme/ergo"], lookingUp: ["ergo"], lookingUpRuns: 1, unknownModels: ["acme/ergo"] }))).toBe("$12.34 counted · 1 run on ergo: price being looked up. 1 run on acme/ergo: no price known. Costs not counted.");
  });

  it("with no priced runs at all shows no figure, only 'no price known: cost not counted'", () => {
    const { priced, note } = moneyParts(0, cov({ runs: 78, unpricedRuns: 78, unpricedModels: ["m"] }));
    expect(priced).toBeNull();
    expect(note).toBe("no price known: cost not counted");
    expect(moneyText(0, cov({ runs: 78, unpricedRuns: 78, unpricedModels: ["m"] }))).toBe("no price known: cost not counted");
  });

  it("uses the singular for one run", () => {
    expect(moneyParts(1_000_000, cov({ runs: 2, pricedRuns: 1, unpricedRuns: 1, unpricedModels: ["x"] })).note).toBe("1 run on x has no price: not counted");
  });
});

describe("MoneyFigure render (BOS-3381)", () => {
  it("renders a bare figure when fully priced, with no extra element", () => {
    const { container } = render(<p>Spent: <MoneyFigure micros={4_500_000} coverage={cov({ runs: 3, pricedRuns: 3 })} /></p>);
    expect(container.textContent).toBe("Spent: $4.50");
  });

  it("never prints a bare total when a run has no price, and marks it", () => {
    render(<MoneyFigure micros={4_500_000} coverage={cov({ runs: 3, pricedRuns: 2, unpricedRuns: 1, unpricedModels: ["kimi"] })} />);
    const el = screen.getByTestId("money-unpriced");
    expect(el.textContent).toContain("$4.50 counted");
    expect(el.textContent).toContain("1 run on kimi has no price: not counted");
  });
});

describe("runCoverage (BOS-3381)", () => {
  it("shows the run's cost as pending, unknown and then priced as its state changes", () => {
    const run = { model: "kimi", costCheck: "skipped:no_list_price" };
    expect(moneyText(0, runCoverage({ ...run, priceLookingUp: true }))).toBe("price being looked up: cost not counted yet");
    expect(moneyText(0, runCoverage(run))).toBe("no price known: cost not counted");
    expect(moneyText(12_340_000, runCoverage({ ...run, costCheck: "ok" }))).toBe("$12.34");
  });
  it("is unpriced when the run's own check says no list price", () => {
    expect(runCoverage({ model: "kimi", costCheck: "skipped:no_list_price", inputTokens: 5, outputTokens: 6 })).toMatchObject({ unpricedRuns: 1, pricedRuns: 0, unpricedModels: ["kimi"], unpricedTokens: 11 });
  });
  it("is priced otherwise", () => {
    expect(runCoverage({ model: "opus", costCheck: "ok" })).toMatchObject({ unpricedRuns: 0, pricedRuns: 1 });
  });
});
