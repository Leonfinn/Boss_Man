// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { dayAndTimeWords, dayWords } from "../src/dates";
import { Board } from "../src/pages/Board";
import { Dashboard } from "../src/pages/Dashboard";
import { Ticket } from "../src/pages/Ticket";
import { blockedUntilWords, waitLine } from "../src/ticket-wait-line";
import { stubFetchByUrl } from "./stub-fetch";

// BOS-3162 (BOS-3153 finding 7): a repeating job parked to a date says "Parked until <date>" everywhere (its Board
// card, its ticket page, the Dashboard's Recent tasks), shows no amber "blocked 10 d" age, and the reason's own full
// stop is not doubled.

Element.prototype.scrollIntoView = () => {};
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const company = { id: "c1", name: "App Co", mission: null, paused: false, ticketPrefix: "BOS", agents: [] } as unknown as Company;
const day = 86_400_000;
const ahead = new Date(Date.now() + 5 * day).toISOString();
const behind = new Date(Date.now() - day).toISOString();
const tenDaysAgo = new Date(Date.now() - 10 * day).toISOString();
const parkedOn = dayWords(ahead);

describe("blockedUntilWords and the wait line (BOS-3162)", () => {
  it("a repeating job with its date ahead is Parked until the day, with no time and no doubled full stop", () => {
    const text = blockedUntilWords({ recurring: true, blockedUntil: ahead, blockedUntilReason: "Runs every Saturday." });
    expect(text).toBe(`Parked until ${parkedOn}: Runs every Saturday.`);
    expect(text).not.toContain("..");
  });

  it("a reason with no full stop of its own gets one", () => {
    expect(blockedUntilWords({ recurring: true, blockedUntil: ahead, blockedUntilReason: "Runs every Saturday" })).toBe(`Parked until ${parkedOn}: Runs every Saturday.`);
    expect(blockedUntilWords({ recurring: true, blockedUntil: ahead })).toBe(`Parked until ${parkedOn}.`);
  });

  it("a real block with a date keeps its time and says Blocked until, and its reason's full stop is not doubled either", () => {
    const text = blockedUntilWords({ recurring: false, blockedUntil: ahead, blockedUntilReason: "Vendor fix lands." });
    expect(text).toBe(`Blocked until ${dayAndTimeWords(ahead)}: Vendor fix lands.`);
    expect(text).toMatch(/^Blocked until \d{1,2} [A-Z][a-z]{2}( \d{4})?, .*: Vendor fix lands\.$/);
    expect(text).not.toContain("..");
    // Same-year omits the year; crossing New Year names it (BOS-4940).
    const midYear = new Date(2026, 5, 10, 12, 0).getTime();
    const sameYear = new Date(2026, 5, 15, 14, 30).toISOString();
    expect(blockedUntilWords({ recurring: false, blockedUntil: sameYear, blockedUntilReason: "Vendor fix lands." }, midYear)).toMatch(/^Blocked until 15 Jun, .*30( (AM|PM))?: Vendor fix lands\.$/);
    const lateDec = new Date(2026, 11, 27, 12, 0).getTime();
    const nextYear = new Date(2027, 0, 1, 14, 30).toISOString();
    expect(blockedUntilWords({ recurring: false, blockedUntil: nextYear, blockedUntilReason: "Vendor fix lands." }, lateDec)).toMatch(/^Blocked until 1 Jan 2027, .*30( (AM|PM))?: Vendor fix lands\.$/);
    // A repeating job whose date has passed is not parked any more.
    expect(blockedUntilWords({ recurring: true, blockedUntil: behind })).toMatch(/^Blocked until /);
  });

  it("the ticket page's top line for a parked job says nothing is stuck", () => {
    const line = waitLine({ systemState: "blocked", recurring: true, blockedUntil: ahead, blockedUntilReason: "Runs every Saturday." }, false);
    expect(line?.text).toBe(`Parked until ${parkedOn}: Runs every Saturday.`);
    expect(line?.ownerAction).toMatch(/Nothing is stuck/);
    expect(waitLine({ systemState: "blocked", recurring: false, blockedUntil: ahead }, false)?.text).toMatch(/^Blocked until /);
  });
});

