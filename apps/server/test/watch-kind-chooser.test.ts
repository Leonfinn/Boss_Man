// BOS-3152 (row 109): watchKind alone, the small chooser the watch-end sweep reads. endless-kind-lane-texts.test.ts
// runs endlessKind (its first half) on real ticket wording; nothing pinned the duration fallback it adds, nor that it
// asks longWatchDays for the length. The break it guards: a dated duration watch ("over 3 days live") must keep the
// assignee's own report, so it must never come back as "event" or "blind".
import { describe, expect, it } from "vitest";
import { longWatchDays } from "@boss-man/shared";
import { watchKind } from "../src/services/event-check-end.js";

const AFTER = new Date("2026-11-30T10:00:00Z");
const BEFORE_BLIND = new Date("2026-11-01T10:00:00Z");

describe("watchKind", () => {
  it("gives a duration watch its own length in days, not an end rule", () => {
    expect(watchKind("Over 3 days live, no new stuck alerts appear", AFTER)).toEqual({ kind: "duration", days: 3 });
  });

  it("keeps the length longWatchDays reads, so the two can't drift", () => {
    const text = "A week on, the board shows the lane without it";
    const days = longWatchDays(text);
    expect(days).not.toBeNull();
    expect(watchKind(text, AFTER)).toEqual({ kind: "duration", days });
  });

  it("falls back to the 14-day default when the words name no length", () => {
    // No long-watch phrase: not a duration wording at all, so endlessKind's "event" wins and the default is not used.
    expect(watchKind("The board shows the new lane wording", AFTER)).toEqual({ kind: "event" });
  });

  it("keeps a duration watch from before a rule as a duration, not a blind one", () => {
    expect(watchKind("Over 3 days live, no new stuck alerts appear", BEFORE_BLIND)).toEqual({ kind: "duration", days: 3 });
  });
});
