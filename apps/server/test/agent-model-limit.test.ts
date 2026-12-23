// BOS-4168: a run that ends with a provider quota/limit message (including Antigravity's 0-token "end_turn" with
// "⚠ Third-party quota reached ... Resets in 145h33m36s.") is recorded as limit-hit for that agent's model, holds the
// agent's wakes without blocking Gemini agents on the same Google subscription, moves open (and new) reviews to the
// next listed reviewer or the CEO without waking the limit-hit reviewer, raises one CEO alert naming agent, model,
// reset time and moved reviews, and never posts the quota text as a ticket reply or review comment.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq, inArray, like } from "drizzle-orm";
import { agentProcessExitedError, isProviderQuotaMessage, type RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, companies, decisions, fundingSources, reviewRequests, runners, runs, ticketMessages, tickets, wakes } from "../src/db/schema.js";
import { parseLimitReset, PROBE_MS, resetWords, SPREAD_MS, USED_UP_PREFIX } from "../src/services/account-used-up.js";
import { MODEL_LIMIT_ALERT_KIND } from "../src/services/agent-model-limit.js";
import { REVIEW_REASON } from "../src/services/scheduler.js";

const START = new Date("2026-12-11T17:00:00Z");
const LIVE_QUOTA_MSG =
  "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 145h33m36s.";
const SHORT_QUOTA_MSG = "Third-party quota reached. Please switch to Gemini models. Resets in 145h.";
const MIN = 60_000;
const HOUR = 3_600_000;

describe("isProviderQuotaMessage & parseLimitReset (BOS-4168)", () => {
  it("matches standalone provider quota messages and ignores normal prose", () => {
    expect(isProviderQuotaMessage(LIVE_QUOTA_MSG)).toBe(true);
    expect(isProviderQuotaMessage(SHORT_QUOTA_MSG)).toBe(true);
    expect(isProviderQuotaMessage("Model quota exceeded. Resets in 4h.")).toBe(true);
    expect(isProviderQuotaMessage("You've hit your weekly limit · resets Nov 16, 3pm (UTC)")).toBe(true);
    expect(isProviderQuotaMessage("Claude AI usage limit reached|1733500000")).toBe(true);
    // Normal prose discussing quota handling must never be mistaken for a provider refusal.
    expect(isProviderQuotaMessage("Third-party quota handling is fixed in this PR.")).toBe(false);
    expect(isProviderQuotaMessage("Fixed BOS-4168: Antigravity runs ending with 'Third-party quota reached ... Resets in 145h' are now held.")).toBe(false);
    expect(isProviderQuotaMessage("Invalid API key")).toBe(false);
    expect(isProviderQuotaMessage("Rate limit exceeded, retry in 10s")).toBe(false);
    expect(isProviderQuotaMessage("")).toBe(false);
    expect(isProviderQuotaMessage(null)).toBe(false);
  });

  it("parses compact Antigravity reset durations like 145h33m36s and 145h", () => {
    const exact = parseLimitReset(LIVE_QUOTA_MSG, START);
    expect(exact?.toISOString()).toBe(new Date(START.getTime() + 145 * HOUR + 33 * MIN + 36_000).toISOString());
    const hoursOnly = parseLimitReset(SHORT_QUOTA_MSG, START);
    expect(hoursOnly?.toISOString()).toBe(new Date(START.getTime() + 145 * HOUR).toISOString());
    // Over 8 days is rejected as untrustworthy.
    expect(parseLimitReset("Third-party quota reached. Resets in 200h.", START)).toBeNull();
  });
});

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  ctx?.release();
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const clock = { t: new Date(START) };
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    limits: { quickBatchMs: 0, reviewBatchMs: 0 },
    workspaceRoot: "/ws",
    now: () => new Date(clock.t),
  });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "Boss Man Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  await db.update(runners).set({ agySigninState: "signed_in" }).where(eq(runners.id, reg.runnerId));
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const commands: Extract<RunnerCommand, { type: "run.start" }>[] = [];
  const release = built.runners.connect(reg.runnerId, (c) => {
    if (c.type === "run.start") commands.push(c);
    return true;
  });

  const googleSource = (await req("POST", "/api/funding-sources", { name: "Gemini Pro", kind: "subscription", provider: "google" })).json() as { id: string };
  const claudeSource = (await req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };

  const hire = async (name: string) => (await req("POST", `/api/companies/${company.id}/agents`, { name })).json() as { id: string };
  const rod = await hire("Rod");
  const rex = await hire("Rex");
  const kit = await hire("Kit");
  const dev = await hire("Dev");

  await db.update(agents).set({ agentKind: "antigravity", model: "claude-sonnet-4-6", fundingSourceId: googleSource.id }).where(eq(agents.id, rod.id));
  await db.update(agents).set({ agentKind: "antigravity", model: "gemini-4-neon", fundingSourceId: googleSource.id }).where(eq(agents.id, kit.id));
  await db.update(agents).set({ agentKind: "claude", model: "claude-sonnet-4-6", fundingSourceId: claudeSource.id }).where(inArray(agents.id, [ceo.id, rex.id, dev.id]));

  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Development" })).json() as { id: string };

  let seq = 0;
  const emitAgentMessage = (runId: string, text: string) =>
    built.runners.ingest(runnerRow!, { seq: ++seq, at: clock.t.toISOString(), event: { type: "run.update", runId, update: { kind: "agent_message", text } } });
  const endRun = (
    runId: string,
    opts: {
      stopReason?: string | null;
      error?: string | null;
      usage?: { inputTokens: number; outputTokens: number; cachedReadTokens: number; cachedWriteTokens: number };
    } = {},
  ) =>
    built.runners.ingest(runnerRow!, {
      seq: ++seq,
      at: clock.t.toISOString(),
      event: {
        type: "run.ended",
        runId,
        stopReason: opts.stopReason !== undefined ? opts.stopReason : opts.error ? null : "end_turn",
        error: opts.error ?? null,
        ...(opts.usage ? { usage: opts.usage } : {}),
      },
    });

  const tick = async () => {
    await built.scheduler.slow();
    return built.scheduler.tick();
  };

  return { ...built, db, close, req, company, project, ceo, rod, rex, kit, dev, googleSource, claudeSource, commands, emitAgentMessage, endRun, tick, clock, release };
}

