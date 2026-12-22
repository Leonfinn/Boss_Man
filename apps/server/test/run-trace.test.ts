// BOS-4522: after a run dies, its agent's next wake on the ticket and the CEO's runs action show what it did.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RunnerCommand, RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, runners, runs } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { REPLY_PURPOSE } from "../src/services/scheduler.js";
import { previousRunNote, toolCallsOfRun } from "../src/services/run-trace.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

type Start = Extract<RunnerCommand, { type: "run.start" }>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true));
  let seq = 0;
  const emit = (event: RunnerEvent) => built.runners.ingest(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event });
  const starts = () => sent.filter((c): c is Start => c.type === "run.start");
  const mcp = async (agentId: string, runId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return c;
  };
  return { ...built, db, close, req, company, ceo, project, emit, starts, mcp };
}

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");

/** One tool call as each harness's ACP adapter reports it. The runner passes them through the same run.update shape. */
const HARNESS_CALLS = {
  claude: { toolCallId: "toolu_01", title: "Read src/a.ts", toolKind: "read" },
  opencode: { toolCallId: "call_xyz", title: "bash: git status", toolKind: "execute" },
  codex: { toolCallId: "item_7", title: "Apply patch to src/b.ts", toolKind: "edit" },
} as const;

describe("a dead run's tool calls (BOS-4522)", () => {
  it("tells the next run on the ticket how the last one ended and lists its calls, a call with no result as 'sent, no result'", async () => {
    const c = (ctx = await setup());
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Router change", assigneeAgentId: c.ceo.id })).json();
    await c.scheduler.tick();
    const first = c.starts()[0]!;
    await c.emit({ type: "run.started", runId: first.runId, agentId: c.ceo.id, acpSessionId: "sess-1", model: "opus" });
    for (const [harness, call] of Object.entries(HARNESS_CALLS)) {
      await c.emit({ type: "run.update", runId: first.runId, update: { kind: "tool_call", ...call, title: `${call.title} [${harness}]`, status: "in_progress", traceKind: "other", at: new Date().toISOString() } });
      // The call finishes for the first two; the third gets no result before the network drops.
      if (harness !== "codex") await c.emit({ type: "run.update", runId: first.runId, update: { kind: "tool_call_update", toolCallId: call.toolCallId, title: `${call.title} [${harness}]`, status: harness === "claude" ? "completed" : "failed", resultSummary: "SECRET-BODY-TEXT", at: new Date().toISOString() } });
    }
    await c.emit({ type: "run.ended", runId: first.runId, stopReason: null, error: "network lost" });

    await c.scheduler.wake({ agentId: c.ceo.id, reason: "follow-up", ticketId: t.id });
    await c.scheduler.tick();
    const prompts = c.starts().slice(1).map((s) => s.prompt);
    const prompt = prompts.find((p) => p.includes("ended without finishing"));
    expect(prompt, "the next run's wake says the last one did not finish").toBeDefined();
    const lines = prompt!.split("\n");
    const at = (needle: string) => lines.findIndex((l) => l.includes(needle));
    expect(at("[claude]")).toBeGreaterThan(-1);
    expect(at("[claude]")).toBeLessThan(at("[opencode]"));
    expect(at("[opencode]")).toBeLessThan(at("[codex]"));
    expect(lines[at("[claude]")]).toMatch(/read: Read src\/a\.ts \[claude\] \(completed\)$/);
    expect(lines[at("[opencode]")]).toMatch(/\(failed\)$/);
    expect(lines[at("[codex]")]).toMatch(/\(sent, no result\)$/);
    // Titles and status only: the result body never reaches the wake.
    expect(prompt).not.toContain("SECRET-BODY-TEXT");
    void t;
  });

  it("says nothing when the last run on the ticket finished", async () => {
    const c = (ctx = await setup());
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Router change", assigneeAgentId: c.ceo.id })).json();
    await c.scheduler.tick();
    const first = c.starts()[0]!;
    await c.emit({ type: "run.started", runId: first.runId, agentId: c.ceo.id, acpSessionId: "sess-1", model: "opus" });
    await c.emit({ type: "run.update", runId: first.runId, update: { kind: "tool_call", toolCallId: "a", title: "Read x", toolKind: "read", status: "completed" } });
    await c.emit({ type: "run.ended", runId: first.runId, stopReason: "end_turn", error: null });
    await c.scheduler.wake({ agentId: c.ceo.id, reason: "follow-up", ticketId: t.id });
    await c.scheduler.tick();
    const later = c.starts().slice(1);
    expect(later.length, "a second run started").toBeGreaterThan(0);
    expect(later.every((s) => !s.prompt.includes("ended without finishing"))).toBe(true);
  });

  it("a later run that died before any call, or a finished reply run, does not hide the run that sent calls", async () => {
    const c = (ctx = await setup());
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Router change", assigneeAgentId: c.ceo.id })).json() as { id: string };
    await c.scheduler.tick();
    const first = c.starts()[0]!;
    await c.emit({ type: "run.started", runId: first.runId, agentId: c.ceo.id, acpSessionId: "sess-1", model: "opus" });
    await c.emit({ type: "run.update", runId: first.runId, update: { kind: "tool_call", toolCallId: "r1", title: "Apply patch to router.conf", toolKind: "edit", status: "in_progress" } });
    await c.emit({ type: "run.ended", runId: first.runId, stopReason: null, error: "network lost" });
    const [a] = await c.db.select({ startedAt: runs.startedAt }).from(runs).where(eq(runs.id, first.runId));
    const after = (s: number) => new Date(a!.startedAt.getTime() + s * 1000);
    // Run B: never started (the network still down). Then a short reply run that finished.
    await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.ceo.id, ticketId: t.id, startedAt: after(60), endedAt: after(61), outcome: "lost: never started" });
    await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.ceo.id, ticketId: t.id, startedAt: after(120), endedAt: after(130), outcome: "done", purpose: REPLY_PURPOSE });

    const note = await previousRunNote(c.db, c.ceo.id, t.id, [REPLY_PURPOSE]);
    expect(note).toContain("Your last 2 runs on this ticket ended without finishing");
    expect(note).toContain("lost: never started");
    expect(note).toMatch(/edit: Apply patch to router\.conf \(sent, no result\)/);
    // The wake itself carries it.
    await c.scheduler.wake({ agentId: c.ceo.id, reason: "follow-up", ticketId: t.id });
    await c.scheduler.tick();
    const later = c.starts().slice(1);
    expect(later.length, "a second run started").toBeGreaterThan(0);
    expect(later.some((s) => s.prompt.includes("Apply patch to router.conf (sent, no result)"))).toBe(true);

    // A finished work run after them ends the look-back.
    await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.ceo.id, ticketId: t.id, startedAt: after(200), endedAt: after(260), outcome: "done" });
    expect(await previousRunNote(c.db, c.ceo.id, t.id, [REPLY_PURPOSE])).toBeNull();
  });

  it("many later runs that failed before any call do not push out the run that sent calls (review round 2)", async () => {
    const c = (ctx = await setup());
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Router change", assigneeAgentId: c.ceo.id })).json() as { id: string };
    await c.scheduler.tick();
    const first = c.starts()[0]!;
    await c.emit({ type: "run.started", runId: first.runId, agentId: c.ceo.id, acpSessionId: "sess-1", model: "opus" });
    await c.emit({ type: "run.update", runId: first.runId, update: { kind: "tool_call", toolCallId: "r1", title: "Apply patch to router.conf", toolKind: "edit", status: "in_progress" } });
    await c.emit({ type: "run.ended", runId: first.runId, stopReason: null, error: "network lost" });
    const [a] = await c.db.select({ startedAt: runs.startedAt }).from(runs).where(eq(runs.id, first.runId));
    const after = (s: number) => new Date(a!.startedAt.getTime() + s * 1000);
    // 12 retries with the internet down, each failing before any call: more than the 3 listed places and the old 10-run look-back.
    for (let i = 1; i <= 12; i++) {
      await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.ceo.id, ticketId: t.id, startedAt: after(60 * i), endedAt: after(60 * i + 5), outcome: i % 2 ? "error: could not reach the model" : `lost: retry ${i}` });
    }
    const note = await previousRunNote(c.db, c.ceo.id, t.id, [REPLY_PURPOSE]);
    expect(note).toContain("Your last 13 runs on this ticket ended without finishing");
    expect(note).toMatch(/edit: Apply patch to router\.conf \(sent, no result\)/);
    expect(note).toContain("12 of these runs sent no tool call that reached Boss Man");
    expect(note).toContain("lost: retry 12");
  });

  it("the CEO reads any run's calls of its company with runs tools: titles and status, no output", async () => {
    const c = (ctx = await setup());
    await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Router change", assigneeAgentId: c.ceo.id });
    await c.scheduler.tick();
    const first = c.starts()[0]!;
    await c.emit({ type: "run.started", runId: first.runId, agentId: c.ceo.id, acpSessionId: "sess-1", model: "opus" });
    await c.emit({ type: "run.update", runId: first.runId, update: { kind: "tool_call", toolCallId: "a", title: "Edit router.conf", toolKind: "edit", status: "in_progress", inputSummary: "SECRET-INPUT" } });
    // A shell call's title is the command: a heredoc body with an unlabelled password redact() can't spot.
    const command = "cat > /tmp/router.cfg <<EOF\nadmin_password hunter2-FAKE\nEOF\nsshpass -p FAKE-PW ssh admin@example.com reload";
    await c.emit({ type: "run.update", runId: first.runId, update: { kind: "tool_call", toolCallId: "b", title: command, toolKind: "execute", status: "in_progress" } });
    await c.emit({ type: "run.update", runId: first.runId, update: { kind: "tool_call", toolCallId: "c", title: "router_set {\"password\":\"FAKE-OTHER\"}", toolKind: "other", status: "completed" } });
    const client = await c.mcp(c.ceo.id, first.runId);
    const out = JSON.parse(textOf(await client.callTool({ name: "runs", arguments: { action: "tools", runId: first.runId } })));
    expect(out.calls).toHaveLength(3);
    expect(out.calls[0]).toMatchObject({ tool: "edit", target: "Edit router.conf", result: "sent, no result" });
    expect(out.calls[1]).toMatchObject({ tool: "execute", target: "", result: "sent, no result" });
    expect(out.calls[2]).toMatchObject({ tool: "other", target: "", result: "completed" });
    const json = JSON.stringify(out);
    for (const secret of ["SECRET-INPUT", "hunter2", "FAKE-PW", "FAKE-OTHER", "cat >"]) expect(json).not.toContain(secret);

    // The run's own agent sees its command's first line, cut before the heredoc, and none of the body.
    const own = await toolCallsOfRun(c.db, first.runId, "own-agent");
    expect(own[1]!.target).toBe("cat > /tmp/router.cfg");
    expect(JSON.stringify(own)).not.toMatch(/hunter2|FAKE-PW/);

    // A run of another company, real: dropping the company check would return its calls.
    const other = (await c.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const [theirs] = await c.db.insert(runs).values({ companyId: other.company.id, agentId: other.ceo.id, startedAt: new Date(), endedAt: new Date(), outcome: "lost: runner restarted" }).returning();
    expect(textOf(await client.callTool({ name: "runs", arguments: { action: "tools", runId: theirs!.id } }))).toMatch(/not in your company/);
    await client.close();

    // Not the CEO: an agent that has the runs tool (the analyst) is refused.
    const [analyst] = await c.db.insert(agents).values({ companyId: c.company.id, name: "Moony", role: "worker", agentKind: "claude", template: "data-analytics" }).returning();
    const asAnalyst = await c.mcp(analyst!.id, first.runId);
    expect(textOf(await asAnalyst.callTool({ name: "runs", arguments: { action: "tools", runId: first.runId } }))).toMatch(/Only your company's CEO/);
    await asAnalyst.close();
  });
});
