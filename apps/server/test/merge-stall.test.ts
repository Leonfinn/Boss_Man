// The merge line reports its own stops (BOS-1515): the train's held-alone and stall facts (pure, fake clock), the stall alarm
// (CEO once per stall, the owner once 15 minutes later, read again when it clears), and a replay of the 14 Nov jam.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { companies, notifications, settings } from "../src/db/schema.js";
import { MergeTrain, TRAIN_THRASH_QUICK } from "../src/services/merge-train.js";
import { EMPTY_SEAT_MS, MERGE_STALL_REASON, mergeStallService, mergeTrainStatus, NO_LANDING_MS, stalls } from "../src/services/merge-stall.js";
import { OWNER_AFTER_MS } from "../src/services/priority-watch.js";
import { WAKE_CLASS } from "../src/services/wake-classes.js";
import { NOV14_GAP, NOV14_ROWS, NOV14_SCRIPT, at } from "./fixtures/merge-line-14-nov.js";

const MIN = 60_000;
const SEC = 1000;

describe("merge train: held-alone and stall facts (BOS-1515)", () => {
  it("a ticket held to land alone carries its clash, and is listed with how many have passed it", () => {
    const clock = { t: 0 };
    const tr = new MergeTrain({ seats: () => 2, now: () => clock.t });
    tr.join("a", { priority: 1, place: 1 });
    expect(tr.seated("a")).toBe(true);
    tr.join("h", { priority: 1, place: 2, headOnly: true, clash: { with: ["a"], files: ["src/x.ts"], at: 5 } });
    tr.join("y", { priority: 1, place: 3 });
    expect(tr.seated("y")).toBe(true);
    expect(tr.heldAlone()).toEqual([{ ticketId: "h", clash: { with: ["a"], files: ["src/x.ts"], at: 5 }, passed: 1, holdsLine: false }]);
    expect(tr.clashOf("h")).toEqual({ with: ["a"], files: ["src/x.ts"], at: 5 });
    tr.landed("a");
    tr.join("z", { priority: 1, place: 4 });
    expect(tr.seated("z")).toBe(true);
    expect(tr.heldAlone()[0]).toMatchObject({ passed: 2, holdsLine: true });
  });

  it("an empty seat counts only while a ticket that could take it waits, never for a lone head-only ticket or the seed wait", () => {
    const clock = { t: 1000 };
    const tr = new MergeTrain({ seats: () => 2, now: () => clock.t });
    tr.join("a", { priority: 1, place: 1 });
    tr.seated("a");
    // A head-only ticket alone, waiting for a to land: that is the design, not a stall.
    tr.join("h", { priority: 1, place: 2, headOnly: true });
    tr.seated("h");
    expect(tr.facts().emptySeatSince).toBeNull();
    // It has been passed twice (seats = 2) and now holds the line: w waits behind it while a seat is free.
    for (const id of ["y", "z"]) {
      tr.join(id, { priority: 1, place: 3 });
      tr.seated(id);
      tr.landed(id);
    }
    clock.t = 2000;
    tr.join("w", { priority: 1, place: 9 });
    expect(tr.seated("w")).toBe(false);
    expect(tr.facts()).toMatchObject({ emptySeatSince: 2000, seated: ["a"], waiting: ["h", "w"] });
    clock.t = 2000 + EMPTY_SEAT_MS;
    expect(stalls(tr.facts(), clock.t)).toEqual([{ cause: "empty_seat", since: 2000 }]);
    // a lands: h is seated as the head, w beside it: no empty seat.
    tr.landed("a");
    tr.seated("h");
    expect(tr.facts().emptySeatSince).toBeNull();

    const seeded = new MergeTrain({ seats: () => 2, now: () => clock.t });
    seeded.seedOrder(["old"]);
    seeded.join("n", { priority: 1, place: 1 });
    expect(seeded.seated("n")).toBe(false);
    expect(seeded.facts()).toMatchObject({ seeding: true, emptySeatSince: null });
  });

  it("no landing is timed from the later of the last landing and the line getting busy, and only while tickets are in it", () => {
    const clock = { t: 0 };
    const tr = new MergeTrain({ seats: () => 1, now: () => clock.t });
    expect(tr.facts().noLandingSince).toBeNull();
    clock.t = 100;
    tr.join("a", { priority: 1, place: 1 });
    tr.seated("a");
    expect(tr.facts()).toMatchObject({ noLandingSince: 100, lastLandingAt: null });
    clock.t = 500;
    tr.join("b", { priority: 1, place: 2 });
    tr.landed("a");
    expect(tr.facts()).toMatchObject({ noLandingSince: 500, lastLandingAt: 500 });
    clock.t = 900;
    tr.seated("b");
    tr.landed("b");
    expect(tr.facts().noLandingSince).toBeNull();
    // Busy again later: timed from then, not from the old landing.
    clock.t = 5000;
    tr.join("c", { priority: 1, place: 3 });
    expect(tr.facts().noLandingSince).toBe(5000);
  });

  it("BOS-3192 seedClocks: a rebuilt train's clocks come from the seed; a landing moves them on; a later busy spell starts fresh", () => {
    const clock = { t: 10_000 };
    const tr = new MergeTrain({ seats: () => 1, now: () => clock.t });
    tr.seedClocks({ busySince: 2_000, lastLandingAt: 1_000 });
    // Empty: no stall clock, and the seed waits for the join.
    expect(tr.facts()).toMatchObject({ noLandingSince: null, lastLandingAt: 1_000 });
    tr.join("a", { priority: 1, place: 1 });
    tr.seated("a");
    expect(tr.facts()).toMatchObject({ noLandingSince: 2_000, lastLandingAt: 1_000 });
    clock.t = 20_000;
    tr.landed("a");
    expect(tr.facts()).toMatchObject({ noLandingSince: null, lastLandingAt: 20_000 });
    clock.t = 30_000;
    tr.join("b", { priority: 1, place: 2 });
    tr.seated("b");
    expect(tr.facts().noLandingSince).toBe(30_000);
    // An older landing never moves the clock back; a seed on a busy train only moves busy earlier.
    tr.seedClocks({ busySince: 25_000, lastLandingAt: 5_000 });
    expect(tr.facts()).toMatchObject({ noLandingSince: 25_000, lastLandingAt: 20_000 });
    // Nothing to seed: as before.
    const plain = new MergeTrain({ seats: () => 1, now: () => clock.t });
    plain.seedClocks({ busySince: null, lastLandingAt: null });
    plain.join("c", { priority: 1, place: 1 });
    expect(plain.facts()).toMatchObject({ noLandingSince: 30_000, lastLandingAt: null });
  });

  it("the thresholds: no alarm at 2:59 or 44:59, one at 3:00 and 45:00", () => {
    const base = { seats: 2, seated: ["a"], waiting: ["b"], heldAlone: [], lastLandingAt: null, seeding: false, thrashSince: null };
    expect(stalls({ ...base, emptySeatSince: 0, noLandingSince: null }, EMPTY_SEAT_MS - SEC)).toEqual([]);
    expect(stalls({ ...base, emptySeatSince: 0, noLandingSince: null }, EMPTY_SEAT_MS)).toEqual([{ cause: "empty_seat", since: 0 }]);
    expect(stalls({ ...base, emptySeatSince: null, noLandingSince: 0 }, NO_LANDING_MS - SEC)).toEqual([]);
    expect(stalls({ ...base, emptySeatSince: null, noLandingSince: 0 }, NO_LANDING_MS)).toEqual([{ cause: "no_landing", since: 0 }]);
    // The seed wait after a restart is never an empty-seat stall.
    expect(stalls({ ...base, seeding: true, emptySeatSince: 0, noLandingSince: null }, EMPTY_SEAT_MS)).toEqual([]);
  });

  it("a restack loop (BOS-1604) is a stall at once, with no 45-minute wait", () => {
    const base = { seats: 2, seated: ["a"], waiting: [], heldAlone: [], lastLandingAt: null, seeding: false, emptySeatSince: null, noLandingSince: 0 };
    expect(stalls({ ...base, thrashSince: null }, SEC)).toEqual([]);
    expect(stalls({ ...base, thrashSince: 0 }, SEC)).toEqual([{ cause: "thrash", since: 0 }]);
  });

  it("its wake reason is a waiting-class wake (never dropped)", () => {
    expect(WAKE_CLASS[MERGE_STALL_REASON]).toBe("waiting");
  });
});

