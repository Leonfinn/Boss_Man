// BOS-1647: a push to the default branch that landed but was never recorded is recorded by the retry or the sweep,
// with the commit that brought the head in: no second push, no bounce, even when the ticket left review meanwhile.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, reviewRequests, runners, tickets } from "../src/db/schema.js";
import { setInfraRetryBase } from "../src/services/review.js";
import { RunnerTimeout } from "../src/services/runners.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

const HEAD = "b".repeat(40);
const MERGE = "d".repeat(40);
const WORK = { baseCommit: "a".repeat(40), head: HEAD, commits: [{ sha: HEAD, subject: "Work" }], files: [{ path: "src/a.ts", added: 1, removed: 0 }], diff: "diff --git a/x b/x", truncated: false };
/** What the runner reports once the push landed: the head is inside main, so nothing is left to diff. */
const LANDED = { baseCommit: HEAD, head: HEAD, commits: [], files: [], diff: "", truncated: false, mergedInto: { commit: MERGE, files: ["src/a.ts"] } };

async function setup(features: string[] = ["carried-check"], opts: { clock?: () => number } = {}) {
  setInfraRetryBase(1);
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", ...(opts.clock ? { now: () => new Date(opts.clock!()) } : {}) });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const makeCompany = async (name: string, companyFeatures: string[]) => {
    const { company } = (await req("POST", "/api/companies", { name })).json();
    const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json();
    const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json();
    await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git" });
    const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json();
    const [runner] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
    const sent: RunnerCommand[] = [];
    const state: { diff: object; landed: object | ((ticketId: string) => object); diffDelayMs: number; landedFail: boolean } = { diff: LANDED, landed: { head: HEAD, inDefaultBranch: true, mergedInto: { commit: MERGE, files: ["src/a.ts"] }, clean: true }, diffDelayMs: 0, landedFail: false };
    built.runners.connect(reg.runnerId, (c) => {
      sent.push(c);
      const requestId = (c as { requestId: string }).requestId;
      const ok = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId, ok: true, data }));
      if (c.type === "workspace.diff") {
        if (state.diffDelayMs > 0) setTimeout(() => built.runners.resolveReply({ requestId, ok: true, data: state.diff }), state.diffDelayMs);
        else ok(state.diff);
      }
      if (c.type === "workspace.landed") {
        if (state.landedFail) queueMicrotask(() => built.runners.resolveReply({ requestId, ok: false, error: "runner timed out" }));
        else ok(typeof state.landed === "function" ? state.landed(c.ticketId) : state.landed);
      }
      if (c.type === "workspace.carried") ok({ carried: [] });
      if (c.type === "workspace.migrations") ok({ needed: false, reason: "none" });
      if (c.type === "workspace.verify") ok({ ok: true, exitCode: 0, timedOut: false, output: "ok", ms: 1 });
      if (c.type === "workspace.merge") ok({ status: "merged", commit: "c".repeat(40) });
      return true;
    }, companyFeatures);
    /** A ticket whose review passed on HEAD, in the given state. */
    const approved = async (systemState: string) => {
      const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Add rate limiting", assigneeAgentId: worker.id })).json() as { id: string };
      await db.update(tickets).set({ branch: `bossman/${t.id}`, systemState: systemState as "review" }).where(eq(tickets.id, t.id));
      await db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: worker.id, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - 60 * 60_000), head: HEAD });
      return t;
    };
    const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
    const asked = (type: string) => sent.filter((x) => x.type === type).length;
    return { company, worker, project, runner: runner!, sent, state, approved, row, asked };
  };
  const first = await makeCompany("App Co", features);
  return { db, built, ...first, makeCompany };
}

