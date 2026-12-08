import { describe, expect, it } from "vitest";
import { agyWindowKey, parseAgyUsage, parseAgyUsageJson, parseAgyUsageText, windowLabel } from "../src/quota.js";

// BOS-3379: reading Google's `agy usage`. The text rows and the signed-out line are real agy 1.5.23 output
// (BOS-3386 page; the signed-out line from the BOS-3379 spike). The JSON nesting was not recorded, so the JSON
// cases cover the shapes the reader must accept around the real `remaining_fraction` / `reset_time` fields.

const REAL_TEXT = [
  "Gemini Models\tWeekly Limit Remaining\t99%\t2026-12-10T10:33:50Z",
  "Gemini Models\tFive Hour Limit Remaining\t99%\t2026-12-03T15:33:50Z",
  "Claude/GPT Models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z",
  "Claude/GPT Models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
].join("\n");
const SIGNED_OUT = "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.";

describe("parseAgyUsageText", () => {
  it("reads agy's real rows: what is left per group and window, and a 1970 reset as none", () => {
    const r = parseAgyUsageText(REAL_TEXT);
    expect(r).toEqual({
      signedIn: true,
      windows: [
        { group: "gemini", window: "weekly", remainingFraction: 0.99, resetsAt: new Date("2026-12-10T10:33:50Z") },
        { group: "gemini", window: "five_hour", remainingFraction: 0.99, resetsAt: new Date("2026-12-03T15:33:50Z") },
        { group: "partner", window: "weekly", remainingFraction: 1, resetsAt: null },
        { group: "partner", window: "five_hour", remainingFraction: 1, resetsAt: null },
      ],
    });
  });

  it("takes the signed-out line as signed out, not as a reading", () => {
    expect(parseAgyUsageText(SIGNED_OUT)).toEqual({ signedIn: false });
  });

  it("calls text with no window unknown, never 0 left", () => {
    const r = parseAgyUsageText("Something new from Google\n");
    expect(r.signedIn).toBe("unknown");
    expect(JSON.stringify(r)).not.toMatch(/remainingFraction/);
  });
});

describe("parseAgyUsageJson", () => {
  it("reads windows named by their own text fields", () => {
    const r = parseAgyUsageJson({
      groups: [
        {
          name: "Gemini Models",
          limits: [
            { name: "Weekly Limit Remaining", remaining_fraction: 0.989, reset_time: "2026-12-10T10:33:50Z" },
            { name: "Five Hour Limit Remaining", remaining_fraction: 0.988, reset_time: "2026-12-03T15:33:50Z" },
          ],
        },
        { name: "Claude/GPT Models", limits: [{ name: "Weekly Limit Remaining", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }] },
      ],
    });
    expect(r).toEqual({
      signedIn: true,
      windows: [
        { group: "gemini", window: "weekly", remainingFraction: 0.989, resetsAt: new Date("2026-12-10T10:33:50Z") },
        { group: "gemini", window: "five_hour", remainingFraction: 0.988, resetsAt: new Date("2026-12-03T15:33:50Z") },
        { group: "partner", window: "weekly", remainingFraction: 1, resetsAt: null },
      ],
    });
  });

  it("reads windows named by their keys", () => {
    const r = parseAgyUsageJson({ gemini_models: { weekly: { remaining_fraction: 0.5, reset_time: 1796000000 }, five_hour: { remaining_fraction: 0 } } });
    expect(r.signedIn).toBe(true);
    if (r.signedIn !== true) return;
    expect(r.windows.map((w) => [agyWindowKey(w), w.remainingFraction])).toEqual([
      ["gemini.weekly", 0.5],
      ["gemini.five_hour", 0],
    ]);
  });

  it("leaves out a window it can't name and calls the report unknown when nothing is left", () => {
    expect(parseAgyUsageJson({ remaining_fraction: 0.4 }).signedIn).toBe("unknown");
    expect(parseAgyUsageJson({ quota: "n/a" }).signedIn).toBe("unknown");
  });
});

describe("parseAgyUsage (one call as the runner saw it)", () => {
  it("signed-out text wins whatever the exit code", () => {
    expect(parseAgyUsage({ code: 1, stdout: "", stderr: SIGNED_OUT })).toEqual({ signedIn: false });
  });

  it("falls back to the text rows when stdout isn't JSON", () => {
    const r = parseAgyUsage({ code: 0, stdout: REAL_TEXT, stderr: "" });
    expect(r.signedIn).toBe(true);
  });

  it("names the exit code and first line when nothing can be read", () => {
    expect(parseAgyUsage({ code: 2, stdout: "", stderr: "network unreachable\nmore" })).toEqual({ signedIn: "unknown", error: "agy usage exited 2: network unreachable" });
  });
});

describe("windowLabel for Antigravity windows", () => {
  it("names the group and the window in plain words", () => {
    expect(windowLabel("gemini.five_hour").name).toBe("Gemini models: 5-hour window");
    expect(windowLabel("partner.weekly").name).toBe("Claude and GPT models: this week");
  });
});
