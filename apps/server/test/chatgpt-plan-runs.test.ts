// BOS-4886: server scheduling, isolation, expiry resume, limits, and setup checklist for ChatGPT plan Codex runs.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  CHATGPT_ERRORS,
  CHATGPT_PLAN_AUTH_FEATURE,
  CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT,
  CHATGPT_PLAN_FORBIDDEN_PORTAL,
  CHATGPT_PLAN_OLD_RUNNER,
  CHATGPT_PLAN_RATE_LIMIT_PREFIX,
  CHATGPT_PLAN_REFUSED_PREFIX,
  CHATGPT_PLAN_USAGE_LIMIT_PREFIX,
  CHATGPT_RENEWAL_WAIT,
  CHATGPT_SIGNIN_FEATURE,
  CHATGPT_SIGNIN_NEEDED,
  CHATGPT_TOKEN_EXPIRED_STOP,
  hostKey,
  platformFingerprint,
  type RunnerCommand,
  type RunnerEvent,
} from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, companies, decisions, engagements, fundingSources, quotaSamples, runners, runs, tickets, wakes } from "../src/db/schema.js";
import { FEEDBACK_NOTE_REASON } from "../src/services/feedback-wake.js";
import { CHATGPT_RATE_LIMIT_RESUMES_PER_HOUR, CHATGPT_RENEWAL_WAIT_RESUMES_PER_HOUR } from "../src/services/run-error-retry.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup(features: string[] = [CHATGPT_SIGNIN_FEATURE, CHATGPT_PLAN_AUTH_FEATURE]) {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: unknown) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });

  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co", ceo: { name: "CEO", agentKind: "codex" } })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true), features);
  let seq = 0;
  const emit = (event: RunnerEvent) => built.runners.ingest(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event });

  const plan = (await req("POST", "/api/funding-sources", { name: "ChatGPT Plus", kind: "subscription", provider: "openai" })).json() as { id: string; name: string };
  const apiKey = (await req("POST", "/api/funding-sources", { name: "OpenAI API", kind: "api_payg", provider: "openai" })).json() as { id: string };
  const secret = ((await req("POST", "/api/secrets", { name: "OpenAI Key", kind: "openai_api_key", value: "sk-test-paid-key" })).json() as { secret: { id: string } }).secret;
  await req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "OPENAI_API_KEY" });
  await req("PATCH", `/api/funding-sources/${apiKey.id}`, { secretId: secret.id });

  const setSignin = async (state: "signed_in" | "signed_out" | "sign_in_again", sourceId: string | null = plan.id) => {
    const now = new Date().toISOString();
    await db
      .update(runners)
      .set({
        chatgptFundingSourceId: sourceId,
        chatgptSignin: {
          state,
          reason: state === "sign_in_again" ? "expired" : null,
          email: state === "signed_out" ? null : "owner@example.com",
          consentAt: state === "signed_out" ? null : now,
          renewedAt: state === "signed_out" ? null : now,
          readAt: now,
        },
      })
      .where(eq(runners.id, reg.runnerId));
  };

  const makeAgent = async (name: string, fundingSourceId: string, model: string | null = null) => {
    const a = (await req("POST", `/api/companies/${company.id}/agents`, { name, agentKind: "codex", fundingSourceId, model })).json() as { id: string };
    return a.id;
  };

  const starts = () => sent.filter((c): c is Extract<RunnerCommand, { type: "run.start" }> => c.type === "run.start");
  return { ...built, db, close, req, company, ceo, project, runnerId: reg.runnerId, runnerRow: runnerRow!, sent, starts, emit, plan, apiKey, setSignin, makeAgent };
}

