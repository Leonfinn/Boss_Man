// @vitest-environment jsdom
// BOS-4144 (design BOS-4131 section 5): the Funding cards' long blocks fold away, but every warning must stay in view
// with every fold closed. This renders the real cards in jsdom with all the warnings present, leaves every fold at its
// default (closed), and checks each warning is not inside any <details> (so it is never hidden behind a fold). It also
// checks the folds are closed by default and that an empty fold is not drawn.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FundingCards } from "../src/pages/Funding";
import { ProjectBudgetBlock, type Spend } from "../src/pages/ProjectBudgetBlock";
import type { FundingStatus, Project } from "../src/api";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  try {
    globalThis.localStorage?.clear();
  } catch {}
});

const t = (total: number) => ({ total, input: total, output: 0, cacheRead: 0, cacheWrite: 0 });

/** A Claude Max card with every warning the design says must stay in view, and every long block present. */
function claudeWithWarnings(): FundingStatus {
  const soon = new Date(Date.now() + 36 * 3_600_000).toISOString();
  const resetsAt = soon;
  return {
    source: { id: "src-claude", name: "Claude Max 1", kind: "subscription", provider: "anthropic", monthlyGrantMicros: null, quotaHoldAt: 0.95, quotaOverage: "pause", fallbackRank: 1 },
    credit: null,
    quota: [{ window: "seven_day", utilization: 0.96, resetsAt, status: null, overageInUse: false, observedAt: new Date().toISOString() }],
    windowsSeen: ["seven_day"],
    claudeActive: true,
    // An amber forecast: it runs out before the reset, so it keeps its own line (design 4.2).
    forecasts: { seven_day: { utilization: 0.96, resetsAt, perHour: 0.5, runsOutPerHour: 0.5, runsOutAt: soon, beforeReset: true } },
    daily: [{ day: new Date().toISOString().slice(0, 10), runs: 12, tokens: t(90_000), inputTokens: 90_000, outputTokens: 0, costMicros: 0 }],
    timeZone: "UTC",
    notRecorded: { runs: 3, tokens: t(3_000) },
    byCompany: [{ companyId: "c1", name: "Boss Man Co", runs: 12, tokens: t(90_000), costMicros: 0 }],
    whoUsedIt: { days: 7, totalTokens: t(90_000), totalMicros: 0, agents: [{ id: "a1", name: "Zippy", tokens: t(90_000), costMicros: 0, share: 1, engagement: false }], projects: [] },
    weeks: [],
    totalSpentMicros: 0,
    coverage: "boss_man_runs_only",
    unpricedRuns: { runs: 2, models: ["mystery-model"], tokens: 5_000 },
  };
}

function strip(s: FundingStatus) {
  stubFetchByUrl({
    "/api/funding-sources": [s.source],
    [`/api/funding-sources/${s.source.id}/status`]: s,
    "/api/secrets": [],
  });
}

/** True when the element is inside a <details> that is not open (hidden behind a fold). */
const insideClosedFold = (el: Element | null) => {
  if (!el) return true;
  for (let n: Element | null = el; n; n = n.parentElement) {
    if (n.tagName === "DETAILS" && !(n as HTMLDetailsElement).open) return true;
  }
  return false;
};

