// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WATCH_WORDS } from "@boss-man/shared";
import type { Company } from "../src/api";
import { Board } from "../src/pages/Board";
import { Dashboard } from "../src/pages/Dashboard";
import { phrasesWithTwoNumbers } from "./one-phrase-one-number";
import { stubFetchByUrl } from "./stub-fetch";

// BOS-3043 (from BOS-2965): on one page a count phrase ("watching", "waiting for go-live") must show one number. Each
// page is rendered once from a fixture with in-progress, merged, watching and waiting-for-go-live tickets. Board and
// Dashboard are not compared with each other: the Board counts in the browser and the Dashboard from the server, so
// their numbers can differ for a few seconds.

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
});

/** The page's text with a space between elements. body.textContent runs them together ("3 watchingHow the board works"), and the helper then finds no number for the phrase. */
function pageText(): string {
  const parts: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) parts.push(n.textContent ?? "");
  return parts.join(" ");
}

const sha ="a".repeat(40);
const company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] } as unknown as Company;
const card = (over: Record<string, unknown>) => ({ systemState: "ready", outcome: null, assigneeAgentId: null, assignedToOwner: false, dueDate: null, blockedBy: [], branch: null, risk: null, planFirst: false, plan: null, planApprovedAt: null, ...over });

// 2 waiting for go-live, 3 watching, 2 in progress.
const board = {
  project: { id: "p1", companyId: "c1", name: "App" },
  columns: [
    { id: "col2", name: "In progress", systemState: "in_progress", wipLimit: null, tickets: [card({ id: "i1", title: "Build A", systemState: "in_progress" }), card({ id: "i2", title: "Build B", systemState: "in_progress" })] },
    {
      id: "col4",
      name: "Watching",
      systemState: "watching",
      wipLimit: null,
      tickets: [
        card({ id: "g1", title: "Held one", systemState: "watching", mergeCommit: sha, goLiveWaiting: true }),
        card({ id: "g2", title: "Held two", systemState: "watching", mergeCommit: sha, goLiveWaiting: true }),
        card({ id: "w1", title: "Watch one", systemState: "watching", mergeCommit: sha, goLiveWaiting: false }),
        card({ id: "w2", title: "Watch two", systemState: "watching", mergeCommit: sha, goLiveWaiting: false }),
        card({ id: "w3", title: "Watch three", systemState: "watching", mergeCommit: sha, goLiveWaiting: false }),
      ],
    },
  ],
};

describe("one count phrase, one number (BOS-3043)", () => {
  it("Board", async () => {
    stubFetchByUrl({
      "/api/companies/c1/projects": [{ id: "p1", companyId: "c1", name: "App", repoUrl: null }],
      "/api/projects/p1/board": board,
      "/api/companies/c1/features": { settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 0, features: [] },
      "/api/companies/c1/objectives": [],
      "/api/companies/c1/watchdog": { enabled: false },
      "/api/risk-tiers": [],
    });
    render(<Board companies={[company]} projectId="p1" go={() => {}} onCompaniesChanged={() => {}} />);
    // Found by its count, not its name, so a changed heading still reaches the phrase check below.
    const totalEl = await screen.findByTestId("lane-merged-total");
    const lane = totalEl.closest("header")!;
    const total = Number(totalEl.textContent);
    expect(total).toBe(5);
    // The fixture really shows the phrases, so a pass is not an empty page.
    expect(screen.getByTestId("standing-watching").textContent).toContain("3 checking live");
    expect(screen.getByTestId("standing-waitingGoLive").textContent).toContain("2 waiting for go-live");
    const text = pageText();
    // A heading like "Merged, watching" names each of its comma parts with the heading's number.
    const heading = within(lane).getByRole("heading", { level: 2 }).textContent ?? "";
    const heads = heading.split(",").map((p) => ({ phrase: p.trim(), n: total }));
    expect(phrasesWithTwoNumbers(text, heads)).toEqual([]);
  });

  it("Dashboard", async () => {
    stubFetchByUrl({
      "/api/companies/c1/dashboard": {
        agents: [],
        stats: { agents: 0, running: 1, paused: 0, inProgress: 2, inReview: 0, inProgressCounted: 2, nextUp: 0, beingChecked: 0, waitingGoLive: 2, watching: 3, open: 0, blocked: 0, decisionsWaiting: 0, monthCostMicros: 0, monthSubscriptionTokens: { input: 0, output: 0 }, monthSubscriptionRuns: 0, monthSubscriptionUnrecorded: 0 },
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
    await screen.findByTestId("standing-watching");
    expect(screen.getByTestId("standing-watching").textContent).toContain("3 checking live");
    expect(screen.getByTestId("standing-waitingGoLive").textContent).toContain("2 waiting for go-live");
    expect(phrasesWithTwoNumbers(pageText())).toEqual([]);
  });

  // BOS-3081: a busy-agent card sits in the lane (heading 3) but is left out of the strip's "in progress" (2). The
  // heading and the card must say what is left out, so the two numbers do not read as a fault.
  it("Board: an In progress card left out of the count says so", async () => {
    const busyBoard = {
      ...board,
      columns: [
        {
          ...board.columns[0]!,
          tickets: [...board.columns[0]!.tickets, card({ id: "b1", title: "Busy one", systemState: "in_progress", wipExempt: "busy", busyOnNumber: 3 }), card({ id: "b2", title: "Plan one", systemState: "in_progress", wipExempt: "plan" })],
        },
        board.columns[1]!,
      ],
    };
    stubFetchByUrl({
      "/api/companies/c1/projects": [{ id: "p1", companyId: "c1", name: "App", repoUrl: null }],
      "/api/projects/p1/board": busyBoard,
      "/api/companies/c1/features": { settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 0, features: [] },
      "/api/companies/c1/objectives": [],
      "/api/companies/c1/watchdog": { enabled: false },
      "/api/risk-tiers": [],
    });
    render(<Board companies={[company]} projectId="p1" go={() => {}} onCompaniesChanged={() => {}} />);
    const note = await screen.findByTestId("lane-busy-left-out");
    // One busy-agent card and one plan-with-owner card: both are left out, so the hint counts both.
    expect(note.textContent).toContain('2 left out of "in progress" above');
    expect(screen.getByText(/Not counted in "in progress": plan with owner/)).toBeTruthy();
    expect(screen.getByText(/right now\. Not counted in "in progress"\./)).toBeTruthy();
    // BOS-3527: no card has a run going, so the strip says nobody is on them (plain), and lists each with its reason.
    expect(screen.getByTestId("standing-working").textContent).toContain("Nobody working now");
    expect(screen.getByTestId("standing-inProgress").textContent).toMatch(/in progress, nobody on them now/);
    fireEvent.click(screen.getByTestId("standing-inProgress"));
    const list = screen.getByTestId("standing-idle-list").textContent ?? "";
    expect(list).toContain("waiting on a plan approval");
    expect(list).toContain("agent busy on");
  });
});
