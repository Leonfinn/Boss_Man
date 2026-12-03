// @vitest-environment jsdom
// BOS-3428: the Dashboard's subscription token figure counts all four kinds, so cached tokens are not left out.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Dashboard } from "../src/pages/Dashboard";
import { stubFetchByUrl } from "./stub-fetch";

Element.prototype.scrollIntoView = () => {};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company = { id: "c1", name: "App Co", mission: null, paused: false, ticketPrefix: "BOS", agents: [] } as unknown as Company;

it("shows the subscription token headline with every kind, cache reads and writes included", async () => {
  stubFetchByUrl({
    "/api/companies/c1/dashboard": {
      agents: [],
      // 8 input + 1,329 output + 2,147,755 cache read + 35,039 cache write = 2.18M, most of it cached read.
      stats: { agents: 0, running: 0, paused: 0, inProgress: 0, inReview: 0, open: 1, blocked: 0, decisionsWaiting: 0, monthCostMicros: 0, monthSubscriptionTokens: { input: 8, output: 1_329, cacheRead: 2_147_755, cacheWrite: 35_039 }, monthSubscriptionRuns: 1, monthSubscriptionUnrecorded: 0 },
      runsByDay: [],
      ticketsByDay: [],
      recentTickets: [],
    },
    "/api/companies/c1/merge-queue": { waitingCount: 0, stuckCount: 0 },
    "/api/companies/c1/start-block": { items: [], noFunding: [] },
    "/api/companies/c1/import-checklist": () => new Response(JSON.stringify({ error: "not_found" }), { status: 404 }),
  });
  render(<Dashboard company={company} />);
  // The headline is the whole total, not input + output (which would read 1.3k).
  expect(await screen.findByText("2.2M")).toBeTruthy();
  expect(screen.getByText("Subscription tokens this month")).toBeTruthy();
  expect(screen.getByText("2.2M tokens: 2.1M cached read · 35.0k cached write · 1.3k output · 8 input")).toBeTruthy();
});
