import { describe, expect, it } from "vitest";
import { defaultTokenLifeDays, endsOnDay, parseEndsOn, SECRET_KINDS } from "../src/secrets.js";

// Fixed dates only: nothing here reads the real clock (BOS-2950, lane row 63).

describe("defaultTokenLifeDays: the life the secret form fills in (BOS-2825)", () => {
  it("gives a Claude setup-token a year and a generic token 90 days", () => {
    expect(defaultTokenLifeDays("claude_oauth_token")).toBe(365);
    expect(defaultTokenLifeDays("generic")).toBe(90);
  });

  it("has no default for kinds whose key does not expire predictably", () => {
    expect(defaultTokenLifeDays("anthropic_api_key")).toBeNull();
    expect(defaultTokenLifeDays("anthropic_admin_key")).toBeNull();
    expect(defaultTokenLifeDays("openai_api_key")).toBeNull();
    expect(defaultTokenLifeDays("ssh_private_key")).toBeNull();
  });

  it("answers for every kind: a number or null, never undefined", () => {
    for (const kind of SECRET_KINDS) {
      const days = defaultTokenLifeDays(kind);
      expect(days === null || (Number.isInteger(days) && days > 0)).toBe(true);
    }
  });
});

describe("parseEndsOn: a day-only end date as stored, midnight UTC", () => {
  it("reads a real YYYY-MM-DD as that day at midnight UTC", () => {
    expect(parseEndsOn("2027-02-25")?.toISOString()).toBe("2027-02-25T00:00:00.000Z");
    expect(parseEndsOn("2026-01-01")?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(parseEndsOn("2028-02-29")?.toISOString()).toBe("2028-02-29T00:00:00.000Z");
  });

  it("rejects anything that is not exactly a YYYY-MM-DD day", () => {
    for (const raw of ["", "2027-2-25", "27-02-25", "2027/02/25", "2027-02-25 ", " 2027-02-25", "2027-02-25T00:00:00.000Z", "2027-02", "tomorrow"]) {
      expect(parseEndsOn(raw)).toBeNull();
    }
  });

  it("rejects a day that looks well formed but does not exist", () => {
    for (const raw of ["2027-02-29", "2026-02-30", "2026-04-31", "2026-13-01", "2026-00-10", "2026-01-00", "2026-01-32"]) {
      expect(parseEndsOn(raw)).toBeNull();
    }
  });

  it("round-trips: a parsed day prints back as the same YYYY-MM-DD", () => {
    for (const raw of ["2026-11-28", "2027-02-25", "2028-02-29", "2030-12-31"]) {
      expect(parseEndsOn(raw)?.toISOString().slice(0, 10)).toBe(raw);
    }
  });
});

describe("endsOnDay: the date as a card or table says it, in UTC", () => {
  it("writes the day, short month and year", () => {
    expect(endsOnDay(new Date("2027-02-25T00:00:00.000Z"))).toBe("25 Feb 2027");
    expect(endsOnDay(new Date("2026-11-28T12:00:00.000Z"))).toBe("28 Nov 2026");
    expect(endsOnDay("2028-02-29")).toBe("29 Feb 2028");
  });

  it("stays on the UTC day even when the instant is late elsewhere", () => {
    // 23:30 on 25 Feb in New York is already 26 Feb in UTC.
    expect(endsOnDay(new Date("2027-02-25T23:30:00-05:00"))).toBe("26 Feb 2027");
    expect(endsOnDay("2027-02-25T23:30:00-05:00")).toBe("26 Feb 2027");
    // 00:30 on 25 Feb in Tokyo is still 24 Feb in UTC.
    expect(endsOnDay(new Date("2027-02-25T00:30:00+09:00"))).toBe("24 Feb 2027");
  });

  it("shows the day a stored end date was parsed from", () => {
    const at = parseEndsOn("2027-02-25");
    expect(at).not.toBeNull();
    expect(endsOnDay(at as Date)).toBe("25 Feb 2027");
  });
});
