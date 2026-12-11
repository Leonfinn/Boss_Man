// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Dashboard, hasStats } from "../src/pages/Dashboard";

/**
 * BOS-4169: the browser walk tests can leave the Dashboard polling when the walk closes the browser. If a reply
 * then carries no stats object (the page's index.html parsed as an answer, or a half-built reply), the old page
 * threw "Cannot read properties of undefined (reading 'monthSubscriptionTokens')" from Dashboard.tsx:254, which
 * under shared workers reached the test run as an unhandled error and reddened main's CI. The page must treat such
 * an answer as "not loaded yet" and show its Loader, never crash. Run on the old page this test fails on the throw.
 */

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });

/** An answer for the Dashboard's own poll, by URL; other reads get an empty, harmless reply. */
function stub(answer: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => Promise.resolve(json(String(url).includes("/dashboard") ? answer : {}))),
  );
}

const company = { id: "c1", name: "Boss Man Co", paused: false, agents: [] } as unknown as Company;
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Dashboard with an answer that has no stats", () => {
  it("treats a reply with no stats as not loaded", () => {
    expect(hasStats(null)).toBe(false);
    expect(hasStats(undefined)).toBe(false);
    expect(hasStats({} as never)).toBe(false);
    expect(hasStats({ agents: [] } as never)).toBe(false);
    expect(hasStats({ agents: [], stats: null } as never)).toBe(false);
    expect(hasStats({ agents: [], stats: {} } as never)).toBe(false);
  });

  it("shows its Loader, and does not throw, when the reply has no stats", async () => {
    stub({ agents: [], runsByDay: [], ticketsByDay: [], recentTickets: [] });
    expect(() => render(<Dashboard company={company} />)).not.toThrow();
    await settle();
    // The Loader's own status line, never the Dashboard page itself.
    expect(document.querySelector(".loader")?.getAttribute("role")).toBe("status");
    expect(screen.queryByRole("heading", { name: "Dashboard" })).toBeNull();
  });

  it("still shows the page once a real answer with stats arrives", async () => {
    stub({
      agents: [],
      stats: { agents: 1, running: 0, paused: 0, inProgress: 0, inReview: 0, open: 0, blocked: 0, decisionsWaiting: 0, monthCostMicros: 0, monthSubscriptionTokens: { input: 0, output: 0 }, monthSubscriptionRuns: 0, monthSubscriptionUnrecorded: 0 },
      runsByDay: [],
      ticketsByDay: [],
      recentTickets: [],
    });
    render(<Dashboard company={company} />);
    await settle();
    expect(screen.getByRole("heading", { name: "Dashboard" })).toBeTruthy();
    expect(screen.queryByText("Loading the dashboard")).toBeNull();
  });
});
