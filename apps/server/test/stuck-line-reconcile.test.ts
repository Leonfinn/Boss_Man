// BOS-3907: the merge and check line's start pass (stuck-line-reconcile.ts, BOS-3247 / DR-085) on its own. The real ledger
// runs this once per pass; here it is called directly with a fake LineApi/LineDeps and a fixed clock, so every assertion is
// about the start pass's own decisions, not about the ladder above it. No sleeps and no wall-clock limits: a clock is passed in.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { checkJobs, companies, expectations, projects, settings, tickets } from "../src/db/schema.js";
import { DEPLOY_WAIT_KEY } from "../src/services/deploy-wait-hold.js";
import { lineEvent } from "../src/services/merge-line.js";
import { lineReconcile, PAUSE_FLOOR_KEY, type LineApi, type LineDeps } from "../src/services/stuck-line-reconcile.js";

const MIN = 60_000;

type Db = Awaited<ReturnType<typeof openPglite>>["db"];
type StartCall = Parameters<LineApi["start"]>[0];
type FoundCall = { kind: Parameters<LineApi["found"]>[0]; f: Parameters<LineApi["found"]>[1] };

/**
 * The real ledger's `start` writes a deadline row (expectations, unique on company/kind/subject/start) and its `found` returns
 * the card it kept for the key. This fake does the same writes it takes to be read back by the pass's own "one open row"
 * check, so a second pass dedups exactly as production does; it also records each call so the test can assert on them.
 */
function fakeApi(db: Db) {
  const starts: StartCall[] = [];
  const found: FoundCall[] = [];
  let tallies = 0;
  const api: LineApi = {
    async start(e) {
      starts.push(e);
      await db
        .insert(expectations)
        .values({ companyId: e.companyId, kind: e.kind, subject: e.subject, subjectRef: e.ref, startedAt: e.startedAt, dueAt: e.dueAt ?? e.startedAt })
        .onConflictDoNothing();
    },
    async found(kind, f) {
      found.push({ kind, f });
      return { id: `card-${found.length}` };
    },
    async tally() {
      tallies++;
    },
    async waits() {
      return [];
    },
  };
  return { api, starts, found, tallies: () => tallies };
}

async function setup() {
  const { db, close } = await openPglite();
  const clock = new Date("2026-12-10T14:00:00Z");
  const [company] = await db.insert(companies).values({ name: "App Co" }).returning();
  const companyId = company!.id;
  const [project] = await db.insert(projects).values({ companyId, name: "Site" }).returning();
  const projectId = project!.id;
  let n = 0;
  const ticket = async (title: string) => {
    n++;
    const [t] = await db.insert(tickets).values({ companyId, projectId, title, number: n, systemState: "review" }).returning();
    return t!;
  };
  const job = async (ticketId: string, set: Partial<typeof checkJobs.$inferInsert> = {}) => {
    const queuedAt = set.queuedAt ?? clock;
    const [j] = await db
      .insert(checkJobs)
      .values({ companyId, projectId, ticketId, kind: "merge", scope: "full", commit: "a".repeat(40), tree: "b".repeat(40), state: "queued", queuedAt, enqueuedAt: queuedAt, ...set })
      .returning();
    return j!;
  };
  const seat = (t: { id: string }) => ({ companyId, projectId, ticketId: t.id });
  const at = (minutesAgo: number) => new Date(clock.getTime() - minutesAgo * MIN);
  return { db, close, clock, companyId, projectId, ticket, job, seat, at };
}

let ctx: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.close();
});

describe("seat-no-check", () => {
  it("starts one row per seated ticket with no merge check, and a second pass starts no duplicate", async () => {
    const a = await ctx.ticket("First change");
    const b = await ctx.ticket("Second change");
    const { api, starts } = fakeApi(ctx.db);
    const deps: LineDeps = { trainSeats: async () => [ctx.seat(a), ctx.seat(b)] };

    const first = await lineReconcile(ctx.db, ctx.clock, api, deps);
    expect(first.started).toBe(2);
    const seated = starts.filter((s) => s.kind === "seat-no-check");
    expect(seated.map((s) => s.subject).sort()).toEqual([a.id, b.id].sort());
    expect(seated[0]!.ref).toMatchObject({ projectId: ctx.projectId });

    const second = await lineReconcile(ctx.db, new Date(ctx.clock.getTime() + MIN), api, deps);
    expect(second.started).toBe(0);
    expect(starts.filter((s) => s.kind === "seat-no-check")).toHaveLength(2);
    // One open deadline per ticket, which is what the next pass reads to stand down.
    expect(await ctx.db.select().from(expectations).where(eq(expectations.kind, "seat-no-check"))).toHaveLength(2);
  });

  it("a queued merge check counts as a check, so no seat row starts for that ticket", async () => {
    const a = await ctx.ticket("Queued check");
    await ctx.job(a.id, { state: "queued", queuedAt: ctx.at(1) });
    const { api, starts } = fakeApi(ctx.db);
    const deps: LineDeps = { trainSeats: async () => [ctx.seat(a)] };

    await lineReconcile(ctx.db, ctx.clock, api, deps);
    expect(starts.filter((s) => s.kind === "seat-no-check")).toHaveLength(0);
    expect(await ctx.db.select().from(expectations).where(eq(expectations.kind, "seat-no-check"))).toHaveLength(0);
  });
});

