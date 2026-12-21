// BOS-3991, the replay the BOS-3955 review rule asks for: the 24 hours of live merge-line rows in fixtures/merge-line-7-8-dec.ts
// (7 Dec 17:58 to 8 Dec 17:58 UTC, ticket ids as t1, t2…) replayed through the stuck-work ledger. The window holds the real
// incident: on 8 Dec t61's local merge check passed at 06:22:57, its GitHub CI passed at 06:25:13 (after the local check),
// and it merged at 06:38:05, 13 seconds after the merge check ahead of it (t48) ended at 06:37:52. While t48's check was still
// queued/running, the 10-minute passed-not-landed clock for t61 used to start at the CI pass and fire at 06:35.
//
// What this shows on the live rows:
//  - at 06:30 (t=45000, after t61's CI passed at t=44804 and before t48's check ended at t=45563) passedCheckWaitingToLand is
//    true for t61 (on main, where it only accepted a newest `check_ended` row, the ci_wait_ended row made it false);
//  - at 06:35 (t=45420, past the 10-minute clock) t61 still waits behind t48's running check: passedCheckWaitingToLand is true
//    and no passed-not-landed row or card is raised for t61, then or at all before it lands;
//  - the window was a real load window: it has 5+ merge checks waiting at once (DEC7_JOBS);
//  - check-queue ordering is untouched by this change: it is replayed on the live rows by merge-holds-replay.test.ts at 1, 3
//    and 5 slots, which still stands.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, decisions, expectations, tickets } from "../src/db/schema.js";
import { record } from "../src/services/activity.js";
import { MERGE_LINE_KIND, passedCheckWaitingToLand } from "../src/services/merge-line.js";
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

/** The seat order, read from the rows as the merge-line replay reads it: a train hold waits for a seat, its end and a queued
 * check seat it, and merged/left/attempt_failed remove it. */