let ctx: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => {
  ctx = await setup();
});
afterAll(async () => {
  await ctx.app.close();
  await ctx.close();
});
beforeEach(async () => {
  await ctx.db.delete(settings).where(sql`${settings.key} like 'merge_stall:%'`);
  ctx.told.length = 0;
  ctx.sent.length = 0;
  ctx.logs.length = 0;
  ctx.fail.ceo = 0;
  ctx.fail.owner = 0;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  // One real ticket per letter of the 14 Nov fixture, so the alarm names them by ref.
  const ids = new Map<string, string>();
  const refs = new Map<string, string>();
  for (const who of [...new Set([...NOV14_ROWS.map((r) => r.who), "a", "b", "h"])]) {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: `Ticket ${who}` })).json() as { id: string; number: number };
    ids.set(who, t.id);
    refs.set(who, `${(await db.select({ p: companies.ticketPrefix }).from(companies).where(eq(companies.id, company.id)))[0]!.p}-${t.number}`);
  }
  const told: Array<{ ticketId: string; note: string; at: number }> = [];
  const sent: Array<{ id: string; title: string; body: string; at: number }> = [];
  // BOS-2632: how many of the next CEO wakes / owner notifications fail (a throw, then a null), and what was logged.
  const fail = { ceo: 0, owner: 0 };
  const logs: string[] = [];
  const service = (clock: { t: number }, trains: () => Array<{ projectId: string; facts: ReturnType<MergeTrain["facts"]> }>, paused?: () => boolean, mainRed?: (projectId: string) => boolean) =>
    mergeStallService(db, {
      tellCeo: async ({ ticketId, note }) => {
        if (fail.ceo > 0 && fail.ceo--) throw new Error("wake insert failed");
        return { id: String(told.push({ ticketId, note, at: clock.t })) };
      },
      log: (m) => logs.push(m),
      notify: async (input) => {
        if (fail.owner > 0 && fail.owner--) return null;
        const row = await built.notes.notify(input);
        if (row) sent.push({ id: row.id, title: input.title, body: input.body, at: clock.t });
        return row;
      },
      now: () => new Date(clock.t),
      trains,
      ...(paused ? { paused: async () => paused() } : {}),
      ...(mainRed ? { mainRed: async (projectId: string) => mainRed(projectId) } : {}),
    });
  return { ...built, db, close, company, project, ids, refs, told, sent, service, fail, logs };
}

