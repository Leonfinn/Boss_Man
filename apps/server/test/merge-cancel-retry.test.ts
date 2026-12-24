// BOS-4171: a merge stopped with cancel_merge is not an interrupted merge. The sweep's one automatic retry and its
// "merge didn't finish" card skip it until someone starts a new attempt (retry_merge or the owner's merge button); a
// merge cut off by a server restart has no such stop on the line, so it is retried as before. The cancel is recorded as
// a "left" (to: cancelled) merge-line row (BOS-3542), which is what the sweep reads, so it survives a restart too.
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { openPglite, type Db } from "../src/db/client.js";
import { activity, agents, companies, decisions, projects, reviewRequests, runners, tickets } from "../src/db/schema.js";
import { cancelMerge } from "../src/services/merge-land.js";
import { lineEvent, MERGE_LINE_KIND } from "../src/services/merge-line.js";
import { sweepService } from "../src/services/sweeps.js";
import type { ReviewCtx } from "../src/services/review-ctx.js";
import type { ReviewSelf } from "../src/services/review.js";

const HOUR = 3_600_000;
// MERGE_MISSED_AFTER_MS is 66 minutes: approve well before that mark.
const APPROVED_AGO = 3 * HOUR;

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function setup() {
  const opened = await openPglite();
  close = opened.close;
  const db = opened.db;
  const clock = { at: Date.now() };
  const [co] = await db.insert(companies).values({ name: "Cancel Co" }).returning();
  const [worker] = await db.insert(agents).values({ companyId: co!.id, name: "Engineer", role: "worker", agentKind: "claude" }).returning();
  const [project] = await db.insert(projects).values({ companyId: co!.id, name: "App", repoUrl: "https://github.com/example/app.git" }).returning();
  await db.insert(runners).values({ companyId: co!.id, name: "r", tokenHash: "h" } as never);
  let n = 0;
  /** An approved ticket in review, as it sits after its merge began. Its run writes an "attempt" merge-line row. */
  const approvedTicket = async (title: string) => {
    const [t] = await db
      .insert(tickets)
      .values({ companyId: co!.id, projectId: project!.id, title, number: ++n, branch: `bossman/t${n}`, risk: "low", systemState: "review", assigneeAgentId: worker!.id })
      .returning();
    await db.insert(reviewRequests).values({ ticketId: t!.id, kind: "code", reviewerAgentId: worker!.id, round: 1, seq: 0, status: "approved", createdAt: new Date(clock.at - APPROVED_AGO - HOUR), decidedAt: new Date(clock.at - APPROVED_AGO) });
    await lineEvent(db, { id: t!.id, companyId: co!.id }, { event: "attempt", by: "a merge" }, new Date(clock.at - APPROVED_AGO + HOUR));
    return t!.id;
  };
  /** The real cancel_merge service call: it requires a running landing, so one is put in the map first, as on the server. */
  const cancel = async (ticketId: string, by: string) => {
    const landings = new Map<string, { state: "running" }>([[ticketId, { state: "running" }]]);
    const ctx = {
      db,
      landings,
      // BOS-4223: cancelMerge also stops the ticket's merge check through deps.cancelCheck; none is wired here.
      deps: {},
      ticketWithRepo: async (id: string) => {
        const [t] = await db.select().from(tickets).where(eq(tickets.id, id));
        return { t };
      },
    } as unknown as ReviewCtx;
    await cancelMerge.call({} as ReviewSelf, ctx, ticketId, { by, byAgentId: worker!.id, companyId: co!.id });
  };
  const attempts = async (ticketId: string) =>
    (await db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MERGE_LINE_KIND))))
      .map((r) => r.detail as { event: string })
      .filter((d) => d.event === "attempt").length;
  const stuckCards = async (ticketId: string) => db.select().from(decisions).where(eq(decisions.dedupeKey, `merge-stuck:${ticketId}`));
  const makeSweeps = (spies: { retryLand?: (id: string) => Promise<unknown>; resumeLand?: (id: string) => Promise<unknown> }) =>
    sweepService(db, {
      now: () => new Date(clock.at),
      wake: async () => ({}),
      isConnected: () => true,
      endRun: async () => ({}),
      endUnconfirmedCancels: async () => ({}),
      alert: async () => null,
      landingActive: () => false,
      retryLand: spies.retryLand ?? (async () => ({})),
      resumeLand: spies.resumeLand ?? (async () => ({})),
    });
  return { db, co: co!, worker: worker!, clock, approvedTicket, cancel, attempts, stuckCards, makeSweeps };
}

describe("a merge stopped with cancel_merge is not an interrupted merge (BOS-4171)", () => {
  it("the interrupted-merge sweep leaves it alone: no new attempt row and no merge-didn't-finish card", async () => {
    const s = await setup();
    const id = await s.approvedTicket("Stopped on purpose");
    await s.cancel(id, "the CEO (Ada)");
    const before = await s.attempts(id);
    const retried: string[] = [];

    const sweeps = s.makeSweeps({ retryLand: async (t) => void retried.push(t) });
    s.clock.at += 2 * HOUR;
    expect(await sweeps.run()).toMatchObject({ unmergedApprovals: 0 });

    expect(retried).toEqual([]);
    expect(await s.attempts(id)).toBe(before);
    expect(await s.stuckCards(id)).toEqual([]);
  });

  it("a merge cut off by a server restart (no cancel) is still retried as before", async () => {
    const s = await setup();
    const id = await s.approvedTicket("Cut off by a restart");
    const retried: string[] = [];

    const sweeps = s.makeSweeps({ retryLand: async (t) => void retried.push(t) });
    s.clock.at += 2 * HOUR;
    expect(await sweeps.run()).toMatchObject({ unmergedApprovals: 1 });

    expect(retried).toEqual([id]);
  });

  it("the restart sweep after a server takes charge also skips it, but still starts an interrupted merge", async () => {
    const s = await setup();
    const stopped = await s.approvedTicket("Stopped on purpose");
    const interrupted = await s.approvedTicket("Cut off by a restart");
    await s.cancel(stopped, "the owner (Cy)");
    const started: string[] = [];

    const sweeps = s.makeSweeps({ resumeLand: async (t) => void started.push(t) });
    const promoted = new Date(s.clock.at);
    s.clock.at += 1 * HOUR;
    expect(await sweeps.resumeMergesOnPromotion(promoted)).toMatchObject({ started: 1, waiting: 0 });

    expect(started).toEqual([interrupted]);
  });
});
