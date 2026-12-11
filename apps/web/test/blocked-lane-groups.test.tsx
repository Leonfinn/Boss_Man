// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Board } from "../src/pages/Board";
import { Dashboard } from "../src/pages/Dashboard";
import { stubFetchByUrl } from "./stub-fetch";

// BOS-3106: the Blocked lane groups its cards by what they wait on; merged watches and recurring jobs parked until a
// date never count as Blocked, and the Board's lane heading, the strip and the Dashboard give the same number.

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const sha = "a".repeat(40);
const company = { id: "c1", name: "App Co", mission: null, paused: false, ticketPrefix: "BOS", agents: [] } as unknown as Company;
const card = (over: Record<string, unknown>) => ({ systemState: "blocked", outcome: null, assigneeAgentId: null, assignedToOwner: false, dueDate: null, blockedBy: [], branch: null, risk: null, planFirst: false, plan: null, planApprovedAt: null, ...over });
const on = (n: number, state: string) => ({ ticketId: `b${n}`, ticketNumber: n, ticketState: state, engagementId: null, decisionId: null });
const future = new Date(Date.now() + 5 * 86_400_000).toISOString();

// Really blocked: 3 on BOS-2890, 1 on a Watching task, 1 on a date, 1 on nothing = 6. Not blocked: 2 merged watches, 2 parked recurring jobs.
const board = {
  project: { id: "p1", companyId: "c1", name: "App" },
  columns: [
    {
      id: "col4",
      name: "Blocked",
      systemState: "blocked",
      wipLimit: null,
      tickets: [
        card({ id: "a1", title: "Wait A1", blockedBy: [on(2890, "review")] }),
        card({ id: "a2", title: "Wait A2", blockedBy: [on(2890, "review")] }),
        card({ id: "a3", title: "Wait A3", blockedBy: [on(2890, "review")] }),
        card({ id: "w1", title: "Wait watching", blockedBy: [on(2891, "watching")] }),
        card({ id: "d1", title: "Wait date", blockedUntil: future }),
        card({ id: "n1", title: "Wait nothing" }),
        card({ id: "r1", title: "Weekly job one", recurring: true, blockedUntil: future }),
        card({ id: "r2", title: "Weekly job two", recurring: true, blockedUntil: future }),
      ],
    },
    // DR-080 step B: merged watches are in the stored Watching state, so they never reach the Blocked column.
    {
      id: "col5",
      name: "Watching",
      systemState: "watching",
      wipLimit: null,
      tickets: [
        card({ id: "m1", title: "Merged one", systemState: "watching", mergeCommit: sha }),
        card({ id: "m2", title: "Merged two", systemState: "watching", mergeCommit: sha, goLiveWaiting: true }),
      ],
    },
  ],
};

