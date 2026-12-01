// BOS-3173 (row 111 of engineering/untested-pure-helpers-current-list-from-24-nov): direct tests for watchKind.
// watchKind is the DR-080 wrapper over endlessKind: an "event" or "blind" watch is passed through, and a dated duration
// watch ("over 3 days live", "a week after go-live", "for 48 hours") becomes { kind: "duration", days }, its length from
// longWatchDays. The 14-day default is the fallback for a duration whose length longWatchDays can't read; with today's
// helpers every phrase longWatchPhrase accepts also gives longWatchDays a number, so the fallback is defensive. The last
// test forces longWatchDays to miss (a partial module mock) to pin that default, which is the only way to reach it.
// Test file only: no source change.
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUNNER_BLIND_FROM, WATCH_DEFAULT_DAYS } from "@boss-man/shared";
import { watchKind } from "../src/services/event-check-end.js";

// false: use the real longWatchDays; true: make it miss, so watchKind takes its default.
const shared = vi.hoisted(() => ({ missDuration: false }));
vi.mock("@boss-man/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@boss-man/shared")>();
  return {
    ...actual,
    longWatchDays: (text: string) => (shared.missDuration ? null : actual.longWatchDays(text)),
  };
});

const BEFORE_BLIND = new Date(new Date(RUNNER_BLIND_FROM).getTime() - 60_000);
const AT_BLIND = new Date(RUNNER_BLIND_FROM);

const EVENT = "The next real update opens the card without anyone prompting";
const BLIND = "The container logs show no restart after go-live";
const DURATION = "The count falls over the following 3 days live and does not grow back";

afterEach(() => {
  shared.missDuration = false;
});

describe("watchKind", () => {
  it('passes an event criterion through as "event"', () => {
    expect(watchKind(EVENT, BEFORE_BLIND)).toEqual({ kind: "event" });
    expect(watchKind(EVENT, AT_BLIND)).toEqual({ kind: "event" });
  });

  it('passes a runner-blind criterion from before RUNNER_BLIND_FROM through as "blind"', () => {
    expect(watchKind(BLIND, BEFORE_BLIND)).toEqual({ kind: "blind" });
  });

  it('gives "duration" with the days from an "over N days live" criterion', () => {
    expect(watchKind("over 3 days live", AT_BLIND)).toEqual({ kind: "duration", days: 3 });
    expect(watchKind(DURATION, AT_BLIND)).toEqual({ kind: "duration", days: 3 });
  });

  it("gives a week as 7 days and 48 hours as 2 days, and takes the longest phrase", () => {
    expect(watchKind("a week after go-live", AT_BLIND)).toEqual({ kind: "duration", days: 7 });
    expect(watchKind("for 48 hours", AT_BLIND)).toEqual({ kind: "duration", days: 2 });
    expect(watchKind("for 36 hours live", AT_BLIND)).toEqual({ kind: "duration", days: 2 });
    expect(watchKind("over 3 days live and a week after go-live", AT_BLIND)).toEqual({ kind: "duration", days: 7 });
  });

  it("falls back to the 14-day default when a duration's length cannot be read", () => {
    shared.missDuration = true;
    expect(watchKind("over 3 days live", AT_BLIND)).toEqual({ kind: "duration", days: WATCH_DEFAULT_DAYS });
    expect(WATCH_DEFAULT_DAYS).toBe(14);
  });
});
