// @vitest-environment jsdom
// BOS-3072: an idle card (state age, no due date, nobody working) printed a lone "0" from `working.length`.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Board } from "../src/pages/Board";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [{ id: "a1", name: "Developer" }] } as Company;

describe("idle board card foot (BOS-3072)", () => {
  it("prints no stray 0 before the time in state", async () => {
    stubFetchByUrl({
      "/api/companies/c1/projects": [{ id: "p1", companyId: "c1", name: "App", repoUrl: null }],
      "/api/companies/c1/features": { settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 0, features: [] },
      "/api/companies/c1/objectives": [],
      "/api/risk-tiers": [],
      "/api/companies/c1/watchdog": { settings: { enabled: false }, lastSweepAt: null, trippedAt: null, trippedReason: null, openFlags: 0 },
      "/api/projects/p1/board": {
        project: { id: "p1", companyId: "c1", name: "App" },
        doneTotal: 0,
        columns: [
          {
            id: "colR",
            name: "Review",
            systemState: "review",
            wipLimit: null,
            tickets: [
              { id: "t1", number: 1, title: "Idle card", systemState: "review", outcome: null, assigneeAgentId: "a1", assignedToOwner: false, dueDate: null, blockedBy: [], branch: null, risk: null, planFirst: false, hasPlan: false, planApprovedAt: null, lastActivityAt: new Date().toISOString(), stateChangedAt: new Date(Date.now() - 5 * 3_600_000).toISOString(), featureId: null, featureTitle: null, working: [] },
            ],
          },
        ],
      },
    });
    render(<Board companies={[company]} projectId="p1" go={() => {}} onCompaniesChanged={() => {}} />);
    const card = (await screen.findByText("Idle card")).closest("article")!;
    const end = card.querySelector(".end")!;
    expect(end.querySelector(".state-age")).not.toBeNull();
    expect(end.textContent).not.toMatch(/(^|\s)0/);
    expect(end.querySelectorAll("span.mono").length).toBe(1);
  });
});
