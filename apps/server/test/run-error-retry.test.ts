// BOS-2357: a run that ends on a passing error is resumed by itself, twice an hour per ticket at most;
// any other error is a CEO card at once.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { AGY_RUN_STOPPED, AGY_SIGNIN_NEEDED, agentProcessExitedError, WORKSPACE_GONE_PREFIX, workspaceGoneError, type RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, decisions, deployTargets, deploys, runners, runs, tickets, wakes } from "../src/db/schema.js";
import { AGY_SIGNIN_RESUMES_PER_HOUR, RUN_ERROR_RESUME_KIND, classifyRunError, runErrorRetry } from "../src/services/run-error-retry.js";

const MIN = 60_000;
const GIB = 1024 ** 3;
/** What the runner sends when the kernel killed the agent program for memory (BOS-4036). */
const memoryKill = (stderr = "") => agentProcessExitedError(null, stderr, { signal: "SIGKILL", oomKill: { agentPeakBytes: 18 * GIB, childrenPeakBytes: 0 } });
let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  let seq = 0;
  const emit = (event: RunnerEvent) => built.runners.ingest(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event });
  const agent = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Basil" })).json() as { id: string };
  const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Work" })).json() as { id: string };
  await db.update(tickets).set({ assigneeAgentId: agent.id, systemState: "in_progress" }).where(eq(tickets.id, t.id));
  /** A run on the ticket that ends with `error`; waits until the end handling has settled. */
  const cards = async () => (await db.select().from(decisions)).filter((d) => /passing error|does not know it/.test(d.question));
  const resumeCount = async () => (await db.select().from(wakes).where(eq(wakes.reason, "resume"))).length;
  /** Polls until `check` holds, with a deadline: the run.ended chain runs unawaited in the server. */
  const waitUntil = async (what: string, check: () => Promise<boolean>, deadlineMs = 30_000) => {
    const end = Date.now() + deadlineMs;
    while (!(await check())) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((res) => setTimeout(res, 25));
    }
  };
  /** A run on the ticket that ends with `error`; waits for the event it must cause (a resume wake or a CEO card). */
  const endWith = async (error: string) => {
    const before = (await resumeCount()) + (await cards()).length;
    const [r] = await db.insert(runs).values({ companyId: company.id, agentId: agent.id, ticketId: t.id, startedAt: new Date(Date.now() - 5 * MIN), lastEventAt: new Date() }).returning();
    await emit({ type: "run.ended", runId: r!.id, stopReason: null, error });
    await waitUntil("a resume wake or a CEO card", async () => (await resumeCount()) + (await cards()).length > before);
    return r!.id;
  };
  return { ...built, db, close, endWith, cards, resumeCount, waitUntil, ticketId: t.id, companyId: company.id, agentId: agent.id, projectId: project.id };
}

describe("classifyRunError", () => {
  it.each([
    ["SSE read timed out", "transient"],
    ["Error: read ECONNRESET", "transient"],
    ["API Error: 529 Overloaded", "transient"],
    ["overloaded_error: Overloaded", "transient"],
    ["Request failed with status 503", "transient"],
    ["error: 502 Bad Gateway", "transient"],
    ["socket hang up", "transient"],
    ["Claude AI usage limit reached|1700000000", "account"],
    ["Invalid API key", "account"],
    ["The agent could not parse the tool answer", "other"],
    // BOS-4616: the runner checks agy again by itself, so the work goes back in line; the runner's reading holds it with the reason.
    [`${AGY_RUN_STOPPED} because Boss Man couldn't confirm that Google's agy tool keeps other programs away from its sign-in.`, "transient"],
    // BOS-4036: killed for memory is resumed under the same cap, whatever the program last wrote to its error output.
    [memoryKill(), "transient"],
    [memoryKill("You've hit your weekly limit · resets tomorrow"), "transient"],
    // Any other kill stays an error Boss Man doesn't know.
    [agentProcessExitedError(null, "", { signal: "SIGKILL" }), "other"],
  ])("%s is %s", (text, kind) => {
    expect(classifyRunError(text)).toBe(kind);
  });
});

