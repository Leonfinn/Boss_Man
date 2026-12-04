// @vitest-environment jsdom
// BOS-3377: a provider whose runs used tokens but recorded no cost (an unpriced model) is counted by the card's chart,
// so "Who used it" must not say "Not used in the last 7 days" for it: it says the runs happened but no cost was recorded.
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SourceCard } from "../src/pages/Funding";
import type { FundingStatus } from "../src/api";

const status = (over: Partial<FundingStatus>) =>
  ({
    credit: null,
    quota: [],
    windowsSeen: [],
    forecasts: {},
    daily: [
      { day: "2026-12-01", runs: 8, tokens: { total: 104_000, input: 100_000, output: 4_000, cacheRead: 0, cacheWrite: 0 }, inputTokens: 100_000, outputTokens: 4_000, costMicros: 0 },
      { day: "2026-12-02", runs: 4, tokens: { total: 62_000, input: 60_000, output: 2_000, cacheRead: 0, cacheWrite: 0 }, inputTokens: 60_000, outputTokens: 2_000, costMicros: 0 },
    ],
    byCompany: [],
    coverage: "boss_man_runs_only",
    source: { id: "s1", name: "Ollama", kind: "subscription", provider: "ollama" },
    totalSpentMicros: 0,
    unpricedRuns: { runs: 12, models: ["ollama-cloud/kimi-k3.1-pro"], tokens: 166_000 },
    whoUsedIt: { days: 7, totalTokens: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, totalMicros: 0, agents: [], projects: [], bossCalls: [] },
    ...over,
  }) as unknown as FundingStatus;

describe("Who used it on an unpriced provider (BOS-3377)", () => {
  it("says the runs happened but no cost was recorded, never 'Not used' while the chart shows runs", () => {
    render(<SourceCard s={status({})} />);
    expect(screen.queryByText("Not used in the last 7 days")).toBeNull();
    expect(screen.getByText(/12 runs in the last 7 days, but no cost recorded for them/)).toBeTruthy();
  });

  it("still says 'Not used' when there truly were no runs", () => {
    render(
      <SourceCard
        s={status({
          daily: [{ day: "2026-12-01", runs: 0, tokens: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, inputTokens: 0, outputTokens: 0, costMicros: 0 }],
          unpricedRuns: { runs: 0, models: [], tokens: 0 },
        })}
      />,
    );
    expect(screen.getByText("Not used in the last 7 days")).toBeTruthy();
  });
});
