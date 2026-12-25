import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, inArray } from "drizzle-orm";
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

  it.each([
    { reason: "check due", waitKind: "time-only" as const, waitOutside: "The registry's review queue" },
    { reason: "event arrived", waitKind: "event" as const, waitOutside: null },
  ])("a requeued $waitKind check keeps its wait kind and outside reason (BOS-4173)", async (wait) => {
    const c = (ctx = await setup());
    const { ticket, runId } = await c.startRunOn("Unreceived check");
    const steered = await c.scheduler.notify(c.worker.id, { ticketId: ticket.id, note: "Look again.", ...wait });
    expect(steered.outcome).toBe("steered");
    await c.emit({ type: "run.ended", runId, stopReason: "cancelled", error: null });
    const again = await vi.waitFor(async () => {
      const rows = (await c.db.select().from(wakes).where(and(eq(wakes.ticketId, ticket.id), eq(wakes.reason, wait.reason)))).filter((w) => w.id !== steered.id);
      expect(rows).toHaveLength(1);
      return rows[0]!;
    }, WAIT);
    expect(again).toMatchObject(wait);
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

  const MIN = 60_000;
  const told = (note: string, reason = "review") => `Message from Boss Man (${reason}): ${note}`;
  /** What a runner reports for one delivered text: at most 4,000 characters, with the whole length beside it. */
  const delivered = (runId: string, text: string): RunnerEvent => ({ type: "run.update", runId, update: { kind: "message_delivered", text: text.slice(0, 4000), fullLength: text.length } });
  type Ctx = Awaited<ReturnType<typeof setup>>;
  const reviewRows = (c: Ctx, ticketId: string) => c.db.select().from(wakes).where(and(eq(wakes.ticketId, ticketId), eq(wakes.reason, "review"))).orderBy(asc(wakes.createdAt));
  async function steer(c: Ctx, ticketId: string, note: string) {
    const w = await c.scheduler.notify(c.worker.id, { ticketId, reason: "review", note });
    expect(w.outcome).toBe("steered");
    return w;
  }
  /** Waits for the run-ended step to have dealt with every steered wake, then returns the ticket's review wakes. */
  const settled = (c: Ctx, ticketId: string, runId: string) =>
    vi.waitFor(async () => {
      const rows = await reviewRows(c, ticketId);
      expect(rows.filter((w) => w.statusReason === `delivered into run ${runId}`)).toHaveLength(0);
      return rows;
    }, WAIT);

  // The runner joins what waits with a blank line and cuts the lot at 4,000 characters.
  it.each([
    ["the second starts past the cut", 4500, 300],
    ["the cut falls inside the second", 3700, 900],
    ["the cut falls in the second's first few characters", 3960, 300],
  ])("requeues neither of two steered wakes delivered joined and cut: %s", async (_name, first, second) => {
    const c = (ctx = await setup());
    const { ticket, runId } = await c.startRunOn("Joined and cut");
    const notes = ["a".repeat(first), "Second: " + "b".repeat(second)];
    for (const n of notes) await steer(c, ticket.id, n);

    await c.emit(delivered(runId, notes.map((n) => told(n)).join("\n\n")));
    await c.emit({ type: "run.ended", runId, stopReason: "end_turn", error: null });

    const rows = await settled(c, ticket.id, runId);
    expect(rows.map((w) => w.statusReason)).toEqual([`read by run ${runId}`, `read by run ${runId}`]);
    await c.scheduler.tick();
    expect(c.starts()).toHaveLength(1);
  });

  it("requeues only the second wake when the report of a long first one has no room for it", async () => {
    const c = (ctx = await setup());
    const { ticket, runId } = await c.startRunOn("One report per message");
    const first = "a".repeat(6000);
    const second = "Second: handle the null branch.";
    await steer(c, ticket.id, first);
    await steer(c, ticket.id, second);

    // A runner that reports each message by itself: the first alone reached the model.
    await c.emit(delivered(runId, told(first)));
    await c.emit({ type: "run.ended", runId, stopReason: "cancelled", error: null });

    const rows = await settled(c, ticket.id, runId);
    expect(rows).toHaveLength(3);
    expect(rows[2]!.note).toBe(second);
  });

  it("requeues a wake steered after a long message was delivered: that report can't have held it", async () => {
    const c = (ctx = await setup());
    const { ticket, runId } = await c.startRunOn("Earlier long message");
    await c.emit(delivered(runId, "An owner's long message. " + "o".repeat(9000)));
    await steer(c, ticket.id, "Changes requested: rename the flag.");
    await c.emit({ type: "run.ended", runId, stopReason: "cancelled", error: null });

    const rows = await settled(c, ticket.id, runId);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.note).toBe("Changes requested: rename the flag.");
  });

  it("queues the wake when the runner can't be reached, and leaves no steered row behind", async () => {
    const c = (ctx = await setup());
    const { ticket } = await c.startRunOn("Runner gone");
    vi.spyOn(c.runners, "send").mockReturnValue(false);
    const w = await c.scheduler.notify(c.worker.id, { ticketId: ticket.id, reason: "review", note: "Changes requested." });
    expect(w.outcome).toBe("queued");
    expect((await reviewRows(c, ticket.id)).map((r) => r.status)).toEqual(["queued"]);
  });

  it("requeues the wake when an earlier run-ended step throws", async () => {
    const c = (ctx = await setup());
    const { ticket, runId } = await c.startRunOn("Broken step");
    await steer(c, ticket.id, "Changes requested.");
    const broken = vi.spyOn(c.deploys, "onRunEnded").mockRejectedValue(new Error("deploy step failed"));
    await c.emit({ type: "run.ended", runId, stopReason: "cancelled", error: null });
    expect(await settled(c, ticket.id, runId)).toHaveLength(2);
    expect(broken).toHaveBeenCalled();
  });

  it("the sweep requeues, once, a wake the run-ended step never settled, and leaves old history alone", async () => {
    const c = (ctx = await setup());
    const { ticket, runId } = await c.startRunOn("Step never ran");
    await steer(c, ticket.id, "Changes requested.");
    // As after a server restart at the wrong moment: the run is ended and nothing followed.
    const ended = (minAgo: number) => c.db.update(runs).set({ endedAt: new Date(Date.now() - minAgo * MIN) }).where(eq(runs.id, runId));

    await ended(180);
    await c.sweeps.run();
    expect(await reviewRows(c, ticket.id)).toHaveLength(1);

    await ended(5);
    await c.sweeps.run();
    await c.sweeps.run();
    const rows = await reviewRows(c, ticket.id);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.note).toBe("Changes requested.");
  });

  it("a wake that can't be queued doesn't stop the next one, and is tried again", async () => {
    const c = (ctx = await setup());
    const { ticket, runId } = await c.startRunOn("Queue fails once");
    await steer(c, ticket.id, "First.");
    await steer(c, ticket.id, "Second.");
    await c.db.update(runs).set({ endedAt: new Date() }).where(eq(runs.id, runId));
    vi.spyOn(c.scheduler, "wake").mockRejectedValueOnce(new Error("database busy"));

    expect(await c.scheduler.requeueUnreceivedSteeredWakes(runId)).toHaveLength(1);
    expect(await c.scheduler.requeueUnreceivedSteeredWakes(runId)).toHaveLength(1);
    expect(await c.scheduler.requeueUnreceivedSteeredWakes(runId)).toEqual([]);
    expect((await reviewRows(c, ticket.id)).filter((w) => w.status !== "steered").map((w) => w.note).sort()).toEqual(["First.", "Second."]);
  });

  it("requeues and starts the wake when the runner never confirms the stop", async () => {
    const c = (ctx = await setup());
    const { ticket, runId } = await c.startRunOn("Unconfirmed stop");
    await steer(c, ticket.id, "Changes requested: keep the lock.");
    await c.runs.cancel(runId, undefined, "stopping");
    await c.db.update(runs).set({ cancelRequestedAt: new Date(Date.now() - 2 * MIN) }).where(eq(runs.id, runId));

    await c.sweeps.run();
    const [run] = await c.db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.outcome).toBe("stopped: runner didn't confirm");
    await settled(c, ticket.id, runId);
    await vi.waitFor(async () => {
      await c.scheduler.tick();
      expect(c.starts()).toHaveLength(2);
    }, WAIT);
    expect(c.starts()[1]!.prompt).toContain("Changes requested: keep the lock.");
  });

  it("starts one run, the resume, with the unread note when the runner restarted", async () => {
    const c = (ctx = await setup());
    const { ticket, runId } = await c.startRunOn("Runner restarted");
    await c.db.update(runs).set({ startedAt: new Date(Date.now() - 30 * MIN), lastEventAt: new Date(Date.now() - 20 * MIN) }).where(eq(runs.id, runId));
    await steer(c, ticket.id, "Changes requested: close the socket.");
    vi.spyOn(c.runners, "restartedAt").mockReturnValue(new Date(Date.now() - 10 * MIN));

    await c.sweeps.run();
    const [run] = await c.db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.outcome).toBe("lost: runner restarted");
    expect(await settled(c, ticket.id, runId)).toHaveLength(1);
    await vi.waitFor(async () => {
      await c.scheduler.tick();
      expect(c.starts()).toHaveLength(2);
    }, WAIT);
    expect(c.starts()[1]!.prompt).toContain("Changes requested: close the socket.");
    const waiting = await c.db.select().from(wakes).where(and(eq(wakes.ticketId, ticket.id), inArray(wakes.status, ["queued", "deferred"])));
    expect(waiting).toHaveLength(0);
  });

  it("asks a silent run for a status, but not one that is being stopped", async () => {
    const c = (ctx = await setup());
    const { ticket, runId } = await c.startRunOn("Silent and stopping");
    const asks = () => c.db.select().from(wakes).where(and(eq(wakes.ticketId, ticket.id), eq(wakes.reason, STATUS_REASON)));
    await c.db.update(runs).set({ startedAt: new Date(Date.now() - 40 * MIN), lastEventAt: new Date(), cancelRequestedAt: new Date() }).where(eq(runs.id, runId));
    await c.sweeps.run();
    expect(await asks()).toHaveLength(0);
    await c.db.update(runs).set({ cancelRequestedAt: null }).where(eq(runs.id, runId));
    await c.sweeps.run();
    expect(await asks()).toHaveLength(1);
  });
});