describe("Blocked lane groups (BOS-3106)", () => {
  it("Board: groups, heading, strip", async () => {
    stubFetchByUrl({
      "/api/companies/c1/projects": [{ id: "p1", companyId: "c1", name: "App", repoUrl: null }],
      "/api/projects/p1/board": board,
      "/api/companies/c1/features": { settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 0, features: [] },
      "/api/companies/c1/objectives": [],
      "/api/companies/c1/watchdog": { enabled: false },
      "/api/risk-tiers": [],
    });
    render(<Board companies={[company]} projectId="p1" go={() => {}} onCompaniesChanged={() => {}} />);
    const heading = await screen.findByTestId("lane-blocked-heading");
    expect(heading.textContent).toBe("waiting on 3 things");
    const lane = screen.getByRole("region", { name: "Blocked" });
    const groups = within(lane).getAllByTestId("block-group").map((g) => g.getAttribute("aria-label"));
    // The fault group is first, in plain words; the rest by size, and a Watching blocker says so.
    expect(groups).toEqual(["1 has no blocker recorded. Boss Man frees these by itself within a few minutes; if they stay, tell the CEO.", "3 wait on BOS-2890 (in review)", "1 until " + new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(future)), "1 waits on BOS-2891 (merged, watching)"]);
    // Merged and parked cards are not in the Blocked lane's groups.
    expect(within(lane).queryByText("Merged one")).toBeNull();
    expect(within(lane).queryByText("Weekly job one")).toBeNull();
    // The strip: the same 6, and the parked jobs with their own count.
    expect(screen.getByTestId("standing-blocked").textContent).toContain("6 blocked");
    expect(screen.getByTestId("standing-parkedUntil").textContent).toContain("2 parked until a date");
    expect(screen.getByTestId("lane-parked-total").textContent).toBe("2");
    expect(screen.getByTestId("lane-merged-total").textContent).toBe("2");
  });

  // BOS-3636: the Blocked lane names the blocker's Board lane ("approved, waiting to merge"), not its stored state.
  it("BOS-3636: the group label for a held approved blocker matches the lane its card is shown in", async () => {
    const heldBoard = {
      project: { id: "p1", companyId: "c1", name: "App" },
      columns: [
        {
          id: "col4",
          name: "Blocked",
          systemState: "blocked",
          wipLimit: null,
          tickets: [
            card({ id: "b1", title: "Wait on held fix", blockedBy: [{ ticketId: "x1", ticketNumber: 3246, ticketState: "review", ticketReviewStage: "held", ticketWaitingOnOwner: false, engagementId: null, decisionId: null }] }),
            card({ id: "b2", title: "Wait on being-checked fix", blockedBy: [{ ticketId: "x2", ticketNumber: 3247, ticketState: "review", ticketReviewStage: "checking", ticketWaitingOnOwner: false, engagementId: null, decisionId: null }] }),
            card({ id: "b3", title: "Wait on awaiting-review fix", blockedBy: [{ ticketId: "x3", ticketNumber: 3248, ticketState: "review", ticketReviewStage: "awaiting_review", ticketWaitingOnOwner: false, engagementId: null, decisionId: null }] }),
          ],
        },
        // The held approved card belongs in the "Passed, held" lane from the review column, as the Board groups it.
        {
          id: "col3",
          name: "In review",
          systemState: "review",
          wipLimit: null,
          tickets: [
            card({ id: "x1", title: "Held fix", systemState: "review", reviewStage: "held", hold: { id: "h1", reason: "waits on another ticket", reviewer: "R", releaseAt: null, ready: false, label: "held", waits: [] } }),
            card({ id: "x2", title: "Being-checked fix", systemState: "review", reviewStage: "checking", checkHoldAt: new Date().toISOString() }),
            card({ id: "x3", title: "Awaiting-review fix", systemState: "review", reviewStage: "awaiting_review" }),
          ],
        },
      ],
    };
    stubFetchByUrl({
      "/api/companies/c1/projects": [{ id: "p1", companyId: "c1", name: "App", repoUrl: null }],
      "/api/projects/p1/board": heldBoard,
      "/api/companies/c1/features": { settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 0, features: [] },
      "/api/companies/c1/objectives": [],
      "/api/companies/c1/watchdog": { enabled: false },
      "/api/risk-tiers": [],
      "/api/companies/c1/merge-queue": { running: [], waiting: [] },
    });
    render(<Board companies={[company]} projectId="p1" go={() => {}} onCompaniesChanged={() => {}} />);
    const lane = await screen.findByRole("region", { name: "Blocked" });
    const labels = within(lane).getAllByTestId("block-group").map((g) => g.getAttribute("aria-label"));
    // The held approved blocker's label names its lane ("approved, waiting to merge"), never its stored state.
    expect(labels).toContain("1 waits on BOS-3246 (approved, waiting to merge)");
    expect(labels.some((l) => l?.includes("(in review)") && l.includes("3246"))).toBe(false);
    // An awaiting-review blocker keeps "(in review)"; a being-checked blocker says "being checked".
    expect(labels).toContain("1 waits on BOS-3248 (in review)");
    expect(labels).toContain("1 waits on BOS-3247 (being checked)");
    // And the labels agree with the lanes the blocker cards themselves sit in.
    expect(within(await screen.findByRole("region", { name: /Passed, held/ })).getByText("Held fix")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Being checked" })).getByText("Being-checked fix")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "In review" })).getByText("Awaiting-review fix")).toBeTruthy();
  });

  it("Dashboard: the same five, parked jobs counted apart", async () => {
    stubFetchByUrl({
      "/api/companies/c1/dashboard": {
        agents: [],
        stats: { agents: 0, running: 0, paused: 0, inProgress: 0, inReview: 0, inProgressCounted: 0, nextUp: 0, beingChecked: 0, waitingGoLive: 1, watching: 1, open: 9, blocked: 5, waitingLiveCheck: 2, parkedUntil: 2, decisionsWaiting: 0, monthCostMicros: 0, monthSubscriptionTokens: { input: 0, output: 0 }, monthSubscriptionRuns: 0, monthSubscriptionUnrecorded: 0 },
        runsByDay: [],
        ticketsByDay: [],
        recentTickets: [],
      },
      "/api/companies/c1/merge-queue": { waitingCount: 0, stuckCount: 0 },
      "/api/companies/c1/start-block": { items: [], noFunding: [] },
      // BOS-3269: this company wasn't imported, so there is no "Finish moving in" list.
      "/api/companies/c1/import-checklist": () => new Response(JSON.stringify({ error: "not_found" }), { status: 404 }),
    });
    render(<Dashboard company={company} />);
    const strip = await screen.findByTestId("work-stands");
    expect(within(strip).getByTestId("standing-blocked").textContent).toContain("5 blocked");
    expect(within(strip).getByTestId("standing-parkedUntil").textContent).toContain("2 parked until a date");
    expect(document.body.textContent).toContain("5 blocked, 2 merged, waiting for the after-merge check, 2 parked until a date");
  });
});