describe("a landed push that was never recorded (BOS-1647)", () => {
  it("the retried merge records the commit that brought the head in: no push, no bounce", async () => {
    const c = await setup();
    const t = await c.approved("review");
    const r = await c.built.review.land(t.id, "the owner");
    expect(r.outcome).toBe("merged");
    const after = await c.row(t.id);
    expect(after.mergeCommit).toBe(MERGE);
    expect(after.mergedAt).not.toBeNull();
    expect(after.systemState).toBe("done");
    expect(c.asked("workspace.merge")).toBe(0);
    expect(c.asked("workspace.verify")).toBe(0);
    const lines = await c.db.select().from(activity).where(eq(activity.ticketId, t.id));
    expect(lines.some((l) => l.kind === "merge_recorded")).toBe(true);
    // The author was not sent a "nothing changed" bounce.
    expect(lines.some((l) => /nothing changed/i.test(l.summary))).toBe(false);
  }, 20_000);

  it.each(["in_progress", "blocked"])("the sweep records it when the ticket has left review (%s)", async (state) => {
    const c = await setup();
    const t = await c.approved(state);
    await c.built.sweeps.run();
    const after = await c.row(t.id);
    expect(after.mergeCommit).toBe(MERGE);
    expect(after.mergedAt).not.toBeNull();
    expect(c.asked("workspace.merge")).toBe(0);
  });

  it("leaves a ticket alone whose head is not on main", async () => {
    const c = await setup();
    c.state.diff = WORK;
    const t = await c.approved("in_progress");
    await c.built.sweeps.run();
    const after = await c.row(t.id);
    expect(after.mergeCommit).toBeNull();
    expect(after.systemState).toBe("in_progress");
    expect(c.asked("workspace.merge")).toBe(0);
  });

  it("leaves a ticket alone when main has a different head than the one reviewed", async () => {
    const c = await setup();
    c.state.diff = { ...LANDED, head: "e".repeat(40), mergedInto: { commit: MERGE } };
    const t = await c.approved("blocked");
    await c.built.sweeps.run();
    expect((await c.row(t.id)).mergeCommit).toBeNull();
  });

  // BOS-5053 review: a full diff carrying no file list is not evidence of a clean diff, so the ticket stays open.
  it("leaves a ticket alone when the full diff has no file list", async () => {
    const c = await setup();
    const { files: _files, ...noFiles } = LANDED;
    c.state.diff = noFiles;
    const t = await c.approved("blocked");
    await c.built.sweeps.run();
    expect((await c.row(t.id)).mergeCommit).toBeNull();
    expect((await c.row(t.id)).systemState).toBe("blocked");
    expect(c.asked("workspace.diff")).toBeGreaterThan(0);
  });

  // BOS-5053: a runner with the read-only landed lookup answers the sweep without a full workspace.diff.
  it("records a landed ticket from the read-only lookup, without asking for a full diff", async () => {
    const c = await setup(["landed-check"]);
    const t = await c.approved("in_progress");
    await c.built.sweeps.run();
    const after = await c.row(t.id);
    expect(after.mergeCommit).toBe(MERGE);
    expect(after.mergedAt).not.toBeNull();
    expect(after.systemState).toBe("done");
    expect(c.asked("workspace.landed")).toBe(1);
    expect(c.asked("workspace.diff")).toBe(0);
    expect(c.asked("workspace.merge")).toBe(0);
  });

  // BOS-5053 review: a landed lookup without affirmative evidence that the copy is clean must not close the ticket.
  it.each([
    ["uncommitted work in the live copy", { clean: false, outstanding: "the copy has work not on its branch: src/a.ts" }],
    ["a saved patch in a released copy", { clean: false, outstanding: "the released copy has a saved patch of uncommitted work" }],
    ["no clean evidence at all", {}],
  ])("leaves a landed ticket open when the lookup reports %s", async (_label, extra) => {
    const c = await setup(["landed-check"]);
    c.state.landed = { head: HEAD, inDefaultBranch: true, mergedInto: { commit: MERGE, files: ["src/a.ts"] }, ...extra };
    const t = await c.approved("blocked");
    await c.built.sweeps.run();
    const after = await c.row(t.id);
    expect(after.mergeCommit).toBeNull();
    expect(after.systemState).toBe("blocked");
    expect(c.asked("workspace.landed")).toBe(1);
    expect(c.asked("workspace.merge")).toBe(0);
  });

  // BOS-5053 review: a silent oldest company consuming its full allowance must not starve a healthy company forever.
  it("rotates past a silent first company's full timeout so a healthy company's merge is recorded within bounded passes", async () => {
    let clock = Date.now();
    const c = await setup(["landed-check"], { clock: () => clock });
    const bad = await c.makeCompany("Slow Co", ["landed-check"]);
    const good = await c.makeCompany("Good Co", ["landed-check"]);
    const badTicket = await bad.approved("blocked");
    const goodTicket = await good.approved("blocked");
    // Oldest first: the silent company's ticket would always go first without rotation.
    await c.db.update(tickets).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(tickets.id, badTicket.id));
    await c.db.update(tickets).set({ createdAt: new Date() }).where(eq(tickets.id, goodTicket.id));
    const original = c.built.review.landedCheck;
    let silentTimeout = 0;
    vi.spyOn(c.built.review, "landedCheck").mockImplementation(async (ticketId, timeoutMs) => {
      if (ticketId === badTicket.id) {
        silentTimeout = timeoutMs ?? 0;
        clock += silentTimeout; // the request used its whole allowance on the controlled clock
        throw new Error("The runner didn't answer in time.");
      }
      return original.call(c.built.review, ticketId, timeoutMs);
    });
    let passes = 0;
    while ((await c.row(goodTicket.id)).mergeCommit !== MERGE && passes < 3) {
      await c.built.sweeps.run();
      passes++;
      clock += 60_000;
    }
    expect(silentTimeout).toBeGreaterThanOrEqual(1_000);
    expect(silentTimeout).toBeLessThanOrEqual(9_000);
    expect((await c.row(goodTicket.id)).mergeCommit).toBe(MERGE);
    expect((await c.row(goodTicket.id)).systemState).toBe("done");
    expect((await c.row(badTicket.id)).mergeCommit).toBeNull();
    expect(passes).toBeLessThanOrEqual(2);
  });

  // BOS-5053 review: creation order A1, B1, A2 with silent A must not jump past B1 and wrap back to A1 forever.
  it("keeps the rotation cursor at the attempted ticket so interleaved healthy work between two silent ones recovers", async () => {
    let clock = Date.now();
    const c = await setup(["landed-check"], { clock: () => clock });
    const slow = await c.makeCompany("Slow Co", ["landed-check"]);
    const good = await c.makeCompany("Good Co", ["landed-check"]);
    const a1 = await slow.approved("blocked");
    const b1 = await good.approved("blocked");
    const a2 = await slow.approved("blocked");
    await c.db.update(tickets).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(tickets.id, a1.id));
    await c.db.update(tickets).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(tickets.id, b1.id));
    await c.db.update(tickets).set({ createdAt: new Date() }).where(eq(tickets.id, a2.id));
    const original = c.built.review.landedCheck;
    vi.spyOn(c.built.review, "landedCheck").mockImplementation(async (ticketId, timeoutMs) => {
      if (ticketId === a1.id || ticketId === a2.id) {
        clock += timeoutMs ?? 0; // the silent company's ticket uses its whole allowance
        throw new Error("The runner didn't answer in time.");
      }
      return original.call(c.built.review, ticketId, timeoutMs);
    });
    let passes = 0;
    while ((await c.row(b1.id)).mergeCommit !== MERGE && passes < 4) {
      await c.built.sweeps.run();
      passes++;
      clock += 60_000;
    }
    expect(passes).toBeLessThanOrEqual(2);
    expect((await c.row(b1.id)).mergeCommit).toBe(MERGE);
    expect((await c.row(a1.id)).mergeCommit).toBeNull();
    expect((await c.row(a2.id)).mergeCommit).toBeNull();
  });

  // BOS-5053 review: the same interleaved order with a stalled project fetch, which is skipped project-wide only within a pass.
  it("keeps the rotation cursor at the attempted ticket after a stalled project fetch too", async () => {
    let clock = Date.now();
    const c = await setup(["landed-check"], { clock: () => clock });
    const bad = await c.makeCompany("Stale Co", ["landed-check"]);
    const good = await c.makeCompany("Good Co", ["landed-check"]);
    const a1 = await bad.approved("blocked");
    const b1 = await good.approved("blocked");
    const a2 = await bad.approved("blocked");
    await c.db.update(tickets).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(tickets.id, a1.id));
    await c.db.update(tickets).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(tickets.id, b1.id));
    await c.db.update(tickets).set({ createdAt: new Date() }).where(eq(tickets.id, a2.id));
    const original = c.built.review.landedCheck;
    vi.spyOn(c.built.review, "landedCheck").mockImplementation(async (ticketId, timeoutMs) => {
      if (ticketId === a1.id || ticketId === a2.id) {
        clock += timeoutMs ?? 0; // the stalled fetch uses its whole allowance
        return { head: "", inDefaultBranch: false, staleBase: "fetching origin: remote timed out", staleScope: "project" };
      }
      return original.call(c.built.review, ticketId, timeoutMs);
    });
    let passes = 0;
    while ((await c.row(b1.id)).mergeCommit !== MERGE && passes < 4) {
      await c.built.sweeps.run();
      passes++;
      clock += 60_000;
    }
    expect(passes).toBeLessThanOrEqual(2);
    expect((await c.row(b1.id)).mergeCommit).toBe(MERGE);
    expect((await c.row(a1.id)).mergeCommit).toBeNull();
    expect((await c.row(a2.id)).mergeCommit).toBeNull();
  });

  // BOS-5053 review: an older runner's full-diff fallback is capped to the remaining budget, and a timeout stays eligible.
  it("caps the legacy full-diff fallback to the remaining budget and retries a timed-out lookup", async () => {
    let clock = Date.now();
    const c = await setup([], { clock: () => clock });
    const t = await c.approved("blocked");
    const originalRequest = c.built.runners.request.bind(c.built.runners);
    let stall = true;
    let diffTimeout: number | undefined;
    let diffRequests = 0;
    vi.spyOn(c.built.runners, "request").mockImplementation(((runnerId: string, build: (requestId: string) => RunnerCommand, timeoutMs?: number) => {
      if (build("probe").type === "workspace.diff") {
        diffRequests++;
        if (stall) {
          stall = false;
          diffTimeout = timeoutMs;
          clock += timeoutMs ?? 0; // the stalled diff used its whole allowance on the controlled clock
          return Promise.reject(new RunnerTimeout());
        }
      }
      return originalRequest(runnerId, build, timeoutMs);
    }) as typeof c.built.runners.request);
    await c.built.sweeps.run();
    expect(diffTimeout).toBeGreaterThanOrEqual(1_000);
    expect(diffTimeout).toBeLessThanOrEqual(9_000);
    expect((await c.row(t.id)).mergeCommit).toBeNull();
    expect(diffRequests).toBe(1);
    // Next pass (after the stall): the ticket was not cached as looked, so it is asked again and recorded.
    clock += 60_000;
    await c.built.sweeps.run();
    expect((await c.row(t.id)).mergeCommit).toBe(MERGE);
    expect(diffRequests).toBe(2);
    expect(c.asked("workspace.landed")).toBe(0);
  });

  // BOS-5053: the old path asked for a full workspace.diff per candidate; eight slow diffs ran the 20 s step out.
  // With the read-only lookup the step finishes inside its limit while the slow full diff is never called.
  it("finishes inside the 20 s step limit with eight candidates when full diffs are slow", async () => {
    const c = await setup(["landed-check"]);
    c.state.landed = { head: HEAD, inDefaultBranch: false };
    c.state.diffDelayMs = 3_000; // old path: 8 × 3 s = 24 s, past the step's 20 s limit
    for (const state of ["in_progress", "blocked", "ready", "in_progress", "blocked", "ready", "in_progress", "blocked"]) {
      await c.approved(state);
    }
    const pass = await c.built.sweeps.run();
    expect(pass.failedSteps).not.toContain("landed unrecorded");
    expect(c.asked("workspace.landed")).toBe(8);
    expect(c.asked("workspace.diff")).toBe(0);
  });

  // BOS-5053: a stale/failed lookup is logged and never cached as "not landed", so the next pass asks again.
  it("logs a lookup that couldn't tell and tries again on the next pass", async () => {
    const c = await setup(["landed-check"]);
    c.state.landed = { head: "", inDefaultBranch: false, staleBase: "fetching origin: remote timed out" };
    const t = await c.approved("blocked");
    await c.built.sweeps.run();
    expect((await c.row(t.id)).mergeCommit).toBeNull();
    c.state.landed = { head: HEAD, inDefaultBranch: true, mergedInto: { commit: MERGE, files: ["src/a.ts"] }, clean: true };
    await c.built.sweeps.run();
    expect((await c.row(t.id)).mergeCommit).toBe(MERGE);
    expect(c.asked("workspace.landed")).toBe(2);
    expect(c.asked("workspace.diff")).toBe(0);
  });

  // BOS-5053 review: one stalled fetch must not be retried for every ticket in the same project in one pass.
  it("skips the rest of a project in the same pass when its fetch is stale", async () => {
    const c = await setup(["landed-check"]);
    c.state.landed = { head: "", inDefaultBranch: false, staleBase: "fetching origin: remote timed out" };
    const tickets = [await c.approved("blocked"), await c.approved("blocked"), await c.approved("ready")];
    const pass = await c.built.sweeps.run();
    expect(pass.failedSteps).not.toContain("landed unrecorded");
    expect(c.asked("workspace.landed")).toBe(1);
    for (const t of tickets) expect((await c.row(t.id)).mergeCommit).toBeNull();
  });

  // BOS-5053 review: a ticket-local failure (missing branch/copy, comparison error) skips only that ticket, not its project.
  it("a ticket-local lookup failure on an older ticket does not starve a newer landed ticket in the same project", async () => {
    const c = await setup(["landed-check"]);
    const older = await c.approved("blocked");
    const newer = await c.approved("in_progress");
    await c.db.update(tickets).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(tickets.id, older.id));
    await c.db.update(tickets).set({ createdAt: new Date() }).where(eq(tickets.id, newer.id));
    c.state.landed = (ticketId: string) =>
      ticketId === older.id
        ? { head: "", inDefaultBranch: false, staleBase: "reading the branch head: That ticket has no workspace or branch on this runner.", staleScope: "ticket" }
        : { head: HEAD, inDefaultBranch: true, mergedInto: { commit: MERGE, files: ["src/a.ts"] }, clean: true };
    const pass = await c.built.sweeps.run();
    expect(pass.failedSteps).not.toContain("landed unrecorded");
    expect((await c.row(older.id)).mergeCommit).toBeNull();
    expect((await c.row(newer.id)).mergeCommit).toBe(MERGE);
    expect(c.asked("workspace.landed")).toBe(2);
  });

  // BOS-5053 review: a failing runner in one company must not stop other companies' landed lookups in the same pass.
  it("does not let one company's failing runner starve another company's landed lookup", async () => {
    const c = await setup(["landed-check"]);
    const bad = await c.makeCompany("Bad Co", ["landed-check"]);
    const good = await c.makeCompany("Good Co", ["landed-check"]);
    bad.state.landedFail = true;
    const badTicket = await bad.approved("blocked");
    const goodTicket = await good.approved("blocked");
    // Put the failing company's ticket first, so a `break` would starve the other company.
    await c.db.update(tickets).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(tickets.id, badTicket.id));
    await c.db.update(tickets).set({ createdAt: new Date() }).where(eq(tickets.id, goodTicket.id));
    await c.built.sweeps.run();
    expect((await c.row(goodTicket.id)).mergeCommit).toBe(MERGE);
    expect((await c.row(badTicket.id)).mergeCommit).toBeNull();
    expect(bad.asked("workspace.landed")).toBe(1);
    expect(good.asked("workspace.landed")).toBe(1);
  });
});
