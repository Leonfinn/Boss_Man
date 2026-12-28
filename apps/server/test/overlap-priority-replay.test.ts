// BOS-4743, the replay the BOS-3955 review rule asks for: 24 hours of anonymised live merge_line_records (6 Dec 12:00
// to 7 Dec 12:00 UTC, fixtures/merge-line-6-dec.ts, 89 tickets, 543 rows) and check_line rows (fixtures/check-line-6-7-dec.ts,
// 282 rows, busiest above 5 waiting), run on one clock through the real scheduler and check queue. Mid-day, the one ticket
// held before review behind approved same-files work is marked urgent while it is held: its hold is re-checked at once, the
// ordinary ticket ahead starts waiting for it (approvals kept), its reviews open, and the rest of the day continues.
//
// What it asserts:
//  - this ticket's rule: only the real clash is held; marking the held ticket urgent reverses the hold at once; the
//    ticket ahead now waits on it until merged; no ticket is left held or without its reviews at the end;
//  - no merge check waits behind a later-queued pre-review check, and every queued check starts; the trial and the
//    hold re-check add no check of their own.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, isNotNull } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, checkJobs, ticketDependencies, tickets } from "../src/db/schema.js";
import { record } from "../src/services/activity.js";
import { checkQueue, MERGE_STARVE_MS, QUICK_STARVE_MS } from "../src/services/check-queue.js";
import { MERGE_LINE_KIND } from "../src/services/merge-line.js";
import { resetTrains } from "../src/services/merge-train.js";
import { OVERLAP_HOLD_KIND, releaseLeftOverlapHolds, settleHeldBeforeReview } from "../src/services/overlap-hold.js";
import { DEC6_7_JOBS } from "./fixtures/check-line-6-7-dec.js";
import { FILES, ROWS, TICKET_FILES, type Row } from "./fixtures/merge-line-6-dec.js";
import { clashOnSharedFiles, fakeTrialRunner, type ClashRule } from "./helpers/trial-runner.js";

const START = Date.parse("2026-12-06T12:00:00Z");
const END = Date.parse("2026-12-07T12:00:00Z");
const TICK_MS = 10 * 60_000;
const REVIEW_MS = 60 * 60_000;
const SLOTS = 3;
const ms = (iso: string) => Date.parse(iso);
const filesOf = (who: string) => (TICKET_FILES[who] ?? []).map((i) => FILES[i]!);
const shares = (a: string, b: string) => filesOf(a).some((f) => filesOf(b).includes(f));

