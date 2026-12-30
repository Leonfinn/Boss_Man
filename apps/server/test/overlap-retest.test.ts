// BOS-4470: the go-live re-test of the same-files holds. Tickets held on a shared file name alone (the rule before the
// trial merge) are tried again once the project's runner can try a merge: the clean ones are released, the real clashes
// stay held naming one ticket and one file, and a link someone chose is never touched. At most 10 releases per pass, and
// the pass's place survives a restart. Runs the real app's scheduler for the holds and the release.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, branchClashes, checkJobs, decisions, settings, ticketDependencies, ticketMessages, tickets } from "../src/db/schema.js";
import { lineEvent } from "../src/services/merge-line.js";
import { OVERLAP_HOLD_KIND, OVERLAP_TRIAL_UNAVAILABLE_KIND, settleHeldBeforeReview } from "../src/services/overlap-hold.js";
import { RETEST_KEY_PREFIX, RETEST_RELEASES_PER_PASS, RETEST_TESTS_PER_PASS, retestOverlapHolds, type RetestDeps } from "../src/services/overlap-retest.js";
import { returnHeldToReview } from "../src/services/overlap-return.js";
import { TRIAL_STEP_BUDGET_MS } from "../src/services/trial-clash.js";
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
  // Every shared file clashes until a test says what the trial finds.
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
/** One pass on a clock that stands still, so how fast this machine is never ends it early; a test of the time moves its own clock. */
const pass = (over: Partial<RetestDeps> = {}) => retestOverlapHolds(ctx.db, { trial: ctx.trial, release: (id) => ctx.scheduler.releaseIfUnblocked(id), clock: () => 0, ...over });
const passTelling = (told: string[]) => pass({ tellCeo: async (_c, note) => told.push(note) });
const isDone = async () => ((await ctx.db.select().from(settings).where(eq(settings.key, RETEST_KEY_PREFIX + ctx.project.id)))[0]?.value as { done: boolean } | undefined)?.done;
const FROZEN = ["setTimeout", "clearTimeout", "Date"] as const;
const tick = () => new Promise((r) => setImmediate(r));
/** Held: in Review with the mark and a link the hold made. */
const isHeld = async (id: string) => !!(await row(id)).reviewHeldAt && (await deps(id)).length > 0;

