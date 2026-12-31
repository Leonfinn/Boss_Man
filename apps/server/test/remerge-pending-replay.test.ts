// BOS-3889, the replay the BOS-3955 review rule asks for: 24 hours of live merge-line rows (6 Dec 12:00 to 7 Dec 12:00 UTC,
// fixtures/merge-line-6-dec.ts, ids as letters) replayed through the changed code, with the sweep run every 10 minutes
// between rows as on the server. A is BOS-3379, the owner-signed-off ticket sent back for a train clash at 20:55:39.
//
// What it shows:
//  - the ticket's rule on real data: at A's send-back every same-files ticket waiting in the line with no merge check
//    running gets the yield link, and those already checking are left alone; the links stand while A is out and still
//    stand after A comes back (approved 23:24:39) until A merges; the CEO gets no line, because A came back in time;
//  - with A's return cut from the rows, the 4-hour ceiling lets every link go at 00:55:39 with exactly one CEO line;
//  - the check line is untouched: the code adds, starts or ends no check job (the jobs seeded from the rows are all
//    that exist after the replay), and no yield lands on a ticket whose merge check is running; every link it made is
//    gone or answered (its blocker merged) by the end of the day, so nothing waits on it after.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { checkJobs, decisions, ticketDependencies, tickets } from "../src/db/schema.js";
import { record } from "../src/services/activity.js";
import { APPROVE_MERGE } from "../src/services/decisions.js";
import { MERGE_LINE_KIND } from "../src/services/merge-line.js";
import { releaseLeftOverlapHolds } from "../src/services/overlap-hold.js";
import { REMERGE_PENDING_MS, endRemergePending, markRemergePending } from "../src/services/remerge-pending.js";
import { ticketBlockerFinished } from "../src/services/ticket-links.js";
import { FILES, ROWS, TICKET_FILES, type Row } from "./fixtures/merge-line-6-dec.js";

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
  return { ...built, db, close, co, dev, project };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

const SEND_BACK_AT = "2026-12-06T20:55:39.829Z";
const TICK_MS = 10 * 60_000;
const filesOf = (who: string) => (TICKET_FILES[who] ?? []).map((i) => FILES[i]!);

type Replay = { ids: Map<string, string>; told: string[]; yielded: string[]; checkingAtSendBack: string[]; seededJobs: number; linksAt: Map<string, number> };

/** Replays the rows: each row is written as the line wrote it, the gate's send-back runs at A's clash, and the sweep runs every 10 minutes. */
async function replay(rows: Row[], until: Date): Promise<Replay> {
  const companyId = ctx.co.company.id;
  const ids = new Map<string, string>();
  let n = 0;
  for (const who of new Set(rows.map((r) => r.who))) {
    const [t] = await ctx.db.insert(tickets).values({ companyId, projectId: ctx.project.id, title: `Ticket ${who}`, number: ++n, assigneeAgentId: ctx.dev.id, systemState: "review", diffFiles: filesOf(who) }).returning();
    ids.set(who, t!.id);
  }
  // A carries the owner's sign-off (DR-013), as BOS-3379 did.
  const a = ids.get("A")!;
  const head = "a".repeat(40);
  await ctx.db.insert(decisions).values({ companyId, kind: "approval", question: "Merge it?", options: [APPROVE_MERGE, "Send it back"], recommendedOption: APPROVE_MERGE, tier: "owner", status: "answered", answer: APPROVE_MERGE, answeredAt: new Date("2026-12-06T17:59:44Z"), context: { type: "risk_review", ticketId: a, head, risk: "high", signedOff: { head, risk: "high", at: "2026-12-06T17:59:44Z", by: "owner" } } });

  const out: Replay = { ids, told: [], yielded: [], checkingAtSendBack: [], seededJobs: 0, linksAt: new Map() };
  const tell = async (_c: string, note: string) => void out.told.push(note);
  const sweep = async (at: Date) => {
    await endRemergePending(ctx.db, tell, () => at);
    await releaseLeftOverlapHolds(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id), () => at);
    out.linksAt.set(at.toISOString(), (await ctx.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockerTicketId, a))).length);
  };
  const job = new Map<string, string>();
  let next = new Date(rows[0]!.at).getTime();
  for (const r of rows) {
    const at = new Date(r.at);
    for (; next <= at.getTime(); next += TICK_MS) await sweep(new Date(next));
    const id = ids.get(r.who)!;
    await record(ctx.db, { companyId, ticketId: id, kind: MERGE_LINE_KIND, summary: r.event, detail: { event: r.event }, at });
    if (r.event === "approved") await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, id));
    if (r.event === "merged") await ctx.db.update(tickets).set({ systemState: "done", mergeCommit: "c".repeat(40) }).where(eq(tickets.id, id));
    if (r.event === "check_queued") {
      const [j] = await ctx.db.insert(checkJobs).values({ companyId, projectId: ctx.project.id, ticketId: id, kind: "merge", state: "queued", commit: "e".repeat(40), tree: "f".repeat(40), queuedAt: at }).returning();
      job.set(r.who, j!.id);
      out.seededJobs++;
    }
    if (r.event === "check_started" && job.has(r.who)) await ctx.db.update(checkJobs).set({ state: "running" }).where(eq(checkJobs.id, job.get(r.who)!));
    if (r.event === "check_ended" && job.has(r.who)) await ctx.db.update(checkJobs).set({ state: r.passed ? "passed" : "failed" }).where(eq(checkJobs.id, job.get(r.who)!));
    if (r.event === "left") {
      await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, id));
      await record(ctx.db, { companyId, ticketId: id, kind: "state", summary: "review -> in_progress", at });
      // The gate's send-back (merge-attempt.ts sendBack): a train clash on main comes back as "merge conflicts".
      const clash = rows.find((x) => x.who === r.who && x.event === "train_clash" && x.action === "sent_back" && Math.abs(new Date(x.at).getTime() - at.getTime()) < 1_000);
      if (clash) {
        if (r.who === "A") {
          const running = await ctx.db.select({ t: checkJobs.ticketId }).from(checkJobs).where(eq(checkJobs.state, "running"));
          out.checkingAtSendBack = running.map((x) => x.t!);
        }
        const pending = await markRemergePending(ctx.db, id, "merge conflicts", at);
        // Only the priority ticket keeps its place; the other clash send-backs of the day are plain work.
        expect(pending).toBe(r.who === "A");
        if (r.who === "A") out.yielded = (await ctx.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockerTicketId, a))).map((d) => d.blockedTicketId!);
      }
    }
  }
  for (; next <= until.getTime(); next += TICK_MS) await sweep(new Date(next));
  return out;
}

