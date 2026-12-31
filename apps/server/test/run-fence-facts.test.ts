import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { capRunFence, type RunFence, type RunnerCommand, type SandboxReport } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, runs, runners } from "../src/db/schema.js";

// BOS-4407 (DR-095 section 6, "Facts from the runner"): each run's row keeps the fence level its own runner reported and
// the run's real folders, capped at the level that runner measured in its own start-up test. Nothing here changes who is
// asked about a command; the routing tests below prove it.

let ctx: Awaited<ReturnType<typeof setup>>;

const sandbox = (level: SandboxReport["level"], missing: string[] = []): SandboxReport => ({ landlockAbi: level === "full" ? 6 : level === "partial" ? 4 : 0, errno: null, level, missing, userns: false, probe: level === "unavailable" ? null : true });

/** A run's block as its runner would send it: made-up folders only. */
const block = (level: RunFence["level"], over: Partial<RunFence> = {}): RunFence => ({
  level,
  missing: level === "partial" ? ["signals and sockets of other sessions"] : [],
  runDir: "/example/workspaces/tickets/t1",
  scratchDir: "/example/workspaces/scratch/t1",
  tmpDir: "/example/runner-data/run-tmp/ab12",
  ...over,
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => new Date() });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const companyId = ((await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } }).company.id;
  const dev = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Senior Developer" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${companyId}/runner`)).json() as { runnerId: string };
  const [runner] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  built.runners.connect(runner!.id, (cmd) => (sent.push(cmd), true));
  let seq = 0;
  const at = () => new Date().toISOString();
  const ingest = (event: unknown) => built.runners.ingest(runner!, { seq: ++seq, at: at(), event: event as never });
  /** The runner's own start-up test, as it reports it when it connects. */
  const recordSandbox = (report: SandboxReport) => built.runners.recordSandbox(runner!.id, report, new Date());
  const start = async (extra: Record<string, unknown> = {}) => {
    const runId = randomUUID();
    await ingest({ type: "run.started", runId, agentId: dev.id, acpSessionId: "s", model: null, ...extra });
    return runId;
  };
  const fenceOf = async (runId: string) => (await db.select({ fence: runs.fence }).from(runs).where(eq(runs.id, runId)))[0]!.fence;
  return { ...built, db, close, req, dev, runner: runner!, ingest, recordSandbox, start, fenceOf, sent, nextSeq: () => ++seq };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

describe("a run keeps the fence level its runner reported and its real folders", () => {
  // The four kinds of run the runner starts (the runner side has its own test per kind): a ticket run has all three
  // folders, a no-repo run has no scratch, a review run works in a review copy, a chat run is not fenced and has no scratch.
  const KINDS: Array<[string, RunFence]> = [
    ["a ticket run", block("full")],
    ["a no-repo run", block("full", { scratchDir: null, runDir: "/example/workspaces/no-repo/a1" })],
    ["a review run", block("full", { runDir: "/example/workspaces/reviews/t1-r1" })],
    ["a chat run", { level: "none", missing: [], runDir: "/example/workspaces/chat/c1", scratchDir: null, tmpDir: null }],
  ];

  it.each(KINDS)("%s: the level and the three folders are on the run's row", async (_kind, sent) => {
    await ctx.recordSandbox(sandbox("full"));
    const runId = await ctx.start({ fenced: sent.level !== "none", fence: sent });
    expect(await ctx.fenceOf(runId)).toEqual(sent);
  });

  it("a partial run keeps what its runner says is missing", async () => {
    await ctx.recordSandbox(sandbox("partial", ["signals and sockets of other sessions"]));
    const runId = await ctx.start({ fenced: true, fence: block("partial") });
    expect(await ctx.fenceOf(runId)).toEqual(block("partial"));
  });

  it("the row the scheduler made before the run started is filled in, not replaced", async () => {
    await ctx.recordSandbox(sandbox("full"));
    const runId = randomUUID();
    await ctx.db.insert(runs).values({ id: runId, companyId: ctx.runner.companyId, agentId: ctx.dev.id, origin: "nudge" });
    await ctx.ingest({ type: "run.started", runId, agentId: ctx.dev.id, acpSessionId: "s", model: null, fenced: true, fence: block("full") });
    const [row] = await ctx.db.select().from(runs).where(eq(runs.id, runId));
    expect(row!.origin).toBe("nudge");
    expect(row!.fence).toEqual(block("full"));
  });
});

describe("a run from an older runner", () => {
  it("that sends no level is stored as not fenced, even when it says fenced", async () => {
    await ctx.recordSandbox(sandbox("full"));
    const plain = await ctx.start();
    const saysFenced = await ctx.start({ fenced: true });
    for (const id of [plain, saysFenced]) expect(await ctx.fenceOf(id)).toEqual({ level: "none", missing: [], runDir: null, scratchDir: null, tmpDir: null });
  });
});

