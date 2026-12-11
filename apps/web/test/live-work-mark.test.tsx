// @vitest-environment jsdom
// BOS-3534 (DR-089 part B): every pulsing or green "working now" mark in apps/web renders through
// LiveWorkMark, fed only by the server's shared live-run figure (workingAgents on Board, stats.running on Dashboard).
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { LiveWorkMark } from "../src/components/LiveWorkMark";
import { WorkStands } from "../src/components/WorkStands";
import { Board } from "../src/pages/Board";
import { Dashboard } from "../src/pages/Dashboard";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const company = {
  id: "c1",
  name: "Example Co",
  mission: null,
  paused: false,
  agents: [{ id: "a1", name: "Alice - Developer", role: "engineer", status: "idle", agentKind: "developer", companyId: "c1", model: null, fundingSourceId: null, paused: false, starred: false, duty: null }],
} as unknown as Company;

const card = (over: Record<string, unknown>) => ({
  systemState: "in_progress",
  outcome: null,
  assigneeAgentId: "a1",
  assignedToOwner: false,
  dueDate: null,
  blockedBy: [],
  branch: null,
  risk: "low",
  planFirst: false,
  plan: null,
  planApprovedAt: null,
  ...over,
});

describe("LiveWorkMark (BOS-3534, DR-089)", () => {
  it("pill variant renders live pulsing mark when liveCount > 0 and plain idle pill at 0", () => {
    const { rerender } = render(<LiveWorkMark variant="pill" liveCount={2} liveText="agents working now" href="#/agents" />);
    const live = screen.getByTestId("standing-working");
    expect(live.getAttribute("data-live-work-mark")).toBe("pill");
    expect(live.className).toContain("standing-item working");
    expect(live.className).not.toContain("idle");
    expect(live.textContent).toContain("2 agents working now");

    rerender(<LiveWorkMark variant="pill" liveCount={0} liveText="agents working now" href="#/agents" />);
    const idle = screen.getByTestId("standing-working");
    expect(idle.className).toContain("idle");
    expect(idle.textContent).toContain("Nobody working now");

    rerender(<LiveWorkMark variant="pill" liveCount={0} liveText="being worked on now" hideWhenIdle />);
    expect(screen.queryByTestId("standing-working")).toBeNull();
  });

  it("card variant renders pulsing mark only when liveCount > 0 and nothing at 0", () => {
    const { container, rerender } = render(<LiveWorkMark variant="card" liveCount={0} label="" />);
    expect(container.querySelector(".working")).toBeNull();
    expect(container.querySelector(".pulse-dot")).toBeNull();

    rerender(<LiveWorkMark variant="card" liveCount={1} label="Alice working" />);
    const mark = container.querySelector('[data-live-work-mark="card"]');
    expect(mark).not.toBeNull();
    expect(mark?.querySelector(".pulse-dot")).not.toBeNull();
    expect(mark?.textContent).toContain("Alice working");
  });

  it("WorkStands renders its working-now pill through LiveWorkMark", () => {
    render(<WorkStands working={1} counts={{ inProgress: 3, nextUp: 0, beingChecked: 0, watching: 0 }} />);
    const pill = screen.getByTestId("standing-working");
    expect(pill.getAttribute("data-live-work-mark")).toBe("pill");
    expect(pill.textContent).toContain("1 agent working now");
  });

  it("Board strip and card both render through LiveWorkMark from server workingAgents and card working", async () => {
    stubFetchByUrl({
      "/api/companies/c1/projects": [{ id: "p1", companyId: "c1", name: "App", repoUrl: null }],
      "/api/projects/p1/board": {
        project: { id: "p1", companyId: "c1", name: "App" },
        workingAgents: 1,
        withoutTicket: [],
        columns: [
          {
            id: "col-ip",
            name: "In progress",
            systemState: "in_progress",
            wipLimit: null,
            tickets: [
              card({ id: "t1", number: 1, title: "Active task", working: ["Alice working"], workingSince: new Date().toISOString() }),
              card({ id: "t2", number: 2, title: "Idle task", idleReason: "update_hold" }),
            ],
          },
        ],
      },
      "/api/companies/c1/features": { settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 0, features: [] },
      "/api/companies/c1/objectives": [],
      "/api/companies/c1/watchdog": { enabled: false },
      "/api/risk-tiers": [],
    });

    const { container } = render(<Board companies={[company]} projectId="p1" go={() => {}} onCompaniesChanged={() => {}} />);
    const pill = await screen.findByTestId("standing-working");
    expect(pill.getAttribute("data-live-work-mark")).toBe("pill");
    expect(pill.textContent).toContain("1 being worked on now");

    const cardMarks = container.querySelectorAll('[data-live-work-mark="card"]');
    expect(cardMarks).toHaveLength(1);
    expect(cardMarks[0]!.textContent).toContain("Alice working");
    // Every .pulse-dot on the page sits inside LiveWorkMark.
    const dots = [...container.querySelectorAll(".pulse-dot")];
    expect(dots).toHaveLength(1);
    expect(dots.every((d) => d.closest("[data-live-work-mark]") !== null)).toBe(true);
  });

  it("Dashboard strip renders through LiveWorkMark from server stats.running", async () => {
    stubFetchByUrl({
      "/api/companies/c1/dashboard": {
        agents: [],
        stats: {
          agents: 1,
          running: 1,
          paused: 0,
          inProgress: 3,
          inReview: 0,
          inProgressCounted: 3,
          nextUp: 0,
          beingChecked: 0,
          waitingGoLive: 0,
          watching: 0,
          open: 3,
          blocked: 0,
          decisionsWaiting: 0,
          monthCostMicros: 0,
          monthSubscriptionTokens: { input: 0, output: 0 },
          monthSubscriptionRuns: 0,
          monthSubscriptionUnrecorded: 0,
        },
        runsByDay: [],
        ticketsByDay: [],
        recentTickets: [],
      },
      "/api/companies/c1/merge-queue": { waitingCount: 0, stuckCount: 0 },
      "/api/companies/c1/start-block": { items: [], noFunding: [] },
      "/api/companies/c1/import-checklist": () => new Response(JSON.stringify({ error: "not_found" }), { status: 404 }),
    });

    render(<Dashboard company={company} />);
    const pill = await screen.findByTestId("standing-working");
    expect(pill.getAttribute("data-live-work-mark")).toBe("pill");
    expect(pill.textContent).toContain("1 agent working now");
  });
});
