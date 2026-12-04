// @vitest-environment jsdom
// BOS-3385: the "tokens per day" chart counts the runs the account served, says which zone cuts the days, and
// shows runs with no account record apart instead of adding them to the agent's configured account.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FundingCards } from "../src/pages/Funding";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const source = { id: "s1", name: "Claude Max", kind: "subscription", provider: "anthropic" };
/** A four-kind token object (BOS-3425); kinds left out are 0. */
const tokens = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite });
const status = (extra: object) => ({
  source,
  credit: null,
  quota: [],
  windowsSeen: [],
  forecasts: {},
  daily: [{ day: "2026-12-02", runs: 0, tokens: tokens(0, 0), inputTokens: 0, outputTokens: 0, costMicros: 0 }],
  totalSpentMicros: 0,
  coverage: "boss_man_runs_only",
  timeZone: "Europe/London",
  ...extra,
});

describe("Funding card: tokens per day", () => {
  it("names the time zone and what the bars count", async () => {
    stubFetchByUrl({
      "/api/funding-sources": [source],
      "/api/secrets": [],
      "/api/funding-sources/s1/status": status({ daily: [{ day: "2026-12-02", runs: 3, tokens: tokens(900, 100), inputTokens: 900, outputTokens: 100, costMicros: 0 }] }),
    });
    render(<FundingCards />);
    expect(await screen.findByText(/Counts the runs this account served, cache reads and writes included\. Days follow the server's time zone \(Europe\/London\)\./)).toBeTruthy();
    expect(screen.queryByText(/Account not recorded/)).toBeNull();
  });

  // BOS-3425: the card's token figure adds all four kinds, so it includes cache reads and writes (more than 99% of a
  // Claude run's tokens) and is not 100 times too low next to the plan's usage % and list price. The breakdown is shown.
  it("adds cache reads and writes into the card's token total, with the breakdown shown", async () => {
    stubFetchByUrl({
      "/api/funding-sources": [source],
      "/api/secrets": [],
      "/api/funding-sources/s1/status": status({
        daily: [{ day: "2026-12-02", runs: 30, tokens: tokens(4_000_000, 4_000_000, 1_800_000_000, 60_000_000), inputTokens: 4_000_000, outputTokens: 4_000_000, costMicros: 0 }],
        byCompany: [{ companyId: "c1", name: "Boss Man Co", runs: 30, tokens: tokens(4_000_000, 4_000_000, 1_800_000_000, 60_000_000), costMicros: 0 }],
      }),
    });
    const { container } = render(<FundingCards />);
    await waitFor(() => expect(container.textContent).toContain("tokens in the last 7 days"));
    const text = container.textContent ?? "";
    // The headline figure is the whole 1.868B, not 8M of input+output alone.
    expect(text).toContain("1,868,000,000 (1.9B)");
    // The breakdown lets the figure be checked against the plan's usage and list price.
    expect(text).toContain("1.8B cached read · 60M cached write · 4M output · 4M input");
    // The by-company row agrees with the headline (same runs, same four kinds).
    expect(text).toContain("1.9B tokens · 30 runs");
  });

  it("shows runs with no account record apart, even on a card whose bars are empty", async () => {
    stubFetchByUrl({
      "/api/funding-sources": [source],
      "/api/secrets": [],
      "/api/funding-sources/s1/status": status({ notRecorded: { runs: 1, tokens: tokens(330, 0) } }),
    });
    render(<FundingCards />);
    expect(await screen.findByText(/Account not recorded: 1 run, 330 tokens in the last 7 days, set to pay from this account but not counted above\./)).toBeTruthy();
  });
});
