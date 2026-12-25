// BOS-4225: the daily install test's stuck-work alert. It reads BOS-4139's stored newest result (latestDailyInstall) and
// raises one CEO fault when the newest run is over 36 hours old or failed, with words that say what to look at; the card
// closes by itself once a fresh green run is stored.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, settings } from "../src/db/schema.js";
import type { Ladder } from "../src/services/alert-ladder.js";
import { alertClearing } from "../src/services/alert-clearing.js";
import { latestDailyInstall } from "../src/services/main-ci.js";
import { signedInOwner } from "./helpers/owner-session.js";

const HOUR = 3_600_000;
type Ctx = Awaited<ReturnType<typeof setup>>;
let ctx: Ctx;
let clock: Date;

async function setup() {
  clock = new Date("2026-12-20T10:00:00Z");
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
  const cookie = await signedInOwner(db);
  const res = await built.app.inject({ method: "POST", url: "/api/companies", headers: { cookie }, payload: { name: "Boss Man Co" } });
  const companyId = (res.json() as { company: { id: string } }).company.id;
  const proj = await built.app.inject({ method: "POST", url: `/api/companies/${companyId}/projects`, headers: { cookie }, payload: { name: "Site" } });
  const projectId = (proj.json() as { id: string }).id;
  const faultCards = () =>
    db
      .select()
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`));
  const closer = () => alertClearing(db, { isConnected: () => false, hasRoom: async () => true, now: () => clock });
  const run = (conclusion: string, createdAt: string, extra: Partial<{ url: string; runNumber: number; failedSteps: Array<{ job: string; step: string }> }> = {}) => ({
    runId: Math.floor(Date.now() / 1000) + Math.round(Math.random() * 1000),
    conclusion,
    createdAt,
    headSha: "a".repeat(40),
    url: extra.url ?? "https://github.com/example/site/actions/runs/1",
    failedSteps: extra.failedSteps ?? [],
    ...(extra.runNumber ? { runNumber: extra.runNumber } : {}),
  });
  const store = async (latest: ReturnType<typeof run> | null) => {
    const value = { status: { state: "green", detail: "", at: clock.toISOString() }, open: {}, ...(latest ? { latestDailyInstall: latest } : {}) };
    await db
      .insert(settings)
      .values({ key: `main_ci:${projectId}`, value })
      .onConflictDoUpdate({ target: settings.key, set: { value } });
  };
  const advance = (hours: number) => {
    clock = new Date(clock.getTime() + hours * HOUR);
  };
  return { db, close: async () => (await built.app.close(), await close()), built, companyId, projectId, faultCards, closer, run, store, advance };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.close();
});

const ladderOf = async (id: string) => ((await ctx.db.select().from(decisions).where(eq(decisions.id, id)))[0]!.context as { ladder: Ladder }).ladder;

describe("daily install test stuck-work alert (BOS-4225)", () => {
  it("raises one CEO fault when no run has finished for 36 hours, says what to look at, and clears when a fresh green run is stored", async () => {
    await ctx.store(ctx.run("success", clock.toISOString(), { url: "https://github.com/example/site/actions/runs/10", runNumber: 10 }));
    // The alert reads BOS-4139's stored result, not a second copy.
    expect(await latestDailyInstall(ctx.db, ctx.companyId)).toMatchObject({ project: "Site", result: "pass", url: "https://github.com/example/site/actions/runs/10" });

    // Fresh: nothing raised.
    expect((await ctx.built.ledger.pass()).raised).toBe(0);
    expect(await ctx.faultCards()).toHaveLength(0);

    // Still under 36 hours: nothing raised.
    ctx.advance(35);
    expect((await ctx.built.ledger.pass()).raised).toBe(0);
    expect(await ctx.faultCards()).toHaveLength(0);

    // Over 36 hours: one fault for the CEO, naming the workflow, the last run's link and what to check.
    ctx.advance(2);
    expect((await ctx.built.ledger.pass()).raised).toBe(1);
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    const q = cards[0]!.question;
    expect(q).toContain('"Daily install test"');
    expect(q).toContain("Site");
    expect(q).toContain("over 36");
    expect(q).toContain("https://github.com/example/site/actions/runs/10");
    expect(q).toContain("GitHub Actions");
    expect(q).toContain("live-install-test.yml");
    expect(q).toContain("run it by hand");
    expect((cards[0]!.context as { fault: { kind: string; key: string } }).fault).toEqual({ kind: "daily-install-stale", key: `daily-install-stale:${ctx.companyId}` });
    expect((await ladderOf(cards[0]!.id)).rung).toBe("ceo");

    // The next minute adds nothing while the card is open.
    expect((await ctx.built.ledger.pass()).raised).toBe(0);
    expect(await ctx.faultCards()).toHaveLength(1);

    // Still stale: the closer leaves it open.
    expect(await ctx.closer().check()).toBe(0);
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(1);

    // A fresh green run finishes: the card closes by itself.
    await ctx.store(ctx.run("success", clock.toISOString(), { url: "https://github.com/example/site/actions/runs/11", runNumber: 11 }));
    expect(await ctx.closer().check()).toBe(1);
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(0);
    const closed = (await ctx.faultCards())[0]!.context as { withdrawn?: { note?: string } };
    expect(closed.withdrawn?.note).toContain("passed at");
    expect(closed.withdrawn?.note).toContain("actions/runs/11");
  });

  it("raises at once for a red newest run, naming the failed step and the run to open, and clears only on a fresh green run", async () => {
    const step = "Run the install commands from the live website, unchanged";
    await ctx.store(ctx.run("failure", clock.toISOString(), { url: "https://github.com/example/site/actions/runs/20", failedSteps: [{ job: "live install", step }] }));
    expect((await ctx.built.ledger.pass()).raised).toBe(1);
    const [card] = await ctx.faultCards();
    expect(card!.question).toContain("failing");
    expect(card!.question).toContain("live install → Run the install commands from the live website, unchanged");
    expect(card!.question).toContain("https://github.com/example/site/actions/runs/20");
    // Red is still red: the closer leaves it open.
    expect(await ctx.closer().check()).toBe(0);
    // A green run clears it even before the 36-hour limit.
    await ctx.store(ctx.run("success", clock.toISOString(), { url: "https://github.com/example/site/actions/runs/21" }));
    expect(await ctx.closer().check()).toBe(1);
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(0);
  });

  it("an answered fault is not raised again every minute while still stale; a fresh run ends the stretch and a later stale spell raises a new one", async () => {
    await ctx.store(ctx.run("success", clock.toISOString()));
    ctx.advance(37);
    expect((await ctx.built.ledger.pass()).raised).toBe(1);
    await ctx.db.update(decisions).set({ status: "answered", answer: "Got it" }).where(eq(decisions.companyId, ctx.companyId));
    expect((await ctx.built.ledger.pass()).raised).toBe(0);
    expect(await ctx.faultCards()).toHaveLength(1);
    // Fresh again: the stretch is over.
    await ctx.store(ctx.run("success", clock.toISOString()));
    await ctx.built.ledger.pass();
    // Stale again later: a second fault.
    ctx.advance(37);
    expect((await ctx.built.ledger.pass()).raised).toBe(1);
    expect(await ctx.faultCards()).toHaveLength(2);
  });
});
