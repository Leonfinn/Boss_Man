// @vitest-environment jsdom
// BOS-4925: the Roadmap shows each milestone's date history, the scope when its date was set, and (for open
// milestones) the tickets and points added since, with estimated figures marked.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company, MilestoneHistory, MilestoneStatus, RoadmapMilestone } from "../src/api";
import { Roadmap } from "../src/pages/Roadmap";
import { addedSinceText, historyLines } from "../src/pages/RoadmapRows";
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
  dateChanges: [{ at: "2026-11-29T21:00:00.000Z", oldDate: "2026-11-30", newDate: "2026-12-14", who: "the owner", reason: "Needs a real install", estimated: true }],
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

const addedLine = (extra: Partial<MilestoneHistory>) => addedSinceText(ms("m1", "Launch", "on_track", { history: { ...history, ...extra } }));
const histOf = (extra: Partial<RoadmapMilestone> = {}, h: Partial<MilestoneHistory> = {}) => historyLines(ms("m1", "Launch", "on_track", { history: { ...history, ...h }, ...extra }));

describe("milestone history on the Roadmap (BOS-4925)", () => {
  it("shows the tickets and points added since the date was set on each open milestone, with estimated marked", async () => {
    stub([ms("m1", "Ready for anyone to install", "on_track")]);
    render(<Roadmap companies={[company]} tab="timeline" go={() => {}} />);
    const added = await screen.findByTestId("rm-added");
    expect(added.textContent).toBe(`2 tickets (8 points) added since its date was set on ${s("2026-11-23")} (estimated): BOS-9 (5 points), BOS-10 (3 points)`);
  });

  it("opens a row to show first date, date changes with who and reason, scope and done day", async () => {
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
    expect(hist.textContent).toContain(`First target date ${s("2026-11-30")}, set on ${s("2026-11-23")} (both estimated).`);
    expect(hist.textContent).toContain(`${s("2026-11-29")} (estimated): date moved from ${s("2026-11-30")} to ${s("2026-12-14")} by the owner. Reason: Needs a real install.`);
    expect(hist.textContent).toContain(`It had 3 tickets (9 points) when its date was set on ${s("2026-11-23")} (estimated).`);

    // Done milestones carry their history too, inside the folded Done group.
    const group = screen.getByText(/^Done \(1/).closest("details")!;
    expect(group.querySelector("[data-testid='rm-done-history']")?.textContent).toContain(`Its last ticket finished on ${s("2026-11-28")} (estimated).`);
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
      `8 tickets (8 points) added since its date was set on ${s("2026-12-01")}: BOS-1 (1 point), BOS-2 (1 point), BOS-3 (1 point), BOS-4 (1 point), BOS-5 (1 point), BOS-6 (1 point) and 2 more`,
    );
  });

  it("says the date was last changed when the scope comes from a date change, and shows a reason ending in a full stop once", async () => {
    const moved = ms("m1", "Launch", "on_track", {
      history: {
        ...history,
        dateChanges: [{ at: "2026-11-29T21:00:00.000Z", oldDate: "2026-11-30", newDate: "2026-12-14", who: "the owner", reason: "Needs a real install.", estimated: false }],
        scope: { at: "2026-11-29T21:00:00.000Z", kind: "date_change", ticketCount: 2, points: 5, estimated: false },
        addedSince: { count: 1, points: 3, tickets: [{ id: "t11", ref: "BOS-11", title: "Later work", points: 3 }] },
      },
    });
    stub([moved]);
    render(<Roadmap companies={[company]} tab="timeline" go={() => {}} />);
    const line = await screen.findByTestId("rm-added");
    expect(line.textContent).toBe(`1 ticket (3 points) added since its date last changed on ${s("2026-11-29")}: BOS-11 (3 points)`);
    const row = screen.getByText("Launch").closest("li")!;
    fireEvent.click(within(row).getByRole("button", { expanded: false }));
    const hist = within(row).getByTestId("rm-history");
    expect(hist.textContent).toContain(`${s("2026-11-29")}: date moved from ${s("2026-11-30")} to ${s("2026-12-14")} by the owner. Reason: Needs a real install.`);
    expect(hist.textContent).not.toContain("..");
    expect(hist.textContent).toContain(`It had 2 tickets (5 points) when its date last changed on ${s("2026-11-29")}.`);
  });

  it("reads the added-since line in every case: one point, none, no size and no size at all", () => {
    const t = (ref: string, points: number) => ({ id: ref, ref, title: ref, points });
    expect(addedLine({ addedSince: { count: 1, points: 1, tickets: [t("BOS-11", 1)] } })).toBe(
      `1 ticket (1 point) added since its date was set on ${s("2026-11-23")} (estimated): BOS-11 (1 point)`,
    );
    expect(addedLine({ addedSince: { count: 0, points: 0, tickets: [] } })).toBe(`No tickets added since its date was set on ${s("2026-11-23")} (estimated)`);
    expect(addedLine({ addedSince: { count: 2, points: 5, tickets: [t("BOS-9", 5), t("BOS-12", 0)] } })).toBe(
      `2 tickets (5 points) added since its date was set on ${s("2026-11-23")} (estimated): BOS-9 (5 points), BOS-12 (no size)`,
    );
    expect(addedLine({ addedSince: { count: 1, points: 0, tickets: [t("BOS-12", 0)] } })).toBe(
      `1 ticket added since its date was set on ${s("2026-11-23")} (estimated): BOS-12 (no size)`,
    );
  });

  it("reads the history lines in every case: first date, date changes, scope and done", () => {
    // First date: recorded, estimated, not recorded, and no date.
    expect(histOf({}, { dateSetEstimated: false, dateChanges: [], scope: null })).toEqual([
      `First target date ${s("2026-11-30")}, set on ${s("2026-11-23")}.`,
    ]);
    expect(histOf({ targetDate: "2026-12-14" }, { dateSetAt: null, dateSetEstimated: false, firstTargetDate: null, dateChanges: [], scope: null })).toEqual([
      "When its first target date was set is not recorded.",
    ]);
    expect(histOf({ targetDate: null }, { dateSetAt: null, dateSetEstimated: false, firstTargetDate: null, dateChanges: [], scope: null })).toEqual([
      "No target date has been set.",
    ]);
    // A date change exists, so not even the no-date wording is shown.
    expect(
      histOf({ targetDate: null }, { dateSetAt: null, firstTargetDate: null, dateChanges: [{ at: "2026-11-29T21:00:00.000Z", oldDate: null, newDate: "2026-12-14", who: "the owner", reason: null, estimated: false }], scope: null }),
    ).toEqual(["When its first target date was set is not recorded.", `${s("2026-11-29")}: date set to ${s("2026-12-14")} by the owner.`]);

    // Date changes: moved with reason, no reason, removed, named agent, unknown agent, nobody recorded, estimated.
    expect(
      histOf({}, {
        dateSetEstimated: false,
        dateChanges: [
          { at: "2026-11-29T21:00:00.000Z", oldDate: "2026-11-30", newDate: "2026-12-14", who: "the owner", reason: "Needs a real install", estimated: false },
          { at: "2026-12-01T21:00:00.000Z", oldDate: "2026-12-14", newDate: "2026-12-20", who: "Basil - Background Developer", reason: null, estimated: false },
          { at: "2026-12-02T21:00:00.000Z", oldDate: "2026-12-20", newDate: null, who: "an agent", reason: "Not needed yet?", estimated: true },
          { at: "2026-12-03T21:00:00.000Z", oldDate: null, newDate: "2026-12-24", who: null, reason: null, estimated: false },
        ],
        scope: null,
      }),
    ).toEqual([
      `First target date ${s("2026-11-30")}, set on ${s("2026-11-23")}.`,
      `${s("2026-11-29")}: date moved from ${s("2026-11-30")} to ${s("2026-12-14")} by the owner. Reason: Needs a real install.`,
      `${s("2026-12-01")}: date moved from ${s("2026-12-14")} to ${s("2026-12-20")} by Basil - Background Developer.`,
      `${s("2026-12-02")} (estimated): date ${s("2026-12-20")} removed by an agent. Reason: Not needed yet?`,
      `${s("2026-12-03")}: date set to ${s("2026-12-24")}.`,
    ]);

    // Scope: usual, one of each, no tickets, no sizes yet, and from a date change.
    expect(histOf({}, { dateSetEstimated: false, dateChanges: [], scope: { at: "2026-11-23T21:00:00.000Z", kind: "date_set", ticketCount: 12, points: 34, estimated: true } })).toEqual([
      `First target date ${s("2026-11-30")}, set on ${s("2026-11-23")}.`,
      `It had 12 tickets (34 points) when its date was set on ${s("2026-11-23")} (estimated).`,
    ]);
    expect(histOf({}, { dateSetEstimated: false, dateChanges: [], scope: { at: "2026-11-23T21:00:00.000Z", kind: "date_set", ticketCount: 1, points: 1, estimated: false } })).toContain(
      `It had 1 ticket (1 point) when its date was set on ${s("2026-11-23")}.`,
    );
    expect(histOf({}, { dateSetEstimated: false, dateChanges: [], scope: { at: "2026-11-23T21:00:00.000Z", kind: "date_set", ticketCount: 0, points: 0, estimated: false } })).toContain(
      `It had no tickets when its date was set on ${s("2026-11-23")}.`,
    );
    expect(histOf({}, { dateSetEstimated: false, dateChanges: [], scope: { at: "2026-11-23T21:00:00.000Z", kind: "date_set", ticketCount: 3, points: 0, estimated: false } })).toContain(
      `It had 3 tickets (no sizes yet) when its date was set on ${s("2026-11-23")}.`,
    );
    expect(histOf({}, { dateSetEstimated: false, dateChanges: [], scope: { at: "2026-11-29T21:00:00.000Z", kind: "date_change", ticketCount: 2, points: 5, estimated: false } })).toContain(
      `It had 2 tickets (5 points) when its date last changed on ${s("2026-11-29")}.`,
    );

    // Done last: a done milestone, and one that was done but is not done now.
    expect(histOf({ status: "done" }, { dateSetEstimated: false, dateChanges: [], doneAt: "2026-12-22T10:00:00.000Z", doneEstimated: true })).toEqual([
      `First target date ${s("2026-11-30")}, set on ${s("2026-11-23")}.`,
      `It had 3 tickets (9 points) when its date was set on ${s("2026-11-23")} (estimated).`,
      `Its last ticket finished on ${s("2026-12-22")} (estimated).`,
    ]);
    expect(histOf({ status: "on_track" }, { dateSetEstimated: false, dateChanges: [], doneAt: "2026-12-22T10:00:00.000Z", doneEstimated: false })).toContain(
      `It was done on ${s("2026-12-22")}, but is not done now.`,
    );
  });
});
