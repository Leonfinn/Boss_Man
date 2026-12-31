// BOS-4573: a release that began while a ticket was held behind A must not undo a newer hold behind B. On main it waited on the
// runner's trial merge, then cleared whatever "held before review" mark it found, said "has merged" and dropped the ticket to
// Ready; the next pass held it again, and so on every minute. Real app and scheduler; the runner's answers are fakes that the
// tests hold open, so each order of events is made on purpose and nothing waits on a clock.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, inArray } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, branchClashes, checkJobs, reviewRequests, ticketDependencies, ticketMessages, tickets, wakes } from "../src/db/schema.js";
import { lineEvent } from "../src/services/merge-line.js";
import { heldBeforeReviewBy, OVERLAP_HOLD_KIND, releaseLeftOverlapHolds, settleHeldBeforeReview } from "../src/services/overlap-hold.js";
import { OVERLAP_DECLINED_KIND, OVERLAP_RETURN_KIND, returnHeldToReview } from "../src/services/overlap-return.js";
import { sweepService } from "../src/services/sweeps.js";
import { moveTicket } from "../src/services/ticket-moves.js";
import { answerTrial, clashOnSharedFiles } from "./helpers/trial-runner.js";

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST" | "PATCH", url: string, payload: object) => built.app.inject({ method, url, headers: { cookie }, payload });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const other = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Other" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example/app.git" });
  const reg = (await req("POST", `/api/companies/${co.company.id}/runner`, {})).json() as { runnerId: string };
  return { ...built, db, close, co, dev, other, project, runnerId: reg.runnerId };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

const HEAD = "1111111aaaaaaa";
const FILES = ["scripts/host-deployer.sh", "docs/09-deployer.md"];

/** A promise the test settles itself. */
function gate<T = void>() {
  let open!: (v: T) => void;
  const done = new Promise<T>((r) => (open = r));
  return { done, open };
}

/**
 * A connected runner that answers the head at once, says every shared file clashes with the ticket ahead (so a hold is made,
 * BOS-4470), and hands each trial merge with main to the test, which answers it when it chooses.
 */
function runner() {
  const tries: string[] = [];
  const waiting: Array<{ n: number; open: () => void }> = [];
  let rest: string | null = null;
  const reply = (requestId: string, status: string) => ctx.runners.resolveReply({ requestId, ok: true, data: { status, commit: "d".repeat(40), tree: "t".repeat(40), targetSha: "e".repeat(40) } });
  ctx.runners.connect(ctx.runnerId, (c) => {
    if (c.type === "workspace.diff") queueMicrotask(() => ctx.runners.resolveReply({ requestId: c.requestId, ok: true, data: { baseCommit: "a".repeat(40), head: HEAD, commits: [], files: [], diff: "", truncated: false } }));
    if (c.type === "workspace.trialMerge") void answerTrial(c, clashOnSharedFiles(ctx.db)).then((data) => ctx.runners.resolveReply({ requestId: c.requestId, ok: true, data }));
    if (c.type === "workspace.merge") {
      tries.push(c.requestId);
      for (const w of waiting) if (tries.length >= w.n) w.open();
      const status = rest;
      if (status) queueMicrotask(() => reply(c.requestId, status));
    }
    return true;
  }, ["trial-merge"]);
  return {
    tries,
    /** Resolves when the nth trial merge (1 is the first) has reached the runner. */
    asked: (n: number) => {
      const g = gate();
      if (tries.length >= n) g.open();
      else waiting.push({ n, open: () => g.open() });
      return g.done;
    },
    /** Answers the nth try, and every later one at once with the same answer, so an extra try is counted instead of hanging the test. */
    answer: (n: number, status = "prepared") => {
      rest = status;
      reply(tries[n - 1]!, status);
    },
  };
}

const mk = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) =>
  (await ctx.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title, assigneeAgentId: ctx.dev.id, systemState: "review", diffFiles: FILES, ...over }).returning())[0]!;
