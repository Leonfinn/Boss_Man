// BOS-3263: a regular job's schedule: parsing, wording, and the next due time (server-local fields, so these dates are built the same way).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeRecurSchedule, nextRecurDue, parseRecurSchedule, type RecurSchedule } from "../src/recurrence.js";

const H = 3_600_000;

describe("parseRecurSchedule", () => {
  it("accepts the three kinds and drops extra keys", () => {
    expect(parseRecurSchedule({ kind: "hours", every: 48, junk: 1 })).toEqual({ ok: true, schedule: { kind: "hours", every: 48 } });
    expect(parseRecurSchedule({ kind: "weekly", weekday: 1, time: "09:30" })).toEqual({ ok: true, schedule: { kind: "weekly", weekday: 1, time: "09:30" } });
    expect(parseRecurSchedule({ kind: "monthly", day: 31, time: "00:00" })).toEqual({ ok: true, schedule: { kind: "monthly", day: 31, time: "00:00" } });
  });
  it.each([null, "daily", { kind: "hours" }, { kind: "hours", every: 0 }, { kind: "hours", every: 1.5 }, { kind: "hours", every: 99999 }, { kind: "weekly", weekday: 7, time: "09:00" }, { kind: "weekly", weekday: 1, time: "9:00" }, { kind: "monthly", day: 0, time: "09:00" }, { kind: "monthly", day: 32, time: "09:00" }, { kind: "monthly", day: 1, time: "24:00" }, { kind: "yearly" }])("refuses %j", (x) => {
    expect(parseRecurSchedule(x).ok).toBe(false);
  });
});

describe("describeRecurSchedule", () => {
  it.each<[RecurSchedule, string]>([
    [{ kind: "hours", every: 1 }, "every hour"],
    [{ kind: "hours", every: 48 }, "every 2 days"],
    [{ kind: "hours", every: 24 }, "every day"],
    [{ kind: "hours", every: 5 }, "every 5 hours"],
    [{ kind: "weekly", weekday: 1, time: "09:00" }, "every Monday at 09:00"],
    [{ kind: "monthly", day: 1, time: "08:15" }, "on day 1 of each month at 08:15"],
  ])("%j -> %s", (s, text) => expect(describeRecurSchedule(s)).toBe(text));
});

describe("nextRecurDue", () => {
  it("hours: fixed slots from the anchor, one next time however many were missed", () => {
    const anchor = new Date(2026, 11, 1, 9, 0);
    const s: RecurSchedule = { kind: "hours", every: 48 };
    expect(nextRecurDue(s, anchor).getTime()).toBe(anchor.getTime() + 48 * H);
    // Down across 3 slots (anchor + 48, 96, 144 h): the next time is the first one after now, not the first missed one.
    const now = new Date(anchor.getTime() + 150 * H);
    expect(nextRecurDue(s, now, anchor).getTime()).toBe(anchor.getTime() + 192 * H);
    // Exactly on a slot counts as passed.
    expect(nextRecurDue(s, new Date(anchor.getTime() + 48 * H), anchor).getTime()).toBe(anchor.getTime() + 96 * H);
  });
  it("weekly: this week if the time is still ahead, else next week", () => {
    const s: RecurSchedule = { kind: "weekly", weekday: 1, time: "09:00" }; // Monday
    const sunday = new Date(2026, 11, 6, 12, 0); // 6 Dec 2026 is a Sunday
    expect(nextRecurDue(s, sunday)).toEqual(new Date(2026, 11, 7, 9, 0));
    const mondayLate = new Date(2026, 11, 7, 9, 0);
    expect(nextRecurDue(s, mondayLate)).toEqual(new Date(2026, 11, 14, 9, 0));
    const mondayEarly = new Date(2026, 11, 7, 8, 59);
    expect(nextRecurDue(s, mondayEarly)).toEqual(new Date(2026, 11, 7, 9, 0));
  });
  describe("across a clock change in a zone that has one", () => {
    const was = process.env.TZ;
    beforeAll(() => {
      process.env.TZ = "Europe/London";
    });
    afterAll(() => {
      if (was === undefined) delete process.env.TZ;
      else process.env.TZ = was;
    });
    it("weekly 09:00 stays 09:00 on the wall clock when the clocks go back (25 Oct 2026) and forward (29 Mar 2026)", () => {
      const s: RecurSchedule = { kind: "weekly", weekday: 1, time: "09:00" };
      const back = nextRecurDue(s, new Date(2026, 9, 25, 12, 0)); // Sunday, the day the clocks go back
      expect([back.getDate(), back.getHours(), back.getMinutes()]).toEqual([26, 9, 0]);
      const forward = nextRecurDue(s, new Date(2026, 2, 28, 12, 0)); // Saturday before the clocks go forward
      expect([forward.getDate(), forward.getHours(), forward.getMinutes()]).toEqual([30, 9, 0]);
      // The two Mondays are 168 h apart in wall-clock terms, not in elapsed time: the zone really changed offset.
      expect(back.getTimezoneOffset()).toBe(0);
      expect(forward.getTimezoneOffset()).toBe(-60);
    });
    it("monthly day 31 uses the last day of a short month", () => {
      const next = nextRecurDue({ kind: "monthly", day: 31, time: "06:00" }, new Date(2026, 5, 1));
      expect([next.getMonth(), next.getDate(), next.getHours()]).toEqual([5, 30, 6]);
    });
  });

  it("monthly: clamps a long day to a short month and rolls over the year", () => {
    const s: RecurSchedule = { kind: "monthly", day: 31, time: "06:00" };
    expect(nextRecurDue(s, new Date(2026, 3, 1))).toEqual(new Date(2026, 3, 30, 6, 0)); // April has 30
    expect(nextRecurDue(s, new Date(2027, 0, 31, 6, 0))).toEqual(new Date(2027, 1, 28, 6, 0)); // 2027 is not a leap year
    expect(nextRecurDue({ kind: "monthly", day: 1, time: "00:00" }, new Date(2026, 11, 15))).toEqual(new Date(2027, 0, 1, 0, 0));
  });
});
