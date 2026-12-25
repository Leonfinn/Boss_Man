// BOS-2160: a background sweep step that throws is logged, named in failedSteps, and after three failing passes
// raises one alert that closes after the step's next success; the other steps still run (BOS-611).
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite, type Db } from "../src/db/client.js";
import { agents, companies, decisions, projects, settings, tickets } from "../src/db/schema.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { sweepService } from "../src/services/sweeps.js";
import { OWNER_FIRST_STEPS, REMIND_PASSES, stepAlone, sweepStepGuard, sweepStepKey, sweepStepOkReason, STEP_TIMEOUT_MS } from "../src/services/sweep-step-guard.js";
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

  it("raises one CEO-first alert at the third failing pass, not before and not again, and the closer sees the recovery", async () => {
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
    expect(raised[0]).toMatchObject({ companyId, kind: "sweep_step_failing", from: "ceo", dedupeKey: "sweep-step:run time limit", clearWhen: [{ kind: "sweepStepOk", step: "run time limit" }] });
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
    expect(raised[0]!.question).toContain("Last reason: no answer within 0 s.");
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

  // BOS-4786: the CEO can't read the server's log, so the card itself says why; never the error's message.
  it("puts the error's class and code on the card, and nothing from its message", async () => {
    const { db, companyId } = await setup();
    const raised: AlertInput[] = [];
    const opts = { alert: async (i: AlertInput) => (raised.push(i), { id: "a" }), homeCompany: async () => companyId };
    class QueryError extends Error {}
    for (let pass = 0; pass < 3; pass++) {
      const g = await sweepStepGuard(db, opts);
      await g.step("event checks", async () => {
        throw new QueryError("planted-message params: other-company-data", { cause: Object.assign(new Error("planted-cause"), { code: "57014" }) });
      }, undefined);
      await g.step("merge stall alarm", async () => { throw Object.assign(new TypeError("planted-type"), { code: "planted code with spaces" }); }, undefined);
      await g.step("check hold", async () => { throw "planted-string"; }, undefined);
      await g.finish();
    }
    const byStep = Object.fromEntries(raised.map((r) => [r.dedupeKey, r.question]));
    expect(byStep["sweep-step:event checks"]).toContain("Last reason: QueryError, code 57014.");
    expect(byStep["sweep-step:merge stall alarm"]).toContain("Last reason: TypeError.");
    expect(byStep["sweep-step:check hold"]).toContain("Last reason: unknown error.");
    for (const q of Object.values(byStep)) expect(q).not.toContain("planted");
  });

  it("says an earlier run is still going when that is why the step counts as failed", async () => {
    const { db, companyId } = await setup();
    const raised: AlertInput[] = [];
    const opts = { alert: async (i: AlertInput) => (raised.push(i), { id: "a" }), homeCompany: async () => companyId };
    const alone = stepAlone(() => 0);
    const stuck = alone("check hold", () => new Promise<void>(() => {}));
    for (let pass = 0; pass < 3; pass++) {
      const g = await sweepStepGuard(db, opts);
      await g.step("check hold", stuck, undefined, 10);
      await g.finish();
    }
    expect(raised[0]!.question).toContain("Last reason: its run from an earlier pass is still going (0 s), so it was not started again.");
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

// BOS-4786: through the real app's alert ladder, so "not on the owner's queue" is what the owner's screen reads.
describe("who a failing step's alert reaches", () => {
  async function app() {
    let clock = new Date();
    const { db, close } = await openPglite();
    const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
    ctx = { db, close: async () => (await built.app.close(), await close()) };
    const cookie = await signedInOwner(db);
    const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    const companyId = ((await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } }).company.id;
    await req("POST", `/api/companies/${companyId}/runner`);
    const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
    const opts = { alert: (i: AlertInput) => built.alerts.raise(i), homeCompany: async () => companyId };
    const pass = async (step: string, fails: boolean) => {
      const g = await sweepStepGuard(db, opts);
      await g.step(step, async () => { if (fails) throw new Error("x"); }, undefined);
      await g.finish();
    };
    const card = async (step: string) => (await db.select().from(decisions)).find((d) => d.question.includes(`"${step}"`))!;
    const ownerQueue = async () => ((await req("GET", "/api/decisions")).json() as Array<{ id: string }>).map((d) => d.id);
    const advance = (minutes: number) => (clock = new Date(clock.getTime() + minutes * 60_000));
    return { ...built, db, companyId, ceo: ceo!, cookie, opts, pass, card, ownerQueue, advance };
  }

  const failThrice = async (c: Awaited<ReturnType<typeof app>>, step: string) => {
    for (let i = 0; i < 3; i++) await c.pass(step, true);
    return c.card(step);
  };

  it("starts with the CEO, off the owner's queue, and closes itself after the step's next success", async () => {
    const c = await app();
    const card = await failThrice(c, "landed unrecorded");
    expect(card.tier).toBe("ceo");
    expect(await c.ownerQueue()).not.toContain(card.id);
    await c.alerts.sweep();
    expect((await c.card("landed unrecorded")).status).toBe("open");
    await c.pass("landed unrecorded", false);
    await c.alerts.sweep();
    expect((await c.card("landed unrecorded")).status).toBe("withdrawn");
    expect(await c.ownerQueue()).not.toContain(card.id);
  });

  it("reaches the owner when the CEO escalates it", async () => {
    const c = await app();
    const card = await failThrice(c, "landed unrecorded");
    await c.alerts.escalate(c.companyId, c.ceo.id, { alertId: card.id, triedFirst: "Read the error in the server log; it needs a server restart" });
    expect(await c.ownerQueue()).toContain(card.id);
  });

  it("reaches the owner when the CEO's handover runs out", async () => {
    const c = await app();
    const card = await failThrice(c, "landed unrecorded");
    c.advance(29); // the company's alert time is 30 minutes by default
    await c.alerts.sweep();
    expect(await c.ownerQueue()).not.toContain(card.id);
    c.advance(2);
    await c.alerts.sweep();
    expect(await c.ownerQueue()).toContain(card.id);
  });

  const gotIt = async (c: Awaited<ReturnType<typeof app>>, id: string) => {
    const res = await c.app.inject({ method: "POST", url: `/api/decisions/${id}/answer`, headers: { cookie: c.cookie }, payload: { answer: "Got it" } });
    expect(res.statusCode).toBe(200);
  };
  const stepCards = async (c: Awaited<ReturnType<typeof app>>) => (await c.db.select().from(decisions)).filter((d) => d.question.includes('"landed unrecorded"'));

  it("raises again about a day after \"Got it\" while the step is still failing, and never twice while one is open", async () => {
    const c = await app();
    const card = await failThrice(c, "landed unrecorded");
    // Rather than run a day of passes, set the stored count to the pass before the next reminder.
    const nearReminder = async (rounds: number) => void (await c.db.update(settings).set({ value: { "landed unrecorded": 2 + rounds * REMIND_PASSES } }).where(eq(settings.key, "sweep-step-failures")));
    await nearReminder(1);
    await c.pass("landed unrecorded", true);
    expect(await stepCards(c)).toHaveLength(1);
    await gotIt(c, card.id);
    await c.pass("landed unrecorded", true);
    expect(await stepCards(c)).toHaveLength(1);
    await nearReminder(2);
    await c.pass("landed unrecorded", true);
    const again = (await stepCards(c)).filter((d) => d.status === "open");
    expect(again).toHaveLength(1);
    expect(again[0]!.tier).toBe("ceo");
    expect(again[0]!.question).toContain("in 2883 sweeps in a row (about 48 hours)");
  });

  it("raises a new alert when an answered step recovers and then fails again", async () => {
    const c = await app();
    const card = await failThrice(c, "landed unrecorded");
    await gotIt(c, card.id);
    await c.pass("landed unrecorded", false);
    for (let i = 0; i < 3; i++) await c.pass("landed unrecorded", true);
    expect((await stepCards(c)).filter((d) => d.status === "open")).toHaveLength(1);
  });

  it("starts with the owner when the step is one the ladder depends on (\"close cards\")", async () => {
    const c = await app();
    const sweeps = sweepService(c.db, {
      ...c.opts, wake: async () => ({}), isConnected: () => true, endRun: async () => ({}), endUnconfirmedCancels: async () => ({}),
      clearAlerts: async () => { throw new Error("closer read failed"); },
    });
    for (let i = 0; i < 3; i++) await sweeps.run(async () => ({ raised: 0 }));
    const card = await c.card("close cards");
    expect(card.tier).toBe("owner");
    expect(await c.ownerQueue()).toContain(card.id);
  });

  it("names only steps the sweep really has", () => {
    const source = readFileSync(new URL("../src/services/sweeps.ts", import.meta.url), "utf8");
    expect(OWNER_FIRST_STEPS.length).toBeGreaterThan(0);
    for (const name of OWNER_FIRST_STEPS) expect(source).toContain(`step("${name}"`);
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
