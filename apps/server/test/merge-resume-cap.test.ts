// BOS-4010: the restart cap after a server takes charge (sweeps.ts resumeMergesOnPromotion), driven directly on a test clock.
// The earlier rules the cap carries, each at 1, 3 and 5 places (BOS-3955):
//  - BOS-1371: at most `resumeRestartsAtOnce` merges restart from scratch at once, urgent first, then by approval time; a merge
//    whose check job is still live is picked up and takes no place.
//  - BOS-3950: a restarted merge keeps its place until its merge check passes after its restart; a failed or verdict-less check,
//    or a pass from before the restart, does not free it. BOS-4010 widens this on purpose: a merge-train seat wait (BOS-1517) or
//    landing on another ticket's GitHub pass (ci_covered) frees the place too, since neither holds a check slot.
//  - BOS-4010: the cap holds a merge at most `restartCapMaxHoldMs`, then starts it and raises restart-cap-held through the
//    ledger (BOS-3345, DR-085), whatever happened in between (runner away, a failed start).
// The last test replays the 8 Dec merge line (fixtures/merge-line-8-dec.ts) through the pass.
import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, reviewRequests, runners, tickets } from "../src/db/schema.js";
import { lineEvent } from "../src/services/merge-line.js";
import { sweepService } from "../src/services/sweeps.js";
import { DEC8_MERGE_LINE_ROWS, type MergeLineRow } from "./fixtures/merge-line-8-dec.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

const MIN = 60_000;
const HOUR = 60 * MIN;

type Raised = { kind: string; subject: string; words: string; once?: boolean };

/** A company with one runner, an empty line and a sweep service on a test clock; earlier cases' tickets are closed first. */
async function world(places: number, holdMs = HOUR) {
  const { db } = await shared;
  await db.update(tickets).set({ systemState: "done" }).where(eq(tickets.systemState, "review"));
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  const [runner] = await db.insert(runners).values({ companyId: co!.id, name: "r", tokenHash: `h${Math.random()}` } as never).returning();
  const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude" } as never).returning();
  const s = {
    clock: Date.parse("2026-12-08T11:35:00Z"),
    connected: true,
    seatFrees: true,
    running: new Set<string>(),
    seat: new Set<string>(),
    failing: new Set<string>(),
    starts: [] as Array<{ id: string; at: number; adopted: boolean }>,
    raised: [] as Raised[],
    // Runners of other companies a test adds, connected alongside this company's.
    otherRunners: new Set<string>(),
  };
  let n = 0;
  const approved = async (title: string, approvedAt: number, fields: { urgent?: boolean } = {}) => {
    const [t] = await db
      .insert(tickets)
      .values({ companyId: co!.id, projectId: p!.id, title, number: ++n, assigneeAgentId: dev!.id, systemState: "review", branch: `bossman/${title}`, ...(fields.urgent ? { urgent: true } : {}) } as never)
      .returning();
    await db.insert(reviewRequests).values({ ticketId: t!.id, kind: "code", reviewerAgentId: dev!.id, round: 1, seq: 0, status: "approved", decidedAt: new Date(approvedAt) });
    return t!.id;
  };
  const make = () =>
    sweepService(db, {
      limits: { resumeRestartsAtOnce: places, restartCapMaxHoldMs: holdMs },
      now: () => new Date(s.clock),
      wake: async () => ({}),
      isConnected: (id) => s.connected && (id === runner!.id || s.otherRunners.has(id)),
      endRun: async () => ({}),
      endUnconfirmedCancels: async () => ({}),
      alert: async () => null,
      landingActive: (id) => s.running.has(id),
      landingRunning: (id) => s.running.has(id),
      // seatFrees off stands in for the code before BOS-4010, where a seat wait still held a place.
      waitingForSeat: (id) => s.seatFrees && s.seat.has(id),
      resumeLand: async (id, adopt) => {
        if (s.failing.has(id)) throw new Error("runner refused the merge");
        s.starts.push({ id, at: s.clock, adopted: !!adopt });
        s.running.add(id);
      },
      lineFault: async (kind, f) => {
        s.raised.push({ kind, subject: f.subject, words: String((f.ref as { words?: string }).words ?? ""), once: f.once });
        return null as never;
      },
    });
  const line = (id: string, e: Parameters<typeof lineEvent>[2], at = s.clock) => lineEvent(db, { id, companyId: co!.id }, e, new Date(at));
  const passed = (id: string, at?: number) => line(id, { event: "check_ended", check: "q", way: "queue", passed: true }, at);
  const liveJob = (id: string) => db.insert(checkJobs).values({ companyId: co!.id, projectId: p!.id, ticketId: id, kind: "merge", scope: "full", commit: "1".repeat(40), tree: "2".repeat(40), command: "pnpm test", state: "running", startedAt: new Date(s.clock) });
  const land = async (id: string) => {
    s.running.delete(id);
    s.seat.delete(id);
    await db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, id));
  };
  return { db, s, sweeps: make(), make, approved, line, passed, liveJob, land, companyId: co!.id };
}

