// BOS-3963, with the BOS-3955 replay: 24 hours of the live check line (6 Dec 12:00 to 7 Dec 12:00 UTC, fixtures/check-line-6-7-dec.ts,
// up to about 15 checks waiting at once) replayed through the real check queue and dispatcher, with the dispatcher's hold read by
// the same function the server uses (maintenance.ts checkHoldWait), at 1, 3 and 5 runner slots.
//
// The four server updates in the window are played as the hold rows BOS-3963 writes: the owner's wrap-up from the hold's start,
// at go-live handed over to Boss Man's own wrap-up for the runner update (agent runs start again until its tellAt, 10 minutes
// before the trial's end), then the runner drain to the hold's end. The same day is also played with the rows main wrote before
// BOS-3963 (the owner's wrap-up all the way to the drain). Checks must not notice the difference: each starts at the same
// moment in both, none starts while a hold is on, every job that ran live starts, and a merge check never waits behind a
// pre-review check queued after it except where the queue's own earlier rules let it (the last slot kept for quick checks,
// BOS-1602/BOS-3191, and a pre-review check starved past QUICK_STARVE_MS, BOS-3743), and those are the same in both plays.
//
// What the replay leaves out, on purpose: each job gets its own ticket (the queue's supersede rule would otherwise cancel a
// ticket's older job, which is not what is tested here); a job that never started live (cancelled while waiting) is not replayed;
// one machine (the company runner) stands in for the runner and the check worker; a job runs for the sum of its live runs.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { checkQueue, QUICK_STARVE_MS } from "../src/services/check-queue.js";
import { checkDispatcher } from "../src/services/check-dispatcher.js";
import { checkHoldWait, holdBlocksStarts, MAINTENANCE_KEY, type Hold } from "../src/services/maintenance.js";
import { AUTO_WRAPUP_TELL_LEAD_MIN } from "../src/services/update-waits.js";
import { DEC6_7_JOBS, DEC6_7_UPDATES } from "./fixtures/check-line-6-7-dec.js";

const MIN = 60_000;
const TRIAL_MIN = 15;
const shared = openPglite();
afterAll(async () => (await shared).close());
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

type Job = { key: string; kind: "merge" | "pre_review"; scope: "quick" | "full"; queued: number; ms: number; passed: boolean };
/** One job per ticket, kind and queue time; its live runs (a job put back in line runs again) summed. */
function jobs(): Job[] {
  const by = new Map<string, Job>();
  for (const r of DEC6_7_JOBS) {
    if (!r.started || !r.finished) continue;
    const key = `${r.ticket} ${r.kind} ${r.scope} ${r.queued}`;
    const j = by.get(key) ?? { key, kind: r.kind, scope: r.scope, queued: Date.parse(r.queued), ms: 0, passed: false };
    j.ms += Math.max(1000, Date.parse(r.finished) - Date.parse(r.started));
    j.passed ||= r.outcome === "passed";
    by.set(key, j);
  }
  // Two jobs queued in the same second (a gate's quick re-run beside its full check) are a millisecond apart, in fixture order:
  // the queue breaks a tie in queue time by row order, which differs from one play to the next, and that is not what is tested.
  const out = [...by.values()].sort((a, b) => a.queued - b.queued);
  for (let i = 1; i < out.length; i++) if (out[i]!.queued <= out[i - 1]!.queued) out[i]!.queued = out[i - 1]!.queued + 1;
  return out;
}

/** The hold row on at `t`: "new" is BOS-3963 (hand-over at go-live), "old" is main before it. */
function holdAt(t: number, play: "new" | "old"): Hold | null {
  for (const u of DEC6_7_UPDATES) {
    const start = Date.parse(u.holdStart);
    const live = Date.parse(u.live);
    const end = Date.parse(u.holdEnd);
    const trialEnd = live + TRIAL_MIN * MIN;
    const tellAt = trialEnd - AUTO_WRAPUP_TELL_LEAD_MIN * MIN;
    if (t < start || t >= end) continue;
    const iso = (n: number) => new Date(n).toISOString();
    const owner: Hold = { kind: "wrapup", reason: "Agents asked to wrap up", since: iso(start), deadline: iso(start + 30 * MIN), minutes: 30, wrapSince: iso(start), forUpdate: "runner" };
    const auto = { queuedAt: iso(start), startsAt: iso(trialEnd), tellAt: iso(tellAt) };
    if (t >= trialEnd) return { ...owner, kind: "update", reason: "Runner update", since: iso(trialEnd), deadline: iso(trialEnd + 30 * MIN), ...(play === "new" ? { auto, handedOverAt: iso(live) } : {}) };
    if (play === "new" && t >= live) return { kind: "wrapup", reason: "Boss Man is wrapping up for the runner update", since: iso(start), deadline: iso(start + 30 * MIN), minutes: 30, wrapSince: iso(start), forUpdate: "runner", auto, handedOverAt: iso(live) };
    return owner;
  }
  return null;
}
/** Every moment the hold row changes, so the replay passes each one. */
const holdEdges = (): number[] =>
  DEC6_7_UPDATES.flatMap((u) => {
    const live = Date.parse(u.live);
    return [Date.parse(u.holdStart), live, live + (TRIAL_MIN - AUTO_WRAPUP_TELL_LEAD_MIN) * MIN, Math.min(live + TRIAL_MIN * MIN, Date.parse(u.holdEnd)), Date.parse(u.holdEnd)];
  });

type Started = { key: string; kind: Job["kind"]; queued: number; at: number; slotsBusy: number };

