// BOS-3363: a run that sends nothing past its hung limit on a connected runner is stopped, its ticket's work is queued
// again (held by an update hold like any work wake), and a "hung_run" card is raised. And an update hold holds a
// stuck-work fault wake ("fault"); only a fault about the update itself ("update fault") passes it.
// On 2 Dec a review run silent from 14:10 was still open at 18:36, and a fault wake then started a run during the hold.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, runnerEvents, runners, runs, settings, tickets, wakes } from "../src/db/schema.js";
import { HOLD_REASON, MAINTENANCE_KEY } from "../src/services/maintenance.js";
import { runsByCompany } from "../src/services/runner-busy.js";

const MIN = 60_000;
let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  // Starts past the runner's settling time (RUNNER_SETTLE_MS, 10 min, counted from the real connect): hungRuns skips a settling runner (BOS-3409).
  let offset = 11 * MIN;
  const clock = () => new Date(Date.now() + offset);
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: clock });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  // This suite is about the hung-run guard, not the run time limit: a new company now starts with one (BOS-3666), so
  // clear it here so a long-but-honest run is judged only by the hung-run rule this file tests.
  await req("PATCH", `/api/companies/${company.id}`, { maxRunMinutes: null });
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "App" })).json() as { id: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Reviewer" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true), []);
  const [ticket] = await db.insert(tickets).values({ companyId: company.id, projectId: project.id, title: "Export the designs", systemState: "review", assigneeAgentId: ceo.id }).returning();
  await db.delete(wakes);
  /** A run on the ticket that started from a wake and last said something `silentMin` minutes ago. */
  const startRun = async (silentMin: number, o: { model?: string; note?: string; ticketId?: string | null } = {}) => {
    const id = randomUUID();
    const at = new Date(clock().getTime() - silentMin * MIN);
    const ticketId = o.ticketId === undefined ? ticket!.id : o.ticketId;
    await db.insert(runs).values({ id, companyId: company.id, agentId: worker.id, ticketId, startedAt: new Date(at.getTime() - MIN), lastEventAt: at, acpSessionId: "s", model: o.model ?? null });
    await db.insert(wakes).values({ agentId: worker.id, companyId: company.id, ticketId, reason: "review", note: o.note ?? "Review this ticket.", priority: 2, status: "launched", runId: id });
    return id;
  };
  const row = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!;
  const cancels = () => sent.filter((c) => c.type === "run.cancel").map((c) => (c as { runId: string }).runId);
  const starts = () => sent.filter((c) => c.type === "run.start");
  const hungCards = async () => (await db.select().from(decisions)).filter((d) => d.dedupeKey?.startsWith("hung-run:"));
  // The run's own wake queued again (other sweeps, a status check say, may queue wakes of their own).
  const queuedAgain = async () => (await db.select().from(wakes).where(eq(wakes.agentId, worker.id))).filter((w) => w.reason === "review" && w.status !== "launched");
  const startHold = () =>
    db.insert(settings).values({ key: MAINTENANCE_KEY, value: { reason: "runner update", kind: "update", since: clock().toISOString(), deadline: new Date(clock().getTime() + 30 * MIN).toISOString(), minutes: 30 } });
  const liftHold = () => db.delete(settings).where(eq(settings.key, MAINTENANCE_KEY));
  /** The runner drops and connects again just now: it is settling until the clock has moved 10 minutes on. */
  const reconnect = () => {
    built.runners.connect(reg.runnerId, (c) => (sent.push(c), true), []);
    offset = 0;
  };
  return { ...built, db, close, company, ceo, worker, ticket: ticket!, clock, startRun, row, cancels, starts, hungCards, queuedAgain, startHold, liftHold, reconnect, advance: (ms: number) => void (offset += ms) };
}

