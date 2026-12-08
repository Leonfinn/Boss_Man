// @vitest-environment jsdom
// BOS-3711: the Board lane, the ticket page and the Dashboard show the same word for the same ticket, from the one shared
// stage function (packages/shared/src/stage-words.ts). A ticket in review reads "In review" everywhere (never "Review"); a
// ticket being checked or held reads its sub-stage on the Board and its page; a ticket waiting on the owner reads
// "Waiting for you" on its page, not its raw stored state.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { ticketStage } from "@boss-man/shared";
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

// The Board card fragments a review ticket carries (reviewStage, hold). The rest matches the ticket shape board-card-text uses.
const card = (over: Record<string, unknown>) => ({
  systemState: "review",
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
  reviewStage: null,
  waitingOnOwner: false,
  hold: null,
  pullRequestUrl: null,
  ...over,
});

/** Render the Board with one ticket in one review column (the default column is named "Review", as a new project's is). */
function board(over: Record<string, unknown>) {
  stubFetchByUrl({
    "/api/companies/c1/projects": [{ id: "p1", companyId: "c1", name: "App", repoUrl: null }],
    "/api/companies/c1/features": { settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 0, features: [] },
    "/api/companies/c1/objectives": [],
    "/api/risk-tiers": [],
    "/api/companies/c1/watchdog": { settings: { enabled: false }, lastSweepAt: null, trippedAt: null, trippedReason: null, openFlags: 0 },
    "/api/companies/c1/merge-queue": { running: [], waiting: [] },
    "/api/projects/p1/board": () => ({
      project: { id: "p1", companyId: "c1", name: "App" },
      doneTotal: 0,
      columns: [{ id: "colR", name: "Review", systemState: "review", wipLimit: null, tickets: [card({ id: "t1", number: 1, title: "The review ticket", ...over })] }],
    }),
  });
  render(<Board companies={[company]} projectId="p1" go={() => {}} onCompaniesChanged={() => {}} />);
}

/** The ticket page's Status tag (the Properties panel's stage word). */
async function ticketTag(over: Record<string, unknown>): Promise<string> {
  const at = new Date().toISOString();
  const t = { id: "t1", title: "The review ticket", systemState: "review", risk: "trivial", repoUrl: "https://github.com/example/app.git", defaultBranch: "main", branch: "bm/x", landing: "merge", verifyCommand: "pnpm test", ownerSignoff: false, projectId: "p1", project: "App", companyId: "c1", assignee: "Ada", assigneeAgentId: "a1", createdAt: at, lastActivityAt: at, monitorAttempts: 0, monitorMax: 5, acceptanceCriteria: [], ...over };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (url === "/api/tickets/t1") return json(t);
      if (url.includes("/reviews")) return json([]);
      if (url.includes("/links")) return json({ waitsOn: [], blocks: [], blockedBy: [] });
      if (url.endsWith("/artifacts") || url.includes("/runs") || url.includes("risk") || url.includes("objectives") || url.includes("/features")) return json([]);
      if (url.includes("/messages")) return json({ live: null, items: [] });
      return json({});
    }),
  );
  const { container } = render(<Ticket id="t1" companies={[company]} />);
  const status = await screen.findByText("Status");
  const dd = status.closest("dt")!.nextElementSibling as HTMLElement;
  const tag = dd.querySelector("span.tag") as HTMLElement;
  expect(container).toBeTruthy();
  return tag.textContent ?? "";
}

describe("one stage word on every screen (BOS-3711)", () => {
  it("a ticket awaiting review reads 'In review' on the Board lane, its page and the Dashboard", async () => {
    board({ reviewStage: "awaiting_review" });
    expect((await screen.findByRole("heading", { name: "In review" })).textContent).toBe("In review");
    cleanup();
    expect(await ticketTag({})).toBe("In review");
    cleanup();
    render(<RecentTaskTag t={{ state: "review", outcome: null }} />);
    expect(screen.getByText("In review")).toBeTruthy();
    // The one function gives the same word for the same facts.
    expect(ticketStage({ systemState: "review", reviewStage: "awaiting_review" }).words).toBe("In review");
    expect(ticketStage({ systemState: "review" }).words).toBe("In review");
  });

  it("a ticket being checked reads 'Being checked' on the Board and its page", async () => {
    board({ reviewStage: "checking" });
    // The Board's checking lane says so, and the card carries the tag too.
    expect(await screen.findByRole("heading", { name: "Being checked" })).toBeTruthy();
    expect(screen.getAllByText("Being checked").length).toBeGreaterThan(0);
    cleanup();
    expect(await ticketTag({ checkHoldAt: new Date().toISOString() })).toBe("Being checked");
    expect(ticketStage({ systemState: "review", reviewStage: "checking" }).words).toBe("Being checked");
  });

  it("a passed, held ticket reads 'Passed, held' on the Board and its page", async () => {
    board({ reviewStage: "held", hold: { id: "h1", system: true, reason: "waits on BOS-9", reviewer: null, releaseAt: null, ready: false, label: "waits on BOS-9", waits: [] } });
    expect(await screen.findByRole("heading", { name: "Passed, held" })).toBeTruthy();
    cleanup();
    expect(await ticketTag({ hold: { id: "h1", system: true, reason: "waits on BOS-9", reviewer: null, releaseAt: null, ready: false, label: "waits on BOS-9", waits: [] } })).toBe("Passed, held");
    expect(ticketStage({ systemState: "review", reviewStage: "held" }).words).toBe("Passed, held");
  });

  it("a ticket waiting on the owner reads 'Waiting for you' on its page, not its raw stored state", async () => {
    // The bug: a ticket in the Board's "Your review" lane read Blocked / Watching / In review on its own page.
    for (const systemState of ["blocked", "watching", "in_progress"]) {
      cleanup();
      expect(await ticketTag({ systemState, ownerSignoff: false, signoff: "waiting" })).toBe("Waiting for you");
    }
    for (const systemState of ["blocked", "watching", "in_progress", "review"]) {
      expect(ticketStage({ systemState, waitingOnOwner: true }).words).toBe("Waiting for you");
    }
  });
});
