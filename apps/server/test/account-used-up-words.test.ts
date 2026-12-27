// BOS-4068 (BOS-590 batch 76): direct tests for the three pure wording exports in account-used-up.ts:
// resetWords, usedUpReason and heldWords. Fixed Date values only, no fake clock.
import { describe, expect, it } from "vitest";
import { heldWords, isUsedUpReason, resetWords, USED_UP_PREFIX, usedUpReason, type UsedUpHold } from "../src/services/account-used-up.js";

function makeHold(name: string, resetAt: Date, known: boolean): UsedUpHold {
  return {
    source: { name } as UsedUpHold["source"],
    resetAt,
    known,
  };
}

describe("resetWords", () => {
  it("formats a date as '<Day> <d> <Mon> <HH:MM> UTC' with no comma after the weekday", () => {
    expect(resetWords(new Date("2025-12-06T14:00:00Z"))).toBe("Sat 6 Dec 14:00 UTC");
    expect(resetWords(new Date("2026-11-16T05:09:00Z"))).toBe("Mon 16 Nov 05:09 UTC");
  });

  it("drops seconds and milliseconds rather than rounding up", () => {
    expect(resetWords(new Date("2025-12-06T14:00:59.999Z"))).toBe("Sat 6 Dec 14:00 UTC");
  });

  it("takes both day and time in UTC around midnight and across year boundaries", () => {
    // 23:55 UTC is already the next day in UTC+ zones; 00:05 UTC is still the previous day in UTC- zones.
    expect(resetWords(new Date("2026-12-06T23:55:00Z"))).toBe("Sun 6 Dec 23:55 UTC");
    expect(resetWords(new Date("2026-12-07T00:00:00Z"))).toBe("Mon 7 Dec 00:00 UTC");
    expect(resetWords(new Date("2026-12-07T00:05:00Z"))).toBe("Mon 7 Dec 00:05 UTC");
    expect(resetWords(new Date("2026-12-31T23:59:00Z"))).toBe("Thu 31 Dec 23:59 UTC");
    expect(resetWords(new Date("2027-01-01T00:01:00Z"))).toBe("Fri 1 Jan 00:01 UTC");
  });

  it("converts offset timestamps to the UTC calendar day and clock time", () => {
    // Dec 6 22:30 at UTC-5 is Dec 7 03:30 UTC; Dec 7 01:30 at UTC+5 is Dec 6 20:30 UTC.
    expect(resetWords(new Date("2026-12-06T22:30:00-05:00"))).toBe("Mon 7 Dec 03:30 UTC");
    expect(resetWords(new Date("2026-12-07T01:30:00+05:00"))).toBe("Sun 6 Dec 20:30 UTC");
  });
});

describe("usedUpReason", () => {
  it("names the account and UTC reset time when the reset is known", () => {
    const reason = usedUpReason("Claude Max", new Date("2025-12-06T14:00:00Z"), true);
    expect(reason).toBe(`${USED_UP_PREFIX} waiting for Claude Max to reset at Sat 6 Dec 14:00 UTC`);
    expect(isUsedUpReason(reason)).toBe(true);
  });

  it("explains the next probe time when no reset time was given", () => {
    const reason = usedUpReason("Claude Max", new Date("2025-12-06T14:30:00Z"), false);
    expect(reason).toBe(`${USED_UP_PREFIX} waiting for Claude Max to reset (no reset time given; Boss Man tries one run on it at Sat 6 Dec 14:30 UTC)`);
    expect(isUsedUpReason(reason)).toBe(true);
  });

  it("keeps the account name verbatim and formats near-midnight resets in UTC", () => {
    expect(usedUpReason("Ollama Cloud", new Date("2026-12-06T23:55:00Z"), true)).toBe(
      "subscription used up: waiting for Ollama Cloud to reset at Sun 6 Dec 23:55 UTC",
    );
    expect(usedUpReason("Ollama Cloud", new Date("2026-12-07T00:05:00Z"), false)).toBe(
      "subscription used up: waiting for Ollama Cloud to reset (no reset time given; Boss Man tries one run on it at Mon 7 Dec 00:05 UTC)",
    );
  });
});

describe("heldWords", () => {
  it("names the account and UTC reset time when the reset is known", () => {
    expect(heldWords(makeHold("Claude Max", new Date("2025-12-06T14:00:00Z"), true))).toBe(
      "Claude Max is used up until Sat 6 Dec 14:00 UTC",
    );
    expect(heldWords(makeHold("Claude Max", new Date("2026-12-06T23:55:00Z"), true))).toBe(
      "Claude Max is used up until Sun 6 Dec 23:55 UTC",
    );
    expect(heldWords(makeHold("Claude Max", new Date("2026-12-07T00:05:00Z"), true))).toBe(
      "Claude Max is used up until Mon 7 Dec 00:05 UTC",
    );
  });

  it("gives the next try time, not a fixed cadence, when the reset is unknown (BOS-4630)", () => {
    const words = heldWords(makeHold("Ollama Cloud", new Date("2026-12-07T00:05:00Z"), false));
    expect(words).toBe("Ollama Cloud is used up (no reset time given; Boss Man next tries it at Mon 7 Dec 00:05 UTC)");
    expect(words).not.toContain("every 30 minutes");
  });
});
