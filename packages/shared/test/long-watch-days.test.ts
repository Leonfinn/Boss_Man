import { describe, expect, it } from "vitest";
import { longWatchDays } from "../src/acceptance.js";

// DR-080 (BOS-3108): a duration watch ("over 3 days live", "for 48 hours") ends a number of days after go-live.
// longWatchDays gives that length in days, taking the longest phrase and rounding hours up, so the check ticket
// keeps the whole watch before it closes. The misses matter too: a one-time reading is not a duration watch.

describe("longWatchDays", () => {
  it.each([
    ["Over 3 days live, no main CI or Publish images run is cancelled", 3],
    ["after 2 weeks the cache hit rate is above 90%", 14],
    ["The queue stays under 5 jobs for 48 hours", 2],
    ["No alert in the first 24 hours", 1],
    ["for a day nothing is cancelled", 1],
    ["A week after go-live, no permission card is raised", 7],
    ["a 3-day watch of the nightly runs shows no failure", 3],
    ["7 days of runs show no timeout", 7],
    ["Across the next two weeks no runner restarts", 14],
    ["fourteen days after go-live, no alert", 14],
    ["over 365 days live, the database keeps growing", 365],
  ])("reads %j as %i days", (text, days) => {
    expect(longWatchDays(text)).toBe(days);
  });

  it.each([
    ["for 49 hours nothing is cancelled", 3],
    ["for 25 hours nothing is cancelled", 2],
    ["for 30 hours nothing is cancelled", 2],
  ])("rounds %j up to whole days (%i)", (text, days) => {
    expect(longWatchDays(text)).toBe(days);
  });

  it("takes the longest phrase when a criterion names more than one", () => {
    expect(longWatchDays("Over 2 days live, then a 3-week watch with no alerts")).toBe(21);
    expect(longWatchDays("For 2 days after the next release no run fails, and a week later nothing breaks")).toBe(7);
    expect(longWatchDays("a week after go-live, then over 2 days live")).toBe(7);
    expect(longWatchDays("for 25 hours and over 49 hours nothing is cancelled")).toBe(3);
  });

  it("ignores a duration shorter than a day", () => {
    expect(longWatchDays("No error for 12 hours after the switch")).toBeNull();
    expect(longWatchDays("for 23 hours nothing is cancelled")).toBeNull();
  });

  it("ignores zero", () => {
    expect(longWatchDays("0 days of downtime")).toBeNull();
  });

  it.each([
    "3 days",
    "within 2 days",
    "Logs older than 30 days are deleted",
    "Runs every Monday at 09:00",
    "One go-live reading of /api/health shows ok",
    "The owner looks once at Settings → Updates",
  ])("returns null when %j is not a watch", (text) => {
    expect(longWatchDays(text)).toBeNull();
  });

  it("is case-insensitive", () => {
    expect(longWatchDays("OVER 3 DAYS LIVE")).toBe(3);
    expect(longWatchDays("For 48 HOURS nothing fails")).toBe(2);
  });

  it("returns null for text with no duration at all", () => {
    expect(longWatchDays("")).toBeNull();
    expect(longWatchDays("Docs updated for the owner")).toBeNull();
  });
});