describe.each([1, 3, 5])("the restart cap with %i place(s) (BOS-1371, BOS-3950, BOS-4010)", (places) => {
  it("starts the cap's worth, urgent first then by approval, and a live check job takes no place (BOS-1371)", async () => {
    const w = await world(places);
    const promoted = new Date(w.s.clock);
    const base = w.s.clock - 3 * HOUR;
    const ids: string[] = [];
    for (let i = 0; i < places + 2; i++) ids.push(await w.approved(`m${i}`, base + i * MIN));
    const urgent = await w.approved("urgent", base + 30 * MIN, { urgent: true });
    const adopted = await w.approved("adopted", base + 31 * MIN);
    await w.liveJob(adopted);
    const r = await w.sweeps.resumeMergesOnPromotion(promoted);
    // The adopted merge starts whatever the cap, and does not count; the urgent one starts first among the restarts.
    expect(r).toEqual({ started: places + 1, waiting: 3, capped: 3 });
    expect(w.s.starts.map((x) => x.id)).toEqual([urgent, ...ids.slice(0, places - 1), adopted]);
    expect(w.s.starts.find((x) => x.id === adopted)?.adopted).toBe(true);
    // Asked again with nothing changed: nothing new starts.
    expect(await w.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 0, waiting: 3, capped: 3 });
  });

  it("a failed or verdict-less check, or a pass from before the restart, keeps the place; a pass after it frees one (BOS-3950)", async () => {
    const w = await world(places);
    const promoted = new Date(w.s.clock);
    const ids: string[] = [];
    for (let i = 0; i < places + 1; i++) ids.push(await w.approved(`m${i}`, w.s.clock - HOUR + i * MIN));
    expect(await w.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: places, waiting: 1, capped: 1 });
    const first = ids[0]!;
    await w.passed(first, w.s.clock - 30 * MIN);
    w.s.clock += MIN;
    await w.line(first, { event: "check_ended", check: "q", way: "queue", passed: false });
    w.s.clock += MIN;
    await w.line(first, { event: "check_ended", check: "q", way: "queue", passed: null });
    w.s.clock += MIN;
    expect(await w.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 0, waiting: 1, capped: 1 });
    await w.passed(first);
    w.s.clock += MIN;
    expect(await w.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 1, waiting: 0 });
    expect(w.s.starts.at(-1)!.id).toBe(ids[places]);
  });

  it("a seat wait or a ci_covered landing frees the place, widening BOS-3950 on purpose (BOS-4010)", async () => {
    const w = await world(places);
    const promoted = new Date(w.s.clock);
    const ids: string[] = [];
    for (let i = 0; i < places + 2; i++) ids.push(await w.approved(`m${i}`, w.s.clock - HOUR + i * MIN));
    expect(await w.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: places, waiting: 2, capped: 2 });
    w.s.seat.add(ids[0]!);
    w.s.clock += MIN;
    expect(await w.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 1, waiting: 1, capped: 1 });
    // ids[1] is running now (restarted at the first pass, or with one place on the seat wait above). Its check was restacked
    // (no verdict) and it landed on the GitHub pass of a ticket behind it: that frees its place too.
    w.s.clock += MIN;
    await w.line(ids[1]!, { event: "check_ended", check: "q", way: "queue", passed: null });
    w.s.clock += MIN;
    expect(await w.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 0, waiting: 1, capped: 1 });
    await w.line(ids[1]!, { event: "ci_covered", by: ids[0]!, commit: "d".repeat(40) });
    w.s.clock += MIN;
    expect(await w.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 1, waiting: 0 });
    // A seated merge (its check running again) holds its place again: counted, not skipped.
    w.s.seat.delete(ids[0]!);
    expect(w.s.starts).toHaveLength(places + 2);
  });

  it("holds a merge no longer than the limit, then starts it and raises one restart-cap-held naming the place holders (BOS-4010)", async () => {
    const w = await world(places);
    const promoted = new Date(w.s.clock);
    const ids: string[] = [];
    for (let i = 0; i < places + 1; i++) ids.push(await w.approved(`m${i}`, w.s.clock - HOUR + i * MIN));
    const held = ids[places]!;
    const t0 = w.s.clock;
    expect(await w.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: places, waiting: 1, capped: 1 });
    expect(w.sweeps.heldByRestartCapSince(held)).toEqual({ since: t0, limitMs: HOUR });
    w.s.clock = t0 + HOUR - 1;
    expect(await w.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 0, waiting: 1, capped: 1 });
    expect(w.s.raised).toEqual([]);
    w.s.clock = t0 + HOUR;
    expect(await w.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 1, waiting: 0 });
    expect(w.s.raised).toHaveLength(1);
    expect(w.s.raised[0]).toMatchObject({ kind: "restart-cap-held", subject: held, once: true });
    expect(w.s.raised[0]!.words).toContain(`"m${places}" waited 60 minutes`);
    for (const id of ids.slice(0, places)) expect(w.s.raised[0]!.words).toContain(`"m${ids.indexOf(id)}"`);
    expect(w.sweeps.heldByRestartCapSince(held)).toBeNull();
  });
});

