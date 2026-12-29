// @vitest-environment jsdom
// BOS-4925: the Roadmap shows each milestone's date history, the scope when its date was set, and (for open
// milestones) the tickets and points added since, with estimated figures marked.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company, MilestoneHistory, MilestoneStatus, RoadmapMilestone } from "../src/api";
import { Roadmap } from "../src/pages/Roadmap";
import { short } from "../src/short-date";
import { stubFetchByUrl } from "./stub-fetch";

const s = (day: string) => short(day);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

const history: MilestoneHistory = {
  dateSetAt: "2026-11-23T21:00:00.000Z",
  firstTargetDate: "2026-11-30",
  dateSetEstimated: true,
  dateChanges: [{ at: "2026-11-29T21:00:00.000Z", oldDate: "2026-11-30", newDate: "2026-12-14", who: "Owner", reason: "Needs a real install", estimated: true }],
  doneAt: null,
  doneEstimated: false,
  scope: { at: "2026-11-23T21:00:00.000Z", kind: "date_set", ticketCount: 3, points: 9, estimated: true },
  addedSince: { count: 2, points: 8, tickets: [{ id: "t9", ref: "BOS-9", title: "Later work", points: 5 }, { id: "t10", ref: "BOS-10", title: "More later work", points: 3 }] },
};

const ms = (id: string, title: string, status: MilestoneStatus, extra: Partial<RoadmapMilestone> = {}): RoadmapMilestone => ({
  id,
  title,
  targetDate: "2026-12-14",
  total: 5,
  done: 3,
  blocked: 0,
  active: 1,
  status,
  horizon: "now",
  pinned: null,
  finishedAt: null,
  forecast: { pointsDone: 9, pointsLeft: 8, unsized: 0, pace: 3, expectedFinish: day(25), daysLate: 0 },
  history,
  ...extra,
});

function stub(milestones: RoadmapMilestone[]) {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  stubFetchByUrl({
    "/api/roadmap/features": [],
    "/api/roadmap": [{ id: "c1", name: "App Co", objectives: [{ id: "o1", title: "Ship it", priority: 1, status: "active", keyResults: [], milestones }] }],
    "/api/milestones/*": [],
  });
}

describe("milestone history on the Roadmap (BOS-4925)", () => {
  it("shows the tickets and points added since the date was set on each open milestone, with estimated marked", async () => {
    stub([ms("m1", "Ready for anyone to install", "on_track")]);
    render(<Roadmap companies={[company]} tab="timeline" go={() => {}} />);
    const added = await screen.findByTestId("rm-added");
    expect(added.textContent).toBe(`Since its date was set ${s("2026-11-23")} (estimated): 2 tickets added, 8 points: BOS-9 (5 points), BOS-10 (3 points)`);
  });

  it("opens a row to show date set, first target date, date changes with who and reason, scope and done day", async () => {
    const done = ms("m2", "Shipped", "done", {
      targetDate: "2026-11-30",
      history: {
        ...history,
        doneAt: "2026-11-28T10:00:00.000Z",
        doneEstimated: true,
        addedSince: { count: 0, points: 0, tickets: [] },
      },
    });
    stub([ms("m1", "Launch", "on_track"), done]);
    render(<Roadmap companies={[company]} tab="timeline" go={() => {}} />);
    const row = (await screen.findByText("Launch")).closest("li")!;
    fireEvent.click(within(row).getByRole("button", { expanded: false }));
    const hist = within(row).getByTestId("rm-history");
    expect(hist.textContent).toContain(`Date set ${s("2026-11-23")} (estimated); first target date ${s("2026-11-30")}.`);
    expect(hist.textContent).toContain(`${s("2026-11-29")}: moved from ${s("2026-11-30")} to ${s("2026-12-14")} by Owner — Needs a real install (estimated).`);
    expect(hist.textContent).toContain(`Tickets and points when its date was set (${s("2026-11-23")}): 3 tickets, 9 points (estimated).`);

    // Done milestones carry their history too, inside the folded Done group.
    const group = screen.getByText(/^Done \(1/).closest("details")!;
    expect(group.querySelector("[data-testid='rm-done-history']")?.textContent).toContain(`Marked done ${s("2026-11-28")} (estimated).`);
  });

  it("marks only the latest scope as estimated, and caps the inline added list", async () => {
    const added = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, ref: `BOS-${i + 1}`, title: `Ticket ${i + 1}`, points: 1 }));
    const m = ms("m1", "Launch", "on_track", {
      history: {
        ...history,
        dateSetEstimated: true,
        scope: { at: "2026-12-01T00:00:00.000Z", kind: "date_set", ticketCount: 2, points: 4, estimated: false },
        addedSince: { count: 8, points: 8, tickets: added },
      },
    });
    stub([m]);
    render(<Roadmap companies={[company]} tab="timeline" go={() => {}} />);
    const line = await screen.findByTestId("rm-added");
    expect(line.textContent).toBe(
      `Since its date was set ${s("2026-12-01")}: 8 tickets added, 8 points: BOS-1 (1 point), BOS-2 (1 point), BOS-3 (1 point), BOS-4 (1 point), BOS-5 (1 point), BOS-6 (1 point) and 2 more`,
    );
  });

  it("says the date was last moved when the scope comes from a date change, and shows a reason ending in a full stop once", async () => {
    const moved = ms("m1", "Launch", "on_track", {
      history: {
        ...history,
        dateChanges: [{ at: "2026-11-29T21:00:00.000Z", oldDate: "2026-11-30", newDate: "2026-12-14", who: "Owner", reason: "Needs a real install.", estimated: false }],
        scope: { at: "2026-11-29T21:00:00.000Z", kind: "date_change", ticketCount: 2, points: 5, estimated: false },
        addedSince: { count: 1, points: 3, tickets: [{ id: "t11", ref: "BOS-11", title: "Later work", points: 3 }] },
      },
    });
    stub([moved]);
    render(<Roadmap companies={[company]} tab="timeline" go={() => {}} />);
    const line = await screen.findByTestId("rm-added");
    expect(line.textContent).toBe(`Since its date was last moved ${s("2026-11-29")}: 1 ticket added, 3 points: BOS-11 (3 points)`);
    const row = screen.getByText("Launch").closest("li")!;
    fireEvent.click(within(row).getByRole("button", { expanded: false }));
    const hist = within(row).getByTestId("rm-history");
    expect(hist.textContent).toContain(`${s("2026-11-29")}: moved from ${s("2026-11-30")} to ${s("2026-12-14")} by Owner — Needs a real install.`);
    expect(hist.textContent).not.toContain("..");
    expect(hist.textContent).toContain(`Tickets and points when its date was last moved (${s("2026-11-29")}): 2 tickets, 5 points.`);
  });
});
