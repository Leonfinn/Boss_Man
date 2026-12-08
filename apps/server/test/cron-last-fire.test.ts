// BOS-3246: the cron reader behind `schedule-missed`. Pure: a line and a time in, the latest fire time out (UTC).
import { describe, expect, it } from "vitest";
import { cronLines, lastFire, parseCron } from "../src/services/cron-last-fire.js";

const at = (iso: string) => new Date(iso);
const iso = (d: Date | null) => d?.toISOString() ?? null;

describe("lastFire", () => {
  // 2026-12-01 is a Tuesday.
  it.each([
    // The weekly Release (release.yml): Tuesday 10:23 UTC.
    ["23 10 * * 2", "2026-12-01T10:54:00Z", "2026-12-01T10:23:00.000Z"],
    ["23 10 * * 2", "2026-12-01T10:23:00Z", "2026-12-01T10:23:00.000Z"], // the minute itself counts
    ["23 10 * * 2", "2026-12-01T10:22:59Z", "2026-11-24T10:23:00.000Z"], // the minute before: last week's
    ["23 10 * * 2", "2026-12-03T00:00:00Z", "2026-12-01T10:23:00.000Z"],
    // CI nightly and weekly lines (ci.yml): daily 03:17 and Sunday 04:47.
    ["17 3 * * *", "2026-12-01T10:00:00Z", "2026-12-01T03:17:00.000Z"],
    ["47 4 * * 0", "2026-12-01T10:00:00Z", "2026-11-29T04:47:00.000Z"],
    ["47 4 * * 7", "2026-12-01T10:00:00Z", "2026-11-29T04:47:00.000Z"], // 7 is Sunday too
    // Steps, ranges and lists.
    ["*/15 * * * *", "2026-12-01T10:44:30Z", "2026-12-01T10:30:00.000Z"],
    ["0 9-17/4 * * 1-5", "2026-12-01T10:00:00Z", "2026-12-01T09:00:00.000Z"],
    ["5,35 * * * *", "2026-12-01T10:40:00Z", "2026-12-01T10:35:00.000Z"],
    // A monthly line, 20 days back.
    ["0 0 12 * *", "2026-12-01T10:00:00Z", "2026-11-12T00:00:00.000Z"],
    // Day of month and weekday both given: either one matches, as in cron (the 1st, or any Friday).
    ["0 0 1 * 5", "2026-12-01T10:00:00Z", "2026-12-01T00:00:00.000Z"],
    ["0 0 15 * 5", "2026-12-01T10:00:00Z", "2026-11-27T00:00:00.000Z"],
  ])("%s at %s fired at %s", (line, now, want) => {
    expect(iso(lastFire(line, at(now)))).toBe(want);
  });

  it("is null for a line it cannot read or one that never fires in 35 days", () => {
    expect(lastFire("0 0 * * MON", at("2026-12-01T10:00:00Z"))).toBeNull(); // names are not supported
    expect(lastFire("0 0 * *", at("2026-12-01T10:00:00Z"))).toBeNull();
    expect(lastFire("61 0 * * *", at("2026-12-01T10:00:00Z"))).toBeNull();
    expect(lastFire("0 0 31 2 *", at("2026-12-01T10:00:00Z"))).toBeNull(); // no 31 February
    expect(parseCron("*/0 * * * *")).toBeNull();
  });
});

describe("cronLines", () => {
  it("reads the schedule list of a workflow file and nothing else", () => {
    const text = [
      "name: Release",
      "on:",
      "  schedule:",
      "    # the weekly beta",
      '    - cron: "23 10 * * 2"   # Tuesday',
      "    - cron: '5 4 * * *'",
      "  workflow_dispatch:",
      "jobs:",
      "  resolve:",
      "    steps:",
      '      - run: echo "cron: not a schedule"',
    ].join("\n");
    expect(cronLines(text)).toEqual(["23 10 * * 2", "5 4 * * *"]);
    expect(cronLines("on:\n  push:\n    branches: [main]\n")).toEqual([]);
  });
});
