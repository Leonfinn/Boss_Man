// BOS-4468 (T2 of BOS-4433): at the work-in-hand limit:
// 1. Held tickets show a live "Starts when…" line naming what frees a place (Board and Ticket page).
// 2. Builders at their work-in-hand limit count as full in the CEO's idle-agent prompt and supply alarm,
//    and Ready tickets held by the work-in-hand limit do not trigger "Nothing is running".
// 3. The Board, Workflow report, and Settings return work in hand, the limit, and merges per day,
//    and the go-live / at-limit pause line explains why starts pause and when they resume.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  formatMergedPerDay,
  inHandStartsWhenFull,
  inHandStartsWhenShort,
  startHoldFull,
  startHoldShort,
  workInHandPauseLine,
  workInHandSettingsLine,
  type RunnerCommand,
  type SandboxReport,
  type StartHold,
  type WorkInHandReport,
  type WorkInHandSummary,
} from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, runs, settings, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { nothingRunningFacts } from "../src/services/idle-slots-alert.js";
import { IDLE_AGENTS_REASON } from "../src/services/scheduler.js";
import { readSupply } from "../src/services/stuck-ledger-supply.js";
import { signedInOwner } from "./helpers/owner-session.js";

const DAY_MS = 86_400_000;
const MIN_MS = 60_000;
const PLATFORM = { kernel: "6.1.0-test", dockerVersion: "27.0.1", osType: "linux" };
const OK_SANDBOX: SandboxReport = {
  landlockAbi: 6,
  errno: null,
  level: "full",
  missing: [],
  userns: false,
  probe: true,
  guard: { state: "on", reason: "refused at once", errno: null, ms: 2 },
  platform: PLATFORM,
};

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  // Derive today's date at 12:00 UTC (never a fixed calendar date, and away from midnight UTC so merges 60s earlier stay in today's bucket).
  const now = new Date();
  let clock = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 12, 0, 0));
  const advance = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };
  const { db, close } = await openPglite();
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    workspaceRoot: "/ws",
    requireRunnerProof: true,
    now: () => clock,
  });
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  const { secret } = (await req("POST", "/api/secrets", { name: "Claude Key", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json() as { secret: { id: string } };
  await req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
  const plan = (await req("POST", "/api/funding-sources", { name: "Claude Plan", kind: "subscription", provider: "anthropic", secretId: secret.id })).json() as { id: string };
  await req("PATCH", `/api/agents/${ceo.id}`, { fundingSourceId: plan.id, agentKind: "claude", model: "claude-sonnet-4-5" });
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  built.runners.connect(reg.runnerId, (c: RunnerCommand) => c.type === "run.start", ["fence"]);
  await built.runners.recordSandbox(reg.runnerId, OK_SANDBOX, clock);

  const hire = async (name: string, template = "engineer") => {
    const a = (await req("POST", `/api/companies/${company.id}/agents`, { name })).json() as { id: string };
    await db.update(agents).set({ template, role: "worker", fundingSourceId: plan.id, agentKind: "claude", model: "claude-sonnet-4-5" }).where(eq(agents.id, a.id));
    return a;
  };
  let num = 100;
  const ticket = async (title: string, state: typeof tickets.$inferInsert["systemState"], assigneeAgentId: string | null, extra: Partial<typeof tickets.$inferInsert> = {}) => {
    const started = state === "in_progress" || state === "review" || state === "blocked";
    const [row] = await db
      .insert(tickets)
      .values({
        companyId: company.id,
        projectId: project.id,
        title,
        number: ++num,
        systemState: state,
        assigneeAgentId,
        firstStartedAt: started ? new Date(clock.getTime() - 2 * 3_600_000) : null,
        stateChangedAt: new Date(clock.getTime() - 60 * MIN_MS),
        lastActivityAt: new Date(clock.getTime() - 60 * MIN_MS),
        ...extra,
      })
      .returning();
    return row!;
  };
  const setInHandLimits = (value: { agent: number; company: number; kept: number }) =>
    db.insert(settings).values({ key: "work_in_hand_limits", value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  const board = async () =>
    (await req("GET", `/api/projects/${project.id}/board`)).json() as {
      workInHand: WorkInHandSummary;
      columns: Array<{ tickets: Array<{ id: string; startHold?: StartHold | null }> }>;
    };
  const detail = async (id: string) => (await req("GET", `/api/tickets/${id}`)).json() as { startHold?: StartHold | null };
  await db.delete(wakes);
  return { ...built, db, close, req, company, ceo, project, get clock() { return clock; }, advance, hire, ticket, setInHandLimits, board, detail };
}

describe("Criterion 1: held ticket shows a live 'starts when' line naming what frees a place", () => {
  it("names the ticket closest to landing on Board and Ticket page, and clears live once one merges", async () => {
    const c = (ctx = await setup());
    await c.setInHandLimits({ agent: 2, company: 40, kept: 3 });
    const geoff = await c.hire("Geoffrey");
    // Two tickets in hand: one blocked, one in review (closest to landing).
    const blockedT = await c.ticket("Blocked work", "blocked", geoff.id);
    const reviewT = await c.ticket("Review work", "review", geoff.id);
    const held = await c.ticket("Waiting in Ready", "ready", geoff.id);

    const b1 = await c.board();
    const card1 = b1.columns.flatMap((col) => col.tickets).find((t) => t.id === held.id);
    expect(card1?.startHold?.code).toBe("hand_agent");
    expect(card1?.startHold?.inHand).toMatchObject({ full: "agent", count: 2, limit: 2, nextRef: `APP-${reviewT.number}` });
    expect(startHoldShort(card1!.startHold!)).toBe(`Can start when one of Geoffrey's 2 tickets in hand finishes (APP-${reviewT.number} looks closest)`);
    const d1 = await c.detail(held.id);
    expect(d1.startHold?.code).toBe("hand_agent");
    expect(startHoldFull(d1.startHold!)).toBe(`Geoffrey has 2 tickets in hand (limit 2). This can start by itself when one of them is merged, done or cancelled. APP-${reviewT.number} looks closest.`);

    // If a merge check is queued on the blocked ticket? No, test priority: an active merge check wins over review.
    await c.db.insert(checkJobs).values({
      companyId: c.company.id,
      projectId: c.project.id,
      ticketId: blockedT.id,
      kind: "merge",
      scope: "full",
      state: "running",
      commit: "a".repeat(40),
      tree: "a".repeat(40),
    });
    const bMerge = await c.board();
    const cardMerge = bMerge.columns.flatMap((col) => col.tickets).find((t) => t.id === held.id);
    expect(startHoldShort(cardMerge!.startHold!)).toContain(`APP-${blockedT.number}`);

    // Once the review ticket merges, Geoffrey drops to 1 of 2 and the work-in-hand hold clears live.
    await c.db.update(tickets).set({ mergedAt: c.clock, systemState: "done" }).where(eq(tickets.id, reviewT.id));
    const b2 = await c.board();
    const card2 = b2.columns.flatMap((col) => col.tickets).find((t) => t.id === held.id);
    expect(card2?.startHold?.code).not.toBe("hand_agent");
    expect((await c.detail(held.id)).startHold?.code).not.toBe("hand_agent");
  });

  it("names the kept place when a kept-mark ticket is held, and names the company limit when the company is full", async () => {
    const c = (ctx = await setup());
    await c.setInHandLimits({ agent: 2, company: 4, kept: 1 });
    const ann = await c.hire("Ann");
    const bob = await c.hire("Bob");
    const t1 = await c.ticket("Ann review", "review", ann.id);
    await c.ticket("Ann blocked", "blocked", ann.id);
    const keptTicket = await c.ticket("Ann kept urgent", "in_progress", ann.id, { keptPlace: true, urgent: true, keptMarkBy: "owner", keptMarkAt: c.clock });
    const heldUrgent = await c.ticket("Second urgent", "ready", ann.id, { urgent: true, keptMarkBy: "owner", keptMarkAt: c.clock });
    const heldCompany = await c.ticket("Bob ordinary", "ready", bob.id);

    const b = await c.board();
    const urgentCard = b.columns.flatMap((col) => col.tickets).find((t) => t.id === heldUrgent.id);
    // Both Ann and the company are full, and both Ann's kept place and the company's 1 kept place are taken by keptTicket.
    expect(urgentCard?.startHold?.code).toBe("hand_agent");
    expect(startHoldShort(urgentCard!.startHold!)).toBe(`Can start when APP-${keptTicket.number} finishes`);
    expect(startHoldFull(urgentCard!.startHold!)).toBe(
      `Ann has 3 tickets in hand (limit 2, plus 1 extra for urgent work, used by APP-${keptTicket.number}), and App Co has 3 (limit 4, with 1 place kept for urgent work, in use). This can start by itself when APP-${keptTicket.number} is merged, done or cancelled, or once fewer than 3 are in hand and any 2 of Ann's 3 have finished.`,
    );

    // Bob has 0 in hand, so only the company is full (3 in hand against limit 4 with 1 kept, ordinary limit 3).
    const companyCard = b.columns.flatMap((col) => col.tickets).find((t) => t.id === heldCompany.id);
    expect(companyCard?.startHold?.code).toBe("hand_company");
    expect(startHoldShort(companyCard!.startHold!)).toBe(`Can start when one of the 3 tickets in hand finishes (APP-${t1.number} looks closest)`);
    expect(startHoldFull(companyCard!.startHold!)).toBe(
      `App Co has 3 tickets in hand (limit 4, with 1 place kept for urgent work). This can start by itself when one of them is merged, done or cancelled. APP-${t1.number} looks closest.`,
    );
  });

  it("names both limits when the agent and the company are both full (ordinary and kept tickets)", async () => {
    const c = (ctx = await setup());
    await c.setInHandLimits({ agent: 2, company: 4, kept: 1 });
    const geoff = await c.hire("Geoffrey");
    const kit = await c.hire("Kit");
    // Company has 6 in hand (limit 4, 1 kept -> ordinaryLimit 3); Geoffrey has 4 (limit 2); Kit has 2 (limit 2), including the 1 company kept place.
    await c.ticket("Geoff 1", "review", geoff.id);
    await c.ticket("Geoff 2", "in_progress", geoff.id);
    await c.ticket("Geoff 3", "blocked", geoff.id);
    await c.ticket("Geoff 4", "blocked", geoff.id);
    await c.ticket("Kit 1", "blocked", kit.id);
    const kitKept = await c.ticket("Kit kept", "in_progress", kit.id, { keptPlace: true, urgent: true, keptMarkBy: "owner", keptMarkAt: c.clock });

    // Ordinary ticket for Geoffrey: BOTH company (6 >= 3) and Geoffrey (4 >= 2) are over their limits.
    const ordinaryBoth = await c.ticket("Ordinary both full", "ready", geoff.id);
    // Kept ticket for Geoffrey: Geoffrey has no kept ticket of his own, but all company kept places are taken AND both Geoffrey and company are full.
    const keptCompanyTaken = await c.ticket("Kept company taken", "ready", geoff.id, { urgent: true, keptMarkBy: "owner", keptMarkAt: c.clock });
    // Kept ticket for Kit: Kit's own kept place is taken AND all company kept places are taken AND both are full.
    const keptAgentTaken = await c.ticket("Kept agent taken", "ready", kit.id, { urgent: true, keptMarkBy: "owner", keptMarkAt: c.clock });

    const b = await c.board();
    const cards = b.columns.flatMap((col) => col.tickets);

    const ordCard = cards.find((t) => t.id === ordinaryBoth.id);
    expect(ordCard?.startHold?.code).toBe("hand_company");
    expect(ordCard?.startHold?.inHand?.alsoAgent).toMatchObject({ count: 4, limit: 2 });
    expect(startHoldShort(ordCard!.startHold!)).toBe("Can start when fewer than 3 tickets are in hand (now 6) and 3 of Geoffrey's 4 finish");
    expect(startHoldFull((await c.detail(ordinaryBoth.id)).startHold!)).toBe(
      "App Co has 6 tickets in hand (limit 4, with 1 place kept for urgent work), and Geoffrey has 4 (limit 2). This can start by itself once fewer than 3 are in hand and 3 of Geoffrey's are merged, done or cancelled.",
    );

    const keptCoCard = cards.find((t) => t.id === keptCompanyTaken.id);
    expect(keptCoCard?.startHold?.code).toBe("hand_company");
    expect(keptCoCard?.startHold?.inHand?.alsoAgent).toMatchObject({ count: 4, limit: 2 });
    expect(startHoldShort(keptCoCard!.startHold!)).toBe(`Can start when APP-${kitKept.number} finishes`);
    expect(startHoldFull((await c.detail(keptCompanyTaken.id)).startHold!)).toBe(
      `App Co has 6 tickets in hand (limit 4), Geoffrey has 4 (limit 2), and the 1 place for urgent work is in use. This can start by itself when APP-${kitKept.number} is merged, done or cancelled, or once fewer than 3 are in hand and 3 of Geoffrey's 4 have finished.`,
    );

    const keptAgCard = cards.find((t) => t.id === keptAgentTaken.id);
    expect(keptAgCard?.startHold?.code).toBe("hand_agent");
    expect(keptAgCard?.startHold?.inHand?.alsoCompany).toMatchObject({ count: 6, limit: 4, ordinaryLimit: 3 });
    expect(startHoldShort(keptAgCard!.startHold!)).toBe(`Can start when APP-${kitKept.number} finishes`);
    expect(startHoldFull((await c.detail(keptAgentTaken.id)).startHold!)).toBe(
      `Kit has 2 tickets in hand (limit 2, plus 1 extra for urgent work, used by APP-${kitKept.number}), and App Co has 6 (limit 4, with 1 place kept for urgent work, in use). This can start by itself when APP-${kitKept.number} is merged, done or cancelled, or once fewer than 3 are in hand and any one of Kit's 2 has finished.`,
    );

    // If the company has a spare kept place (kept: 2, 1 in use), Kit's kept ticket is only blocked by Kit's own extra place (no alsoCompany).
    await c.setInHandLimits({ agent: 2, company: 4, kept: 2 });
    const dSpare = await c.detail(keptAgentTaken.id);
    expect(dSpare.startHold?.code).toBe("hand_agent");
    expect(dSpare.startHold?.inHand?.alsoCompany).toBeUndefined();
    expect(startHoldFull(dSpare.startHold!)).toBe(
      `Kit has 2 tickets in hand (limit 2, plus 1 extra for urgent work, used by APP-${kitKept.number}). This can start by itself when APP-${kitKept.number} is merged, done or cancelled, or when any one of the 2 is.`,
    );
  });
});

describe("Criterion 2: full builders are excluded from idle-agent and supply alarms, and held Ready tickets don't trigger Nothing is running", () => {
  it("excludes an agent at its work-in-hand limit from the CEO's idle-agent prompt, and includes them once one merges", async () => {
    const c = (ctx = await setup());
    await c.setInHandLimits({ agent: 2, company: 40, kept: 3 });
    const full = await c.hire("FullBuilder");
    const free = await c.hire("FreeBuilder");
    // FullBuilder has 2 tickets in hand (1 in Review, 1 genuinely Blocked on a blocker, 0 in progress) -> at limit 2.
    const f1 = await c.ticket("Full 1", "review", full.id);
    const f2 = await c.ticket("Full 2", "blocked", full.id);
    const extBlocker = await c.ticket("External blocker", "backlog", null);
    await c.db.insert(ticketDependencies).values({ blockedTicketId: f2.id, blockerTicketId: extBlocker.id });
    // FreeBuilder has only 1 in Review -> under limit 2.
    const r1 = await c.ticket("Free 1", "review", free.id);
    await c.db.insert(runs).values([
      { companyId: c.company.id, agentId: full.id, ticketId: f1.id, startedAt: new Date(c.clock.getTime() - 90 * MIN_MS), endedAt: new Date(c.clock.getTime() - 40 * MIN_MS), outcome: "end_turn" },
      { companyId: c.company.id, agentId: free.id, ticketId: r1.id, startedAt: new Date(c.clock.getTime() - 90 * MIN_MS), endedAt: new Date(c.clock.getTime() - 40 * MIN_MS), outcome: "end_turn" },
    ]);
    await c.ticket("Unassigned task", "backlog", null);

    await c.sweeps.run();
    const asks = await c.db.select().from(wakes).where(eq(wakes.reason, IDLE_AGENTS_REASON));
    expect(asks).toHaveLength(1);
    expect(asks[0]!.note).toContain("- FreeBuilder");
    expect(asks[0]!.note).not.toContain("FullBuilder");

    // Once one of FullBuilder's tickets merges (1 < 2), FullBuilder is no longer full and appears on the next prompt.
    await c.db.update(wakes).set({ status: "launched" }).where(eq(wakes.reason, IDLE_AGENTS_REASON));
    await c.db.update(tickets).set({ mergedAt: c.clock, systemState: "done" }).where(eq(tickets.id, f1.id));
    await c.sweeps.run();
    const asks2 = await c.db.select().from(wakes).where(eq(wakes.reason, IDLE_AGENTS_REASON));
    expect(asks2).toHaveLength(2);
    const newest = asks2.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]!;
    expect(newest.note).toContain("- FullBuilder");
  });

  it("tells the CEO once at the company work-in-hand limit with what is next to land instead of asking them to hand out work", async () => {
    const c = (ctx = await setup());
    await c.setInHandLimits({ agent: 4, company: 4, kept: 1 });
    const ann = await c.hire("Ann");
    const bob = await c.hire("Bob");
    const rev = await c.ticket("Ready to land", "review", ann.id);
    await c.ticket("Ann work 2", "blocked", ann.id);
    await c.ticket("Ann work 3", "blocked", ann.id);
    await c.ticket("Unassigned ordinary", "backlog", null);

    expect((await c.sweeps.run()).idleSlots).toMatchObject({ asked: 1 });
    const asks = await c.db.select().from(wakes).where(eq(wakes.reason, IDLE_AGENTS_REASON));
    expect(asks).toHaveLength(1);
    expect(asks[0]!.note).toContain("paused at the company's work-in-hand limit: 3 of 4");
    expect(asks[0]!.note).toContain(`APP-${rev.number}`);
    expect(asks[0]!.note).toContain("Do not hand out ordinary new work");
    // Repeated passes while full do not wake the CEO again (immediately, after the 2-hour floor, or a day later).
    await c.db.update(wakes).set({ status: "launched" }).where(eq(wakes.reason, IDLE_AGENTS_REASON));
    await c.ticket("Second unassigned", "backlog", null);
    expect((await c.sweeps.run()).idleSlots).toMatchObject({ asked: 0 });
    c.advance(3 * 3_600_000);
    expect((await c.sweeps.run()).idleSlots).toMatchObject({ asked: 0 });
    c.advance(24 * 3_600_000);
    expect((await c.sweeps.run()).idleSlots).toMatchObject({ asked: 0 });
    // Once a ticket merges and ordinary starts reopen (2 < 3), the CEO is woken again with work to hand out.
    await c.db.update(tickets).set({ mergedAt: c.clock, systemState: "done" }).where(eq(tickets.id, rev.id));
    expect((await c.sweeps.run()).idleSlots).toMatchObject({ asked: 1 });
    expect(bob.id).toBeTruthy();
  });

  it("counts full builders as full in readSupply and skips work-in-hand held Ready tickets in nothingRunningFacts", async () => {
    const c = (ctx = await setup());
    await c.setInHandLimits({ agent: 2, company: 10, kept: 1 });
    const full = await c.hire("FullBuilder", "engineer");
    const free = await c.hire("FreeBuilder", "engineer");
    await c.ticket("Full 1", "review", full.id);
    await c.ticket("Full 2", "blocked", full.id);
    const heldReady = await c.ticket("Held Ready", "ready", full.id);

    // Supply alarm: FullBuilder is full (excluded from demand); FreeBuilder is under limit (in demand).
    const supply = await readSupply(c.db, c.company.id, c.clock);
    expect(supply.demand).toEqual(["FreeBuilder"]);

    // Nothing-is-running alert: Ready ticket held by the work-in-hand limit is skipped.
    const facts = await nothingRunningFacts(c.db, c.company.id, c.clock);
    expect(facts.waiting.map((w) => w.id)).not.toContain(heldReady.id);

    // At the company ordinary limit (company = 3, kept = 1 -> ordinaryLimit = 2; 2 already in hand): demand is empty.
    await c.setInHandLimits({ agent: 4, company: 3, kept: 1 });
    const fullCompanySupply = await readSupply(c.db, c.company.id, c.clock);
    expect(fullCompanySupply).toMatchObject({ demand: [], companyAtInHandLimit: true });
  });
});

describe("Board, Workflow report, Settings figures, and pause/starts-when wording edge cases", () => {
  it("returns live work in hand, limit, and 7-day merged per day on Board, Workflow report, and Settings", async () => {
    const c = (ctx = await setup());
    await c.setInHandLimits({ agent: 4, company: 40, kept: 3 });
    const dev = await c.hire("Dev");
    await c.ticket("In hand 1", "in_progress", dev.id);
    await c.ticket("In hand 2", "review", dev.id);
    // Owner-assigned ticket is excluded from work in hand.
    await c.ticket("Owner task", "in_progress", null, { assignedToOwner: true });
    // 14 merges in the last 7 days -> 2.0/day; 1 older merge (10 days ago) excluded.
    for (let i = 0; i < 14; i++) {
      const mergedAt = new Date(c.clock.getTime() - ((i % 7) * DAY_MS + 60_000));
      await c.ticket(`Merged ${i}`, "done", dev.id, { mergedAt, firstStartedAt: new Date(mergedAt.getTime() - DAY_MS) });
    }
    await c.ticket("Old merge", "done", dev.id, { mergedAt: new Date(c.clock.getTime() - 10 * DAY_MS), firstStartedAt: new Date(c.clock.getTime() - 11 * DAY_MS) });
    await c.ticket("Cancelled today", "done", dev.id, { outcome: "cancelled", stateChangedAt: new Date(c.clock.getTime() - 30 * MIN_MS) });

    const b = await c.board();
    expect(b.workInHand).toMatchObject({
      count: 2,
      limit: 40,
      kept: 3,
      ordinaryLimit: 37,
      keptInUse: 0,
      mergedLast7Days: 14,
      mergedPerDay: 2,
    });
    expect(b.workInHand.nextToLand?.title).toBe("In hand 2");

    const wf = (await c.req("GET", `/api/companies/${c.company.id}/workflow?days=14`)).json() as { workInHand: WorkInHandReport };
    expect(wf.workInHand).toMatchObject({ count: 2, limit: 40, mergedLast7Days: 14, mergedPerDay: 2 });
    expect(wf.workInHand.daily).toHaveLength(7);
    expect(wf.workInHand.daily.reduce((a, r) => a + r.merged, 0)).toBe(14);
    expect(wf.workInHand.daily.reduce((a, r) => a + r.cancelled, 0)).toBe(1);

    const lim = (await c.req("GET", "/api/work-in-hand-limits")).json() as { byCompany: Record<string, { count: number; mergedLast7Days: number; mergedPerDay: number }> };
    expect(lim.byCompany[c.company.id]).toEqual({ count: 2, mergedLast7Days: 14, mergedPerDay: 2 });
  });

  it("matches every replacement wording case from Soo's check (pause notice, held tickets, Settings, and unrounded 7-day estimate)", () => {
    const base: WorkInHandSummary = { count: 18, limit: 40, kept: 3, ordinaryLimit: 37, keptInUse: 0, mergedLast7Days: 38, mergedPerDay: 5.4, nextToLand: { id: "t1", ref: "EX-4402", title: "Fix", state: "review" } };
    expect(workInHandPauseLine(base)).toBeNull();
    expect(formatMergedPerDay(0)).toBe("0");
    expect(formatMergedPerDay(6)).toBe("6");
    expect(formatMergedPerDay(5.4)).toBe("5.4");

    // Section 2: Pause notice — all cases.
    // Go-live day (169, limit 40, 3 kept, 308 merged in 7 days).
    expect(workInHandPauseLine({ ...base, count: 169, mergedLast7Days: 308, mergedPerDay: 44 })).toBe(
      "New tickets are waiting: 169 are already in hand (started but not finished) and the limit is 40, with 3 places kept for urgent work. Work already started carries on. New tickets start again by themselves once fewer than 37 are in hand, in about 3 days at the pace of the last 7 days. You don't need to do anything.",
    );
    // About 1 day, 1 kept (40, limit 40, ordinaryLimit 39 -> 2 to clear; 14 in 7 days -> 1 day).
    expect(workInHandPauseLine({ ...base, count: 40, limit: 40, kept: 1, ordinaryLimit: 39, mergedLast7Days: 14, mergedPerDay: 2 })).toBe(
      "New tickets are waiting: 40 are already in hand (started but not finished) and the limit is 40, with 1 place kept for urgent work. Work already started carries on. New tickets start again by themselves once fewer than 39 are in hand, in about 1 day at the pace of the last 7 days. You don't need to do anything.",
    );
    // Less than a day (38, limit 40, 3 kept -> 2 to clear; 38 in 7 days -> ~0.37 days).
    expect(workInHandPauseLine({ ...base, count: 38 })).toBe(
      "New tickets are waiting: 38 are already in hand (started but not finished) and the limit is 40, with 3 places kept for urgent work. Work already started carries on. New tickets start again by themselves once fewer than 37 are in hand, in less than a day at the pace of the last 7 days. You don't need to do anything.",
    );
    // Estimate uses exact 7-day total, not rounded daily rate: 1 merge in 7 days (rounded 0.1/day) with 5 to clear = 35 days, not 50.
    expect(workInHandPauseLine({ ...base, count: 41, mergedLast7Days: 1, mergedPerDay: 0.1 })).toContain("in about 35 days at the pace of the last 7 days.");
    // One to finish (37, limit 40, 3 kept, next EX-4402) and without next ticket.
    expect(workInHandPauseLine({ ...base, count: 37 })).toBe(
      "New tickets are waiting: 37 are already in hand (started but not finished) and the limit is 40, with 3 places kept for urgent work. Work already started carries on. New tickets start again by themselves once one of those 37 is merged, done or cancelled. EX-4402 looks closest. You don't need to do anything.",
    );
    expect(workInHandPauseLine({ ...base, count: 37, nextToLand: null })).toBe(
      "New tickets are waiting: 37 are already in hand (started but not finished) and the limit is 40, with 3 places kept for urgent work. Work already started carries on. New tickets start again by themselves once one of those 37 is merged, done or cancelled. You don't need to do anything.",
    );
    // No merges in 7 days (50, limit 40, 3 kept): must not say "You don't need to do anything".
    expect(workInHandPauseLine({ ...base, count: 50, mergedLast7Days: 0, mergedPerDay: 0 })).toBe(
      "New tickets are waiting: 50 are already in hand (started but not finished) and the limit is 40, with 3 places kept for urgent work. Work already started carries on. New tickets start again by themselves once fewer than 37 are in hand. Nothing has merged in the last 7 days, so there is no estimate. Check the Review and Blocked columns for anything waiting on you.",
    );
    // One of everything (1, limit 1, none kept, next EX-1 and no next).
    expect(workInHandPauseLine({ ...base, count: 1, limit: 1, kept: 0, ordinaryLimit: 1, mergedLast7Days: 1, mergedPerDay: 0.1, nextToLand: { id: "t1", ref: "EX-1", title: "One", state: "review" } })).toBe(
      "New tickets are waiting: 1 is already in hand (started but not finished) and the limit is 1. Work already started carries on. New tickets start again by themselves once EX-1 is merged, done or cancelled. You don't need to do anything.",
    );
    expect(workInHandPauseLine({ ...base, count: 1, limit: 1, kept: 0, ordinaryLimit: 1, mergedLast7Days: 1, mergedPerDay: 0.1, nextToLand: null })).toBe(
      "New tickets are waiting: 1 is already in hand (started but not finished) and the limit is 1. Work already started carries on. New tickets start again by themselves once it is merged, done or cancelled. You don't need to do anything.",
    );
    // Ordinary limit is 1 and 2 or more in hand: "once none are in hand", never "once fewer than 1".
    expect(workInHandPauseLine({ ...base, count: 2, limit: 1, kept: 0, ordinaryLimit: 1, mergedLast7Days: 7, mergedPerDay: 1 })).toBe(
      "New tickets are waiting: 2 are already in hand (started but not finished) and the limit is 1. Work already started carries on. New tickets start again by themselves once none are in hand, in about 2 days at the pace of the last 7 days. You don't need to do anything.",
    );

    // Section 3: Held ticket — all 11 table rows plus odd-case rules.
    expect(inHandStartsWhenShort({ full: "agent", who: "Geoffrey", count: 4, limit: 4, kept: 3, nextRef: "EX-4402" })).toBe(
      "Can start when one of Geoffrey's 4 tickets in hand finishes (EX-4402 looks closest)",
    );
    expect(inHandStartsWhenFull({ full: "agent", who: "Geoffrey", count: 4, limit: 4, kept: 3, nextRef: "EX-4402" })).toBe(
      "Geoffrey has 4 tickets in hand (limit 4). This can start by itself when one of them is merged, done or cancelled. EX-4402 looks closest.",
    );
    expect(inHandStartsWhenShort({ full: "agent", who: "Geoffrey", count: 1, limit: 1, kept: 0, nextRef: "EX-1" })).toBe("Can start when EX-1 finishes");
    expect(inHandStartsWhenFull({ full: "agent", who: "Geoffrey", count: 1, limit: 1, kept: 0, nextRef: "EX-1" })).toBe(
      "Geoffrey has 1 ticket in hand (limit 1). This can start by itself when EX-1 is merged, done or cancelled.",
    );
    expect(inHandStartsWhenShort({ full: "agent", who: "Geoffrey", count: 1, limit: 1, kept: 0, nextRef: null })).toBe("Can start when the ticket in hand finishes");
    expect(inHandStartsWhenFull({ full: "agent", who: "Geoffrey", count: 1, limit: 1, kept: 0, nextRef: null })).toBe(
      "Geoffrey has 1 ticket in hand (limit 1). This can start by itself when it is merged, done or cancelled.",
    );
    expect(inHandStartsWhenShort({ full: "agent", who: "Geoffrey", count: 6, limit: 4, kept: 3, nextRef: "EX-4402" })).toBe(
      "Can start when 3 of Geoffrey's 6 tickets in hand finish",
    );
    expect(inHandStartsWhenFull({ full: "agent", who: "Geoffrey", count: 6, limit: 4, kept: 3, nextRef: "EX-4402" })).toBe(
      "Geoffrey has 6 tickets in hand (limit 4). This can start by itself when 3 of them are merged, done or cancelled. EX-4402 looks closest.",
    );
    expect(inHandStartsWhenShort({ full: "agent", who: "Geoffrey", count: 3, limit: 1, kept: 0, nextRef: "EX-4402" })).toBe(
      "Can start when all 3 of Geoffrey's tickets in hand finish",
    );
    expect(inHandStartsWhenFull({ full: "agent", who: "Geoffrey", count: 3, limit: 1, kept: 0, nextRef: "EX-4402" })).toBe(
      "Geoffrey has 3 tickets in hand (limit 1). This can start by itself when all 3 are merged, done or cancelled. EX-4402 looks closest.",
    );
    expect(inHandStartsWhenShort({ full: "agent", who: "Geoffrey", count: 5, limit: 4, kept: 3, keptTaken: true, agentKeptTaken: true, keptRef: "EX-99" })).toBe(
      "Can start when EX-99 finishes",
    );
    expect(inHandStartsWhenFull({ full: "agent", who: "Geoffrey", count: 5, limit: 4, kept: 3, keptTaken: true, agentKeptTaken: true, keptRef: "EX-99" })).toBe(
      "Geoffrey has 5 tickets in hand (limit 4, plus 1 extra for urgent work, used by EX-99). This can start by itself when EX-99 is merged, done or cancelled, or when any 2 of the 5 are.",
    );
    // Odd case: agent extra place used with 1 more to finish, or all to finish.
    expect(inHandStartsWhenFull({ full: "agent", who: "Geoffrey", count: 5, limit: 5, kept: 3, keptTaken: true, agentKeptTaken: true, keptRef: "EX-99" })).toBe(
      "Geoffrey has 5 tickets in hand (limit 5, plus 1 extra for urgent work, used by EX-99). This can start by itself when EX-99 is merged, done or cancelled, or when any one of the 5 is.",
    );
    expect(inHandStartsWhenFull({ full: "agent", who: "Geoffrey", count: 2, limit: 1, kept: 3, keptTaken: true, agentKeptTaken: true, keptRef: "EX-99" })).toBe(
      "Geoffrey has 2 tickets in hand (limit 1, plus 1 extra for urgent work, used by EX-99). This can start by itself when EX-99 is merged, done or cancelled.",
    );
    // Agent at limit, all 3 company urgent places used (and need > 1 variant).
    expect(inHandStartsWhenShort({ full: "agent", who: "Geoffrey", count: 4, limit: 4, kept: 3, keptTaken: true, agentKeptTaken: false, keptRef: "EX-99" })).toBe(
      "Can start when one of the 3 urgent tickets in hand finishes (EX-99 looks closest)",
    );
    expect(inHandStartsWhenFull({ full: "agent", who: "Geoffrey", count: 4, limit: 4, kept: 3, keptTaken: true, agentKeptTaken: false, keptRef: "EX-99" })).toBe(
      "Geoffrey has 4 tickets in hand (limit 4), and the company's 3 places for urgent work are all in use. This can start by itself when one of those 3 tickets is merged, done or cancelled (EX-99 looks closest), or when one of Geoffrey's is.",
    );
    expect(inHandStartsWhenFull({ full: "agent", who: "Geoffrey", count: 5, limit: 4, kept: 3, keptTaken: true, agentKeptTaken: false, keptRef: "EX-99" })).toBe(
      "Geoffrey has 5 tickets in hand (limit 4), and the company's 3 places for urgent work are all in use. This can start by itself when one of those 3 tickets is merged, done or cancelled (EX-99 looks closest), or when 2 of Geoffrey's are.",
    );
    // Company, one to finish, 37 of 40.
    expect(inHandStartsWhenShort({ full: "company", who: "Example Co", count: 37, limit: 40, ordinaryLimit: 37, kept: 3, nextRef: "EX-4402" })).toBe(
      "Can start when one of the 37 tickets in hand finishes (EX-4402 looks closest)",
    );
    expect(inHandStartsWhenFull({ full: "company", who: "Example Co", count: 37, limit: 40, ordinaryLimit: 37, kept: 3, nextRef: "EX-4402" })).toBe(
      "Example Co has 37 tickets in hand (limit 40, with 3 places kept for urgent work). This can start by itself when one of them is merged, done or cancelled. EX-4402 looks closest.",
    );
    // Company limit 1, 1 in hand.
    expect(inHandStartsWhenShort({ full: "company", who: "Example Co", count: 1, limit: 1, ordinaryLimit: 1, kept: 0, nextRef: "EX-1" })).toBe("Can start when EX-1 finishes");
    expect(inHandStartsWhenFull({ full: "company", who: "Example Co", count: 1, limit: 1, ordinaryLimit: 1, kept: 0, nextRef: "EX-1" })).toBe(
      "Example Co has 1 ticket in hand (limit 1). This can start by itself when EX-1 is merged, done or cancelled.",
    );
    // Company over limit, 169 of 40, and ordinaryLimit 1 with 2 in hand.
    expect(inHandStartsWhenShort({ full: "company", who: "Example Co", count: 169, limit: 40, ordinaryLimit: 37, kept: 3, nextRef: "EX-4402" })).toBe(
      "Can start when fewer than 37 tickets are in hand (now 169)",
    );
    expect(inHandStartsWhenFull({ full: "company", who: "Example Co", count: 169, limit: 40, ordinaryLimit: 37, kept: 3, nextRef: "EX-4402" })).toBe(
      "Example Co has 169 tickets in hand (limit 40, with 3 places kept for urgent work). This can start by itself once fewer than 37 are in hand.",
    );
    expect(inHandStartsWhenShort({ full: "company", who: "Example Co", count: 2, limit: 1, ordinaryLimit: 1, kept: 0, nextRef: "EX-1" })).toBe(
      "Can start when no tickets are in hand (now 2)",
    );
    expect(inHandStartsWhenFull({ full: "company", who: "Example Co", count: 2, limit: 1, ordinaryLimit: 1, kept: 0, nextRef: "EX-1" })).toBe(
      "Example Co has 2 tickets in hand (limit 1). This can start by itself once none are in hand.",
    );
    // Company, all 3 urgent places used (40 of 40) and 1 urgent place used (4 of 4).
    expect(inHandStartsWhenShort({ full: "company", who: "Example Co", count: 40, limit: 40, ordinaryLimit: 37, kept: 3, keptTaken: true, keptRef: "EX-99" })).toBe(
      "Can start when one of the 3 urgent tickets in hand finishes (EX-99 looks closest)",
    );
    expect(inHandStartsWhenFull({ full: "company", who: "Example Co", count: 40, limit: 40, ordinaryLimit: 37, kept: 3, keptTaken: true, keptRef: "EX-99" })).toBe(
      "Example Co has 40 tickets in hand (limit 40), and all 3 places for urgent work are in use. This can start by itself when one of those 3 tickets is merged, done or cancelled (EX-99 looks closest), or once fewer than 37 are in hand.",
    );
    expect(inHandStartsWhenShort({ full: "company", who: "Example Co", count: 4, limit: 4, ordinaryLimit: 3, kept: 1, keptTaken: true, keptRef: "EX-99" })).toBe(
      "Can start when EX-99 finishes",
    );
    expect(inHandStartsWhenFull({ full: "company", who: "Example Co", count: 4, limit: 4, ordinaryLimit: 3, kept: 1, keptTaken: true, keptRef: "EX-99" })).toBe(
      "Example Co has 4 tickets in hand (limit 4), and the 1 place for urgent work is in use. This can start by itself when EX-99 is merged, done or cancelled, or once fewer than 3 are in hand.",
    );

    // Both company and agent full: ordinary and kept cases (go-live, at limit, limit 1 / one of everything).
    expect(inHandStartsWhenShort({ full: "company", who: "Example Co", count: 169, limit: 40, ordinaryLimit: 37, kept: 3, alsoAgent: { who: "Geoffrey", count: 6, limit: 4, nextRef: "EX-4402" } })).toBe(
      "Can start when fewer than 37 tickets are in hand (now 169) and 3 of Geoffrey's 6 finish",
    );
    expect(inHandStartsWhenFull({ full: "company", who: "Example Co", count: 169, limit: 40, ordinaryLimit: 37, kept: 3, alsoAgent: { who: "Geoffrey", count: 6, limit: 4, nextRef: "EX-4402" } })).toBe(
      "Example Co has 169 tickets in hand (limit 40, with 3 places kept for urgent work), and Geoffrey has 6 (limit 4). This can start by itself once fewer than 37 are in hand and 3 of Geoffrey's are merged, done or cancelled.",
    );
    expect(inHandStartsWhenShort({ full: "company", who: "Example Co", count: 169, limit: 40, ordinaryLimit: 37, kept: 3, alsoAgent: { who: "Kit", count: 4, limit: 4 } })).toBe(
      "Can start when fewer than 37 tickets are in hand (now 169) and one of Kit's 4 finishes",
    );
    expect(inHandStartsWhenFull({ full: "company", who: "Example Co", count: 169, limit: 40, ordinaryLimit: 37, kept: 3, alsoAgent: { who: "Kit", count: 4, limit: 4 } })).toBe(
      "Example Co has 169 tickets in hand (limit 40, with 3 places kept for urgent work), and Kit has 4 (limit 4). This can start by itself once fewer than 37 are in hand and one of Kit's is merged, done or cancelled.",
    );
    expect(inHandStartsWhenShort({ full: "company", who: "Example Co", count: 5, limit: 6, ordinaryLimit: 5, kept: 1, alsoAgent: { who: "Geoffrey", count: 1, limit: 1, nextRef: "EX-1" } })).toBe(
      "Can start when fewer than 5 tickets are in hand (now 5) and EX-1 finishes",
    );
    expect(inHandStartsWhenFull({ full: "company", who: "Example Co", count: 5, limit: 6, ordinaryLimit: 5, kept: 1, alsoAgent: { who: "Geoffrey", count: 1, limit: 1, nextRef: "EX-1" } })).toBe(
      "Example Co has 5 tickets in hand (limit 6, with 1 place kept for urgent work), and Geoffrey has 1 (limit 1). This can start by itself once fewer than 5 are in hand and EX-1 is merged, done or cancelled.",
    );
    expect(inHandStartsWhenShort({ full: "company", who: "Example Co", count: 1, limit: 1, ordinaryLimit: 1, kept: 0, nextRef: "EX-1", alsoAgent: { who: "Geoffrey", count: 1, limit: 1, nextRef: "EX-1" } })).toBe(
      "Can start when EX-1 finishes",
    );
    expect(inHandStartsWhenFull({ full: "company", who: "Example Co", count: 1, limit: 1, ordinaryLimit: 1, kept: 0, nextRef: "EX-1", alsoAgent: { who: "Geoffrey", count: 1, limit: 1, nextRef: "EX-1" } })).toBe(
      "Example Co has 1 ticket in hand (limit 1). This can start by itself when EX-1 is merged, done or cancelled.",
    );
    expect(inHandStartsWhenFull({ full: "company", who: "Example Co", count: 40, limit: 40, ordinaryLimit: 37, kept: 3, keptTaken: true, keptRef: "EX-99", alsoAgent: { who: "Geoffrey", count: 4, limit: 4 } })).toBe(
      "Example Co has 40 tickets in hand (limit 40), Geoffrey has 4 (limit 4), and all 3 places for urgent work are in use. This can start by itself when one of those 3 tickets is merged, done or cancelled (EX-99 looks closest), or once fewer than 37 are in hand and one of Geoffrey's 4 has finished.",
    );
    expect(inHandStartsWhenFull({ full: "company", who: "Example Co", count: 40, limit: 40, ordinaryLimit: 37, kept: 3, keptTaken: true, keptRef: "EX-99", alsoAgent: { who: "Geoffrey", count: 4, limit: 1 } })).toBe(
      "Example Co has 40 tickets in hand (limit 40), Geoffrey has 4 (limit 1), and all 3 places for urgent work are in use. This can start by itself when one of those 3 tickets is merged, done or cancelled (EX-99 looks closest), or once fewer than 37 are in hand and all 4 of Geoffrey's have finished.",
    );
    expect(inHandStartsWhenFull({ full: "company", who: "Example Co", count: 40, limit: 40, ordinaryLimit: 37, kept: 3, keptTaken: true, keptRef: "EX-99", alsoAgent: { who: "Geoffrey", count: 1, limit: 1, nextRef: "EX-1" } })).toBe(
      "Example Co has 40 tickets in hand (limit 40), Geoffrey has 1 (limit 1), and all 3 places for urgent work are in use. This can start by itself when one of those 3 tickets is merged, done or cancelled (EX-99 looks closest), or once fewer than 37 are in hand and EX-1 has finished.",
    );
    expect(inHandStartsWhenFull({ full: "company", who: "Example Co", count: 40, limit: 40, ordinaryLimit: 37, kept: 3, keptTaken: true, keptRef: "EX-99", alsoAgent: { who: "Geoffrey", count: 1, limit: 1 } })).toBe(
      "Example Co has 40 tickets in hand (limit 40), Geoffrey has 1 (limit 1), and all 3 places for urgent work are in use. This can start by itself when one of those 3 tickets is merged, done or cancelled (EX-99 looks closest), or once fewer than 37 are in hand and Geoffrey's ticket in hand has finished.",
    );
    expect(inHandStartsWhenFull({ full: "agent", who: "Geoffrey", count: 5, limit: 4, kept: 3, keptTaken: true, agentKeptTaken: true, keptRef: "EX-99", alsoCompany: { who: "Example Co", count: 169, limit: 40, ordinaryLimit: 37, kept: 3 } })).toBe(
      "Geoffrey has 5 tickets in hand (limit 4, plus 1 extra for urgent work, used by EX-99), and Example Co has 169 (limit 40, with 3 places kept for urgent work, all in use). This can start by itself when EX-99 is merged, done or cancelled, or once fewer than 37 are in hand and any 2 of Geoffrey's 5 have finished.",
    );

    // Section 5: Settings -> Limits and checks.
    expect(workInHandSettingsLine({ mergedLast7Days: 38, mergedPerDay: 5.4, count: 18 })).toBe(
      "In the last 7 days 38 tickets merged, about 5.4 a day. 18 are in hand now.",
    );
    expect(workInHandSettingsLine({ mergedLast7Days: 1, mergedPerDay: 0.1, count: 1 })).toBe(
      "In the last 7 days 1 ticket merged. 1 is in hand now.",
    );
    expect(workInHandSettingsLine({ mergedLast7Days: 0, mergedPerDay: 0, count: 0 })).toBe(
      "No tickets merged in the last 7 days. None are in hand now.",
    );
  });
});
