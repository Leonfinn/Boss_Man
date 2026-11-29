import { describe, expect, it } from "vitest";
import { defaultEndsOn } from "../src/secrets.js";

// Fixed `now` values only: nothing here reads the real clock (BOS-3003, lane row 84).

describe("defaultEndsOn: the end date the secret form fills in (BOS-2825)", () => {
  it("puts a Claude setup-token 365 days on, as YYYY-MM-DD", () => {
    expect(defaultEndsOn("claude_oauth_token", new Date("2026-01-01T09:30:00.000Z"))).toBe("2027-01-01");
  });

  it("puts a generic token 90 days on, as YYYY-MM-DD", () => {
    expect(defaultEndsOn("generic", new Date("2026-01-01T09:30:00.000Z"))).toBe("2026-04-01");
  });

  it("gives no default date for a kind that does not expire predictably", () => {
    for (const kind of ["anthropic_api_key", "anthropic_admin_key", "openai_api_key", "ssh_private_key"] as const) {
      expect(defaultEndsOn(kind, new Date("2026-01-01T09:30:00.000Z"))).toBeNull();
    }
  });

  it("stays on the UTC day even when `now` is late in the UTC day", () => {
    expect(defaultEndsOn("claude_oauth_token", new Date("2026-11-29T23:45:00.000Z"))).toBe("2027-11-29");
    expect(defaultEndsOn("generic", new Date("2026-11-29T23:45:00.000Z"))).toBe("2027-02-27");
  });
});