const blocker = async (title: string) => {
  const t = await mk(title, { assigneeAgentId: ctx.other.id });
  await lineEvent(ctx.db, { id: t.id, companyId: ctx.co.company.id }, { event: "approved", by: "Reviewer" });
  return t;
};
/** The merge is on main, with no merge signal sent (the test sends it when it wants one). */
const land = async (id: string) => {
  await ctx.db.update(tickets).set({ mergeCommit: "abc1234", mergedAt: new Date() }).where(eq(tickets.id, id));
  await lineEvent(ctx.db, { id, companyId: ctx.co.company.id }, { event: "merged", commit: "abc1234" });
};
const leave = async (id: string) => {
  await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, id));
  await lineEvent(ctx.db, { id, companyId: ctx.co.company.id }, { event: "left", to: "in_progress" });
};
const passed = (id: string) => ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: id, kind: "pre_review", scope: "quick", commit: HEAD, tree: id, state: "passed" });
const row = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
const messages = async (id: string) => (await ctx.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, id)).orderBy(asc(ticketMessages.createdAt))).map((m) => m.text);
const saysMerged = (texts: string[]) => texts.filter((t) => t.startsWith("The ticket it was held behind has merged"));
const reviews = (id: string) => ctx.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, id));
const wakesFor = (id: string) => ctx.db.select().from(wakes).where(eq(wakes.ticketId, id));
const kinds = async (id: string, kind: string) => ctx.db.select().from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, kind)));
const release = (id: string) => ctx.scheduler.releaseIfUnblocked(id);
/** The two sweep steps that release same-files holds, in the order the minute sweep runs them. */
const sweep = async () => {
  await releaseLeftOverlapHolds(ctx.db, release);
  await settleHeldBeforeReview(ctx.db, release);
};
const heldBy = async (id: string) => (await heldBeforeReviewBy(ctx.db, id)).map((b) => b.id);

/** A finished ticket held behind an approved A the real way, and A then merged with its release waiting on the trial merge. */
async function releaseWaiting() {
  const r = runner();
  const a = await blocker("Host reporting");
  const t = await mk("Image clean-up");
  await passed(t.id);
  await ctx.scheduler.onTicketReview(t.id, null);
  expect(await heldBy(t.id)).toEqual([a.id]);
  await land(a.id);
  const old = release(t.id);
  await r.asked(1);
  return { r, a, t, old };
}

/** The state a flap would change, to compare before and after. */
const seen = async (id: string) => ({ state: (await row(id)).systemState, mark: (await row(id)).reviewHeldAt, checking: (await row(id)).checkHoldAt, note: (await row(id)).stateNote, messages: await messages(id), reviews: (await reviews(id)).length, wakes: (await wakesFor(id)).length });

