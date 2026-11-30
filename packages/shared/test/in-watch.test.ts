// BOS-3104: inWatch is the one rule for "Merged, watching" that the watchdog and the board's Looks stuck tag read. A check
// ticket has no merge of its own, so its watch runs from its build's go-live unless it has its own date.
import { describe, expect, it } from "vitest";
import { inWatch } from "../src/go-live.js";

const now = new Date("2026-11-30T09:00:00Z");
const days = (n: number) => new Date(now.getTime() + n * 86_400_000);
const merged = (liveDaysAgo: number) => ({ mergeCommit: "a".repeat(40), mergedAt: days(-liveDaysAgo - 1), liveAt: days(-liveDaysAgo) });

describe("inWatch", () => {
  it("a merged ticket: until its own date, else 14 days from go-live", () => {
    expect(inWatch(merged(13), null, now)).toBe(true);
    expect(inWatch(merged(15), null, now)).toBe(false);
    expect(inWatch({ ...merged(30), watchUntil: days(1) }, null, now)).toBe(true);
    expect(inWatch({ ...merged(1), watchUntil: days(-1) }, null, now)).toBe(false);
  });

  it("a check ticket: from its build's go-live, or its own date", () => {
    expect(inWatch({}, merged(1), now)).toBe(true);
    expect(inWatch({}, merged(15), now)).toBe(false);
    expect(inWatch({ watchUntil: days(4) }, merged(15), now)).toBe(true);
    expect(inWatch({ watchUntil: days(-1) }, merged(1), now)).toBe(false);
  });

  it("not watching: no merge on it or its build, or no build at all", () => {
    expect(inWatch({ watchUntil: days(4) }, null, now)).toBe(false);
    expect(inWatch({ watchUntil: days(4) }, { mergeCommit: null }, now)).toBe(false);
  });
});