describe("merge stall alarm (BOS-1515)", () => {
  it("tells the CEO once per stall, the owner once 15 minutes later, reads the owner's notification when it clears, and alarms again on a new stall", async () => {
    const clock = { t: at("12:00:00") };
    const tr = new MergeTrain({ seats: () => 2, now: () => clock.t });
    const id = (w: string) => ctx.ids.get(w)!;
    tr.join(id("a"), { priority: 1, place: 1 });
    tr.seated(id("a"));
    tr.join(id("h"), { priority: 1, place: 2, headOnly: true, clash: { with: [id("a")], files: ["src/a.ts", "src/b.ts"], at: clock.t } });
    // Two tickets pass h, so it holds the line; b then waits while a seat is free.
    for (const w of ["E", "F"]) {
      tr.join(id(w), { priority: 1, place: 3 });
      tr.seated(id(w));
      tr.landed(id(w));
    }
    tr.join(id("b"), { priority: 1, place: 9 });
    tr.seated(id("b"));
    const svc = ctx.service(clock, () => [{ projectId: ctx.project.id, facts: tr.facts() }]);

    clock.t += EMPTY_SEAT_MS - SEC;
    expect(await svc.run()).toMatchObject({ told: 0 });
    clock.t += SEC;
    expect(await svc.run()).toMatchObject({ told: 1, ownerTold: 0 });
    expect(ctx.told).toHaveLength(1);
    expect(ctx.told[0]!.ticketId).toBe(id("h"));
    const note = ctx.told[0]!.note;
    expect(note).toContain("a merge-train seat has been empty for");
    expect(note).toContain("2 seats");
    // The cause, with the ticket h clashed with and the files.
    expect(note).toContain(`${ctx.refs.get("h")} is held to land on main alone: it clashed with ${ctx.refs.get("a")} in 2 files (src/a.ts, src/b.ts), and 2 tickets have passed it`);

    clock.t += 5 * MIN;
    expect(await svc.run()).toMatchObject({ told: 0, ownerTold: 0 });
    clock.t += OWNER_AFTER_MS - 5 * MIN;
    expect(await svc.run()).toMatchObject({ ownerTold: 1 });
    clock.t += MIN;
    expect(await svc.run()).toMatchObject({ ownerTold: 0, told: 0 });
    expect(ctx.sent).toHaveLength(1);
    expect(ctx.sent[0]!.title).toBe("The merge line has an empty seat it isn't using");
    expect(ctx.sent[0]!.body).toContain("The CEO was told 15 minutes ago");

    // a lands: h is seated, the stall clears, the owner's notification is read.
    tr.landed(id("a"));
    tr.seated(id("h"));
    expect(await svc.run()).toMatchObject({ cleared: 1 });
    const [n] = await ctx.db.select().from(notifications).where(eq(notifications.id, ctx.sent[0]!.id));
    expect(n!.readAt).not.toBeNull();

    // A new stall later is a new episode: told again.
    expect(tr.seatedIds()).toEqual([id("h"), id("b")]);
    tr.join(id("C"), { priority: 1, place: 20, headOnly: true });
    tr.landed(id("b"));
    for (const w of ["D", "L"]) {
      tr.join(id(w), { priority: 1, place: 21 });
      tr.seated(id(w));
      tr.landed(id(w));
    }
    tr.join(id("B"), { priority: 1, place: 30 });
    tr.seated(id("B"));
    expect(tr.facts().emptySeatSince).not.toBeNull();
    clock.t += EMPTY_SEAT_MS;
    expect(await svc.run()).toMatchObject({ told: 1 });
  });

  it("no landing for 45 minutes names the running check, so a long check reads as one", async () => {
    const clock = { t: at("12:00:00") };
    const tr = new MergeTrain({ seats: () => 1, now: () => clock.t });
    tr.join(ctx.ids.get("S")!, { priority: 1, place: 1 });
    tr.seated(ctx.ids.get("S")!);
    tr.join(ctx.ids.get("B")!, { priority: 1, place: 2 });
    const svc = ctx.service(clock, () => [{ projectId: ctx.project.id, facts: tr.facts() }]);
    clock.t += NO_LANDING_MS - SEC;
    expect(await svc.run()).toMatchObject({ told: 0 });
    clock.t += SEC;
    expect(await svc.run()).toMatchObject({ told: 1 });
    expect(ctx.told[0]!.note).toContain("nothing has landed for 45 minutes");
    expect(ctx.told[0]!.note).toContain("No merge check is running.");
  });

  it("BOS-2632: a CEO wake or owner notification that fails is logged, saves no episode, and is sent on the next pass, once", async () => {
    const clock = { t: at("12:00:00") };
    const tr = new MergeTrain({ seats: () => 1, now: () => clock.t });
    tr.join(ctx.ids.get("S")!, { priority: 1, place: 1 });
    tr.seated(ctx.ids.get("S")!);
    tr.join(ctx.ids.get("B")!, { priority: 1, place: 2 });
    const svc = ctx.service(clock, () => [{ projectId: ctx.project.id, facts: tr.facts() }]);
    ctx.fail.ceo = 1;
    clock.t += NO_LANDING_MS;
    expect(await svc.run()).toMatchObject({ told: 0 });
    expect(ctx.logs.join("\n")).toContain("wake insert failed");
    expect(await ctx.db.select().from(settings).where(sql`${settings.key} like 'merge_stall:%'`)).toEqual([]);
    clock.t += MIN;
    expect(await svc.run()).toMatchObject({ told: 1 });
    clock.t += MIN;
    expect(await svc.run()).toMatchObject({ told: 0 });
    expect(ctx.told).toHaveLength(1);
    // The owner's notification: one not saved, then sent on the next pass, then never again.
    ctx.fail.owner = 1;
    clock.t += OWNER_AFTER_MS;
    expect(await svc.run()).toMatchObject({ ownerTold: 0 });
    expect(ctx.logs).toHaveLength(2);
    clock.t += MIN;
    expect(await svc.run()).toMatchObject({ ownerTold: 1 });
    clock.t += MIN;
    expect(await svc.run()).toMatchObject({ ownerTold: 0, told: 0 });
    expect(ctx.sent).toHaveLength(1);
    expect(ctx.told).toHaveLength(1);
  });

  it("a stall whose train is gone (a restart) is cleared, never left standing", async () => {
    const clock = { t: at("12:00:00") };
    const tr = new MergeTrain({ seats: () => 1, now: () => clock.t });
    tr.join(ctx.ids.get("S")!, { priority: 1, place: 1 });
    tr.seated(ctx.ids.get("S")!);
    let live = true;
    const svc = ctx.service(clock, () => (live ? [{ projectId: ctx.project.id, facts: tr.facts() }] : []));
    clock.t += NO_LANDING_MS;
    expect(await svc.run()).toMatchObject({ told: 1 });
    live = false;
    expect(await svc.run()).toMatchObject({ cleared: 1, told: 0 });
    expect(await ctx.db.select().from(settings).where(sql`${settings.key} like 'merge_stall:%'`)).toEqual([]);
  });

  it("server_status mergeTrain shows the held-alone ticket by ref with its clash and files", async () => {
    const tr = new MergeTrain({ seats: () => 2 });
    const id = (w: string) => ctx.ids.get(w)!;
    tr.join(id("L"), { priority: 1, place: 1 });
    tr.seated(id("L"));
    tr.join(id("P1"), { priority: 1, place: 2, headOnly: true, clash: { with: [id("L")], files: ["src/x.ts"], at: at("20:14:35") } });
    const [p] = await mergeTrainStatus(ctx.db, ctx.company.id, (pid) => (pid === ctx.project.id ? tr.facts() : null));
    expect(p).toMatchObject({ project: "Site", seats: 2, heldAlone: [{ ticketId: id("P1"), clashWith: [ctx.refs.get("L")], files: ["src/x.ts"], since: "2026-11-14T20:14:35.000Z", passed: 0, holdsLine: false }] });
    expect(p!.seated).toHaveLength(1);
    expect(p!.waiting).toHaveLength(1);
  });

  it("server_status mergeTrain gives each seat its phase, GitHub wait start and running jobs (BOS-2605)", async () => {
    const tr = new MergeTrain({ seats: () => 2 });
    const id = ctx.ids.get("L")!;
    tr.join(id, { priority: 1, place: 1 });
    tr.seated(id);
    const info = (t: string) => ({ phase: t === id ? "waiting for GitHub CI since 15:25 UTC" : "x", ciSince: "2026-11-25T15:25:39.000Z", ciRunning: ["check"] });
    const [p] = await mergeTrainStatus(ctx.db, ctx.company.id, (pid) => (pid === ctx.project.id ? tr.facts() : null), info);
    expect(p!.seatDetails).toEqual([{ ticket: ctx.refs.get("L"), phase: "waiting for GitHub CI since 15:25 UTC", ciSince: "2026-11-25T15:25:39.000Z", ciRunning: ["check"] }]);
  });
});

