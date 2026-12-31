// BOS-4383, the replay the BOS-3955 review rule asks for: 24 hours of anonymised live merge-line rows (6 Dec 12:00 to
// 7 Dec 12:00 UTC, fixtures/merge-line-6-dec.ts) replayed through the same-files hold, its link origins and its release
// passes. The trial merge's answer is the day's one real clashing pair (A and the last same-files ticket that merged while A
// was approved), as in trial-hold-replay. When that ticket is first held, its link is rewritten as an older server wrote it
// (origin and created_at null) partway through the day; the sweep's attribution step stamps it before the release passes,
// so the hold stays while A is ahead and releases only when A merges. Everything else is left as the rows ran.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, ticketDependencies, tickets } from "../src/db/schema.js";
import { record } from "../src/services/activity.js";
import { MERGE_LINE_KIND } from "../src/services/merge-line.js";
import { OVERLAP_HOLD_KIND, overlapHold, releaseLeftOverlapHolds, settleHeldBeforeReview } from "../src/services/overlap-hold.js";
import { FILES, ROWS, TICKET_FILES, type Row } from "./fixtures/merge-line-6-dec.js";
import { fakeTrialRunner, type ClashRule } from "./helpers/trial-runner.js";

const START = Date.parse("2026-12-06T12:00:00Z");
const END = Date.parse("2026-12-07T12:00:00Z");
const TICK_MS = 30 * 60_000;
const REVIEW_MS = 60 * 60_000;
const ms = (iso: string) => Date.parse(iso);
const filesOf = (who: string) => (TICKET_FILES[who] ?? []).map((i) => FILES[i]!);
const shares = (a: string, b: string) => filesOf(a).some((f) => filesOf(b).includes(f));

