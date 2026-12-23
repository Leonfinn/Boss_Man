// BOS-4470: the go-live re-test of the same-files holds. Tickets held on a shared file name alone (the rule before the
// trial merge) are tried again once the project's runner can try a merge: the clean ones are released, the real clashes
// stay held naming one ticket and one file, and a link someone chose is never touched. At most 10 releases per pass, and
// the pass's place survives a restart. Runs the real app's scheduler for the holds and the release.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, branchClashes, settings, ticketDependencies, ticketMessages, tickets } from "../src/db/schema.js";
import { lineEvent } from "../src/services/merge-line.js";
import { OVERLAP_TRIAL_UNAVAILABLE_KIND } from "../src/services/overlap-hold.js";
import { RETEST_KEY_PREFIX, RETEST_RELEASES_PER_PASS, RETEST_TESTS_PER_PASS, retestOverlapHolds } from "../src/services/overlap-retest.js";
import { clashOnSharedFiles, fakeTrialRunner } from "./helpers/trial-runner.js";

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST", url: string, payload: object) => built.app.inject({ method, url, headers: { cookie }, payload });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const other = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Other" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  // Holds are made under the old rule (every shared file "clashes"); each test then says what the trial finds now.
  const trial = await fakeTrialRunner(db, co.company.id, clashOnSharedFiles(db), built.runners as never);
  return { ...built, db, close, co, dev, other, project, trial };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

const FILES = ["apps/server/src/app.ts", "apps/server/src/services/sweeps.ts"];
const mk = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) =>
  (await ctx.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title, assigneeAgentId: ctx.dev.id, systemState: "review", diffFiles: FILES, ...over }).returning())[0]!;
const approve = (id: string) => lineEvent(ctx.db, { id, companyId: ctx.co.company.id }, { event: "approved", by: "Reviewer" });
const row = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
const deps = (blocked: string) => ctx.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, blocked));
const notes = async (id: string) => (await ctx.db.select().from(ticketMessages).where(and(eq(ticketMessages.ticketId, id), eq(ticketMessages.author, "system")))).map((m) => m.text);
const ref = (n: number | null) => `APP-${n}`;
const pass = () => retestOverlapHolds(ctx.db, { trial: ctx.trial, release: (id) => ctx.scheduler.releaseIfUnblocked(id) });
const passTelling = (told: string[]) => retestOverlapHolds(ctx.db, { trial: ctx.trial, release: (id) => ctx.scheduler.releaseIfUnblocked(id), tellCeo: async (_c, note) => told.push(note) });
/** Held: in Review with the mark and a link the hold made. */
const isHeld = async (id: string) => !!(await row(id)).reviewHeldAt && (await deps(id)).length > 0;

/** An approved ticket A and `n` finished tickets held behind it on the old file-name rule. */
async function heldBehindOne(n: number) {
  const a = await mk("Approved work", { assigneeAgentId: ctx.other.id });
  await approve(a.id);
  const held: string[] = [];
  for (let i = 0; i < n; i++) {
    const b = await mk(`Held ${i}`);
    await ctx.scheduler.onTicketReview(b.id, null);
    held.push(b.id);
  }
  for (const id of held) expect(await isHeld(id)).toBe(true);
  return { a, held };
}