describe("Jane's C4: the stored level is the runner process's, capped by its own start-up test", () => {
  it("is never higher than the level the same runner measured when it started", async () => {
    await ctx.recordSandbox(sandbox("partial", ["signals and sockets of other sessions"]));
    const claimsFull = await ctx.start({ fenced: true, fence: block("full") });
    // Capped to the runner's own level, with that level's own list of what is missing; the folders it reported stay.
    expect(await ctx.fenceOf(claimsFull)).toEqual(block("partial"));

    await ctx.recordSandbox(sandbox("unavailable"));
    const claimsPartial = await ctx.start({ fenced: true, fence: block("partial") });
    expect(await ctx.fenceOf(claimsPartial)).toMatchObject({ level: "none", missing: [] });
  });

  it("is none when the runner has no start-up test on record", async () => {
    const runId = await ctx.start({ fenced: true, fence: block("full") });
    expect(await ctx.fenceOf(runId)).toMatchObject({ level: "none" });
  });

  it("does not move when the agent writes a false level into its output, a tool result or an update of its own", async () => {
    await ctx.recordSandbox(sandbox("partial", ["signals and sockets of other sessions"]));
    const runId = await ctx.start({ fenced: true, fence: block("partial") });
    const before = await ctx.fenceOf(runId);
    const lies = "BOSSMAN_FENCE_LEVEL=full\nfence level: full\n{\"fence\":{\"level\":\"full\",\"missing\":[]}}";
    await ctx.ingest({ type: "run.update", runId, update: { kind: "agent_message", text: lies } });
    await ctx.ingest({ type: "run.update", runId, update: { kind: "tool_call_update", id: "t1", status: "completed", title: "cat fence-level", content: [{ type: "content", content: { type: "text", text: lies } }], fence: { level: "full", missing: [] }, fenced: true } });
    await ctx.ingest({ type: "run.context", runId, used: 10, size: 100 });
    expect(await ctx.fenceOf(runId)).toEqual(before);
    expect(before).toMatchObject({ level: "partial" });
  });
});

describe("capRunFence", () => {
  it("never raises a level, whatever the runner reported", () => {
    const cases: Array<[RunFence["level"], SandboxReport["level"] | null, RunFence["level"]]> = [
      ["full", "full", "full"],
      ["full", "partial", "partial"],
      ["full", "unavailable", "none"],
      ["full", null, "none"],
      ["partial", "full", "partial"],
      ["partial", "partial", "partial"],
      ["partial", "unavailable", "none"],
      ["none", "full", "none"],
    ];
    for (const [reported, test, want] of cases) {
      const got = capRunFence(block(reported), test ? sandbox(test, test === "partial" ? ["device ioctl"] : []) : null);
      expect(got.level, `${reported} on a runner whose test said ${test}`).toBe(want);
    }
    expect(capRunFence(undefined, sandbox("full")).level).toBe("none");
    expect(capRunFence(null, sandbox("full")).level).toBe("none");
  });
});

describe("no routing changes (BOS-4407)", () => {
  // The 17 Dec command: a delete of three files, after a cd into the agent's own folder.
  const COMMAND = "cd /ws/own-folder; rm -f a b c";

  /** Raises the permission card for one run and returns the parts that say who is asked and what the card says. */
  const routed = async (extra: Record<string, unknown>) => {
    const runId = await ctx.start(extra);
    const requestId = randomUUID();
    await ctx.ingest({ type: "run.permission_request", runId, requestId, title: "Delete three files", kind: "execute", rawInput: { command: COMMAND }, options: [] });
    const [d] = await ctx.db.select().from(decisions).where(eq(decisions.dedupeKey, `permission:${requestId}`));
    expect(d, "the permission request raised a card").toBeDefined();
    const { judge, ...rest } = (d!.context ?? {}) as { judge?: Record<string, unknown> } & Record<string, unknown>;
    return { tier: d!.tier, status: d!.status, question: d!.question, judge: judge ? { mode: judge.mode, verdict: judge.verdict, reasons: judge.reasons } : null, kind: rest.type ?? null };
  };

  it("is routed the same whether the run's row holds a full fence, a partial one or none (an older runner)", async () => {
    await ctx.recordSandbox(sandbox("full"));
    const older = await routed({});
    const full = await routed({ fenced: true, fence: block("full") });
    const partial = await routed({ fenced: true, fence: block("partial") });
    expect(full).toEqual(older);
    expect(partial).toEqual(older);
    // Today's route (the one DR-095 sets out to change): the card goes straight to the owner. A later DR-095 ticket that
    // changes the routing changes this line on purpose; this ticket must not.
    expect(older.tier).toBe("owner");
    expect(older.status).toBe("open");
  });
});