const A_BACK = ROWS.find((r) => r.who === "A" && r.event === "train_clash")!.at;
const A_FIRST_APPROVED = ROWS.find((r) => r.who === "A" && r.event === "approved")!.at;
const PARTNER = ROWS.filter((r) => r.event === "merged" && r.at > A_FIRST_APPROVED && r.at < A_BACK && shares(r.who, "A")).at(-1)!.who;
const A_MERGED = ms(ROWS.find((r) => r.who === "A" && r.event === "merged")!.at);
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
  const project = (await req(`/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const trial = await fakeTrialRunner(db, co.company.id, () => [], built.runners as never);
  return { ...built, db, close, companyId: co.company.id, dev, project, trial };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: START - 2 * REVIEW_MS });
  ctx = await setup();
});
afterEach(async () => {
  vi.useRealTimers();
  await ctx.app.close();
  await ctx.close();
});

describe("24 hours of live merge-line rows through the BOS-4383 hold origins", () => {
  it("a hold link written without an origin mid-day is attributed by the sweep and stays held until the clash ticket merges", async () => {
    const { db, companyId, project, scheduler, trial } = ctx;
    const letters = [...new Set(ROWS.map((r) => r.who))];
    const ids = new Map<string, string>();
    for (const [i, who] of letters.entries()) {
      const [t] = await db.insert(tickets).values({ companyId, projectId: project.id, title: `Ticket ${who}`, number: i + 1, assigneeAgentId: ctx.dev.id, systemState: "in_progress", diffFiles: filesOf(who) }).returning({ id: tickets.id });
      ids.set(who, t!.id);
    }
    const name = new Map([...ids].map(([who, id]) => [id, who]));
    let clock = START - 2 * REVIEW_MS;
    const at = (t: number) => {
      clock = Math.max(clock + 1, t);
      vi.setSystemTime(clock);
      return new Date(clock);
    };
    const rule: ClashRule = async (held, ahead) => {
      const h = name.get(held)!;
      const a = name.get(ahead)!;
      return isClashingPair(h, a) ? [filesOf(h).find((f) => filesOf(a).includes(f))!] : [];
    };
    trial.setRule(rule);

    const heldNames = async () => {
      const rows = await db.select({ id: tickets.id, reviewHeldAt: tickets.reviewHeldAt }).from(tickets);
      return rows.filter((r) => r.reviewHeldAt).map((r) => name.get(r.id)!);
    };

    let nulledAt: number | null = null;
    let originAfterSweep: { at: number; origin: string | null } | null = null;
    const waiting = new Map<string, Row[]>();
    const opened = new Set<string>();
    const approved = new Set<string>();

    const review = async (who: string, t: number) => {
      const now = at(t);
      const id = ids.get(who)!;
      trial.setRule(rule);
      await db.update(tickets).set({ systemState: "review", stateChangedAt: now }).where(eq(tickets.id, id));
      // Only a ticket sharing files with approved work can be held: skip the hold's queries and trial for the rest.
      if ([...approved].some((other) => shares(who, other))) await overlapHold(db, id, { trial, now: () => now });
      if ((await heldNames()).includes(who)) {
        waiting.set(who, waiting.get(who) ?? []);
        // Simulate an older server writing the hold's link after the migration (blue/green swap): no maker recorded.
        if (who === PARTNER && nulledAt === null) {
          await db.update(ticketDependencies).set({ origin: null, createdAt: null }).where(eq(ticketDependencies.blockedTicketId, id));
          nulledAt = clock;
        }
      } else opened.add(who);
    };
    const apply = async (r: Row, t: number) => {
      const now = at(t);
      const id = ids.get(r.who)!;
      await record(db, { companyId, ticketId: id, kind: MERGE_LINE_KIND, summary: r.event, detail: { event: r.event }, at: now });
      if (r.event === "approved") {
        approved.add(r.who);
        await db.update(tickets).set({ systemState: "review", stateChangedAt: now }).where(eq(tickets.id, id));
      }
      if (r.event === "left") {
        approved.delete(r.who);
        opened.add(r.who);
        await db.update(tickets).set({ systemState: "in_progress", stateChangedAt: now }).where(eq(tickets.id, id));
      }
      if (r.event === "merged") {
        approved.delete(r.who);
        opened.add(r.who);
        await db.update(tickets).set({ systemState: "done", mergeCommit: "c".repeat(40), mergedAt: now, stateChangedAt: now }).where(eq(tickets.id, id));
        const waitingOn = await db.select({ id: ticketDependencies.blockedTicketId }).from(ticketDependencies).where(eq(ticketDependencies.blockerTicketId, id));
        for (const { id: blocked } of waitingOn) await scheduler.releaseIfUnblocked(blocked);
      }
    };
    const settle = async (t: number) => {
      for (let changed = true; changed; ) {
        changed = false;
        const held = new Set(await heldNames());
        for (const who of [...waiting.keys()]) {
          if (held.has(who)) continue;
          const rows = waiting.get(who)!;
          waiting.delete(who);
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

    const snapshots = new Map<number, string[]>();
    const sweep = async (t: number) => {
      const now = at(t);
      trial.setRule(rule);
      await releaseLeftOverlapHolds(db, (id) => scheduler.releaseIfUnblocked(id), () => now);
      await settleHeldBeforeReview(db, (id) => scheduler.releaseIfUnblocked(id), () => now);
      await settle(t);
      if (nulledAt !== null && originAfterSweep === null && clock >= nulledAt) {
        const [dep] = await db.select({ origin: ticketDependencies.origin }).from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, ids.get(PARTNER)!));
        originAfterSweep = { at: clock, origin: dep?.origin ?? null };
      }
      snapshots.set(t, await heldNames());
    };

    const events: Array<{ t: number; run: (t: number) => Promise<unknown> }> = [];
    for (const who of letters) {
      const first = ROWS.find((r) => r.who === who)!;
      if (first.event !== "approved") events.push({ t: START - REVIEW_MS, run: (t) => apply({ ...first, event: "approved" }, t) });
      else events.push({ t: ms(first.at) - REVIEW_MS, run: (t) => review(who, t) });
    }
    for (const r of ROWS) {
      // With its clashing partner held behind it, A stays approved until its real merge (as in trial-hold-replay).
      if (r.who === "A" && r.at >= A_BACK && r.event !== "merged") continue;
      events.push({ t: ms(r.at), run: async (t) => (waiting.has(r.who) ? waiting.get(r.who)!.push(r) : (await apply(r, t), await settle(t))) });
    }
    for (let t = START; t <= END; t += TICK_MS) events.push({ t, run: sweep });
    events.sort((a, b) => a.t - b.t);
    for (const e of events) await e.run(e.t);

    // The day's one real clash held PARTNER behind A, and the old-format link was stamped by the next sweep.
    const heldSnapshots = [...snapshots].filter(([, who]) => who.includes(PARTNER));
    expect(heldSnapshots.length).toBeGreaterThan(0);
    expect(nulledAt).not.toBeNull();
    expect(originAfterSweep).not.toBeNull();
    expect(originAfterSweep!.origin).toBe("overlap_hold");
    // Held at every sweep from the first hold until A's real merge, and free from then on; nothing is left held.
    for (const [t, who] of snapshots) expect(who.includes(PARTNER), new Date(t).toISOString()).toBe(t >= heldSnapshots[0]![0] && t < A_MERGED);
    expect(await heldNames()).toEqual([]);
    // Every ticket whose first row was approved got opened (none stayed stuck waiting in the hold queue).
    const startedApproved = letters.filter((who) => ROWS.find((r) => r.who === who)!.event === "approved");
    for (const who of startedApproved) expect(opened.has(who), who).toBe(true);
    // The hold record in the activity log is the real one, so the replay tested a genuine hold.
    expect(await db.select({ id: activity.id }).from(activity).where(eq(activity.kind, OVERLAP_HOLD_KIND))).not.toEqual([]);
  }, 300_000);
});
