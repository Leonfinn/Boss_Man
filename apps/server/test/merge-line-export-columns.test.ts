// BOS-3357 (row 169): the merge-line export's column lists and limits. The CSV header is built from
// these constants, while the JSON rows are built by exportRow / jobRow / reusedRow / cardRow, so a
// column added to one side and not the other silently shifts every CSV cell. These pin the exact
// order, check each list has no repeats, and check each row builder emits exactly its list's keys.
import { describe, expect, it } from "vitest";
import {
  CARD_COLUMNS,
  CHECK_JOB_COLUMNS,
  GITHUB_CALL_COLUMNS,
  MERGE_LINE_COLUMNS,
  MERGE_LINE_EXPORT_DEFAULT,
  MERGE_LINE_EXPORT_MAX,
  SUPPLY_CARD_COLUMNS,
  cardRow,
  exportRow,
  githubCallRow,
  jobRow,
  repeatsFor,
  reusedRow,
  supplyCardRow,
} from "../src/mcp-merge-line.js";

const at = new Date("2026-11-09T00:00:00.000Z");

describe("merge-line export limits", () => {
  it("defaults to 5000 rows and caps at 20000", () => {
    expect(MERGE_LINE_EXPORT_DEFAULT).toBe(5000);
    expect(MERGE_LINE_EXPORT_MAX).toBe(20_000);
    expect(Number.isInteger(MERGE_LINE_EXPORT_DEFAULT)).toBe(true);
    expect(Number.isInteger(MERGE_LINE_EXPORT_MAX)).toBe(true);
    expect(MERGE_LINE_EXPORT_MAX).toBeGreaterThan(MERGE_LINE_EXPORT_DEFAULT);
  });
});

describe("MERGE_LINE_COLUMNS", () => {
  it("names every exported merge-line field once, in order", () => {
    expect(MERGE_LINE_COLUMNS).toEqual([
      "ticket_id",
      "at",
      "event",
      "hold",
      "why",
      "heldMs",
      "check",
      "passed",
      "by",
      "commit",
      "with",
      "files",
      "note",
      "action",
      "rebuilds",
      "reason",
    ]);
    expect(new Set(MERGE_LINE_COLUMNS).size).toBe(MERGE_LINE_COLUMNS.length);
  });

  it("exportRow emits exactly those keys, in that order", () => {
    const row = exportRow({ ticketId: "t-1", at, detail: { event: "merged" } });
    expect(Object.keys(row)).toEqual([...MERGE_LINE_COLUMNS]);
  });

  // BOS-4217: a seat hold's reason leaves the server, so the after-merge reading can tell a cap wait from an update or a restart.
  it("exports a seat hold's reason, and its detail for 'other'", () => {
    expect(exportRow({ ticketId: "t-1", at, detail: { event: "hold_started", hold: "train", why: "slots_full" } }).why).toBe("slots_full");
    expect(exportRow({ ticketId: "t-1", at, detail: { event: "hold_started", hold: "train", why: "other", whyText: "the fix is landing first" } }).why).toBe("other: the fix is landing first");
    // Another event's detail is not leaked into the column.
    expect(exportRow({ ticketId: "t-1", at, detail: { event: "merged", why: "main_moved" } }).why).toBeNull();
  });
});

