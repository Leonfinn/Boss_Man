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
import { decisions, runs, settings, tickets, wakes } from "../src/db/schema.js";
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

  it("a \"Keep waiting\" answer on the run's stall card holds the stop until the card has asked again and a full limit passed", async () => {
    const c = (ctx = await setup());
    const kept = await c.startRun(20);
    await c.db.insert(decisions).values({ companyId: c.company.id, kind: "stalled_run", question: "Quiet?", options: ["Keep waiting", "Cancel the run"], recommendedOption: "Keep waiting", status: "answered", answer: "Keep waiting", answeredAt: c.clock(), context: { type: "stalled_run", runId: kept } });
    // 79 min since its last event but 59 since the answer (30 until the card asks again, plus a 30-min limit): left alone.
    c.advance(59 * MIN);
    await c.sweeps.run();
    expect(c.cancels()).toEqual([]);
    // Past that it is stopped.
    c.advance(2 * MIN);
    await c.sweeps.run();
    expect(c.cancels()).toEqual([kept]);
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