describe("BOS-4573: a late release leaves a newer hold alone", () => {
  it("held behind A, released, then held afresh behind B while the trial merge is out: over 5 sweeps it stays held behind B with no review, wake or message", async () => {
    const { r, t, old } = await releaseWaiting();
    // B is approved and its merge check still waits in the queue when the ticket is held again.
    const b = await blocker("Deployer log line");
    await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: b.id, kind: "merge", scope: "quick", commit: "2222222", tree: b.id, state: "queued" });
    await ctx.scheduler.onTicketReview(t.id, null);
    expect(await heldBy(t.id)).toEqual([b.id]);
    const before = await seen(t.id);
    expect(before.mark).not.toBeNull();

    r.answer(1);
    await old;
    for (let i = 0; i < 5; i++) await sweep();

    expect(await seen(t.id)).toEqual(before);
    expect(before).toMatchObject({ state: "review", checking: null, reviews: 0, wakes: 0 });
    expect(await heldBy(t.id)).toEqual([b.id]);
    // The refusal is on record once, with its cause, for whoever reads the next burst.
    expect((await kinds(t.id, OVERLAP_DECLINED_KIND)).map((k) => (k.detail as { why: string }).why)).toEqual(["held_again"]);
  });

  it("the old release's trial merge ends in a clash after the new hold: still held behind B, not sent to Ready", async () => {
    const { r, t, old } = await releaseWaiting();
    const b = await blocker("Deployer log line");
    await ctx.scheduler.onTicketReview(t.id, null);
    const before = await seen(t.id);
    r.answer(1, "conflicts");
    await old;
    await sweep();
    expect(await seen(t.id)).toEqual(before);
    expect(await heldBy(t.id)).toEqual([b.id]);
  });

  it("B merges while A's old release still waits: the old one changes nothing, and B's own release opens the reviews once with no author wake", async () => {
    const { r, t, old } = await releaseWaiting();
    const b = await blocker("Deployer log line");
    await ctx.scheduler.onTicketReview(t.id, null);
    await land(b.id);
    const fresh = release(t.id);
    r.answer(1);
    await old;
    expect(await fresh).toBe(true);
    await sweep();
    // The newer hold was tried against main itself, not on the older release's answer.
    expect(r.tries).toHaveLength(2);
    expect((await kinds(t.id, OVERLAP_DECLINED_KIND)).map((k) => (k.detail as { why: string }).why)).toEqual(["held_again"]);
    expect((await row(t.id)).systemState).toBe("review");
    expect((await row(t.id)).reviewHeldAt).toBeNull();
    expect((await wakesFor(t.id)).filter((w) => w.reason === "unblocked")).toEqual([]);
    expect(await kinds(t.id, OVERLAP_RETURN_KIND)).toHaveLength(1);
  });

  it("held afresh while the old release's try says its update needs a new number: the branch is not renumbered and nothing is posted", async () => {
    runner();
    const a = await blocker("Host reporting");
    const t = await mk("Image clean-up");
    await passed(t.id);
    await ctx.scheduler.onTicketReview(t.id, null);
    await land(a.id);
    let b: Awaited<ReturnType<typeof blocker>> | undefined;
    let before: Awaited<ReturnType<typeof seen>> | undefined;
    let renumbered = 0;
    const deps = {
      head: async () => HEAD,
      cleanWithMain: async () => {
        b = await blocker("Deployer log line");
        await ctx.scheduler.onTicketReview(t.id, null);
        before = await seen(t.id);
        return { clean: true, renumber: true } as const;
      },
      adoptMigrations: async () => {
        renumbered++;
        return [{ from: "0012", to: "0013" }];
      },
      settle: async () => undefined,
    };
    expect(await returnHeldToReview(ctx.db, t.id, deps)).toBe(false);
    expect(renumbered).toBe(0);
    expect(await seen(t.id)).toEqual(before);
    expect(await heldBy(t.id)).toEqual([b!.id]);
    expect((await kinds(t.id, OVERLAP_DECLINED_KIND)).map((k) => (k.detail as { why: string }).why)).toEqual(["held_again"]);
  });

  it("BOS-4466: the release to Ready, inside its transaction, does not queue behind another ticket's start", async () => {
    const held = await mk("Image clean-up", { reviewHeldAt: new Date() });
    const other = await mk("Another ticket", { systemState: "ready", assigneeAgentId: ctx.other.id });
    // The second read a move makes is its first one in the company's queue: by then the start holds its turn.
    const turnTaken = gate();
    let reads = 0;
    const watched = new Proxy(ctx.db, {
      get(db, prop) {
        if (prop === "select" && ++reads === 2) turnTaken.open();
        const value = Reflect.get(db, prop) as unknown;
        return typeof value === "function" ? value.bind(db) : value;
      },
    });
    const transaction = ctx.db.transaction.bind(ctx.db);
    let start: ReturnType<typeof moveTicket> | undefined;
    vi.spyOn(ctx.db, "transaction").mockImplementationOnce(async (...args) => {
      start = moveTicket(watched, other.id, "in_progress", { internal: true, overLimit: true });
      await turnTaken.done;
      return transaction(...args);
    });

    expect(await ctx.scheduler.releaseHeldReview(await row(held.id))).toBe(true);
    expect((await row(held.id)).systemState).toBe("ready");
    expect((await start!).ticket.systemState).toBe("in_progress");
  });

  it("a release that read the ticket while it was held but asks after another returned it does nothing", async () => {
    const { r, t, old } = await releaseWaiting();
    const stale = await row(t.id);
    r.answer(1);
    expect(await old).toBe(true);
    const before = await seen(t.id);
    expect(await ctx.scheduler.releaseHeldReview(stale)).toBe(false);
    expect(await seen(t.id)).toEqual(before);
    expect(before.state).toBe("review");
    expect((await wakesFor(t.id)).filter((w) => w.reason === "unblocked")).toEqual([]);
  });

  it("two overlapping releases that rightly decline move the ticket and wake its author once", async () => {
    const { r, t, old } = await releaseWaiting();
    const second = release(t.id);
    r.answer(1, "conflicts");
    await Promise.all([old, second]);
    expect((await row(t.id)).systemState).toBe("ready");
    expect((await wakesFor(t.id)).filter((w) => w.reason === "unblocked")).toHaveLength(1);
  });
});

