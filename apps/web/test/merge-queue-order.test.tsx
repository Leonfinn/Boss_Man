// @vitest-environment jsdom
// BOS-3948: the Merges tab lists the most active tickets first (seated, then next in line, then waiting), and the
// Quick checks tab lists running checks above queued ones. The owner saw the "On GitHub" tickets buried at the bottom.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { MergeQueue, orderMergeWaiting, orderQuickChecks, type WaitingState } from "../src/pages/MergeQueue";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };

type Row = { id: string; state: WaitingState };
const row = (id: string, state: WaitingState): Row => ({ id, state });

describe("orderMergeWaiting (BOS-3948)", () => {
  it("puts seated tickets first, then next in line, then the rest, keeping the server's order inside each group", () => {
    // Delivered in the server's order: next-in-line first (it sorts by place), the On GitHub ones last, as the owner saw.
    const rows = [
      row("slot-1", "waiting_for_check_capacity"),
      row("slot-2", "waiting_for_slot"),
      row("other", "waiting_for_other_ticket"),
      row("ci-1", "waiting_for_ci"),
      row("held", "held"),
      row("ci-2", "waiting_for_ci"),
      row("seat", "waiting_for_seat"),
    ];
    expect(orderMergeWaiting(rows).map((r) => r.id)).toEqual(["ci-1", "ci-2", "slot-1", "slot-2", "seat", "other", "held"]);
  });

  it("is stable and does not mutate the rows it is given", () => {
    const rows = [row("ci", "waiting_for_ci"), row("a", "waiting_for_slot"), row("b", "waiting_for_slot"), row("c", "waiting_for_slot")];
    const before = rows.map((r) => r.id);
    const once = orderMergeWaiting(rows);
    const twice = orderMergeWaiting(rows);
    expect(once.map((r) => r.id)).toEqual(twice.map((r) => r.id));
    expect(once.map((r) => r.id)).toEqual(["ci", "a", "b", "c"]);
    expect(rows.map((r) => r.id)).toEqual(before);
  });
});

describe("orderQuickChecks (BOS-3948)", () => {
  it("puts running checks above queued ones, keeping each group's order", () => {
    const rows = [{ state: "waiting" }, { state: "running" }, { state: "waiting" }, { state: "running" }];
    expect(orderQuickChecks(rows).map((r) => r.state)).toEqual(["running", "running", "waiting", "waiting"]);
  });
});

const base = { companyId: "c1", slots: 5, serverHost: "docker-01", recent: [], waitingCount: 0, lineCount: 0, stuckCount: 0 };
const runningRow = { ticketId: "run", ref: "APP-1", title: "Merging now", phase: "checking", startedAt: new Date(Date.now() - 4 * 60_000).toISOString(), startedBy: "the merge gate", minutes: 4, what: "merge_check", slot: 1, overLimit: false };
const waitRow = (id: string, ref: string, state: WaitingState): Record<string, unknown> => ({
  ticketId: id,
  ref,
  title: `Ticket ${ref}`,
  minutes: 9,
  state,
  label: "waiting",
  stuck: false,
  next: null,
  actor: "system",
  decisionId: null,
  risk: "low",
  urgent: false,
  failedCheck: false,
});

describe("Merges tab order (BOS-3948)", () => {
  it("shows the seated ticket above the waiting ones, and the position numbers run to the tab's count", async () => {
    const waiting = [
      waitRow("w1", "APP-11", "waiting_for_check_capacity"),
      waitRow("w2", "APP-12", "waiting_for_slot"),
      waitRow("w3", "APP-13", "waiting_for_other_ticket"),
      waitRow("on-gh", "APP-14", "waiting_for_ci"),
      waitRow("w4", "APP-15", "held"),
    ];
    const view = { ...base, running: [runningRow], waiting, waitingCount: waiting.length, lineCount: 1 + waiting.length };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => json(String(url).includes("check-queue") ? { slots: 5, running: 0, rows: [] } : view)));
    render(<MergeQueue companies={[company]} companyId="c1" />);
    await screen.findByText("Ticket APP-14");

    const rows = [...document.querySelectorAll("article[data-state-word]")];
    const title = (r: Element) => r.querySelector("a")?.textContent?.replace(/\s+/g, " ").trim();
    // The On GitHub ticket is first, then the next-in-line ones, then the rest of the waiting tickets.
    expect(rows.map(title)).toEqual(["APP-14 Ticket APP-14", "APP-11 Ticket APP-11", "APP-12 Ticket APP-12", "APP-13 Ticket APP-13", "APP-15 Ticket APP-15"]);
    // Positions follow the new order: the single running merge is unnumbered and conceptually 1, so the first waiting row is 2.
    expect(rows.map((r) => r.querySelector(".mq-pos")?.textContent)).toEqual(["2", "3", "4", "5", "6"]);
    // The last number is the tab's own count (1 running + 5 waiting).
    expect(within(screen.getByRole("tab", { name: /Merges/ })).getByLabelText("6 in the merge queue")).toBeTruthy();
  });
});

describe("Quick checks tab order (BOS-3948)", () => {
  it("shows a running check above a queued one even when the server lists the queued one first", async () => {
    window.location.hash = "#/merge-queue/c1/checks";
    const queued = { id: "q1", ticketId: "tq", ref: "APP-71", title: "Queued check", kind: "quick", requestedBy: "Bungle", state: "waiting", position: 1, minutes: 3, fixesMain: false, heldBy: null, heldByMain: false };
    const running = { id: "r1", ticketId: "tr", ref: "APP-72", title: "Running check", kind: "quick", requestedBy: "Bungle", state: "running", position: null, minutes: 1, fixesMain: false, heldBy: null, heldByMain: false };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => json(String(url).includes("check-queue") ? { slots: 5, running: 1, serverHost: "docker-01", rows: [queued, running] } : { ...base, running: [], waiting: [] })));
    render(<MergeQueue companies={[company]} companyId="c1" />);
    await screen.findByText("Running check");
    const rows = [...document.querySelectorAll("article[data-check-state]")];
    expect(rows.map((r) => r.getAttribute("data-check-state"))).toEqual(["running", "waiting"]);
  });
});
