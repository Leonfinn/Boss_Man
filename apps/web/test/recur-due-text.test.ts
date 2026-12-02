// BOS-3298 (row 144): recurDueText formats the next due instant a regular job carries, in the browser's zone, and says
// nothing when a job has no next time. Fixed instants only: no clock.
import { describe, expect, it } from "vitest";
import { recurDueText } from "../src/components/RecurringTag";

const OPTS = { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" } as const;

// One fixed next-due instant from each schedule kind: an hours slot, a weekly slot and a monthly slot.
const HOURS_NEXT = "2026-12-08T09:00:00.000Z";
const WEEKLY_NEXT = "2026-12-14T08:30:00.000Z";
const MONTHLY_NEXT = "2026-12-31T06:30:00.000Z";

// The helper renders in the browser's zone and locale, so the expected words are built the same way (row 144's note):
// this is what a person in that zone sees, and the test does not depend on the machine's zone.
const expected = (iso: string) => new Date(iso).toLocaleString(undefined, OPTS);

describe("recurDueText (BOS-3298, row 144)", () => {
  it("shows the next time for an hours schedule", () => {
    expect(recurDueText(HOURS_NEXT)).toBe(expected(HOURS_NEXT));
  });

  it("shows the next time for a weekly schedule", () => {
    expect(recurDueText(WEEKLY_NEXT)).toBe(expected(WEEKLY_NEXT));
  });

  it("shows the next time for a monthly schedule", () => {
    expect(recurDueText(MONTHLY_NEXT)).toBe(expected(MONTHLY_NEXT));
  });

  it("uses the instant it is given: three different slots read as three different times", () => {
    const seen = [HOURS_NEXT, WEEKLY_NEXT, MONTHLY_NEXT].map(recurDueText);
    expect(new Set(seen).size).toBe(3);
    expect(seen.every((s) => s.length > 0 && !s.includes("2026"))).toBe(true);
  });

  it("reads as the short weekday, the day, the short month and the time, not a bare date", () => {
    const at = new Date(HOURS_NEXT);
    const text = recurDueText(HOURS_NEXT);
    expect(text).toContain(at.toLocaleDateString(undefined, { weekday: "short" }));
    expect(text).toContain(at.toLocaleDateString(undefined, { month: "short" }));
    expect(text).toContain(String(at.getDate()));
    expect(text).toMatch(/\d{1,2}:\d{2}/);
  });

  it("says nothing when a job has no next time", () => {
    expect(recurDueText(null)).toBe("");
    expect(recurDueText(undefined)).toBe("");
    expect(recurDueText("")).toBe("");
  });
});