/** Same-files tickets of A in the line, by the rows, at a moment: their last row before it is not "left" or "merged". */
function inLineSharingWithA(rows: Row[], at: string): string[] {
  const mine = new Set(filesOf("A"));
  const last = new Map<string, string>();
  for (const r of rows) if (r.at <= at) last.set(r.who, r.event);
  return [...last].filter(([who, ev]) => who !== "A" && ev !== "left" && ev !== "merged" && filesOf(who).some((f) => mine.has(f))).map(([who]) => who);
}

describe("replay of the 6 Dec merge queue through the re-merge pending code (BOS-3889, BOS-3955)", () => {
  it("as it happened: A's same-files work waits for it from the send-back until it merges; checking work is left alone; no CEO line", async () => {
    const out = await replay(ROWS, new Date("2026-12-07T12:00:00Z"));
    const name = new Map([...out.ids].map(([who, id]) => [id, who]));
    const candidates = inLineSharingWithA(ROWS, SEND_BACK_AT);
    const checking = new Set(out.checkingAtSendBack.map((id) => name.get(id)!));
    const expected = candidates.filter((who) => !checking.has(who)).sort();
    // The rows hold real same-files work in the line at that moment, so the replay tests something.
    expect(candidates.length).toBeGreaterThan(0);
    expect(out.yielded.map((id) => name.get(id)!).sort()).toEqual(expected);
    for (const who of checking) expect(out.yielded).not.toContain(out.ids.get(who));
    // While A is out (20:55:39 to its approval at 23:24:39) every link stands at every sweep.
    for (const [at, count] of out.linksAt) if (at > SEND_BACK_AT && at < "2026-12-06T23:24:39.555Z") expect(count, at).toBe(out.yielded.length);
    expect(out.told).toEqual([]);
    // By the end every link is answered: its blocker A merged at 01:07:23.
    const left = await ctx.db.select({ until: ticketDependencies.until, ticketState: tickets.systemState, mergeCommit: tickets.mergeCommit }).from(ticketDependencies).innerJoin(tickets, eq(tickets.id, ticketDependencies.blockerTicketId)).where(eq(ticketDependencies.blockerTicketId, out.ids.get("A")!));
    for (const l of left) expect(ticketBlockerFinished(l)).toBe(true);
    // The check line is untouched: only the jobs the rows queued exist.
    expect(await ctx.db.select({ id: checkJobs.id }).from(checkJobs)).toHaveLength(out.seededJobs);
  }, 300_000);

  it("A's return cut from the rows: the 4-hour ceiling lets every link go with exactly one CEO line, and none is left", async () => {
    const rows = ROWS.filter((r) => r.who !== "A" || r.at <= SEND_BACK_AT);
    const out = await replay(rows, new Date("2026-12-07T12:00:00Z"));
    const expiry = new Date(SEND_BACK_AT).getTime() + REMERGE_PENDING_MS;
    for (const [at, count] of out.linksAt) {
      if (at > SEND_BACK_AT && new Date(at).getTime() < expiry) expect(count, at).toBe(out.yielded.length);
      if (new Date(at).getTime() >= expiry + TICK_MS) expect(count, at).toBe(0);
    }
    expect(out.told).toHaveLength(1);
    expect(out.told[0]).toContain(`"Ticket A" has not come back to the merge queue within 4 hours`);
    expect(await ctx.db.select().from(ticketDependencies).where(and(eq(ticketDependencies.blockerTicketId, out.ids.get("A")!)))).toEqual([]);
    expect(await ctx.db.select({ id: checkJobs.id }).from(checkJobs)).toHaveLength(out.seededJobs);
  }, 300_000);
});
