// BOS-4290: an owner's sign-off or plan approval that ends a named hold wakes the CEO once, listing every place the
// old hold wording still appears; nothing is sent when no copy remains.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agentNotes, agents, companies, decisions, projects, tickets, wikiPages } from "../src/db/schema.js";
import { APPROVE_MERGE, APPROVE_PLAN, decisionsService } from "../src/services/decisions.js";
import { STALE_HOLD_WAKE_REASON, findHolds, matchesHold, notifyStaleHoldWording } from "../src/services/hold-wording.js";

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
    expect(findHolds("Until 18 Dec, the server is read-only.")).toHaveLength(1);
    expect(matchesHold("The wiki says read only until 18 December.", holds[0]!)).toBe(true);
    expect(matchesHold("The wiki says read-only until December 18th.", holds[0]!)).toBe(true);
    expect(matchesHold("The wiki says read-only until 2026-12-18.", holds[0]!)).toBe(true); // test-clock-ok: spelling text, not a clock input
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

  it("matches a hold word and date only when they share one passage", () => {
    const holds = findHolds("Setup phase: the server stays read-only until 18 Dec.");
    expect(
      matchesHold("The report page is read-only for viewers.\n\n## 18 December\n\nShipped the new roadmap page.", holds[0]!),
    ).toBe(false);
    expect(matchesHold("The report page is read-only for viewers.\n\nAnd 18 December shipped the new page.", holds[0]!)).toBe(false);
    expect(matchesHold("The server stays read-only until\n18 December.", holds[0]!)).toBe(true);
    expect(matchesHold("Notes:\n- The server is read-only until 18 Dec.\n- Other work.", holds[0]!)).toBe(true);
  });

  it("joins wrapped list item continuation lines and reads 'Dec. 18' as one sentence", () => {
    const wrapped = "- Keep the server read-only\n  until 18 Dec.\n- Other work.";
    const detected = findHolds(wrapped);
    expect(detected).toHaveLength(1);
    expect(detected[0]!.phrase).toContain("read-only until 18 Dec");
    expect(matchesHold(wrapped, detected[0]!)).toBe(true);
    expect(matchesHold("- Keep the server read-only\n  until 18 Dec.", findHolds("Setup: read-only until 18 Dec.")[0]!)).toBe(true);

    const abbreviated = findHolds("Setup: the server stays read-only until Dec. 18.");
    expect(abbreviated).toHaveLength(1);
    expect(matchesHold("The server stays read-only until Dec. 18.", abbreviated[0]!)).toBe(true);
    expect(matchesHold("The server stays read-only until Dec. 18.", findHolds("Setup: read-only until 18 Dec.")[0]!)).toBe(true);
  });

  it("treats separate table rows as separate passages", () => {
    const holds = findHolds("Setup: read-only until 18 Dec.");
    expect(matchesHold("| Page | Note |\n| --- | --- |\n| report | read-only |\n| date | 18 Dec |", holds[0]!)).toBe(false);
    expect(matchesHold("| Page | Note |\n| --- | --- |\n| setup | read-only until 18 Dec |\n| other | done |", holds[0]!)).toBe(true);
  });

  it("does not treat dated history or status wording as a named hold", () => {
    expect(findHolds("An update hold started at 17:42 UTC on 16 Dec.")).toHaveLength(0);
    expect(findHolds("The merge was blocked by a flaky test on 14 December and has since passed.")).toHaveLength(0);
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

  it("does not treat ordinary wait or blocked wording as a named hold", () => {
    expect(findHolds("Waiting for review before merge.")).toHaveLength(0);
    expect(findHolds("Blocked on the runner when it restarts.")).toHaveLength(0);
    expect(findHolds("Blocked until the check passes.")).toHaveLength(0);
  });

  it("does not read technical wording from approved plans as a hold (BOS-4873)", () => {
    const technicalLines = [
      "I could be woken before watch end: read the watch date, change nothing and keep waiting.",
      "When this works, the owner sees approved changes clear the merge queue noticeably faster because tickets that do not touch the server or web app no longer repeat related server or web test suites for tickets ahead of them, while every ticket's own changes ... still run their full required test coverage",
      "**Only when `wait > 0`**, query `settings` for `owner_password_reset_at`; if its timestamp is newer than `lastResetClearedAt`, update `lastResetClearedAt`, call `logins.clearBefore(resetMs)`, and re-check `wait`.",
      "After each `up -d`, wait for `converge()` to return the updater to `--to`'s digest and assert: exit 0 with no name clash",
      "Removing `<project>-updater-old` too early could interrupt its post-reply `attachSelfNetwork`. Mitigated by waiting via `waitForOldUpdaterExit` and removing `-old` strictly only when `State.Running === false`",
      "`down --remove-orphans` on TrueNAS exits non-zero because active server/launcher/runner containers hold project networks open. The spare-box TrueNAS run will measure the exact Compose exit code and network output before we change the TrueNAS guide's wording",
      'Settings → Server and runner → Updates: a new "Waiting for checks" state, with the list and the button beside Cancel the update, and the confirm in place below.',
    ];
    for (const line of technicalLines) expect(findHolds(line), line).toHaveLength(0);
  });

  it("does not read requests, negated waits or ended waits as a hold (BOS-4873)", () => {
    const notHolds = [
      "**Owner's decision, 26 December 2026 (chat):** build ChatGPT plan support now, without waiting for OpenAI's reply (BOS-4798).",
      "Build it now anyway, do not wait for me to get the approval you asked for",
      "so it does not wait for those answers",
      'Owner\'s request (11 Dec): "stop checks & merges when a release is waiting - this could be manually triggered by me via a button or by you if I ask you to."',
      "BOS-4886 was waiting on BOS-4798 → has merged.",
    ];
    for (const line of notHolds) expect(findHolds(line), line).toHaveLength(0);
  });

  it("does not match a clock time as a date", () => {
    const hold = findHolds("Setup: read-only until 11 Dec.")[0]!;
    expect(matchesHold("Release log 7 Dec 11:30: the server is read-only.", hold)).toBe(false);
    expect(matchesHold("Release log 3 Dec 11:30: the server is read-only.", hold)).toBe(false);
    expect(matchesHold("The server is read-only until 11 Dec 11:30.", hold)).toBe(true);
  });

  it("recognises an undated hold that waits on a ticket reference or a named phase", () => {
    const ticketHold = findHolds("The release waits pending BOS-123.");
    expect(ticketHold).toHaveLength(1);
    expect(matchesHold("Still pending BOS-123.", ticketHold[0]!)).toBe(true);
    const phaseHold = findHolds("The server stays read-only until the setup phase.");
    expect(phaseHold).toHaveLength(1);
    expect(matchesHold("Still read-only until the setup phase.", phaseHold[0]!)).toBe(true);
  });

  it("meets the ticket acceptance checks for undated technical sentences and real holds", () => {
    expect(
      findHolds(
        "It writes oom_score_adj from the start wrapper (no-core.ts) before landlock_restrict_self (the fence makes /proc read-only, fence.ts L47) and before exec, best-effort: a refused write (AppArmor, BOS-4032) is logged once and never aborts",
      ),
    ).toHaveLength(0);
    const technical = [
      "This path stays blocked before the cache is warmed.",
      "We wait once the worker reports ready.",
      "The migration is paused when the lock is held by another process.",
    ];
    for (const line of technical) expect(findHolds(line), line).toHaveLength(0);

    expect(findHolds("Do not start until the owner approves the setup plan")).toHaveLength(1);
    expect(findHolds("On hold until BOS-12 is signed off by the owner")).toHaveLength(1);
  });

  it("keeps real holds whose condition uses present perfect (BOS-4873)", () => {
    for (const line of [
      "On hold until BOS-12 has merged.",
      "Blocked until BOS-12 has closed.",
      "After BOS-10 has merged, keep the server read-only until 18 Dec.",
    ]) {
      expect(findHolds(line), line).toHaveLength(1);
    }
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

  it("sends no wake when the BOS-4449 start-up sentence is in the ticket and on a wiki page", async () => {
    const c = (ctx = await setup());
    const sentence =
      "It writes oom_score_adj from the start wrapper (no-core.ts) before landlock_restrict_self (the fence makes /proc read-only, fence.ts L47) and before exec, best-effort: a refused write (AppArmor, BOS-4032) is logged once and never aborts";
    const source = await c.ticket({ body: sentence });
    await c.db.insert(wikiPages).values({
      companyId: c.company.id,
      slug: "dr-098",
      title: "DR-098",
      body: sentence,
    });
    const card = await c.signoffCard(source.id);
    await c.svc.answer(card.id, APPROVE_MERGE, { by: "leon" });
    expect(staleWakes(c.woken)).toEqual([]);
  });

  it("sends no wake for ordinary waiting or blocked wording on a sign-off", async () => {
    const c = (ctx = await setup());
    const source = await c.ticket({ body: "Setup is done.", stateNote: "Ready for sign-off." });
    await c.ticket({ title: "Review work", body: "Waiting for review before merge." });
    await c.ticket({ title: "Runner work", body: "Blocked on the runner when it restarts." });
    await c.ticket({ title: "Check work", body: "Blocked until the check passes." });
    const card = await c.signoffCard(source.id, "Approve sign-off? Blocked on the runner when it restarts.");
    await c.svc.answer(card.id, APPROVE_MERGE, { by: "leon" });
    expect(staleWakes(c.woken)).toEqual([]);
  });

  it("wakes for a dateless hold with a multi-word bound", async () => {
    const c = (ctx = await setup());
    const source = await c.ticket({ body: "The team waits pending the owner's sign-off of the setup phase." });
    await c.db.update(agents).set({ instructions: "Still pending the owner's sign-off of the setup phase." }).where(eq(agents.id, c.eng.id));
    const card = await c.signoffCard(source.id, "Approve the setup?");
    await c.svc.answer(card.id, APPROVE_MERGE, { by: "leon" });
    const wakes = staleWakes(c.woken);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.note).toContain("Engineer");
  });

  it("ignores a plain question with no ticket even when its answer starts with Approve", async () => {
    const c = (ctx = await setup());
    const [card] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        question: "Approve the read-only until 18 Dec setup?",
        options: ["Approve it", "Not yet"],
        recommendedOption: "Approve it",
        tier: "owner",
        context: { type: "question" },
      })
      .returning();
    await c.svc.answer(card!.id, "Approve it", { by: "leon" });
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

  it("sends no wake when the hold word and its date appear in separate sections of another page", async () => {
    const c = (ctx = await setup());
    const source = await c.ticket({ body: "Setup phase: the server stays read-only until 18 Dec.", stateNote: "Waiting on sign-off." });
    await c.db.insert(wikiPages).values({
      companyId: c.company.id,
      slug: "roadmap-notes",
      title: "Roadmap notes",
      body: "The report page is read-only for viewers.\n\n## 18 December\n\nShipped the new roadmap page.",
    });
    const card = await c.signoffCard(source.id);
    await c.svc.answer(card.id, APPROVE_MERGE, { by: "leon" });
    expect(staleWakes(c.woken)).toEqual([]);
  });

  it("wakes once for each of two different holds sharing the same word and date", async () => {
    const c = (ctx = await setup());
    const first = await c.ticket({ body: "Setup phase A: read-only until 18 Dec." });
    const second = await c.ticket({ body: "Setup phase B: read-only until 18 Dec." });
    const cardA = await c.signoffCard(first.id, 'Approve setup A? "read-only until 18 Dec".');
    await c.svc.answer(cardA.id, APPROVE_MERGE, { by: "leon" });
    const cardB = await c.signoffCard(second.id, 'Approve setup B? "read-only until 18 Dec".');
    await c.svc.answer(cardB.id, APPROVE_MERGE, { by: "leon" });
    expect(staleWakes(c.woken)).toHaveLength(2);
  });

  it("reports the same dateless-year wording again in a later year", async () => {
    const c = (ctx = await setup());
    const source = await c.ticket({ body: "Setup phase: read-only until 18 Dec." });
    await c.ticket({ title: "Still holds", body: "Remember: the server is read-only until 18 Dec." });
    const woken: Array<{ agentId: string; reason: string; note?: string | null }> = [];
    const wake = async (w: { agentId: string; reason: string; note: string; priority?: number }) => {
      woken.push(w);
      return { status: "queued" };
    };
    await notifyStaleHoldWording(c.db, {
      companyId: c.company.id,
      trigger: { action: "sign-off", ticketId: source.id },
      texts: [source.body!],
      wake,
      now: new Date("2026-12-10T10:00:00Z"),
    });
    expect(woken).toHaveLength(1);
    await notifyStaleHoldWording(c.db, {
      companyId: c.company.id,
      trigger: { action: "sign-off", ticketId: source.id },
      texts: [source.body!],
      wake,
      now: new Date("2027-12-10T10:00:00Z"),
    });
    expect(woken).toHaveLength(2);
  });

  it("ends a long list with how many places were left out and how to find them", async () => {
    const c = (ctx = await setup());
    const source = await c.ticket({ body: "Setup phase: read-only until 18 Dec." });
    const filler = "Background context about the setup phase and its long description ".repeat(4);
    await c.db.insert(tickets).values(
      Array.from({ length: 60 }, (_, i) => ({
        companyId: c.company.id,
        projectId: c.project.id,
        title: `Still holds ${i}`,
        number: 100 + i,
        systemState: "review" as const,
        body: `${filler}The server is read-only until 18 Dec.`,
      })),
    );
    const card = await c.signoffCard(source.id);
    await c.svc.answer(card.id, APPROVE_MERGE, { by: "leon" });
    const wakes = staleWakes(c.woken);
    expect(wakes).toHaveLength(1);
    const note = wakes[0]!.note ?? "";
    expect(note.length).toBeLessThanOrEqual(8000);
    expect(note).toMatch(/and \d+ more places? not listed here: search/);
  });
});

describe("the owner's approval directly on the ticket (review-rounds.ts)", () => {
  it("wakes the CEO, calls it an approval rather than a sign-off, and skips the ticket itself", async () => {
    const { db, close } = await openPglite();
    const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
    try {
      const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
      const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
      const co = (await built.app.inject({ method: "POST", url: "/api/companies", headers: { cookie }, payload: { name: "App Co" } })).json() as { company: { id: string }; ceo: { id: string } };
      const [project] = await db.insert(projects).values({ companyId: co.company.id, name: "Dev" }).returning();
      const [source] = await db
        .insert(tickets)
        .values({ companyId: co.company.id, projectId: project!.id, title: "Setup the server", number: 1, systemState: "review", body: "Setup phase: the server stays read-only until 18 Dec." })
        .returning();
      await db.insert(agents).values({ companyId: co.company.id, name: "Engineer", role: "worker", agentKind: "opencode", instructions: "Keep the server read-only until 18 Dec." });

      const woken: Array<{ agentId: string; reason: string; note?: string | null }> = [];
      built.review.setWakeHook(async (agentId, w) => {
        woken.push({ agentId, ...w });
        return { status: "queued" };
      });
      built.review.landApproved = (async () => ({ verdict: "approved", outcome: "landing", delivered: null })) as unknown as typeof built.review.landApproved;

      await built.review.approve(source!, { reviewer: "the owner" });
      const wakes = staleWakes(woken);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.note).toContain("The owner's approval on APP-1");
      expect(wakes[0]!.note).not.toContain("sign-off");
      expect(wakes[0]!.note).toContain("Agent instructions");
      expect(wakes[0]!.note).toContain("Engineer");
    } finally {
      await built.app.close();
      await close();
    }
  });
});