/**
 * Replays NOV14_SCRIPT against a real train on the 14 Nov clock, running the alarm every 15 s (the sweep runs every 60 s; finer
 * steps keep the assertions on the threshold, not on the sweep's phase). `trial`: P1 is sent back when L lands (B2).
 */
async function replay(trial: boolean) {
  const s = NOV14_SCRIPT;
  const clock = { t: s.start };
  const tr = new MergeTrain({ seats: () => s.seats(clock.t), now: () => clock.t });
  const id = (w: string) => ctx.ids.get(w)!;
  const joined = new Set<string>();
  const svc = ctx.service(clock, () => [{ projectId: ctx.project.id, facts: tr.facts() }]);
  type Step = { at: number; run: () => void };
  const steps: Step[] = [
    ...s.joins.map((j) => ({ at: j.at, run: () => (tr.join(id(j.who), { priority: j.priority, place: j.place }), joined.add(j.who)) })),
    ...s.lands.map((l) => ({ at: l.at, run: () => tr.landed(id(l.who)) })),
    {
      at: s.heldAloneAt,
      run: () => {
        tr.leave(id("P1"));
        tr.join(id("P1"), { priority: 1, place: at("19:09:51"), headOnly: true, clash: { with: [id("L")], files: ["apps/server/src/services/check-queue.ts", "apps/server/src/services/review.ts"], at: clock.t } });
      },
    },
    { at: trial ? s.p1SentBackByTrial + 1 : s.p1Left, run: () => tr.leave(id("P1")) },
  ].sort((a, b) => a.at - b.at);
  const seatedAt = new Map<string, number>();
  // Every waiting landing polls its seat (every 3 s in the real loop); here after each step and each tick.
  const poll = () => {
    for (const w of joined) if (tr.seated(id(w)) && !seatedAt.has(w)) seatedAt.set(w, clock.t);
  };
  const empties: number[] = [];
  for (let t = s.start; t <= s.end; t += 15 * SEC) {
    while (steps.length && steps[0]!.at <= t) {
      const step = steps.shift()!;
      clock.t = step.at;
      step.run();
      poll();
    }
    clock.t = t;
    poll();
    if (tr.facts().emptySeatSince !== null) empties.push(t);
    await svc.run();
  }
  return { seatedAt, empties, told: [...ctx.told], sent: [...ctx.sent] };
}