describe("the restart cap's hour survives what happens during it (BOS-4010)", () => {
  it("a runner away mid-hold keeps the clock and the loop asking; back after the hour, the merge starts and the card is raised", async () => {
    const w = await world(1);
    const promoted = new Date(w.s.clock);
    await w.approved("first", w.s.clock - HOUR);
    const held = await w.approved("held", w.s.clock - HOUR + MIN);
    const t0 = w.s.clock;
    expect(await w.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 1, waiting: 1, capped: 1 });
    w.s.connected = false;
    w.s.clock = t0 + 40 * MIN;
    // Still counted as capped, so main.ts keeps the loop going past its 30 minutes.
    expect(await w.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 0, waiting: 1, capped: 1 });
    w.s.connected = true;
    w.s.clock = t0 + HOUR;
    expect(await w.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 1, waiting: 0 });
    expect(w.s.raised.map((r) => r.subject)).toEqual([held]);
    expect(w.s.raised[0]!.words).toContain("waited 60 minutes");
  });

  it("a start that fails after the hour keeps the clock and the loop asking, and the card is raised before the start", async () => {
    const w = await world(1);
    const promoted = new Date(w.s.clock);
    await w.approved("first", w.s.clock - HOUR);
    const held = await w.approved("held", w.s.clock - HOUR + MIN);
    const t0 = w.s.clock;
    await w.sweeps.resumeMergesOnPromotion(promoted);
    w.s.failing.add(held);
    w.s.clock = t0 + HOUR;
    expect(await w.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 0, waiting: 1, capped: 1 });
    expect(w.s.raised.map((r) => r.subject)).toEqual([held]);
    w.s.failing.delete(held);
    w.s.clock += 10_000;
    expect(await w.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 1, waiting: 0 });
    // Raised again on the retry with once: true, which the ledger keeps as the one card.
    expect(w.s.raised.every((r) => r.once === true && r.subject === held)).toBe(true);
  });

  it("a server restart mid-hold starts the hour again from the new start (meant: a new restart series)", async () => {
    const w = await world(1);
    const first = await w.approved("first", w.s.clock - HOUR);
    const held = await w.approved("held", w.s.clock - HOUR + MIN);
    expect(await w.sweeps.resumeMergesOnPromotion(new Date(w.s.clock))).toEqual({ started: 1, waiting: 1, capped: 1 });
    // 40 minutes on the server restarts: a new process (nothing in memory) takes charge. The first merge was cut off with it.
    w.s.clock += 40 * MIN;
    w.s.running.clear();
    w.s.starts.length = 0;
    const again = w.make();
    const t1 = w.s.clock;
    expect(await again.resumeMergesOnPromotion(new Date(t1))).toEqual({ started: 1, waiting: 1, capped: 1 });
    expect(w.s.starts.map((x) => x.id)).toEqual([first]);
    expect(again.heldByRestartCapSince(held)).toEqual({ since: t1, limitMs: HOUR });
    // 59 minutes after the new start (99 after the first hold) it is still held; at 60 it starts, with the card.
    w.s.clock = t1 + 59 * MIN;
    expect(await again.resumeMergesOnPromotion(new Date(t1))).toEqual({ started: 0, waiting: 1, capped: 1 });
    w.s.clock = t1 + HOUR;
    expect(await again.resumeMergesOnPromotion(new Date(t1))).toEqual({ started: 1, waiting: 0 });
    expect(w.s.raised.map((r) => r.subject)).toEqual([held]);
  });
});

