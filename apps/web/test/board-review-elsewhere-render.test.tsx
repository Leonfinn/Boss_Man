// @vitest-environment jsdom
// BOS-3971: the plain In review lane read "0 / Nothing to review" while every ticket in review sat in the lanes to its
// right (Approved merging, Passed held, Being checked). At phone width those lanes are off-screen, so the owner saw an
// empty In review column beside a Blocked header naming "BOS-3567 (in review)". The lane's header now accounts for them.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Board as BoardData, Company } from "../src/api";
import { Board } from "../src/pages/Board";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [{ id: "a1", name: "Developer" }, { id: "a2", name: "Rex" }] } as Company;

const card = (id: string, n: number, stage: string | null) => ({
  id, number: n, title: `Review ticket ${n}`, systemState: "review", outcome: null, assigneeAgentId: "a1", assignedToOwner: false,
  dueDate: null, blockedBy: [], branch: "bossman/x", risk: "low", size: 1, planFirst: false, hasPlan: false, planApprovedAt: null,
  lastActivityAt: new Date().toISOString(), stateChangedAt: new Date().toISOString(), featureId: null, featureTitle: null,
  waitingOnOwner: false, reviewStage: stage, hold: stage === "held" ? { id: "h", ticketId: id, system: false, label: "waits on BOS-1", reason: "keep it back", reviewer: "Rex", waits: [], ready: false } : null,
});

function boardOf(tickets: ReturnType<typeof card>[]): BoardData {
  return {
    project: { id: "p1", companyId: "c1", name: "App" },
    workingAgents: 0,
    withoutTicket: [],
    doneTotal: 0,
    columns: [
      { id: "colB", name: "Blocked", systemState: "blocked", wipLimit: null, tickets: [] },
      { id: "colR", name: "Review", systemState: "review", wipLimit: null, tickets },
    ],
  } as unknown as BoardData;
}

function stub(board: BoardData) {
  stubFetchByUrl({
    "/api/companies/c1/projects": [{ id: "p1", companyId: "c1", name: "App", repoUrl: null }],
    "/api/companies/c1/features": { settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 0, features: [] },
    "/api/companies/c1/objectives": [],
    "/api/risk-tiers": [],
    "/api/companies/c1/watchdog": { settings: { enabled: false }, lastSweepAt: null, trippedAt: null, trippedReason: null, openFlags: 0 },
    "/api/projects/p1/board": board,
    "/api/companies/c1/merge-queue": { lines: [], held: [] },
  });
}

async function renderBoard(board: BoardData) {
  stub(board);
  const { container } = render(<Board companies={[company]} projectId="p1" go={() => {}} onCompaniesChanged={() => {}} />);
  // Wait for the board to load.
  await screen.findByTestId("lane-review-elsewhere", undefined, { timeout: 5000 }).catch(() => undefined);
  return container;
}

describe("the In review lane accounts for the tickets in its sibling lanes (BOS-3971)", () => {
  it("never reads 'Nothing to review' while approved, held and being-checked review tickets exist, and names them", async () => {
    const container = await renderBoard(boardOf([card("m1", 11, "merging"), card("h1", 12, "held"), card("c1", 13, "checking")]));
    const line = container.querySelector('[data-testid="lane-review-elsewhere"]');
    expect(line).not.toBeNull();
    expect(line!.textContent).toContain("0 waiting for review");
    expect(line!.textContent).toContain("1 merging");
    expect(line!.textContent).toContain("1 held");
    expect(line!.textContent).toContain("1 being checked");
    // The base lane's own count includes them, so the header never shows a bare 0 while they exist.
    const baseLane = Array.from(container.querySelectorAll("section.lane")).find((s) => s.querySelector("h2")?.textContent === "In review")!;
    expect(baseLane.querySelector(".lane-title .mono")!.textContent).toBe("3");
    // The base In review lane never says "Nothing to review" while these exist; it says where they are instead.
    expect(baseLane.textContent).not.toContain("Nothing to review");
    expect(baseLane.querySelector(".lane-empty")!.textContent).toContain("Nothing is waiting for a reviewer right now");
  });

  it("keeps 'Nothing to review' only when the project really has no review tickets", async () => {
    const container = await renderBoard(boardOf([]));
    expect(container.textContent).toContain("Nothing to review");
    expect(container.querySelector('[data-testid="lane-review-elsewhere"]')).toBeNull();
  });
});
