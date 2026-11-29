// BOS-2160: a background sweep step that throws is logged, named in failedSteps, and after three failing passes
// raises one owner card that closes after the step's next success; the other steps still run (BOS-611).
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite, type Db } from "../src/db/client.js";
import { agents, companies, projects, tickets } from "../src/db/schema.js";
import { sweepService } from "../src/services/sweeps.js";
import { sweepStepGuard, sweepStepKey, sweepStepOkReason, STEP_TIMEOUT_MS } from "../src/services/sweep-step-guard.js";
import type { AlertInput } from "../src/services/alert-ladder.js";

let ctx: { db: Db; close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  ctx = { db, close };
  const [co] = await db.insert(companies).values({ name: "Acme", ticketPrefix: "ACM" } as never).returning({ id: companies.id });
  return { db, companyId: co!.id };
}

describe("sweepStepGuard", () => {
  it("logs a redacted failure, returns the fallback and lets the other steps run", async () => {
    const { db } = await setup();
    const logs: string[] = [];
    const g = await sweepStepGuard(db, { log: (m) => logs.push(m) });
    const out = await g.step("merge stall alarm", async () => { throw new Error("boom DB_PASSWORD=made-up-value-12345"); }, "fallback");
    expect(out).toBe("fallback");
    expect(await g.step("other", async () => "fine", "x")).toBe("fine");
    expect(g.failed()).toEqual(["merge stall alarm"]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('sweep step "merge stall alarm" failed: boom');
    expect(logs[0]).not.toContain("made-up-value-12345");
  });

  it("raises one owner alert at the third failing pass, not before and not again, and the closer sees the recovery", async () => {
    const { db, companyId } = await setup();
    const raised: AlertInput[] = [];
    const opts = { alert: async (i: AlertInput) => (raised.push(i), { id: "a" }), homeCompany: async () => companyId };
    const pass = async (fails: boolean) => {
      const g = await sweepStepGuard(db, opts);
      await g.step("run time limit", async () => { if (fails) throw new Error("x"); }, undefined);
      await g.finish();
    };
    await pass(true);
    await pass(true);
    expect(raised).toHaveLength(0);
    await pass(true);
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ companyId, kind: "sweep_step_failing", from: "owner", dedupeKey: "sweep-step:run time limit", clearWhen: [{ kind: "sweepStepOk", step: "run time limit" }] });
    expect(await sweepStepOkReason(db, "run time limit")).toBeNull();
    await pass(true);
    expect(raised).toHaveLength(1);
    await pass(false);
    expect(await sweepStepOkReason(db, "run time limit")).toContain("without an error");
  });

  it("a failure in between successes never reaches three", async () => {
    const { db, companyId } = await setup();
    const raised: AlertInput[] = [];
    const opts = { alert: async (i: AlertInput) => (raised.push(i), { id: "a" }), homeCompany: async () => companyId };
    for (const fails of [true, true, false, true, true, false]) {
      const g = await sweepStepGuard(db, opts);
      await g.step("s", async () => { if (fails) throw new Error("x"); }, undefined);
      await g.finish();
    }
    expect(raised).toHaveLength(0);
  });

  // BOS-3051: a step that never settles must not hold the pass forever.
  it("a step that never settles is given up on at its time limit, logged as timed out, and answered with its fallback", async () => {
    const { db } = await setup();
    const logs: string[] = [];
    const g = await sweepStepGuard(db, { log: (m) => logs.push(m) });
    const started = Date.now();
    const out = await g.step("milestone at risk", () => new Promise<string>(() => {}), "fallback", 30);
    expect(out).toBe("fallback");
    // The 30 ms limit is what ends the call: the fallback came back, and it answered before the test's 2 s ceiling.
    // test-lines-ok: a loose 2 s ceiling on a 30 ms limit, so a slow GitHub runner only makes it stricter, not a clock comparison
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(g.failed()).toEqual(["milestone at risk"]);
    expect(logs).toEqual(['sweep step "milestone at risk" timed out after 0 s']);
    // The pass carries on: a later step still runs and is not a failure.
    expect(await g.step("event checks", async () => "fine", "x")).toBe("fine");
    expect(g.failed()).toEqual(["milestone at risk"]);
  });

  it("defaults to the one STEP_TIMEOUT_MS limit, and a step can ask for longer", async () => {
    const { db } = await setup();
    const g = await sweepStepGuard(db, {});
    // A step that answers just inside its own longer limit is a success.
    expect(await g.step("slow but fine", () => new Promise((r) => setTimeout(() => r("ok"), 40)), "x", 500)).toBe("ok");
    expect(g.failed()).toEqual([]);
    expect(STEP_TIMEOUT_MS).toBe(20_000);
  });

  it("three timed-out passes raise one card worded \"timed out\", and a success closes it", async () => {
    const { db, companyId } = await setup();
    const raised: AlertInput[] = [];
    const opts = { alert: async (i: AlertInput) => (raised.push(i), { id: "a" }), homeCompany: async () => companyId };
    const pass = async (hangs: boolean) => {
      const g = await sweepStepGuard(db, opts);
      await g.step("milestone at risk", () => (hangs ? new Promise<void>(() => {}) : Promise.resolve()), undefined, 10);
      await g.finish();
    };
    await pass(true);
    await pass(true);
    expect(raised).toHaveLength(0);
    await pass(true);
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ kind: "sweep_step_failing", dedupeKey: "sweep-step:milestone at risk", clearWhen: [{ kind: "sweepStepOk", step: "milestone at risk" }] });
    expect(raised[0]!.question).toContain('"milestone at risk", has timed out in 3 sweeps in a row');
    expect(raised[0]!.question).toContain('sweep step "milestone at risk" timed out');
    expect(await sweepStepOkReason(db, "milestone at risk")).toBeNull();
    // Still hanging: no second card.
    await pass(true);
    expect(raised).toHaveLength(1);
    await pass(false);
    expect(await sweepStepOkReason(db, "milestone at risk")).toContain("without an error");
  });

  it("words a throw as \"failed\" and a timeout as \"timed out\" in their own cards", async () => {
    const { db, companyId } = await setup();
    const raised: AlertInput[] = [];
    const opts = { alert: async (i: AlertInput) => (raised.push(i), { id: "a" }), homeCompany: async () => companyId };
    for (let pass = 0; pass < 3; pass++) {
      const g = await sweepStepGuard(db, opts);
      await g.step("merge stall alarm", async () => { throw new Error("x"); }, undefined, 100);
      await g.step("event checks", () => new Promise<void>(() => {}), undefined, 10);
      await g.finish();
    }
    expect(raised).toHaveLength(2);
    const byStep = Object.fromEntries(raised.map((r) => [r.dedupeKey, r.question]));
    expect(byStep["sweep-step:merge stall alarm"]).toContain("has failed in 3 sweeps");
    expect(byStep["sweep-step:event checks"]).toContain("has timed out in 3 sweeps");
  });
});

