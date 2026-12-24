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
    expect(g!.textContent).not.toContain("Claude Code");
    expect(c!.querySelector('select[aria-label="Extra usage"]')).not.toBeNull();
    expect(c!.textContent).not.toContain(GOOGLE_NO_CREDITS);
    expect(screen.getAllByText("When the subscription is nearly used up")).toHaveLength(2);
  });
});
