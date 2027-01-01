// @vitest-environment jsdom
// BOS-4925: the Roadmap shows each milestone's date history, the scope when its date was set, and (for open
// milestones) the tickets and points added since, with estimated figures marked.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company, MilestoneHistory, MilestoneStatus, RoadmapMilestone } from "../src/api";
import { Roadmap } from "../src/pages/Roadmap";
import { addedSinceText, historyLines } from "../src/pages/RoadmapRows";
import { stubFetchByUrl } from "./stub-fetch";

const s = (day: string) => new Date(day).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const stamp = (n: number, hour = 21) => `${day(n)}T${String(hour).padStart(2, "0")}:00:00.000Z`;

const history: MilestoneHistory = {
  dateSetAt: stamp(-20),
  firstTargetDate: day(7),
  dateSetEstimated: true,
  dateChanges: [{ at: stamp(-5), oldDate: day(7), newDate: day(21), who: "the owner", reason: "Needs a real install", estimated: true }],
  doneAt: null,
  doneEstimated: false,
  scope: { at: stamp(-20), kind: "date_set", ticketCount: 3, points: 9, estimated: true },
  addedSince: { count: 2, points: 8, tickets: [{ id: "t9", ref: "BOS-9", title: "Later work", points: 5 }, { id: "t10", ref: "BOS-10", title: "More later work", points: 3 }] },
};