describe("the sweep pass", () => {
  it("names a failing step in failedSteps, logs it, and still runs the rest", async () => {
    const { db } = await setup();
    const logs: string[] = [];
    const sweeps = sweepService(db, {
      wake: async () => ({}), isConnected: () => true, endRun: async () => ({}), endUnconfirmedCancels: async () => ({}), alert: async () => null,
      log: (m) => logs.push(m),
      mergeStall: async () => { throw new Error("stall read failed"); },
      priorityWatch: async () => undefined,
    });
    const pass = await sweeps.run(async () => ({ raised: 0 }));
    expect(pass.failedSteps).toEqual(["merge stall alarm"]);
    expect(logs.some((l) => l.includes("merge stall alarm"))).toBe(true);
    expect(pass).toHaveProperty("goalChecks");
    expect((await db.select().from(companies).where(eq(companies.name, "Acme"))).length).toBe(1);
  });

  it("BOS-2871: an early step that throws no longer stops the milestone-risk step and saves its failure count", async () => {
    const { db } = await setup();
    let milestoneRan = 0;
    const sweeps = sweepService(db, {
      wake: async () => ({}), isConnected: () => true, alert: async () => null, endRun: async () => ({}),
      endUnconfirmedCancels: async () => { throw new Error("cancel read failed"); },
      clearAlerts: async () => { throw new Error("closer read failed"); },
      milestoneRisk: async () => void milestoneRan++,
    });
    const pass = await sweeps.run(async () => ({ raised: 0 }));
    expect(pass.failedSteps).toEqual(["unconfirmed cancels", "close cards"]);
    expect(milestoneRan).toBe(1);
    // Before, the pass rejected before guard.finish(), so the owner card's counter never saw the failure.
    expect(await sweepStepOkReason(db, "close cards")).toBeNull();
  });

  it("BOS-2997: the Backlog re-check step is guarded: its wake throwing is named and the later steps still run", async () => {
    const { db, companyId } = await setup();
    const [project] = await db.insert(projects).values({ companyId, name: "Site" } as never).returning({ id: projects.id });
    const [agent] = await db.insert(agents).values({ companyId, name: "Eng", role: "worker", agentKind: "claude" } as never).returning({ id: agents.id });
    await db.insert(tickets).values({ companyId, projectId: project!.id, title: "Gated", systemState: "backlog", assigneeAgentId: agent!.id, blockedUntil: new Date(Date.now() - 60_000) } as never);
    let milestoneRan = 0;
    const sweeps = sweepService(db, {
      wake: async () => { throw new Error("wake failed"); }, isConnected: () => true, alert: async () => null, endRun: async () => ({}), endUnconfirmedCancels: async () => ({}),
      milestoneRisk: async () => void milestoneRan++,
    });
    const pass = await sweeps.run(async () => ({ raised: 0 }));
    expect(pass.failedSteps).toContain("backlog re-check");
    expect(milestoneRan).toBe(1);
  });
});

describe("sweepStepKey", () => {
  it("pins the key format and keeps one key per step name", () => {
    expect(sweepStepKey("run time limit")).toBe("sweep-step:run time limit");
    expect(sweepStepKey("run time limit")).toBe(sweepStepKey("run time limit"));
    expect(sweepStepKey("run time limit")).not.toBe(sweepStepKey("merge stall alarm"));
  });

  it("is the dedupe key of the alert raised for the failing step", async () => {
    const { db, companyId } = await setup();
    const raised: AlertInput[] = [];
    const opts = { alert: async (i: AlertInput) => (raised.push(i), { id: "a" }), homeCompany: async () => companyId };
    for (let pass = 0; pass < 3; pass++) {
      const g = await sweepStepGuard(db, opts);
      await g.step("run time limit", async () => { throw new Error("x"); }, undefined);
      await g.finish();
    }
    expect(raised).toHaveLength(1);
    expect(raised[0]!.dedupeKey).toBe(sweepStepKey("run time limit"));
  });
});
