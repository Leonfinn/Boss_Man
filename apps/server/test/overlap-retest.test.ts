// BOS-4470: the go-live re-test of the same-files holds. Tickets held on a shared file name alone (the rule before the
// trial merge) are tried again once the project's runner can try a merge: the clean ones are released, the real clashes
// stay held naming one ticket and one file, and a link someone chose is never touched. At most 10 releases per pass, and
// the pass's place survives a restart. Runs the real app's scheduler for the holds and the release.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { branchClashes, settings, ticketDependencies, ticketMessages, tickets } from "../src/db/schema.js";
import { lineEvent } from "../src/services/merge-line.js";
import { RETEST_KEY_PREFIX, RETEST_RELEASES_PER_PASS, retestOverlapHolds } from "../src/services/overlap-retest.js";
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

  it("no answer from the runner leaves the hold as it is and tries again next pass; after 3 passes the CEO is told once", async () => {
    const { held } = await heldBehindOne(1);
    ctx.trial.setRule(() => "unreadable");
    const told: string[] = [];
    const run = () => retestOverlapHolds(ctx.db, { trial: ctx.trial, release: (id) => ctx.scheduler.releaseIfUnblocked(id), tellCeo: async (_c, note) => told.push(note) });

    for (let i = 0; i < 4; i++) expect((await run()).noAnswer).toBe(1);

    expect(await isHeld(held[0]!)).toBe(true);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("got no answer from the runner");
  });

  it("a runner without the trial merge: the re-test does nothing yet", async () => {
    const { held } = await heldBehindOne(1);
    const noTrial = { ...ctx.trial, can: () => false };
    const tally = await retestOverlapHolds(ctx.db, { trial: noTrial, release: (id) => ctx.scheduler.releaseIfUnblocked(id) });
    expect(tally.projects).toBe(0);
    expect(await isHeld(held[0]!)).toBe(true);
  });
});