describe("the restart-cap-held card across companies (BOS-4010 security review)", () => {
  it("names only the held merge's own company's place holders and counts the others without a title", async () => {
    const w = await world(2);
    // Another company on the same server, whose merge was approved first and so takes one of the two server-wide places.
    const [co2] = await w.db.insert(companies).values({ name: `Other ${Math.random()}` }).returning();
    const [p2] = await w.db.insert(projects).values({ companyId: co2!.id, name: "Dev" }).returning();
    const [r2] = await w.db.insert(runners).values({ companyId: co2!.id, name: "r", tokenHash: `h${Math.random()}` } as never).returning();
    w.s.otherRunners.add(r2!.id);
    const [dev2] = await w.db.insert(agents).values({ companyId: co2!.id, name: "Dev", role: "worker", agentKind: "claude" } as never).returning();
    const [secret] = await w.db
      .insert(tickets)
      .values({ companyId: co2!.id, projectId: p2!.id, title: "secret-other-company", number: 1, assigneeAgentId: dev2!.id, systemState: "review", branch: "bossman/secret" } as never)
      .returning();
    await w.db.insert(reviewRequests).values({ ticketId: secret!.id, kind: "code", reviewerAgentId: dev2!.id, round: 1, seq: 0, status: "approved", decidedAt: new Date(w.s.clock - 2 * HOUR) });
    const own = await w.approved("own-holder", w.s.clock - HOUR);
    const held = await w.approved("own-held", w.s.clock - HOUR + MIN);
    const t0 = w.s.clock;
    expect(await w.sweeps.resumeMergesOnPromotion(new Date(t0))).toEqual({ started: 2, waiting: 1, capped: 1 });
    expect(w.s.starts.map((x) => x.id).sort()).toEqual([secret!.id, own].sort());
    w.s.clock = t0 + HOUR;
    expect(await w.sweeps.resumeMergesOnPromotion(new Date(t0))).toEqual({ started: 1, waiting: 0 });
    expect(w.s.raised).toHaveLength(1);
    const words = w.s.raised[0]!.words;
    expect(w.s.raised[0]!.subject).toBe(held);
    expect(words).toContain(`"own-holder" and 1 merge in other companies`);
    expect(words).not.toContain("secret-other-company");
  });
});

/** One replayed ticket: its recorded start after the takeover and its later rows as offsets from that start. */
type Script = { who: string; recordedStart: number; seatEndMs: number | null; passMs: number | null; doneMs: number | null };

/**
 * The tickets the 8 Dec 11:35 takeover sent through the restart cap: approved and unmerged then, with an attempt after it before
 * any new check was queued (the ones whose check job was still live were picked up with no attempt, so the cap never saw them).
 */
function scripts(rows: MergeLineRow[], takeover: number): Script[] {
  const byWho = new Map<string, MergeLineRow[]>();
  for (const r of rows) if (r.who) byWho.set(r.who, [...(byWho.get(r.who) ?? []), r]);
  const out: Script[] = [];
  for (const [who, rs] of byWho) {
    const before = rs.filter((r) => Date.parse(r.at) < takeover);
    const last = before.at(-1);
    if (!last || last.event === "merged" || last.event === "left" || !before.some((r) => r.event === "approved")) continue;
    const after = rs.filter((r) => Date.parse(r.at) >= takeover);
    const attemptAt = after.findIndex((r) => r.event === "attempt");
    const queuedAt = after.findIndex((r) => r.event === "check_queued");
    if (attemptAt < 0 || (queuedAt >= 0 && queuedAt < attemptAt)) continue;
    const start = Date.parse(after[attemptAt]!.at);
    const later = after.slice(attemptAt + 1);
    const at = (pick: (r: MergeLineRow) => boolean) => {
      const r = later.find(pick);
      return r ? Date.parse(r.at) - start : null;
    };
    out.push({
      who,
      recordedStart: start,
      seatEndMs: at((r) => r.event === "hold_ended" && r.hold === "train"),
      passMs: at((r) => (r.event === "check_ended" && r.passed === true) || r.event === "ci_covered"),
      doneMs: at((r) => r.event === "merged" || r.event === "left"),
    });
  }
  return out.sort((a, b) => a.recordedStart - b.recordedStart);
}

