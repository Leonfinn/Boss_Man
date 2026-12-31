import { describe, expect, it, vi } from "vitest";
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

// BOS-4739: the whole raw input is hashed so eight different edits of one file do not read as the same call.
describe("whole-input hash for the run repeat watch (BOS-4739)", () => {
  it("distinguishes eight edits of one file by their content, and keeps identical edits equal", () => {
    const edit = (n: number) => traceToolFields({ file_path: "src/a.ts", old_string: `old ${n}`, new_string: `new ${n}` }, "ok", "Edit").inputHash;
    const hashes = Array.from({ length: 8 }, (_, i) => edit(i));
    expect(new Set(hashes).size).toBe(8);
    expect(edit(1)).toBe(edit(1));
    // The same input in a different key order is the same call.
    expect(traceToolFields({ new_string: "new 1", old_string: "old 1", file_path: "src/a.ts" }, "ok", "Edit").inputHash).toBe(edit(1));
  });

  it("distinguishes eight Write calls with different content, and reads of different parts of one file", () => {
    const write = (n: number) => traceToolFields({ file_path: "src/a.ts", content: `body ${n}` }, "ok", "Write").inputHash;
    expect(new Set(Array.from({ length: 8 }, (_, i) => write(i))).size).toBe(8);
    expect(write(2)).toBe(write(2));
    const read = (offset: number, limit: number) => traceToolFields({ file_path: "src/a.ts", offset, limit }, "ok", "Read").inputHash;
    expect(new Set([read(0, 50), read(50, 50), read(100, 50), read(150, 50), read(200, 50), read(250, 50), read(300, 50), read(350, 50)]).size).toBe(8);
    expect(read(50, 50)).toBe(read(50, 50));
  });

  it("does not collapse edits or writes after a secret-shaped prefix", () => {
    const edit = (n: number) => traceToolFields({ file_path: "src/a.ts", old_string: `const cookie = "old${n}";`, new_string: `const cookie = "new${n}";` }, "ok", "Edit").inputHash;
    expect(new Set(Array.from({ length: 8 }, (_, i) => edit(i))).size).toBe(8);
    const write = (n: number) => traceToolFields({ file_path: "src/a.ts", content: `Cookie: session=${n}\nbody ${n}` }, "ok", "Write").inputHash;
    expect(new Set(Array.from({ length: 8 }, (_, i) => write(i))).size).toBe(8);
  });

  it("ignores a command's free-text description, but keeps it when there is no command", () => {
    const run = (n: number) => traceToolFields({ command: "pnpm test", description: `Run suite attempt ${n}` }, "ok", "Bash").inputHash;
    expect(new Set(Array.from({ length: 8 }, (_, i) => run(i))).size).toBe(1);
    const described = (n: number) => traceToolFields({ description: `Task ${n}` }, "ok", "Task").inputHash;
    expect(new Set(Array.from({ length: 8 }, (_, i) => described(i))).size).toBe(8);
  });

  it("ignores the per-call item id on a Codex web search", () => {
    const search = (n: number) => traceToolFields({ type: "webSearch", id: `item-${n}`, query: "same query", action: null }, "ok", "Web search: same query").inputHash;
    expect(new Set(Array.from({ length: 8 }, (_, i) => search(i))).size).toBe(1);
    const other = (q: string, n: number) => traceToolFields({ type: "webSearch", id: `item-${n}`, query: q, action: null }, "ok", `Web search: ${q}`).inputHash;
    expect(other("query a", 1)).not.toBe(other("query b", 2));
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

  it("never leaks a secret split across the flush boundary, sent whole or in small pieces", () => {
    const body = "Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6J7k8L9z0";
    const splitInto = (s: string, n: number) => s.match(new RegExp(`[\\s\\S]{1,${n}}`, "g")) ?? [];
    const tailLeak = (out: string) => {
      for (let n = body.length; n >= 6; n--) if (out.includes(body.slice(-n))) return n;
      return 0;
    };
    for (const prefix of ["DB_PASSWORD=", "sk-", "Bearer "] as const) {
      for (const mode of ["whole", "4-char"] as const) {
        for (let pad = 440; pad < 500; pad++) {
          const text = `${"word ".repeat(100).slice(0, pad - 1)} ${prefix}${body} then I go on.`;
          const chunks = mode === "whole" ? [text] : splitInto(text, 4);
          const sent: string[] = [];
          const buf = new ReasoningBuffer((t) => sent.push(t), { flushChars: 500, flushMs: 60_000 });
          for (const c of chunks) buf.add(c);
          buf.reset();
          const out = sent.join("");
          expect(tailLeak(out), `${prefix} ${mode} pad ${pad}: ...${out.slice(-120)}`).toBe(0);
        }
      }
    }
  });

  it("redacts a secret that crosses the cap boundary without leaking its tail", () => {
    const body = "Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6J7k8L9z0";
    for (const prefix of ["sk-", "Bearer "] as const) {
      for (const pad of [1980, 1990, 1996, 1999]) {
        const text = `${"word ".repeat(600).slice(0, pad - 1)} ${prefix}${body} then I go on.`;
        const sent: string[] = [];
        const buf = new ReasoningBuffer((t) => sent.push(t), { flushChars: 500, flushMs: 60_000 });
        for (const c of text.match(/[\s\S]{1,7}/g) ?? []) buf.add(c);
        buf.reset();
        const out = sent.join("");
        expect(out).not.toContain(body.slice(-8));
        expect(out.length).toBeLessThanOrEqual(TRACE_CLIP.reasoning);
      }
    }
  });

  it("sends an empty reasoning marker at most once a minute after the cap", () => {
    let clock = 0;
    const sent: string[] = [];
    const buf = new ReasoningBuffer((t) => sent.push(t), { maxChars: 100, flushChars: 50, flushMs: 60_000, markerMs: 60_000, now: () => clock });
    const markers = () => sent.filter((t) => t === "").length;
    buf.add("a ".repeat(80));
    expect(markers()).toBe(1);
    clock = 30_000;
    buf.add("b ".repeat(20));
    expect(markers()).toBe(1);
    clock = 60_001;
    buf.add("c ".repeat(20));
    expect(markers()).toBe(2);
    buf.reset();
  });

  it("redacts multi-line secrets in reasoning, whole or chunked, with the timer firing (BOS-4755 security review)", () => {
    vi.useFakeTimers();
    try {
      const markerA = "PEMSECRETMARKERAAAA";
      const markerB = "PEMSECRETMARKERBBBB";
      const pemBody = `${markerA}${"Q".repeat(700)}\n${"R".repeat(700)}${markerB}`;
      const pemBegin = ["-----BEGIN", "RSA", "PRIVATE KEY-----"].join(" ");
      const pemEnd = ["-----END", "RSA", "PRIVATE KEY-----"].join(" ");
      const pem = `${pemBegin}\n${pemBody}\n${pemEnd}`;
      const nextLineValue = "hunter2-NEXT-LINE-SECRET";
      const failedValue = "params-SECRET-VALUE";
      const cookies = "cookie-NEXT-LINE-SECRET";
      const jsonValue = "quoted-NEXT-LINE-SECRET";
      const cases: Array<{ name: string; text: string; forbidden: string[] }> = [
        { name: "PEM ending the thought", text: `Here is the key:\n${pem}`, forbidden: [markerA, markerB, "Q".repeat(60), "R".repeat(60)] },
        { name: "PEM followed by text", text: `Before\n${pem}\nAfter the key.`, forbidden: [markerA, markerB, "Q".repeat(60), "R".repeat(60)] },
        { name: "PEM crossing the cap", text: `${"word ".repeat(300)}\n${pem}\nend`, forbidden: [markerA, markerB, "Q".repeat(60), "R".repeat(60)] },
        { name: "password value on the next line", text: `before\npassword:\n${nextLineValue}\nafter`, forbidden: [nextLineValue] },
        { name: "cookie value on the next line", text: `before\ncookie:\n${cookies}\nafter`, forbidden: [cookies] },
        { name: "quoted key value on the next line", text: `before\n"password":\n"${jsonValue}"\nafter`, forbidden: [jsonValue] },
        { name: "two-line failed query", text: `Failed query: select * from runs\nwhere token = '${failedValue}'\nafter`, forbidden: [failedValue] },
        { name: "single-line password control", text: `before\npassword: ${nextLineValue}\nafter`, forbidden: [nextLineValue] },
      ];
      for (const c of cases) {
        for (const mode of ["whole", "small"] as const) {
          const sent: string[] = [];
          const buf = new ReasoningBuffer((t) => sent.push(t), { flushChars: 500, flushMs: 750 });
          const chunks = mode === "whole" ? [c.text] : (c.text.match(/[\s\S]{1,3}/g) ?? []);
          for (const chunk of chunks) {
            buf.add(chunk);
            vi.advanceTimersByTime(750);
          }
          vi.advanceTimersByTime(750);
          buf.reset();
          for (const piece of sent) {
            for (const secret of c.forbidden) expect(piece, `${c.name} (${mode}) sent piece: ${piece.slice(0, 120)}`).not.toContain(secret);
          }
          const joined = sent.join("");
          for (const secret of c.forbidden) expect(joined, `${c.name} (${mode}) joined`).not.toContain(secret);
          expect(joined.length, `${c.name} (${mode}) cap`).toBeLessThanOrEqual(TRACE_CLIP.reasoning);
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
