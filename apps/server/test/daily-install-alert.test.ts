// BOS-4225: the daily install test's stuck-work alert. It reads BOS-4139's stored newest result (latestDailyInstall) and
// first sight of the workflow (dailyInstallSeenAt), raises one CEO fault when the test is over 36 hours old, failed, or
// never tested the website after the workflow was seen, with words that say what to look at; the card closes by itself
// once a fresh green run is stored.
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
  clock = new Date();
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
      .where(
        and(
          eq(decisions.companyId, companyId),
          sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`,
          sql`${decisions.context}->'fault'->>'kind' = 'daily-install-stale'`,
        ),
      );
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
  const store = async (latest: ReturnType<typeof run> | null, seenAt?: string) => {
    const value = {
      status: { state: "green", detail: "", at: clock.toISOString() },
      open: {},
      ...(seenAt ? { dailyInstallSeenAt: seenAt } : {}),
      ...(latest ? { latestDailyInstall: latest } : {}),
    };
    await db
      .insert(settings)
      .values({ key: `main_ci:${projectId}`, value })
      .onConflictDoUpdate({ target: settings.key, set: { value } });
  };
  const advance = (hours: number) => {
    clock = new Date(clock.getTime() + hours * HOUR);
  };
  const answer = async (id: string) => {
    await db.update(decisions).set({ status: "answered", answer: "Got it" }).where(eq(decisions.id, id));
  };
  return { db, close: async () => (await built.app.close(), await close()), built, companyId, projectId, faultCards, closer, run, store, advance, answer };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.close();
});

const ladderOf = async (id: string) => ((await ctx.db.select().from(decisions).where(eq(decisions.id, id)))[0]!.context as { ladder: Ladder }).ladder;

describe("daily install test stuck-work alert (BOS-4225)", () => {
  it("raises one CEO fault when no run has tested the website for 36 hours, says what to look at, and clears when a fresh green run is stored", async () => {
    await ctx.store(ctx.run("success", clock.toISOString(), { url: "https://github.com/example/site/actions/runs/10", runNumber: 10 }));
    // The alert reads BOS-4139's stored result, not a second copy.
    expect(await latestDailyInstall(ctx.db, ctx.companyId)).toMatchObject({ project: "Site", result: "pass", url: "https://github.com/example/site/actions/runs/10" });

    // Fresh: nothing raised.
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);

    // Still under 36 hours: nothing raised.
    ctx.advance(35);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);

    // Over 36 hours: one fault for the CEO, naming the workflow, the last run's link and what to check.
    ctx.advance(2);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    const q = cards[0]!.question;
    expect(q).toContain('"Daily install test"');
    expect(q).toContain("Site");
    expect(q).toContain("has not tested the website");
    expect(q).toContain("over 36");
    expect(q).toContain("https://github.com/example/site/actions/runs/10");
    expect(q).toContain("GitHub Actions");
    expect(q).toContain("live-install-test.yml");
    expect(q).toContain("run it by hand");
    expect(q).toContain("could not run cleanly");
    expect(q).toContain("server_status");
    expect((cards[0]!.context as { fault: { kind: string; key: string } }).fault).toEqual({ kind: "daily-install-stale", key: `daily-install-stale:${ctx.companyId}` });
    expect((await ladderOf(cards[0]!.id)).rung).toBe("ceo");

    // The next minute adds nothing while the card is open.
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);

    // Still stale: the closer leaves it open.
    await ctx.closer().check();
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(1);

    // A fresh green run finishes: the card closes by itself.
    await ctx.store(ctx.run("success", clock.toISOString(), { url: "https://github.com/example/site/actions/runs/11", runNumber: 11 }));
    await ctx.closer().check();
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(0);
    const closed = (await ctx.faultCards())[0]!.context as { withdrawn?: { note?: string } };
    expect(closed.withdrawn?.note).toContain("passed at");
    expect(closed.withdrawn?.note).toContain("actions/runs/11");
  });

  it("raises at once for a red newest run, naming the failed step and the run to open, and clears only on a fresh green run", async () => {
    const step = "Run the install commands from the live website, unchanged";
    await ctx.store(ctx.run("failure", clock.toISOString(), { url: "https://github.com/example/site/actions/runs/20", failedSteps: [{ job: "live install", step }] }));
    await ctx.built.ledger.pass();
    const [card] = await ctx.faultCards();
    expect(card).toBeDefined();
    expect(card!.question).toContain("failing");
    expect(card!.question).toContain("live install → Run the install commands from the live website, unchanged");
    expect(card!.question).toContain("https://github.com/example/site/actions/runs/20");
    // Red is still red: the closer leaves it open.
    await ctx.closer().check();
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(1);
    // A green run clears it even before the 36-hour limit.
    await ctx.store(ctx.run("success", clock.toISOString(), { url: "https://github.com/example/site/actions/runs/21" }));
    await ctx.closer().check();
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(0);
  });

  it("an answered fault is not raised again every minute while still stale; a fresh run ends the stretch and a later stale spell raises a new one", async () => {
    await ctx.store(ctx.run("success", clock.toISOString()));
    ctx.advance(37);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
    await ctx.answer((await ctx.faultCards())[0]!.id);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
    // Fresh again: the stretch is over.
    await ctx.store(ctx.run("success", clock.toISOString()));
    await ctx.built.ledger.pass();
    // Stale again later: a second fault.
    ctx.advance(37);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(2);
  });

  it("counts 36 hours from when the workflow was first seen when no run ever tested the website, with its own words and no last run link", async () => {
    // A project without the workflow seen stays quiet, however long the ledger runs.
    ctx.advance(37);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);

    // The watcher saw the workflow (for example a gate-only run): start the 36 hours now.
    await ctx.store(null, clock.toISOString());
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(35);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(2);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    const q = cards[0]!.question;
    expect(q).toContain("Site");
    expect(q).toContain("has not tested the website");
    expect(q).toContain("over 36");
    expect(q).toContain('"Daily install test"');
    expect(q).toContain("reached the install step");
    expect(q).toContain("first seen at");
    expect(q).toContain("GitHub Actions");
    expect(q).toContain("live-install-test.yml");
    expect(q).toContain("run it by hand");
    expect(q).toContain("could not run cleanly");
    expect(q).toContain("server_status");
    expect(q).not.toContain("Last run:");
    expect((await ladderOf(cards[0]!.id)).rung).toBe("ceo");

    // The closer must leave the never-tested card open while the workflow has been seen and no run tested it.
    await ctx.closer().check();
    let open = (await ctx.faultCards()).filter((c) => c.status === "open");
    expect(open).toHaveLength(1);
    expect(open[0]!.id).toBe(cards[0]!.id);

    // A day later it is still the same open card, not withdrawn and re-raised.
    ctx.advance(24);
    await ctx.built.ledger.pass();
    await ctx.closer().check();
    open = (await ctx.faultCards()).filter((c) => c.status === "open");
    expect(open).toHaveLength(1);
    expect(open[0]!.id).toBe(cards[0]!.id);
    expect(await ctx.faultCards()).toHaveLength(1);

    // A fresh green run closes it.
    await ctx.store(ctx.run("success", clock.toISOString()));
    await ctx.closer().check();
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(0);
  });

  it("rewords an open red card when the test then stops running, without raising a second card", async () => {
    await ctx.store(ctx.run("failure", clock.toISOString(), { url: "https://github.com/example/site/actions/runs/30" }));
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
    expect((await ctx.faultCards())[0]!.question).toContain("is failing");

    // 37 hours with no new tested run: the same open card now says the test has stopped.
    ctx.advance(37);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.status).toBe("open");
    expect(cards[0]!.question).toContain("has not tested the website");
    expect(cards[0]!.question).toContain("over 36");
    expect(cards[0]!.question).not.toContain("is failing");
    expect(cards[0]!.question).toContain("https://github.com/example/site/actions/runs/30");

    // The next minute adds nothing once the card says stopped.
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);

    await ctx.store(ctx.run("success", clock.toISOString()));
    await ctx.closer().check();
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(0);
  });

  it("raises a new stopped-test card after a red card was answered and no run tested the website for 37 hours", async () => {
    await ctx.store(ctx.run("failure", clock.toISOString(), { url: "https://github.com/example/site/actions/runs/40" }));
    await ctx.built.ledger.pass();
    const [red] = await ctx.faultCards();
    expect(red).toBeDefined();
    await ctx.answer(red!.id);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);

    ctx.advance(37);
    await ctx.built.ledger.pass();
    const open = (await ctx.faultCards()).filter((c) => c.status === "open");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toContain("has not tested the website");
    expect(open[0]!.question).toContain("over 36");
    expect(open[0]!.question).toContain("https://github.com/example/site/actions/runs/40");
    expect(await ctx.faultCards()).toHaveLength(2);
  });
});
