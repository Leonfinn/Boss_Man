// BOS-4290: an owner's sign-off or plan approval that ends a named hold wakes the CEO once, listing every place the
// old hold wording still appears; nothing is sent when no copy remains.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { activity, agentNotes, agents, companies, decisions, projects, tickets, wikiPages } from "../src/db/schema.js";
import { APPROVE_MERGE, APPROVE_PLAN, decisionsService } from "../src/services/decisions.js";
import { STALE_HOLD_WAKE_REASON, findHolds, matchesHold } from "../src/services/hold-wording.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const [company] = await db.insert(companies).values({ name: `Co ${randomUUID()}`, ticketPrefix: "TST" }).returning();
  const [ceo] = await db.insert(agents).values({ companyId: company!.id, name: "CEO", role: "ceo", agentKind: "opencode" }).returning();
  const [eng] = await db.insert(agents).values({ companyId: company!.id, name: "Engineer", role: "worker", agentKind: "opencode" }).returning();
  const [project] = await db.insert(projects).values({ companyId: company!.id, name: "Dev" }).returning();
  let nextNumber = 1;
  const ticket = async (patch: Partial<typeof tickets.$inferInsert> = {}) =>
    (
      await db
        .insert(tickets)
        .values({ companyId: company!.id, projectId: project!.id, title: "Setup the server", number: nextNumber++, systemState: "review", ...patch })
        .returning()
    )[0]!;
  const woken: Array<{ agentId: string; reason: string; note?: string | null; priority?: number; ticketId?: string | null }> = [];
  const svc = decisionsService(db, () => true, () => new Date(), () => true, () => {});
  svc.setWakeHook(async (w) => {
    woken.push(w);
    return { status: "queued" };
  });
  const signoffCard = async (ticketId: string, question = 'Merge "Setup the server"?') =>
    (
      await db
        .insert(decisions)
        .values({
          companyId: company!.id,
          kind: "approval",
          question,
          options: [APPROVE_MERGE, "Send it back"],
          recommendedOption: APPROVE_MERGE,
          tier: "owner",
          context: { type: "risk_review", ticketId, reviewer: "Reviewer", head: "a".repeat(40), risk: "high" },
        })
        .returning()
    )[0]!;
  return { db, close, company: company!, ceo: ceo!, eng: eng!, project: project!, ticket, signoffCard, svc, woken };
}

const staleWakes = (woken: Array<{ reason: string; note?: string | null; agentId: string }>) => woken.filter((w) => w.reason === STALE_HOLD_WAKE_REASON);

describe("hold wording detection", () => {
  it("reads hold words and their date, and matches common date and hyphen spellings", () => {
    const holds = findHolds("Setup phase: the server stays read-only until 18 Dec. Normal work follows.");
    expect(holds).toHaveLength(1);
    expect(holds[0]!.phrase).toContain("read-only until 18 Dec");
    expect(matchesHold("The wiki says read only until 18 December.", holds[0]!)).toBe(true);
    expect(matchesHold("The wiki says read-only until December 18th.", holds[0]!)).toBe(true);
    expect(matchesHold("The wiki says read-only until 2026-12-18.", holds[0]!)).toBe(true);
    expect(matchesHold("The wiki says read-only until 12/18.", holds[0]!)).toBe(true);
    expect(matchesHold("The wiki mentions read-only in another paragraph.", holds[0]!)).toBe(false);
    expect(matchesHold("The wiki says something about 18 December.", holds[0]!)).toBe(false);
    expect(matchesHold("The wiki says read-only until 18 January.", holds[0]!)).toBe(false);
    expect(matchesHold("The wiki says read-only until 18 Jan.", holds[0]!)).toBe(false);
  });

  it("finds a hold bound to a sign-off without a date", () => {
    const holds = findHolds("The team waits pending the owner's sign-off of the setup phase.");
    expect(holds).toHaveLength(1);
    expect(matchesHold("Still pending the owner's sign-off of the setup phase.", holds[0]!)).toBe(true);
    expect(matchesHold("The owner's sign-off arrived.", holds[0]!)).toBe(false);
  });

  it("ignores a hold bound only by stop words", () => {
    expect(findHolds("The server stays blocked until then.")).toHaveLength(0);
    expect(
      matchesHold("The server is blocked now.", {
        key: "blocked|",
        phrase: "The server stays blocked until then.",
        date: null,
        termPatterns: [/\b(?:blocked|blocking)\b/i],
        boundTokens: [],
      }),
    ).toBe(false);
  });
});