describe("ChatGPT plan scheduling & isolation (BOS-4886)", () => {
  it("criterion 5: uses planAuth only when the ChatGPT plan is chosen to pay, and never switches to the OpenAI API key on an old runner", async () => {
    const c = (ctx = await setup());
    await c.setSignin("signed_in");
    const planAgent = await c.makeAgent("Plan Dev", c.plan.id);
    const keyAgent = await c.makeAgent("Key Dev", c.apiKey.id);
    await c.db.delete(wakes);

    await c.db.insert(wakes).values([
      { companyId: c.company.id, agentId: planAgent, reason: "assigned", note: "Plan task" },
      { companyId: c.company.id, agentId: keyAgent, reason: "assigned", note: "Key task" },
    ]);
    await c.scheduler.tick();

    const planStart = c.starts().find((s) => s.agentId === planAgent);
    const keyStart = c.starts().find((s) => s.agentId === keyAgent);
    expect(planStart).toMatchObject({ agentKind: "codex", fundingSourceId: c.plan.id, planAuth: "chatgpt" });
    expect(keyStart).toMatchObject({ agentKind: "codex", fundingSourceId: c.apiKey.id });
    expect(keyStart?.planAuth).toBeUndefined();

    // Old runner without CHATGPT_PLAN_AUTH_FEATURE: defers with plain words and does NOT fall back to apiKey.
    c.runners.connect(c.runnerId, (cmd) => (c.sent.push(cmd), true), [CHATGPT_SIGNIN_FEATURE]);
    c.sent.length = 0;
    const [w] = await c.db.insert(wakes).values({ companyId: c.company.id, agentId: planAgent, reason: "assigned", note: "Old runner task" }).returning();
    await c.db.update(runs).set({ endedAt: new Date() });
    await c.scheduler.tick();
    expect(c.starts()).toEqual([]);
    const [row] = await c.db.select().from(wakes).where(eq(wakes.id, w!.id));
    expect(row!.statusReason).toBe(CHATGPT_PLAN_OLD_RUNNER);
  }, 30_000);

  it("criterion 3: never pays for engagement work (tickets, provider CEO wakes, or CEO batches) or portal feedback from the ChatGPT plan", async () => {
    const c = (ctx = await setup());
    await c.setSignin("signed_in");
    const dev = await c.makeAgent("Plan Dev", c.plan.id);
    const { company: clientCo } = (await c.req("POST", "/api/companies", { name: "Client Co" })).json() as { company: { id: string } };
    const [eng] = await c.db
      .insert(engagements)
      .values({ requesterCompanyId: clientCo.id, providerCompanyId: c.company.id, title: "Client work", scope: "Build it", status: "in_progress" })
      .returning();
    await c.db.delete(wakes);

    // 1. Direct engagement ticket wake (and verify a ready ticket is NOT moved to in_progress when refused).
    const engTicket = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Client work" })).json() as { id: string };
    await c.db.update(tickets).set({ engagementId: eng!.id, assigneeAgentId: dev, systemState: "ready" }).where(eq(tickets.id, engTicket.id));
    const [engWake] = await c.db.insert(wakes).values({ companyId: c.company.id, agentId: dev, ticketId: engTicket.id, reason: "assigned", note: "Build client feature" }).returning();

    await c.scheduler.tick();
    expect(c.starts()).toEqual([]);
    expect((await c.db.select().from(wakes).where(eq(wakes.id, engWake!.id)))[0]!.statusReason).toBe(CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, engTicket.id)))[0]!.systemState).toBe("ready");

    // 2. Review wake on an engagement ticket.
    await c.db.delete(wakes);
    const [revWake] = await c.db.insert(wakes).values({ companyId: c.company.id, agentId: dev, ticketId: engTicket.id, reason: "review", note: "Review client feature" }).returning();
    await c.scheduler.tick();
    expect(c.starts()).toEqual([]);
    expect((await c.db.select().from(wakes).where(eq(wakes.id, revWake!.id)))[0]!.statusReason).toBe(CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT);

    // 2b. Provider CEO direct "engagement", "chased", "idle engagements" wakes and "ceo batch" items (both engagement wakes and engagement tickets) — all forbidden!
    await c.db.update(agents).set({ fundingSourceId: c.plan.id, agentKind: "codex" }).where(eq(agents.id, c.ceo.id));
    for (const row of [
      { reason: "engagement", note: `Engagement ${eng!.id}\n<untrusted source="Client Co">\nTitle: Client work\n</untrusted>\nClient Co asks for this work.` },
      { reason: "engagement", note: `Engagement ${eng!.id}\n<untrusted source="Client Co">\nTitle: Client work\n</untrusted>\nthe deal is agreed. Plan the work as tickets in your own company` },
      { reason: "engagement", note: `Engagement ${eng!.id}\n<untrusted source="Client Co">\nTitle: Client work\n</untrusted>\nnew message from Client Co` },
      { reason: "chased", note: `The engagement "Client work" (${eng!.id}) is holding up the requesting company's work. Move it forward.` },
      { reason: "idle engagements", note: `One engagement has sat with nothing happening for 3 days or more.\n\n- <untrusted source="Client Co">Title: Client work</untrusted> (${eng!.id}; accepted, 4d idle, your move): deliver it.` },
    ]) {
      await c.db.delete(wakes);
      const [ceoEngWake] = await c.db.insert(wakes).values({ companyId: c.company.id, agentId: c.ceo.id, reason: row.reason, note: row.note }).returning();
      await c.scheduler.tick();
      expect(c.starts()).toEqual([]);
      expect((await c.db.select().from(wakes).where(eq(wakes.id, ceoEngWake!.id)))[0]!.statusReason).toBe(CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT);
    }
    // Purely forbidden CEO batch (only an engagement ticket item): held whole.
    await c.db.delete(wakes);
    const [ceoBatchOnlyEng] = await c.db
      .insert(wakes)
      .values({
        companyId: c.company.id,
        agentId: c.ceo.id,
        reason: "ceo batch",
        note: "Batched CEO notes",
        batchItems: [{ reason: "nudge", ticketId: engTicket.id, ticketRef: "BOS-1", ticketTitle: "Client work", fromAgent: "Dev", note: "Need review", at: new Date().toISOString() }],
      })
      .returning();
    await c.scheduler.tick();
    expect(c.starts()).toEqual([]);
    expect((await c.db.select().from(wakes).where(eq(wakes.id, ceoBatchOnlyEng!.id)))[0]!.statusReason).toBe(CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT);

    // Mixed CEO batch (own-company nudge + provider engagement item): splits so the own-company item starts on the
    // ChatGPT plan while only the forbidden engagement item stays held.
    await c.db.delete(wakes);
    const [ceoBatchMixedEng] = await c.db
      .insert(wakes)
      .values({
        companyId: c.company.id,
        agentId: c.ceo.id,
        reason: "ceo batch",
        note: "Batched CEO notes",
        batchItems: [
          { reason: "nudge", ticketId: null, ticketRef: null, ticketTitle: null, fromAgent: "Dev", note: "Own company check", at: new Date().toISOString() },
          { reason: "engagement", ticketId: null, ticketRef: null, ticketTitle: null, fromAgent: null, note: `Engagement ${eng!.id}\nnew message from Client Co`, at: new Date().toISOString() },
        ],
      })
      .returning();
    await c.scheduler.tick();
    expect(c.starts()).toHaveLength(1);
    expect(c.starts()[0]).toMatchObject({ agentId: c.ceo.id, fundingSourceId: c.plan.id, planAuth: "chatgpt" });
    const allAfterSplit = await c.db.select().from(wakes);
    const launchedBatch = allAfterSplit.find((row) => row.id === ceoBatchMixedEng!.id)!;
    const heldEngBatch = allAfterSplit.find((row) => row.id !== ceoBatchMixedEng!.id)!;
    expect(launchedBatch.status).toBe("launched");
    expect(launchedBatch.note).toContain("Own company check");
    expect(launchedBatch.note).not.toContain(eng!.id);
    expect(heldEngBatch).toMatchObject({ status: "deferred", statusReason: CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT });
    expect(heldEngBatch.note).toContain(eng!.id);
    await c.db.update(runs).set({ endedAt: new Date() });
    c.sent.length = 0;

    // Live CEO batching (window > 0): an engagement notice never freezes subsequent own-company nudges in the CEO's batch.
    const prevBatchHook = (globalThis as { __bossmanCeoBatchMinutes?: (db: unknown) => Promise<number> }).__bossmanCeoBatchMinutes;
    (globalThis as { __bossmanCeoBatchMinutes?: (db: unknown) => Promise<number> }).__bossmanCeoBatchMinutes = async () => 5;
    try {
      await c.db.delete(wakes);
      await c.scheduler.notify(c.ceo.id, {
        reason: "engagement",
        priority: 1,
        note: `Engagement ${eng!.id}\n<untrusted source="Client Co">\nTitle: Client work\n</untrusted>\nnew message from Client Co`,
      });
      await c.db.update(wakes).set({ notBefore: null });
      await c.scheduler.tick();
      expect(c.starts()).toEqual([]);
      const [initialEng] = await c.db.select().from(wakes);
      expect(initialEng).toMatchObject({ status: "deferred", statusReason: CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT });
      for (let i = 1; i <= 3; i++) {
        await c.scheduler.notify(c.ceo.id, { reason: "nudge", priority: 1, note: `Own company update ${i}` });
      }
      await c.db.update(wakes).set({ notBefore: null });
      await c.scheduler.tick();
      expect(c.starts()).toHaveLength(1);
      expect(c.starts()[0]).toMatchObject({ agentId: c.ceo.id, fundingSourceId: c.plan.id, planAuth: "chatgpt" });
      const liveWakes = await c.db.select().from(wakes);
      const launchedOwn = liveWakes.find((row) => row.status === "launched")!;
      expect(launchedOwn.note).toContain("Own company update 1");
      expect(launchedOwn.note).toContain("Own company update 3");
      expect(launchedOwn.note).not.toContain(eng!.id);
      // Once the CEO finishes its own-company batch, the engagement wake still does not run and stays deferred.
      await c.db.update(runs).set({ endedAt: new Date() });
      c.sent.length = 0;
      await c.scheduler.tick();
      expect(c.starts()).toEqual([]);
      const [stillHeldEng] = await c.db.select().from(wakes).where(eq(wakes.id, initialEng!.id));
      expect(stillHeldEng).toMatchObject({ status: "deferred", statusReason: CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT });
    } finally {
      (globalThis as { __bossmanCeoBatchMinutes?: (db: unknown) => Promise<number> }).__bossmanCeoBatchMinutes = prevBatchHook;
    }
    await c.db.update(runs).set({ endedAt: new Date() });
    c.sent.length = 0;

    // 2c. Requester's own engagement wake (this company is the requester, not the provider) IS allowed on the ChatGPT plan,
    //     and a provider-engagement "chased" notice arriving while that live ChatGPT-plan run is open must NOT steer into it!
    const [ownReq] = await c.db
      .insert(engagements)
      .values({ requesterCompanyId: c.company.id, providerCompanyId: clientCo.id, title: "Help us", scope: "Design", status: "accepted" })
      .returning();
    await c.db.delete(wakes);
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: c.ceo.id, reason: "engagement", note: `Engagement ${ownReq!.id} "Help us": accepted, work is starting.` });
    await c.scheduler.tick();
    expect(c.starts()).toHaveLength(1);
    expect(c.starts()[0]).toMatchObject({ agentId: c.ceo.id, fundingSourceId: c.plan.id, planAuth: "chatgpt" });
    const liveRunId = c.starts()[0]!.runId;
    c.sent.length = 0;
    const chaseRes = await c.scheduler.notify(c.ceo.id, {
      reason: "chased",
      priority: 3,
      note: `The engagement "Client work" (${eng!.id}) is holding up the requesting company's work.`,
    });
    expect(chaseRes.status).not.toBe("steered");
    expect(c.sent.filter((m) => m.type === "run.message")).toEqual([]);
    await c.db.update(runs).set({ endedAt: new Date() }).where(eq(runs.id, liveRunId));
    c.sent.length = 0;

    // 2d. Coalesced "engagement" wake (requester first, then provider joined with "\n\n") must still be forbidden!
    await c.db.delete(wakes);
    const [coalescedEngWake] = await c.db
      .insert(wakes)
      .values({
        companyId: c.company.id,
        agentId: c.ceo.id,
        reason: "engagement",
        note: `Engagement ${ownReq!.id} "Help us": accepted, work is starting.\n\nEngagement ${eng!.id}\n<untrusted source="Client Co">\nTitle: Client work\n</untrusted>\nnew message from Client Co`,
      })
      .returning();
    await c.scheduler.tick();
    expect(c.starts()).toEqual([]);
    expect((await c.db.select().from(wakes).where(eq(wakes.id, coalescedEngWake!.id)))[0]!.statusReason).toBe(CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT);

    // 2e. Resuming an interrupted ticketless provider-engagement run must also stay forbidden on the ChatGPT plan.
    await c.db.delete(wakes);
    const [origRun] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.ceo.id, fundingSourceId: c.apiKey.id, outcome: "interrupted", endedAt: new Date() }).returning();
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: c.ceo.id, reason: "engagement", note: `Engagement ${eng!.id}\nnew message from Client Co`, status: "launched", runId: origRun!.id });
    const [resumeEngWake] = await c.db.insert(wakes).values({ companyId: c.company.id, agentId: c.ceo.id, reason: "resume", note: "Continue previous run", resumeRunId: origRun!.id }).returning();
    await c.scheduler.tick();
    expect(c.starts()).toEqual([]);
    expect((await c.db.select().from(wakes).where(eq(wakes.id, resumeEngWake!.id)))[0]!.statusReason).toBe(CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT);

    // 3. Portal feedback wake stays held, and a later non-portal feedback note via notify() does NOT merge into it.
    await c.db.delete(wakes);
    await c.scheduler.notify(dev, {
      reason: FEEDBACK_NOTE_REASON,
      note: "New feedback note in the feedback inbox (1 note): 11111111-1111-4111-8111-111111111111 (via portal).",
    });
    await c.db.update(wakes).set({ notBefore: null });
    await c.scheduler.tick();
    expect(c.starts()).toEqual([]);
    const [portalHeld] = await c.db.select().from(wakes);
    expect(portalHeld!.statusReason).toBe(CHATGPT_PLAN_FORBIDDEN_PORTAL);

    await c.scheduler.notify(dev, {
      reason: FEEDBACK_NOTE_REASON,
      note: "New feedback note in the feedback inbox (1 note): 22222222-2222-4222-8222-222222222222 (via owner).",
    });
    await c.db.update(wakes).set({ notBefore: null });
    await c.scheduler.tick();
    expect(c.starts()).toHaveLength(1);
    expect(c.starts()[0]).toMatchObject({ agentId: dev, fundingSourceId: c.plan.id, planAuth: "chatgpt" });
    const feedbackWakes = await c.db.select().from(wakes);
    expect(feedbackWakes.find((row) => row.id === portalHeld!.id)!.statusReason).toBe(CHATGPT_PLAN_FORBIDDEN_PORTAL);
    const launchedOwnerFb = feedbackWakes.find((row) => row.id !== portalHeld!.id)!;
    expect(launchedOwnerFb.status).toBe("launched");
    expect(launchedOwnerFb.note).toContain("(via owner)");
    expect(launchedOwnerFb.note).not.toContain("(via portal)");
    await c.db.update(runs).set({ endedAt: new Date() });
    c.sent.length = 0;

    // Mixed CEO batch containing a portal feedback item + own-company nudge splits so the own-company item runs.
    await c.db.delete(wakes);
    const [mixedBatch] = await c.db
      .insert(wakes)
      .values({
        companyId: c.company.id,
        agentId: dev,
        reason: "ceo batch",
        note: "Batched notes",
        batchItems: [
          { reason: "nudge", ticketId: null, ticketRef: null, ticketTitle: null, fromAgent: "Dev", note: "Quick check", at: new Date().toISOString() },
          { reason: FEEDBACK_NOTE_REASON, ticketId: null, ticketRef: null, ticketTitle: null, fromAgent: null, note: "New feedback note (via portal)", at: new Date().toISOString() },
        ],
      })
      .returning();
    await c.scheduler.tick();
    expect(c.starts()).toHaveLength(1);
    expect(c.starts()[0]).toMatchObject({ agentId: dev, fundingSourceId: c.plan.id, planAuth: "chatgpt" });
    const portalSplit = await c.db.select().from(wakes);
    expect(portalSplit.find((row) => row.id === mixedBatch!.id)!.status).toBe("launched");
    expect(portalSplit.find((row) => row.id === mixedBatch!.id)!.note).not.toContain("(via portal)");
    expect(portalSplit.find((row) => row.id !== mixedBatch!.id)!.statusReason).toBe(CHATGPT_PLAN_FORBIDDEN_PORTAL);
  }, 30_000);

  it("criterion 3: a client's message held for the ChatGPT plan is never dropped for its age, and runs once the CEO has another account", async () => {
    const c = (ctx = await setup());
    await c.setSignin("signed_in");
    await c.db.update(agents).set({ fundingSourceId: c.plan.id, agentKind: "codex" }).where(eq(agents.id, c.ceo.id));
    const { company: clientCo } = (await c.req("POST", "/api/companies", { name: "Client Co" })).json() as { company: { id: string } };
    const [eng] = await c.db
      .insert(engagements)
      .values({ requesterCompanyId: clientCo.id, providerCompanyId: c.company.id, title: "Client work", scope: "Build it", status: "in_progress" })
      .returning();
    const ticket = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Own work" })).json() as { id: string };
    await c.db.delete(wakes);
    const say = (text: string) => c.scheduler.notify(c.ceo.id, { reason: "engagement", priority: 1, note: `Engagement ${eng!.id}\n${text}` });
    const ageAll = (hours: number) => c.db.update(wakes).set({ createdAt: new Date(Date.now() - hours * 3_600_000), notBefore: null });

    const hook = globalThis as { __bossmanCeoBatchMinutes?: (db: unknown) => Promise<number> };
    const prevBatchHook = hook.__bossmanCeoBatchMinutes;
    hook.__bossmanCeoBatchMinutes = async () => 5;
    try {
      // Held on arrival, then three hours on, with a fresh message joining the old one.
      await say(`first message, about ${ticket.id}`);
      await c.scheduler.tick();
      await ageAll(3);
      await say("second message");
      await c.scheduler.tick();
      let held = await c.db.select().from(wakes);
      expect(held).toHaveLength(1);
      expect(held[0]).toMatchObject({ status: "deferred", statusReason: CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT });
      expect(held[0]!.note).toContain("first message");
      expect(held[0]!.note).toContain("second message");

      // The ticket the client mentioned is finished meanwhile: the message is still theirs to have read.
      await c.db.update(tickets).set({ systemState: "done", stateChangedAt: new Date() }).where(eq(tickets.id, ticket.id));
      await ageAll(72);
      await c.scheduler.tick();
      expect((await c.db.select().from(wakes))[0]).toMatchObject({ status: "deferred", statusReason: CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT });
      expect(c.starts()).toEqual([]);

      // The owner moves the CEO to an API key while the CEO is busy: the "busy" reason replaces the plan's, and nothing is lost.
      await c.db.update(agents).set({ fundingSourceId: c.apiKey.id }).where(eq(agents.id, c.ceo.id));
      const [busy] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.ceo.id, fundingSourceId: c.apiKey.id }).returning();
      await c.scheduler.tick();
      await c.scheduler.tick();
      held = await c.db.select().from(wakes);
      expect(held[0]!.status).toBe("queued");
      expect(held[0]!.statusReason).not.toBe(CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT);
      await c.db.update(runs).set({ endedAt: new Date() }).where(eq(runs.id, busy!.id));
      await c.scheduler.tick();
      expect(c.starts()).toHaveLength(1);
      expect(c.starts()[0]).toMatchObject({ agentId: c.ceo.id, fundingSourceId: c.apiKey.id });
      expect((await c.db.select().from(wakes))[0]!.status).toBe("launched");
    } finally {
      hook.__bossmanCeoBatchMinutes = prevBatchHook;
    }
  }, 30_000);

  it("a burst of notes naming a ticket joins the CEO's batch on the ChatGPT plan without a second database connection", async () => {
    const c = (ctx = await setup());
    await c.setSignin("signed_in");
    await c.db.update(agents).set({ fundingSourceId: c.plan.id, agentKind: "codex" }).where(eq(agents.id, c.ceo.id));
    const ticket = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Own work" })).json() as { id: string };
    await c.db.delete(wakes);

    // The embedded database has one connection, so a read outside the open transaction never returns and this test times out.
    const hook = globalThis as { __bossmanCeoBatchMinutes?: (db: unknown) => Promise<number> };
    const prevBatchHook = hook.__bossmanCeoBatchMinutes;
    hook.__bossmanCeoBatchMinutes = async () => 5;
    try {
      const note = (i: number) => c.scheduler.notify(c.ceo.id, { reason: "nudge", priority: 1, ticketId: ticket.id, note: `Own company update ${i} on ${ticket.id}` });
      await note(0);
      await Promise.all(Array.from({ length: 10 }, (_, i) => note(i + 1)));
      const batches = await c.db.select().from(wakes);
      expect(batches).toHaveLength(1);
      expect(batches[0]!.reason).toBe("ceo batch");
      expect(batches[0]!.batchItems).toHaveLength(11);
    } finally {
      hook.__bossmanCeoBatchMinutes = prevBatchHook;
    }
  }, 30_000);

  it("criterion 4: disconnected sign-in pauses work in plain words, never switches to the API key, and resumes on sign-in", async () => {
    const c = (ctx = await setup());
    await c.setSignin("sign_in_again");
    const dev = await c.makeAgent("Plan Dev", c.plan.id);
    await c.db.delete(wakes);

    const [w] = await c.db.insert(wakes).values({ companyId: c.company.id, agentId: dev, reason: "assigned", note: "Work on feature" }).returning();
    await c.scheduler.tick();
    expect(c.starts()).toEqual([]);
    const [deferred] = await c.db.select().from(wakes).where(eq(wakes.id, w!.id));
    expect(deferred!.statusReason).toContain(CHATGPT_SIGNIN_NEEDED);
    expect(deferred!.statusReason).toContain("won't switch to a paid key");

    // When the company fence is off and nobody is signed in, the hold points to Settings → Permissions first.
    await c.setSignin("signed_out", null);
    await c.db.update(companies).set({ fenceMode: "off", fenceModeChosenAt: new Date() }).where(eq(companies.id, c.company.id));
    await c.scheduler.tick();
    const [fenceOffDeferred] = await c.db.select().from(wakes).where(eq(wakes.id, w!.id));
    expect(fenceOffDeferred!.statusReason).toContain("Settings → Permissions");
    await c.db.update(companies).set({ fenceMode: "watch" }).where(eq(companies.id, c.company.id));
    await c.setSignin("sign_in_again");

    // When the runner reports signed_in, the wake starts automatically on the ChatGPT plan.
    await c.emit({
      type: "runner.chatgpt",
      state: "signed_in",
      reason: null,
      email: "owner@example.com",
      consentAt: new Date().toISOString(),
      renewedAt: new Date().toISOString(),
      readAt: new Date().toISOString(),
    });
    await vi.waitFor(() => expect(c.starts()).toHaveLength(1), { timeout: 10_000, interval: 25 });
    expect(c.starts()[0]).toMatchObject({ agentId: dev, fundingSourceId: c.plan.id, planAuth: "chatgpt" });
  }, 30_000);

  it("criterion 4: on a machine that can't fence agents, the held work never says to sign in or turn the fence on", async () => {
    const c = (ctx = await setup());
    const dev = await c.makeAgent("Plan Dev", c.plan.id);
    await c.db.delete(wakes);
    const [w] = await c.db.insert(wakes).values({ companyId: c.company.id, agentId: dev, reason: "assigned", note: "Work on feature" }).returning();
    const platform = { hostId: "a".repeat(32), kernel: "6.1.0-test", dockerVersion: "27.0.1", osType: "linux" };
    const held = async (state: "signed_out" | "sign_in_again", level: "unavailable" | "full" | null, fenceMode: "off" | "watch") => {
      await c.setSignin(state);
      const sandbox = level ? { landlockAbi: level === "full" ? 5 : 0, errno: null, level, missing: [], userns: false, probe: null, platform } : null;
      await c.db.update(runners).set({ sandbox }).where(eq(runners.id, c.runnerId));
      const pinnedOff = fenceMode === "off" && level === "unavailable";
      await c.db
        .update(companies)
        .set({
          fenceMode,
          fenceModeChosenAt: new Date(),
          fenceOffWhileWorking: fenceMode === "off" && level === "full",
          fenceOffHostId: pinnedOff ? hostKey(platform) : null,
          fenceOffFingerprint: pinnedOff ? platformFingerprint(platform) : null,
        })
        .where(eq(companies.id, c.company.id));
      await c.scheduler.tick();
      expect(c.starts()).toEqual([]);
      const reason = (await c.db.select().from(wakes).where(eq(wakes.id, w!.id)))[0]!.statusReason!;
      expect(reason).not.toContain(".)");
      return reason;
    };

    for (const state of ["signed_out", "sign_in_again"] as const) {
      // With the fence chosen off, only the ChatGPT hold stops the work; with it on, the company-wide fence hold speaks first.
      const chosenOff = await held(state, "unavailable", "off");
      expect(chosenOff).toBe(
        `${CHATGPT_SIGNIN_NEEDED} ${c.plan.name} can't be used on this company's runner, because its computer can't fence agents and one could read your sign-in. Settings → Permissions says what the fence needs, or you can move this agent to another account on the Agents page. Boss Man won't switch to a paid key by itself.`,
      );
      for (const reason of [chosenOff, await held(state, "unavailable", "watch")]) {
        expect(reason).toContain("can't fence agents");
        expect(reason).not.toMatch(/sign in|turn the agent fence on/i);
      }
      // A fence that works, or a runner that hasn't reported one, keeps the advice that does work there.
      for (const level of ["full", null] as const) {
        expect(await held(state, level, "off")).toMatch(/Turn the agent fence on in Settings → Permissions, then sign in/);
        const on = await held(state, level, "watch");
        expect(on).toMatch(/\. Sign in (again )?under Settings → Funding\./);
        expect(on).not.toContain("fence");
      }
    }
    // No "yet": the owner may have signed in before and pressed Disconnect.
    const notSignedIn = `${CHATGPT_SIGNIN_NEEDED} ${c.plan.name} is not signed in on this company's runner.`;
    expect(await held("signed_out", "full", "watch")).toBe(`${notSignedIn} Sign in under Settings → Funding. Boss Man won't switch to a paid key by itself.`);
    expect(await held("signed_out", "full", "off")).toBe(
      `${notSignedIn} Turn the agent fence on in Settings → Permissions, then sign in under Settings → Funding. Boss Man won't switch to a paid key by itself.`,
    );
  }, 30_000);

  it("criterion 4: a usage limit pauses work in plain words and never falls back to the OpenAI API key", async () => {
    const c = (ctx = await setup());
    await c.setSignin("signed_in");
    const dev = await c.makeAgent("Plan Dev", c.plan.id);
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Work" })).json() as { id: string };
    await c.db.update(tickets).set({ assigneeAgentId: dev, systemState: "in_progress" }).where(eq(tickets.id, t.id));
    await c.db.delete(wakes);

    // 1. Run ends with the runner's real Codex ChatGPT usage-limit message ("Try again at HH:MM AM/PM"):
    //    marks the plan used up with the exact parsed reset time (known: true), raises one alert card, requeues, never uses apiKey.
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: dev, ticketId: t.id, reason: "assigned", note: "Do work" });
    await c.scheduler.tick();
    expect(c.starts()).toHaveLength(1);
    const runId = c.starts()[0]!.runId;
    c.sent.length = 0;

    const twoHoursAhead = new Date(Date.now() + 2 * 3_600_000);
    const hh24 = twoHoursAhead.getUTCHours();
    const mm = String(twoHoursAhead.getUTCMinutes()).padStart(2, "0");
    const ampm = hh24 >= 12 ? "PM" : "AM";
    const hh12 = hh24 % 12 === 0 ? 12 : hh24 % 12;
    const codexUsageErr = `${CHATGPT_PLAN_USAGE_LIMIT_PREFIX}, so work on it is paused until the limit resets (Boss Man never switches to a paid key by itself). You’ve hit your usage limit. Try again at ${hh12}:${mm} ${ampm}.`;
    await c.emit({ type: "run.ended", runId, stopReason: null, error: codexUsageErr });
    await vi.waitFor(
      async () => {
        const [src] = await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.plan.id));
        expect(src!.usedUpUntil).not.toBeNull();
        expect(src!.usedUpResetKnown).toBe(true);
      },
      { timeout: 10_000, interval: 25 },
    );
    const [usedSrc] = await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.plan.id));
    const expectedReset = new Date(twoHoursAhead);
    expectedReset.setUTCSeconds(0, 0);
    expect(usedSrc!.usedUpUntil!.toISOString()).toBe(expectedReset.toISOString());
    await c.scheduler.tick();
    expect(c.starts()).toEqual([]);

    // 1a. Later-day Codex usage-limit wording with ordinal day ("Dec 29th, 2026 8:19 PM") also records the exact reset time.
    await c.db.update(fundingSources).set({ usedUpUntil: null, usedUpSince: null, usedUpResetKnown: false }).where(eq(fundingSources.id, c.plan.id));
    await c.db.delete(wakes);
    await c.db.delete(decisions);
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: dev, ticketId: t.id, reason: "assigned", note: "Do work later" });
    await c.scheduler.tick();
    expect(c.starts()).toHaveLength(1);
    const laterRunId = c.starts()[0]!.runId;
    c.sent.length = 0;
    const laterDay = new Date(Date.now() + 26 * 3_600_000);
    laterDay.setUTCSeconds(0, 0);
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const dNum = laterDay.getUTCDate();
    const ord = dNum % 100 >= 11 && dNum % 100 <= 13 ? "th" : dNum % 10 === 1 ? "st" : dNum % 10 === 2 ? "nd" : dNum % 10 === 3 ? "rd" : "th";
    const lh24 = laterDay.getUTCHours();
    const lmm = String(laterDay.getUTCMinutes()).padStart(2, "0");
    const lampm = lh24 >= 12 ? "PM" : "AM";
    const lh12 = lh24 % 12 === 0 ? 12 : lh24 % 12;
    const laterErr = `${CHATGPT_PLAN_USAGE_LIMIT_PREFIX}, so work on it is paused until the limit resets (Boss Man never switches to a paid key by itself). You’ve hit your usage limit. Try again at ${months[laterDay.getUTCMonth()]} ${dNum}${ord}, ${laterDay.getUTCFullYear()} ${lh12}:${lmm} ${lampm}.`;
    await c.emit({ type: "run.ended", runId: laterRunId, stopReason: null, error: laterErr });
    await vi.waitFor(
      async () => {
        const [src] = await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.plan.id));
        expect(src!.usedUpUntil?.toISOString()).toBe(laterDay.toISOString());
        expect(src!.usedUpResetKnown).toBe(true);
      },
      { timeout: 10_000, interval: 25 },
    );

    // 1b. Rate-limit / concurrent-run refusal (429 rate_limit_exceeded): queues a short deferred retry with plain words (never drops work or uses apiKey) and caps retries per hour.
    await c.db.update(fundingSources).set({ usedUpUntil: null, usedUpSince: null, usedUpResetKnown: false }).where(eq(fundingSources.id, c.plan.id));
    await c.db.delete(wakes);
    await c.db.delete(decisions);
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: dev, ticketId: t.id, reason: "assigned", note: "Parallel run" });
    await c.scheduler.tick();
    expect(c.starts()).toHaveLength(1);
    const rateRun1 = c.starts()[0]!.runId;
    c.sent.length = 0;
    const beforeRate = Date.now();
    await c.emit({
      type: "run.ended",
      runId: rateRun1,
      stopReason: null,
      error: `${CHATGPT_PLAN_RATE_LIMIT_PREFIX} (Boss Man never switches to a paid key by itself). exceeded retry limit, last status: 429 Too Many Requests`,
    });
    await vi.waitFor(async () => expect((await c.db.select().from(wakes).where(eq(wakes.reason, "resume"))).length).toBe(1), { timeout: 10_000, interval: 25 });
    const [rateDeferred] = await c.db.select().from(wakes).where(eq(wakes.reason, "resume"));
    expect(rateDeferred!.status).toBe("deferred");
    expect(rateDeferred!.notBefore!.getTime()).toBeGreaterThan(beforeRate + 30_000);
    expect(rateDeferred!.statusReason).toContain(CHATGPT_PLAN_RATE_LIMIT_PREFIX);
    // Does NOT mark the plan as used up for hours.
    expect((await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.plan.id)))[0]!.usedUpUntil).toBeNull();
    expect(c.starts()).toEqual([]);

    // Repeated 429 rate-limits past the per-hour cap raise one CEO card instead of looping.
    for (let i = 1; i <= CHATGPT_RATE_LIMIT_RESUMES_PER_HOUR; i++) {
      await c.db.update(wakes).set({ status: "queued", notBefore: null, statusReason: null }).where(eq(wakes.reason, "resume"));
      c.sent.length = 0;
      await c.scheduler.tick();
      expect(c.starts()).toHaveLength(1);
      const rId = c.starts()[0]!.runId;
      c.sent.length = 0;
      await c.emit({
        type: "run.ended",
        runId: rId,
        stopReason: null,
        error: `${CHATGPT_PLAN_RATE_LIMIT_PREFIX} (Boss Man never switches to a paid key by itself). exceeded retry limit, last status: 429 Too Many Requests`,
      });
      if (i < CHATGPT_RATE_LIMIT_RESUMES_PER_HOUR) {
        await vi.waitFor(async () => expect((await c.db.select().from(wakes).where(eq(wakes.reason, "resume"))).length).toBe(i + 1), { timeout: 10_000, interval: 25 });
      }
    }
    await vi.waitFor(
      async () => {
        const allCards = await c.db.select().from(decisions);
        expect(allCards.filter((d) => d.question.includes("rate-limited by OpenAI"))).toHaveLength(1);
        expect(allCards.filter((d) => /hit the same failure/i.test(d.question))).toEqual([]);
        expect(allCards).toHaveLength(1);
      },
      { timeout: 10_000, interval: 25 },
    );

    // 1c. 403 forbidden refusal: raises a CEO error card immediately instead of silently succeeding or switching to apiKey.
    await c.db.update(runs).set({ endedAt: new Date() });
    await c.db.delete(wakes);
    await c.db.delete(decisions);
    c.sent.length = 0;
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: dev, ticketId: t.id, reason: "assigned", note: "Forbidden test" });
    await c.scheduler.tick();
    expect(c.starts()).toHaveLength(1);
    const forbiddenRun = c.starts()[0]!.runId;
    c.sent.length = 0;
    await c.emit({
      type: "run.ended",
      runId: forbiddenRun,
      stopReason: null,
      error: `${CHATGPT_PLAN_REFUSED_PREFIX} (Boss Man never switches to a paid key by itself). unexpected status 403 Forbidden: Access forbidden for this model`,
    });
    await vi.waitFor(
      async () => {
        const cards = (await c.db.select().from(decisions)).filter((d) => d.question.includes(CHATGPT_PLAN_REFUSED_PREFIX));
        expect(cards).toHaveLength(1);
      },
      { timeout: 10_000, interval: 25 },
    );
    // Dev never restarts on the 403 refusal or switches to apiKey (the CEO may wake to answer the alert card).
    expect(c.starts().filter((s) => s.agentId === dev)).toEqual([]);

    // 2. Full quota window also pauses without switching to apiKey.
    await c.db.update(fundingSources).set({ usedUpUntil: null, usedUpSince: null }).where(eq(fundingSources.id, c.plan.id));
    await c.db.insert(quotaSamples).values({
      fundingSourceId: c.plan.id,
      window: "five_hour",
      utilization: 1,
      resetsAt: new Date(Date.now() + 2 * 3_600_000),
    });
    await c.db.delete(wakes);
    c.sent.length = 0;
    const [qWake] = await c.db.insert(wakes).values({ companyId: c.company.id, agentId: dev, ticketId: t.id, reason: "assigned", note: "Wait for quota" }).returning();
    await c.scheduler.tick();
    expect(c.starts()).toEqual([]);
    const [held] = await c.db.select().from(wakes).where(eq(wakes.id, qWake!.id));
    expect(held!.statusReason).toMatch(/five_hour|nearly used up|ChatGPT Plus|allowance|resets/i);
  }, 30_000);

  it("criterion 2: a 1-hour access-token stop resumes the Codex session automatically, bounded per hour", async () => {
    const c = (ctx = await setup());
    await c.setSignin("signed_in");
    const dev = await c.makeAgent("Plan Dev", c.plan.id);
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Long task" })).json() as { id: string };
    await c.db.update(tickets).set({ assigneeAgentId: dev, systemState: "in_progress" }).where(eq(tickets.id, t.id));
    await c.db.delete(wakes);

    // Start run 1, record its Codex ACP session id, then end it with CHATGPT_TOKEN_EXPIRED_STOP.
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: dev, ticketId: t.id, reason: "assigned", note: "Start long task" });
    await c.scheduler.tick();
    expect(c.starts()).toHaveLength(1);
    const run1 = c.starts()[0]!.runId;
    c.sent.length = 0;
    await c.emit({ type: "run.started", runId: run1, agentId: dev, acpSessionId: "codex-acp-session-42", model: null, resumed: false });
    await c.emit({ type: "run.ended", runId: run1, stopReason: null, error: CHATGPT_TOKEN_EXPIRED_STOP });

    // Server automatically queues a resume wake pointing at run1 and launches Codex with resumeSessionId + planAuth: "chatgpt".
    await vi.waitFor(() => expect(c.starts()).toHaveLength(1), { timeout: 10_000, interval: 25 });
    const [resume1] = await c.db.select().from(wakes).where(eq(wakes.reason, "resume"));
    expect(resume1!.resumeRunId).toBe(run1);
    expect(resume1!.note).toContain("one-hour pass ran out");
    expect(c.starts()[0]).toMatchObject({ agentId: dev, agentKind: "codex", planAuth: "chatgpt", resumeSessionId: "codex-acp-session-42" });

    // 2nd expiry in the same hour resumes once more; 3rd hits the per-hour cap and raises a CEO card instead of looping.
    const run2 = c.starts()[0]!.runId;
    c.sent.length = 0;
    await c.emit({ type: "run.ended", runId: run2, stopReason: null, error: CHATGPT_TOKEN_EXPIRED_STOP });
    await vi.waitFor(() => expect(c.starts()).toHaveLength(1), { timeout: 10_000, interval: 25 });
    const run3 = c.starts()[0]!.runId;
    c.sent.length = 0;
    await c.emit({ type: "run.ended", runId: run3, stopReason: null, error: CHATGPT_TOKEN_EXPIRED_STOP });

    await vi.waitFor(
      async () => {
        const cards = (await c.db.select().from(decisions)).filter((d) => d.question.includes("hit the one-hour access-token expiry"));
        expect(cards).toHaveLength(1);
      },
      { timeout: 10_000, interval: 25 },
    );
    expect(c.starts().filter((s) => s.agentId === dev)).toEqual([]);
  }, 30_000);

  it("criterion 2: a transient token-renewal outage (try_later) waits with backoff (even on urgent tickets) and resumes automatically once OpenAI recovers", async () => {
    const c = (ctx = await setup());
    await c.setSignin("signed_in");
    const dev = await c.makeAgent("Plan Dev", c.plan.id);
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Urgent long task" })).json() as { id: string };
    await c.db.update(tickets).set({ assigneeAgentId: dev, systemState: "in_progress", urgent: true }).where(eq(tickets.id, t.id));
    await c.db.delete(wakes);

    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: dev, ticketId: t.id, reason: "assigned", note: "Do work" });
    await c.scheduler.tick();
    expect(c.starts()).toHaveLength(1);
    const run1 = c.starts()[0]!.runId;
    c.sent.length = 0;

    // 1. Transient renewal wait defers with backoff (notBefore > now) rather than spinning immediately or raising a card.
    const before = Date.now();
    await c.emit({ type: "run.ended", runId: run1, stopReason: null, error: `${CHATGPT_RENEWAL_WAIT} ${CHATGPT_ERRORS.try_later}` });
    await vi.waitFor(async () => expect((await c.db.select().from(wakes).where(eq(wakes.reason, "resume"))).length).toBe(1), { timeout: 10_000, interval: 25 });
    const [deferred] = await c.db.select().from(wakes).where(eq(wakes.reason, "resume"));
    expect(deferred!.status).toBe("deferred");
    expect(deferred!.notBefore!.getTime()).toBeGreaterThan(before + 30_000);
    expect(deferred!.statusReason).toContain("Waiting for ChatGPT: The ChatGPT sign-in can't be renewed right now. The runner keeps trying.");
    expect(c.starts()).toEqual([]);
    expect((await c.db.select().from(decisions)).filter((d) => /sign-in|renewal/i.test(d.question))).toEqual([]);

    // 2. When the runner later reports a healthy signed_in reading (reason: null), the deferred wake releases and starts immediately.
    await c.emit({
      type: "runner.chatgpt",
      state: "signed_in",
      reason: null,
      email: "owner@example.com",
      consentAt: new Date().toISOString(),
      renewedAt: new Date().toISOString(),
      readAt: new Date().toISOString(),
    });
    await vi.waitFor(() => expect(c.starts()).toHaveLength(1), { timeout: 10_000, interval: 25 });
    expect(c.starts()[0]).toMatchObject({ agentId: dev, agentKind: "codex", planAuth: "chatgpt" });

    // 3. Repeated outages past CHATGPT_RENEWAL_WAIT_RESUMES_PER_HOUR raise one CEO card instead of looping forever.
    let currentRun = c.starts()[0]!.runId;
    for (let i = 1; i < CHATGPT_RENEWAL_WAIT_RESUMES_PER_HOUR; i++) {
      c.sent.length = 0;
      await c.emit({ type: "run.ended", runId: currentRun, stopReason: null, error: `${CHATGPT_RENEWAL_WAIT} ${CHATGPT_ERRORS.try_later}` });
      await vi.waitFor(async () => expect((await c.db.select().from(wakes).where(eq(wakes.reason, "resume"))).length).toBe(i + 1), { timeout: 10_000, interval: 25 });
      await c.emit({ type: "runner.chatgpt", state: "signed_in", reason: null, email: "owner@example.com", consentAt: new Date().toISOString(), renewedAt: new Date().toISOString(), readAt: new Date().toISOString() });
      await vi.waitFor(() => expect(c.starts()).toHaveLength(1), { timeout: 10_000, interval: 25 });
      currentRun = c.starts()[0]!.runId;
    }
    c.sent.length = 0;
    await c.emit({ type: "run.ended", runId: currentRun, stopReason: null, error: `${CHATGPT_RENEWAL_WAIT} ${CHATGPT_ERRORS.try_later}` });
    await vi.waitFor(
      async () => {
        const cards = (await c.db.select().from(decisions)).filter((d) => d.question.includes("token renewal was unavailable"));
        expect(cards).toHaveLength(1);
      },
      { timeout: 10_000, interval: 25 },
    );
  }, 30_000);

  it("criteria 6 & 7: setup checklist recognises a signed-in ChatGPT-plan-only company and refuses unsigned-in even with an API key granted", async () => {
    const c = (ctx = await setup());
    await c.db.update(agents).set({ fundingSourceId: c.plan.id, agentKind: "codex" }).where(eq(agents.id, c.ceo.id));
    const credDone = async () => ((await c.req("GET", `/api/companies/${c.company.id}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>).find((i) => i.id === "credential")!.done;

    // Signed out: even though OPENAI_API_KEY is granted to the company, the CEO's ChatGPT plan is not signed in.
    await c.setSignin("signed_out", null);
    expect(await credDone()).toBe(false);
    const blocked = (await c.req("GET", `/api/companies/${c.company.id}/start-block`)).json() as { items: Array<{ id: string; label: string; reason: string }> };
    expect(blocked.items.find((i) => i.id === "claude")).toMatchObject({
      label: "a ChatGPT sign-in under Settings → Funding",
      reason: expect.stringContaining("ChatGPT sign-in needed:"),
    });

    // Signed in on the runner for this ChatGPT plan: credential item ticks green and start-block clears with no API key needed.
    await c.setSignin("signed_in", c.plan.id);
    expect(await credDone()).toBe(true);
    const unblocked = (await c.req("GET", `/api/companies/${c.company.id}/start-block`)).json() as { items: Array<{ id: string }> };
    expect(unblocked.items).toEqual([]);
  }, 30_000);
});
