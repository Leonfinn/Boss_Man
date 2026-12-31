// DR-085 (BOS-3245) guard: every stuck-work kind is complete, and a healthy day raises nothing. A new kind (BOS-3246..3249)
// is added to EXPECT_RULES, and this file checks it with no edit here.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { agents, decisions, detectorTallies, runs, settings, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { EXPECT_KINDS, EXPECT_RULES, type ExpectRow } from "../src/services/stuck-ledger.js";

describe("EXPECT_RULES (design I)", () => {
  it("lists every kind, and every kind has a finite deadline and act-by, a fault key and a closer", () => {
    expect(Object.keys(EXPECT_RULES).sort()).toEqual([...EXPECT_KINDS].sort());
    for (const kind of EXPECT_KINDS) {
      const r = EXPECT_RULES[kind];
      expect(Number.isFinite(r.dueAfterMin) && r.dueAfterMin >= 0, kind).toBe(true);
      expect(Number.isFinite(r.actByMin) && r.actByMin > 0, kind).toBe(true);
      for (const f of [r.met, r.fixer, r.blocksOwner, r.faultKey, r.words, r.clearWhen]) expect(typeof f, kind).toBe("function");
    }
  });
});

describe("the ledger on a real database", () => {
  let clock = new Date("2026-12-01T00:00:00Z");
  let t: Awaited<ReturnType<typeof start>>;

  async function start() {
    const { db, close } = await openPglite();
    const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
    const cookie = await signedInOwner(db);
    const req = (method: "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    const companyId = ((await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } }).company.id;
    const dev = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Developer" })).json() as { id: string };
    const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
    const project = (await req("POST", `/api/companies/${companyId}/projects`, { name: "Site" })).json() as { id: string };
    return { db, close, built, companyId, dev, ceo: ceo!, projectId: project.id };
  }
  beforeAll(async () => {
    t = await start();
  });
  afterAll(async () => {
    await t.built.app.close();
    await t.close();
  });

  it("every kind's met runs on a watching ticket without throwing, and says it is met", async () => {
    const [w] = await t.db.insert(tickets).values({ companyId: t.companyId, projectId: t.projectId, title: "Watched", systemState: "watching", assigneeAgentId: t.dev.id }).returning();
    for (const kind of EXPECT_KINDS) {
      const row: ExpectRow = { id: null, companyId: t.companyId, kind, subject: w!.id, subjectRef: { blockerTicketId: w!.id, event: "merged", waitKind: "wrapup", since: clock.toISOString(), forUpdate: "none", waitingOn: "x" }, startedAt: clock, dueAt: clock };
      const why = await EXPECT_RULES[kind].met(t.db, row, { now: clock, waits: async () => [] });
      expect(why, kind).toBeTruthy();
      expect((await EXPECT_RULES[kind].words(t.db, row)).trim().length, kind).toBeGreaterThan(0);
    }
  });

  // BOS-3677: the fixer's wake used to tell every kind "this run already closes the fault", untrue for a review with no verdict.
  it("every kind says what closes it, and the fixer's wake quotes those words", async () => {
    for (const kind of EXPECT_KINDS) {
      const words = EXPECT_RULES[kind].closesWhen;
      expect(words.trim().length, kind).toBeGreaterThan(10);
      expect(words, kind).not.toMatch(/\.$|\bseat\b|merge (line|train)/i);
      const [ticket] = await t.db.insert(tickets).values({ companyId: t.companyId, projectId: t.projectId, title: `Stuck: ${kind}`, systemState: "in_progress", assigneeAgentId: t.dev.id }).returning();
      const card = await t.built.ledger.raiseFault({ companyId: t.companyId, kind, key: `words:${kind}`, ticketId: ticket!.id, evidence: `Evidence for ${kind}.`, fixerAgentId: t.dev.id, blocksOwner: false, clearWhen: [] });
      const [d] = await t.db.select().from(decisions).where(eq(decisions.id, card!.id));
      const { ladder } = d!.context as { ladder: { rung: string; delivery?: { wakeId: string } } };
      expect(ladder.rung, kind).toBe("fixer");
      const [wake] = await t.db.select().from(wakes).where(eq(wakes.id, ladder.delivery!.wakeId));
      expect(wake!.note, kind).toContain(`It closes by itself when ${words}.`);
      if (EXPECT_RULES[kind].settlesLater) {
        expect(wake!.note, kind).toContain(`If it is still open in ${EXPECT_RULES[kind].actByMin} minutes, it goes to`);
        expect(wake!.note, kind).not.toMatch(/in this run|at once/);
      } else {
        expect(wake!.note, kind).toContain("If your run ends with the fault still open and no plan filed, it goes to");
      }
      expect(wake!.note, kind).not.toMatch(/already closes the fault/);
    }
    // The next test counts fault cards and wakes from zero.
    await t.db.delete(decisions);
    await t.db.delete(wakes);
    await t.db.delete(tickets);
  });

  // A kind belongs here only when its fixer can do everything asked and the fault still stands until a later event.
  it("only these kinds wait for their act-by time when the fixer's run ends", () => {
    expect(EXPECT_KINDS.filter((k) => EXPECT_RULES[k].settlesLater).sort()).toEqual(["main-red", "queue-growing", "quick-check-overdue", "restart-cap-held", "shared-check-failure", "shared-gate-fault"]);
  });

  // Criteria 5 and 7: a healthy day gives 0 fault wakes and 0 fault cards, and the tallies show the checks ran. Six blockers
  // merge through the day and each dependent starts within 10 minutes; one wrap-up wait ends before its expected end. The
  // pass runs every 10 minutes (144 passes), not every minute as on the server, to keep the file cheap on GitHub: every
  // event below falls on a 10-minute step, every 30-minute deadline is still crossed, and a pass is stateless, so the count
  // of passes changes nothing it decides.
  // HEALTHY_DAY_LIMIT_MS: about 3 s on the runner (2 Dec) and about 36 s under scripts/squeeze-test.sh (one CPU, 4 busy
  // loops, about 12x slower); GitHub is 2.5 to 5x slower, so 120 s leaves room. It only catches a pass that
  // hangs (a lock or an endless loop), not a slow one; the fault and wake counts are what this test proves.
  const HEALTHY_DAY_LIMIT_MS = 120_000;
  it("a healthy fixture day raises no fault card and wakes nobody", { timeout: HEALTHY_DAY_LIMIT_MS }, async () => {
    const pairs: Array<{ blocker: string; waiting: string; mergeAt: number }> = [];
    for (let i = 0; i < 6; i++) {
      const [b] = await t.db.insert(tickets).values({ companyId: t.companyId, projectId: t.projectId, title: `Blocker ${i}`, systemState: "review", assigneeAgentId: t.ceo.id }).returning();
      const [w] = await t.db.insert(tickets).values({ companyId: t.companyId, projectId: t.projectId, title: `Waiting ${i}`, systemState: "blocked", assigneeAgentId: t.dev.id }).returning();
      await t.db.insert(ticketDependencies).values({ blockedTicketId: w!.id, blockerTicketId: b!.id, until: "merged" });
      pairs.push({ blocker: b!.id, waiting: w!.id, mergeAt: 60 + i * 200 });
    }
    await t.db.delete(wakes);
    for (let minute = 0; minute < 24 * 60; minute += 10) {
      clock = new Date(Date.parse("2026-12-01T00:00:00Z") + minute * 60_000);
      for (const p of pairs) {
        if (minute === p.mergeAt) {
          await t.db.update(tickets).set({ mergedAt: clock, mergeCommit: "abc1234" }).where(eq(tickets.id, p.blocker));
          await t.built.scheduler.onTicketMerged(p.blocker);
        }
        if (minute === p.mergeAt + 10) await t.db.insert(runs).values({ companyId: t.companyId, agentId: t.dev.id, ticketId: p.waiting, startedAt: clock, endedAt: new Date(clock.getTime() + 20 * 60_000), outcome: "done" });
      }
      if (minute === 600) await t.db.insert(settings).values({ key: "maintenance", value: { kind: "wrapup", since: clock.toISOString(), forUpdate: "none" } });
      if (minute === 620) await t.db.delete(settings).where(eq(settings.key, "maintenance"));
      await t.built.ledger.pass();
    }
    const faultCards = await t.db.select().from(decisions).where(sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`);
    expect(faultCards).toHaveLength(0);
    expect(await t.db.select().from(wakes).where(eq(wakes.reason, "fault"))).toHaveLength(0);
    const [tally] = await t.db.select().from(detectorTallies).where(eq(detectorTallies.kind, "blocker-done-not-moved"));
    expect(tally).toMatchObject({ checked: 6, found: 0, raised: 0 });
  });
});