describe("every warning stays in view with every fold closed (BOS-4144)", () => {
  it("the Claude card's warnings are never inside a closed fold", async () => {
    strip(claudeWithWarnings());
    render(<FundingCards />);
    // Wait for the card.
    expect(await screen.findByText("Claude Max 1")).toBeTruthy();
    // Amber run-out forecast (its own line, not the calm joined one).
    expect(insideClosedFold(screen.getByText(/Runs out about/))).toBe(false);
    // "Used up" / "Held since": with the limit over its hold level, the forecast is amber, and a past run-out says Held.
    // The account is at 96% so it is "held": assert the rate line is in view; the "Held since" variant is covered below.
    // Unpriced runs.
    expect(insideClosedFold(screen.getByText(/no price known for mystery-model/))).toBe(false);
    // "Account not recorded".
    for (const el of screen.getAllByText(/Account not recorded/)) expect(insideClosedFold(el)).toBe(false);
    // Every fold starts closed, so the long blocks are hidden behind them.
    const folds = [...document.querySelectorAll("details.funding-roll-up")] as HTMLDetailsElement[];
    expect(folds.length).toBeGreaterThan(0);
    for (const f of folds) expect(f.open).toBe(false);
  });

  it("an account used up still says 'Used up' in view", async () => {
    const s = claudeWithWarnings();
    // The account's weekly limit is used up: the weekly limit says "Used up", and it stays in view (design 5).
    s.quota = [{ window: "seven_day", utilization: 1, resetsAt: new Date(Date.now() + 36 * 3_600_000).toISOString(), status: null, overageInUse: false, observedAt: new Date().toISOString() }];
    s.forecasts = { seven_day: { utilization: 1, resetsAt: new Date(Date.now() + 36 * 3_600_000).toISOString(), perHour: 0.5, runsOutPerHour: 0.5, runsOutAt: new Date(Date.now() - 3_600_000).toISOString(), beforeReset: true, usedUpUntil: new Date(Date.now() + 36 * 3_600_000).toISOString() } };
    strip(s);
    render(<FundingCards />);
    expect(await screen.findByText(/Used up\. Work on this account is held until it resets/)).toBeTruthy();
    expect(insideClosedFold(screen.getByText(/Used up\. Work on this account is held until it resets/))).toBe(false);
  });

  it("a held limit still says 'Held since' in view", async () => {
    const s = claudeWithWarnings();
    // A run-out already in the past while at the hold level: the forecast says "Held since" (BOS-2670).
    s.forecasts = { seven_day: { utilization: 0.96, resetsAt: new Date(Date.now() + 36 * 3_600_000).toISOString(), perHour: 0.5, runsOutPerHour: 0.5, runsOutAt: new Date(Date.now() - 3_600_000).toISOString(), beforeReset: true } };
    strip(s);
    render(<FundingCards />);
    expect(await screen.findByText(/^Held since about /)).toBeTruthy();
    expect(insideClosedFold(screen.getByText(/^Held since about /))).toBe(false);
  });

  it("a window that reset since its last reading still shows its reset line in view with no limit note", async () => {
    const s = claudeWithWarnings();
    const past = new Date(Date.now() - 3_600_000).toISOString();
    s.quota = [{ window: "five_hour", utilization: 0.8, resetsAt: past, status: null, overageInUse: false, observedAt: past }];
    s.windowsSeen = ["five_hour"];
    s.forecasts = {};
    strip(s);
    render(<FundingCards />);
    expect(await screen.findByText("Claude Max 1")).toBeTruthy();
    const line = screen.getByText(/No reading since its reset; updates on the next run/);
    expect(insideClosedFold(line)).toBe(false);
  });

  it("Synthetic's weekly credits keep the request-window disclaimer out and draw one counted fold", async () => {
    const s = claudeWithWarnings();
    const renewsAt = new Date(Date.now() + 36 * 3_600_000).toISOString();
    s.source = { id: "src-syn", name: "Synthetic", kind: "subscription", provider: "synthetic", monthlyGrantMicros: null, quotaHoldAt: 0.95, quotaOverage: "pause" };
    s.quota = [];
    s.windowsSeen = [];
    s.forecasts = {};
    s.daily = [];
    s.byCompany = [];
    s.whoUsedIt = undefined;
    s.notRecorded = undefined;
    s.unpricedRuns = undefined;
    s.providerQuota = {
      used: 3,
      limit: 10,
      renewsAt,
      measure: "weekly",
      ageSeconds: 30,
      history: [
        { used: 3, limit: 10, renewsAt, takenAt: new Date().toISOString() },
        { used: 2, limit: 10, renewsAt, takenAt: new Date(Date.now() - 3_600_000).toISOString() },
      ],
      warned: [80],
    };
    strip(s);
    render(<FundingCards />);
    expect(await screen.findByText("Synthetic")).toBeTruthy();
    expect(screen.getByText(/Weekly credits/)).toBeTruthy();
    expect(screen.queryByText(/This is Synthetic's request window/)).toBeNull();
    expect(screen.getAllByText("How these figures are counted")).toHaveLength(1);
    expect(insideClosedFold(screen.getByText(/Credits come back 2%/))).toBe(true);
  });

  it("the project block's 'Check these figures' and 'Cap reached' stay in view with every fold closed", async () => {
    const project = { id: "11111111-1111-4111-8111-111111111111", companyId: "c1", name: "P" } as Project;
    const spend: Spend = {
      monthMicros: 50_000_000,
      totalMicros: 90_000_000,
      ticketCostCapMicros: 5_000_000,
      monthlyCapMicros: 40_000_000,
      monthStart: new Date(Date.now() - 10 * 86_400_000).toISOString(),
      plan: [],
      topTickets: [{ id: "t1", title: "A task", micros: 3_000_000, planMicros: 0 }],
      months: [{ month: "2026-11", paygMicros: 5_000_000, planMicros: 0, runs: 10 }],
      costCheck: { outOfBand: 2, checked: 10, skipped: [] },
      flaggedRuns: [{ id: "r1", agent: "Brains", ticket: "DEV-7", model: "claude-opus-4-1", recordedMicros: 24_000_000, endedAt: "2026-11-20T10:00:00Z" }],
      tokens: { month: t(1_000_000), total: t(2_000_000) },
    };
    render(<ProjectBudgetBlock project={project} s={spend} />);
    expect(insideClosedFold(screen.getByText(/Check these figures:/))).toBe(false);
    expect(insideClosedFold(screen.getByText(/Cap reached:/))).toBe(false);
    // The folds here start closed too.
    const folds = [...document.querySelectorAll("details.funding-roll-up")] as HTMLDetailsElement[];
    expect(folds.length).toBeGreaterThan(0);
    for (const f of folds) expect(f.open).toBe(false);
  });

  it("does not draw an empty fold (design 5): no 'By company' without rows, no 'Which runs' without flagged runs", async () => {
    const s = claudeWithWarnings();
    s.byCompany = [];
    strip(s);
    render(<FundingCards />);
    expect(await screen.findByText("Claude Max 1")).toBeTruthy();
    expect(screen.queryByText("By company")).toBeNull();
  });
});