describe("an owner sign-off that ends a named hold (BOS-4290)", () => {
  it("wakes the CEO once with the instructions, notes, tickets and wiki pages that still carry the wording", async () => {
    const c = (ctx = await setup());
    const source = await c.ticket({
      body: "Setup phase: the server stays read-only until 18 Dec.",
      stateNote: "Waiting on sign-off; read-only until 18 Dec.",
    });
    await c.db.update(agents).set({ instructions: "Keep the server read-only until 18 Dec while setup is under way." }).where(eq(agents.id, c.eng.id));
    await c.db.insert(agentNotes).values({
      companyId: c.company.id,
      agentId: c.ceo.id,
      title: "Setup hold",
      text: "The server is read-only until 18 December.",
      why: "The owner said the setup phase is read-only.",
      source: "chat",
    });
    await c.ticket({ title: "Move the data", body: "Waiting on setup: read-only until 18 Dec." });
    await c.db.insert(wikiPages).values({
      companyId: c.company.id,
      slug: "setup-plan",
      title: "Setup plan",
      body: "Phase 1 is read only until 18 December.",
    });
    const card = await c.signoffCard(source.id);
    await c.svc.answer(card.id, APPROVE_MERGE, { by: "leon" });

    const wakes = staleWakes(c.woken);
    expect(wakes).toHaveLength(1);
    const note = wakes[0]!.note ?? "";
    expect(wakes[0]!.agentId).toBe(c.ceo.id);
    expect(note).toContain("read-only until 18 Dec");
    expect(note).toContain("Agent instructions");
    expect(note).toContain("Engineer");
    expect(note).toContain("CEO");
    expect(note).toContain("Setup hold");
    expect(note).toContain("TST-1");
    expect(note).toContain("description");
    expect(note).toContain("state note");
    expect(note).toContain("TST-2");
    expect(note).toContain("Wiki");
    expect(note).toContain("Setup plan");

    // A later sign-off on the same hold wording does not wake the CEO again.
    const again = await c.signoffCard(source.id);
    await c.svc.answer(again.id, APPROVE_MERGE, { by: "leon" });
    expect(staleWakes(c.woken)).toHaveLength(1);
    const rows = await c.db.select().from(activity).where(eq(activity.kind, "hold_wording_wake"));
    expect(rows).toHaveLength(1);
  });

  it("sends no wake when nothing else still names the hold", async () => {
    const c = (ctx = await setup());
    const source = await c.ticket({ body: "Setup is done.", stateNote: "Ready for sign-off." });
    const card = await c.signoffCard(source.id, 'Approve the setup sign-off? The "read-only until 18 Dec" hold ends on sign-off.');
    await c.svc.answer(card.id, APPROVE_MERGE, { by: "leon" });
    expect(staleWakes(c.woken)).toEqual([]);
  });

  it("sends no wake when the signed-off ticket itself is the only place carrying the hold wording", async () => {
    const c = (ctx = await setup());
    const source = await c.ticket({ body: "Setup phase: read-only until 18 Dec.", stateNote: "Read-only until 18 Dec." });
    const card = await c.signoffCard(source.id, "Approve the setup sign-off?");
    await c.svc.answer(card.id, APPROVE_MERGE, { by: "leon" });
    expect(staleWakes(c.woken)).toEqual([]);
  });

  it("ignores done tickets and retired agents' instructions", async () => {
    const c = (ctx = await setup());
    const source = await c.ticket({ body: "Setup is done.", stateNote: "Ready for sign-off." });
    await c.ticket({ title: "Old setup", body: "Read-only until 18 Dec.", systemState: "done" });
    await c.db.update(agents).set({ instructions: "Keep the server read-only until 18 Dec.", retiredAt: new Date() }).where(eq(agents.id, c.eng.id));
    const card = await c.signoffCard(source.id, 'Approve the setup sign-off? The "read-only until 18 Dec" hold ends on sign-off.');
    await c.svc.answer(card.id, APPROVE_MERGE, { by: "leon" });
    expect(staleWakes(c.woken)).toEqual([]);
  });

  it("also checks after the owner approves a plan", async () => {
    const c = (ctx = await setup());
    const source = await c.ticket({ body: "Phase 1 is read-only until 18 Dec.", systemState: "blocked" });
    await c.db.update(agents).set({ instructions: "Remember the plan holds the server read-only until 18 Dec." }).where(eq(agents.id, c.eng.id));
    const [card] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        question: `Approve Engineer's plan for "${source.title}"?`,
        options: [APPROVE_PLAN, "Keep planning"],
        recommendedOption: APPROVE_PLAN,
        tier: "owner",
        context: { type: "question", plan: true, ticketId: source.id, planText: "Phase 1 is read-only until 18 Dec." },
      })
      .returning();
    await c.svc.answer(card!.id, APPROVE_PLAN, { by: "leon" });
    const wakes = staleWakes(c.woken);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.note).toContain("Engineer");
    expect(wakes[0]!.note).toContain("read-only until 18 Dec");
  });
});