describe("Ticket page (BOS-3162)", () => {
  it("a parked repeating job says Parked until at the top and nowhere says Blocked until", async () => {
    const at = new Date().toISOString();
    const ticket = { id: "t1", title: "Saturday sweep", systemState: "blocked", recurring: true, blockedUntil: ahead, blockedUntilReason: "Runs every Saturday.", risk: "low", repoUrl: null, defaultBranch: "main", branch: null, landing: "merge", ownerSignoff: false, projectId: "p1", project: "App", companyId: "c1", assignee: "Ada", assigneeAgentId: "a1", createdAt: at, lastActivityAt: at, monitorAttempts: 0, monitorMax: 5 };
    stubFetchByUrl({
      "/api/tickets/t1": ticket,
      "/api/tickets/t1/reviews": [],
      "/api/tickets/t1/links": { waitsOn: [], blocks: [], blockedBy: [] },
      "/api/tickets/t1/messages": { live: null, items: [] },
      "/api/tickets/t1/*": [],
      "/api/companies/c1/merge-queue/t1/status": { statusLine: null },
      "/api/companies/c1/*": [],
      "/api/risk-tiers": [],
    });
    render(<Ticket id="t1" companies={[company]} />);
    const line = await screen.findByTestId("ticket-wait-line");
    expect(line.textContent).toContain(`Parked until ${parkedOn}: Runs every Saturday.`);
    expect(document.body.textContent).not.toContain("Blocked until");
    expect(document.body.textContent).not.toContain("Saturday..");
  });
});

const card = (over: Record<string, unknown>) => ({ systemState: "blocked", outcome: null, assigneeAgentId: null, assignedToOwner: false, dueDate: null, blockedBy: [], branch: null, risk: null, planFirst: false, plan: null, planApprovedAt: null, ...over });

describe("Board card (BOS-3162)", () => {
  it("a parked job's card shows its date and no amber age, and a really blocked card still shows its age", async () => {
    stubFetchByUrl({
      "/api/companies/c1/projects": [{ id: "p1", companyId: "c1", name: "App", repoUrl: null }],
      "/api/projects/p1/board": {
        project: { id: "p1", companyId: "c1", name: "App" },
        columns: [
          {
            id: "col4",
            name: "Blocked",
            systemState: "blocked",
            wipLimit: null,
            tickets: [
              card({ id: "r1", title: "Saturday sweep", recurring: true, blockedUntil: ahead, stateChangedAt: tenDaysAgo }),
              card({ id: "n1", title: "Really stuck", stateChangedAt: tenDaysAgo }),
            ],
          },
        ],
      },
      "/api/companies/c1/features": { settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 0, features: [] },
      "/api/companies/c1/objectives": [],
      "/api/companies/c1/watchdog": { enabled: false },
      "/api/risk-tiers": [],
    });
    render(<Board companies={[company]} projectId="p1" go={() => {}} onCompaniesChanged={() => {}} />);
    const lane = await screen.findByRole("region", { name: "Parked until" });
    const date = within(lane).getByTestId("board-parked-until");
    expect(date.textContent).toBe(`until ${parkedOn}`);
    expect(lane.querySelector(".state-age")).toBeNull();
    expect(lane.querySelector(".old")).toBeNull();
    // The real block beside it keeps its amber age (the control: the age is only dropped for the parked lane).
    const blocked = screen.getByRole("region", { name: "Blocked" });
    expect(blocked.querySelector(".state-age.old")?.textContent).toBe("10 d blocked");
    expect(within(blocked).queryByTestId("board-parked-until")).toBeNull();
  });
});

describe("Dashboard Recent tasks (BOS-3162)", () => {
  it("tags a parked job with its date, and a really blocked one Blocked", async () => {
    const at = new Date().toISOString();
    stubFetchByUrl({
      "/api/companies/c1/dashboard": {
        agents: [],
        stats: { agents: 0, running: 0, paused: 0, inProgress: 0, inReview: 0, inProgressCounted: 0, nextUp: 0, beingChecked: 0, waitingGoLive: 0, watching: 0, open: 2, blocked: 1, parkedUntil: 1, decisionsWaiting: 0, monthCostMicros: 0, monthSubscriptionTokens: { input: 0, output: 0 }, monthSubscriptionRuns: 0, monthSubscriptionUnrecorded: 0 },
        runsByDay: [],
        ticketsByDay: [],
        recentTickets: [
          { id: "r1", title: "Saturday sweep", state: "blocked", outcome: null, assignee: "Ada", lastActivityAt: at, parkedUntil: ahead },
          { id: "n1", title: "Really stuck", state: "blocked", outcome: null, assignee: "Ada", lastActivityAt: at },
        ],
      },
      "/api/companies/c1/merge-queue": { waitingCount: 0, stuckCount: 0 },
      "/api/companies/c1/start-block": { items: [], noFunding: [] },
      // BOS-3269: this company wasn't imported, so there is no "Finish moving in" list.
      "/api/companies/c1/import-checklist": () => new Response(JSON.stringify({ error: "not_found" }), { status: 404 }),
    });
    render(<Dashboard company={company} />);
    const sweep = (await screen.findByText("Saturday sweep")).closest("li")!;
    expect(sweep.querySelector(".tag")?.textContent).toBe(`Parked until ${parkedOn}`);
    expect(sweep.querySelector(".tag.red")).toBeNull();
    const stuck = screen.getByText("Really stuck").closest("li")!;
    expect(stuck.querySelector(".tag")?.textContent).toBe("Blocked");
  });
});
