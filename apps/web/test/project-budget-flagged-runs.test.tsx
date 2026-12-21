// @vitest-environment jsdom
// BOS-3208: the panel's "cost does not match tokens" count can now be opened to show which runs they are.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Project } from "../src/api";
import { ProjectBudget } from "../src/pages/ProjectBudget";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const project = { id: "11111111-1111-4111-8111-111111111111", companyId: "c1", name: "P" } as Project;

it("lists the flagged runs under the warning, with agent, ticket, model and recorded cost", async () => {
  const monthStart = new Date(Date.now() - 10 * 86_400_000).toISOString();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            monthMicros: 0,
            totalMicros: 0,
            ticketCostCapMicros: null,
            monthlyCapMicros: null,
            monthStart,
            plan: [],
            topTickets: [],
            costCheck: { outOfBand: 1, checked: 5, skipped: [] },
            flaggedRuns: [{ id: "r1", agent: "Brains", ticket: "DEV-7", model: "claude-opus-4-1", recordedMicros: 24_000_000, endedAt: "2026-11-20T10:00:00Z" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    ),
  );
  render(<ProjectBudget project={project} />);
  // BOS-4144: it is a Fold now, closed by default, with the count in its summary ("Which runs they are · 1").
  const summary = await screen.findByText("Which runs they are");
  expect(summary.closest("summary")!.textContent).toContain("1");
  const item = await screen.findByText(/Brains · DEV-7 · claude-opus-4-1 · \$24\.00 recorded/);
  expect(item.textContent).toContain("2026-11-20");
});

it("says when the list is cut to its newest 200 of a larger count", async () => {
  const monthStart = new Date(Date.now() - 10 * 86_400_000).toISOString();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            monthMicros: 0,
            totalMicros: 0,
            ticketCostCapMicros: null,
            monthlyCapMicros: null,
            monthStart,
            plan: [],
            topTickets: [],
            costCheck: { outOfBand: 250, checked: 5, skipped: [] },
            flaggedRuns: [{ id: "r1", agent: "Brains", ticket: "DEV-7", model: "claude-opus-4-1", recordedMicros: 24_000_000, endedAt: "2026-11-20T10:00:00Z" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    ),
  );
  render(<ProjectBudget project={project} />);
  // BOS-4144: closed fold, count in the summary: "Which runs they are · newest 1 of 250".
  const summary = await screen.findByText("Which runs they are");
  expect(summary.closest("summary")!.textContent).toContain("newest 1 of 250");
});