const ms = (id: string, title: string, status: MilestoneStatus, extra: Partial<RoadmapMilestone> = {}): RoadmapMilestone => ({
  id,
  title,
  targetDate: day(21),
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
  it("shows only confirmed additions until they leave or the date changes", async () => {
    const unknown = { ...history, dateSetAt: null, firstTargetDate: null, dateSetEstimated: false, dateChanges: [], scope: null };
    const tickets = Array.from({ length: 8 }, (_, i) => ({ id: String(i), ref: `BOS-${i + 1}`, title: "New work", points: 1 }));
    const joined = { ...unknown, addedSince: { partial: true as const, count: 8, points: 8, tickets } };
    stub([ms("m1", "Launch", "on_track", { history: joined })]);
    render(<Roadmap companies={[company]} tab="timeline" go={() => {}} />);
    const summary = "Boss Man has no record of the starting ticket list. 8 tickets (8 points) added since tracking began are still in this milestone.";
    expect((await screen.findByTestId("rm-added")).textContent).toBe(summary + " Open it to see the list.");
    const row = screen.getByText("Launch").closest("li")!;
    fireEvent.click(within(row).getByRole("button", { expanded: false }));
    expect(within(row).getByTestId("rm-history").textContent).toContain("When its first target date was set is not recorded.");
    expect(within(row).getByTestId("rm-added-all").querySelectorAll("li")).toHaveLength(8);
    expect(within(row).getByTestId("rm-added").textContent).toBe(summary);
    const partial = (...sizes: number[]) => addedLine({ ...unknown, addedSince: {
      partial: true, count: sizes.length, points: sizes.reduce((sum, n) => sum + n, 0),
      tickets: sizes.map((points, i) => ({ ...tickets[i]!, points })),
    } });
    const prefix = "Boss Man has no record of the starting ticket list. ";
    expect(partial(3, 1)).toBe(prefix + "2 tickets (4 points) added since tracking began are still in this milestone: BOS-1 (3 points), BOS-2 (1 point)");
    expect(partial(1)).toBe(prefix + "1 ticket (1 point) added since tracking began is still in this milestone: BOS-1 (1 point)");
    expect(partial(0)).toBe(prefix + "1 ticket added since tracking began is still in this milestone: BOS-1 (no size)");
    expect(partial(3, 0)).toBe(prefix + "2 tickets (3 known points) added since tracking began are still in this milestone: BOS-1 (3 points), BOS-2 (no size)");
    expect(partial()).toBeNull();
    expect(addedLine({ ...unknown, addedSince: null })).toBeNull();
    expect(addedLine({ ...unknown, scope: { kind: "date_change", at: stamp(-1), ticketCount: 8, points: 8, estimated: false },
      addedSince: { count: 0, points: 0, tickets: [] } })).toBe(`No tickets added since its date last changed on ${s(day(-1))}`);
  });

  it("shows the tickets and points added since the date was set on each open milestone, with estimated marked", async () => {
    stub([ms("m1", "Ready for anyone to install", "on_track")]);
    render(<Roadmap companies={[company]} tab="timeline" go={() => {}} />);
    const added = await screen.findByTestId("rm-added");
    expect(added.textContent).toBe(`2 tickets (8 points) added since its date was set on ${s(day(-20))} (estimated): BOS-9 (5 points), BOS-10 (3 points)`);
  });

  it("opens a row to show first date, date changes with who and reason, scope and done day", async () => {
    const done = ms("m2", "Shipped", "done", {
      targetDate: day(7),
      history: {
        ...history,
        doneAt: stamp(-7, 10),
        doneEstimated: true,
        addedSince: { count: 0, points: 0, tickets: [] },
      },
    });
    stub([ms("m1", "Launch", "on_track"), done]);
    render(<Roadmap companies={[company]} tab="timeline" go={() => {}} />);
    const row = (await screen.findByText("Launch")).closest("li")!;
    fireEvent.click(within(row).getByRole("button", { expanded: false }));
    const hist = within(row).getByTestId("rm-history");
    expect(hist.textContent).toContain(`First target date ${s(day(7))}, set on ${s(day(-20))} (both estimated).`);
    expect(hist.textContent).toContain(`${s(day(-5))} (estimated): date moved from ${s(day(7))} to ${s(day(21))} by the owner. Reason: Needs a real install.`);
    expect(hist.textContent).toContain(`It had 3 tickets (9 points) when its date was set on ${s(day(-20))} (estimated).`);

    // Done milestones carry their history too, inside the folded Done group.
    const group = screen.getByText(/^Done \(1/).closest("details")!;
    expect(group.querySelector("[data-testid='rm-done-history']")?.textContent).toContain(`The milestone became Done on ${s(day(-7))} (estimated).`);
  });

  it("marks only the latest scope as estimated, points to the expanded list and shows every addition once", async () => {
    const added = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, ref: `BOS-${i + 1}`, title: `Ticket ${i + 1}`, points: 1 }));
    const m = ms("m1", "Launch", "on_track", {
      history: {
        ...history,
        dateSetEstimated: true,
        scope: { at: stamp(-3, 0), kind: "date_set", ticketCount: 2, points: 4, estimated: false },
        addedSince: { count: 8, points: 8, tickets: added },
      },
    });
    stub([m]);
    render(<Roadmap companies={[company]} tab="timeline" go={() => {}} />);
    const line = await screen.findByTestId("rm-added");
    expect(line.textContent).toBe(`8 tickets (8 points) added since its date was set on ${s(day(-3))}. Open this milestone to see the list.`);
    const row = screen.getByText("Launch").closest("li")!;
    expect(within(row).queryByTestId("rm-added-all")).toBeNull();
    fireEvent.click(within(row).getByRole("button", { expanded: false }));
    expect(within(row).getByTestId("rm-added").textContent).toBe(`8 tickets (8 points) added since its date was set on ${s(day(-3))}.`);
    const all = within(row).getByTestId("rm-added-all");
    expect(within(all).getByRole("heading").textContent).toBe("Added tickets");
    for (let i = 1; i <= 8; i++) {
      expect(within(all).getAllByText(`BOS-${i} (1 point)`)).toHaveLength(1);
    }
    expect(within(row).getByTestId("rm-added").textContent).not.toContain("BOS-1");
  });

  it("points to the expanded list after a date change when more than six tickets were added", async () => {
    const added = Array.from({ length: 7 }, (_, i) => ({ id: `t${i}`, ref: `BOS-${i + 1}`, title: `Ticket ${i + 1}`, points: i === 6 ? 0 : 1 }));
    const m = ms("m1", "Launch", "on_track", {
      history: {
        ...history,
        dateChanges: [{ at: stamp(-5), oldDate: day(7), newDate: day(21), who: "the owner", reason: null, estimated: false }],
        scope: { at: stamp(-5), kind: "date_change", ticketCount: 2, points: 4, estimated: false },
        addedSince: { count: 7, points: 6, tickets: added },
      },
    });
    stub([m]);
    render(<Roadmap companies={[company]} tab="timeline" go={() => {}} />);
    const line = await screen.findByTestId("rm-added");
    expect(line.textContent).toBe(`7 tickets (6 points) added since its date last changed on ${s(day(-5))}. Open this milestone to see the list.`);
    const row = screen.getByText("Launch").closest("li")!;
    fireEvent.click(within(row).getByRole("button", { expanded: false }));
    const all = within(row).getByTestId("rm-added-all");
    expect(within(all).getAllByText("BOS-1 (1 point)")).toHaveLength(1);
    expect(within(all).getAllByText("BOS-7 (no size)")).toHaveLength(1);
  });

  it("says the date was last changed when the scope comes from a date change, and shows a reason ending in a full stop once", async () => {
    const moved = ms("m1", "Launch", "on_track", {
      history: {
        ...history,
        dateChanges: [{ at: stamp(-5), oldDate: day(7), newDate: day(21), who: "the owner", reason: "Needs a real install.", estimated: false }],
        scope: { at: stamp(-5), kind: "date_change", ticketCount: 2, points: 5, estimated: false },
        addedSince: { count: 1, points: 3, tickets: [{ id: "t11", ref: "BOS-11", title: "Later work", points: 3 }] },
      },
    });
    stub([moved]);
    render(<Roadmap companies={[company]} tab="timeline" go={() => {}} />);
    const line = await screen.findByTestId("rm-added");
    expect(line.textContent).toBe(`1 ticket (3 points) added since its date last changed on ${s(day(-5))}: BOS-11 (3 points)`);
    const row = screen.getByText("Launch").closest("li")!;
    fireEvent.click(within(row).getByRole("button", { expanded: false }));
    const hist = within(row).getByTestId("rm-history");
    expect(hist.textContent).toContain(`${s(day(-5))}: date moved from ${s(day(7))} to ${s(day(21))} by the owner. Reason: Needs a real install.`);
    expect(hist.textContent).not.toContain("..");
    expect(hist.textContent).toContain(`It had 2 tickets (5 points) when its date last changed on ${s(day(-5))}.`);
  });

  it("reads the added-since line in every case: one point, none, no size and no size at all", () => {
    const t = (ref: string, points: number) => ({ id: ref, ref, title: ref, points });
    expect(addedLine({ addedSince: { count: 1, points: 1, tickets: [t("BOS-11", 1)] } })).toBe(
      `1 ticket (1 point) added since its date was set on ${s(day(-20))} (estimated): BOS-11 (1 point)`,
    );
    expect(addedLine({ addedSince: { count: 0, points: 0, tickets: [] } })).toBe(`No tickets added since its date was set on ${s(day(-20))} (estimated)`);
    expect(addedLine({ addedSince: { count: 2, points: 5, tickets: [t("BOS-9", 5), t("BOS-12", 0)] } })).toBe(
      `2 tickets (5 points) added since its date was set on ${s(day(-20))} (estimated): BOS-9 (5 points), BOS-12 (no size)`,
    );
    expect(addedLine({ addedSince: { count: 1, points: 0, tickets: [t("BOS-12", 0)] } })).toBe(
      `1 ticket added since its date was set on ${s(day(-20))} (estimated): BOS-12 (no size)`,
    );
  });

  it("the milestone edit form sends the reason for a date change and the history shows it", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
    const first = ms("m1", "Launch", "on_track", {
      targetDate: day(7),
      history: { ...history, dateChanges: [], scope: { at: stamp(-20), kind: "date_set", ticketCount: 0, points: 0, estimated: false }, addedSince: { count: 0, points: 0, tickets: [] } },
    });
    let current = first;
    const patches: unknown[] = [];
    stubFetchByUrl({
      "/api/roadmap/features": [],
      "/api/roadmap": () => [{ id: "c1", name: "App Co", objectives: [{ id: "o1", title: "Ship it", priority: 1, status: "active", keyResults: [], milestones: [current] }] }],
      "/api/milestones/m1/tickets": [],
      "/api/milestones/m1": (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { title: string; targetDate: string; reason?: string };
        patches.push(body);
        current = {
          ...current,
          targetDate: body.targetDate,
          history: {
            ...current.history!,
            dateChanges: [...current.history!.dateChanges, { at: new Date().toISOString(), oldDate: day(7), newDate: body.targetDate, who: "the owner", reason: body.reason ?? null, estimated: false }],
          },
        };
        return {};
      },
    });
    render(<Roadmap companies={[company]} tab="timeline" go={() => {}} />);
    const row = (await screen.findByText("Launch")).closest("li")!;
    fireEvent.click(within(row).getByRole("button", { expanded: false }));
    const form = screen.getByLabelText("Target date").closest("form")!;
    expect(within(form).queryByLabelText("Reason for changing the target date (optional)")).toBeNull();
    fireEvent.change(within(form).getByLabelText("Target date"), { target: { value: day(21) } });
    fireEvent.change(within(form).getByLabelText("Reason for changing the target date (optional)"), { target: { value: "Waiting on a real install" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patches).toEqual([{ title: "Launch", targetDate: day(21), reason: "Waiting on a real install" }]));
    await waitFor(() => expect(screen.getByTestId("rm-history").textContent).toContain(`Reason: Waiting on a real install.`));
  });

  it("distinguishes the same calendar date a year apart for both moves and finishes", () => {
    const year = new Date().getUTCFullYear();
    const first = `${year - 1}-01-01`;
    const next = `${year}-01-01`;
    const at = `${first}T10:00:00.000Z`;
    const lines = histOf({ status: "done", targetDate: next }, {
      dateSetAt: at, firstTargetDate: first, dateSetEstimated: false,
      dateChanges: [{ at, oldDate: first, newDate: next, who: "the owner", reason: null, estimated: false }],
      scope: { at, kind: "date_change", ticketCount: 1, points: 3, estimated: false },
      lastFinishedAt: `${first}T23:59:00.000Z`, doneAt: `${next}T00:01:00.000Z`,
    });
    expect(lines).toEqual([
      `First target date ${s(first)}, set on ${s(first)}.`,
      `${s(first)}: date moved from ${s(first)} to ${s(next)} by the owner.`,
      `It had 1 ticket (3 points) when its date last changed on ${s(first)}.`,
      `The milestone became Done on ${s(next)}.`,
      `Its last ticket finished on ${s(first)}.`,
    ]);
  });

  it("reads the history lines in every case: first date, date changes, scope and done", () => {
    // First date: recorded, estimated, not recorded, and no date.
    expect(histOf({}, { dateSetEstimated: false, dateChanges: [], scope: null })).toEqual([
      `First target date ${s(day(7))}, set on ${s(day(-20))}.`,
    ]);
    expect(histOf({ targetDate: day(21) }, { dateSetAt: null, dateSetEstimated: false, firstTargetDate: null, dateChanges: [], scope: null })).toEqual([
      "When its first target date was set is not recorded.",
    ]);
    expect(histOf({ targetDate: null }, { dateSetAt: null, dateSetEstimated: false, firstTargetDate: null, dateChanges: [], scope: null })).toEqual([
      "No target date has been set.",
    ]);
    // A date change exists, so not even the no-date wording is shown.
    expect(
      histOf({ targetDate: null }, { dateSetAt: null, firstTargetDate: null, dateChanges: [{ at: stamp(-5), oldDate: null, newDate: day(21), who: "the owner", reason: null, estimated: false }], scope: null }),
    ).toEqual(["When its first target date was set is not recorded.", `${s(day(-5))}: date set to ${s(day(21))} by the owner.`]);

    // Date changes: moved with reason, no reason, removed, named agent, unknown agent, nobody recorded, estimated.
    expect(
      histOf({}, {
        dateSetEstimated: false,
        dateChanges: [
          { at: stamp(-5), oldDate: day(7), newDate: day(21), who: "the owner", reason: "Needs a real install", estimated: false },
          { at: stamp(-4), oldDate: day(21), newDate: day(27), who: "Basil - Background Developer", reason: null, estimated: false },
          { at: stamp(-3), oldDate: day(27), newDate: null, who: "an agent", reason: "Not needed yet?", estimated: true },
          { at: stamp(-2), oldDate: null, newDate: day(31), who: null, reason: null, estimated: false },
        ],
        scope: null,
      }),
    ).toEqual([
      `First target date ${s(day(7))}, set on ${s(day(-20))}.`,
      `${s(day(-5))}: date moved from ${s(day(7))} to ${s(day(21))} by the owner. Reason: Needs a real install.`,
      `${s(day(-4))}: date moved from ${s(day(21))} to ${s(day(27))} by Basil - Background Developer.`,
      `${s(day(-3))} (estimated): date ${s(day(27))} removed by an agent. Reason: Not needed yet?`,
      `${s(day(-2))}: date set to ${s(day(31))}.`,
    ]);

    // Scope: usual, one of each, no tickets, no sizes yet, and from a date change.
    expect(histOf({}, { dateSetEstimated: false, dateChanges: [], scope: { at: stamp(-20), kind: "date_set", ticketCount: 12, points: 34, estimated: true } })).toEqual([
      `First target date ${s(day(7))}, set on ${s(day(-20))}.`,
      `It had 12 tickets (34 points) when its date was set on ${s(day(-20))} (estimated).`,
    ]);
    expect(histOf({}, { dateSetEstimated: false, dateChanges: [], scope: { at: stamp(-20), kind: "date_set", ticketCount: 1, points: 1, estimated: false } })).toContain(
      `It had 1 ticket (1 point) when its date was set on ${s(day(-20))}.`,
    );
    expect(histOf({}, { dateSetEstimated: false, dateChanges: [], scope: { at: stamp(-20), kind: "date_set", ticketCount: 0, points: 0, estimated: false } })).toContain(
      `It had no tickets when its date was set on ${s(day(-20))}.`,
    );
    expect(histOf({}, { dateSetEstimated: false, dateChanges: [], scope: { at: stamp(-20), kind: "date_set", ticketCount: 3, points: 0, estimated: false } })).toContain(
      `It had 3 tickets (no sizes yet) when its date was set on ${s(day(-20))}.`,
    );
    expect(histOf({}, { dateSetEstimated: false, dateChanges: [], scope: { at: stamp(-5), kind: "date_change", ticketCount: 2, points: 5, estimated: false } })).toContain(
      `It had 2 tickets (5 points) when its date last changed on ${s(day(-5))}.`,
    );

    // Done last: a done milestone, and one that was done but is not done now.
    expect(histOf({ status: "done" }, { dateSetEstimated: false, dateChanges: [], doneAt: stamp(-7, 10), doneEstimated: true })).toEqual([
      `First target date ${s(day(7))}, set on ${s(day(-20))}.`,
      `It had 3 tickets (9 points) when its date was set on ${s(day(-20))} (estimated).`,
      `The milestone became Done on ${s(day(-7))} (estimated).`,
    ]);
    expect(histOf({ status: "on_track" }, { dateSetEstimated: false, dateChanges: [], doneAt: stamp(-7, 10), doneEstimated: false })).toContain(
      `It was done on ${s(day(-7))}, but is not done now.`,
    );
    // Done by a ticket leaving: its last ticket finished on an earlier recorded day, so both are shown, with the milestone's Done day first.
    const doneByLeaving = histOf({ status: "done" }, { dateSetEstimated: false, dateChanges: [], doneAt: stamp(-5, 10), lastFinishedAt: stamp(-8, 10), doneEstimated: false });
    expect(doneByLeaving.slice(-2)).toEqual([`The milestone became Done on ${s(day(-5))}.`, `Its last ticket finished on ${s(day(-8))}.`]);
    // Same day: only the milestone sentence.
    expect(histOf({ status: "done" }, { dateSetEstimated: false, dateChanges: [], doneAt: stamp(-5, 10), lastFinishedAt: stamp(-5, 15), doneEstimated: false }).at(-1)).toBe(
      `The milestone became Done on ${s(day(-5))}.`,
    );
  });
});
