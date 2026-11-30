// BOS-3057 (row 89 of the untested-helpers list): direct tests for the two HH:MM formatters. `hhmm` takes a
// Date, `clock` takes an ISO string; both give the UTC hour and minute, zero-padded, and so agree on one instant.
import { describe, expect, it } from "vitest";
import { hhmm } from "../src/services/check-wording.js";
import { clock } from "../src/services/runner-report.js";

const cases = [
  { iso: "2026-11-29T00:00:00Z", want: "00:00" },
  { iso: "2026-11-29T09:05:00Z", want: "09:05" },
  { iso: "2026-11-29T15:03:00Z", want: "15:03" },
  { iso: "2026-11-29T23:59:00Z", want: "23:59" },
];

describe("hhmm", () => {
  it("gives UTC HH:MM, zero-padded, from a Date", () => {
    for (const { iso, want } of cases) expect(hhmm(new Date(iso))).toBe(want);
  });

  it("reads the instant in UTC, not the Date's own offset", () => {
    expect(hhmm(new Date("2026-11-29T23:05:00-02:00"))).toBe("01:05");
    expect(hhmm(new Date("2026-11-29T01:05:00+02:00"))).toBe("23:05");
  });
});

describe("clock", () => {
  it("gives the same UTC HH:MM from an ISO string", () => {
    for (const { iso, want } of cases) expect(clock(iso)).toBe(want);
  });

  it("ignores seconds, milliseconds and an offset in the string", () => {
    expect(clock("2026-11-29T09:05:59.999Z")).toBe("09:05");
    expect(clock("2026-11-29T23:05:00-02:00")).toBe("01:05");
  });
});

describe("hhmm and clock together", () => {
  it("agree on the same instant before 10:00", () => {
    const iso = "2026-11-29T09:05:00Z";
    expect(hhmm(new Date(iso))).toBe(clock(iso));
  });

  it("agree on the same instant at 23:xx", () => {
    const iso = "2026-11-29T23:05:00Z";
    expect(hhmm(new Date(iso))).toBe(clock(iso));
  });

  it("agree on every case, including one with an offset on each side", () => {
    for (const { iso } of cases) expect(hhmm(new Date(iso))).toBe(clock(iso));
    expect(hhmm(new Date("2026-11-29T23:05:00-02:00"))).toBe(clock("2026-11-30T01:05:00Z"));
  });
});