async function replay() {
  const { companyId, projectId } = ctx;
  const ticketByWho = new Map<string, string>();
  let number = 0;
  for (const [, who] of DEC7_LINE) {
    if (ticketByWho.has(who)) continue;
    const [t] = await ctx.db.insert(tickets).values({ companyId, projectId, title: `Ticket ${who}`, number: ++number, assigneeAgentId: ctx.dev.id, systemState: "review" }).returning();
    ticketByWho.set(who, t!.id);
  }

  const seated = new Map<string, "waiting" | "seated">();
  const openJob = new Map<string, string>();
  const apply = async ([t, who, event, extra]: (typeof DEC7_LINE)[number]) => {
    const id = ticketByWho.get(who)!;
    const when = at(t);
    await record(ctx.db, {
      companyId,
      ticketId: id,
      kind: MERGE_LINE_KIND,
      summary: event,
      detail: { event, ...(event === "check_ended" ? { passed: extra === "true" ? true : extra === "false" ? false : null } : {}), ...(event === "ci_wait_ended" ? { outcome: extra || "stopped" } : {}) },
      at: when,
    });
    switch (event) {
      case "attempt":
        await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, id));
        break;
      case "hold_started":
        seated.set(who, "waiting");
        break;
      case "hold_ended":
        await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, id));
        seated.set(who, "seated");
        break;
      case "check_queued": {
        seated.set(who, "seated");
        await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, id));
        const open = openJob.get(who);
        if (open) await ctx.db.update(checkJobs).set({ state: "cancelled", endedAt: when }).where(eq(checkJobs.id, open));
        const [j] = await ctx.db.insert(checkJobs).values({ companyId, projectId, ticketId: id, kind: "merge", scope: "full", commit: "e".repeat(40), tree: "f".repeat(40), state: "queued", queuedAt: when }).returning();
        openJob.set(who, j!.id);
        break;
      }
      case "check_ended": {
        const state = extra === "true" ? "passed" : extra === "false" ? "failed" : "cancelled";
        const open = openJob.get(who);
        if (open) await ctx.db.update(checkJobs).set({ state, endedAt: when }).where(eq(checkJobs.id, open));
        else await ctx.db.insert(checkJobs).values({ companyId, projectId, ticketId: id, kind: "merge", scope: "full", commit: "e".repeat(40), tree: "f".repeat(40), state, queuedAt: when, endedAt: when });
        openJob.delete(who);
        break;
      }
      case "merged":
        await ctx.db.update(tickets).set({ systemState: "done", mergedAt: when, mergeCommit: "c".repeat(40) }).where(eq(tickets.id, id));
        seated.delete(who);
        break;
      case "left":
        await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, id));
        seated.delete(who);
        break;
      case "attempt_failed":
        seated.delete(who);
        break;
    }
  };

  const seats = (): { companyId: string; projectId: string; ticketId: string }[] =>
    [...seated.entries()].filter(([, s]) => s === "seated").map(([who]) => ({ companyId, projectId, ticketId: ticketByWho.get(who)! }));

  const ledger = stuckLedger(ctx.db, { alerts: ctx.built.alerts, homeCompany: async () => companyId, trainSeats: async () => seats(), now: () => clock });
  const cards = () =>
    ctx.db
      .select()
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`, sql`${decisions.context}->'fault'->>'kind' = 'passed-not-landed'`));
  const rowsFor = (ticketId: string) => ctx.db.select().from(expectations).where(and(eq(expectations.kind, "passed-not-landed"), eq(expectations.subject, ticketId)));

  // Pass every 30 minutes over the day, and every minute across the incident (t=44500..45700); the two snapshots are passes too.
  const passTimes = new Set<number>([45000, 45420]);
  for (let t = 0; t <= 86400; t += 1800) passTimes.add(t);
  for (let t = 44500; t <= 45700; t += 60) passTimes.add(t);
  const times = [...new Set([...DEC7_LINE.map(([t]) => t), ...passTimes])].sort((a, b) => a - b);

  const cardsForT61: Array<{ t: number }> = [];
  const snap = {
    t61WaitingAt45000: false,
    t61RowsAt45000: -1,
    t61WaitingAt45420: false,
    t61RowsAt45420: -1,
  };
  let i = 0;
  for (const t of times) {
    for (; i < DEC7_LINE.length && DEC7_LINE[i]![0] <= t; i++) await apply(DEC7_LINE[i]!);
    if (!passTimes.has(t)) continue;
    clock = at(t);
    const before = new Set((await cards()).map((c) => c.id));
    await ledger.pass();
    const t61 = ticketByWho.get("t61")!;
    for (const c of (await cards()).filter((c) => !before.has(c.id))) {
      const subject = ((c.context as { fault: { key: string } }).fault.key).replace("passed-not-landed:", "");
      if (subject === t61) cardsForT61.push({ t });
    }
    if (t === 45000) {
      snap.t61WaitingAt45000 = await passedCheckWaitingToLand(ctx.db, t61, projectId);
      snap.t61RowsAt45000 = (await rowsFor(t61)).length;
    }
    if (t === 45420) {
      snap.t61WaitingAt45420 = await passedCheckWaitingToLand(ctx.db, t61, projectId);
      snap.t61RowsAt45420 = (await rowsFor(t61)).length;
    }
  }
  return { ticketByWho, cardsForT61, snap };
}

describe("24h live merge-line replay through passed-not-landed (BOS-3991, BOS-3955)", () => {
  it("no passed-not-landed row or card for a seat whose GitHub CI passed after its check while a check ahead still runs", async () => {
    const out = await replay();
    const t61 = out.ticketByWho.get("t61")!;
    // The live rows really are a load window: 5+ merge checks wait at once.
    expect(Math.max(...DEC7_JOBS.filter(([, s]) => s !== null).map(([q]) => DEC7_JOBS.filter(([qq, s, f]) => qq <= q && q < (s ?? f ?? Infinity)).length))).toBeGreaterThanOrEqual(5);
    // t61's local check passed at t=44668 and its GitHub CI at t=44804; t48's check ahead ran until t=45563. At t=45000
    // (06:30) and t=45420 (06:35) t61 is waiting behind that running check: the helper recognises its passed check and CI,
    // and no passed-not-landed row starts.
    expect(out.snap).toMatchObject({
      t61WaitingAt45000: true,
      t61RowsAt45000: 0,
      t61WaitingAt45420: true,
      t61RowsAt45420: 0,
    });
    // Past the 10-minute clock at t=45420 (06:35) no passed-not-landed card is raised for t61, and none is raised at all.
    expect(out.cardsForT61).toEqual([]);
    expect(await ctx.db.select().from(decisions).where(and(eq(decisions.companyId, ctx.companyId), sql`${decisions.context}->'fault'->>'key' = ${`passed-not-landed:${t61}`}`))).toHaveLength(0);
  }, 300_000);
});