/** An approved ticket A and `n` finished tickets held behind it the way the old file-name rule left them, oldest hold first. */
async function heldBehindOne(n: number) {
  const a = await mk("Approved work", { assigneeAgentId: ctx.other.id });
  await approve(a.id);
  const now = Date.now();
  const rows = await ctx.db
    .insert(tickets)
    .values(Array.from({ length: n }, (_, i) => ({ companyId: ctx.co.company.id, projectId: ctx.project.id, title: `Held ${i}`, assigneeAgentId: ctx.dev.id, systemState: "review" as const, diffFiles: FILES, reviewHeldAt: new Date(now - (n - i) * 60_000) })))
    .returning({ id: tickets.id });
  const held = rows.map((r) => r.id);
  await oldHold(held, a.id);
  return { a, held };
}
/** What a hold under the old rule wrote: its record (files only, no trial) and a waits-on link with no maker recorded. */
async function oldHold(ids: string[], blocker: string) {
  await ctx.db.insert(activity).values(ids.map((id) => ({ companyId: ctx.co.company.id, ticketId: id, kind: OVERLAP_HOLD_KIND, summary: "Held before review", detail: { blockerIds: [blocker], files: FILES }, at: new Date(Date.now() - 3_600_000) })));
  await ctx.db.insert(ticketDependencies).values(ids.map((id) => ({ blockedTicketId: id, blockerTicketId: blocker, until: "merged" as const })));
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
    expect(ctx.trial.calls.filter((c) => c.held === held[0])).toEqual([]); // not even tried
  });

  it("a hold still parked in Blocked behind a second link keeps the re-test open: it is tried and released once it reaches Review", async () => {
    const { a } = await heldBehindOne(1);
    const chosen = await mk("Something else", { systemState: "in_progress", diffFiles: ["docs/x.md"] });
    const parked = await mk("Parked", { systemState: "blocked" });
    await oldHold([parked.id], a.id);
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: parked.id, blockerTicketId: chosen.id, until: "merged" });
    ctx.trial.setRule(() => []);
    const settle = () => settleHeldBeforeReview(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id));

    await settle();
    expect((await pass()).released).toBe(1);
    expect((await row(parked.id)).systemState).toBe("blocked");
    expect(await isDone()).toBe(false);

    // Days later the second link clears.
    await ctx.db.update(tickets).set({ systemState: "done", mergeCommit: "abc1234", mergedAt: new Date() }).where(eq(tickets.id, chosen.id));
    expect((await settle()).moved).toBe(1);
    expect((await pass()).released).toBe(1);
    expect((await row(parked.id)).reviewHeldAt).toBeNull();
    expect(await isDone()).toBe(true);
  });

  it("a ticket the re-test puts back in review says no real clash was found, not that the other ticket has merged", async () => {
    const { a, held } = await heldBehindOne(1);
    const b = held[0]!;
    await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: b, kind: "pre_review", scope: "quick", commit: "1111111aaaaaaa", tree: "t", state: "passed" });
    ctx.trial.setRule(() => []);

    await pass({ release: (id) => returnHeldToReview(ctx.db, id, { head: async () => "1111111aaaaaaa", cleanWithMain: async () => true, settle: async () => undefined }) });

    expect((await row(b)).stateNote).toBe(`Back in review by itself: a trial merge found no real clash with ${ref(a.number)}, and this branch (1111111a) is unchanged since its passing quick check and merges cleanly with main.`);
    const said = (await notes(b)).join("\n");
    expect(said).toContain(`A trial merge found no real clash with ${ref(a.number)}. Your branch is unchanged`);
    expect(said).not.toContain("has merged");
  });

  it(`releases at most ${RETEST_RELEASES_PER_PASS} per pass, oldest hold first, and carries on after a restart without releasing anything twice`, async () => {
    const { held } = await heldBehindOne(RETEST_RELEASES_PER_PASS + 2);
    ctx.trial.setRule(() => []);

    const first = await pass();
    expect(first.released).toBe(RETEST_RELEASES_PER_PASS);
    const stillHeld = [];
    for (const id of held) if ((await row(id)).reviewHeldAt) stillHeld.push(id);
    expect(stillHeld).toEqual(held.slice(RETEST_RELEASES_PER_PASS));
    expect(await isDone()).toBe(false);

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
    expect(await isDone()).toBe(true);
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

  it("an urgent held ticket while the ticket ahead is in its merge check: lifted, no link either way, and the note says who lands first (BOS-4657)", async () => {
    const { a, held } = await heldBehindOne(1);
    const b = held[0]!;
    await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: a.id, kind: "merge", scope: "full", commit: "c-running", tree: "t-running", state: "running" });
    await ctx.db.update(tickets).set({ urgent: true }).where(eq(tickets.id, b));
    ctx.trial.setRule(() => ["apps/server/src/app.ts"]);

    expect(await pass()).toMatchObject({ released: 1, stillHeld: 0 });

    expect((await row(b)).reviewHeldAt).toBeNull();
    expect(await deps(b)).toEqual([]);
    expect(await deps(a.id)).toEqual([]);
    const lifted = (await notes(b)).filter((n) => n.startsWith("No longer held before review"));
    expect(lifted).toHaveLength(1);
    expect(lifted[0]).toContain(`${ref(a.number)} still lands first, because its merge check is already under way`);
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
    // Each request uses up the time it was given, on the test's own clock, and is then rejected as the runners service does.
    let t = 0;
    ctx.trial.setGate(async (n) => {
      t += ctx.trial.requests[n - 1]!.timeoutMs!;
      throw new Error("The runner didn't answer in time.");
    });

    await pass({ clock: () => t });
    await pass({ clock: () => t });

    // The request is cut to the pass's budget: under the 30 s a single request may take, and the sweep's 20 s.
    expect(ctx.trial.requests.map((r) => r.timeoutMs)).toEqual([TRIAL_STEP_BUDGET_MS, TRIAL_STEP_BUDGET_MS]);
    // The first pass asked about five tickets; the second starts with the two it never got to.
    expect(new Set(ctx.trial.requests.flatMap((r) => r.held))).toEqual(new Set(held));
    for (const id of held) expect(await isHeld(id)).toBe(true);
  });

  it(`tries at most ${RETEST_TESTS_PER_PASS} tickets a pass, and the next pass goes on where it stopped`, async () => {
    const { held } = await heldBehindOne(RETEST_TESTS_PER_PASS + 2);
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

    // Time stands still: the second sweep may take as long as it likes without the first one's request running out.
    vi.useFakeTimers({ toFake: [...FROZEN] });
    try {
      const first = ctx.sweeps.run();
      await reached;
      const second = await ctx.sweeps.run();
      expect(second.failedSteps).toContain("overlap re-test");
      expect(ctx.trial.requests).toHaveLength(1);
      answer();
      expect((await first).failedSteps).not.toContain("overlap re-test");
    } finally {
      vi.useRealTimers();
    }

    const released: string[] = [];
    for (const id of held) if (!(await row(id)).reviewHeldAt) released.push(id);
    expect(released).toHaveLength(RETEST_RELEASES_PER_PASS);
    const tried = ctx.trial.calls.map((c) => c.held).filter((id) => held.includes(id));
    expect(tried).toHaveLength(new Set(tried).size);
    for (const id of released) expect((await notes(id)).filter((n) => n.startsWith("No longer held before review: a trial merge"))).toHaveLength(1);
  });

  it("more slow releases than a sweep has time for: no step fails or raises a card, each release starts once, and all of them finish", async () => {
    const { held } = await heldBehindOne(6);
    ctx.trial.setRule(() => []);
    const started: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const release = ctx.scheduler.releaseIfUnblocked.bind(ctx.scheduler);
    const spy = vi.spyOn(ctx.scheduler, "releaseIfUnblocked").mockImplementation(async (id: string) => {
      started.push(id);
      await gate;
      return release(id);
    });
    const failed: string[] = [];
    vi.useFakeTimers({ toFake: [...FROZEN] });
    try {
      for (let i = 1; i <= held.length; i++) {
        const sweep = ctx.sweeps.run();
        while (started.length < i) await tick();
        // The release uses up all the time the step waits; the sweep's own limit (20 s) is not reached.
        await vi.advanceTimersByTimeAsync(TRIAL_STEP_BUDGET_MS);
        failed.push(...(await sweep).failedSteps);
        expect(started).toHaveLength(i);
      }
      // All of them still run: a further sweep starts none again and waits for none.
      failed.push(...(await ctx.sweeps.run()).failedSteps);
    } finally {
      vi.useRealTimers();
    }
    expect(failed.filter((s) => ["overlap re-test", "held before review", "release left overlap holds"].includes(s))).toEqual([]);
    expect((await ctx.db.select().from(decisions)).filter((d) => d.question.includes("safety step"))).toEqual([]);

    open();
    await vi.waitFor(async () => {
      for (const id of held) expect((await row(id)).reviewHeldAt).toBeNull();
    }, { timeout: 20_000 });
    expect([...started].sort()).toEqual([...held].sort());
    spy.mockRestore();
  });

  it("a runner without the trial merge: the re-test does nothing yet", async () => {
    const { held } = await heldBehindOne(1);
    const noTrial = { ...ctx.trial, can: () => false };
    const tally = await retestOverlapHolds(ctx.db, { trial: noTrial, release: (id) => ctx.scheduler.releaseIfUnblocked(id) });
    expect(tally.projects).toBe(0);
    expect(await isHeld(held[0]!)).toBe(true);
  });
});
