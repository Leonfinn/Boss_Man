// BOS-4743: a ticket held before review behind approved same-files work can be marked urgent (urgent flag or fixesLive)
// after the hold was made. overlapHold() only runs when review rounds open, so nothing re-checked the hold and the urgent
// fix stayed behind ordinary work. Now updateTicket (and the other writers of the marks) re-runs overlapHold with a fresh
// trial merge at the moment the mark is set: the ordinary ticket ahead waits for it instead (approvals kept), or one
// whose merge check is already running lands first, or both urgent keep their order, or a runner giving no answer leaves
// the hold for the sweep to try again.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, checkJobs, companies, projects, reviewRequests, runners, settings, ticketDependencies, ticketMessages, tickets } from "../src/db/schema.js";
import { lineEvent } from "../src/services/merge-line.js";
import { inMergeLine } from "../src/services/merge-line-conflicts.js";
import { heldPriorityTickets, OVERLAP_PRIORITY_HELD_KIND, OVERLAP_PRIORITY_PENDING_KIND } from "../src/services/overlap-hold.js";
import { RETEST_KEY_PREFIX } from "../src/services/overlap-retest.js";
import type { TrialRunners } from "../src/services/trial-clash.js";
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

const DEPLOYER = ["scripts/host-deployer.sh", "scripts/host-deployer.test.sh", "docs/09-deployer.md"];
const mk = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) =>
  (await ctx.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title, assigneeAgentId: ctx.dev.id, systemState: "review", ...over }).returning())[0]!;
/** A approved and in the merge line, as the review service records it. */
const approve = (id: string) => lineEvent(ctx.db, { id, companyId: ctx.co.company.id }, { event: "approved", by: "Reviewer" });
const row = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
const deps = (blocked: string) => ctx.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, blocked));
const reviews = (id: string) => ctx.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, id));
const notes = async (id: string) => (await ctx.db.select().from(ticketMessages).where(and(eq(ticketMessages.ticketId, id), eq(ticketMessages.author, "system"))).orderBy(asc(ticketMessages.createdAt))).map((m) => m.text);
const ref = (n: number | null) => `APP-${n}`; // "App Co" gets the prefix APP

/** Hold B behind approved, non-urgent A on a real clash, the way production does. */
async function holdBehind(a: { id: string }, b: { id: string }) {
  await approve(a.id);
  await ctx.scheduler.onTicketReview(b.id, null);
  expect((await row(b.id)).systemState).toBe("review");
  expect((await row(b.id)).reviewHeldAt).not.toBeNull();
  expect((await deps(b.id)).map((d) => [d.blockerTicketId, d.until])).toEqual([[a.id, "merged"]]);
  expect(await reviews(b.id)).toEqual([]);
}

/** Mark the project's one-time go-live hold re-test as done, so only the priority-hold sweep step acts here. */
const skipRetest = () => ctx.db.insert(settings).values({ key: RETEST_KEY_PREFIX + ctx.project.id, value: { done: true } });