async function waitUntil(what: string, check: () => Promise<boolean>, deadlineMs = 30_000) {
  const end = Date.now() + deadlineMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("provider model quota limit-hit handling (BOS-4168)", () => {
  it("1. records a 0-token Antigravity quota run as limit-hit with reset time, holds the agent's wakes, and leaves Gemini agents running", async () => {
    const c = (ctx = await setup());
    const ticket = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Work item" })).json() as { id: string };
    await c.db.update(tickets).set({ assigneeAgentId: c.rod.id, systemState: "in_progress" }).where(eq(tickets.id, ticket.id));

    await c.scheduler.wake({ agentId: c.rod.id, ticketId: ticket.id, reason: "assigned", note: "Start work" });
    await c.tick();
    const rodRun = c.commands.find((cmd) => cmd.agentId === c.rod.id)!;
    expect(rodRun).toBeDefined();

    // Antigravity emits the quota text as agent_message and finishes with end_turn + 0 tokens.
    await c.emitAgentMessage(rodRun.runId, LIVE_QUOTA_MSG);
    await c.endRun(rodRun.runId, {
      stopReason: "end_turn",
      error: null,
      usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 },
    });

    const expectedReset = new Date(START.getTime() + 145 * HOUR + 33 * MIN + 36_000);
    await waitUntil("model limit alert recorded", async () => {
      const rows = await c.db.select().from(decisions).where(and(eq(decisions.companyId, c.company.id), like(decisions.dedupeKey, "model-limit:%")));
      return rows.length === 1;
    });

    // Run is recorded as a limit-hit error, NOT a normal end_turn.
    const [storedRun] = await c.db.select().from(runs).where(eq(runs.id, rodRun.runId));
    expect(storedRun!.outcome).not.toBe("end_turn");
    expect(storedRun!.outcome).toContain("error:");
    expect(storedRun!.outcome).toContain("Third-party quota reached");

    // Agent holds the parsed reset time; the Google funding source itself is NOT marked used up.
    const [rodRow] = await c.db.select().from(agents).where(eq(agents.id, c.rod.id));
    expect(rodRow!.modelLimitUntil?.toISOString()).toBe(expectedReset.toISOString());
    expect(rodRow!.modelLimitResetKnown).toBe(true);
    expect(rodRow!.modelLimitModel).toBe("claude-sonnet-4-6");
    const [gSrc] = await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.googleSource.id));
    expect(gSrc!.usedUpUntil).toBeNull();

    // Quota text must NOT be posted on the ticket.
    const msgs = await c.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, ticket.id));
    expect(msgs.some((m) => m.text.includes("Third-party quota reached"))).toBe(false);

    // Rod's wakes are held until the reset; Kit (Gemini on the SAME Google subscription) still runs!
    const rodRunsBefore = c.commands.filter((cmd) => cmd.agentId === c.rod.id).length;
    await c.scheduler.wake({ agentId: c.rod.id, ticketId: ticket.id, reason: "nudge", note: "check in" });
    await c.scheduler.wake({ agentId: c.kit.id, reason: "nudge", note: "gemini work" });
    c.clock.t = new Date(START.getTime() + 2 * HOUR);
    await c.tick();

    expect(c.commands.filter((cmd) => cmd.agentId === c.rod.id).length).toBe(rodRunsBefore);
    expect(c.commands.some((cmd) => cmd.agentId === c.kit.id)).toBe(true);
    const heldWakes = await c.db
      .select()
      .from(wakes)
      .where(and(eq(wakes.agentId, c.rod.id), eq(wakes.status, "deferred"), like(wakes.statusReason, `${USED_UP_PREFIX}%`)));
    expect(heldWakes.length).toBeGreaterThanOrEqual(1);
    expect(heldWakes[0]!.notBefore?.toISOString()).toBe(expectedReset.toISOString());

    // After the reset + spread, Rod's held wake starts again.
    c.clock.t = new Date(expectedReset.getTime() + SPREAD_MS);
    await c.tick();
    expect(c.commands.filter((cmd) => cmd.agentId === c.rod.id).length).toBeGreaterThan(rodRunsBefore);
  });

  it("2. moves held reviews (and routes new reviews) to the next listed reviewer, without waking the limit-hit reviewer", async () => {
    const c = (ctx = await setup());
    // Settings → Reviews: medium code reviews list [Rod, Rex].
    const [co] = await c.db.select({ policy: companies.reviewPolicy }).from(companies).where(eq(companies.id, c.company.id));
    const policy = { ...co!.policy, medium: { ...co!.policy.medium, reviewer: [c.rod.id, c.rex.id] } };
    await c.db.update(companies).set({ reviewPolicy: policy }).where(eq(companies.id, c.company.id));

    const t1 = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "BOS-3613 skill import", risk: "medium" })).json() as { id: string };
    await c.db.update(tickets).set({ assigneeAgentId: c.dev.id, systemState: "review" }).where(eq(tickets.id, t1.id));
    await c.db.insert(reviewRequests).values({ ticketId: t1.id, kind: "code", reviewerAgentId: c.rod.id, round: 1, status: "pending", createdAt: START });

    await c.scheduler.notify(c.rod.id, { reason: REVIEW_REASON, priority: 3, note: `- ${t1.id} "BOS-3613 skill import": review code` });
    await c.tick();
    const rodRun = c.commands.find((cmd) => cmd.agentId === c.rod.id)!;
    expect(rodRun).toBeDefined();

    // Rod hits Antigravity's third-party quota with 0 tokens and end_turn.
    await c.emitAgentMessage(rodRun.runId, LIVE_QUOTA_MSG);
    await c.endRun(rodRun.runId, { stopReason: "end_turn", error: null });

    await waitUntil("review moved to Rex and CEO alerted", async () => {
      const [rr] = await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t1.id));
      const cards = await c.db.select().from(decisions).where(and(eq(decisions.companyId, c.company.id), like(decisions.dedupeKey, "model-limit:%")));
      return rr?.reviewerAgentId === c.rex.id && cards.length === 1;
    });

    // Review moved to Rex, Rex was woken, and Rod has NO queued/deferred review wake.
    const [rr] = await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t1.id));
    expect(rr!.reviewerAgentId).toBe(c.rex.id);
    const rexWakes = await c.db.select().from(wakes).where(and(eq(wakes.agentId, c.rex.id), eq(wakes.reason, REVIEW_REASON)));
    expect(rexWakes.length).toBeGreaterThanOrEqual(1);
    const rodReviewWakes = await c.db
      .select()
      .from(wakes)
      .where(and(eq(wakes.agentId, c.rod.id), eq(wakes.reason, REVIEW_REASON), inArray(wakes.status, ["queued", "deferred"])));
    expect(rodReviewWakes).toHaveLength(0);

    // Criterion 3: one CEO alert names agent, model, reset time and moved reviews; quota text is NOT on the ticket.
    const expectedReset = new Date(START.getTime() + 145 * HOUR + 33 * MIN + 36_000);
    const cards = await c.db.select().from(decisions).where(and(eq(decisions.companyId, c.company.id), like(decisions.dedupeKey, "model-limit:%")));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.tier).toBe("ceo");
    expect(cards[0]!.question).toContain("Rod");
    expect(cards[0]!.question).toContain("claude-sonnet-4-6");
    expect(cards[0]!.question).toContain(resetWords(expectedReset));
    expect(cards[0]!.question).toContain("1 review moved");
    expect(cards[0]!.question).toContain("Rex");

    // Activity also records the alert and review handover.
    const alertLogs = await c.db.select().from(activity).where(and(eq(activity.companyId, c.company.id), eq(activity.kind, MODEL_LIMIT_ALERT_KIND)));
    expect(alertLogs).toHaveLength(1);
    const handoverLogs = await c.db.select().from(activity).where(and(eq(activity.ticketId, t1.id), eq(activity.kind, "review_handover")));
    expect(handoverLogs).toHaveLength(1);

    // Ticket conversation contains NO quota message.
    const msgs = await c.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, t1.id));
    expect(msgs.some((m) => m.text.includes("Third-party quota reached"))).toBe(false);

    // A second in-flight run for Rod ending with the same quota text does NOT raise a second CEO alert.
    const [run2] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.rod.id, fundingSourceId: c.googleSource.id, model: "claude-sonnet-4-6", startedAt: new Date(START.getTime() - MIN) }).returning();
    await c.emitAgentMessage(run2!.id, LIVE_QUOTA_MSG);
    await c.endRun(run2!.id, { stopReason: "end_turn", error: null });
    await c.modelLimits.afterRun(run2!.id);
    const cardsAfter = await c.db.select().from(decisions).where(and(eq(decisions.companyId, c.company.id), like(decisions.dedupeKey, "model-limit:%")));
    expect(cardsAfter).toHaveLength(1);

    // A brand-new medium ticket entering review while Rod is limit-hit goes straight to Rex, never waking Rod.
    const t2 = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Second ticket", risk: "medium" })).json() as { id: string };
    await c.db.update(tickets).set({ assigneeAgentId: c.dev.id, systemState: "review" }).where(eq(tickets.id, t2.id));
    await c.scheduler.onTicketReview(t2.id, c.dev.id);
    const [rr2] = await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t2.id));
    expect(rr2!.reviewerAgentId).toBe(c.rex.id);
    const rodWakesAfter = await c.db
      .select()
      .from(wakes)
      .where(and(eq(wakes.agentId, c.rod.id), eq(wakes.reason, REVIEW_REASON), inArray(wakes.status, ["queued", "deferred"])));
    expect(rodWakesAfter).toHaveLength(0);
  });

  it("2b. falls back to the CEO when no other reviewer is listed for that kind", async () => {
    const c = (ctx = await setup());
    // Settings → Reviews: medium code reviews list ONLY [Rod].
    const [co] = await c.db.select({ policy: companies.reviewPolicy }).from(companies).where(eq(companies.id, c.company.id));
    const policy = { ...co!.policy, medium: { ...co!.policy.medium, reviewer: [c.rod.id] } };
    await c.db.update(companies).set({ reviewPolicy: policy }).where(eq(companies.id, c.company.id));

    const t1 = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Sole reviewer ticket", risk: "medium" })).json() as { id: string };
    await c.db.update(tickets).set({ assigneeAgentId: c.dev.id, systemState: "review" }).where(eq(tickets.id, t1.id));
    await c.db.insert(reviewRequests).values({ ticketId: t1.id, kind: "code", reviewerAgentId: c.rod.id, round: 1, status: "pending", createdAt: START });

    await c.scheduler.notify(c.rod.id, { reason: REVIEW_REASON, priority: 3, note: `- ${t1.id} "Sole reviewer ticket": review code` });
    await c.tick();
    const rodRun = c.commands.find((cmd) => cmd.agentId === c.rod.id)!;

    await c.emitAgentMessage(rodRun.runId, SHORT_QUOTA_MSG);
    await c.endRun(rodRun.runId, { stopReason: "end_turn", error: null });

    await waitUntil("review moved to CEO", async () => {
      const [rr] = await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t1.id));
      return rr?.reviewerAgentId === c.ceo.id;
    });

    const [rr] = await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t1.id));
    expect(rr!.reviewerAgentId).toBe(c.ceo.id);
    const ceoReviewWakes = await c.db.select().from(wakes).where(and(eq(wakes.agentId, c.ceo.id), eq(wakes.reason, REVIEW_REASON)));
    expect(ceoReviewWakes.length).toBeGreaterThanOrEqual(1);
    const rodReviewWakes = await c.db
      .select()
      .from(wakes)
      .where(and(eq(wakes.agentId, c.rod.id), eq(wakes.reason, REVIEW_REASON), inArray(wakes.status, ["queued", "deferred"])));
    expect(rodReviewWakes).toHaveLength(0);
  });

  it("3. refuses standalone quota messages in ticket_reply and review.submit, clears hold on model change, and defends against forged holds", async () => {
    const c = (ctx = await setup());
    const t1 = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Guard checks", risk: "medium" })).json() as { id: string };
    await c.db.update(tickets).set({ assigneeAgentId: c.dev.id, systemState: "review" }).where(eq(tickets.id, t1.id));
    const [r0] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.rod.id, ticketId: t1.id, startedAt: START, endedAt: START, outcome: "end_turn" }).returning();

    // Direct ticket_reply and review.submit refuse standalone provider quota text.
    await expect(c.ticketChat.agentSays({ companyId: c.company.id, ticketId: t1.id, agentId: c.rod.id, runId: r0!.id, text: LIVE_QUOTA_MSG })).rejects.toThrow(/quota/i);
    await expect(c.review.submit(t1.id, { verdict: "changes_requested", summary: LIVE_QUOTA_MSG, reviewer: "Rod", reviewerAgentId: c.rod.id, companyId: c.company.id })).rejects.toThrow(/quota/i);

    // Security: a run with non-zero tokens that outputs quota text (e.g. from prompt injection) is NOT recorded as limit-hit.
    const [rTokens] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.rod.id, fundingSourceId: c.googleSource.id, model: "claude-sonnet-4-6", startedAt: START }).returning();
    await c.emitAgentMessage(rTokens!.id, LIVE_QUOTA_MSG);
    await c.endRun(rTokens!.id, { stopReason: "end_turn", error: null, usage: { inputTokens: 120, outputTokens: 25, cachedReadTokens: 0, cachedWriteTokens: 0 } });
    const [afterTokens] = await c.db.select().from(runs).where(eq(runs.id, rTokens!.id));
    expect(afterTokens!.outcome).toBe("end_turn");
    const [rodAfterTokens] = await c.db.select().from(agents).where(eq(agents.id, c.rod.id));
    expect(rodAfterTokens!.modelLimitUntil).toBeNull();

    // Security (BOS-3741): a dead process's stderr quota text gets a 30-minute probe, never a 145-hour hold.
    const [rStderr] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.rod.id, fundingSourceId: c.googleSource.id, model: "claude-sonnet-4-6", startedAt: START }).returning();
    await c.endRun(rStderr!.id, { error: agentProcessExitedError(1, LIVE_QUOTA_MSG) });
    const [rodAfterStderr] = await c.db.select().from(agents).where(eq(agents.id, c.rod.id));
    expect(rodAfterStderr!.modelLimitResetKnown).toBe(false);
    expect(rodAfterStderr!.modelLimitUntil!.getTime()).toBe(START.getTime() + PROBE_MS);

    // Changing Rod's model (e.g. CEO moves Rod to gemini-4-neon) clears the hold and releases held wakes immediately.
    await c.scheduler.wake({ agentId: c.rod.id, reason: "nudge", note: "held work" });
    await c.tick();
    expect(c.commands.filter((cmd) => cmd.agentId === c.rod.id)).toHaveLength(0);

    const patchRes = await c.req("PATCH", `/api/agents/${c.rod.id}`, { model: "gemini-4-neon" });
    expect(patchRes.statusCode).toBe(200);
    const [rodSwitched] = await c.db.select().from(agents).where(eq(agents.id, c.rod.id));
    expect(rodSwitched!.modelLimitUntil).toBeNull();
    expect(rodSwitched!.modelLimitSince).toBeNull();

    await c.tick();
    expect(c.commands.filter((cmd) => cmd.agentId === c.rod.id)).toHaveLength(1);
  });
});
