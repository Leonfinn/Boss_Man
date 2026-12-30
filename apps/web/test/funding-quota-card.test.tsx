// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { windowLabel } from "@boss-man/shared";
import { FundingCards } from "../src/pages/Funding";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const soon = new Date(Date.now() + 36 * 3_600_000).toISOString();
const later = new Date(Date.now() + 96 * 3_600_000).toISOString();

function stubApi(forecast: Record<string, unknown>, overageInUse = false, reading?: { resetsAt: string; observedAt: string }, holdAt?: number) {
  const resetsAt = reading?.resetsAt ?? later;
  const status = {
    source: { id: "s1", name: "Claude Max", kind: "subscription", provider: "anthropic", ...(holdAt ? { quotaHoldAt: holdAt } : {}) },
    credit: null,
    quota: [{ window: "seven_day_overage_included", utilization: 0.33, resetsAt, status: null, overageInUse, observedAt: reading?.observedAt ?? new Date().toISOString() }],
    windowsSeen: ["seven_day_overage_included"],
    forecasts: { seven_day_overage_included: { utilization: 0.33, resetsAt, perHour: 0.02, ...forecast } },
    daily: [],
    totalSpentMicros: 0,
    coverage: "all",
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const body = url.includes("/status") ? status : url.includes("funding-sources") ? [status.source] : [];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
}

describe("funding cards loading, error and empty states (BOS-2153)", () => {
  it("shows a loader first, then the empty message for no sources", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })));
    render(<FundingCards />);
    // The loader's words only appear after its first second; its status region is there at once.
    expect(screen.getByRole("status")).toBeTruthy();
    expect(await screen.findByText("No funding sources yet.")).toBeTruthy();
  });

  it("shows the error as an alert when the list fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "Funding is down" }), { status: 500, headers: { "content-type": "application/json" } })));
    render(<FundingCards />);
    expect((await screen.findByRole("alert")).textContent).toContain("Funding is down");
  });
});