describe("marking a held ticket urgent or as a live fix re-checks the hold at once (BOS-4743)", () => {
  for (const [label, patch] of [["urgent", { urgent: true }], ["fixesLive", { fixesLive: "server freezes as memory climbs" }]] as const) {
    it(`${label}: the hold lifts, the ordinary ticket ahead waits for B (approvals kept), and B's reviews open`, async () => {
      const a = await mk("Approved, not urgent", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
      const b = await mk("Held fix", { diffFiles: DEPLOYER });
      await holdBehind(a, b);

      await ctx.work.updateTicket(b.id, patch);

      // B is released: no hold mark, no link to A, and its reviews are open.
      expect((await row(b.id)).systemState).toBe("review");
      expect((await row(b.id)).reviewHeldAt).toBeNull();
      expect((await row(b.id)).stateNote).toContain("No longer held");
      expect(await deps(b.id)).toEqual([]);
      expect((await reviews(b.id)).length).toBeGreaterThan(0);
      expect((await notes(b.id)).at(-1)).toContain(`No longer held before review`);

      // A keeps its state and its approval in the merge line, and now waits for B until merged.
      expect((await row(a.id)).systemState).toBe("review");
      expect(await inMergeLine(ctx.db, a.id)).toMatchObject({ inLine: true });
      expect((await inMergeLine(ctx.db, a.id)).approvedAt).not.toBeNull();
      expect((await deps(a.id)).map((d) => [d.blockerTicketId, d.until])).toEqual([[b.id, "merged"]]);
      expect((await notes(a.id)).at(-1)).toContain(`Waits for urgent ${ref(b.number)} "Held fix" to land first`);
    });
  }

  for (const [label, aFlags, bPatch] of [
    ["A urgent, B urgent", { urgent: true }, { urgent: true }],
    ["A fixesLive, B fixesLive", { fixesLive: "the dashboard is blank" }, { fixesLive: "the settings box snaps back to 80 on save" }],
    ["A urgent, B fixesLive", { urgent: true }, { fixesLive: "the settings box snaps back to 80 on save" }],
  ] as const) {
    it(`when the ticket ahead is ${label}, setting the mark on B changes nothing`, async () => {
      const a = await mk("Already priority", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id, ...aFlags });
      await approve(a.id);
      const b = await mk("Held later", { diffFiles: DEPLOYER });
      await ctx.scheduler.onTicketReview(b.id, null);
      expect((await row(b.id)).reviewHeldAt).not.toBeNull();
      expect((await deps(b.id)).map((d) => d.blockerTicketId)).toEqual([a.id]);
      const before = (await notes(b.id)).length;

      await ctx.work.updateTicket(b.id, bPatch);

      expect((await row(b.id)).systemState).toBe("review");
      expect((await row(b.id)).reviewHeldAt).not.toBeNull();
      expect((await deps(b.id)).map((d) => d.blockerTicketId)).toEqual([a.id]);
      expect(await deps(a.id)).toEqual([]);
      expect(await reviews(b.id)).toEqual([]);
      expect((await notes(b.id)).length).toBe(before);
      expect((await inMergeLine(ctx.db, a.id)).inLine).toBe(true);
    });
  }

  it("held behind one urgent and one ordinary: only the ordinary link reverses, it stays held, and the note names the urgent one", async () => {
    const a = await mk("Approved, ordinary", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    const c = await mk("Approved, already urgent", { diffFiles: DEPLOYER, urgent: true, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    await approve(c.id);
    const b = await mk("Held fix", { diffFiles: DEPLOYER });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await deps(b.id)).map((d) => d.blockerTicketId).sort()).toEqual([a.id, c.id].sort());

    await ctx.work.updateTicket(b.id, { urgent: true });

    // The ordinary A now waits for B; the urgent C still holds B, so B stays held with its reviews closed.
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect((await deps(b.id)).map((d) => d.blockerTicketId)).toEqual([c.id]);
    expect((await deps(a.id)).map((d) => [d.blockerTicketId, d.until])).toEqual([[b.id, "merged"]]);
    expect(await reviews(b.id)).toEqual([]);
    expect((await row(b.id)).stateNote).toContain(ref(c.number));
    expect((await notes(b.id)).at(-1)).toContain("Still held before review");
    expect((await notes(b.id)).at(-1)).toContain(ref(c.number));
  });

  it("when the ticket ahead's merge check is already running, it is left to land and B's note says so", async () => {
    const a = await mk("Approved, checking", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const job = (await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: a.id, kind: "merge", scope: "full", commit: "c-running", tree: "t-running", state: "running" }).returning())[0]!;
    const b = await mk("Held later urgent", { diffFiles: DEPLOYER });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await deps(b.id)).map((d) => d.blockerTicketId)).toEqual([a.id]);

    await ctx.work.updateTicket(b.id, { urgent: true });

    // A is not made to wait: no link either way, and its running merge check is untouched.
    expect(await deps(b.id)).toEqual([]);
    expect(await deps(a.id)).toEqual([]);
    expect((await ctx.db.select().from(checkJobs).where(eq(checkJobs.id, job.id)))[0]!.state).toBe("running");
    // B is released and its note says A lands first.
    expect((await row(b.id)).reviewHeldAt).toBeNull();
    expect((await reviews(b.id)).length).toBeGreaterThan(0);
    const said = (await notes(b.id)).filter((n) => n.includes("lands first"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(`${ref(a.number)} "Approved, checking" lands first`);
  });

  it("when the runner gives no answer, the hold stays and the sweep tries again", async () => {
    await skipRetest();
    const a = await mk("Approved, not urgent", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    const b = await mk("Held fix", { diffFiles: DEPLOYER });
    await holdBehind(a, b);
    // The runner gives no answer to the trial merge at marking time.
    ctx.trial.setGate(async () => {
      throw new Error("The runner didn't answer in time.");
    });

    const askedBefore = ctx.trial.requests.length;
    await ctx.work.updateTicket(b.id, { urgent: true });

    // The hold is untouched and stays held, with no note claiming it lifted.
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect((await deps(b.id)).map((d) => d.blockerTicketId)).toEqual([a.id]);
    expect(await deps(a.id)).toEqual([]);
    expect(await reviews(b.id)).toEqual([]);
    expect((await notes(b.id)).some((n) => n.startsWith("No longer held"))).toBe(false);
    const asked = ctx.trial.requests.length;
    expect(asked).toBe(askedBefore + 1);

    // The runner answers again: the next sweep pass tries again and releases B.
    ctx.trial.setGate(null);
    await ctx.sweeps.run();

    expect(ctx.trial.requests.length).toBeGreaterThan(asked);
    expect((await row(b.id)).reviewHeldAt).toBeNull();
    expect(await deps(b.id)).toEqual([]);
    expect((await deps(a.id)).map((d) => [d.blockerTicketId, d.until])).toEqual([[b.id, "merged"]]);
    expect((await reviews(b.id)).length).toBeGreaterThan(0);
  });

  it("tries again while the runner still gives no answer, then stops once an answer keeps the hold", async () => {
    await skipRetest();
    const a = await mk("Approved, already urgent", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id, urgent: true });
    const b = await mk("Held fix", { diffFiles: DEPLOYER });
    await holdBehind(a, b);
    ctx.trial.setGate(async () => {
      throw new Error("The runner didn't answer in time.");
    });

    await ctx.work.updateTicket(b.id, { urgent: true });
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    const before = ctx.trial.requests.length;
    await ctx.sweeps.run();
    expect(ctx.trial.requests.length).toBeGreaterThan(before);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();

    // The runner answers now, but the ticket ahead is urgent too, so the same hold stands: later passes don't ask again.
    ctx.trial.setGate(null);
    await ctx.sweeps.run();
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect((await deps(b.id)).map((d) => d.blockerTicketId)).toEqual([a.id]);
    const answered = ctx.trial.requests.length;
    await ctx.sweeps.run();
    expect(ctx.trial.requests.length).toBe(answered);
  });

  it("keeps retrying a repeat mark after an answer that kept the hold, even when the runner's unavailable row is throttled", async () => {
    await skipRetest();
    const a = await mk("Approved, already urgent", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id, urgent: true });
    const b = await mk("Held fix", { diffFiles: DEPLOYER });
    await holdBehind(a, b);
    ctx.trial.setGate(async () => {
      throw new Error("The runner didn't answer in time.");
    });
    await ctx.work.updateTicket(b.id, { urgent: true });
    ctx.trial.setGate(null);
    await ctx.sweeps.run();
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    const answered = ctx.trial.requests.length;
    await ctx.sweeps.run();
    expect(ctx.trial.requests.length).toBe(answered);

    // A second mark lands while the runner is silent again: it must be tried again even though a "held" answer is on record.
    ctx.trial.setGate(async () => {
      throw new Error("The runner didn't answer in time.");
    });
    await ctx.work.updateTicket(b.id, { fixesLive: "the dashboard is blank" });
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    const pending = await ctx.db.select({ id: activity.id }).from(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, OVERLAP_PRIORITY_PENDING_KIND)));
    expect(pending.length).toBeGreaterThan(0);
    ctx.trial.setGate(null);
    await ctx.sweeps.run();
    expect(ctx.trial.requests.length).toBeGreaterThan(answered);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect((await deps(b.id)).map((d) => d.blockerTicketId)).toEqual([a.id]);
  });

  it("Boss Man's own crowded-blocker urgent mark re-checks a held ticket in the same sweep pass", async () => {
    await skipRetest();
    const a = await mk("Approved, ordinary", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    const b = await mk("Held bottleneck", { diffFiles: DEPLOYER });
    await holdBehind(a, b);
    // Three finished tickets wait on B, so the crowded-blocker sweep step marks B urgent itself.
    for (let i = 0; i < 3; i++) {
      const f = await mk(`Finished waiting ${i}`);
      await ctx.db.insert(ticketDependencies).values({ id: randomUUID(), blockedTicketId: f.id, blockerTicketId: b.id, until: "merged" });
      await ctx.db.insert(reviewRequests).values({ id: randomUUID(), ticketId: f.id, kind: "code", reviewerAgentId: ctx.other.id, round: 1, seq: 1, status: "approved", decidedAt: new Date() });
    }
    expect((await row(b.id)).urgent).toBe(false);

    // One pass: the crowded-blocker step runs after the priority-hold retry step, so only the mark's own hook can lift the hold now.
    await ctx.sweeps.run();

    expect((await row(b.id)).urgent).toBe(true);
    expect((await row(b.id)).reviewHeldAt).toBeNull();
    expect((await deps(a.id)).map((d) => [d.blockerTicketId, d.until])).toEqual([[b.id, "merged"]]);
    expect((await reviews(b.id)).length).toBeGreaterThan(0);
  });

  it("survives a server restart between the mark and the answer: the rebuilt app's sweep releases the hold", async () => {
    await skipRetest();
    const a = await mk("Approved, ordinary", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    const b = await mk("Held fix", { diffFiles: DEPLOYER });
    await holdBehind(a, b);
    ctx.trial.setGate(async () => {
      throw new Error("The runner didn't answer in time.");
    });
    await ctx.work.updateTicket(b.id, { urgent: true });
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();

    await ctx.app.close();
    const rebuilt = await buildApp({ db: ctx.db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
    const trial = await fakeTrialRunner(ctx.db, ctx.co.company.id, clashOnSharedFiles(ctx.db), rebuilt.runners as never);
    ctx = { ...ctx, ...rebuilt, trial };
    await ctx.sweeps.run();

    expect((await row(b.id)).reviewHeldAt).toBeNull();
    expect(await deps(b.id)).toEqual([]);
    expect((await deps(a.id)).map((d) => [d.blockerTicketId, d.until])).toEqual([[b.id, "merged"]]);
    expect((await reviews(b.id)).length).toBeGreaterThan(0);
  });

  it("picks up in the sweep a mark written without the hook running (a crash, or an older server during a swap)", async () => {
    await skipRetest();
    const a = await mk("Approved, ordinary", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    const b = await mk("Held fix", { diffFiles: DEPLOYER });
    await holdBehind(a, b);
    // Written straight to the row, as a crash before the hook or an older server during a blue/green swap would.
    await ctx.db.update(tickets).set({ urgent: true }).where(eq(tickets.id, b.id));
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();

    await ctx.sweeps.run();

    expect((await row(b.id)).reviewHeldAt).toBeNull();
    expect((await deps(a.id)).map((d) => [d.blockerTicketId, d.until])).toEqual([[b.id, "merged"]]);
    expect((await reviews(b.id)).length).toBeGreaterThan(0);
  });

  it("does not wipe a hold that lands while the re-check is waiting on the runner (BOS-4573)", async () => {
    const a = await mk("Approved, ordinary", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    const b = await mk("Held fix", { diffFiles: DEPLOYER });
    await holdBehind(a, b);
    let release!: () => void;
    let entered!: () => void;
    const wait = new Promise<void>((r) => (release = r));
    const started = new Promise<void>((r) => (entered = r));
    ctx.trial.setGate(async () => {
      entered();
      await wait;
    });
    const updating = ctx.work.updateTicket(b.id, { urgent: true });
    await started;
    // A second hold record lands during the runner wait: the mark's release must leave it alone.
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b.id, kind: "overlap_hold", summary: "Second hold landed while the trial merge ran", detail: { blockerIds: [a.id], files: DEPLOYER }, at: new Date() });
    release();
    await updating;

    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect(await reviews(b.id)).toEqual([]);
  });

  it("does not pick an offline company's older held priority tickets ahead of a connected company's", async () => {
    const [offline] = await ctx.db.insert(companies).values({ name: "Offline Co" }).returning();
    const [offlineProject] = await ctx.db.insert(projects).values({ companyId: offline!.id, name: "Offline project" }).returning();
    const [offlineRunner] = await ctx.db.insert(runners).values({ companyId: offline!.id, tokenHash: `test-${randomUUID()}` }).returning();
    const now = new Date();
    const older = (await ctx.db.insert(tickets).values({ companyId: offline!.id, projectId: offlineProject!.id, title: "Older held priority", systemState: "review", reviewHeldAt: new Date(now.getTime() - 60_000), urgent: true }).returning())[0]!;
    const newer = (await ctx.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title: "Newer held priority", systemState: "review", reviewHeldAt: now, urgent: true }).returning())[0]!;
    const onlineRunner = (await ctx.db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, ctx.co.company.id)))[0]!;
    const trial: TrialRunners = {
      isConnected: (id) => id === onlineRunner.id,
      can: (id, feature) => id === onlineRunner.id && feature === "trial-merge",
      request: async () => {
        throw new Error("not asked");
      },
    };
    expect(await heldPriorityTickets(ctx.db, trial, 3)).toEqual([newer.id]);
    expect(older.id).toBeTruthy();
    expect(offlineRunner).toBeTruthy();
  });

  it("records a settlement row when an answer keeps the hold, and a pending row on each new re-check", async () => {
    await skipRetest();
    const a = await mk("Approved, already urgent", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id, urgent: true });
    const b = await mk("Held fix", { diffFiles: DEPLOYER });
    await holdBehind(a, b);
    await ctx.work.updateTicket(b.id, { urgent: true });
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    const settled = await ctx.db.select({ id: activity.id }).from(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, OVERLAP_PRIORITY_HELD_KIND)));
    expect(settled).toHaveLength(1);
  });
});
