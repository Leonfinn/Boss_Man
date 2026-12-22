import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { RunnerCommand, RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { runners, runs, tickets, wakes } from "../src/db/schema.js";
import { STATUS_REASON } from "../src/services/progress.js";

const IDLE_STOP_REASON = "its ticket is in review or done and the agent has a Ready ticket waiting";
/** Deadline for the background run.ended handling; generous for GitHub's slower machines. */
const WAIT = { timeout: 20_000, interval: 50 };

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    limits: { quickBatchMs: 0, reviewBatchMs: 0 },
    workspaceRoot: "/ws",
  });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Core" })).json() as { id: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Penfold" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true));
  let seq = 0;
  const emit = (event: RunnerEvent) => built.runners.ingest(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event });
  const starts = () => sent.filter((c): c is Extract<RunnerCommand, { type: "run.start" }> => c.type === "run.start");
  const messages = () => sent.filter((c): c is Extract<RunnerCommand, { type: "run.message" }> => c.type === "run.message");
  const cancels = () => sent.filter((c): c is Extract<RunnerCommand, { type: "run.cancel" }> => c.type === "run.cancel");

  async function startRunOn(title: string) {
    const ticket = (await req("POST", `/api/projects/${project.id}/tickets`, { title })).json() as { id: string };
    await db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "in_progress" }).where(eq(tickets.id, ticket.id));
    await db.delete(wakes);
    await db.insert(wakes).values({ companyId: company.id, agentId: worker.id, ticketId: ticket.id, reason: "assigned", priority: 2 });
    await built.scheduler.tick();
    const run = starts().at(-1)!;
    return { ticket, runId: run.runId };
  }

  return { ...built, db, close, req, company, project, worker, sent, emit, starts, messages, cancels, startRunOn };
}