describe("merge stall alarm during a deliberate pause (BOS-1841)", () => {
  // h holds the line (two passed it), so b waits while a seat is empty: an empty_seat stall after EMPTY_SEAT_MS.
  const build = (clock: { t: number }) => {
    const tr = new MergeTrain({ seats: () => 2, now: () => clock.t });
    const id = (w: string) => ctx.ids.get(w)!;
    tr.join(id("a"), { priority: 1, place: 1 });
    tr.seated(id("a"));
    tr.join(id("h"), { priority: 1, place: 2, headOnly: true, clash: { with: [id("a")], files: ["src/a.ts"], at: clock.t } });
    for (const w of ["E", "F"]) {
      tr.join(id(w), { priority: 1, place: 3 });
      tr.seated(id(w));
      tr.landed(id(w));
    }
    tr.join(id("b"), { priority: 1, place: 9 });
    tr.seated(id("b"));
    return tr;
  };

  it("raises no empty-seat stall while paused, and counts from when the pause ended", async () => {
    const clock = { t: at("12:00:00") };
    const tr = build(clock);
    let paused = true;
    const svc = ctx.service(clock, () => [{ projectId: ctx.project.id, facts: tr.facts() }], () => paused);
    const before = ctx.told.length;
    for (let i = 0; i < 10; i++) {
      clock.t += 10 * MIN;
      expect(await svc.run()).toMatchObject({ told: 0 });
    }
    expect(ctx.told).toHaveLength(before);
    paused = false;
    clock.t += MIN;
    expect(await svc.run()).toMatchObject({ told: 0 });
    clock.t += EMPTY_SEAT_MS;
    expect(await svc.run()).toMatchObject({ told: 1 });
    expect(ctx.told).toHaveLength(before + 1);
    expect(ctx.sent).toHaveLength(0);
  });

  it("raises no no-landing stall while paused, and counts from when the pause ended", async () => {
    const clock = { t: at("14:00:00") };
    const tr = new MergeTrain({ seats: () => 1, now: () => clock.t });
    tr.join(ctx.ids.get("S")!, { priority: 1, place: 1 });
    tr.seated(ctx.ids.get("S")!);
    tr.join(ctx.ids.get("B")!, { priority: 1, place: 2 });
    let paused = true;
    const svc = ctx.service(clock, () => [{ projectId: ctx.project.id, facts: tr.facts() }], () => paused);
    clock.t += NO_LANDING_MS + 10 * MIN;
    expect(await svc.run()).toMatchObject({ told: 0, ownerTold: 0 });
    clock.t += NO_LANDING_MS;
    expect(await svc.run()).toMatchObject({ told: 0, ownerTold: 0 });
    expect(ctx.told).toHaveLength(0);
    expect(ctx.sent).toHaveLength(0);
    paused = false;
    clock.t += NO_LANDING_MS - SEC;
    expect(await svc.run()).toMatchObject({ told: 0 });
    clock.t += SEC;
    expect(await svc.run()).toMatchObject({ told: 1 });
    expect(ctx.told[0]!.note).toContain("nothing has landed");
  });

  it("still tells a restack loop (thrash) at once while paused", async () => {
    const clock = { t: at("15:00:00") };
    const tr = new MergeTrain({ seats: () => 2, now: () => clock.t });
    const a = ctx.ids.get("a")!;
    tr.join(a, { priority: 1, place: 1 });
    tr.seated(a);
    for (let i = 0; i < TRAIN_THRASH_QUICK; i++) {
      tr.prepared(a, { base: "m", commit: `c${i}`, tree: `t${i}`, onMain: true });
      clock.t += SEC;
      tr.restack(a);
    }
    expect(tr.facts().thrashSince).not.toBeNull();
    const svc = ctx.service(clock, () => [{ projectId: ctx.project.id, facts: tr.facts() }], () => true);
    expect(await svc.run()).toMatchObject({ told: 1 });
    expect(ctx.told[0]!.note).toContain("restacking in a loop");
  });

  it("keeps an episode raised before the pause, and does not tell it again after", async () => {
    const clock = { t: at("13:00:00") };
    const tr = build(clock);
    let paused = false;
    const svc = ctx.service(clock, () => [{ projectId: ctx.project.id, facts: tr.facts() }], () => paused);
    clock.t += EMPTY_SEAT_MS;
    expect(await svc.run()).toMatchObject({ told: 1 });
    paused = true;
    clock.t += 5 * MIN;
    expect(await svc.run()).toMatchObject({ told: 0, cleared: 0 });
    paused = false;
    clock.t += MIN;
    expect(await svc.run()).toMatchObject({ told: 0, cleared: 0 });
  });
});