describe("hung runs (BOS-3363)", () => {
  it("a run silent past the hung limit is stopped, its work queued again behind the update hold, and a card raised; no drain counts it", async () => {
    const c = (ctx = await setup());
    await c.startHold();
    const hung = await c.startRun(31);
    expect((await runsByCompany(c.db, true)).get(c.company.id)).toBe(1);
    await c.sweeps.run();
    // Stopped through the Stop button's cancel, with the reason it ends under.
    expect(c.cancels()).toEqual([hung]);
    await c.runners.endRun(hung, "cancelled", c.clock());
    expect((await c.row(hung)).outcome).toMatch(/^stopped: hung: no events for 31 min$/);
    // Nothing live is left for an update drain to wait on.
    expect((await runsByCompany(c.db, true)).get(c.company.id) ?? 0).toBe(0);
    // The ticket's work is queued again, as a fresh start, marked so a second hang is not retried.
    const [again] = await c.queuedAgain();
    expect(again).toMatchObject({ reason: "review", ticketId: c.ticket.id, resumeRunId: null });
    expect(again!.note).toContain("stopped as hung");
    // The hold keeps it queued: no run starts during the update.
    await c.scheduler.tick();
    expect(c.starts()).toHaveLength(0);
    expect((await c.db.select().from(wakes).where(eq(wakes.id, again!.id)))[0]).toMatchObject({ status: "queued", statusReason: HOLD_REASON });
    // One card for the CEO, saying what Boss Man did.
    const cards = await c.hungCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("sent nothing for 31 minutes");
    expect(cards[0]!.question).toContain("queued its work again");
    // After the swap it starts.
    await c.liftHold();
    await c.scheduler.tick();
    expect((await c.db.select().from(wakes).where(eq(wakes.id, again!.id)))[0]!.status).toBe("launched");
    // A later pass stops nothing more and raises no second card.
    await c.sweeps.run();
    expect(c.cancels()).toEqual([hung]);
    expect(await c.hungCards()).toHaveLength(1);
  });

  it("leaves a run under its limit alone: 29 min quiet, an infinite-mode run 45 min, one waiting on a permission answer", async () => {
    const c = (ctx = await setup());
    const quiet = await c.startRun(29);
    const slow = await c.startRun(45, { model: "infinite:some-model" });
    const asking = await c.startRun(90, { ticketId: null });
    await c.db.insert(decisions).values({ companyId: c.company.id, kind: "permission", question: "Run this?", options: ["Allow", "Deny"], recommendedOption: "Allow", context: { runId: asking } });
    await c.sweeps.run();
    expect(c.cancels()).toEqual([]);
    for (const id of [quiet, slow, asking]) expect((await c.row(id)).cancelRequestedAt).toBeNull();
    expect(await c.hungCards()).toEqual([]);
    // Past their limits they are stopped (the infinite run at 50 minutes).
    c.advance(6 * MIN);
    await c.sweeps.run();
    expect(c.cancels().sort()).toEqual([quiet, slow].sort());
  });

  it("a run on a runner that only just reconnected is left alone while it settles, and stopped once it has (BOS-3409)", async () => {
    const c = (ctx = await setup());
    c.reconnect();
    // Silent 40 min in the database, but the runner has not replayed its events yet.
    const quiet = await c.startRun(40);
    await c.sweeps.run();
    expect(c.cancels()).toEqual([]);
    expect((await c.row(quiet)).cancelRequestedAt).toBeNull();
    expect(await c.hungCards()).toEqual([]);
    expect(await c.queuedAgain()).toEqual([]);
    // Settled and still silent: stopped as before.
    c.advance(11 * MIN);
    await c.sweeps.run();
    expect(c.cancels()).toEqual([quiet]);
    expect(await c.hungCards()).toHaveLength(1);
  });

  it("a run that hangs again after its one retry is stopped but not queued a third time", async () => {
    const c = (ctx = await setup());
    const second = await c.startRun(35, { note: "Review this ticket.\n\n[Boss Man started this again: the earlier run sent nothing for 31 minutes and was stopped as hung]" });
    await c.sweeps.run();
    expect(c.cancels()).toEqual([second]);
    expect(await c.queuedAgain()).toEqual([]);
    const [card] = await c.hungCards();
    expect(card!.question).toContain("not started it a third time");
  });

  it("the owner's \"Keep waiting\" on the run's stall card holds the stop for one hung limit from the answer, no longer (BOS-3528)", async () => {
    const c = (ctx = await setup());
    const kept = await c.startRun(20);
    await c.db.insert(decisions).values({ companyId: c.company.id, kind: "stalled_run", question: "Quiet?", options: ["Keep waiting", "Cancel the run"], recommendedOption: "Keep waiting", status: "answered", answer: "Keep waiting", answeredAt: c.clock(), context: { type: "stalled_run", runId: kept } });
    // 49 min since its last event, 29 since the owner's answer: left alone.
    c.advance(29 * MIN);
    await c.sweeps.run();
    expect(c.cancels()).toEqual([]);
    // One limit (30 min) after the answer it is stopped; before BOS-3528 it waited until 60 min after the answer.
    c.advance(2 * MIN);
    await c.sweeps.run();
    expect(c.cancels()).toEqual([kept]);
  });

  it("an agent's \"Keep waiting\" (the Scrum Master's or the CEO's) defers nothing: the run is stopped at its own limit (BOS-3528)", async () => {
    const c = (ctx = await setup());
    // 4 Dec: the stall card raised 5 min into the silence, answered Keep waiting by the Scrum Master a minute later.
    const bySm = await c.startRun(6);
    const byCeo = await c.startRun(6);
    const stall = { companyId: c.company.id, kind: "stalled_run" as const, question: "Quiet?", options: ["Keep waiting", "Cancel the run"], recommendedOption: "Keep waiting", status: "answered" as const, answer: "Keep waiting", answeredAt: c.clock() };
    await c.db.insert(decisions).values([
      { ...stall, context: { type: "stalled_run", runId: bySm, settled: { agentId: c.worker.id, name: "Mr Rusty", note: null, at: c.clock().toISOString() } } },
      { ...stall, context: { type: "stalled_run", runId: byCeo, advice: { state: "handled", summary: "nudged it", at: c.clock().toISOString() } } },
    ]);
    c.advance(23 * MIN);
    await c.sweeps.run();
    expect(c.cancels()).toEqual([]);
    // 31 min silent: stopped, though the answers are only 25 min old.
    c.advance(2 * MIN);
    await c.sweeps.run();
    expect(c.cancels().sort()).toEqual([bySm, byCeo].sort());
  });

  it("while a wrap-up waits, a run silent 10 min with no command going is stopped and queued again; an infinite-mode run keeps its limit (BOS-3528)", async () => {
    const c = (ctx = await setup());
    await c.db.insert(settings).values({ key: MAINTENANCE_KEY, value: { reason: "asking agents to wrap up for the runner update", kind: "wrapup", since: c.clock().toISOString(), wrapSince: c.clock().toISOString(), deadline: new Date(c.clock().getTime() + 30 * MIN).toISOString(), minutes: 30, forUpdate: "runner" } });
    const quiet = await c.startRun(9);
    const slow = await c.startRun(15, { model: "infinite:some-model" });
    await c.sweeps.run();
    expect(c.cancels()).toEqual([]);
    c.advance(2 * MIN);
    await c.sweeps.run();
    expect(c.cancels()).toEqual([quiet]);
    expect(await c.queuedAgain()).toHaveLength(1);
    expect((await c.row(slow)).cancelRequestedAt).toBeNull();
  });

  it("no stall card is raised for a quiet run already told to stop (BOS-3528)", async () => {
    const c = (ctx = await setup());
    const stopping = await c.startRun(6);
    const quiet = await c.startRun(6);
    await c.db.update(runs).set({ cancelRequestedAt: c.clock() }).where(eq(runs.id, stopping));
    await c.sweeps.run();
    const stallFor = async (id: string) => (await c.db.select().from(decisions)).filter((d) => d.kind === "stalled_run" && (d.context as { runId?: string }).runId === id);
    expect(await stallFor(stopping)).toEqual([]);
    // The control: the same silence on a run nobody stopped does get its card.
    expect(await stallFor(quiet)).toHaveLength(1);
  });

  it("without a drain the same 11-min silence is left alone; a building hold is not a drain (BOS-3528)", async () => {
    const c = (ctx = await setup());
    await c.db.insert(settings).values({ key: MAINTENANCE_KEY, value: { reason: "building", kind: "building", since: c.clock().toISOString(), deadline: new Date(c.clock().getTime() + 30 * MIN).toISOString(), minutes: 30 } });
    const quiet = await c.startRun(11);
    await c.sweeps.run();
    expect(c.cancels()).toEqual([]);
    expect((await c.row(quiet)).cancelRequestedAt).toBeNull();
  });

  it("while an update drain waits, a run silent 20 min inside a command raises one CEO card naming it; it is not stopped (BOS-3528)", async () => {
    const c = (ctx = await setup());
    await c.startHold();
    const busy = await c.startRun(19);
    const check = await c.startRun(25);
    const [rn] = await c.db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, c.company.id));
    const toolStart = (runId: string, seq: number, command: string) => ({ runnerId: rn!.id, seq, type: "run.update", occurredAt: c.clock(), payload: { runId, update: { kind: "tool_call", status: "in_progress", title: command, rawInput: { command } } } });
    await c.db.insert(runnerEvents).values([toolStart(busy, 9001, "pnpm build"), toolStart(check, 9002, "scripts/check-quick.sh")]);
    const drainCards = async () => (await c.db.select().from(decisions)).filter((d) => d.dedupeKey?.startsWith("hung-drain:"));
    await c.sweeps.run();
    expect(await drainCards()).toEqual([]);
    c.advance(2 * MIN);
    await c.sweeps.run();
    await c.sweeps.run();
    const cards = await drainCards();
    // Only the build: a check script waits in the shared check line and keeps its own limit.
    expect(cards).toHaveLength(1);
    expect(cards[0]!.dedupeKey).toBe(`hung-drain:${busy}`);
    expect(cards[0]!.question).toContain("pnpm build");
    expect(cards[0]!.question).toContain("update waiting to start is held until it ends");
    expect(c.cancels()).toEqual([]);
  });
});