describe("replay of the 8 Dec merge line through the restart cap (BOS-4010, BOS-3955)", () => {
  const TAKEOVER = DEC8_MERGE_LINE_ROWS.filter((r) => r.event === "takeover").map((r) => Date.parse(r.at)).at(-1)!;
  const END = Date.parse(DEC8_MERGE_LINE_ROWS.at(-1)!.at);
  const PLAN = scripts(DEC8_MERGE_LINE_ROWS, TAKEOVER);

  /**
   * Runs the resume pass from the takeover to the end of the export, on the real cap of 4. Each started merge then follows its
   * own recorded rows, shifted to when this run started it: it waits for a seat until its recorded seat, passes its check, and
   * lands. A merge with no seat recorded before the export ends waits for one to the end. Passes run every 5 minutes, at each
   * shifted row, and when a held merge reaches its hour.
   */
  async function replay(opts: { seatFrees: boolean; holdMs: number }) {
    const w = await world(4, opts.holdMs);
    w.s.seatFrees = opts.seatFrees;
    const id = new Map<string, string>();
    for (const [i, p] of PLAN.entries()) id.set(p.who, await w.approved(p.who, TAKEOVER - HOUR + i * 1000));
    const promoted = new Date(TAKEOVER);
    const startedAt = new Map<string, number>();
    const firstHeld = new Map<string, number>();
    const pending: Array<{ at: number; run: () => Promise<void> }> = [];
    w.s.clock = TAKEOVER;
    let tick = TAKEOVER;
    while (w.s.clock <= END) {
      for (const due of pending.filter((e) => e.at <= w.s.clock).sort((a, b) => a.at - b.at)) {
        pending.splice(pending.indexOf(due), 1);
        await due.run();
      }
      const before = w.s.starts.length;
      await w.sweeps.resumeMergesOnPromotion(promoted);
      for (const p of PLAN) {
        const tid = id.get(p.who)!;
        if (w.sweeps.heldByRestartCapSince(tid) && !firstHeld.has(p.who)) firstHeld.set(p.who, w.s.clock);
      }
      for (const st of w.s.starts.slice(before)) {
        const p = PLAN.find((x) => id.get(x.who) === st.id)!;
        startedAt.set(p.who, st.at);
        w.s.seat.add(st.id);
        if (p.seatEndMs !== null) pending.push({ at: st.at + p.seatEndMs, run: async () => void w.s.seat.delete(st.id) });
        if (p.passMs !== null) pending.push({ at: st.at + p.passMs, run: () => w.passed(st.id, st.at + p.passMs!) });
        if (p.doneMs !== null) pending.push({ at: st.at + p.doneMs, run: () => w.land(st.id) });
      }
      // The next pass: the next 5-minute tick, the next shifted row, or a held merge's hour, whichever is first.
      while (tick <= w.s.clock) tick += 5 * MIN;
      const deadlines = PLAN.map((p) => w.sweeps.heldByRestartCapSince(id.get(p.who)!)).filter((c) => c !== null).map((c) => c.since + c.limitMs);
      const next = Math.min(tick, ...pending.map((e) => e.at), ...deadlines);
      w.s.clock = Math.max(next, w.s.clock + 1);
    }
    const waits = PLAN.map((p) => ({ who: p.who, heldMs: firstHeld.has(p.who) ? (startedAt.get(p.who) ?? END) - firstHeld.get(p.who)! : 0, started: startedAt.has(p.who) }));
    return { waits, raised: w.s.raised };
  }

  it("the fixture holds the 8 Dec restart set: 19 merges through the cap, 11 restarted by it and 8 held until the 6-hour end", () => {
    expect(PLAN).toHaveLength(19);
    expect(PLAN.filter((p) => DEC8_MERGE_LINE_ROWS.some((r) => r.who === p.who && r.restart && Date.parse(r.at) >= TAKEOVER))).toHaveLength(11);
  });

  it("before the fix (seat waits held a place, no hour's limit) a merge was held over 4 hours; after it, every merge starts within the hour", async () => {
    const old = await replay({ seatFrees: false, holdMs: Number.POSITIVE_INFINITY });
    // When written: 7 of the 19 never started by the export's end (held 383 minutes, as on 8 Dec), and the others waited up to 350.
    const worst = Math.max(...old.waits.map((x) => x.heldMs));
    expect(worst).toBeGreaterThan(4 * HOUR);

    const fixed = await replay({ seatFrees: true, holdMs: HOUR });
    // The ticket's rule: no merge waits over an hour to restart, and every one in the restart set starts.
    // When written: all 19 started, the longest held 25 minutes, so no restart-cap-held card.
    expect(fixed.waits.every((x) => x.started)).toBe(true);
    expect(Math.max(...fixed.waits.map((x) => x.heldMs))).toBeLessThanOrEqual(HOUR);
    // Each card is for a merge that really hit the hour.
    for (const r of fixed.raised) expect(r.kind).toBe("restart-cap-held");
    // About 18 s here (two replays of some 6 hours of passes on PGlite); the timeout leaves room for GitHub's slower machines.
  }, 300_000);
});