// BOS-3192 criterion 3: with seats taken and no landing for 60 minutes (not main-red, paused or update-held), the CEO is
// alerted once. The alarm fires at 45 minutes (NO_LANDING_MS), inside the hour; these pass the sweep every minute.
describe("no landing for an hour: the CEO is told once (BOS-3192)", () => {
  const busyTrain = (clock: { t: number }) => {
    const tr = new MergeTrain({ seats: () => 2, now: () => clock.t });
    for (const [w, place] of [["S", 1], ["B", 2]] as const) {
      tr.join(ctx.ids.get(w)!, { priority: 1, place });
      tr.seated(ctx.ids.get(w)!);
    }
    return tr;
  };
  /** One sweep pass a minute for `minutes`; returns how many CEO tells there were. */
  const sweep = async (clock: { t: number }, svc: ReturnType<typeof ctx.service>, minutes: number) => {
    let told = 0;
    for (let i = 0; i < minutes; i++) {
      clock.t += MIN;
      told += (await svc.run()).told;
    }
    return told;
  };

  it("criterion 3: two seats taken and nothing landed for 60 minutes: the CEO is told exactly once, by minute 45", async () => {
    const clock = { t: at("09:00:00") };
    const tr = busyTrain(clock);
    const svc = ctx.service(clock, () => [{ projectId: ctx.project.id, facts: tr.facts() }], () => false, () => false);
    expect(await sweep(clock, svc, 44)).toBe(0);
    expect(await sweep(clock, svc, 1)).toBe(1);
    expect(await sweep(clock, svc, 15)).toBe(0);
    expect(ctx.told).toHaveLength(1);
    expect(ctx.told[0]!.note).toContain("nothing has landed for 45 minutes");
  });

  it("no alarm while main is red, and the red spell is not counted: told 45 minutes after main went green", async () => {
    const clock = { t: at("10:00:00") };
    const tr = busyTrain(clock);
    let red = true;
    const svc = ctx.service(clock, () => [{ projectId: ctx.project.id, facts: tr.facts() }], () => false, (p) => red && p === ctx.project.id);
    expect(await sweep(clock, svc, 90)).toBe(0);
    red = false;
    expect(await sweep(clock, svc, 44)).toBe(0);
    expect(await sweep(clock, svc, 16)).toBe(1);
    expect(ctx.told).toHaveLength(1);
  });

  it("a red main on another project doesn't quiet this one", async () => {
    const clock = { t: at("11:00:00") };
    const tr = busyTrain(clock);
    const svc = ctx.service(clock, () => [{ projectId: ctx.project.id, facts: tr.facts() }], () => false, (p) => p !== ctx.project.id);
    expect(await sweep(clock, svc, 60)).toBe(1);
  });

  it("a stall that spans a server restart is still told: the rebuilt train is seeded from the database (busy since, last landing)", async () => {
    const clock = { t: at("12:00:00") };
    const first = busyTrain(clock);
    let live = first;
    const svc = ctx.service(clock, () => [{ projectId: ctx.project.id, facts: live.facts() }], () => false, () => false);
    expect(await sweep(clock, svc, 30)).toBe(0);
    // 12:30, an update: the train is rebuilt empty. The merge jobs still live were queued at 12:00; the last landing was at 11:20.
    const rebuilt = new MergeTrain({ seats: () => 2, now: () => clock.t });
    rebuilt.seedClocks({ busySince: at("12:00:00"), lastLandingAt: at("11:20:00") });
    // The sweep may read the new train before anyone re-joins: an empty line, no stall, and the seed is kept for the join.
    live = rebuilt;
    expect(await sweep(clock, svc, 1)).toBe(0);
    for (const [w, place] of [["S", 1], ["B", 2]] as const) {
      rebuilt.join(ctx.ids.get(w)!, { priority: 1, place });
      rebuilt.seated(ctx.ids.get(w)!);
    }
    expect(rebuilt.facts().noLandingSince).toBe(at("12:00:00"));
    // 12:31 → 12:44: still under 45 minutes; 12:45: told, once.
    expect(await sweep(clock, svc, 13)).toBe(0);
    expect(await sweep(clock, svc, 1)).toBe(1);
    expect(await sweep(clock, svc, 15)).toBe(0);
    // Unseeded (before this ticket), the same rebuild would have counted from 12:31 and said nothing until 13:16.
    const unseeded = new MergeTrain({ seats: () => 2, now: () => clock.t });
    clock.t = at("12:31:00");
    unseeded.join(ctx.ids.get("S")!, { priority: 1, place: 1 });
    unseeded.seated(ctx.ids.get("S")!);
    clock.t = at("13:00:00");
    expect(stalls(unseeded.facts(), clock.t)).toEqual([]);
  });
});