async function replay(slots: number, play: "new" | "old") {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  await db.insert(settings).values({ key: "check_slots", value: slots });
  const [co] = await db.insert(companies).values({ name: `Replay ${play} ${slots}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  const [r] = await db.insert(runners).values({ companyId: co!.id, tokenHash: `h${Math.random()}` } as never).returning();
  const [a] = await db.insert(agents).values({ companyId: co!.id, name: "A", role: "worker", agentKind: "claude", instructions: "x" } as never).returning();
  let t = 0;
  const setNow = (n: number) => {
    t = n;
    vi.setSystemTime(n);
  };
  const running = new Map<string, { key: string; commit: string; ends: number }>();
  const started: Started[] = [];
  const startedWhileHeld: string[] = [];
  const all = jobs();
  const byCommit = new Map(all.map((j, i) => [`c${i}`, j]));
  const d = checkDispatcher(db, {
    drainPending: checkHoldWait(db, () => new Date(t)),
    send: (_runnerId, command: any) => {
      if (command.type !== "check.run") return true;
      const j = byCommit.get(command.commit)!;
      if (holdAt(t, play)) startedWhileHeld.push(j.key);
      started.push({ key: j.key, kind: j.kind, queued: j.queued, at: t, slotsBusy: running.size });
      running.set(command.jobId, { key: j.key, commit: command.commit, ends: t + j.ms });
      return true;
    },
    isConnected: () => true,
    can: () => true,
    wake: async () => undefined,
  });
  const q = checkQueue(db);
  const writeHold = async () => {
    const h = holdAt(t, play);
    if (h) await db.insert(settings).values({ key: MAINTENANCE_KEY, value: h }).onConflictDoUpdate({ target: settings.key, set: { value: h } });
    else await db.delete(settings).where(eq(settings.key, MAINTENANCE_KEY));
  };
  setNow(all[0]!.queued);
  await d.onHello(r!.id, [], slots);
  const edges = holdEdges();
  let next = 0;
  for (let guard = 0; guard < 20_000; guard++) {
    const candidates = [all[next]?.queued, ...[...running.values()].map((x) => x.ends), ...edges.filter((e) => e > t)].filter((x): x is number => x !== undefined);
    if (!candidates.length) break;
    setNow(Math.max(t, Math.min(...candidates)));
    await writeHold();
    for (const [jobId, x] of [...running]) {
      if (x.ends > t) continue;
      running.delete(jobId);
      await d.onDone(r!.id, { jobId, commit: x.commit, exitCode: 0, timedOut: false, tail: "" });
    }
    while (next < all.length && all[next]!.queued <= t) {
      const j = all[next]!;
      const [tk] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `T${next}`, number: next + 1 }).returning();
      await q.enqueue({ companyId: co!.id, projectId: p!.id, ticketId: tk!.id, kind: j.kind, scope: j.scope, commit: `c${next}`, tree: `tree${next}`, requestedBy: a!.id, placeAt: new Date(j.queued) } as never);
      next++;
    }
    await d.pump();
  }
  return { all, started, startedWhileHeld };
}

/** A merge check waiting while a pre-review check queued after it started, and the queue's own reason for it if it has one. */
function overtakes(s: Started[], slots: number) {
  const out: Array<{ merge: string; quick: string; why: "kept quick slot" | "starved" | "none" }> = [];
  for (const m of s.filter((x) => x.kind === "merge"))
    for (const x of s.filter((y) => y.kind === "pre_review" && y.queued > m.queued && y.at < m.at && y.at >= m.queued))
      out.push({ merge: m.key, quick: x.key, why: x.at - x.queued >= QUICK_STARVE_MS ? "starved" : slots > 1 && x.slotsBusy === slots - 1 ? "kept quick slot" : "none" });
  return out;
}

describe("24 hours of the live check line under BOS-3963's hand-over (BOS-3955 replay)", () => {
  it("the hand-over lets agent runs start between go-live and the lead time, and never a check", () => {
    for (const u of DEC6_7_UPDATES) {
      const live = Date.parse(u.live);
      const mid = new Date(live + 2 * MIN);
      const after = new Date(live + (TRIAL_MIN - AUTO_WRAPUP_TELL_LEAD_MIN) * MIN + MIN);
      expect(holdBlocksStarts(holdAt(mid.getTime(), "new"), mid, "runs")).toBe(false);
      expect(holdBlocksStarts(holdAt(mid.getTime(), "new"), mid, "checks")).toBe(true);
      expect(holdBlocksStarts(holdAt(mid.getTime(), "old"), mid, "runs")).toBe(true);
      if (after.getTime() < Date.parse(u.holdEnd)) expect(holdBlocksStarts(holdAt(after.getTime(), "new"), after, "runs")).toBe(true);
    }
  });

  for (const slots of [1, 3, 5])
    it(`at ${slots} slot${slots > 1 ? "s" : ""}: every job starts, none while a hold is on, each at the same moment as before BOS-3963`, async () => {
      const now = await replay(slots, "new");
      const before = await replay(slots, "old");
      expect(now.all.length).toBeGreaterThan(200);
      expect(now.started.map((s) => s.key).sort()).toEqual(now.all.map((j) => j.key).sort());
      expect(now.startedWhileHeld).toEqual([]);
      expect(now.started.map((s) => [s.key, s.at])).toEqual(before.started.map((s) => [s.key, s.at]));
      // No merge check waits behind a later-queued pre-review check except by the queue's own earlier rules, as before.
      const o = overtakes(now.started, slots);
      expect(o.filter((x) => x.why === "none")).toEqual([]);
      expect(o).toEqual(overtakes(before.started, slots));
    }, 120_000);
});
