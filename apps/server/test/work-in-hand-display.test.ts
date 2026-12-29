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
  const clock = new Date("2026-12-29T12:00:00Z");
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
  return { ...built, db, close, req, company, ceo, project, clock, hire, ticket, setInHandLimits, board, detail };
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
    expect(startHoldShort(card1!.startHold!)).toBe(`Starts when APP-${reviewT.number} or another of Geoffrey's 2 in hand is merged, done or cancelled`);
    const d1 = await c.detail(held.id);
    expect(d1.startHold?.code).toBe("hand_agent");
    expect(startHoldFull(d1.startHold!)).toBe(`Geoffrey has 2 tickets in hand (limit 2). Starts when APP-${reviewT.number} or another of them is merged, done or cancelled.`);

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
    expect(urgentCard?.startHold?.code).toBe("hand_agent");
    expect(startHoldShort(urgentCard!.startHold!)).toBe(`Starts when the kept place (APP-${keptTicket.number}) is free`);
    expect(startHoldFull(urgentCard!.startHold!)).toContain(`taken by APP-${keptTicket.number}`);

    // Bob has 0 in hand, but the company has 3 in hand against limit 4 with 1 kept (ordinary limit 3).
    const companyCard = b.columns.flatMap((col) => col.tickets).find((t) => t.id === heldCompany.id);
    expect(companyCard?.startHold?.code).toBe("hand_company");
    expect(startHoldShort(companyCard!.startHold!)).toBe(`Starts when APP-${t1.number} or another ticket in hand is merged, done or cancelled`);
    expect(startHoldFull(companyCard!.startHold!)).toContain("limit 4, with 1 place kept for urgent work");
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
    // Repeated passes while full do not wake the CEO again (even if Bob or another unassigned ticket appears).
    await c.db.update(wakes).set({ status: "launched" }).where(eq(wakes.reason, IDLE_AGENTS_REASON));
    await c.ticket("Second unassigned", "backlog", null);
    expect((await c.sweeps.run()).idleSlots).toMatchObject({ asked: 0 });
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

  it("words pause notices and starts-when lines accurately across usual, go-live, zero-merge, small-limit and single-item cases", () => {
    const base: WorkInHandSummary = { count: 18, limit: 40, kept: 3, ordinaryLimit: 37, keptInUse: 0, mergedLast7Days: 38, mergedPerDay: 5.4, nextToLand: { id: "t1", ref: "BOS-4402", title: "Fix", state: "review" } };
    expect(workInHandPauseLine(base)).toBeNull();
    expect(formatMergedPerDay(0)).toBe("0");
    expect(formatMergedPerDay(6)).toBe("6");
    expect(formatMergedPerDay(5.4)).toBe("5.4");

    // Go-live day: 169 of 40 (3 kept -> ordinaryLimit 37 -> 133 to clear) at 44/day -> about 3 days.
    expect(workInHandPauseLine({ ...base, count: 169, mergedLast7Days: 308, mergedPerDay: 44 })).toBe(
      "Work in hand is 169 of 40: ordinary new starts are paused while work finishes (3 places are kept for urgent work). They resume under 37 — about 3 days at this week's rate of 44 merges a day.",
    );
    // Zero merges in the last 7 days (50 -> under 37 means 36, so 14 to clear).
    expect(workInHandPauseLine({ ...base, count: 50, mergedLast7Days: 0, mergedPerDay: 0 })).toBe(
      "Work in hand is 50 of 40: ordinary new starts are paused while work finishes (3 places are kept for urgent work). They resume under 37 (14 to clear; no merges in the last 7 days to estimate how long).",
    );
    // Exactly at ordinary limit (toClear === 1).
    expect(workInHandPauseLine({ ...base, count: 37 })).toBe(
      "Work in hand is 37 of 40: ordinary new starts are paused while work finishes (3 places are kept for urgent work). They resume as soon as 1 ticket in hand is merged, done or cancelled. Next closest to landing: BOS-4402.",
    );
    // Small machine: limit 1, 0 kept, 1 in hand, 1 merge/day.
    expect(workInHandPauseLine({ ...base, count: 1, limit: 1, kept: 0, ordinaryLimit: 1, mergedLast7Days: 7, mergedPerDay: 1, nextToLand: null })).toBe(
      "Work in hand is 1 of 1: new starts are paused while work finishes. They resume as soon as 1 ticket in hand is merged, done or cancelled.",
    );
    // Agent limit 1, 1 of 1.
    expect(inHandStartsWhenShort({ full: "agent", who: "Geoffrey", count: 1, limit: 1, kept: 0, nextRef: "BOS-1" })).toBe("Starts when BOS-1 is merged, done or cancelled");
    // Agent over limit: 6 of 4 -> 3 must finish.
    expect(inHandStartsWhenShort({ full: "agent", who: "Geoffrey", count: 6, limit: 4, kept: 3, nextRef: "BOS-1" })).toBe("Starts when 3 of Geoffrey's 6 in hand are merged, done or cancelled (next: BOS-1)");
    // Company over limit: 169 of 40, ordinaryLimit 37.
    expect(inHandStartsWhenFull({ full: "company", who: "Boss Man Co", count: 169, limit: 40, ordinaryLimit: 37, kept: 3, nextRef: "BOS-4402" })).toBe(
      "Boss Man Co has 169 tickets in hand (limit 40, with 3 places kept for urgent work). Starts when work in hand drops under 37 (133 to clear; next: BOS-4402).",
    );
  });
});