/** A's send-back, and the last same-files ticket that merged while A was approved: the day's one clashing pair. */
const A_BACK = ROWS.find((r) => r.who === "A" && r.event === "train_clash")!.at;
const A_FIRST_APPROVED = ROWS.find((r) => r.who === "A" && r.event === "approved")!.at;
const PARTNER = ROWS.filter((r) => r.event === "merged" && r.at > A_FIRST_APPROVED && r.at < A_BACK && shares(r.who, "A")).at(-1)!.who;
const isClashingPair = (x: string, y: string) => [x, y].sort().join() === ["A", PARTNER].sort().join();

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (url: string, payload: object) => built.app.inject({ method: "POST", url, headers: { cookie }, payload });
  const co = (await req("/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const dev = (await req(`/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  await req(`/api/companies/${co.company.id}/agents`, { name: "Other" });
  const project = (await req(`/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const trial = await fakeTrialRunner(db, co.company.id, () => [], built.runners as never);
  return { ...built, db, close, companyId: co.company.id, dev, project, trial };
}

beforeEach(async () => {
  resetTrains();
  vi.useFakeTimers({ toFake: ["Date"], now: START - 2 * REVIEW_MS });
  ctx = await setup();
});
afterEach(async () => {
  vi.useRealTimers();
  await ctx.app.close();
  await ctx.close();
});

const real: ClashRule = async (held, ahead) => {
  const rows = await ctx.db.select({ id: tickets.id, title: tickets.title }).from(tickets);
  const who = (id: string) => rows.find((r) => r.id === id)!.title.replace("Ticket ", "");
  return isClashingPair(who(held), who(ahead)) ? [filesOf(who(held)).find((f) => filesOf(who(ahead)).includes(f))!] : [];
};

type Out = {
  holds: Array<{ who: string; behind: string[]; at: number }>;
  freed: Map<string, number>;
  heldAt: Map<number, string[]>;
  neverReviewed: string[];
  queued: number;
  started: number;
  mergeWaits: string[];
  busiest: number;
  markAt: number | null;
  afterMarkHeld: string[];
  afterMarkPartnerWaiters: string[];
};

async function replay(ruleAt: (t: number) => ClashRule, markAfter: number): Promise<Out> {
  const { db, companyId, scheduler, trial } = ctx;
  const letters = [...new Set(ROWS.map((r) => r.who))];
  const ids = new Map<string, string>();
  for (const [i, who] of letters.entries()) {
    const [t] = await db.insert(tickets).values({ companyId, projectId: ctx.project.id, title: `Ticket ${who}`, number: i + 1, assigneeAgentId: ctx.dev.id, systemState: "in_progress", diffFiles: filesOf(who) }).returning({ id: tickets.id });
    ids.set(who, t!.id);
  }
  const name = new Map([...ids].map(([who, id]) => [id, who]));
  const out: Out = { holds: [], freed: new Map(), heldAt: new Map(), neverReviewed: [], queued: 0, started: 0, mergeWaits: [], busiest: 0, markAt: null, afterMarkHeld: [], afterMarkPartnerWaiters: [] };

  let clock = START - 2 * REVIEW_MS;
  const at = (t: number) => {
    clock = Math.max(clock + 1, t);
    vi.setSystemTime(clock);
    return new Date(clock);
  };

  const waiting = new Map<string, Row[]>();
  const opened = new Set<string>();
  const heldNow = async () => (await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.systemState, "review"), isNotNull(tickets.reviewHeldAt)))).map((r) => name.get(r.id)!);
  const review = async (who: string, t: number) => {
    const now = at(t);
    const id = ids.get(who)!;
    trial.setRule(ruleAt(clock));
    await db.update(tickets).set({ systemState: "review", stateChangedAt: now }).where(eq(tickets.id, id));
    await scheduler.onTicketReview(id, null);
    if ((await heldNow()).includes(who)) waiting.set(who, waiting.get(who) ?? []);
    else opened.add(who);
  };
  const apply = async (r: Row, t: number) => {
    const now = at(t);
    const id = ids.get(r.who)!;
    await record(db, { companyId, ticketId: id, kind: MERGE_LINE_KIND, summary: r.event, detail: { event: r.event }, at: now });
    if (r.event === "approved") await db.update(tickets).set({ systemState: "review", stateChangedAt: now }).where(eq(tickets.id, id));
    if (r.event === "left") await db.update(tickets).set({ systemState: "in_progress", stateChangedAt: now }).where(eq(tickets.id, id));
    if (r.event === "merged") {
      await db.update(tickets).set({ systemState: "done", mergeCommit: "c".repeat(40), mergedAt: now, stateChangedAt: now }).where(eq(tickets.id, id));
      await scheduler.onTicketMerged(id);
    }
  };
  const settle = async (t: number) => {
    for (let changed = true; changed; ) {
      changed = false;
      const held = new Set(await heldNow());
      for (const who of [...waiting.keys()]) {
        if (held.has(who)) continue;
        const rows = waiting.get(who)!;
        waiting.delete(who);
        out.freed.set(who, clock);
        const [cur] = await db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, ids.get(who)!));
        if (cur!.state !== "review") await review(who, t);
        if (waiting.has(who)) waiting.set(who, rows);
        else {
          opened.add(who);
          for (const r of rows) await apply(r, t);
        }
        changed = true;
      }
    }
  };
  const sweep = async (t: number) => {
    const now = at(t);
    trial.setRule(ruleAt(clock));
    await releaseLeftOverlapHolds(db, (id) => scheduler.releaseIfUnblocked(id), () => now);
    await settleHeldBeforeReview(db, (id) => scheduler.releaseIfUnblocked(id), () => now);
    await settle(t);
    // BOS-4743: mark the held ticket urgent while it is held behind A; its hold must be re-checked at once.
    if (out.markAt === null && t >= markAfter && (await heldNow()).includes(PARTNER)) {
      out.markAt = clock;
      await ctx.work.updateTicket(ids.get(PARTNER)!, { urgent: true });
      await settle(t);
      out.afterMarkHeld = await heldNow();
      out.afterMarkPartnerWaiters = (await db.select({ who: ticketDependencies.blockedTicketId }).from(ticketDependencies).where(eq(ticketDependencies.blockerTicketId, ids.get(PARTNER)!))).map((r) => name.get(r.who)!);
    }
    out.heldAt.set(t, await heldNow());
  };

  const q = checkQueue(db);
  await q.setSlots(SLOTS);
  const seen = new Set<string>();
  const jobs = DEC6_7_JOBS.filter((j) => j.started && j.finished).filter((j) => !seen.has(`${j.ticket} ${j.kind} ${j.queued}`) && !!seen.add(`${j.ticket} ${j.kind} ${j.queued}`));
  type Live = { id: string; kind: "merge" | "pre_review"; scope: "quick" | "full"; queuedAt: number; ranMs: number };
  const inLine = new Map<string, Live>();
  let running: Array<Live & { endsAt: number }> = [];
  const claim = async (t: number) => {
    const now = at(t);
    const lateMerge = [...inLine.values()].some((w) => w.kind === "merge" && clock - w.queuedAt >= MERGE_STARVE_MS);
    for (const c of await q.claimNext(null, now, companyId)) {
      const j = inLine.get(c.id)!;
      inLine.delete(c.id);
      const long = running.filter((r) => r.kind === "merge" || r.scope === "full").length;
      const reserved = j.scope === "quick" && long >= SLOTS - 1;
      const starved = clock - j.queuedAt >= QUICK_STARVE_MS && !lateMerge;
      if (j.kind === "pre_review" && !reserved && !starved) for (const w of inLine.values()) if (w.kind === "merge" && w.queuedAt < j.queuedAt) out.mergeWaits.push(`${j.id} started ahead of merge ${w.id}`);
      running.push({ ...j, endsAt: clock + j.ranMs });
      out.started++;
    }
    out.busiest = Math.max(out.busiest, inLine.size);
  };
  const finishUntil = async (t: number) => {
    for (;;) {
      const next = Math.min(...running.map((r) => r.endsAt));
      if (!(next <= t)) return;
      for (const r of running.filter((x) => x.endsAt <= next)) await db.update(checkJobs).set({ state: "passed", endedAt: at(next) }).where(eq(checkJobs.id, r.id));
      running = running.filter((x) => x.endsAt > next);
      await claim(next);
    }
  };
  const queueJob = async (i: number, t: number) => {
    const j = jobs[i]!;
    const now = at(t);
    const [own] = await db.insert(tickets).values({ companyId, projectId: ctx.project.id, title: `Check ${i}`, number: 1000 + i, assigneeAgentId: ctx.dev.id }).returning({ id: tickets.id });
    const { job } = await q.enqueue({ companyId, projectId: ctx.project.id, ticketId: own!.id, kind: j.kind, scope: j.scope, commit: `c-${i}`, tree: `t-${i}`, priority: 1, placeAt: now });
    inLine.set(job.id, { id: job.id, kind: j.kind, scope: j.scope, queuedAt: clock, ranMs: Math.max(10_000, ms(j.finished!) - ms(j.started!)) });
    out.queued++;
    if (running.length < SLOTS) await claim(clock);
  };

  const events: Array<{ t: number; run: (t: number) => Promise<unknown> }> = [];
  for (const who of letters) {
    const first = ROWS.find((r) => r.who === who)!;
    if (first.event !== "approved") events.push({ t: START - REVIEW_MS, run: (t) => apply({ ...first, event: "approved" }, t) });
    else events.push({ t: ms(first.at) - REVIEW_MS, run: (t) => review(who, t) });
  }
  for (const r of ROWS) {
    if (r.who === "A" && r.at >= A_BACK && r.event !== "merged") continue;
    events.push({ t: ms(r.at), run: async (t) => (waiting.has(r.who) ? waiting.get(r.who)!.push(r) : (await apply(r, t), await settle(t))) });
  }
  for (const [i, j] of jobs.entries()) events.push({ t: ms(j.queued), run: (t) => queueJob(i, t) });
  for (let t = START; t <= END; t += TICK_MS) events.push({ t, run: sweep });
  events.sort((a, b) => a.t - b.t);
  for (const e of events) {
    await finishUntil(e.t);
    await e.run(e.t);
  }
  await finishUntil(Number.MAX_SAFE_INTEGER);

  const made = await db.select({ who: activity.ticketId, detail: activity.detail, at: activity.at }).from(activity).where(eq(activity.kind, OVERLAP_HOLD_KIND)).orderBy(activity.at);
  out.holds = made.map((m) => ({ who: name.get(m.who!)!, behind: (m.detail as { blockerIds: string[] }).blockerIds.map((b) => name.get(b)!), at: m.at.getTime() }));
  out.neverReviewed = letters.filter((who) => ROWS.find((r) => r.who === who)!.event === "approved" && !opened.has(who));
  return out;
}

describe("24 hours of live rows with a held ticket marked urgent mid-day (BOS-4743, BOS-3955)", () => {
  it("re-checks the hold at once, reverses the ordinary ticket ahead, leaves the check line alone, and every job starts", async () => {
    const out = await replay(() => real, START);
    // Before the mark the one real clash is held behind A; the mark lifts it at once and puts A waiting on PARTNER.
    expect(out.holds.some((h) => h.who === PARTNER && h.behind.includes("A"))).toBe(true);
    expect(out.markAt).not.toBeNull();
    expect(out.afterMarkHeld).toEqual([]);
    expect(out.afterMarkPartnerWaiters).toContain("A");
    // Only the real clash is ever held, and nothing is held once the mark lifts it.
    for (const [t, who] of out.heldAt) {
      if (out.markAt !== null && t >= out.markAt) expect(who, new Date(t).toISOString()).toEqual([]);
      else expect(who.filter((w) => w !== PARTNER), new Date(t).toISOString()).toEqual([]);
    }
    // The check line's invariants (BOS-3955): busy, ordered, every job started, no extra check jobs from the trial.
    expect(out.queued).toBeGreaterThan(200);
    expect(out.started).toBe(out.queued);
    expect(out.busiest).toBeGreaterThanOrEqual(5);
    expect(out.mergeWaits).toEqual([]);
    expect(await ctx.db.select({ id: checkJobs.id }).from(checkJobs)).toHaveLength(out.queued);
    // No approval was left un-reviewed at the end.
    expect(out.neverReviewed).toEqual([]);
  }, 300_000);
});