describe("go-live re-test of today's same-files holds (BOS-4470)", () => {
  it("a held ticket with no real clash is released, with one note naming the ticket it no longer waits on", async () => {
    const { a, held } = await heldBehindOne(1);
    ctx.trial.setRule(() => []);

    const tally = await pass();

    expect(tally).toMatchObject({ projects: 1, tested: 1, released: 1, stillHeld: 0 });
    const b = await row(held[0]!);
    expect(b.reviewHeldAt).toBeNull();
    expect(await deps(b.id)).toEqual([]);
    const lifted = (await notes(b.id)).filter((n) => n.startsWith("No longer held before review: a trial merge found no real clash"));
    expect(lifted).toHaveLength(1);
    expect(lifted[0]).toContain(ref(a.number));
  });

  it("a real clash stays held, its state note names one ticket and one file, and a clash record is written", async () => {
    const { a, held } = await heldBehindOne(1);
    ctx.trial.setRule(() => ["apps/server/src/services/sweeps.ts"]);

    const tally = await pass();

    expect(tally).toMatchObject({ released: 0, stillHeld: 1 });
    expect(await isHeld(held[0]!)).toBe(true);
    expect((await row(held[0]!)).stateNote).toBe(`Held: clashes with ${ref(a.number)} in apps/server/src/services/sweeps.ts. It stays in Review; its reviews open after ${ref(a.number)} merges.`);
    const clashes = await ctx.db.select().from(branchClashes).where(eq(branchClashes.ticketId, held[0]!));
    // One open row for the pair: the hold's first trial wrote it, and a repeat test that finds a clash again changes nothing.
    expect(clashes.map((c) => [c.otherTicketId, c.clearedAt])).toEqual([[a.id, null]]);
  });

  it("a held ticket that also waits on a link someone chose is left alone", async () => {
    const { held } = await heldBehindOne(1);
    const chosen = await mk("Something else", { systemState: "in_progress", diffFiles: ["docs/x.md"] });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: held[0]!, blockerTicketId: chosen.id, until: "merged" });
    ctx.trial.setRule(() => []);

    await pass();

    expect((await deps(held[0]!)).map((d) => d.blockerTicketId)).toContain(chosen.id);
    expect((await row(held[0]!)).reviewHeldAt).not.toBeNull();
    expect(ctx.trial.calls.filter((c) => c.held === held[0]).length).toBe(1); // only the original hold's trial, none from the re-test
  });

  it(`releases at most ${RETEST_RELEASES_PER_PASS} per pass, oldest hold first, and carries on after a restart without releasing anything twice`, async () => {
    const { held } = await heldBehindOne(RETEST_RELEASES_PER_PASS + 2);
    // Oldest hold first: give each a distinct hold time in creation order.
    for (const [i, id] of held.entries()) await ctx.db.update(tickets).set({ reviewHeldAt: new Date(Date.now() - (held.length - i) * 60_000) }).where(eq(tickets.id, id));
    ctx.trial.setRule(() => []);

    const first = await pass();
    expect(first.released).toBe(RETEST_RELEASES_PER_PASS);
    const stillHeld = [];
    for (const id of held) if ((await row(id)).reviewHeldAt) stillHeld.push(id);
    expect(stillHeld).toEqual(held.slice(RETEST_RELEASES_PER_PASS));
    const [state] = await ctx.db.select().from(settings).where(eq(settings.key, RETEST_KEY_PREFIX + ctx.project.id));
    expect((state!.value as { done: boolean }).done).toBe(false);

    // The restart: a new app on the same database; nothing of the pass is held in memory.
    await ctx.app.close();
    const rebuilt = await buildApp({ db: ctx.db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
    const trial = await fakeTrialRunner(ctx.db, ctx.co.company.id, () => [], rebuilt.runners as never);
    ctx = { ...ctx, ...rebuilt, db: ctx.db, trial };

    const second = await pass();
    expect(second.released).toBe(2);
    for (const id of held) expect((await row(id)).reviewHeldAt).toBeNull();
    // Each ticket got exactly one "no longer held" note across both passes.
    for (const id of held) expect((await notes(id)).filter((n) => n.startsWith("No longer held before review: a trial merge")).length).toBe(1);
    const [done] = await ctx.db.select().from(settings).where(eq(settings.key, RETEST_KEY_PREFIX + ctx.project.id));
    expect((done!.value as { done: boolean }).done).toBe(true);
    // Done is done: a third pass tries nothing.
    expect((await pass()).tested).toBe(0);
  });

  it("a branch the runner couldn't read leaves the hold as it is and tries again next pass; after 3 passes the CEO is told once, with that cause", async () => {
    const { held } = await heldBehindOne(1);
    ctx.trial.setRule(() => "unreadable");
    const told: string[] = [];

    for (let i = 0; i < 4; i++) expect((await passTelling(told)).noAnswer).toBe(1);

    expect(await isHeld(held[0]!)).toBe(true);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("The runner answered, but couldn't read this ticket's branch or that of a ticket ahead");
    expect(told[0]).not.toContain("no answer from the runner");
  });

  it("one ticket ahead clean and one unreadable: still held, and no link is removed", async () => {
    const { a, held } = await heldBehindOne(1);
    const a2 = await mk("Second approved work", { assigneeAgentId: ctx.other.id });
    await approve(a2.id);
    await ctx.scheduler.onTicketReview(held[0]!, null);
    expect(await deps(held[0]!)).toHaveLength(2);
    ctx.trial.setRule((_b, ahead) => (ahead === a.id ? [] : "unreadable"));

    expect((await pass()).released).toBe(0);

    expect(await isHeld(held[0]!)).toBe(true);
    expect((await deps(held[0]!)).map((d) => d.blockerTicketId).sort()).toEqual([a.id, a2.id].sort());
  });

  it("an urgent held ticket with a real clash: the wait is turned round, and no note says there is no clash", async () => {
    const { a, held } = await heldBehindOne(1);
    const b = held[0]!;
    await ctx.db.update(tickets).set({ urgent: true }).where(eq(tickets.id, b));
    ctx.trial.setRule(() => ["apps/server/src/app.ts"]);

    expect(await pass()).toMatchObject({ released: 1, stillHeld: 0 });

    expect((await row(b)).reviewHeldAt).toBeNull();
    expect(await deps(b)).toEqual([]);
    // The clash still has an order: the approved ticket now waits for the urgent one.
    expect((await deps(a.id)).map((d) => [d.blockerTicketId, d.until])).toEqual([[b, "merged"]]);
    const lifted = (await notes(b)).filter((n) => n.startsWith("No longer held before review"));
    expect(lifted).toHaveLength(1);
    expect(lifted[0]).toContain(`a trial merge found a real clash with ${ref(a.number)}, but this ticket is urgent`);
  });

  it("a database error lifts nothing and says nothing to the ticket; the CEO is told it was Boss Man's own step, and the next good pass releases it", async () => {
    const { held } = await heldBehindOne(1);
    ctx.trial.setRule(() => []);
    const before = await notes(held[0]!);
    const told: string[] = [];
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await ctx.db.execute(sql.raw("create function no_unlink() returns trigger language plpgsql as $$ begin raise exception 'disk full'; end $$"));
    await ctx.db.execute(sql.raw("create trigger no_unlink before delete on ticket_dependencies for each row execute function no_unlink()"));
    try {
      for (let i = 0; i < 3; i++) expect(await passTelling(told)).toMatchObject({ released: 0, noAnswer: 1 });
      expect(warned.mock.calls.some((c) => String(c[0]).includes("[overlap-hold]"))).toBe(true);
    } finally {
      await ctx.db.execute(sql.raw("drop trigger no_unlink on ticket_dependencies"));
      warned.mockRestore();
    }
    expect(await isHeld(held[0]!)).toBe(true);
    expect(await notes(held[0]!)).toEqual(before);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("Boss Man's own step failed on the server");

    expect((await passTelling(told)).released).toBe(1);
  });

  it("a held ticket with no recorded files is still tried against the ticket it waits on, and a real clash keeps it held", async () => {
    const { a, held } = await heldBehindOne(1);
    await ctx.db.update(tickets).set({ diffFiles: [] }).where(eq(tickets.id, held[0]!));
    ctx.trial.setRule(() => ["apps/server/src/app.ts"]);

    expect(await pass()).toMatchObject({ released: 0, stillHeld: 1 });

    expect(ctx.trial.calls.at(-1)).toMatchObject({ held: held[0], ahead: [a.id] });
    expect(await isHeld(held[0]!)).toBe(true);
  });

  it("a pass sends batches of 5 and asks for one fetch", async () => {
    await heldBehindOne(7);
    ctx.trial.setRule(() => []);
    ctx.trial.requests.length = 0;

    expect((await pass()).released).toBe(7);

    expect(ctx.trial.requests.map((r) => [r.held.length, r.fetch])).toEqual([[5, true], [2, false]]);
  });

  it("a runner that refuses ends the pass at its first request, writes no row on the tickets, and the CEO is told the real cause once", async () => {
    const { held } = await heldBehindOne(7);
    ctx.trial.requests.length = 0;
    ctx.trial.setGate(async () => {
      throw new Error("refused");
    });
    const told: string[] = [];

    for (let i = 0; i < 4; i++) await passTelling(told);

    expect(ctx.trial.requests).toHaveLength(4); // one a pass
    for (const id of held) expect(await isHeld(id)).toBe(true);
    expect(await ctx.db.select().from(activity).where(eq(activity.kind, OVERLAP_TRIAL_UNAVAILABLE_KIND))).toEqual([]);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("got no answer from the runner on 3 passes in a row");

    // It answers again: the holds are tried after all.
    ctx.trial.setGate(null);
    ctx.trial.setRule(() => []);
    expect((await pass()).released).toBe(7);
  });

  it("a runner that never answers: the pass waits no longer than its budget, and the next one goes on with other tickets", async () => {
    const { held } = await heldBehindOne(7);
    ctx.trial.requests.length = 0;
    ctx.trial.setGate(() => new Promise(() => undefined));
    const budgetMs = 200;
    const short = () => retestOverlapHolds(ctx.db, { trial: ctx.trial, release: (id) => ctx.scheduler.releaseIfUnblocked(id), budgetMs });

    await short();
    await short();

    expect(ctx.trial.requests).toHaveLength(2);
    // The request itself is cut to what is left of the budget: far under the 30 s a single request may take, and the sweep's 20 s.
    for (const r of ctx.trial.requests) expect(r.timeoutMs! > 0 && r.timeoutMs! <= budgetMs).toBe(true);
    // The first pass asked about five tickets; the second starts with the two it never got to.
    expect(new Set(ctx.trial.requests.flatMap((r) => r.held))).toEqual(new Set(held));
    for (const id of held) expect(await isHeld(id)).toBe(true);
  });

  it(`tries at most ${RETEST_TESTS_PER_PASS} tickets a pass, and the next pass goes on where it stopped`, async () => {
    const { held } = await heldBehindOne(RETEST_TESTS_PER_PASS + 2);
    for (const [i, id] of held.entries()) await ctx.db.update(tickets).set({ reviewHeldAt: new Date(Date.now() - (held.length - i) * 60_000) }).where(eq(tickets.id, id));
    // Nothing settles, so only the saved place can get the second pass to the last two.
    ctx.trial.setRule(() => "unreadable");
    ctx.trial.calls.length = 0;

    await pass();
    expect(ctx.trial.calls.map((c) => c.held)).toEqual(held.slice(0, RETEST_TESTS_PER_PASS));
    ctx.trial.calls.length = 0;
    await pass();
    expect(ctx.trial.calls.slice(0, 2).map((c) => c.held)).toEqual(held.slice(RETEST_TESTS_PER_PASS));
    expect(ctx.trial.calls).toHaveLength(RETEST_TESTS_PER_PASS);
  });

  it("two sweeps over a slow runner: the second doesn't start the re-test again, so nothing is tried or noted twice and the cap holds", async () => {
    const { held } = await heldBehindOne(RETEST_RELEASES_PER_PASS + 2);
    ctx.trial.setRule(() => []);
    ctx.trial.calls.length = 0;
    ctx.trial.requests.length = 0;
    let asked!: () => void;
    const reached = new Promise<void>((r) => (asked = r));
    let answer!: () => void;
    const answered = new Promise<void>((r) => (answer = r));
    ctx.trial.setGate(() => (asked(), answered));

    const first = ctx.sweeps.run();
    await reached;
    const second = await ctx.sweeps.run();
    expect(second.failedSteps).toContain("overlap re-test");
    expect(ctx.trial.requests).toHaveLength(1);
    answer();
    expect((await first).failedSteps).not.toContain("overlap re-test");

    const released: string[] = [];
    for (const id of held) if (!(await row(id)).reviewHeldAt) released.push(id);
    expect(released).toHaveLength(RETEST_RELEASES_PER_PASS);
    const tried = ctx.trial.calls.map((c) => c.held).filter((id) => held.includes(id));
    expect(tried).toHaveLength(new Set(tried).size);
    for (const id of released) expect((await notes(id)).filter((n) => n.startsWith("No longer held before review: a trial merge"))).toHaveLength(1);
  });

  it("a runner without the trial merge: the re-test does nothing yet", async () => {
    const { held } = await heldBehindOne(1);
    const noTrial = { ...ctx.trial, can: () => false };
    const tally = await retestOverlapHolds(ctx.db, { trial: noTrial, release: (id) => ctx.scheduler.releaseIfUnblocked(id) });
    expect(tally.projects).toBe(0);
    expect(await isHeld(held[0]!)).toBe(true);
  });
});
