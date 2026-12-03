// BOS-3357 (row 169): the merge-line export's column lists and limits. The CSV header is built from
// these constants, while the JSON rows are built by exportRow / jobRow / reusedRow / cardRow, so a
// column added to one side and not the other silently shifts every CSV cell. These pin the exact
// order, check each list has no repeats, and check each row builder emits exactly its list's keys.
import { describe, expect, it } from "vitest";
import {
  CARD_COLUMNS,
  CHECK_JOB_COLUMNS,
  MERGE_LINE_COLUMNS,
  MERGE_LINE_EXPORT_DEFAULT,
  MERGE_LINE_EXPORT_MAX,
  cardRow,
  exportRow,
  jobRow,
  reusedRow,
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
});

describe("CHECK_JOB_COLUMNS", () => {
  it("names every exported check-job field once, in order", () => {
    expect(CHECK_JOB_COLUMNS).toEqual([
      "ticket_id",
      "kind",
      "scope",
      "queued",
      "started",
      "finished",
      "outcome",
      "reused",
      "ran_on",
      "busy_at_start",
      "ran",
      "steps",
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
