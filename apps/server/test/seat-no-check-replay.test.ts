// BOS-3990, the replay the BOS-3955 review rule asks for: the 24 hours of live merge-line rows in fixtures/merge-line-7-8-dec.ts
// (7 Dec 17:58 to 8 Dec 17:58 UTC, ticket ids as t1, t2…) replayed through the seat-no-check code. The window holds the real
// incident: on 8 Dec t47's own GitHub CI ended failed at 05:31:07 and t46's at 05:32:24, while the seat ahead (t45) still
// waited on its own GitHub CI until 05:35:27, then t46 restacked onto main at 05:35:32.
//
// What this shows on the live rows:
//  - the ticket's rule: a seat-no-check card is never raised for a seated ticket while a seat ahead of it in the same project
//    still runs its check or waits on GitHub CI. Without the fix t46 gets a card 3 minutes after its own CI ended (05:35:24),
//    because the seat ahead was still waiting;
//  - t47 is not the proof here: the kept rows leave its queued merge check open (a reused check has no check_ended row), which
//    on its own excuses it, so the replay proves the rule on t46;
//  - the window was a real load window: it has 5+ merge checks waiting at once, and every queued job in the rows started;
//  - the check line is untouched: the replay creates only the jobs the rows' `check_queued` events name.
//
// The two check-queue properties the BOS-3955 rule also names ("every queued job starts", "no merge check waits behind a
// later-queued pre-review check") are replayed on the live rows by merge-holds-replay.test.ts at 1, 3 and 5 slots; this change does
// not touch check ordering, so that replay still stands.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, decisions, expectations, tickets } from "../src/db/schema.js";
import { record } from "../src/services/activity.js";
import { MERGE_LINE_KIND, openCiWaitSince, seatAheadStillWorking } from "../src/services/merge-line.js";
import { stuckLedger } from "../src/services/stuck-ledger.js";
import { DEC7_JOBS, DEC7_LINE, DEC7_LIVE_AT } from "./fixtures/merge-line-7-8-dec.js";

type Db = Awaited<ReturnType<typeof openPglite>>["db"];
let ctx: Awaited<ReturnType<typeof setup>>;
let clock: Date;

async function setup() {
  const { db, close } = await openPglite();
  clock = new Date(DEC7_LIVE_AT);
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const companyId = ((await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } }).company.id;
  const dev = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Developer" })).json() as { id: string };
  const infra = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Infra" })).json() as { id: string };
  await db.update(agents).set({ template: "senior-infra" }).where(eq(agents.id, infra.id));
  const project = (await req("POST", `/api/companies/${companyId}/projects`, { name: "Site" })).json() as { id: string };
  return { db, close, get built() { return built; }, companyId, projectId: project.id, dev };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.built.app.close();
  await ctx.close();
});

const at = (t: number) => new Date(Date.parse(DEC7_LIVE_AT) + t * 1000);

/** State from the rows, as merge-line-replay-7-8-dec.test.ts reads them: hold_started waits for a seat, hold_ended and
 * check_queued seat it, restack/rerun respawn its work, and merged/left/attempt_failed remove it. */
type State = { seat: "waiting" | "seated"; status: "preparing" | "checking"; ci: "none" | "pending" | "passed" | "failed" | "accepted" };