describe("stuck-work fault wakes during an update hold (BOS-3363)", () => {
  it("a \"fault\" wake waits for the swap; an \"update fault\" wake passes", async () => {
    const c = (ctx = await setup());
    await c.startHold();
    await c.scheduler.wake({ agentId: c.worker.id, ticketId: c.ticket.id, reason: "fault", priority: 3, note: "Fault card: adversarial review asked 14:08, no verdict 2 hours later." });
    await c.scheduler.tick();
    expect(c.starts()).toHaveLength(0);
    const [held] = await c.db.select().from(wakes).where(eq(wakes.reason, "fault"));
    expect(held).toMatchObject({ status: "queued", statusReason: HOLD_REASON });
    // A fault about the update itself is the one that must reach the CEO during the hold.
    await c.scheduler.wake({ agentId: c.ceo.id, ticketId: null, reason: "update fault", priority: 3, note: "Fault card: the update has waited past its expected end." });
    await c.scheduler.tick();
    expect(c.starts()).toHaveLength(1);
    const [run] = await c.db.select().from(runs).where(eq(runs.id, (c.starts()[0] as { runId: string }).runId));
    expect(run!.agentId).toBe(c.ceo.id);
    // The held fault wake starts after the swap.
    await c.liftHold();
    await c.scheduler.tick();
    expect(c.starts()).toHaveLength(2);
  });
});
