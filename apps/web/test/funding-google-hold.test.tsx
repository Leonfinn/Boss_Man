// @vitest-environment jsdom
// BOS-3379: a Google subscription never runs on Google's paid AI credits, so its card's hold settings have no
// extra-usage choice (a Claude card still has one), and the hold switches say where Google's figures come from.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GOOGLE_NO_CREDITS } from "@boss-man/shared";
import { FundingCards } from "../src/pages/Funding";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const source = (id: string, name: string, provider: string) => ({ id, name, kind: "subscription", provider, monthlyGrantMicros: null, quotaHoldAt: 0.95, quotaOverage: "pause", quotaDisabledWindows: [], signinState: provider === "google" ? "signed_in" : null, signinCheckedAt: null });
const status = (s: ReturnType<typeof source>, window: string) => ({ source: s, credit: null, quota: [{ window, utilization: 0.3, resetsAt: null, status: null, overageInUse: false, observedAt: "2026-12-03T19:30:00Z" }], windowsSeen: [window], forecasts: {}, daily: [], totalSpentMicros: 0, coverage: "plan" });

// BOS-4616: Check now shows a new stop with its reason, and clears it once the runner reads Google again.
describe("a runner that isn't starting Google's tool", () => {
  const STOP = "Google agents are waiting because Google's agy tool 1.5.24 no longer keeps other programs on this machine away from its sign-in.";
  const show = (stored: string | null, reply: object) => {
    const google = { ...source("g1", "Google AI Pro", "google"), signinStopReason: stored };
    stubFetchByUrl({
      "/api/funding-sources": [google],
      "/api/funding-sources/g1/status": { ...status(google as ReturnType<typeof source>, "gemini.five_hour"), source: google },
      "/api/funding-sources/g1/google/check": reply,
      "/api/secrets": [],
    });
    return render(<FundingCards />);
  };

  it("a stopped reading shows the reason and leaves the sign-in as it was", async () => {
    show(null, { signedIn: "unknown", stopped: { reason: STOP, sure: true } });
    fireEvent.click(await screen.findByText("Check now"));
    await screen.findByText(STOP, { exact: false });
    expect(screen.getByText("Signed in on the runner")).toBeTruthy();
    expect(screen.getByText("Sign out of Google")).toBeTruthy();
  });

  it("a stored reason shows at once with the allowance as unknown, and a good reading clears it", async () => {
    show(STOP, { signedIn: true });
    await screen.findByText(STOP, { exact: false });
    expect(screen.getByText(/^Allowance unknown/)).toBeTruthy();
    fireEvent.click(screen.getByText("Check now"));
    await waitFor(() => expect(screen.queryByText(STOP, { exact: false })).toBeNull());
  });
});

