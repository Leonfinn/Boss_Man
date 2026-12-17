// @vitest-environment jsdom
// BOS-4144 (design BOS-4131 section 6): each fold is closed by default, its open/closed state is remembered per card per
// fold in this browser (localStorage key funding-fold:{sourceId}:{fold}), and two folds override the remembered value:
// "About this sign-in" opens while Google is not signed in, and "Hold settings" stays open while it has an unsaved
// change or an error.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FundingCards } from "../src/pages/Funding";

beforeEach(() => {
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

const t = (total: number) => ({ total, input: total, output: 0, cacheRead: 0, cacheWrite: 0 });

function claude() {
  const resetsAt = new Date(Date.now() + 36 * 3_600_000).toISOString();
  return {
    source: { id: "src-claude", name: "Claude Max 1", kind: "subscription", provider: "anthropic", quotaHoldAt: 0.95, quotaOverage: "pause", fallbackRank: 1 },
    credit: null,
    quota: [{ window: "seven_day", utilization: 0.2, resetsAt, status: null, overageInUse: false, observedAt: new Date().toISOString() }],
    windowsSeen: ["seven_day"],
    forecasts: { seven_day: { utilization: 0.2, resetsAt, perHour: 0.1, runsOutPerHour: 0.1, runsOutAt: null, beforeReset: false } },
    daily: [{ day: new Date().toISOString().slice(0, 10), runs: 4, tokens: t(10_000), inputTokens: 10_000, outputTokens: 0, costMicros: 0 }],
    timeZone: "UTC",
    byCompany: [{ companyId: "c1", name: "Boss Man Co", runs: 4, tokens: t(10_000), costMicros: 0 }],
    whoUsedIt: { days: 7, totalTokens: t(10_000), totalMicros: 0, agents: [{ id: "a1", name: "Zippy", tokens: t(10_000), costMicros: 0, share: 1, engagement: false }], projects: [] },
    weeks: [],
    totalSpentMicros: 0,
    coverage: "boss_man_runs_only",
  };
}

function google(state: "signed_in" | "signed_out") {
  const base = claude();
  return {
    ...base,
    source: { id: "src-google", name: "Google AI Pro", kind: "subscription", provider: "google", signinState: state, signinCheckedAt: new Date().toISOString() },
    quota: [],
    windowsSeen: [],
    forecasts: {},
    daily: [],
    byCompany: [],
    whoUsedIt: undefined,
  };
}

function stub(s: unknown) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const body = url.includes("/status") ? s : url.includes("funding-sources") ? [(s as { source: unknown }).source] : [];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
}

/** The <details> whose summary label is exactly `label`. */
const foldOf = (label: string) => screen.getByText(label).closest("details") as HTMLDetailsElement;

describe("fold state remembered per card per fold (BOS-4144)", () => {
  it("opens and closes on click, remembering the choice under funding-fold:{id}:{fold}", async () => {
    stub(claude());
    render(<FundingCards />);
    expect(await screen.findByText("Claude Max 1")).toBeTruthy();
    const byCompany = foldOf("By company");
    expect(byCompany.open).toBe(false); // closed by default
    // jsdom does not run the native details toggle on a summary click, so set open and fire the toggle a browser fires.
    byCompany.open = true;
    fireEvent(byCompany, new Event("toggle"));
    expect(window.localStorage.getItem("funding-fold:src-claude:by-company")).toBe("1");
    byCompany.open = false;
    fireEvent(byCompany, new Event("toggle"));
    expect(window.localStorage.getItem("funding-fold:src-claude:by-company")).toBe("0");
  });

  it("opens a fold that was remembered open, and leaves the others closed", async () => {
    window.localStorage.setItem("funding-fold:src-claude:by-company", "1");
    stub(claude());
    render(<FundingCards />);
    expect(await screen.findByText("Claude Max 1")).toBeTruthy();
    expect(foldOf("By company").open).toBe(true);
    expect(foldOf("Who used it").open).toBe(false);
    expect(foldOf("Hold settings").open).toBe(false);
  });

  it("keeps 'About this sign-in' open while Google is not signed in, whatever was remembered", async () => {
    window.localStorage.setItem("funding-fold:src-google:about-signin", "0");
    stub(google("signed_out"));
    render(<FundingCards />);
    expect(await screen.findByText("Google AI Pro")).toBeTruthy();
    expect(foldOf("About this sign-in").open).toBe(true);
  });

  it("lets 'About this sign-in' follow the remembered state once signed in", async () => {
    stub(google("signed_in"));
    render(<FundingCards />);
    expect(await screen.findByText("Google AI Pro")).toBeTruthy();
    expect(foldOf("About this sign-in").open).toBe(false);
    window.localStorage.setItem("funding-fold:src-google:about-signin", "1");
    cleanup();
    render(<FundingCards />);
    expect(await screen.findByText("Google AI Pro")).toBeTruthy();
    expect(foldOf("About this sign-in").open).toBe(true);
  });

  it("stays open while Hold settings has an unsaved change", async () => {
    stub(claude());
    render(<FundingCards />);
    expect(await screen.findByText("Claude Max 1")).toBeTruthy();
    const hold = foldOf("Hold settings");
    expect(hold.open).toBe(false);
    // Type a new hold percentage: the form now differs from what was saved, so the fold forces open.
    const box = screen.getByLabelText("Hold routine work at this percentage") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "90" } });
    expect(foldOf("Hold settings").open).toBe(true);
  });

  it("stays open while Hold settings has an error", async () => {
    stub(claude());
    render(<FundingCards />);
    expect(await screen.findByText("Claude Max 1")).toBeTruthy();
    const box = screen.getByLabelText("Hold routine work at this percentage") as HTMLInputElement;
    // An out-of-range value is an error, so the fold forces open and shows it.
    fireEvent.change(box, { target: { value: "50" } });
    expect(foldOf("Hold settings").open).toBe(true);
    expect(screen.getByText(/Use a whole number from 80 to 100/)).toBeTruthy();
  });
});