async function replay() {
  const companyId = ctx.companyId;
  const ticketByLetter = new Map<string, string>();
  let number = 0;
  for (const [, who] of DEC7_LINE) {
    if (ticketByLetter.has(who)) continue;
    const [t] = await ctx.db.insert(tickets).values({ companyId, projectId: ctx.projectId, title: `Ticket ${who}`, number: ++number, assigneeAgentId: ctx.dev.id, systemState: "review" }).returning();
    ticketByLetter.set(who, t!.id);
  }

  const state = new Map<string, State>();
  const openJob = new Map<string, string>();
  const seededJobs = { n: 0 };
  const enter = (who: string, seat: "waiting" | "seated", status: "preparing" | "checking") => {
    const s = state.get(who) ?? { seat, status, ci: "none" as const };
    s.seat = seat;
    s.status = status;
    state.set(who, s);
  };

  const apply = async ([t, who, event, extra]: (typeof DEC7_LINE)[number]) => {
    const id = ticketByLetter.get(who)!;
    const when = at(t);
    await record(ctx.db, { companyId, ticketId: id, kind: MERGE_LINE_KIND, summary: event, detail: { event, ...(event === "check_ended" ? { passed: extra === "true" ? true : extra === "false" ? false : null } : {}), ...(event === "ci_wait_ended" ? { outcome: extra || "stopped" } : {}) }, at: when });
    const s = state.get(who);
    switch (event) {
      case "attempt":
        await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, id));
        break;
      case "hold_started":
        enter(who, "waiting", "preparing");
        break;
      case "hold_ended":
        await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, id));
        enter(who, "seated", "preparing");
        break;
      case "check_queued": {
        const cur = s?.seat === "seated" ? s : state.get(who);
        if (cur?.seat === "seated") cur.status = "checking";
        else enter(who, "seated", "checking");
        await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, id));
        const [j] = await ctx.db.insert(checkJobs).values({ companyId, projectId: ctx.projectId, ticketId: id, kind: "merge", scope: "full", commit: "e".repeat(40), tree: "f".repeat(40), state: "queued", queuedAt: when }).returning();
        openJob.set(who, j!.id);
        seededJobs.n++;
        break;
      }
      case "check_started": {
        const jobId = openJob.get(who);
        if (jobId) await ctx.db.update(checkJobs).set({ state: "running", startedAt: when }).where(eq(checkJobs.id, jobId));
        if (s?.seat === "seated") s.status = "checking";
        break;
      }
      case "check_ended": {
        const jobId = openJob.get(who);
        const passed = extra === "true" ? "passed" : extra === "false" ? "failed" : "cancelled";
        if (jobId) await ctx.db.update(checkJobs).set({ state: passed, endedAt: when }).where(eq(checkJobs.id, jobId));
        openJob.delete(who);
        if (s?.seat === "seated") s.status = "preparing";
        break;
      }
      case "restacked":
        if (s?.seat === "seated") Object.assign(s, { status: "preparing", ci: "none" });
        break;
      case "rerun":
        if (s?.seat === "seated") s.status = "checking";
        break;
      case "ci_wait_started":
        if (s?.seat === "seated") s.ci = "pending";
        break;
      case "ci_wait_ended":
        if (s?.seat === "seated") s.ci = extra === "passed" ? "passed" : extra === "failed" ? "failed" : extra === "none" ? "accepted" : "none";
        break;
      case "ci_covered":
        if (s?.seat === "seated") s.ci = "passed";
        break;
      case "merged":
        await ctx.db.update(tickets).set({ systemState: "done", mergeCommit: "c".repeat(40) }).where(eq(tickets.id, id));
        state.delete(who);
        break;
      case "left":
        await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, id));
        state.delete(who);
        break;
      case "attempt_failed":
        state.delete(who);
        break;
    }
  };

  const seated = (): { companyId: string; projectId: string; ticketId: string }[] =>
    [...state.entries()].filter(([, s]) => s.seat === "seated").map(([who]) => ({ companyId, projectId: ctx.projectId, ticketId: ticketByLetter.get(who)! }));

  const ledger = stuckLedger(ctx.db, { alerts: ctx.built.alerts, homeCompany: async () => companyId, trainSeats: async () => seated(), now: () => clock });
  const cards = async () => ctx.db.select().from(decisions).where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`, sql`${decisions.context}->'fault'->>'kind' = 'seat-no-check'`));
  const working = async (id: string) =>
    (await openCiWaitSince(ctx.db, id, clock)) !== null ||
    !!(await ctx.db.select({ id: checkJobs.id }).from(checkJobs).where(and(eq(checkJobs.ticketId, id), eq(checkJobs.kind, "merge"), inArray(checkJobs.state, ["queued", "running"]))).limit(1));

  // Pass every 30 minutes over the whole day, every 5 seconds across the incident (05:28–06:00), and every second from one
  // second after t46's own GitHub CI ends (05:32:24) to just after t45's does (05:35:27). The second passes start at +1 so a
  // row never starts on the same second as the trigger row it follows: a row started at the exact same timestamp is met by the
  // "moved in the merge line" guard when it comes due, which would hide the bug. Starting a second later, its 3-minute deadline
  // falls two seconds before t45's wait ends, the 8 Dec shape. Each pass sees the rows written before it.
  const passTimes = new Set<number>();
  for (let t = 0; t <= 86400; t += 1800) passTimes.add(t);
  for (let t = 41501; t <= 41900; t += 5) passTimes.add(t);
  for (let t = 41636; t <= 41818; t += 1) passTimes.add(t);
  const times = [...new Set([...DEC7_LINE.map(([t]) => t), ...passTimes])].sort((a, b) => a - b);

  const violations: string[] = [];
  const cardsByTime = new Map<number, string[]>();
  const snap = { t46OwnWaitAt41640: null as Date | null, t46JobsAt41640: [] as string[], aheadWorking41640: false, aheadWorking41840: false };
  let i = 0;
  for (const t of times) {
    for (; i < DEC7_LINE.length && DEC7_LINE[i]![0] <= t; i++) await apply(DEC7_LINE[i]!);
    if (!passTimes.has(t)) continue;
    clock = at(t);
    const before = new Set((await cards()).map((c) => c.id));
    await ledger.pass();
    if (t === 41640) {
      const t46 = ticketByLetter.get("t46")!;
      snap.t46OwnWaitAt41640 = await openCiWaitSince(ctx.db, t46, clock);
      snap.t46JobsAt41640 = (await ctx.db.select({ state: checkJobs.state, queuedAt: checkJobs.queuedAt, endedAt: checkJobs.endedAt }).from(checkJobs).where(and(eq(checkJobs.ticketId, t46), eq(checkJobs.kind, "merge"), inArray(checkJobs.state, ["queued", "running"])))).map((j) => `${j.state}@${j.queuedAt.toISOString()}`);
      snap.aheadWorking41640 = await seatAheadStillWorking(ctx.db, [ticketByLetter.get("t45")!], clock);
    }
    if (t === 41840) snap.aheadWorking41840 = await seatAheadStillWorking(ctx.db, [ticketByLetter.get("t45")!], clock);
    const fresh = (await cards()).filter((c) => !before.has(c.id));
    const subjects = fresh.map((c) => ((c.context as { fault: { key: string } }).fault.key).replace("seat-no-check:", ""));
    cardsByTime.set(t, subjects);
    const order = [...state.entries()].filter(([, s]) => s.seat === "seated").map(([who]) => ticketByLetter.get(who)!);
    for (const subject of subjects) {
      const idx = order.indexOf(subject);
      for (const ahead of idx > 0 ? order.slice(0, idx) : []) {
        if (await working(ahead)) violations.push(`${new Date(at(t)).toISOString()}: card for ${subject} while seat ahead ${ahead} still works`);
      }
    }
  }

  return { ticketByLetter, violations, cardsByTime, seededJobs: seededJobs.n, state, snap };
}

describe("24h live merge-line replay through seat-no-check (BOS-3990, BOS-3955)", () => {
  it("raises no seat-no-check card for a seat while a seat ahead still runs its check or waits on GitHub CI", async () => {
    const out = await replay();
    const seq = (letter: string) => out.ticketByLetter.get(letter)!;
    if (process.env.SEAT_REPLAY_DEBUG) {
      const rows = await ctx.db.select().from(expectations).where(eq(expectations.kind, "seat-no-check"));
      console.error("SEAT_REPLAY_DEBUG", JSON.stringify({ cards: [...out.cardsByTime], rows: rows.map((r) => ({ subject: r.subject, startedAt: r.startedAt, metAt: r.metAt })) }));
    }
    // The live rows really are a load window: 5+ merge checks wait at once.
    expect(Math.max(...DEC7_JOBS.filter(([, s]) => s !== null).map(([q]) => DEC7_JOBS.filter(([qq, s, f]) => qq <= q && q < (s ?? f ?? Infinity)).length))).toBeGreaterThanOrEqual(5);
    // The check line is untouched by the replay: only the jobs the rows' check_queued events name exist.
    expect(await ctx.db.select({ id: checkJobs.id }).from(checkJobs)).toHaveLength(out.seededJobs);
    // The 8 Dec shape, on the live rows: t47's own CI ends failed at 05:31:07 and t46's at 05:32:24, while the seat ahead t45
    // still waits on GitHub CI until 05:35:27. Nothing may be raised for either back seat before t45's wait ends; without the
    // fix the replay raises one for t46 at 05:35:25, two seconds before that wait ends.
    for (const [t, subjects] of out.cardsByTime) {
      if (t < 41558 || t > 41818) continue;
      expect(subjects, `${new Date(at(t)).toISOString()}`).not.toContain(seq("t47"));
      expect(subjects, `${new Date(at(t)).toISOString()}`).not.toContain(seq("t46"));
    }
    // At 05:32:29 (t46's own wait has ended, t45's is open) the only thing keeping t46 quiet is the seat-ahead exemption: its own
    // wait is closed and it has no queued or running check of its own.
    expect(out.snap.t46OwnWaitAt41640).toBeNull();
    expect(out.snap.t46JobsAt41640).toEqual([]);
    expect(out.snap.aheadWorking41640).toBe(true);
    // Once t45's wait has ended and it has left, nothing ahead explains a back seat any more.
    expect(out.snap.aheadWorking41840).toBe(false);
    // And the rule held at every sampled pass, not only the two above.
    expect(out.violations).toEqual([]);
  }, 300_000);
});
