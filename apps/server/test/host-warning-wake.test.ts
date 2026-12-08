// BOS-3369: a host warning must start a CEO run on its own. On 2 Dec two live warnings (18:04 and 20:02, both the idle
// server colour stopped after an update's swap) started none: the card's shared "ceo reply" wake is held by an update
// hold once no other work runs. These tests drive the real app: the host-warning pass, the alert ladder and the scheduler.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq, like } from "drizzle-orm";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, runs, settings, wakes } from "../src/db/schema.js";
import { HOST_FACTS_KEY } from "../src/services/host-facts.js";
import { hostWarningAlertKey } from "../src/services/host-warnings.js";

const KEY = "check.container_status.notRunning";
let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  let clock = new Date("2026-12-02T18:00:00Z");
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const commands: Extract<RunnerCommand, { type: "run.start" }>[] = [];
  built.runners.connect(reg.runnerId, (c) => {
    if (c.type === "run.start") commands.push(c);
    return true;
  });
  await db.delete(wakes);
  /** One host report, written where hostFacts.sync() reads it (no host folder in tests). */
  const report = async (facts: Record<string, string>) => {
    const value = { hostName: "host-a", reportedAt: clock.toISOString(), facts: Object.fromEntries(Object.entries(facts).map(([k, v]) => [k, { value: v, source: "host", at: clock.toISOString() }])) };
    await db.insert(settings).values({ key: HOST_FACTS_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  };
  /** Two host reports a minute apart that show the warning: the second raises the CEO's card. */
  const lasting = async () => {
    await report({ [KEY]: "1" });
    await built.hostWarnings.check();
    advance(1);
    await report({ [KEY]: "1" });
    return built.hostWarnings.check();
  };
  const advance = (minutes: number) => (clock = new Date(clock.getTime() + minutes * 60_000));
  const ceoStarts = () => commands.filter((c) => c.agentId === ceo.id);
  const hostWakes = () => db.select().from(wakes).where(eq(wakes.reason, "host warning"));
  const card = async () => (await db.select().from(decisions).where(eq(decisions.dedupeKey, hostWarningAlertKey(KEY))))[0];
  return { ...built, db, close, company, ceo, commands, report, lasting, advance, ceoStarts, hostWakes, card };
}

describe("host warning: the CEO's run (BOS-3369)", () => {
  it("starts a CEO run while an update holds other work, where the plain reply wake stays held", async () => {
    const c = (ctx = await setup());
    // A wrap-up hold with nothing running: the state of both 2 Dec warnings, raised just after an update's swap.
    await c.db.insert(settings).values({ key: "maintenance", value: { kind: "wrapup", since: new Date("2026-12-02T17:59:00Z").toISOString(), forUpdate: "none" } });
    // Control: any other CEO card still sends the shared reply wake, which this hold keeps back.
    await c.alerts.raise({ companyId: c.company.id, kind: "owner", question: "Another card for the CEO", from: "ceo", dedupeKey: "control-card" });
    expect(await c.lasting()).toEqual([KEY]);
    const [w] = await c.hostWakes();
    expect(w).toMatchObject({ agentId: c.ceo.id, ticketId: null, status: "queued" });
    expect(w!.note).toContain(KEY);
    await c.scheduler.tick();
    expect(c.ceoStarts()).toHaveLength(1);
    expect((await c.hostWakes())[0]).toMatchObject({ status: "launched" });
    const [run] = await c.db.select().from(runs).where(eq(runs.agentId, c.ceo.id));
    expect(run).toMatchObject({ origin: "host warning", purpose: "reply" });
    expect(c.ceoStarts()[0]!.prompt).toContain("Settings → This host");
    const [held] = await c.db.select().from(wakes).where(and(eq(wakes.agentId, c.ceo.id), eq(wakes.reason, "ceo reply")));
    expect(held).toMatchObject({ status: "queued", runId: null });
  });

  it("wakes the CEO again when no run started 5 minutes after the card, and stops once one has", async () => {
    const c = (ctx = await setup());
    await c.lasting();
    // The wake is lost (dropped, as a held or folded one would be for the CEO's purposes): no run started.
    await c.db.update(wakes).set({ status: "dropped", statusReason: "test: lost" }).where(eq(wakes.reason, "host warning"));
    c.advance(4);
    await c.report({ [KEY]: "1" });
    await c.hostWarnings.check();
    expect((await c.hostWakes()).filter((w) => w.status === "queued")).toHaveLength(0); // not before 5 minutes
    c.advance(2);
    await c.report({ [KEY]: "1" });
    await c.hostWarnings.check();
    await c.hostWarnings.check(); // a second pass joins the waiting wake, not a second one
    const again = (await c.hostWakes()).filter((w) => w.status === "queued");
    expect(again).toHaveLength(1);
    expect(again[0]!.note).toContain((await c.card())!.id);
    await c.scheduler.tick();
    expect(c.ceoStarts()).toHaveLength(1);
    // The receipt: a host-warning run started after the card, so later passes wake nobody.
    c.advance(6);
    await c.report({ [KEY]: "1" });
    await c.hostWarnings.check();
    expect((await c.hostWakes()).filter((w) => w.status === "queued")).toHaveLength(0);
  });

  it("starts a run with the card while a CEO work run is already live, so the wake is never folded into it and lost (BOS-3370)", async () => {
    const c = (ctx = await setup());
    // A long CEO work run already under way when the warning is raised: the 2 Dec "busy CEO" shape (cause b).
    await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.ceo.id, startedAt: new Date("2026-12-02T17:58:00Z"), origin: "owner_chat" });
    await c.lasting();
    const [w] = await c.hostWakes();
    expect(w).toMatchObject({ agentId: c.ceo.id, status: "queued", runId: null });
    expect(w!.note).toContain((await c.card())!.id);
    // The dedicated host-warning wake keeps its own reply-lane slot, so a run on the card starts even while the work run
    // is open: the wake is never steered into the busy run and lost there.
    await c.scheduler.tick();
    expect(c.ceoStarts()).toHaveLength(1);
    const [started] = await c.db.select().from(runs).where(and(eq(runs.agentId, c.ceo.id), eq(runs.origin, "host warning")));
    expect(started).toMatchObject({ origin: "host warning", purpose: "reply" });
    expect(c.ceoStarts()[0]!.prompt).toContain("Settings → This host");
  });

  it("re-offers a held (deferred) host-warning wake and starts a run once the hold lets it go (BOS-3370)", async () => {
    const c = (ctx = await setup());
    await c.lasting();
    // The CEO's wake was held (deferred) by a hold that lifts a few minutes on.
    const [deferred] = await c.db.update(wakes).set({ status: "deferred", statusReason: "subscription cap", notBefore: new Date("2026-12-02T18:03:00Z") }).where(eq(wakes.reason, "host warning")).returning();
    expect(deferred).toMatchObject({ status: "deferred" });
    // Nothing started inside the hold: the card's wake is still waiting, so a re-wake joins it (still one wake).
    await c.scheduler.tick();
    expect(c.ceoStarts()).toHaveLength(0);
    c.advance(5);
    await c.report({ [KEY]: "1" });
    await c.hostWarnings.check();
    expect((await c.hostWakes()).filter((x) => x.status === "queued" || x.status === "deferred")).toHaveLength(1);
    // The hold lifts: the waiting wake starts a CEO run on the card.
    await c.scheduler.tick();
    expect(c.ceoStarts()).toHaveLength(1);
    expect((await c.db.select().from(runs).where(and(eq(runs.agentId, c.ceo.id), eq(runs.origin, "host warning"))))[0]).toMatchObject({ origin: "host warning" });
  });

  it("raises a new card when the same warning comes back after the CEO answered, and the panel does not show the old answer", async () => {
    const c = (ctx = await setup());
    await c.lasting();
    const first = (await c.card())!;
    await c.decisions.answer(first.id, "Got it", { note: "The idle colour after a swap: harmless." });
    expect((await c.hostWarnings.handling())[KEY]).toMatchObject({ state: "ceo_answered", answer: "Got it" });
    // While the warning still shows, the answered card stays the one: answering frees its key, yet the next reports raise
    // no second card (each would wake the CEO again).
    const hostCards = async () => (await c.db.select({ id: decisions.id }).from(decisions).where(like(decisions.question, `Settings → This host has shown "${KEY}"%`))).length;
    for (let i = 0; i < 2; i++) {
      c.advance(1);
      await c.report({ [KEY]: "1" });
      expect(await c.hostWarnings.check()).toEqual([]);
    }
    expect(await hostCards()).toBe(1);
    expect((await c.hostWarnings.handling())[KEY]).toMatchObject({ state: "ceo_answered" });
    c.advance(1);
    await c.report({}); // the warning goes away
    await c.hostWarnings.check();
    c.advance(60);
    await c.report({ [KEY]: "1" }); // and comes back after the next swap
    await c.hostWarnings.check();
    expect((await c.hostWarnings.handling())[KEY]).toMatchObject({ state: "watching" });
    c.advance(1);
    await c.report({ [KEY]: "1" });
    expect(await c.hostWarnings.check()).toEqual([KEY]);
    const second = (await c.card())!;
    expect(second.id).not.toBe(first.id);
    expect(second.status).toBe("open");
    expect((await c.hostWarnings.handling())[KEY]).toMatchObject({ state: "ceo_told", alertedAt: second.createdAt.toISOString() });
  });
});
