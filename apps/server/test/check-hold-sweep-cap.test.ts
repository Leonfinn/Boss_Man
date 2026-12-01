// BOS-3150: the "check hold" sweep step timed out with 13 tickets in the check line, because it read every one's branch head
// (a runner request each) in turn. It now decides from the database first, reads at most SWEEP_HEADS_MAX heads per pass,
// oldest live check first, and a step's run is never started again while its earlier run is still going.
import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, runners, runs, settings, tickets, workflowColumns } from "../src/db/schema.js";
import { checkHoldService, SWEEP_HEADS_MAX } from "../src/services/check-hold.js";
import { CHECK_QUEUE_MODE_KEY } from "../src/services/check-queue.js";
import { STEP_TIMEOUT_MS, stepAlone, sweepStepGuard } from "../src/services/sweep-step-guard.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

const HEAD = "headcommit1";

async function setup() {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  await db.insert(settings).values({ key: CHECK_QUEUE_MODE_KEY, value: "server" });
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  await db.insert(workflowColumns).values([
    { projectId: p!.id, name: "In progress", systemState: "in_progress", position: 2 },
    { projectId: p!.id, name: "Review", systemState: "review", position: 3 },
  ]);
  await db.insert(runners).values({ companyId: co!.id, name: "r", tokenHash: `h${Math.random()}` } as never);
  const [a] = await db.insert(agents).values({ companyId: co!.id, name: "A", role: "worker", agentKind: "claude" } as never).returning();
  let n = 0;
  const ticket = async (state: "in_progress" | "review", patch: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "T", number: ++n, assigneeAgentId: a!.id, systemState: state, ...patch } as never).returning())[0]!;
  const asked: string[] = [];
  const hold = checkHoldService(db, { openReviews: async () => undefined, wake: async () => undefined, branchHead: async (id) => (asked.push(id), HEAD) });
  const job = (ticketId: string, queuedAt: Date) =>
    db.insert(checkJobs).values({ companyId: co!.id, projectId: p!.id, ticketId, kind: "pre_review", scope: "quick", commit: HEAD, tree: `tree-${Math.random()}`, state: "queued", requestedBy: a!.id, queuedAt }).returning();
  const state = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  return { db, co: co!.id, agent: a!.id, ticket, hold, asked, job, state };
}

describe("check hold sweep: head reads per pass (BOS-3150)", () => {
  it("reads no head for a ticket the database already rules out", async () => {
    const s = await setup();
    const at = Date.parse("2026-11-30T19:00:00Z");
    const unfinished = await s.ticket("in_progress", { acceptanceCriteria: ["Works", "Fast"], stateNote: "Halfway. 1 pass" });
    await s.job(unfinished.id, new Date(at));
    const ownRun = await s.ticket("in_progress", { acceptanceCriteria: ["Works"], stateNote: "1 pass" });
    await s.job(ownRun.id, new Date(at + 1000));
    await s.db.insert(runs).values({ companyId: s.co, agentId: s.agent, ticketId: ownRun.id } as never);
    const heldNoRun = await s.ticket("review", { checkHoldAt: new Date(at) });
    await s.job(heldNoRun.id, new Date(at + 2000));
    expect(await s.hold.sweepProgress()).toEqual({ held: 0, returned: 0 });
    expect(s.asked).toEqual([]);
  });

  it("with 13 finished tickets in the line, reads at most the cap per pass, oldest check first, and the rest the next pass", async () => {
    const s = await setup();
    const at = Date.parse("2026-11-30T19:00:00Z");
    const made: string[] = [];
    // Inserted newest first, so the order comes from the jobs' queue time and not from insertion.
    for (let i = 12; i >= 0; i--) {
      const t = await s.ticket("in_progress", { acceptanceCriteria: ["Works"], stateNote: "Done. 1 pass" });
      await s.job(t.id, new Date(at + i * 60_000));
      made[i] = t.id;
    }
    expect(SWEEP_HEADS_MAX).toBe(10);
    expect(await s.hold.sweepProgress()).toEqual({ held: SWEEP_HEADS_MAX, returned: 0 });
    expect(s.asked).toEqual(made.slice(0, SWEEP_HEADS_MAX));
    s.asked.length = 0;
    expect(await s.hold.sweepProgress()).toEqual({ held: 3, returned: 0 });
    expect(s.asked).toEqual(made.slice(SWEEP_HEADS_MAX));
    for (const id of made) expect((await s.state(id)).systemState).toBe("review");
  });
});

describe("check hold step with 30 tickets in the line and a 1 s head read (BOS-3150)", () => {
  it("the whole step (standing sweep, then settling held tickets, as app.ts runs it) spends under the 20 s step limit", async () => {
    const { db } = await shared;
    const s = await setup();
    // Each head read "takes" 1 s on a counted clock, not a real wait: what the step would spend on a runner that answers in
    // 1 s, deterministic on a slow machine. 9cc0ff98's code read all 30 heads (30 s); the cap keeps it to SWEEP_HEADS_MAX.
    let spentMs = 0;
    const hold = checkHoldService(db, { openReviews: async () => undefined, wake: async () => undefined, branchHead: async () => ((spentMs += 1000), HEAD) });
    const at = Date.parse("2026-11-30T19:00:00Z");
    for (let i = 0; i < 30; i++) {
      const t = await s.ticket("in_progress", { acceptanceCriteria: ["Works"], stateNote: "Done. 1 pass" });
      await s.job(t.id, new Date(at + i * 1000));
    }
    await hold.sweepProgress();
    await hold.sweep();
    // test-lines-ok: spentMs is a counted clock (1000 per head read), not wall time, so machine speed can't change it
    expect(spentMs).toBeLessThan(STEP_TIMEOUT_MS);
    expect(spentMs).toBe(SWEEP_HEADS_MAX * 1000);
  });
});

describe("stepAlone: a sweep step never overlaps its own earlier run (BOS-3150)", () => {
  it("does not start the work again while the earlier run is going, counts that pass as failed, and runs again once it ends", async () => {
    const { db } = await shared;
    await db.delete(settings);
    const alone = stepAlone();
    let starts = 0;
    let finish: () => void = () => undefined;
    const work = () => {
      starts++;
      return new Promise<string>((resolve) => {
        finish = () => resolve("done");
      });
    };
    const logs: string[] = [];
    // Pass 1: the step runs past its limit (1 ms here) and is given up on, but its work goes on.
    const g1 = await sweepStepGuard(db, { log: (m) => logs.push(m) });
    expect(await g1.step("check hold", alone("check hold", work), "fallback", 1)).toBe("fallback");
    // Pass 2: the earlier run is still going, so the work is not started again and the pass counts the step as failed.
    const g2 = await sweepStepGuard(db, { log: (m) => logs.push(m) });
    expect(await g2.step("check hold", alone("check hold", work), "fallback")).toBe("fallback");
    expect(starts).toBe(1);
    expect(g2.failed()).toEqual(["check hold"]);
    expect(logs[1]).toMatch(/sweep step "check hold" failed: its run from an earlier pass is still going/);
    // Another step's name is not held up by it.
    expect(await g2.step("other", alone("other", async () => "fine"), "x")).toBe("fine");
    // Once the earlier run ends, the next pass starts the work again.
    finish();
    await new Promise((r) => setImmediate(r));
    const g3 = await sweepStepGuard(db, {});
    expect(await g3.step("check hold", alone("check hold", async () => (starts++, "again")), "fallback")).toBe("again");
    expect(starts).toBe(2);
  });
});