describe("passed-not-landed", () => {
  it("stands down behind a running merge check, then starts from the pass once nothing is ahead", async () => {
    const a = await ctx.ticket("Passed seat");
    // The seat's own merge check passed five minutes ago, and that pass is its newest merge-line row (BOS-3674).
    await ctx.job(a.id, { state: "passed", queuedAt: ctx.at(20), startedAt: ctx.at(15), endedAt: ctx.at(5) });
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.companyId }, { event: "check_ended", check: "merge", way: "queue", passed: true }, ctx.at(5));
    // A merge check ahead of it is still running, so its wait has work in front of it to explain it.
    const front = await ctx.ticket("Front change");
    const frontJob = await ctx.job(front.id, { state: "running", queuedAt: ctx.at(4), startedAt: ctx.at(3) });

    const { api, starts } = fakeApi(ctx.db);
    const deps: LineDeps = { trainSeats: async () => [ctx.seat(a)] };
    await lineReconcile(ctx.db, ctx.clock, api, deps);
    expect(starts.filter((s) => s.kind === "passed-not-landed")).toHaveLength(0);
    expect(starts.filter((s) => s.kind === "seat-no-check")).toHaveLength(0);

    // The check ahead ends and nothing runs in the project: now the seat's own clock applies and its row starts from the pass.
    await ctx.db.update(checkJobs).set({ state: "passed", endedAt: ctx.clock }).where(eq(checkJobs.id, frontJob.id));
    await lineReconcile(ctx.db, ctx.clock, api, deps);
    const landed = starts.filter((s) => s.kind === "passed-not-landed");
    expect(landed).toHaveLength(1);
    expect(landed[0]!.subject).toBe(a.id);
    expect(landed[0]!.ref).toMatchObject({ ticketId: a.id, projectId: ctx.projectId });
  });
});

describe("no-landing", () => {
  it("starts the clock from the stored pause floor, so a pause's time is not counted", async () => {
    const a = await ctx.ticket("Waiting change");
    await ctx.job(a.id, { state: "queued", queuedAt: ctx.at(90) });
    await ctx.db.insert(settings).values({ key: PAUSE_FLOOR_KEY(ctx.projectId), value: { at: ctx.at(5).toISOString() } });

    const { api, starts } = fakeApi(ctx.db);
    await lineReconcile(ctx.db, ctx.clock, api, {});
    const landed = starts.filter((s) => s.kind === "no-landing");
    expect(landed).toHaveLength(1);
    expect(landed[0]!.startedAt.toISOString()).toBe(ctx.at(5).toISOString());
    expect(landed[0]!.ref).toMatchObject({ projectId: ctx.projectId, waiting: 1 });
  });

  it("while an update hold is on no row starts, and the clock resumes from the hold's last moment", async () => {
    const a = await ctx.ticket("Waiting change");
    await ctx.job(a.id, { state: "queued", queuedAt: ctx.at(90) });
    await ctx.db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: { phase: "waiting", approvedAt: ctx.clock.toISOString() } });

    const { api, starts } = fakeApi(ctx.db);
    await lineReconcile(ctx.db, ctx.clock, api, {});
    expect(starts.filter((s) => s.kind === "no-landing")).toHaveLength(0);
    const [floor] = await ctx.db.select().from(settings).where(eq(settings.key, PAUSE_FLOOR_KEY(ctx.projectId)));
    expect((floor!.value as { at: string }).at).toBe(ctx.clock.toISOString());

    // The hold lifts five minutes on: the wait before the hold is not counted, so the row starts from the pause's last moment.
    await ctx.db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
    await lineReconcile(ctx.db, new Date(ctx.clock.getTime() + 5 * MIN), api, {});
    const landed = starts.filter((s) => s.kind === "no-landing");
    expect(landed).toHaveLength(1);
    expect(landed[0]!.startedAt.toISOString()).toBe(ctx.clock.toISOString());
  });

  it("a red main is not counted: the pass moves the pause floor and starts no row", async () => {
    const a = await ctx.ticket("Waiting change");
    await ctx.job(a.id, { state: "queued", queuedAt: ctx.at(90) });
    await ctx.db.update(projects).set({ mainState: "red", mainStateSince: ctx.clock }).where(eq(projects.id, ctx.projectId));

    const { api, starts } = fakeApi(ctx.db);
    await lineReconcile(ctx.db, ctx.clock, api, {});
    expect(starts.filter((s) => s.kind === "no-landing")).toHaveLength(0);
    const [floor] = await ctx.db.select().from(settings).where(eq(settings.key, PAUSE_FLOOR_KEY(ctx.projectId)));
    expect((floor!.value as { at: string }).at).toBe(ctx.clock.toISOString());
  });
});

describe("queue-growing", () => {
  it("raises it when the queue is higher on 3 passes in a row and the oldest check has waited over 60 minutes", async () => {
    const { api, starts, found } = fakeApi(ctx.db);
    // The oldest queued check has waited 45 minutes at the first sample; 3 samples (15 minutes) later it is 60, and 70 at the last.
    const oldest = ctx.at(45);
    let first = true;
    let now = ctx.clock;
    let seq = 0;
    for (const add of [1, 0, 0, 1, 1, 1]) {
      for (let i = 0; i < add; i++) {
        const t = await ctx.ticket(`Queued ${seq++}`);
        await ctx.job(t.id, { kind: "pre_review", scope: "quick", state: "queued", queuedAt: first ? oldest : now });
        first = false;
      }
      await lineReconcile(ctx.db, now, api, {});
      now = new Date(now.getTime() + 5 * MIN);
    }

    const growing = found.filter((f) => f.kind === "queue-growing");
    expect(growing).toHaveLength(1);
    expect(String(growing[0]!.f.ref.words)).toMatch(/grown on 3 passes in a row/);
    expect(starts.filter((s) => s.kind === "queue-growing")).toHaveLength(0);
  });
});
