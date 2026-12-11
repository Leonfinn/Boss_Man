// BOS-3708: every run records the input size of its first model call, so the opening text can be
// compared by role, harness and model. The harness reports it as the first context "used" figure;
// later figures keep contextUsed fresh but must not overwrite the first one.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { RunnerCommand, RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, runners, runs, wakes } from "../src/db/schema.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

type Start = Extract<RunnerCommand, { type: "run.start" }>;

describe("first model call size", () => {
  it("records the first context figure per run, by role, harness and model, and keeps it when context grows", async () => {
    const { db, close } = await openPglite();
    let clock = new Date("2026-12-06T00:00:00Z");
    const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    ctx = { close: async () => (await built.app.close(), await close()) };
    const signed = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
    const cookie = `bm_session=${signed.cookies.find((c) => c.name === "bm_session")!.value}`;
    const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json();
    const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json();
    const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "App" })).json();
    const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json();
    const [runner] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
    const sent: RunnerCommand[] = [];
    built.runners.connect(reg.runnerId, (c) => (sent.push(c), true));
    let seq = 0;
    const emit = (event: RunnerEvent) => built.runners.ingest(runner!, { seq: ++seq, at: clock.toISOString(), event });

    await db.delete(wakes);
    const ticket = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "A task for the engineer" })).json();
    await req("PATCH", `/api/tickets/${ticket.id}`, { assigneeAgentId: worker.id, state: "ready" });
    await built.scheduler.tick();
    const start = sent.find((x): x is Start => x.type === "run.start")!;
    expect(start.runId).toBeTruthy();

    await emit({ type: "run.started", runId: start.runId, agentId: worker.id, acpSessionId: "s1", model: "some-model", resumed: false });
    // The harness's first context report is the first model call's input size; the second is a later turn.
    // run.context is applied asynchronously, so wait for each one to land before sending the next.
    await emit({ type: "run.context", runId: start.runId, used: 40_707, size: 200_000 });
    await vi.waitFor(async () => {
      const [row] = await db.select({ first: runs.firstCallInputTokens }).from(runs).where(eq(runs.id, start.runId));
      expect(row?.first).toBe(40_707);
    });
    await emit({ type: "run.context", runId: start.runId, used: 52_000, size: 200_000 });
    await vi.waitFor(async () => {
      const [row] = await db.select({ used: runs.contextUsed }).from(runs).where(eq(runs.id, start.runId));
      expect(row?.used).toBe(52_000);
    });

    const [run] = await db.select().from(runs).where(eq(runs.id, start.runId));
    expect(run?.firstCallInputTokens).toBe(40_707);
    expect(run?.contextUsed).toBe(52_000);
    expect(run?.model).toBe("some-model");

    // The role and harness come from the run's agent, so the figure can be grouped per role.
    const [who] = await db.select({ role: agents.role, harness: agents.agentKind }).from(agents).where(eq(agents.id, worker.id));
    expect(who?.role).toBeTruthy();
    expect(who?.harness).toBeTruthy();
  }, 60_000);
});