describe("14 Nov replay (BOS-1511)", () => {
  it("without the trial on main: B, C and D pass P1, the seats freed at 20:30:45 and 20:38:00 stay empty, and the CEO hears by 20:33:45", async () => {
    const r = await replay(false);
    // The train seats what the rows show: B and C past P1 at 20:14, D when L lands, E and F only once the train ahead drained.
    expect(r.seatedAt.get("B")).toBeLessThan(at("20:15:00"));
    expect(r.seatedAt.get("C")).toBeLessThan(at("20:15:00"));
    expect(r.seatedAt.get("D")).toBe(NOV14_SCRIPT.lands[0]!.at);
    const dLanded = NOV14_SCRIPT.lands[3]!.at;
    expect(r.seatedAt.get("E")).toBe(dLanded);
    expect(r.seatedAt.get("F")).toBe(dLanded);
    // Empty with E and F waiting from B's landing until P1 left.
    expect(r.empties[0]).toBeGreaterThanOrEqual(NOV14_SCRIPT.emptySeats[0]!);
    expect(r.empties.at(-1)).toBeLessThan(dLanded);
    const empty = r.told.filter((t) => t.note.includes("seat has been empty"));
    expect(empty).toHaveLength(1);
    expect(empty[0]!.at).toBeGreaterThanOrEqual(NOV14_SCRIPT.emptySeats[0]! + EMPTY_SEAT_MS);
    expect(empty[0]!.at).toBeLessThanOrEqual(at("20:33:45") + 15 * SEC);
    expect(empty[0]!.ticketId).toBe(ctx.ids.get("P1"));
    expect(empty[0]!.note).toContain("in 2 files (apps/server/src/services/check-queue.ts, apps/server/src/services/review.ts)");
    expect(empty[0]!.note).toContain("3 tickets have passed it");
    // Still empty 15 minutes after the CEO was told: the owner hears once.
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]!.at).toBeGreaterThanOrEqual(empty[0]!.at + OWNER_AFTER_MS);
  });

  it("with the trial on main: P1 goes back when L lands at 20:22:55, no seat stays empty, and nobody is alarmed", async () => {
    const r = await replay(true);
    expect(r.empties).toEqual([]);
    expect(r.told.filter((t) => t.note.includes("seat has been empty"))).toEqual([]);
    // E is seated when B lands (20:30:45), F when C lands, instead of at 21:08.
    expect(r.seatedAt.get("E")).toBe(NOV14_SCRIPT.emptySeats[0]);
    expect(r.seatedAt.get("F")).toBe(NOV14_SCRIPT.emptySeats[1]);
  });

  it("the 50-minute gap with no landing (19:24:30 to 20:14:23) alarms at 20:09:30, not before", async () => {
    const clock = { t: NOV14_GAP.lastLanding - 30 * SEC };
    const tr = new MergeTrain({ seats: () => 1, now: () => clock.t });
    const id = (w: string) => ctx.ids.get(w)!;
    tr.join(id("X0"), { priority: 1, place: 0 });
    tr.seated(id("X0"));
    for (const w of ["S", "P1", "B", "C"]) tr.join(id(w), { priority: 1, place: at("19:00:00") });
    clock.t = NOV14_GAP.lastLanding;
    tr.landed(id("X0"));
    tr.seated(id("S"));
    const svc = ctx.service(clock, () => [{ projectId: ctx.project.id, facts: tr.facts() }]);
    clock.t = at("20:09:29.278");
    expect(await svc.run()).toMatchObject({ told: 0 });
    clock.t = at("20:09:30.278");
    expect(await svc.run()).toMatchObject({ told: 1 });
    expect(ctx.told[0]!.note).toContain("nothing has landed for 45 minutes");
    // The next landing ends it.
    clock.t = NOV14_GAP.nextLanding;
    tr.landed(id("S"));
    expect(await svc.run()).toMatchObject({ cleared: 1 });
  });
});