describe("quota card wording", () => {
  it("labels the Fable limit and shows the raw key only in the hold switches", async () => {
    stubApi({ runsOutAt: soon, beforeReset: true });
    render(<FundingCards />);
    // BOS-4144: the limit row names it, and the hold switches (inside the closed fold) name it again.
    expect((await screen.findAllByText(/Fable \(this week\)/)).length).toBeGreaterThan(0);
    // BOS-4144: the limit note is shortened and joined to the reset line (design BOS-4131 4.2).
    expect(screen.getByText(/Up to 50% of the weekly limit · resets /)).toBeTruthy();
    // The owner sees the adapter's own name in the switches, so it is never a guess (BOS-227).
    expect(screen.getByText("(seven_day_overage_included)")).toBeTruthy();
    const day = new Date(soon).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
    expect(screen.getByText(new RegExp(`Runs out about ${day} at `))).toBeTruthy();
    expect(screen.queryByText(/own allowance/)).toBeNull();
  });

  // BOS-2670: a projected run-out already in the past is never shown.
  it("says 'Held since' instead of a run-out time in the past when at the hold level", async () => {
    const past = new Date(Date.now() - 6 * 3_600_000).toISOString();
    stubApi({ runsOutAt: past, beforeReset: true }, false, undefined, 0.3);
    render(<FundingCards />);
    expect(await screen.findByText(/^Held since about /)).toBeTruthy();
    expect(screen.queryByText(/Runs out about/)).toBeNull();
  });

  it("shows no run-out line at all for a past time when below the hold level", async () => {
    stubApi({ runsOutAt: new Date(Date.now() - 6 * 3_600_000).toISOString(), beforeReset: true });
    render(<FundingCards />);
    expect((await screen.findAllByText(/Fable \(this week\)/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Runs out about|Held since/)).toBeNull();
  });

  it("shows the day and date for a time later today", async () => {
    stubApi({ runsOutAt: new Date(Date.now() + 3_600_000).toISOString(), beforeReset: true });
    render(<FundingCards />);
    const day = new Date(Date.now() + 3_600_000).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
    expect(await screen.findByText(new RegExp(`Runs out about ${day} at `))).toBeTruthy();
  });

  it("says it won't run out when the projection is after the reset", async () => {
    stubApi({ runsOutAt: later, beforeReset: false });
    render(<FundingCards />);
    // BOS-4144: the calm forecast is joined to the reset line as "won't run out before then" (design BOS-4131 4.2).
    expect(await screen.findByText(/won't run out before then/)).toBeTruthy();
    expect(screen.queryByText(/Runs out/)).toBeNull();
  });

  // BOS-1012: the rate beside the date is the one the date was worked out from, one decimal under 10%.
  // BOS-4144: the rate is shown on the amber forecast's own line (a calm forecast joins the reset line without a rate),
  // so this uses a forecast that runs out before the reset.
  it("shows the rate the date was made from, with a decimal so 0.3% doesn't read as 0%", async () => {
    stubApi({ perHour: 0.0031, runsOutPerHour: 0.0045, runsOutAt: soon, beforeReset: true });
    render(<FundingCards />);
    expect(await screen.findByText(/about 0\.4% an hour/)).toBeTruthy();
    expect(screen.queryByText(/about 0\.3% an hour/)).toBeNull();
  });

  it("shows a fast rate rounded to a whole percent, and warns only when it runs out before the reset", async () => {
    stubApi({ perHour: 0.123, runsOutPerHour: 0.123, runsOutAt: soon, beforeReset: true });
    render(<FundingCards />);
    expect(await screen.findByText(/about 12% an hour/)).toBeTruthy();
    expect(screen.getByText(/^Runs out about/)).toBeTruthy();
  });

  it("names each window by its raw adapter name with its latest percentage, and says when credits are in use", async () => {
    // A window still running (its reset is ahead), so the reading is current and shows its real percentage.
    stubApi({ runsOutAt: later, beforeReset: false }, true);
    render(<FundingCards />);
    expect(await screen.findByText(/seven_day_overage_included/)).toBeTruthy();
    expect(screen.getAllByText("33%").length).toBeGreaterThan(0);
    expect(screen.getByText(/using usage credits/)).toBeTruthy();
  });

  // BOS-1409: the owner's Fable (and This week) bar kept last week's 33% after its reset; a reading whose
  // window has already reset reads as 0% until a fresh one arrives, the same rule the hold uses. The
  // forecast is worked out by the server, which already zeroes it after the reset, so it is left out here.
  it("shows 0% instead of last week's figure once the reading's window has reset", async () => {
    const reset = new Date(Date.now() - 3_600_000).toISOString();
    stubApi({ perHour: null }, false, { resetsAt: reset, observedAt: new Date(Date.now() - 3 * 86_400_000).toISOString() });
    render(<FundingCards />);
    expect((await screen.findAllByText(/Fable \(this week\)/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText("0%").length).toBeGreaterThan(0);
    expect(screen.queryByText("33%")).toBeNull();
    expect(screen.getByText(/No reading since its reset; updates on the next run/)).toBeTruthy();
  });

  it("gives an unknown limit a readable fallback name", () => {
    expect(windowLabel("some_new_thing").name).toBe("Some new thing limit");
    expect(windowLabel("seven_day_opus").name).not.toBe(windowLabel("seven_day_sonnet").name);
    expect(windowLabel("90_min").name).toBe("90-minute window");
  });
});

describe("Synthetic quota", () => {
  const synthetic = (q: Record<string, unknown>, extra: { daily?: unknown[]; totalSpentMicros?: number; quotaOverage?: "all" } = {}) => {
    // The server always sends the age, history and warnings (BOS-239); older fixtures may not.
    const providerQuota = { ageSeconds: 0, history: [], warned: [], ...q };
    const status = {
      source: { id: "s2", name: "Synthetic", kind: "subscription", provider: "synthetic", ...(extra.quotaOverage && { quotaOverage: extra.quotaOverage }) },
      credit: null,
      quota: [],
      forecasts: {},
      providerQuota,
      daily: extra.daily ?? [],
      totalSpentMicros: extra.totalSpentMicros ?? 0,
      coverage: "boss_man_runs_only",
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const body = url.includes("/status") ? status : url.includes("funding-sources") ? [status.source] : [];
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }));
    render(<FundingCards />);
  };

  it("shows the week's credits as the measure, never the request window's 0 of 500 (BOS-260)", async () => {
    // The real response stores 5,170 of 10,000: 51.7% used, 48% left.
    synthetic({ used: 5170, limit: 10_000, renewsAt: null, measure: "weekly" });
    expect(await screen.findByText("Weekly credits")).toBeTruthy();
    expect(screen.getByText(/52% used · 48% left/)).toBeTruthy();
    expect(screen.getByText(/Credits come back 2% at a time/)).toBeTruthy();
    expect(screen.queryByText(/0 of 500/)).toBeNull();
  });

  it("says the hold and warnings are off and a key must be picked when no single key can be chosen, not that Synthetic is down (BOS-4715)", async () => {
    synthetic({ used: null, limit: null, renewsAt: null, measure: "weekly", noKey: "the companies using this source or set to pay from it have different Synthetic API keys, so Boss Man can't tell which account to read. The key you pick counts for all of them. If they have separate Synthetic accounts, give each company its own funding source and pick its key there" });
    expect(await screen.findByText("The 95% hold and the usage warnings are off until you pick a key.")).toBeTruthy();
    expect(screen.getByText(/Quota unknown: the companies using this source or set to pay from it have different Synthetic API keys/)).toBeTruthy();
    expect(screen.getByText(/press Edit beside Synthetic, choose a key under "Synthetic account key" and press Save\./)).toBeTruthy();
    expect(screen.queryByText(/couldn't be reached/)).toBeNull();
    expect(screen.queryByText(/Held at 95%/)).toBeNull();
    expect(screen.getByText(/Off until a key is picked, then held at 95%/)).toBeTruthy();
  });

  it("says nothing is held, not 'then held at 95%', when no key can be chosen on a source that keeps all work running (BOS-4715)", async () => {
    synthetic({ used: null, limit: null, renewsAt: null, measure: "weekly", noKey: "no company using this source or set to pay from it has a Synthetic API key" }, { quotaOverage: "all" });
    expect(await screen.findByText("The usage warnings are off until you pick a key.")).toBeTruthy();
    expect(screen.getByText(/Nothing is held · all work keeps running on top-up credit/)).toBeTruthy();
    expect(screen.queryByText(/held at 95%/i)).toBeNull();
  });

  it("still says Synthetic couldn't be reached when a key was used and nothing came back (BOS-4715)", async () => {
    synthetic({ used: null, limit: null, renewsAt: null, measure: "weekly", ageSeconds: null });
    expect(await screen.findByText(/Synthetic's quota service couldn't be reached/)).toBeTruthy();
    expect(screen.queryByTestId("quota-no-key")).toBeNull();
  });

  // BOS-3424 criterion 1: a Synthetic source is shown by weekly allowance % (used/left), with no $ figure,
  // even though its runs are recorded at $0: the $0 must never appear as "spent through Boss Man".
  it("shows the weekly % and no dollar figure for any company's Synthetic source (BOS-3424)", async () => {
    synthetic({ used: 5170, limit: 10_000, renewsAt: null, measure: "weekly" });
    expect(await screen.findByText("Weekly credits")).toBeTruthy();
    expect(screen.getByText(/52% used · 48% left/)).toBeTruthy();
    expect(screen.queryByText(/\$0\.00/)).toBeNull();
    expect(screen.queryByText(/spent through Boss Man/)).toBeNull();
  });

  // BOS-3424 criterion 3: the card's own dollar sections leave a Synthetic source's runs out and show them by
  // tokens (allowance-based), never as a $ spend figure.
  it("shows the last 7 days on a Synthetic source by tokens, not dollars, even when money was recorded (BOS-3424)", async () => {
    const day = new Date().toISOString().slice(0, 10);
    synthetic(
      { used: 5170, limit: 10_000, renewsAt: null, measure: "weekly" },
      { daily: [{ day, runs: 2, tokens: { total: 42_000, input: 30_000, output: 12_000, cacheRead: 0, cacheWrite: 0 }, inputTokens: 30_000, outputTokens: 12_000, costMicros: 0 }], totalSpentMicros: 0 },
    );
    expect(await screen.findByText(/Last 7 days, tokens per day/)).toBeTruthy();
    expect(screen.queryByText(/Last 7 days, spend per day/)).toBeNull();
    expect(screen.queryByText(/\$0\.00/)).toBeNull();
  });

  it("labels the request window as that, and says it isn't total usage", async () => {
    synthetic({ used: 0, limit: 500, renewsAt: later, measure: "requests" });
    expect(await screen.findByText("Requests this period")).toBeTruthy();
    expect(screen.getByText(/0 of 500 · 0%/)).toBeTruthy();
    expect(screen.getByText(/Synthetic's API doesn't report weekly credits for this account, so this isn't total usage/)).toBeTruthy();
    const day = new Date(later).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
    expect(screen.getByText(new RegExp(`Renews ${day}`))).toBeTruthy();
  });

  it("shows the percent, time to renewal, the period's trend and the warnings had (BOS-239)", async () => {
    const taken = new Date(Date.now() - 10 * 60_000).toISOString();
    synthetic({
      used: 850,
      limit: 1000,
      renewsAt: later,
      measure: "requests",
      ageSeconds: 120,
      history: [
        { used: 850, limit: 1000, renewsAt: later, takenAt: later },
        { used: 400, limit: 1000, renewsAt: later, takenAt: taken },
      ],
      warned: [80],
    });
    expect(await screen.findByText(/850 of 1,000 · 85%/)).toBeTruthy();
    expect(screen.getByText(/in \d+ days?|in \d+ hours?/)).toBeTruthy();
    expect(screen.getByText(/This period: 2 readings, 400 → 850 \(\+450/)).toBeTruthy();
    expect(screen.getByText(/Checked 2 min ago · you've been warned at 80%/)).toBeTruthy();
  });

  // BOS-934: Synthetic spends paid top-up credit past the weekly allowance; its API doesn't report the balance.
  it("offers the top-up credit choice on a Synthetic plan, says what each does, and that the balance can't be read", async () => {
    synthetic({ used: 9932, limit: 10_000, renewsAt: null, measure: "weekly" });
    expect(await screen.findByText("I have top-up credit")).toBeTruthy();
    expect(screen.queryByText("I have extra usage")).toBeNull();
    expect(screen.getByText(/Top-up credit: not shown\. Synthetic's API doesn't report the balance/)).toBeTruthy();
    // The default holds as today, and says so.
    expect(screen.getByText(/Routine work is held at 95% of the weekly allowance and nothing spends top-up credit/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Top-up credit"), { target: { value: "all" } });
    expect(screen.getByText(/Nothing is held: once the weekly allowance is used, Synthetic pays for all work from your top-up credit/)).toBeTruthy();
    expect(screen.getByText(/Boss Man can't stop before it runs out/)).toBeTruthy();
    expect(screen.queryByText(/billed by Anthropic/)).toBeNull();
  });

  it("says the quota is unknown rather than showing an error", async () => {
    synthetic({ used: null, limit: null, renewsAt: null });
    expect(await screen.findByText(/Quota unknown/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

// BOS-3633: Claude Max at 100% for the week still said Fable "runs out Sat 5 Dec 01:21". A used-up week holds every limit of the account.
describe("a used-up weekly limit (BOS-3633)", () => {
  const weekReset = new Date(Date.now() + 3_600_000).toISOString();
  const fableReset = new Date(Date.now() + 20 * 3_600_000).toISOString();
  const observedAt = new Date().toISOString();

  function stubTwo(weekly: number, usedUpUntil: string | null) {
    const status = {
      source: { id: "s1", name: "Claude Max", kind: "subscription", provider: "anthropic", quotaHoldAt: 0.99 },
      credit: null,
      quota: [
        { window: "seven_day", utilization: weekly, resetsAt: weekReset, status: null, overageInUse: false, observedAt },
        { window: "seven_day_overage_included", utilization: 0.34, resetsAt: fableReset, status: null, overageInUse: false, observedAt },
      ],
      windowsSeen: ["seven_day", "seven_day_overage_included"],
      forecasts: {
        seven_day: { utilization: weekly, resetsAt: weekReset, perHour: 0.01, runsOutPerHour: null, runsOutAt: null, beforeReset: false, usedUpUntil },
        seven_day_overage_included: { utilization: 0.34, resetsAt: fableReset, perHour: 0.091, runsOutPerHour: usedUpUntil ? null : 0.091, runsOutAt: usedUpUntil ? null : new Date(Date.now() + 2 * 3_600_000).toISOString(), beforeReset: !usedUpUntil, usedUpUntil },
      },
      daily: [],
      totalSpentMicros: 0,
      coverage: "all",
    };
    stubFetchByUrl({ "/api/funding-sources": [status.source], "/api/funding-sources/s1/status": status, "/api/secrets": [] });
  }

  it("says the week is used up with its reset, and gives Fable no run-out time", async () => {
    stubTwo(1, weekReset);
    render(<FundingCards />);
    expect(await screen.findByText(/^Used up\. Work on this account is held until it resets /)).toBeTruthy();
    expect(screen.getByText(/^No run-out time: this account's weekly limit is used up, so work on it is held until that resets /)).toBeTruthy();
    expect(screen.queryByText(/Runs out about/)).toBeNull();
  });

  it("says the week runs out first when Fable's own time would be later", async () => {
    const weekEnd = new Date(Date.now() + 2 * 3_600_000).toISOString();
    stubFetchByUrl({
      "/api/funding-sources": [{ id: "s1", name: "Claude Max", kind: "subscription", provider: "anthropic" }],
      "/api/funding-sources/s1/status": {
        source: { id: "s1", name: "Claude Max", kind: "subscription", provider: "anthropic" },
        credit: null,
        quota: [{ window: "seven_day_overage_included", utilization: 0.34, resetsAt: fableReset, status: null, overageInUse: false, observedAt }],
        windowsSeen: ["seven_day_overage_included"],
        forecasts: { seven_day_overage_included: { utilization: 0.34, resetsAt: fableReset, perHour: 0.05, runsOutPerHour: null, runsOutAt: null, beforeReset: false, weekRunsOutAt: weekEnd } },
        daily: [],
        totalSpentMicros: 0,
        coverage: "all",
      },
      "/api/secrets": [],
    });
    render(<FundingCards />);
    expect(await screen.findByText(/^The account's weekly limit runs out first, about /)).toBeTruthy();
    expect(screen.queryByText(/Runs out about/)).toBeNull();
  });

  it("still forecasts Fable when the week has room", async () => {
    stubTwo(0.5, null);
    render(<FundingCards />);
    expect(await screen.findByText(/^Runs out about /)).toBeTruthy();
    expect(screen.queryByText(/Used up\./)).toBeNull();
  });
});
