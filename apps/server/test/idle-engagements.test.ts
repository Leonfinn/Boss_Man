// BOS-4301: the daily idle-engagement check. An open engagement nobody has touched for 3 days goes on ONE CEO wake per
// company, with its age, whose move it is and a suggested next step; one with activity inside the 3 days does not; a named
// engagement stays quiet for 7 days unless it moves; an agreed later date keeps it quiet until then; and the check never
// raises an owner card.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite, type Db } from "../src/db/client.js";
import { agents, companies, decisions, engagementMessages, engagements, projects, settings, tickets } from "../src/db/schema.js";
import { sweepService } from "../src/services/sweeps.js";

const DAY = 86_400_000;
type Wake = { agentId: string; reason: string; note?: string | null; ticketId?: string | null };

let ctx: { db: Db; close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

/** Two companies, each with a CEO; one engagement between them, with a thread message at `at`. */
async function setup() {
  const { db, close } = await openPglite();
  ctx = { db, close };
  const [requester] = await db.insert(companies).values({ name: "App Co" }).returning();
  const [provider] = await db.insert(companies).values({ name: "Homelab Co", ownerApprovesEngagements: false }).returning();
  const [reqCeo] = await db.insert(agents).values({ companyId: requester!.id, name: "App CEO", role: "ceo", agentKind: "claude" }).returning();
  const [provCeo] = await db.insert(agents).values({ companyId: provider!.id, name: "Homelab CEO", role: "ceo", agentKind: "claude" }).returning();
  const [provProject] = await db.insert(projects).values({ companyId: provider!.id, name: "Ops" }).returning();
  return { db, close, requester: requester!, provider: provider!, reqCeo: reqCeo!, provCeo: provCeo!, provProject: provProject! };
}

/** Seeds an engagement and returns it; `messageAt` (null skips the message) sets the newest thread message's time. */
async function seedEngagement(
  db: Db,
  c: Awaited<ReturnType<typeof setup>>,
  opts: { title: string; status?: (typeof engagements.$inferInsert)["status"]; messageAt?: Date | null; quietUntil?: Date | null; created?: Date },
) {
  const [e] = await db
    .insert(engagements)
    .values({
      requesterCompanyId: c.requester.id,
      providerCompanyId: c.provider.id,
      title: opts.title,
      scope: "Do the work",
      acceptanceCriteria: [],
      status: opts.status ?? "delivered",
      quietUntil: opts.quietUntil ?? null,
      // Created well before `t` (the tests' clock), so it isn't later than the engagement's own last activity.
      createdAt: opts.created ?? new Date("2026-11-01T00:00:00Z"),
    })
    .returning();
  if (opts.messageAt !== null) {
    await db.insert(engagementMessages).values({ engagementId: e!.id, fromCompanyId: c.provider.id, kind: "delivered", body: "Delivered.", createdAt: opts.messageAt ?? new Date(Date.now() - 10 * DAY) });
  }
  return e!;
}

/** A sweep service over `db` with every wake captured, at a fixed clock time `t`. */
function sweepsAt(db: Db, t: Date, wakes: Wake[], logs: string[] = []) {
  return sweepService(db, {
    now: () => t,
    wake: async (w) => {
      wakes.push(w as Wake);
      return {};
    },
    isConnected: () => true,
    endRun: async () => ({}),
    endUnconfirmedCancels: async () => ({}),
    alert: async () => null,
    log: (m: string) => logs.push(m),
  });
}

/** Advances the daily gate so a following pass at `t` can run again (a real clock would have waited a day). */
async function clearDailyGate(db: Db) {
  await db.delete(settings).where(eq(settings.key, "idle_engagements_since"));
}

describe("idle engagements (BOS-4301)", () => {
  it("lists an engagement idle for 3+ days in one CEO wake per company, with age, whose move and a next step", async () => {
    const c = await setup();
    const t = new Date("2026-12-16T09:00:00Z");
    // Delivered 10 days ago: idle, and the requester's move (sign off).
    await seedEngagement(c.db, c, { title: "Deploy v1.4", status: "delivered", messageAt: new Date(t.getTime() - 10 * DAY) });
    const wakes: Wake[] = [];
    const logs: string[] = [];
    const pass = await sweepsAt(c.db, t, wakes, logs).run(async () => ({ raised: 0 }));
    if (pass.failedSteps.length) throw new Error(`failed steps: ${pass.failedSteps.join(",")} logs: ${logs.join(" | ")}`);
    const reqWakes = wakes.filter((w) => w.agentId === c.reqCeo.id && w.reason === "idle engagements");
    const provWakes = wakes.filter((w) => w.agentId === c.provCeo.id && w.reason === "idle engagements");
    expect(reqWakes).toHaveLength(1);
    expect(provWakes).toHaveLength(1);
    expect(pass.idleEngagements).toEqual({ woken: 2 });
    const note = reqWakes[0]!.note!;
    expect(note).toMatch(/Deploy v1\.4/);
    expect(note).toMatch(/10 days idle/);
    // The requester's move on a delivery: sign it off.
    expect(note).toMatch(/your move/);
    expect(note).toMatch(/sign it off/);
    // The provider's move is theirs: chase the requester to sign off.
    expect(provWakes[0]!.note!).toMatch(/App Co's move/);
    // And no owner card is raised for this feature.
    expect(await c.db.select().from(decisions).where(eq(decisions.kind, "engagement"))).toHaveLength(0);
  });

  it("several idle engagements in one company make exactly one CEO wake that lists them all", async () => {
    const c = await setup();
    const t = new Date("2026-12-16T09:00:00Z");
    await seedEngagement(c.db, c, { title: "Delivered one", status: "delivered", messageAt: new Date(t.getTime() - 5 * DAY) });
    await seedEngagement(c.db, c, { title: "Requested one", status: "requested", messageAt: new Date(t.getTime() - 9 * DAY) });
    await seedEngagement(c.db, c, { title: "In progress one", status: "in_progress", messageAt: new Date(t.getTime() - 4 * DAY) });
    const wakes: Wake[] = [];
    await sweepsAt(c.db, t, wakes).run(async () => ({ raised: 0 }));
    const reqWakes = wakes.filter((w) => w.agentId === c.reqCeo.id && w.reason === "idle engagements");
    expect(reqWakes).toHaveLength(1);
    const note = reqWakes[0]!.note!;
    expect(note).toMatch(/Delivered one/);
    expect(note).toMatch(/Requested one/);
    expect(note).toMatch(/In progress one/);
    // Age and a suggested next step for each: the requested one is the other company's move to answer, or ours to withdraw.
    expect(note).toMatch(/9 days idle/);
    expect(note).toMatch(/to respond, or withdraw it/);
    // One card would go to the owner: there is none for this feature.
    expect(await c.db.select().from(decisions).where(eq(decisions.kind, "engagement"))).toHaveLength(0);
  });

  it("does not list an engagement with activity inside the last 3 days", async () => {
    const c = await setup();
    const t = new Date("2026-12-16T09:00:00Z");
    await seedEngagement(c.db, c, { title: "Busy one", status: "in_progress", messageAt: new Date(t.getTime() - 1 * DAY) });
    const wakes: Wake[] = [];
    await sweepsAt(c.db, t, wakes).run(async () => ({ raised: 0 }));
    expect(wakes.filter((w) => w.reason === "idle engagements")).toHaveLength(0);
  });

  it("counts a provider ticket's recent activity as activity even with no new thread message", async () => {
    const c = await setup();
    const t = new Date("2026-12-16T09:00:00Z");
    const e = await seedEngagement(c.db, c, { title: "Long build", status: "in_progress", messageAt: new Date(t.getTime() - 10 * DAY) });
    // A provider ticket that moved yesterday (work under way), with nothing new in the thread.
    await c.db.insert(tickets).values({ companyId: c.provider.id, projectId: c.provProject.id, number: 1, title: "Do it", engagementId: e.id, lastActivityAt: new Date(t.getTime() - 1 * DAY) });
    const wakes: Wake[] = [];
    await sweepsAt(c.db, t, wakes).run(async () => ({ raised: 0 }));
    expect(wakes.filter((w) => w.reason === "idle engagements")).toHaveLength(0);
  });

  it("names an engagement once and not again within 7 days unless it moved, then again after 7 days", async () => {
    const c = await setup();
    const t = new Date("2026-12-16T09:00:00Z");
    await seedEngagement(c.db, c, { title: "Sign me off", status: "delivered", messageAt: new Date(t.getTime() - 10 * DAY) });

    const first: Wake[] = [];
    await sweepsAt(c.db, t, first).run(async () => ({ raised: 0 }));
    expect(first.filter((w) => w.reason === "idle engagements")).toHaveLength(2); // one per company

    // Three days later: the daily gate is cleared, but the same engagement must not be named again.
    await clearDailyGate(c.db);
    const t2 = new Date(t.getTime() + 3 * DAY);
    const second: Wake[] = [];
    await sweepsAt(c.db, t2, second).run(async () => ({ raised: 0 }));
    expect(second.filter((w) => w.reason === "idle engagements")).toHaveLength(0);

    // After the 7 days, still unchanged: it is named again.
    await clearDailyGate(c.db);
    const t3 = new Date(t.getTime() + 8 * DAY);
    const third: Wake[] = [];
    await sweepsAt(c.db, t3, third).run(async () => ({ raised: 0 }));
    expect(third.filter((w) => w.reason === "idle engagements")).toHaveLength(2);
  });

  it("names an engagement again before 7 days only when something moved on it", async () => {
    const c = await setup();
    const t = new Date("2026-12-16T09:00:00Z");
    const e = await seedEngagement(c.db, c, { title: "Moves", status: "delivered", messageAt: new Date(t.getTime() - 10 * DAY) });
    const first: Wake[] = [];
    await sweepsAt(c.db, t, first).run(async () => ({ raised: 0 }));
    expect(first.filter((w) => w.reason === "idle engagements")).toHaveLength(2);

    // A new thread message two days later, then the daily pass a day after that: it moved, so it is named again.
    const t2 = new Date(t.getTime() + 2 * DAY);
    await c.db.insert(engagementMessages).values({ engagementId: e.id, fromCompanyId: c.requester.id, kind: "message", body: "Still waiting.", createdAt: t2 });
    // Idle time must be 3+ days again: a message 4 days old by t3.
    await clearDailyGate(c.db);
    const t3 = new Date(t2.getTime() + 4 * DAY);
    const second: Wake[] = [];
    await sweepsAt(c.db, t3, second).run(async () => ({ raised: 0 }));
    expect(second.filter((w) => w.reason === "idle engagements")).toHaveLength(2);
  });

  it("keeps an engagement quiet until an agreed later date", async () => {
    const c = await setup();
    const t = new Date("2026-12-16T09:00:00Z");
    await seedEngagement(c.db, c, { title: "Check running", status: "in_progress", messageAt: new Date(t.getTime() - 10 * DAY), quietUntil: new Date(t.getTime() + 8 * DAY) });
    const wakes: Wake[] = [];
    await sweepsAt(c.db, t, wakes).run(async () => ({ raised: 0 }));
    expect(wakes.filter((w) => w.reason === "idle engagements")).toHaveLength(0);
    // Once the agreed date has passed and it is still idle, the next daily pass lists it again.
    await clearDailyGate(c.db);
    const after = new Date(t.getTime() + 9 * DAY);
    const laterWakes: Wake[] = [];
    await sweepsAt(c.db, after, laterWakes).run(async () => ({ raised: 0 }));
    expect(laterWakes.filter((w) => w.reason === "idle engagements")).toHaveLength(2);
  });

  it("runs at most once a day", async () => {
    const c = await setup();
    const t = new Date("2026-12-16T09:00:00Z");
    await seedEngagement(c.db, c, { title: "Idle", status: "delivered", messageAt: new Date(t.getTime() - 10 * DAY) });
    const wakes: Wake[] = [];
    const sweeps = sweepsAt(c.db, t, wakes);
    await sweeps.run(async () => ({ raised: 0 }));
    // Minutes later, a fresh pass (a new service, as after a restart) must not sweep again: the gate is in the settings row.
    const soon = new Date(t.getTime() + 10 * 60_000);
    await sweepsAt(c.db, soon, wakes).run(async () => ({ raised: 0 }));
    expect(wakes.filter((w) => w.reason === "idle engagements")).toHaveLength(2); // just the first pass's two
    // A day later the gate allows the next daily pass (the 7-day re-flag rule still keeps this engagement quiet).
    const nextDay = new Date(t.getTime() + DAY + 60_000);
    const pass = await sweepsAt(c.db, nextDay, wakes).run(async () => ({ raised: 0 }));
    expect(pass.failedSteps).toEqual([]);
    expect(wakes.filter((w) => w.reason === "idle engagements")).toHaveLength(2);
    expect((await c.db.select().from(settings).where(eq(settings.key, "idle_engagements_since")))[0]!.value).toEqual({ at: nextDay.toISOString() });
  });

  it("wakes no one and raises nothing when every engagement is busy", async () => {
    const c = await setup();
    const t = new Date("2026-12-16T09:00:00Z");
    await seedEngagement(c.db, c, { title: "Fresh", status: "requested", messageAt: new Date(t.getTime() - 1 * DAY) });
    const wakes: Wake[] = [];
    const pass = await sweepsAt(c.db, t, wakes).run(async () => ({ raised: 0 }));
    expect(pass.idleEngagements).toEqual({ woken: 0 });
    expect(wakes.filter((w) => w.reason === "idle engagements")).toHaveLength(0);
    expect(await c.db.select().from(decisions).where(eq(decisions.kind, "engagement"))).toHaveLength(0);
  });

  it("leaves out an engagement waiting on the owner's approval", async () => {
    const c = await setup();
    const t = new Date("2026-12-16T09:00:00Z");
    await c.db.update(companies).set({ ownerApprovesEngagements: true }).where(eq(companies.id, c.provider.id));
    const e = await seedEngagement(c.db, c, { title: "Awaiting owner", status: "requested", messageAt: new Date(t.getTime() - 10 * DAY) });
    await c.db.insert(decisions).values({
      companyId: c.provider.id,
      kind: "engagement",
      question: "Approve the work?",
      options: ["Approve", "Reject"],
      recommendedOption: "Approve",
      raisedByAgentId: c.provCeo.id,
      context: { type: "engagement", engagementId: e.id },
    });
    const wakes: Wake[] = [];
    const pass = await sweepsAt(c.db, t, wakes).run(async () => ({ raised: 0 }));
    expect(pass.idleEngagements).toEqual({ woken: 0 });
    expect(wakes.filter((w) => w.reason === "idle engagements")).toHaveLength(0);
  });

  it("a failed wake is retried on the next pass and does not skip the other company", async () => {
    const c = await setup();
    const t = new Date("2026-12-16T09:00:00Z");
    await seedEngagement(c.db, c, { title: "Retry me", status: "delivered", messageAt: new Date(t.getTime() - 10 * DAY) });
    const wakes: Wake[] = [];
    let failRequester = true;
    const runPass = async (at: Date) => {
      const sweeps = sweepService(c.db, {
        now: () => at,
        wake: async (w) => {
          if (w.agentId === c.reqCeo.id && failRequester) throw new Error("wake failed");
          wakes.push(w as Wake);
          return {};
        },
        isConnected: () => true,
        endRun: async () => ({}),
        endUnconfirmedCancels: async () => ({}),
        alert: async () => null,
        log: () => {},
      });
      return sweeps.run(async () => ({ raised: 0 }));
    };
    await runPass(t);
    // The other company was still woken in the same pass.
    expect(wakes.filter((w) => w.agentId === c.provCeo.id && w.reason === "idle engagements")).toHaveLength(1);
    expect(wakes.filter((w) => w.agentId === c.reqCeo.id && w.reason === "idle engagements")).toHaveLength(0);
    // The daily gate was not consumed, so the next pass retries only the company whose wake failed.
    expect(await c.db.select().from(settings).where(eq(settings.key, "idle_engagements_since"))).toHaveLength(0);
    failRequester = false;
    await runPass(new Date(t.getTime() + 60_000));
    const reqWakes = wakes.filter((w) => w.agentId === c.reqCeo.id && w.reason === "idle engagements");
    expect(reqWakes).toHaveLength(1);
    expect(reqWakes[0]!.note!).toMatch(/Retry me/);
    expect(wakes.filter((w) => w.agentId === c.provCeo.id && w.reason === "idle engagements")).toHaveLength(1);
  });
});
