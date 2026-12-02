// @vitest-environment jsdom
// BOS-3385: the "tokens per day" chart counts the runs the account served, says which zone cuts the days, and
// shows runs with no account record apart instead of adding them to the agent's configured account.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FundingCards } from "../src/pages/Funding";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const source = { id: "s1", name: "Claude Max", kind: "subscription", provider: "anthropic" };
const status = (extra: object) => ({
  source,
  credit: null,
  quota: [],
  windowsSeen: [],
  forecasts: {},
  daily: [{ day: "2026-12-02", runs: 0, inputTokens: 0, outputTokens: 0, costMicros: 0 }],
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
      "/api/funding-sources/s1/status": status({ daily: [{ day: "2026-12-02", runs: 3, inputTokens: 900, outputTokens: 100, costMicros: 0 }] }),
    });
    render(<FundingCards />);
    expect(await screen.findByText(/Counts the runs this account served\. Days follow the server's time zone \(Europe\/London\)\./)).toBeTruthy();
    expect(screen.queryByText(/Account not recorded/)).toBeNull();
  });

  it("shows runs with no account record apart, even on a card whose bars are empty", async () => {
    stubFetchByUrl({
      "/api/funding-sources": [source],
      "/api/secrets": [],
      "/api/funding-sources/s1/status": status({ notRecorded: { runs: 1, tokens: 330 } }),
    });
    render(<FundingCards />);
    expect(await screen.findByText(/Account not recorded: 1 run, 330 tokens in the last 7 days, set to pay from this account but not counted above\./)).toBeTruthy();
  });
});