describe("CHECK_JOB_COLUMNS", () => {
  it("names every exported check-job field once, in order", () => {
    expect(CHECK_JOB_COLUMNS).toEqual([
      "ticket_id",
      "kind",
      "scope",
      "tree",
      "queued",
      "started",
      "finished",
      "outcome",
      "reused",
      "ran_on",
      "busy_at_start",
      "ran",
      "steps",
      "squeeze",
      "repeats",
      "reason",
    ]);
    expect(new Set(CHECK_JOB_COLUMNS).size).toBe(CHECK_JOB_COLUMNS.length);
  });

  it("jobRow and reusedRow emit exactly those keys, in that order", () => {
    const job = jobRow({
      ticketId: "t-1",
      kind: "pre_review",
      scope: "quick",
      state: "queued",
      queuedAt: at,
      startedAt: null,
      endedAt: null,
    });
    const reused = reusedRow({ ticketId: "t-1", at, detail: { scope: "quick", outcome: "passed", reused: "passed" } });
    expect(Object.keys(job)).toEqual([...CHECK_JOB_COLUMNS]);
    expect(Object.keys(reused)).toEqual([...CHECK_JOB_COLUMNS]);
  });

  it("jobRow carries a reason only for a cancelled or stuck job, and repeatsFor counts earlier passes per ticket (BOS-3710)", () => {
    const row = (state: string, reason: string | null) => jobRow({ ticketId: "t-1", kind: "pre_review", scope: "quick", state, queuedAt: at, startedAt: null, endedAt: null, reason });
    expect(row("cancelled", "The ticket left review, so its merge check was stopped.").reason).toBe("The ticket left review, so its merge check was stopped.");
    expect(row("stuck", "No output for 20 minutes while running.").reason).toBe("No output for 20 minutes while running.");
    expect(row("passed", "leftover")).toMatchObject({ reason: null });
    expect(row("failed", "exit 1")).toMatchObject({ reason: null });

    const t = (min: number) => new Date(at.getTime() + min * 60_000);
    const job = (id: string, ticketId: string, state: string, queuedAt: Date) => ({ id, ticketId, kind: "pre_review", state, queuedAt });
    const counts = repeatsFor([job("a", "t-1", "passed", t(0)), job("b", "t-1", "failed", t(10)), job("c", "t-1", "passed", t(20)), job("d", "t-2", "passed", t(5)), job("e", "t-1", "passed", t(30))]);
    // t-1: a first (0), b after one pass (1), c after one (1), e after two (2); t-2: d is its ticket's first (0).
    expect([counts.get("a"), counts.get("b"), counts.get("c"), counts.get("d"), counts.get("e")]).toEqual([0, 1, 1, 0, 2]);
  });
});

describe("CARD_COLUMNS", () => {
  it("names every exported card field once, in order", () => {
    expect(CARD_COLUMNS).toEqual([
      "card_id",
      "ticket_id",
      "card",
      "raised",
      "first_rung",
      "rung",
      "to_owner",
      "outcome",
      "answer",
      "answered_by",
      "closed",
      "minutes",
    ]);
    expect(new Set(CARD_COLUMNS).size).toBe(CARD_COLUMNS.length);
  });

  it("cardRow emits exactly those keys, in that order", () => {
    const row = cardRow({ id: "d-1", createdAt: at, status: "open", answer: null, answeredAt: null, context: { ticketId: "t-1" } });
    expect(Object.keys(row)).toEqual([...CARD_COLUMNS]);
  });
});

describe("SUPPLY_CARD_COLUMNS (BOS-3957)", () => {
  it("names every exported supply-card field once, in order", () => {
    expect(SUPPLY_CARD_COLUMNS).toEqual([
      "card_id",
      "company_id",
      "raised",
      "closed",
      "card_closed",
      "outcome",
      "demand_count",
      "supply",
      "in_review",
      "builders",
    ]);
    expect(new Set(SUPPLY_CARD_COLUMNS).size).toBe(SUPPLY_CARD_COLUMNS.length);
  });

  it("supplyCardRow emits exactly those keys, in that order, and reads each builder", () => {
    const row = supplyCardRow({ id: "e-1", companyId: "c-1", startedAt: at, metAt: null, subjectRef: { demand: ["Ann", "Bob"], supply: 0, inReview: 3, builders: [{ name: "Ann", idleSince: at.toISOString(), ownInReview: 2 }, { name: "Bob", idleSince: at.toISOString(), ownInReview: 1 }] }, cardStatus: "open", cardAnsweredAt: null });
    expect(Object.keys(row)).toEqual([...SUPPLY_CARD_COLUMNS]);
    expect(row.builders).toBe(`Ann = ${at.toISOString()} (own 2 in Review); Bob = ${at.toISOString()} (own 1 in Review)`);
    expect(row.outcome).toBe("open");
    expect(row.demand_count).toBe(2);
    expect(row.in_review).toBe(3);
  });
});

describe("GITHUB_CALL_COLUMNS (BOS-4245)", () => {
  it("names every exported GitHub call count field once, in order", () => {
    expect(GITHUB_CALL_COLUMNS).toEqual(["hour", "project_id", "token_name", "kind", "result", "count"]);
    expect(new Set(GITHUB_CALL_COLUMNS).size).toBe(GITHUB_CALL_COLUMNS.length);
  });

  it("githubCallRow emits exactly those keys, in that order, with empty projectId mapped to null", () => {
    const row = githubCallRow({ hour: at, projectId: "", tokenName: "GIT_CI_TOKEN", kind: "push", result: "ok", count: 4 });
    expect(Object.keys(row)).toEqual([...GITHUB_CALL_COLUMNS]);
    expect(row).toEqual({
      hour: at.toISOString(),
      project_id: null,
      token_name: "GIT_CI_TOKEN",
      kind: "push",
      result: "ok",
      count: 4,
    });
  });
});