describe("BOS-4583: wakes steered into a stopping or ended run", () => {
  it("queues a review wake instead of steering when the assignee's run on that ticket is already stopping", async () => {
    const c = (ctx = await setup());
    const { ticket, runId } = await c.startRunOn("Fix the wake race");

    // Boss Man starts stopping the run; the runner has not confirmed run.ended yet.
    await c.runs.cancel(runId, undefined, "stopping");
    expect(c.cancels()).toEqual([expect.objectContaining({ runId })]);

    const reviewNote = "Changes requested by Rex: handle the null branch in scheduler.ts:1924.";
    const wake = await c.scheduler.notify(c.worker.id, {
      ticketId: ticket.id,
      reason: "review",
      note: reviewNote,
    });

    // Must be queued, never steered into the stopping run.
    expect(wake.outcome).toBe("queued");
    expect(c.messages()).toHaveLength(0);

    // Once the stopping run ends, a new run starts whose opening prompt carries the requested changes.
    await c.emit({ type: "run.ended", runId, stopReason: "cancelled", error: null });
    // The run.ended handling runs in the background; wait for the queued wake to start.
    await vi.waitFor(async () => {
      await c.scheduler.tick();
      expect(c.starts()).toHaveLength(2);
    }, WAIT);
    expect(c.starts()[1]!.prompt).toContain(reviewNote);
  });

  it("requeues a steered wake exactly once with its full note when the run ends before the model received it", async () => {
    const c = (ctx = await setup());
    const { ticket, runId } = await c.startRunOn("Unreceived steer");
    const fullNote = "Changes requested by Jane:\n1. Check cancelRequestedAt.\n2. Requeue unreceived wakes with their full note.";

    // Wake is steered into the live run before any cancel.
    const steered = await c.scheduler.notify(c.worker.id, {
      ticketId: ticket.id,
      reason: "review",
      note: fullNote,
    });
    expect(steered.outcome).toBe("steered");
    expect(c.messages()).toHaveLength(1);

    // The run ends without ever emitting a message_delivered event for that steer.
    await c.emit({ type: "run.ended", runId, stopReason: "cancelled", error: null });

    // One original steered row + one requeued row (already launched by run.ended -> tick or still queued).
    const reviewWakes = await vi.waitFor(async () => {
      const rows = await c.db.select().from(wakes).where(and(eq(wakes.ticketId, ticket.id), eq(wakes.reason, "review")));
      expect(rows).toHaveLength(2);
      return rows;
    }, WAIT);

    // Even if requeueUnreceivedSteeredWakes is called again, it must only requeue once.
    const secondCall = await c.scheduler.requeueUnreceivedSteeredWakes(runId);
    expect(secondCall).toEqual([]);
    const requeued = reviewWakes.find((w) => w.id !== steered.id)!;
    expect(requeued.note).toBe(fullNote);

    await vi.waitFor(async () => {
      await c.scheduler.tick();
      expect(c.starts()).toHaveLength(2);
    }, WAIT);
    expect(c.starts()[1]!.prompt).toContain(fullNote);
  });

  it("does not requeue a steered wake when the run received it before ending", async () => {
    const c = (ctx = await setup());
    const { ticket, runId } = await c.startRunOn("Received steer");
    const fullNote = "Changes requested by Rex: add a unit test.";

    const steered = await c.scheduler.notify(c.worker.id, {
      ticketId: ticket.id,
      reason: "review",
      note: fullNote,
    });
    expect(steered.outcome).toBe("steered");

    // The runner confirms the message reached the model before the run ends.
    const deliveredText = `Message from Boss Man (review): ${fullNote}`;
    await c.emit({
      type: "run.update",
      runId,
      update: { kind: "message_delivered", text: deliveredText, fullLength: deliveredText.length, steered: true },
    });
    await c.emit({ type: "run.ended", runId, stopReason: "end_turn", error: null });
    // Asked directly, the step finds the wake received and requeues nothing; it claims each wake
    // atomically, so the background run.ended handling cannot requeue it either.
    expect(await c.scheduler.requeueUnreceivedSteeredWakes(runId)).toEqual([]);
    await c.scheduler.tick();

    const reviewWakes = await c.db.select().from(wakes).where(and(eq(wakes.ticketId, ticket.id), eq(wakes.reason, "review")));
    expect(reviewWakes).toHaveLength(1);
    expect(c.starts()).toHaveLength(1);
  });

  it("does not stop a run for 'its ticket is in review or done' when the ticket is back In progress at the moment the stop is applied", async () => {
    const c = (ctx = await setup());
    const { ticket, runId } = await c.startRunOn("Back in progress");

    // Ticket is currently in_progress (e.g. a reviewer just requested changes and moved it back).
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, ticket.id));

    const result = await c.runs.cancel(runId, undefined, IDLE_STOP_REASON);
    expect(result).toEqual({ cancelled: false });
    expect(c.cancels()).toHaveLength(0);

    const [run] = await c.db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.cancelRequestedAt).toBeNull();
    expect(run!.stopReason).toBeNull();
    expect(run!.endedAt).toBeNull();
  });

  it("requeues an unreceived steered wake even when an unrelated message_delivered event exists on the run", async () => {
    const c = (ctx = await setup());
    const { ticket, runId } = await c.startRunOn("Unrelated delivery");
    const reviewNote = "Changes requested by Freddy: fix the race.";

    const steered = await c.scheduler.notify(c.worker.id, {
      ticketId: ticket.id,
      reason: "review",
      note: reviewNote,
    });
    expect(steered.outcome).toBe("steered");

    // A different message was delivered earlier, not the review steer.
    await c.emit({
      type: "run.update",
      runId,
      update: { kind: "message_delivered", text: "Message from the owner: status check?", fullLength: 37 },
    });
    await c.emit({ type: "run.ended", runId, stopReason: "cancelled", error: null });

    const reviewWakes = await vi.waitFor(async () => {
      const rows = await c.db.select().from(wakes).where(and(eq(wakes.ticketId, ticket.id), eq(wakes.reason, "review")));
      expect(rows).toHaveLength(2);
      return rows;
    }, WAIT);
    expect(reviewWakes.find((w) => w.id !== steered.id)!.note).toBe(reviewNote);
  });

  it("recognises a long (>4000 char) steered wake whose message_delivered event was clipped at 4000 chars", async () => {
    const c = (ctx = await setup());
    const { ticket, runId } = await c.startRunOn("Long steer");
    const longNote = "Changes requested: " + "x".repeat(4500);

    const steered = await c.scheduler.notify(c.worker.id, {
      ticketId: ticket.id,
      reason: "review",
      note: longNote,
    });
    expect(steered.outcome).toBe("steered");

    const fullText = `Message from Boss Man (review): ${longNote}`;
    await c.emit({
      type: "run.update",
      runId,
      update: { kind: "message_delivered", text: fullText.slice(0, 4000), fullLength: fullText.length, steered: true },
    });
    await c.emit({ type: "run.ended", runId, stopReason: "end_turn", error: null });
    expect(await c.scheduler.requeueUnreceivedSteeredWakes(runId)).toEqual([]);

    const reviewWakes = await c.db.select().from(wakes).where(and(eq(wakes.ticketId, ticket.id), eq(wakes.reason, "review")));
    expect(reviewWakes).toHaveLength(1);
  });

  it("does not requeue a status check: it asked the ended run to post, and a new run just for that wastes a slot", async () => {
    const c = (ctx = await setup());
    const { ticket, runId } = await c.startRunOn("Quiet run");

    const steered = await c.scheduler.notify(c.worker.id, { ticketId: ticket.id, reason: STATUS_REASON, note: "You haven't posted on this ticket for 60 minutes." });
    expect(steered.outcome).toBe("steered");

    await c.emit({ type: "run.ended", runId, stopReason: "end_turn", error: null });
    expect(await c.scheduler.requeueUnreceivedSteeredWakes(runId)).toEqual([]);
    expect(await c.db.select().from(wakes).where(and(eq(wakes.ticketId, ticket.id), eq(wakes.reason, STATUS_REASON)))).toHaveLength(1);
  });
});
