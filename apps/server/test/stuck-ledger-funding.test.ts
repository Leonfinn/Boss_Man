// DR-085 (BOS-3392): the daily funding-figure check. For each Claude subscription account, the tokens of the runs it served
// on the last complete UTC day against whether its own stored quota reading moved that day. Booked use with a flat reading,
// or a rising reading with almost nothing booked, raises one CEO fault per account; the next day that agrees clears it.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { agents, decisions, detectorTallies, fundingReadbacks, fundingSources, quotaSamples, runs } from "../src/db/schema.js";
import type { Ladder } from "../src/services/alert-ladder.js";
import { alertClearing } from "../src/services/alert-clearing.js";
import { BOOKED_FLOOR_TOKENS, QUIET_TOKENS, compareFigures, lastCompleteDay, readingMoves, type FigureSample } from "../src/services/stuck-ledger-funding.js";

type Db = Awaited<ReturnType<typeof openPglite>>["db"];
let ctx: Awaited<ReturnType<typeof setup>>;
let clock: Date;

async function setup() {
  clock = new Date("2026-12-01T14:00:00Z");
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
  const cookie = await signedInOwner(db);
  const req = (method: "POST", url: string, payload: unknown) => built.app.inject({ method, url, headers: { cookie }, payload: payload as object });
  const companyId = ((await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } }).company.id;
  const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
  const account = async (name: string) => (await db.insert(fundingSources).values({ name, kind: "subscription", provider: "anthropic" }).returning())[0]!;
  const at = (iso: string) => new Date(`${iso}Z`);
  /** A run the account served (its own stored account) that started at `iso`, with this many tokens. */
  const run = (sourceId: string, iso: string, tokens: number) => db.insert(runs).values({ companyId, agentId: ceo!.id, fundingSourceId: sourceId, startedAt: at(iso), endedAt: at(iso), outcome: "done", inputTokens: tokens - 1000, outputTokens: 1000 });
  const sample = (sourceId: string, iso: string, utilization: number, window = "five_hour", resetsIso = "2026-12-01T03:00:00") =>
    db.insert(quotaSamples).values({ fundingSourceId: sourceId, window, utilization, resetsAt: at(resetsIso), observedAt: at(iso) });
  const faultCards = () => db.select().from(decisions).where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`));
  const closer = () => alertClearing(db, { isConnected: () => false, hasRoom: async () => true, now: () => clock });
  return { db, close: async () => (await built.app.close(), await close()), built, companyId, account, run, sample, faultCards, closer };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.close();
});

const s = (window: string, utilization: number, observed: string, resets: string | null = "2026-11-30T20:00:00Z"): FigureSample => ({ window, utilization, observedAt: new Date(observed), resetsAt: resets ? new Date(resets) : null });
const DAY = lastCompleteDay(new Date("2026-12-01T14:00:00Z"));

describe("the comparison (pure)", () => {
  it("the last complete day is yesterday in UTC", () => {
    expect(DAY.label).toBe("2026-11-30");
    expect(DAY.start.toISOString()).toBe("2026-11-30T00:00:00.000Z");
    expect(DAY.end.toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });

  it("booked use above the floor with a flat reading is a mismatch", () => {
    const v = compareFigures(BOOKED_FLOOR_TOKENS, [s("five_hour", 0.2, "2026-11-30T09:00:00Z"), s("five_hour", 0.2, "2026-11-30T18:00:00Z")], DAY.start, DAY.end);
    expect(v).toMatchObject({ verdict: "booked-flat", readings: 1 });
  });

  it("booked use with no reading stored at all is a mismatch too", () => {
    expect(compareFigures(BOOKED_FLOOR_TOKENS, [], DAY.start, DAY.end)).toMatchObject({ verdict: "booked-flat", readings: 0 });
  });

  it("booked use and a moved reading agree, however little it moved", () => {
    const v = compareFigures(5_000_000, [s("seven_day", 0.31, "2026-11-30T09:00:00Z"), s("seven_day", 0.32, "2026-11-30T18:00:00Z")], DAY.start, DAY.end);
    expect(v.verdict).toBe("agree");
  });

  it("the first reading of the day is compared with the last one before it", () => {
    const v = compareFigures(5_000_000, [s("seven_day", 0.3, "2026-11-29T22:00:00Z"), s("seven_day", 0.32, "2026-11-30T09:00:00Z")], DAY.start, DAY.end);
    expect(v.verdict).toBe("agree");
  });

  it("use under the floor on a flat reading is not a mismatch: a rounded percentage may not move", () => {
    expect(compareFigures(BOOKED_FLOOR_TOKENS - 1, [s("five_hour", 0.2, "2026-11-30T09:00:00Z"), s("five_hour", 0.2, "2026-11-30T18:00:00Z")], DAY.start, DAY.end).verdict).toBe("agree");
  });

  it("use under the floor, or none, with no reading at all is unread, never agree", () => {
    expect(compareFigures(BOOKED_FLOOR_TOKENS - 1, [], DAY.start, DAY.end)).toEqual({ verdict: "unread", tokens: BOOKED_FLOOR_TOKENS - 1, readings: 0 });
    // One reading with nothing before it can't be compared either.
    expect(compareFigures(0, [s("five_hour", 0.2, "2026-11-30T09:00:00Z")], DAY.start, DAY.end).verdict).toBe("unread");
  });

  it("a rising reading with nothing booked is a mismatch and says which window and by how much", () => {
    const v = compareFigures(0, [s("seven_day", 0.4, "2026-11-30T09:00:00Z"), s("seven_day", 0.43, "2026-11-30T18:00:00Z")], DAY.start, DAY.end);
    expect(v).toMatchObject({ verdict: "reading-moved", rose: [{ window: "seven_day", from: 0.4, to: 0.43 }] });
  });

  it("a flat reading with nothing booked agrees", () => {
    expect(compareFigures(0, [s("five_hour", 0.1, "2026-11-30T09:00:00Z"), s("five_hour", 0.1, "2026-11-30T18:00:00Z")], DAY.start, DAY.end).verdict).toBe("agree");
  });

  it("a window that reset by itself is not a rise; one that starts above zero is", () => {
    const reset = [s("five_hour", 0.9, "2026-11-30T09:00:00Z", "2026-11-30T10:00:00Z"), s("five_hour", 0, "2026-11-30T11:00:00Z", "2026-11-30T15:00:00Z")];
    expect(compareFigures(0, reset, DAY.start, DAY.end).verdict).toBe("agree");
    const used = [s("five_hour", 0.9, "2026-11-30T09:00:00Z", "2026-11-30T10:00:00Z"), s("five_hour", 0.05, "2026-11-30T11:00:00Z", "2026-11-30T15:00:00Z")];
    expect(compareFigures(0, used, DAY.start, DAY.end)).toMatchObject({ verdict: "reading-moved", rose: [{ window: "five_hour", from: 0, to: 0.05 }] });
  });

  it("the row Boss Man writes itself on a weekly-limit stop is not the provider's reading", () => {
    const stop: FigureSample = { window: "seven_day", utilization: 1, status: "rejected", observedAt: new Date("2026-11-30T18:00:00Z"), resetsAt: new Date("2026-11-30T19:00:00Z") };
    const m = readingMoves([s("seven_day", 0.9, "2026-11-30T09:00:00Z", "2026-12-02T00:00:00Z"), stop], DAY.start, DAY.end);
    expect(m.moved).toBe(false);
    expect(compareFigures(QUIET_TOKENS - 1, [s("seven_day", 0.9, "2026-11-30T09:00:00Z", "2026-12-02T00:00:00Z"), stop], DAY.start, DAY.end).verdict).toBe("unread"); // counted, the row would be "reading-moved"
  });
});

describe("the daily check (BOS-3392)", () => {
  it("booked use on a flat reading raises one CEO fault naming the account; another pass the same day adds nothing", async () => {
    const a = await ctx.account("Claude Max");
    await ctx.run(a.id, "2026-11-30T10:00:00", 2_500_000);
    await ctx.sample(a.id, "2026-11-30T09:00:00", 0.2);
    await ctx.sample(a.id, "2026-11-30T18:00:00", 0.2);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain('"Claude Max"');
    expect(cards[0]!.question).toContain("2.5 million tokens");
    expect(cards[0]!.question).toContain("2026-11-30");
    expect((await ctx.built.ledger.pass()).raised).toBe(0);
    expect((await ctx.faultCards()).length).toBe(1);
    expect(((cards[0]!.context as { ladder: Ladder; fault: { key: string; kind: string } }).fault)).toEqual({ kind: "funding-figure-mismatch", key: `funding-figure-mismatch:${a.id}` });
    expect(((cards[0]!.context as { ladder: Ladder }).ladder).rung).toBe("ceo");
  });

  it("a rising reading with nothing booked raises a fault that says the owner's own use moves it too", async () => {
    const a = await ctx.account("Claude Max 2");
    await ctx.sample(a.id, "2026-11-30T09:00:00", 0.4, "seven_day", "2026-12-04T00:00:00");
    await ctx.sample(a.id, "2026-11-30T18:00:00", 0.45, "seven_day", "2026-12-04T00:00:00");
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("seven day 40% to 45%");
    expect(cards[0]!.question).toContain("Claude app");
    // The owner's Funding card keeps the figures and the outside-use caveat; what to do is on the CEO's card only.
    const [kept] = await ctx.db.select().from(fundingReadbacks).where(eq(fundingReadbacks.fundingSourceId, a.id));
    expect(kept!.words).toContain("seven day 40% to 45%");
    expect(kept!.words).not.toMatch(/check first|booked to another account/i);
    expect(cards[0]!.question).toContain(kept!.words);
    expect(cards[0]!.question).toContain("Check first whether that was the owner's own use");
  });

  it("a day with no quota reading is kept as not compared, and leaves an open card alone (BOS-3545)", async () => {
    const a = await ctx.account("Claude Max");
    await ctx.run(a.id, "2026-11-30T10:00:00", 2_500_000);
    await ctx.built.ledger.pass();
    const [first] = await ctx.db.select().from(fundingReadbacks).where(eq(fundingReadbacks.fundingSourceId, a.id));
    expect(first).toMatchObject({ verdict: "gap" });
    expect(first!.words).not.toContain("say what you found");
    expect((await ctx.faultCards())[0]!.question).toContain("say what you found");

    clock = new Date("2026-12-02T14:00:00Z");
    await ctx.built.ledger.pass();
    const [next] = await ctx.db.select().from(fundingReadbacks).where(and(eq(fundingReadbacks.fundingSourceId, a.id), eq(fundingReadbacks.day, "2026-12-01")));
    expect(next).toMatchObject({ verdict: "unread", words: "Not compared for 2026-12-01 (UTC): there was no quota reading to compare with (Boss Man booked no use)." });
    expect(await ctx.closer().check()).toBe(0);
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(1);
  });

  it("a Google plan is compared on its own allowance reading, and its card names Google, not Claude (BOS-3545)", async () => {
    const [g] = await ctx.db.insert(fundingSources).values({ name: "Google AI plan", kind: "subscription", provider: "google" }).returning();
    await ctx.run(g!.id, "2026-11-30T10:00:00", 2_500_000);
    await ctx.sample(g!.id, "2026-11-30T09:00:00", 0.2, "gemini.five_hour");
    await ctx.sample(g!.id, "2026-11-30T18:00:00", 0.2, "gemini.five_hour");
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain('Google plan "Google AI plan"');
    expect(cards[0]!.question).not.toContain("Claude");
  });

  it("use that the reading followed raises nothing; a run on another account is not counted against this one", async () => {
    const a = await ctx.account("Claude Max");
    const b = await ctx.account("Claude Max 2");
    await ctx.run(a.id, "2026-11-30T10:00:00", 3_000_000);
    await ctx.sample(a.id, "2026-11-30T09:00:00", 0.2);
    await ctx.sample(a.id, "2026-11-30T18:00:00", 0.26);
    // b served nothing and its reading is flat.
    await ctx.sample(b.id, "2026-11-30T09:00:00", 0.1);
    await ctx.sample(b.id, "2026-11-30T18:00:00", 0.1);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });

  it("an account that is not a Claude subscription is never compared", async () => {
    const [k] = await ctx.db.insert(fundingSources).values({ name: "API key", kind: "api_payg", provider: "anthropic" }).returning();
    await ctx.run(k!.id, "2026-11-30T10:00:00", 5_000_000);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });

  it("does not run before 01:00 UTC, and runs once the hour comes", async () => {
    const a = await ctx.account("Claude Max");
    await ctx.run(a.id, "2026-11-30T10:00:00", 2_000_000);
    await ctx.sample(a.id, "2026-11-30T09:00:00", 0.2);
    await ctx.sample(a.id, "2026-11-30T18:00:00", 0.2);
    clock = new Date("2026-12-01T00:30:00Z");
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    expect(await ctx.db.select().from(detectorTallies).where(eq(detectorTallies.kind, "funding-figure-mismatch"))).toHaveLength(0);
    clock = new Date("2026-12-01T01:05:00Z");
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
    const [t] = await ctx.db.select().from(detectorTallies).where(eq(detectorTallies.kind, "funding-figure-mismatch"));
    expect(t).toMatchObject({ checked: 1, found: 1, raised: 1 });
  });

  it("the card clears when the next complete day agrees, and not before", async () => {
    const a = await ctx.account("Claude Max");
    await ctx.run(a.id, "2026-11-30T10:00:00", 2_500_000);
    await ctx.sample(a.id, "2026-11-30T09:00:00", 0.2);
    await ctx.sample(a.id, "2026-11-30T18:00:00", 0.2);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
    // The same day is still wrong: the closer leaves the card open.
    expect(await ctx.closer().check()).toBe(0);
    // The next day the reading moves with the use.
    clock = new Date("2026-12-02T14:00:00Z");
    await ctx.run(a.id, "2026-12-01T10:00:00", 2_000_000);
    await ctx.sample(a.id, "2026-12-01T09:00:00", 0.25);
    await ctx.sample(a.id, "2026-12-01T18:00:00", 0.31);
    expect(await ctx.closer().check()).toBe(1);
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(0);
  });

  it("a second day still wrong folds into the open card and wakes nobody again", async () => {
    const a = await ctx.account("Claude Max");
    await ctx.run(a.id, "2026-11-30T10:00:00", 2_500_000);
    await ctx.sample(a.id, "2026-11-30T09:00:00", 0.2);
    await ctx.sample(a.id, "2026-11-30T18:00:00", 0.2);
    await ctx.built.ledger.pass();
    clock = new Date("2026-12-02T14:00:00Z");
    await ctx.run(a.id, "2026-12-01T10:00:00", 2_000_000);
    await ctx.sample(a.id, "2026-12-01T09:00:00", 0.2);
    await ctx.sample(a.id, "2026-12-01T18:00:00", 0.2);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(((cards[0]!.context as { items?: unknown[] }).items ?? []).length).toBeGreaterThan(1);
  });

  it("BOS-4232: a Day 2 fold into an open card succeeds at the 20-an-hour cap without tripping fault-cap, counting as raised, or retrying", async () => {
    const capCards = () =>
      ctx.db.select().from(decisions).where(and(eq(decisions.companyId, ctx.companyId), sql`${decisions.dedupeKey} like 'fault-cap:%'`));
    const a = await ctx.account("Claude Max");
    await ctx.run(a.id, "2026-11-30T10:00:00", 2_500_000);
    await ctx.sample(a.id, "2026-11-30T09:00:00", 0.2);
    await ctx.sample(a.id, "2026-11-30T18:00:00", 0.2);
    await ctx.built.ledger.pass();

    // Day 2: 20 other faults have already filled the hourly cap, and the open funding mismatch persists.
    clock = new Date("2026-12-02T14:00:00Z");
    for (let i = 0; i < 20; i++) {
      await ctx.db.insert(decisions).values({
        companyId: ctx.companyId,
        kind: "question",
        question: `Other fault ${i}`,
        options: ["Got it"],
        recommendedOption: "Got it",
        tier: "ceo",
        context: { decisionsKind: "alert:fault", fault: { kind: "blocker-done-not-moved", key: `other-${i}` }, ladder: { rung: "ceo", since: clock.toISOString(), ticketId: null, about: [], hops: [] } },
        createdAt: clock,
      });
    }
    await ctx.run(a.id, "2026-12-01T10:00:00", 2_000_000);
    await ctx.sample(a.id, "2026-12-01T09:00:00", 0.2);
    await ctx.sample(a.id, "2026-12-01T18:00:00", 0.2);

    const p = await ctx.built.ledger.pass();
    expect(p.raised).toBe(0);
    expect(await capCards()).toHaveLength(0);
    const fundingCard = (await ctx.faultCards()).find((c) => (c.context as { fault?: { key?: string } }).fault?.key === `funding-figure-mismatch:${a.id}`);
    expect((fundingCard!.context as { items: unknown[] }).items).toHaveLength(2);
    const [day2Tally] = await ctx.db
      .select()
      .from(detectorTallies)
      .where(and(eq(detectorTallies.kind, "funding-figure-mismatch"), eq(detectorTallies.day, "2026-12-02")));
    expect(day2Tally).toMatchObject({ checked: 1, found: 1, raised: 0 });

    // A minute later: the tally row was written, so it does not retry or fold again.
    clock = new Date("2026-12-02T14:01:00Z");
    await ctx.built.ledger.pass();
    expect(await capCards()).toHaveLength(0);
    const afterRetry = (await ctx.faultCards()).find((c) => (c.context as { fault?: { key?: string } }).fault?.key === `funding-figure-mismatch:${a.id}`);
    expect((afterRetry!.context as { items: unknown[] }).items).toHaveLength(2);
  });

  it("BOS-4232: at the 20-an-hour cap, a new mismatch is skipped while an already-open account still folds and records the tally", async () => {
    const b = await ctx.account("Claude Max New");
    const a = await ctx.account("Claude Max Open");
    await ctx.run(a.id, "2026-11-30T10:00:00", 2_500_000);
    await ctx.sample(a.id, "2026-11-30T09:00:00", 0.2);
    await ctx.sample(a.id, "2026-11-30T18:00:00", 0.2);
    await ctx.built.ledger.pass();

    clock = new Date("2026-12-02T14:00:00Z");
    for (let i = 0; i < 20; i++) {
      await ctx.db.insert(decisions).values({
        companyId: ctx.companyId,
        kind: "question",
        question: `Other fault ${i}`,
        options: ["Got it"],
        recommendedOption: "Got it",
        tier: "ceo",
        context: { decisionsKind: "alert:fault", fault: { kind: "blocker-done-not-moved", key: `other-${i}` }, ladder: { rung: "ceo", since: clock.toISOString(), ticketId: null, about: [], hops: [] } },
        createdAt: clock,
      });
    }
    // Both accounts mismatch on Day 2: b is brand new (capped), a already has an open card (must still fold).
    await ctx.run(b.id, "2026-12-01T10:00:00", 2_000_000);
    await ctx.sample(b.id, "2026-12-01T09:00:00", 0.1);
    await ctx.sample(b.id, "2026-12-01T18:00:00", 0.1);
    await ctx.run(a.id, "2026-12-01T10:00:00", 2_000_000);
    await ctx.sample(a.id, "2026-12-01T09:00:00", 0.2);
    await ctx.sample(a.id, "2026-12-01T18:00:00", 0.2);

    const p = await ctx.built.ledger.pass();
    expect(p.raised).toBe(0);
    const cards = await ctx.faultCards();
    expect(cards.find((c) => (c.context as { fault?: { key?: string } }).fault?.key === `funding-figure-mismatch:${b.id}`)).toBeUndefined();
    const cardA = cards.find((c) => (c.context as { fault?: { key?: string } }).fault?.key === `funding-figure-mismatch:${a.id}`);
    expect((cardA!.context as { items: unknown[] }).items).toHaveLength(2);
    const [day2Tally] = await ctx.db
      .select()
      .from(detectorTallies)
      .where(and(eq(detectorTallies.kind, "funding-figure-mismatch"), eq(detectorTallies.day, "2026-12-02")));
    expect(day2Tally).toMatchObject({ checked: 2, found: 2, raised: 0 });
  });
});
