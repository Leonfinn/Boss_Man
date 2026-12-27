import { describe, expect, it } from "vitest";
import { agyGroupKey, agyWindowKey, compareAgyWindowKeys, parseAgyUsage, parseAgyUsageJson, parseAgyUsageText, windowLabel } from "../src/quota.js";

// BOS-3379 / BOS-4098: reading Google's `agy usage`. The text rows, the real JSON output (`command.data.groups`
// alongside root `response`), and the signed-out line are real agy 1.5.23 output (BOS-3386 / BOS-3387).

const REAL_TEXT = [
  "Gemini Models\tWeekly Limit Remaining\t99%\t2026-12-10T10:33:50Z",
  "Gemini Models\tFive Hour Limit Remaining\t99%\t2026-12-03T15:33:50Z",
  "Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z",
  "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
].join("\n");

const REAL_JSON = {
  conversation_id: "",
  status: "SUCCESS",
  response: [
    "Gemini Models\tWeekly Limit Remaining\t64%\t2026-12-15T11:36:49Z",
    "Gemini Models\tFive Hour Limit Remaining\t92%\t2026-12-10T12:18:46Z",
    "Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z",
    "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
  ].join("\n"),
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
          buckets: [
            { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.6362595558166504, reset_time: "2026-12-15T11:36:49Z" },
            { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.9226566553115845, reset_time: "2026-12-10T12:18:46Z" },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
            { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
          ],
        },
      ],
    },
  },
};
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

  it("reads unknown future groups in text form under their own slug key", () => {
    const text = `${REAL_TEXT}\nMistral Models\tWeekly Limit Remaining\t80%\t2026-12-15T11:36:49Z\nMistral Models\tFive Hour Limit Remaining\t70%\t2026-12-10T15:00:00Z`;
    const r = parseAgyUsageText(text);
    expect(r.signedIn).toBe(true);
    if (r.signedIn !== true) return;
    expect(r.windows.map((w) => [agyWindowKey(w), w.remainingFraction])).toEqual([
      ["gemini.weekly", 0.99],
      ["gemini.five_hour", 0.99],
      ["partner.weekly", 1],
      ["partner.five_hour", 1],
      ["mistral_models.weekly", 0.8],
      ["mistral_models.five_hour", 0.7],
    ]);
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
  it("reads real agy 1.5.23 JSON without root response text polluting Claude and GPT models (BOS-4098)", () => {
    const r = parseAgyUsageJson(REAL_JSON);
    expect(r).toEqual({
      signedIn: true,
      windows: [
        { group: "gemini", window: "weekly", remainingFraction: 0.6362595558166504, resetsAt: new Date("2026-12-15T11:36:49Z") },
        { group: "gemini", window: "five_hour", remainingFraction: 0.9226566553115845, resetsAt: new Date("2026-12-10T12:18:46Z") },
        { group: "partner", window: "weekly", remainingFraction: 1, resetsAt: null },
        { group: "partner", window: "five_hour", remainingFraction: 1, resetsAt: null },
      ],
    });
  });

  it("keeps unknown future groups in JSON under their own group key", () => {
    const r = parseAgyUsageJson({
      response: "Gemini Models\tWeekly\t90%\nMistral Models\tWeekly\t40%",
      command: {
        name: "usage",
        data: {
          groups: [
            { name: "Gemini Models", buckets: [{ id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.9, reset_time: "2026-12-15T11:36:49Z" }] },
            {
              name: "Mistral Models",
              buckets: [
                { id: "mistral-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.4, reset_time: "2026-12-15T11:36:49Z" },
                { id: "mistral-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.5, reset_time: "1970-01-01T00:00:00Z" },
              ],
            },
          ],
        },
      },
    });
    expect(r).toEqual({
      signedIn: true,
      windows: [
        { group: "gemini", window: "weekly", remainingFraction: 0.9, resetsAt: new Date("2026-12-15T11:36:49Z") },
        { group: "mistral_models", window: "weekly", remainingFraction: 0.4, resetsAt: new Date("2026-12-15T11:36:49Z") },
        { group: "mistral_models", window: "five_hour", remainingFraction: 0.5, resetsAt: null },
      ],
    });
  });

  it("falls back to JSON response text when structured buckets are absent, and matches 3p_weekly ids", () => {
    const fromResp = parseAgyUsageJson({ status: "SUCCESS", response: REAL_TEXT, command: { name: "usage", data: {} } });
    expect(fromResp.signedIn).toBe(true);
    if (fromResp.signedIn !== true) return;
    expect(fromResp.windows.map(agyWindowKey)).toEqual(["gemini.weekly", "gemini.five_hour", "partner.weekly", "partner.five_hour"]);

    const flat = parseAgyUsageJson({ buckets: [{ id: "3p_weekly", remaining_fraction: 0.7, reset_time: "2026-12-15T11:36:49Z" }] });
    expect(flat).toEqual({
      signedIn: true,
      windows: [{ group: "partner", window: "weekly", remainingFraction: 0.7, resetsAt: new Date("2026-12-15T11:36:49Z") }],
    });
  });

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

describe("a group Google split in two that Boss Man holds as one (BOS-4098)", () => {
  const RESET = { gpt: "2026-12-15T11:36:49Z", claude: "2026-12-17T09:00:00Z" };
  const rows = [
    ["GPT models", "100%", 1, RESET.gpt],
    ["Claude models", "0%", 0, RESET.claude],
  ] as const;
  const left = { signedIn: true, windows: [{ group: "partner", window: "weekly", remainingFraction: 0, resetsAt: new Date(RESET.claude) }] };

  it("keeps the reading with the least left and its own reset, whichever comes first, in both forms", () => {
    for (const order of [rows, [...rows].reverse()]) {
      expect(parseAgyUsageText(order.map(([name, pct, , reset]) => `${name}\tWeekly Limit Remaining\t${pct}\t${reset}`).join("\n"))).toEqual(left);
      expect(parseAgyUsageJson({ command: { data: { groups: order.map(([name, , remaining_fraction, reset_time]) => ({ name, buckets: [{ window: "weekly", remaining_fraction, reset_time }] })) } } })).toEqual(left);
    }
  });

  it("on a tie keeps the later reset, and a real one over none", () => {
    const tie = (a: string, b: string) => parseAgyUsageText(`GPT models\tWeekly Limit Remaining\t0%\t${a}\nClaude models\tWeekly Limit Remaining\t0%\t${b}`);
    for (const [a, b] of [[RESET.gpt, RESET.claude], [RESET.claude, RESET.gpt], ["1970-01-01T00:00:00Z", RESET.claude]] as const) expect(tie(a, b), `${a} ${b}`).toEqual(left);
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
  it("names known and future groups and windows in plain words, and orders Gemini then Claude & GPT then others", () => {
    expect(windowLabel("gemini.five_hour").name).toBe("Gemini models: 5-hour window");
    expect(windowLabel("partner.weekly").name).toBe("Claude and GPT models: this week");
    for (const label of ["Claude models", "GPT models", "Anthropic models", "OpenAI models"]) expect(agyGroupKey(label), label).toBe("partner");
    expect(windowLabel("mistral_models.weekly").name).toBe("Mistral models: this week");
    expect(agyGroupKey("Claude and GPT models")).toBe("partner");
    expect(agyGroupKey("Mistral Models")).toBe("mistral_models");
    expect(["acme.weekly", "partner.weekly", "gemini.weekly", "partner.five_hour", "gemini.five_hour", "acme.five_hour"].sort(compareAgyWindowKeys)).toEqual([
      "gemini.five_hour",
      "gemini.weekly",
      "partner.five_hour",
      "partner.weekly",
      "acme.five_hour",
      "acme.weekly",
    ]);
  });
});
