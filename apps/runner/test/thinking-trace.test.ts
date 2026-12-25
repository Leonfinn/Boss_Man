import { describe, expect, it } from "vitest";
import { TRACE_CLIP } from "@boss-man/shared";
import { ReasoningBuffer, shortValue, traceToolFields } from "../src/session-manager.js";

// The Thinking trace's short input (BOS-1368): what the runner forwards for a tool call, before the
// server redacts and stores it. Kept tiny so a whole file pasted into a tool can't ride a run event.
describe("short tool input for the Thinking trace (BOS-1368)", () => {
  it("keeps a command or prompt as its words", () => {
    expect(shortValue({ command: "pnpm test", description: "Run the tests" }, 300)).toBe("pnpm test");
    expect(shortValue({ prompt: "Find the failing job" }, 300)).toBe("Find the failing job");
  });

  it("clips a long value so a whole file can't be carried", () => {
    const long = "x".repeat(500);
    const out = shortValue(long, 50)!;
    expect(out.length).toBeLessThanOrEqual(51);
    expect(out.endsWith("…")).toBe(true);
  });

  it("comes through empty for no input", () => {
    expect(shortValue(null, 300)).toBeUndefined();
    expect(shortValue({}, 300)).toBeUndefined();
    expect(shortValue("   ", 300)).toBeUndefined();
  });
});

// The fields go into a run event, which the server stores whole in runner_events (BOS-1368 security
// review), so a fake token in a tool's output must never survive the runner.
describe("tool fields are redacted before they leave the runner (BOS-1368 security review)", () => {
  it("scrubs a token in a command's output", () => {
    const f = traceToolFields({ command: "cat .env" }, "GIT_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123\nDB_PASSWORD=hunter2", "bash");
    expect(f.resultSummary!.text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123");
    expect(f.resultSummary!.text).not.toContain("hunter2");
    expect(f.resultSummary!.text).toContain("redacted");
    expect(f.inputSummary).toBe("cat .env");
  });

  it("scrubs a token in the input and the title too", () => {
    const f = traceToolFields({ command: "curl -H 'Authorization: Bearer abc123secret' x" }, "ok", "run sk-abcdefghijklmnop");
    expect(f.inputSummary).not.toContain("abc123secret");
    expect(f.title).not.toContain("sk-abcdefghijklmnop");
  });
});

// BOS-4755: thinking chunks arrive in tiny deltas; coalescing keeps a run from writing thousands of runner_events rows,
// and one reasoning streak is capped at what the live Thinking trace can show.
describe("reasoning chunk coalescing (BOS-4755)", () => {
  it("joins consecutive chunks, redacts them and caps one streak at TRACE_CLIP.reasoning", () => {
    const sent: string[] = [];
    const buf = new ReasoningBuffer((t) => sent.push(t), { flushChars: 500, flushMs: 60_000 });
    buf.add("I think ");
    buf.add("the key is sk-abcdefghijklmnopqrstuvwx.");
    buf.add("x".repeat(4000));
    buf.add("more ignored after the cap");
    buf.reset();
    const joined = sent.join("");
    expect(sent.length).toBeGreaterThan(1);
    expect(joined).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect(joined).toContain("[redacted]");
    expect(joined).not.toContain("more ignored after the cap");
    expect(joined.length).toBeLessThanOrEqual(TRACE_CLIP.reasoning);
  });

  it("flushes in bounded pieces and starts a fresh cap after reset", () => {
    const sent: string[] = [];
    const buf = new ReasoningBuffer((t) => sent.push(t), { flushChars: 500, flushMs: 60_000 });
    buf.add("a".repeat(1200));
    buf.reset();
    buf.add("b".repeat(1200));
    buf.reset();
    expect(sent.map((t) => t.length)).toEqual([500, 500, 200, 500, 500, 200]);
  });
});
