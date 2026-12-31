// BOS-4617: a plan longer than the runner sends keeps its end, where the walk-through the
// plan card checks for sits. It used to be cut at the end, so the card called it missing.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PERMISSION_DETAIL_MAX, realUseWalkthrough, type RunnerEvent } from "@boss-man/shared";
import { SessionManager } from "../src/session-manager.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-acp.mjs");

describe("a long permission detail", () => {
  it("is sent within the limit with its start and its closing walk-through", async () => {
    const walk = "- Day 1: nothing to set up.\n- A week on: nothing for the owner to repeat.";
    const plan = `For the owner: a long plan.\n\n${"Build one more piece.\n".repeat(1_500)}\n## Real use\n\n${walk}`;
    expect(plan.length).toBeGreaterThan(PERMISSION_DETAIL_MAX);
    const events: RunnerEvent[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const manager: SessionManager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH },
      adapterBins: { opencode: fake },
      resolveEnv: async () => ({ FAKE_PERMISSION_TEXT: plan, FAKE_PERMISSION_OPTIONS: JSON.stringify([{ optionId: "a1", name: "Allow", kind: "allow_once" }]) }),
      emit: (e) => {
        events.push(e);
        if (e.type === "run.permission_request") manager.handle({ type: "permission.decide", runId: e.runId, requestId: e.requestId, verdict: "allow" });
        if (e.type === "run.ended") done();
      },
    });
    manager.handle({ type: "run.start", runId: "run-long", agentId: "a1", agentKind: "opencode", model: null, cwd: mkdtempSync(path.join(tmpdir(), "bm-long-detail-ws-")), prompt: "hi", mcpToken: "t" } as never);
    await ended;
    manager.shutdown();
    const detail = events.find((e): e is Extract<RunnerEvent, { type: "run.permission_request" }> => e.type === "run.permission_request")!.detail!;
    expect(detail.length).toBe(PERMISSION_DETAIL_MAX);
    expect(detail.startsWith("For the owner: a long plan.")).toBe(true);
    expect(realUseWalkthrough(detail)).toBe(walk);
  }, 30_000);
});