describe("BOS-4573: the hold is released once when its blocker is gone", () => {
  /** Held behind B only, with a runner that says every branch merges cleanly. */
  async function heldBehindB() {
    const r = runner();
    const b = await blocker("Deployer log line");
    const t = await mk("Image clean-up");
    await passed(t.id);
    await ctx.scheduler.onTicketReview(t.id, null);
    expect(await heldBy(t.id)).toEqual([b.id]);
    return { r, b, t };
  }

  it("B merges: released exactly once, over the merge signal and 5 sweeps, and told that it merged", async () => {
    const { r, b, t } = await heldBehindB();
    await sweep();
    expect(r.tries).toHaveLength(0);
    await land(b.id);
    const signal = ctx.scheduler.onTicketMerged(b.id);
    await r.asked(1);
    r.answer(1);
    await signal;
    for (let i = 0; i < 5; i++) await sweep();
    expect(r.tries).toHaveLength(1);
    expect(await kinds(t.id, OVERLAP_RETURN_KIND)).toHaveLength(1);
    expect((await row(t.id)).systemState).toBe("review");
    expect((await row(t.id)).reviewHeldAt).toBeNull();
    expect(saysMerged(await messages(t.id))).toHaveLength(1);
  });

  it("B leaves the merge queue without merging: released exactly once over 5 sweeps, and nothing says it merged", async () => {
    const { r, b, t } = await heldBehindB();
    await leave(b.id);
    const first = sweep();
    await r.asked(1);
    r.answer(1);
    await first;
    for (let i = 0; i < 4; i++) await sweep();
    expect(r.tries).toHaveLength(1);
    expect(await kinds(t.id, OVERLAP_RETURN_KIND)).toHaveLength(1);
    expect((await row(t.id)).systemState).toBe("review");
    expect((await row(t.id)).reviewHeldAt).toBeNull();
    const texts = await messages(t.id);
    expect(saysMerged(texts)).toEqual([]);
    expect(texts.filter((x) => x.startsWith("It no longer waits on the ticket it was held behind"))).toHaveLength(1);
    expect((await row(t.id)).stateNote ?? "").not.toContain("has merged");
  });

  it("an earlier hold's blocker merged, but the one it is held behind now left without merging: nothing says it merged", async () => {
    const r = runner();
    const a = await blocker("Host reporting");
    const t = await mk("Image clean-up");
    await passed(t.id);
    await ctx.scheduler.onTicketReview(t.id, null);
    await land(a.id);
    // The first hold ended a while ago (its mark went when it ended) and its link and rows are still there.
    await ctx.db.update(tickets).set({ reviewHeldAt: null }).where(eq(tickets.id, t.id));
    await ctx.db.update(activity).set({ at: new Date(Date.now() - 3_600_000) }).where(and(eq(activity.ticketId, t.id), eq(activity.kind, OVERLAP_HOLD_KIND)));
    const b = await blocker("Deployer log line");
    await ctx.scheduler.onTicketReview(t.id, null);
    expect(await heldBy(t.id)).toEqual([b.id]);
    await leave(b.id);
    const swept = sweep();
    await r.asked(1);
    r.answer(1);
    await swept;
    expect((await row(t.id)).reviewHeldAt).toBeNull();
    expect(saysMerged(await messages(t.id))).toEqual([]);
  });

  it("B has a merge commit but is still in review with its merge marked as running (BOS-3864): released once and not held behind it again", async () => {
    const { r, b, t } = await heldBehindB();
    // The merge commit is stored, but the merge queue's last word on B is still that its merge attempt is running.
    await ctx.db.update(tickets).set({ mergeCommit: "abc1234" }).where(eq(tickets.id, b.id));
    await lineEvent(ctx.db, { id: b.id, companyId: ctx.co.company.id }, { event: "attempt", by: "Reviewer" });
    const first = sweep();
    await r.asked(1);
    r.answer(1);
    await first;
    // The reviews open the usual way (the passed check settles, or the hand-in runs again): B is not ahead any more.
    await ctx.scheduler.onTicketReview(t.id, null);
    for (let i = 0; i < 4; i++) await sweep();
    expect(r.tries).toHaveLength(1);
    expect((await row(t.id)).reviewHeldAt).toBeNull();
    expect((await row(t.id)).systemState).toBe("review");
    expect(await kinds(t.id, OVERLAP_HOLD_KIND)).toHaveLength(1);
    expect((await messages(t.id)).filter((x) => x.startsWith("Held before review"))).toHaveLength(1);
  });
});

