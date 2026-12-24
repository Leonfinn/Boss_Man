// @vitest-environment jsdom
// BOS-3711: the Board lane, the ticket page and the Dashboard show the same word for the same ticket, from the one shared
// stage function (packages/shared/src/stage-words.ts). The server test (apps/server/test/ticket-lane-agreement.test.ts)
// pins that all three routes give the same lane facts for the same ticket; here the three screens are driven from one
// record at a time and must print the same words.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { REVIEW_STAGE_WORDS, ticketStage } from "@boss-man/shared";
import { Board } from "../src/pages/Board";
import { Ticket } from "../src/pages/Ticket";
import { RecentTaskTag } from "../src/pages/Dashboard";
import { stubFetchByUrl } from "./stub-fetch";

Element.prototype.scrollIntoView = () => {};
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] } as Company;

type LaneRecord = {
  systemState: string;
  reviewStage?: "awaiting_review" | "merging" | "held" | "checking" | "held_before_review" | null;
  waitingOnOwner?: boolean;
};

const hold = { id: "h1", system: true, reason: "waits on BOS-9", reviewer: null, releaseAt: null, ready: false, label: "waits on BOS-9", waits: [] };

// The Board card fragments a review ticket carries (reviewStage, hold). The rest matches the ticket shape board-card-text uses.
const card = (rec: LaneRecord) => ({
  id: "t1",
  number: 1,
  title: "The review ticket",
  systemState: rec.systemState,
  outcome: null,
  assigneeAgentId: null,
  assignedToOwner: false,
  dueDate: null,
  blockedBy: [],
  branch: null,
  risk: null,
  planFirst: false,
  hasPlan: false,
  planApprovedAt: null,
  // test-clock-ok: rendered text only (the Board card's "last active" line, never fed to a clock)
  lastActivityAt: new Date().toISOString(),
  featureId: null,
  featureTitle: null,
  reviewStage: rec.reviewStage ?? null,
  waitingOnOwner: rec.waitingOnOwner ?? false,
  hold: rec.reviewStage === "held" ? hold : null,
  pullRequestUrl: null,
});

/** Render the Board with one ticket in its column, plus an empty default review column as a real board always has. */
function board(rec: LaneRecord) {
  cleanup();
  const own = { id: `col-${rec.systemState}`, name: rec.systemState === "review" ? "Review" : rec.systemState, systemState: rec.systemState, wipLimit: null, tickets: [card(rec)] };
  const columns = rec.systemState === "review" ? [own] : [own, { id: "colR", name: "Review", systemState: "review", wipLimit: null, tickets: [] }];
  stubFetchByUrl({
    "/api/companies/c1/projects": [{ id: "p1", companyId: "c1", name: "App", repoUrl: null }],
    "/api/companies/c1/features": { settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 0, features: [] },
    "/api/companies/c1/objectives": [],
    "/api/risk-tiers": [],
    "/api/companies/c1/watchdog": { settings: { enabled: false }, lastSweepAt: null, trippedAt: null, trippedReason: null, openFlags: 0 },
    "/api/companies/c1/merge-queue": { running: [], waiting: [] },
    "/api/projects/p1/board": {
      project: { id: "p1", companyId: "c1", name: "App" },
      doneTotal: 0,
      columns,
    },
  });
  render(<Board companies={[company]} projectId="p1" go={() => {}} onCompaniesChanged={() => {}} />);
}

/** The Board's word for this record: the sub-lane heading for a review sub-stage, or the owner lane for an owner wait. */
async function boardWord(rec: LaneRecord): Promise<string> {
  board(rec);
  if (rec.waitingOnOwner) {
    const heading = (await screen.findByRole("heading", { name: "Your review" })).textContent ?? "";
    const hint = (await screen.findByTestId("owner-asks-lane-stage-words")).textContent ?? "";
    expect(hint).toBe(REVIEW_STAGE_WORDS.waitingForYou ?? "");
    // The raw stored state ("Blocked", "Watching", "In progress") is not the lane's word for it.
    expect(screen.queryByRole("heading", { name: ticketStage({ systemState: rec.systemState }).words })).toBeNull();
    return heading;
  }
  const word = ticketStage(rec).words;
  return (await screen.findByRole("heading", { name: word })).textContent ?? "";
}