describe("a run that ends on an error (BOS-2357)", () => {
  it("a passing error is resumed at once, twice an hour; the third raises one card naming the error", async () => {
    const c = (ctx = await setup());
    await c.endWith("SSE read timed out");
    await c.endWith("API Error: 529 Overloaded");
    const resumes = await c.db.select().from(wakes).where(eq(wakes.reason, "resume"));
    expect(resumes).toHaveLength(2);
    expect(resumes[0]!.note).toMatch(/ended on an error that usually passes by itself \(SSE read timed out\)/);
    expect(await c.cards()).toHaveLength(0);

    await c.endWith("SSE read timed out");
    expect(await c.db.select().from(wakes).where(eq(wakes.reason, "resume"))).toHaveLength(2);
    const cards = await c.cards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toMatch(/SSE read timed out/);
  });

  // BOS-4305: the runner ends a run whose working copy went missing. Fails without the shared start in classifyRunError: the
  // first ending raised the "does not know it" card and nothing was resumed.
  it("a run whose working copy disappeared is resumed with no card, twice an hour; the third raises one card with the whole reason", async () => {
    const c = (ctx = await setup());
    const gone = workspaceGoneError(c.ticketId);
    await c.endWith(gone);
    await c.endWith(gone);
    const resumes = await c.db.select().from(wakes).where(eq(wakes.reason, "resume"));
    expect(resumes).toHaveLength(2);
    expect(resumes.every((w) => w.ticketId === c.ticketId && w.note?.includes(WORKSPACE_GONE_PREFIX))).toBe(true);
    expect(await c.cards()).toHaveLength(0);

    await c.endWith(gone);
    expect(await c.resumeCount()).toBe(2);
    const cards = await c.cards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain(gone);
  });

  // BOS-4036, review round 1: a run killed for memory was left alone here, so its ticket sat still with nobody told.
  it("a run killed for memory is resumed, twice an hour; the third raises the ticket's own card", async () => {
    const c = (ctx = await setup());
    await c.endWith(memoryKill());
    await c.endWith(memoryKill());
    const resumes = await c.db.select().from(wakes).where(eq(wakes.reason, "resume"));
    expect(resumes).toHaveLength(2);
    expect(resumes[0]!.note).toContain("Your previous run was killed because the runner ran out of memory, and this run picks it up.");
    expect(resumes[0]!.note).not.toContain("usually passes by itself");
    const logged = await c.db.select().from(activity).where(eq(activity.kind, RUN_ERROR_RESUME_KIND));
    expect(logged.map((a) => a.summary)).toEqual([expect.stringMatching(/^Run was killed for memory; resumed it: /), expect.stringMatching(/^Run was killed for memory; resumed it: /)]);
    expect(await c.cards()).toHaveLength(0);

    await c.endWith(memoryKill());
    expect(await c.resumeCount()).toBe(2);
    const cards = await c.cards();
    expect(cards).toHaveLength(1);
    expect((cards[0]!.context as { ladder?: { ticketId?: string } }).ladder?.ticketId).toBe(c.ticketId);
    expect(cards[0]!.question).toContain("or were killed for memory 3 times in the last hour");
    expect(cards[0]!.question).toContain("killed for memory (killed by SIGKILL), after using up to 18.0 GB itself");
  });

  it("any other error raises a CEO card at once and does not resume", async () => {
    const c = (ctx = await setup());
    await c.endWith("The agent could not parse the tool answer");
    expect(await c.db.select().from(wakes).where(eq(wakes.reason, "resume"))).toHaveLength(0);
    const cards = await c.cards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toMatch(/could not parse the tool answer/);
  });

  // The BOS-2307 case: the old missed-work sweep skipped an agent with other wakes waiting, a ticket with a
  // booked check, or a wake within 4 h. The resume goes straight through onInterrupted and ignores all three.
  it("resumes although the agent has another wake queued and one deferred hours away", async () => {
    const c = (ctx = await setup());
    const [other] = await c.db.insert(tickets).values({ companyId: c.companyId, projectId: c.projectId, title: "Other", assigneeAgentId: c.agentId, systemState: "ready" }).returning();
    await c.db.insert(wakes).values({ companyId: c.companyId, agentId: c.agentId, ticketId: other!.id, reason: "nudge", status: "queued" });
    await c.db.insert(wakes).values({ companyId: c.companyId, agentId: c.agentId, reason: "refresh", status: "deferred", notBefore: new Date(Date.now() + 5 * 3_600_000) });
    await c.endWith("SSE read timed out");
    const resumes = await c.db.select().from(wakes).where(eq(wakes.reason, "resume"));
    expect(resumes).toHaveLength(1);
    expect(resumes[0]!.ticketId).toBe(c.ticketId);
  });

  it("resumes now when the ticket has a check booked an hour ahead, and leaves the booking alone", async () => {
    const c = (ctx = await setup());
    const monitorAt = new Date(Date.now() + 3_600_000);
    await c.db.update(tickets).set({ monitorAt }).where(eq(tickets.id, c.ticketId));
    await c.endWith("SSE read timed out");
    expect(await c.db.select().from(wakes).where(eq(wakes.reason, "resume"))).toHaveLength(1);
    const [t] = await c.db.select().from(tickets).where(eq(tickets.id, c.ticketId));
    expect(t!.monitorAt?.getTime()).toBe(monitorAt.getTime());
  });

  it("resumes although the agent was woken on this ticket an hour ago", async () => {
    const c = (ctx = await setup());
    await c.db.insert(wakes).values({ companyId: c.companyId, agentId: c.agentId, ticketId: c.ticketId, reason: "ceo", status: "launched", launchedAt: new Date(Date.now() - 3_600_000), createdAt: new Date(Date.now() - 3_600_000) });
    await c.endWith("API Error: 529 Overloaded");
    expect(await c.db.select().from(wakes).where(eq(wakes.reason, "resume"))).toHaveLength(1);
  });

  it("when nothing is queued (a deploy's run), it is not counted as a resume", async () => {
    const c = (ctx = await setup());
    const [run] = await c.db.insert(runs).values({ companyId: c.companyId, agentId: c.agentId, ticketId: c.ticketId, startedAt: new Date(Date.now() - 5 * MIN), lastEventAt: new Date(), outcome: "error: SSE read timed out" }).returning();
    const retry = runErrorRetry(c.db, { now: () => new Date(), resume: async () => null, alert: async () => null });
    expect(await retry.afterRun(run!.id)).toBe("skipped");
    expect(await retry.afterRun(run!.id)).toBe("skipped");
    expect(await c.db.select().from(activity).where(eq(activity.kind, RUN_ERROR_RESUME_KIND))).toHaveLength(0);
  });

  // BOS-3379, Freddy's round 3 blocker: a Google run that started (so the runner's reading said signed in) and still
  // ended "sign-in needed" used to be put back with no limit and no card, forever. Fails on the old code: every call resumed.
  it("a Google run that keeps saying it needs a sign-in is restarted 3 times an hour, then the CEO gets one card", async () => {
    const c = (ctx = await setup());
    const mk = async () => {
      const [run] = await c.db.insert(runs).values({ companyId: c.companyId, agentId: c.agentId, ticketId: c.ticketId, startedAt: new Date(Date.now() - 5 * MIN), lastEventAt: new Date(), outcome: `error: ${AGY_SIGNIN_NEEDED} Authentication required` }).returning();
      return run!.id;
    };
    let resumed = 0;
    const raised: string[] = [];
    const retry = runErrorRetry(c.db, { now: () => new Date(), resume: async () => (resumed++, { outcome: "queued" }), alert: async (i) => (raised.push(i.question), { id: "x" }) });
    for (let i = 0; i < AGY_SIGNIN_RESUMES_PER_HOUR; i++) expect(await retry.afterRun(await mk())).toBe("resumed");
    expect(await retry.afterRun(await mk())).toBe("card");
    expect(resumed).toBe(AGY_SIGNIN_RESUMES_PER_HOUR);
    expect(raised).toHaveLength(1);
    expect(raised[0]).toContain("needs a sign-in");
    // Its own count: the passing-error limit is untouched, and a later hour starts again.
    expect(await c.db.select().from(activity).where(eq(activity.kind, RUN_ERROR_RESUME_KIND))).toHaveLength(0);
    const later = runErrorRetry(c.db, { now: () => new Date(Date.now() + 2 * 3_600_000), resume: async () => (resumed++, { outcome: "queued" }), alert: async () => null });
    expect(await later.afterRun(await mk())).toBe("resumed");
  });

  it("a deploy's run that ends on an error (passing or not) gets one card naming the target, and no resume", async () => {
    const c = (ctx = await setup());
    const [target] = await c.db.insert(deployTargets).values({ companyId: c.companyId, name: "Staging box", kind: "ssh", endpoint: "example.com" }).returning();
    const mk = async (error: string, status: "failed" | "succeeded") => {
      const [run] = await c.db.insert(runs).values({ companyId: c.companyId, agentId: c.agentId, ticketId: c.ticketId, startedAt: new Date(Date.now() - 5 * MIN), lastEventAt: new Date(), outcome: `error: ${error}` }).returning();
      await c.db.insert(deploys).values({ companyId: c.companyId, targetId: target!.id, agentId: c.agentId, ref: "v1", status, runId: run!.id });
      return run!.id;
    };
    let resumed = 0;
    const raised: string[] = [];
    const retry = runErrorRetry(c.db, { now: () => new Date(), resume: async () => (resumed++, { outcome: "queued" }), alert: async (i) => (raised.push(i.question), { id: "x" }) });
    expect(await retry.afterRun(await mk("SSE read timed out", "failed"))).toBe("card");
    expect(await retry.afterRun(await mk("something odd", "failed"))).toBe("card");
    // BOS-4036, review round 1: a deploy killed for memory may have half run too, so it gets the same card.
    expect(await retry.afterRun(await mk(memoryKill(), "failed"))).toBe("card");
    expect(await retry.afterRun(await mk("SSE read timed out", "succeeded"))).toBe("skipped");
    expect(resumed).toBe(0);
    expect(raised).toHaveLength(3);
    expect(raised[0]).toContain("Staging box");
    expect(raised[2]).toMatch(/^The deploy to Staging box ended on an error and was not restarted.*killed for memory/);
  });

  it("a run that ended cleanly is left alone", async () => {
    const c = (ctx = await setup());
    const [r] = await c.db.insert(runs).values({ companyId: (await c.db.select().from(tickets))[0]!.companyId, agentId: (await c.db.select().from(tickets))[0]!.assigneeAgentId!, ticketId: c.ticketId, startedAt: new Date() }).returning();
    await c.runners.ingest((await c.db.select().from(runners))[0]!, { seq: 1, at: new Date().toISOString(), event: { type: "run.ended", runId: r!.id, stopReason: "end_turn", error: null } as RunnerEvent });
    // Nothing is expected to happen, so wait for the run row to be marked ended, then assert 0.
    await c.waitUntil("the run to be marked ended", async () => (await c.db.select().from(runs).where(eq(runs.id, r!.id)))[0]!.endedAt !== null);
    expect(await c.db.select().from(wakes).where(eq(wakes.reason, "resume"))).toHaveLength(0);
    expect(await c.cards()).toHaveLength(0);
  });
});