describe("BOS-4573: a hold is written in one step", () => {
  it("when part of the hold can't be written, none of it is: no link, mark or note is left behind", async () => {
    runner();
    const b = await blocker("Deployer log line");
    const t = await mk("Image clean-up");
    // The last write of the hold fails, as a lost database connection would.
    await ctx.db.execute(`create function refuse_hold_row() returns trigger as $$ begin if new.kind = '${OVERLAP_HOLD_KIND}' then raise exception 'refused by the test'; end if; return new; end $$ language plpgsql`);
    await ctx.db.execute(`create trigger refuse_hold_row before insert on activity for each row execute function refuse_hold_row()`);
    try {
      await ctx.scheduler.onTicketReview(t.id, null);
    } finally {
      // The next test may be given this same database.
      await ctx.db.execute(`drop function refuse_hold_row() cascade`);
    }
    expect(await ctx.db.select().from(ticketDependencies).where(and(eq(ticketDependencies.blockedTicketId, t.id), inArray(ticketDependencies.blockerTicketId, [b.id])))).toEqual([]);
    expect((await messages(t.id)).filter((x) => x.startsWith("Held before review"))).toEqual([]);
    expect((await row(t.id)).reviewHeldAt).toBeNull();
    // The runner did find a clash, so a hold was tried and failed; it wasn't skipped.
    expect(await ctx.db.select().from(branchClashes).where(eq(branchClashes.ticketId, t.id))).toHaveLength(1);
    // As before, a hold that can't be made opens the reviews.
    expect((await reviews(t.id)).length).toBeGreaterThan(0);
  });
});

describe("BOS-4573: a hold step still running is not started again", () => {
  const build = (releaseUnblocked: (id: string) => Promise<unknown>) =>
    sweepService(ctx.db, { wake: async () => ({}), isConnected: () => true, endRun: async () => ({}), endUnconfirmedCancels: async () => ({}), alert: async () => null, releaseUnblocked } as unknown as Parameters<typeof sweepService>[1]);

  for (const c of [
    { step: "held before review", end: land },
    { step: "release left overlap holds", end: leave },
  ]) {
    it(`"${c.step}": the next sweep passes over it and says so`, async () => {
      runner();
      const b = await blocker("Deployer log line");
      const t = await mk("Image clean-up");
      await ctx.scheduler.onTicketReview(t.id, null);
      expect(await heldBy(t.id)).toEqual([b.id]);
      const other = await blocker("Host reporting");
      await c.end(b.id);
      const finish = gate<unknown>();
      const started = gate();
      const again = gate();
      let starts = 0;
      const sweeps = build(async (id) => {
        if (id !== t.id) return false;
        starts++;
        if (starts === 1) started.open();
        else again.open();
        await finish.done;
        return true;
      });
      const first = sweeps.run(async () => ({ raised: 0 }));
      await started.done;
      if (c.step === "release left overlap holds") {
        // The step took the first link away before it waited; a second blocker gone the same way gives the next pass work to start.
        await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerTicketId: other.id, until: "merged" });
        await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: t.id, kind: OVERLAP_HOLD_KIND, summary: "held", detail: { blockerIds: [other.id], files: FILES } });
        await leave(other.id);
      }
      // The second pass either ends without starting the step again, or starts it alongside the first (the fault).
      const second = sweeps.run(async () => ({ raised: 0 }));
      const step = c.step;
      const outcome = await Promise.race([second.then((p) => p.failedSteps.includes(step)), again.done.then(() => "started again")]);
      finish.open(undefined);
      await Promise.all([first, second]);
      expect(outcome).toBe(true);
    });
  }
});

describe("BOS-4573: a release on its own names what really happened", () => {
  const deps = { head: async () => HEAD, cleanWithMain: async () => true, settle: async () => undefined };

  it("held in Blocked by an older server behind a ticket closed without a merge: back in review, and nothing says it merged", async () => {
    const a = await mk("Host reporting", { assigneeAgentId: null, systemState: "done" });
    const t = await mk("Image clean-up", { systemState: "blocked" });
    await passed(t.id);
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerTicketId: a.id, until: "merged" });
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: t.id, kind: OVERLAP_HOLD_KIND, summary: "held", detail: { blockerIds: [a.id], files: FILES } });
    expect(await returnHeldToReview(ctx.db, t.id, deps)).toBe(true);
    expect(saysMerged(await messages(t.id))).toEqual([]);
    expect((await row(t.id)).stateNote).not.toContain("has merged");
  });
});
