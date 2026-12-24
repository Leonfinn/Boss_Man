// BOS-3545: every provider in Boss Man's list is marked as having a readable usage figure for the daily readback or not,
// and Ollama's daily usage reply is read for one complete UTC day.
import { describe, expect, it } from "vitest";
import { FUNDING_PROVIDERS, NO_OUTSIDE_FIGURE, PROVIDER_READBACK, readbackFor } from "../src/funding.js";
import { PROVIDER_USAGE_ENV, parseOllamaUsageDay } from "../src/quota.js";

describe("every provider has a readback mark (guard)", () => {
  it.each(FUNDING_PROVIDERS.map((p) => [p]))("%s says what it is checked against, or why nothing", (p) => {
    const mark = PROVIDER_READBACK[p];
    // A new provider added to FUNDING_PROVIDERS with no entry fails here (and the typecheck, through the Record type).
    expect(mark, `add "${p}" to PROVIDER_READBACK in packages/shared/src/funding.ts`).toBeDefined();
    if (mark.figure === null) expect(mark.why.length).toBeGreaterThan(10);
    else expect(mark.what.length).toBeGreaterThan(10);
  });

  it("the map holds no provider that is not in the list", () => {
    expect(Object.keys(PROVIDER_READBACK).sort()).toEqual([...FUNDING_PROVIDERS].sort());
  });

  it("an exact figure the server reads with a key names the secret it reads", () => {
    for (const p of FUNDING_PROVIDERS) {
      const mark = PROVIDER_READBACK[p];
      if (mark.figure === "daily-usage" || mark.figure === "total-delta") expect(PROVIDER_USAGE_ENV[p], p).toBeTruthy();
    }
  });

  it("kinds narrow a figure: a Claude plan has a quota reading, a Claude API key has none and says why", () => {
    expect(readbackFor("anthropic", "subscription")).toMatchObject({ figure: "quota-moved" });
    expect(readbackFor("anthropic", "api_payg")).toMatchObject({ figure: null, why: expect.stringContaining("admin key") });
    expect(readbackFor("ollama", "subscription")).toMatchObject({ figure: "daily-usage" });
    expect(readbackFor("ollama", "api_payg")).toMatchObject({ figure: "daily-usage" });
    expect(readbackFor("bedrock", "api_payg").figure).toBeNull();
    expect(readbackFor("made-up", "api_payg")).toMatchObject({ figure: null });
    expect(NO_OUTSIDE_FIGURE).toBe("No outside figure to check against");
  });
});

describe("Ollama's daily usage (docs.ollama.com/api/cloud-usage)", () => {
  const reply = {
    range: "7d",
    scope: "self",
    granularity: "day",
    from: "2026-11-27T00:00:00Z",
    until: "2026-12-04T02:30:00Z",
    buckets: [
      { from: "2026-12-02T00:00:00Z", until: "2026-12-03T00:00:00Z", request_count: 180, usage_usd: 8.99, input_tokens: 19_500_000, cached_input_tokens: 18_000_000, output_tokens: 300_000 },
      { from: "2026-12-03T00:00:00Z", until: "2026-12-04T00:00:00Z", request_count: 0, usage_usd: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 },
      { from: "2026-12-04T00:00:00Z", until: "2026-12-04T02:30:00Z", partial: true, request_count: 3, usage_usd: 0.1, input_tokens: 1000, output_tokens: 10 },
    ],
  };

  it("reads one complete day's dollars and tokens (input already holds the cached ones)", () => {
    expect(parseOllamaUsageDay(reply, "2026-12-02")).toEqual({ day: "2026-12-02", usedMicros: 8_990_000, tokens: 19_800_000, requests: 180 });
  });

  it("a day with no use is zero, not missing", () => {
    expect(parseOllamaUsageDay(reply, "2026-12-03")).toEqual({ day: "2026-12-03", usedMicros: 0, tokens: 0, requests: 0 });
  });

  it("a day with only a request count (a legacy plan) has no dollars and no tokens; half a token count is no count", () => {
    const only = (b: object) => ({ granularity: "day", buckets: [{ from: "2026-12-02T00:00:00Z", request_count: 900, ...b }] });
    expect(parseOllamaUsageDay(only({}), "2026-12-02")).toEqual({ day: "2026-12-02", usedMicros: null, tokens: null, requests: 900 });
    expect(parseOllamaUsageDay(only({ output_tokens: 5 }), "2026-12-02")).toMatchObject({ tokens: null });
  });

  it("a partial day, a day not in the reply, an hourly reply and junk are null", () => {
    expect(parseOllamaUsageDay(reply, "2026-12-04")).toBeNull();
    expect(parseOllamaUsageDay(reply, "2026-11-01")).toBeNull();
    expect(parseOllamaUsageDay({ ...reply, granularity: "hour" }, "2026-12-02")).toBeNull();
    expect(parseOllamaUsageDay({ error: "unauthorized" }, "2026-12-02")).toBeNull();
    expect(parseOllamaUsageDay(null, "2026-12-02")).toBeNull();
  });
});