/** The ticket page's Status tag (the Properties panel's stage word), with every list the page reads stubbed. */
async function ticketTag(rec: LaneRecord): Promise<string> {
  cleanup();
  const at = new Date().toISOString();
  const t = {
    id: "t1",
    number: 1,
    ref: "APP-1",
    title: "The review ticket",
    systemState: rec.systemState,
    outcome: null,
    reviewStage: rec.reviewStage ?? null,
    waitingOnOwner: rec.waitingOnOwner ?? false,
    risk: "trivial",
    repoUrl: "https://github.com/example/app.git",
    defaultBranch: "main",
    branch: "bm/x",
    landing: "merge",
    verifyCommand: "pnpm test",
    ownerSignoff: false,
    projectId: "p1",
    project: "App",
    companyId: "c1",
    assignee: "Ada",
    assigneeAgentId: "a1",
    createdAt: at,
    lastActivityAt: at,
    monitorAttempts: 0,
    monitorMax: 5,
    acceptanceCriteria: [],
    blockedUntil: null,
    blockedUntilReason: null,
    body: null,
    stateNote: null,
  };
  stubFetchByUrl({
    "/api/tickets/t1": t,
    "/api/tickets/t1/reviews": [],
    "/api/tickets/t1/links": { waitsOn: [], blocks: [], blockedBy: [] },
    "/api/tickets/t1/artifacts": [],
    "/api/tickets/t1/images": [],
    "/api/tickets/t1/runs": [],
    "/api/tickets/t1/checks": { checks: [] },
    "/api/tickets/t1/messages": { live: null, items: [], hasMore: false },
    "/api/tickets/t1/record": { runs: { total: 0, errored: 0 }, spendMicros: 0, capMicros: null, lastCheck: null, filesChanged: null },
    "/api/tickets/t1/state-history": { state: rec.systemState, complete: true, transitions: [] },
    "/api/tickets/t1/related": { feature: null, parent: null, subtasks: [], peers: [], waitsOn: [], blocks: [], mentioned: [] },
    "/api/companies/c1/features": { settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 0, features: [] },
    "/api/companies/c1/objectives": [],
    "/api/companies/c1/merge-queue/t1/status": { statusLine: null },
    "/api/companies/c1/watchdog/actions": [],
    "/api/companies/c1/start-block": { items: [], noFunding: [] },
    "/api/tickets/t1/landing": { landing: null },
    "/api/tickets/t1/ci": { ci: null },
    "/api/risk-tiers": [],
  });
  render(<Ticket id="t1" companies={[company]} />);
  const status = await screen.findByText("Status");
  const dd = status.closest("dt")!.nextElementSibling as HTMLElement;
  const tag = dd.querySelector("span.tag") as HTMLElement;
  return tag.textContent ?? "";
}

/** The Dashboard's recent-task tag (the real Dashboard row component) for the same record. */
async function dashboardTag(rec: LaneRecord): Promise<string> {
  cleanup();
  render(<RecentTaskTag t={{ state: rec.systemState, outcome: null, reviewStage: rec.reviewStage ?? null, waitingOnOwner: rec.waitingOnOwner }} />);
  return (screen.getByText(/In review|Being checked|Approved, merging|Passed, held|Waiting for you|Blocked|Watching|In progress/)).textContent ?? "";
}

describe("one stage word on every screen (BOS-3711)", () => {
  it.each([
    ["In review", { systemState: "review", reviewStage: "awaiting_review", waitingOnOwner: false }],
    ["Being checked", { systemState: "review", reviewStage: "checking", waitingOnOwner: false }],
    ["Passed, held", { systemState: "review", reviewStage: "held", waitingOnOwner: false }],
  ] satisfies Array<[string, LaneRecord]>)("a review ticket reads %s on the Board lane, its page and the Dashboard", async (word, rec) => {
    expect(await boardWord(rec)).toBe(word);
    expect(await ticketTag(rec)).toBe(word);
    expect(await dashboardTag(rec)).toBe(word);
    expect(ticketStage(rec).words).toBe(word);
  });

  it("a ticket awaiting review uses the one base word when only the stored state is known", async () => {
    expect(ticketStage({ systemState: "review" }).words).toBe("In review");
    expect(await dashboardTag({ systemState: "review" })).toBe("In review");
  });

  it("a ticket waiting on the owner reads 'Waiting for you' on the Board, its page and the Dashboard, not its raw stored state", async () => {
    for (const systemState of ["blocked", "watching", "in_progress"]) {
      const rec: LaneRecord = { systemState, reviewStage: null, waitingOnOwner: true };
      // The Board puts it in its owner lane ("Your review") and explains the "Waiting for you" stage word.
      expect(await boardWord(rec)).toBe("Your review");
      expect(await ticketTag(rec)).toBe("Waiting for you");
      expect(await dashboardTag(rec)).toBe("Waiting for you");
      expect(ticketStage(rec).words).toBe("Waiting for you");
    }
  });
});