describe("a Google subscription's hold settings", () => {
  it("offer no extra-usage choice and say the hold is always at the limit; a Claude card keeps its choice", async () => {
    const google = source("g1", "Google AI Pro", "google");
    const claude = source("f1", "Claude Max", "anthropic");
    stubFetchByUrl({
      "/api/funding-sources": [google, claude],
      "/api/funding-sources/g1/status": status(google, "gemini.five_hour"),
      "/api/funding-sources/f1/status": status(claude, "five_hour"),
      "/api/secrets": [],
    });
    const { container } = render(<FundingCards />);
    await waitFor(() => expect(container.querySelectorAll(".source-card").length).toBe(2));
    const [g, c] = [...container.querySelectorAll(".source-card")];
    expect(g!.textContent).toContain(GOOGLE_NO_CREDITS);
    expect(g!.querySelector('select[aria-label="Extra usage"]')).toBeNull();
    expect(g!.textContent).toContain("These come from Google's own usage report");
    expect(g!.textContent).toContain("An agent is held by its own model's limits. A model Boss Man can't match to a limit in the report is held by all of them.");
    expect(g!.textContent).not.toContain("Claude Code");
    expect(c!.querySelector('select[aria-label="Extra usage"]')).not.toBeNull();
    expect(c!.textContent).not.toContain(GOOGLE_NO_CREDITS);
    expect(screen.getAllByText("When the subscription is nearly used up")).toHaveLength(2);
  });

  // BOS-4098: show Gemini and Claude & GPT (plus any unknown future group) with bars, reset times / "Not used yet",
  // default-on hold checkboxes, and an all-models / per-group tokens line.
  it("shows Gemini and Claude/GPT groups with Not used yet for unstarted windows, default-on hold switches, and per-group tokens", async () => {
    const google = source("g1", "Google AI Pro", "google");
    const future = new Date(Date.now() + 24 * 3_600_000).toISOString();
    const obs = new Date().toISOString();
    const today = obs.slice(0, 10);
    const fullStatus = {
      source: google,
      credit: null,
      quota: [
        { window: "gemini.five_hour", utilization: 0.08, resetsAt: future, status: null, overageInUse: false, observedAt: obs },
        { window: "gemini.weekly", utilization: 0.36, resetsAt: future, status: null, overageInUse: false, observedAt: obs },
        { window: "partner.five_hour", utilization: 0, resetsAt: null, status: null, overageInUse: false, observedAt: obs },
        { window: "partner.weekly", utilization: 0, resetsAt: "1970-01-01T00:00:00Z", status: null, overageInUse: false, observedAt: obs },
        { window: "mistral_models.weekly", utilization: 0.2, resetsAt: future, status: null, overageInUse: false, observedAt: obs },
      ],
      windowsSeen: ["gemini.five_hour", "gemini.weekly", "partner.five_hour", "partner.weekly", "mistral_models.weekly"],
      forecasts: {
        "gemini.weekly": { utilization: 0.36, resetsAt: future, perHour: 0.01, runsOutPerHour: 0.01, runsOutAt: new Date(Date.now() + 64 * 3_600_000).toISOString(), beforeReset: false },
        "partner.five_hour": { utilization: 0, resetsAt: null, perHour: 0, runsOutPerHour: null, runsOutAt: null, beforeReset: false },
      },
      daily: [{ day: today, runs: 5, tokens: { total: 150_000, input: 10_000, output: 5_000, cacheRead: 130_000, cacheWrite: 5_000 }, inputTokens: 10_000, outputTokens: 5_000, costMicros: 0 }],
      byGroup: [
        { group: "gemini", label: "Gemini models", runs: 3, tokens: { total: 100_000, input: 7_000, output: 3_000, cacheRead: 87_000, cacheWrite: 3_000 } },
        { group: "partner", label: "Claude and GPT models", runs: 2, tokens: { total: 50_000, input: 3_000, output: 2_000, cacheRead: 43_000, cacheWrite: 2_000 } },
      ],
      totalSpentMicros: 0,
      coverage: "boss_man_runs_only",
    };
    stubFetchByUrl({
      "/api/funding-sources": [google],
      "/api/funding-sources/g1/status": fullStatus,
      "/api/secrets": [],
    });
    const { container } = render(<FundingCards />);
    await waitFor(() => expect(container.querySelectorAll(".source-card").length).toBe(1));
    const card = container.querySelector(".source-card")!;
    expect(card.textContent).toContain("Gemini models: 5-hour window");
    expect(card.textContent).toContain("Gemini models: this week");
    expect(card.textContent).toContain("Claude and GPT models: 5-hour window");
    expect(card.textContent).toContain("Claude and GPT models: this week");
    expect(card.textContent).toContain("Mistral models: this week");
    // Unstarted windows (null or 1970 reset) show "Not used yet", never a 1970 date or a reset warning.
    expect(screen.getAllByText("Not used yet")).toHaveLength(2);
    expect(card.textContent).not.toMatch(/1970/);
    expect(card.textContent).not.toContain("No reading since its reset");
    // Pace line appears for active windows (joined on the reset line for calm forecasts since BOS-4144), not for unstarted ones.
    expect(card.textContent).toContain("won't run out before then");
    expect(card.textContent).not.toMatch(/not rising at the moment/i);
    // Hold checkboxes exist for every group and are checked (on) by default.
    const boxes = [...card.querySelectorAll<HTMLInputElement>('label.window-hold input[type="checkbox"]')];
    expect(boxes).toHaveLength(5);
    expect(boxes.every((b) => b.checked)).toBe(true);
    expect(card.textContent).toContain("(partner.five_hour)");
    expect(card.textContent).toContain("(partner.weekly)");
    expect(card.textContent).toContain("(mistral_models.weekly)");
    // Tokens/runs line states it covers all models and splits by group.
    expect(card.textContent).toContain("tokens in the last 7 days across all models");
    expect(card.textContent).toContain("By model group: Gemini models: 100k tokens (3 runs) · Claude and GPT models: 50k tokens (2 runs)");
  });
});
