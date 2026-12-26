// BOS-2934: "Merged, watching" kept growing after BOS-2860. Old event watches had no end (BOS-2863 skipped them), old
// runner-blind criteria could never be reported (BOS-2864 refuses new ones only), a build and its own check ticket were
// two entries for one watch, a check could be left with no assignee, and a held update read as watches piling up. On the
// old code: the old check and the self-watching build are never warned or closed, the parent of a check is never closed,
// the check of an unassigned-then-assigned build keeps no assignee, and there is no go-live count.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { DURATION_WATCH_NOT_OBSERVED, readVerdicts, mergedLaneCounts, watchGroup } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, tickets, wakes } from "../src/db/schema.js";
import { openLongWatchChecks } from "../src/services/after-merge-check-tickets.js";
import { EVENT_CHECK_END_FROM, OLD_WATCH_NOT_OBSERVED, RUNNER_BLIND_CLOSED, watchEndSweeps } from "../src/services/event-check-end.js";
import { watchCounts } from "../src/services/go-live-note.js";
import { wakeClass } from "../src/services/wake-classes.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const BEFORE = "Health check returns 200";
const EVENT = { text: "On the next failed update, the card says who is looking into it", after: "merge" as const };
const BLIND = { text: "docker ps on the host shows the netguard container healthy", after: "merge" as const };
const PLAIN = { text: "The board shows the new lane wording", after: "merge" as const };
const DURATION = { text: "Over 3 days live, no new stuck alerts appear", after: "merge" as const };
/** Created before BOS-2863 and BOS-2864, as the watches this ticket back-fills. */
const OLD = new Date(EVENT_CHECK_END_FROM.getTime() - 2 * DAY);

let server: Awaited<ReturnType<typeof boot>>;
async function boot() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  return { built, db, close, cookie, n: 0 };
}
beforeAll(async () => {
  server = await boot();
});
afterAll(async () => {
  await server.built.app.close();
  await server.close();
});

async function setup() {
  const { built, db, cookie } = server;
  const req = (url: string, payload: unknown) => built.app.inject({ method: "POST", url, headers: { cookie }, payload: payload as object });
  const co = (await req("/api/companies", { name: `Watch Co ${++server.n}` })).json() as { company: { id: string }; ceo: { id: string } };
  const dev = (await req(`/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const project = (await req(`/api/companies/${co.company.id}/projects`, { name: "App" })).json() as { id: string };
  const work = built.work;
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  /** A merged build in Blocked; live `liveDaysAgo` days before `at`, or still waiting for the server update when null. */
  const build = async (x: { criteria: unknown[]; at: Date; liveDaysAgo: number | null; createdAt?: Date; note?: string; assignee?: string | null; watchUntil?: Date | null }) => {
    const liveAt = x.liveDaysAgo === null ? null : new Date(x.at.getTime() - x.liveDaysAgo * DAY);
    const [t] = await db
      .insert(tickets)
      .values({ companyId: co.company.id, projectId: project.id, title: "A build", systemState: "watching", assigneeAgentId: x.assignee === undefined ? dev.id : x.assignee, mergeCommit: "a".repeat(40), mergedAt: liveAt ?? new Date(x.at.getTime() - HOUR), liveAt, goLiveWait: liveAt ? null : "server", acceptanceCriteria: x.criteria as never, stateNote: x.note ?? "1 pass", createdAt: x.createdAt ?? OLD, watchUntil: x.watchUntil ?? null })
      .returning();
    return t!;
  };
  /** A check ticket for criterion n of a build, Blocked, as BOS-2643 opens them. */
  const check = async (parentId: string, n: number, text: string, x: { createdAt?: Date; assignee?: string | null } = {}) => {
    const [c] = await db
      .insert(tickets)
      .values({ companyId: co.company.id, projectId: project.id, title: `Watch for criterion ${n}`, systemState: "watching", noCode: true, assigneeAgentId: x.assignee === undefined ? dev.id : x.assignee, checksTicketId: parentId, checksCriterion: n, acceptanceCriteria: [text], createdAt: x.createdAt ?? OLD })
      .returning();
    return c!;
  };
  const woken: Array<{ agentId: string; reason: string; ticketId: string }> = [];
  // One database serves every test in this file, and a sweep reads all of it. A sweep at the real clock reaches the
  // tickets earlier tests left at 1 Dec (their 7-day end is 8 Dec 12:00, so from 7 Dec 12:00 they are "ending" and
  // wake their own Dev). Keep only the wakes this company's agents get, so another test's rows can't change this one's result.
  const sweep = (at: Date) => watchEndSweeps(db, { now: () => at, notify: async (agentId, i) => void (agentId === dev.id || agentId === co.ceo.id ? woken.push({ agentId, reason: i.reason, ticketId: i.ticketId }) : null), close: (id, outcome, detail) => work.updateTicket(id, { state: "done", outcome: outcome ?? "completed", overLimit: true, ...(detail ? { moveDetail: detail } : {}) }) });
  const card = async (id: string) => {
    const cards = (await work.board(project.id)).columns.flatMap((c) => c.tickets);
    return cards.find((t) => t.id === id)!;
  };
  return { db, work, co, dev, project, row, build, check, sweep, woken, card };
}

describe("BOS-2934: old watches get an end date and close by themselves", () => {
  it("an old event check with no end date ends 7 days after go-live, or a day from now when that has passed, and closes as not observed", async () => {
    const c = await setup();
    const at = new Date("2026-12-01T12:00:00Z");
    // Live 10 days ago: the 7-day end has passed, so it gets a day from the first pass, with a warning first.
    const b1 = await c.build({ criteria: [BEFORE, EVENT], at, liveDaysAgo: 10 });
    const k1 = await c.check(b1.id, 2, EVENT.text);
    // Live 2 days ago with a watch to 3 weeks out: shortened to 7 days after go-live.
    const b2 = await c.build({ criteria: [BEFORE, EVENT], at, liveDaysAgo: 2 });
    const k2 = await c.check(b2.id, 2, EVENT.text);
    await c.db.update(tickets).set({ watchUntil: new Date(at.getTime() + 21 * DAY) }).where(eq(tickets.id, k2.id));
    const first = await c.sweep(at);
    expect(first.checks).toEqual({ warned: 1, closed: 0 });
    expect((await c.row(k1.id)).watchUntil?.toISOString()).toBe(new Date(at.getTime() + DAY).toISOString());
    expect((await c.row(k2.id)).watchUntil?.toISOString()).toBe(new Date(at.getTime() + 5 * DAY).toISOString());
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: "event check ending", ticketId: k1.id }]);
    // A later pass keeps the dates it set (they don't slide), and warns nobody twice.
    expect((await c.sweep(new Date(at.getTime() + 12 * HOUR))).checks).toEqual({ warned: 0, closed: 0 });
    expect((await c.row(k1.id)).watchUntil?.toISOString()).toBe(new Date(at.getTime() + DAY).toISOString());
    // Past the end: closed as completed, the pass written on the build, which then closes too (nothing else open).
    const later = await c.sweep(new Date(at.getTime() + DAY + 60_000));
    expect(later.checks).toEqual({ warned: 0, closed: 1 });
    const closed = await c.row(k1.id);
    expect([closed.systemState, closed.outcome]).toEqual(["done", "completed"]);
    expect(closed.stateNote).toBe(`1 pass: ${OLD_WATCH_NOT_OBSERVED}`);
    // BOS-3646: the words themselves, with no internal ticket number in them.
    expect(closed.stateNote).toBe("1 pass: not seen before the watch ended; the merged tests cover it");
    const parent = await c.row(b1.id);
    expect(readVerdicts(parent.acceptanceCriteria as never, parent.stateNote).map((r) => r.verdict)).toEqual(["pass", "pass"]);
    expect((await c.row(k2.id)).systemState).toBe("watching");
    // BOS-2962: nothing closes unwarned, so a pass a day before the end warns first (as the minute sweep always does;
    // a day's notice in full leaves the end where it was), then the end closes it.
    expect((await c.sweep(new Date(at.getTime() + 4 * DAY))).checks).toEqual({ warned: 1, closed: 0 });
    expect((await c.row(k2.id)).watchUntil?.toISOString()).toBe(new Date(at.getTime() + 5 * DAY).toISOString());
    expect((await c.sweep(new Date(at.getTime() + 5 * DAY + 60_000))).checks).toEqual({ warned: 0, closed: 1 });
  });

  it("an old build watching its own event criterion gets the same end, a warning, then the line and a close", async () => {
    const c = await setup();
    const at = new Date("2026-12-01T12:00:00Z");
    const b = await c.build({ criteria: [BEFORE, EVENT], at, liveDaysAgo: 3, watchUntil: new Date(at.getTime() + 8 * DAY) });
    expect((await c.sweep(at)).builds).toEqual({ warned: 0, ended: 0, closed: 0 });
    expect((await c.row(b.id)).watchUntil?.toISOString()).toBe(new Date(at.getTime() + 4 * DAY).toISOString());
    expect((await c.sweep(new Date(at.getTime() + 3 * DAY))).builds).toEqual({ warned: 1, ended: 0, closed: 0 });
    expect(c.woken.map((w) => [w.ticketId, w.reason])).toEqual([[b.id, "event check ending"]]);
    expect((await c.sweep(new Date(at.getTime() + 4 * DAY + 60_000))).builds).toEqual({ warned: 0, ended: 1, closed: 1 });
    const done = await c.row(b.id);
    expect([done.systemState, done.outcome]).toEqual(["done", "completed"]);
    expect(done.stateNote).toContain(`2 pass: ${OLD_WATCH_NOT_OBSERVED}`);
    expect(readVerdicts(done.acceptanceCriteria as never, done.stateNote).map((r) => r.verdict)).toEqual(["pass", "pass"]);
  });

  it("a real reading outside Watching or a build not yet live are left to the assignee; a duration watch past its end closes with the event one", async () => {
    const c = await setup();
    const at = new Date("2026-12-01T12:00:00Z");
    const read = await c.build({ criteria: [BEFORE, EVENT], at, liveDaysAgo: 20, note: "1 pass. 2 pass: saw the card on the 25 Nov failure" });
    const other = await c.build({ criteria: [BEFORE, EVENT, DURATION], at, liveDaysAgo: 20 });
    const waiting = await c.build({ criteria: [BEFORE, EVENT], at, liveDaysAgo: null });
    await c.sweep(at);
    const r = await c.sweep(new Date(at.getTime() + 2 * DAY));
    // DR-080 (BOS-3108): the duration watch ends too (go-live + 14 days has passed), so "other" closes after its notice.
    expect(r.builds.closed).toBe(1);
    // DR-080 step B: the reading was already reported, so a Watching build with it closes by itself (it is not in Blocked any more).
    expect((await c.row(read.id)).systemState).toBe("done");
    expect((await c.row(waiting.id)).watchUntil).toBeNull();
    const o = await c.row(other.id);
    expect(o.systemState).toBe("done");
    expect(readVerdicts(o.acceptanceCriteria as never, o.stateNote).map((x) => x.verdict)).toEqual(["pass", "pass", "pass"]);
    expect(o.stateNote).toContain(`3 pass: ${DURATION_WATCH_NOT_OBSERVED}`);
  });
});

describe("BOS-2934: old runner-blind criteria finish instead of watching for ever", () => {
  // BOS-2962 changed the new one: it now ends by the 7-day rule like any criterion, with the plain "not observed" line.
  it("an old after-merge criterion the runner can't observe closes as covered by the merged tests; a new one ends as not observed; one with a fact clause is not touched", async () => {
    const c = await setup();
    const at = new Date("2026-12-01T12:00:00Z");
    const old = await c.build({ criteria: [BEFORE, BLIND], at, liveDaysAgo: 9 });
    const oldCheckBuild = await c.build({ criteria: [BEFORE, BLIND], at, liveDaysAgo: 9 });
    const oldCheck = await c.check(oldCheckBuild.id, 2, BLIND.text);
    const fresh = await c.build({ criteria: [BEFORE, BLIND], at, liveDaysAgo: 9, createdAt: new Date("2026-11-29T00:00:00Z") });
    const withFact = await c.build({ criteria: [BEFORE, { text: `${BLIND.text} (fact: check.netguard.health = ok)`, after: "merge" }], at, liveDaysAgo: 9 });
    await c.sweep(at);
    await c.sweep(new Date(at.getTime() + DAY + 60_000));
    const o = await c.row(old.id);
    expect([o.systemState, o.outcome]).toEqual(["done", "completed"]);
    expect(o.stateNote).toContain(`2 pass: ${RUNNER_BLIND_CLOSED}`);
    expect((await c.row(oldCheck.id)).stateNote).toBe(`1 pass: ${RUNNER_BLIND_CLOSED}`);
    expect(RUNNER_BLIND_CLOSED).toBe("can't be seen from the runner; the merged tests cover it");
    expect((await c.row(oldCheckBuild.id)).systemState).toBe("done");
    const f = await c.row(fresh.id);
    expect(f.systemState).toBe("done");
    expect(f.stateNote).toContain("2 pass: not observed in 7 days and covered by the merged tests");
    expect((await c.row(withFact.id)).systemState).toBe("watching");
  });
});

// BOS-2962: the end no longer depends on the wording. On the BOS-2934 code each of these watches is never warned or
// closed, because none of the texts matches the BOS-2797 event list.
describe("BOS-2962: every after-merge watch but a duration ends 7 days after go-live", () => {
  const UNMATCHED = [
    "On the next cancelled or replaced server update, the card names the replacement",
    "The next answered card shows the owner's answer in the ticket",
    "The next weekly-limit stop is shown on the board",
    "The next host warning reaches the owner's phone",
  ];
  const crit = (text: string) => ({ text, after: "merge" as const });

  it("a build or check of any wording is warned, then closed as not observed; a duration watch runs to its longer end; a re-run does nothing", async () => {
    const c = await setup();
    const at = new Date("2026-12-01T12:00:00Z");
    const fresh = new Date(EVENT_CHECK_END_FROM.getTime() + HOUR);
    // Old builds, live 3 days: the end is 4 days away.
    const olds = [];
    for (const text of UNMATCHED) olds.push(await c.build({ criteria: [BEFORE, crit(text)], at, liveDaysAgo: 3 }));
    // A new build and a new check, live 3 days.
    const newBuild = await c.build({ criteria: [BEFORE, crit(UNMATCHED[1]!)], at, liveDaysAgo: 3, createdAt: fresh });
    const checked = await c.build({ criteria: [BEFORE, crit(UNMATCHED[3]!)], at, liveDaysAgo: 3, createdAt: fresh, note: "1 pass" });
    const k = await c.check(checked.id, 2, UNMATCHED[3]!, { createdAt: fresh });
    // A duration watch, old and new, on a build and on a check, live 3 days: since DR-080 it ends too, but at its own
    // longer end (go-live + 14 days, durationWatchEndsAt), so none of these passes touches it.
    const dur = await c.build({ criteria: [BEFORE, DURATION], at, liveDaysAgo: 3 });
    const durBuild = await c.build({ criteria: [BEFORE, DURATION], at, liveDaysAgo: 3, createdAt: fresh });
    const durCheck = await c.check(durBuild.id, 2, DURATION.text, { createdAt: fresh });

    expect(await c.sweep(at)).toMatchObject({ checks: { warned: 0, closed: 0 }, builds: { warned: 0, ended: 0 } });
    // A day before the end: one warning each, never repeated.
    const warnAt = new Date(at.getTime() + 3 * DAY);
    const w = await c.sweep(warnAt);
    expect([w.checks.warned, w.builds.warned]).toEqual([1, olds.length + 1]);
    expect(new Set(c.woken.map((x) => x.ticketId))).toEqual(new Set([...olds.map((b) => b.id), newBuild.id, k.id]));
    expect(c.woken.every((x) => x.reason === "event check ending")).toBe(true);
    expect(await c.sweep(warnAt)).toMatchObject({ checks: { warned: 0, closed: 0 }, builds: { warned: 0, ended: 0 } });
    // Past the end: every one is "not observed", not a fail, and closes.
    const end = await c.sweep(new Date(at.getTime() + 4 * DAY + 60_000));
    expect(end.checks.closed).toBe(1);
    expect(end.builds.ended).toBe(olds.length + 1);
    for (const b of olds) {
      const r = await c.row(b.id);
      expect([r.systemState, r.outcome]).toEqual(["done", "completed"]);
      expect(r.stateNote).toContain(`2 pass: ${OLD_WATCH_NOT_OBSERVED}`);
    }
    expect((await c.row(newBuild.id)).stateNote).toContain("2 pass: not observed in 7 days and covered by the merged tests");
    expect((await c.row(k.id)).stateNote).toBe("1 pass: not observed in 7 days; covered by the merged tests");
    expect((await c.row(checked.id)).systemState).toBe("done");
    // (durBuild itself closed on the first pass: its only watch is on its check, BOS-2934.)
    for (const id of [dur.id, durCheck.id]) expect((await c.row(id)).systemState).toBe("watching");
    // A re-run finds nothing left to do.
    const again = await c.sweep(new Date(at.getTime() + 6 * DAY));
    expect(again).toMatchObject({ checks: { warned: 0, closed: 0 }, builds: { warned: 0, ended: 0, closed: 0 } });
  });

  it("a criterion past its 7 days that was never warned gets a day's notice; a warning from before BOS-2962 still counts for what it covered", async () => {
    const c = await setup();
    const at = new Date("2026-12-01T12:00:00Z");
    const fresh = new Date(EVENT_CHECK_END_FROM.getTime() + HOUR);
    // New, live 10 days: its 7 days are over, but nothing told the assignee, so it is not closed on this pass.
    const late = await c.build({ criteria: [BEFORE, crit(UNMATCHED[2]!)], at, liveDaysAgo: 10, createdAt: fresh });
    // Old, already given its end and warned by BOS-2934 for the event criterion (a warning naming no criteria), the end
    // now past: the plain criterion is new to the rule, so the ticket gets a day's notice naming it, and both close after.
    const mixed = await c.build({ criteria: [BEFORE, EVENT, PLAIN], at, liveDaysAgo: 10, watchUntil: new Date(at.getTime() - HOUR) });
    await c.db.insert(activity).values([
      { companyId: c.co.company.id, ticketId: mixed.id, kind: "after_merge_check", summary: "end", detail: { key: `watch-backfilled:${mixed.id}` } },
      { companyId: c.co.company.id, ticketId: mixed.id, kind: "after_merge_check", summary: "warned", detail: { key: `event-check-warned:${mixed.id}` } },
    ]);
    const first = await c.sweep(at);
    expect(first.builds).toEqual({ warned: 2, ended: 0, closed: 0 });
    expect(c.woken.map((x) => x.ticketId).sort()).toEqual([late.id, mixed.id].sort());
    for (const id of [late.id, mixed.id]) expect((await c.row(id)).watchUntil?.toISOString()).toBe(new Date(at.getTime() + DAY).toISOString());
    const l = await c.row(late.id);
    expect(readVerdicts(l.acceptanceCriteria as never, l.stateNote)[1]!.verdict).toBeNull();
    // No second warning, and nothing closes before the day is up.
    expect((await c.sweep(new Date(at.getTime() + 12 * HOUR))).builds).toEqual({ warned: 0, ended: 0, closed: 0 });
    const done = await c.sweep(new Date(at.getTime() + DAY + 60_000));
    expect(done.builds).toEqual({ warned: 0, ended: 2, closed: 2 });
    const m = await c.row(mixed.id);
    expect(readVerdicts(m.acceptanceCriteria as never, m.stateNote).map((x) => x.verdict)).toEqual(["pass", "pass", "pass"]);
  });
});

describe("BOS-2934: one watch, one entry", () => {
  it("a build whose only open criterion is on its check ticket counts once: as waiting for go-live, then the build closes at go-live and the check counts as watching", async () => {
    const c = await setup();
    const at = new Date();
    const b = await c.build({ criteria: [BEFORE, PLAIN], at, liveDaysAgo: null, createdAt: at });
    const k = await c.check(b.id, 2, PLAIN.text, { createdAt: at });
    // Held update: one entry, and it is a go-live wait, not a watch.
    expect(await watchCounts(c.db, c.co.company.id)).toEqual({ goLive: 1, watching: 0 });
    expect([watchGroup(await c.card(b.id)), watchGroup(await c.card(k.id))]).toEqual(["go-live", null]);
    expect((await c.card(k.id)).goLiveWaiting).toBe(true);
    expect((await c.sweep(at)).builds.closed).toBe(0);
    // Live: the next pass closes the build, and the check is the one entry, watching.
    await c.db.update(tickets).set({ goLiveWait: null, liveAt: at }).where(eq(tickets.id, b.id));
    const r = await c.sweep(at);
    expect(r.builds.closed).toBe(1);
    expect((await c.row(b.id)).systemState).toBe("done");
    expect((await c.row(k.id)).systemState).toBe("watching");
    expect(await watchCounts(c.db, c.co.company.id)).toEqual({ goLive: 0, watching: 1 });
    expect(watchGroup(await c.card(k.id))).toBe("watching");
    // The check still reports on the closed build.
    await c.db.update(tickets).set({ stateNote: "1 pass: the board showed it" }).where(eq(tickets.id, k.id));
    await c.work.updateTicket(k.id, { state: "done", outcome: "completed", overLimit: true });
    expect((await c.row(b.id)).stateNote).toMatch(/reported: 2 pass/);
    expect(await watchCounts(c.db, c.co.company.id)).toEqual({ goLive: 0, watching: 0 });
  });

  it("a build with a failed live check or another unreported criterion is not closed by the sweep", async () => {
    const c = await setup();
    const at = new Date();
    const failed = await c.build({ criteria: [BEFORE, PLAIN, EVENT], at, liveDaysAgo: 0, createdAt: at, note: "1 pass. 2 fail: the old wording showed" });
    await c.check(failed.id, 3, EVENT.text, { createdAt: at });
    const open = await c.build({ criteria: [BEFORE, PLAIN, EVENT], at, liveDaysAgo: 0, createdAt: at });
    await c.check(open.id, 3, EVENT.text, { createdAt: at });
    expect((await c.sweep(at)).builds.closed).toBe(0);
    expect((await c.row(failed.id)).systemState).toBe("in_progress");
    expect((await c.row(open.id)).systemState).toBe("watching");
    // Each build and its check: two watches shown, but each counted once (the check with its build).
    expect(await watchCounts(c.db, c.co.company.id)).toEqual({ goLive: 0, watching: 2 });
    // BOS-3119: the Board's own Merged-lane counts agree with its Watching count, from the cards it shows.
    // (The board here sends every open ticket, In progress ones included, so filter to the lane as the Board does.)
    const cards = (await c.work.board(c.project.id)).columns.flatMap((col) => col.tickets);
    expect(mergedLaneCounts(cards, (t) => t.systemState === "watching")).toEqual({ goLive: 0, watching: 2 });
  });

  it("BOS-3119: a split-out check ticket's card names the watch end it shares with its build", async () => {
    const c = await setup();
    const at = new Date("2026-12-01T12:00:00Z");
    const b = await c.build({ criteria: [BEFORE, PLAIN], at, liveDaysAgo: 0 });
    const k = await c.check(b.id, 2, PLAIN.text, { createdAt: at });
    const card = await c.card(k.id);
    // BOS-4626: an event watch ends 7 days after go-live on the Board too, not the old 14-day default.
    const expected = new Date(at.getTime() + 7 * DAY).toISOString();
    expect(card.watchEndsAt).toBe(expected);
    expect((await c.card(b.id)).watchEndsAt).toBe(expected);
    // Not a check ticket and not merged: no watch date.
    const plain = await c.work.createTicket(c.project.id, { title: "Plain work", state: "ready", createdByAgentId: null, assigneeAgentId: c.dev.id });
    expect((await c.card(plain.id)).watchEndsAt).toBeNull();
  });
});

describe("BOS-2934: a check ticket always has an assignee", () => {
  it("the split takes the build's assignee when none is named, and a check left with nobody takes it from the sweep", async () => {
    const c = await setup();
    const at = new Date();
    const watch = { text: "Over 3 days live, no new stuck alerts appear", after: "merge" as const };
    // Named nobody: the build's own assignee (BOS-4460: check opens once the build merges).
    const built = await c.work.createTicket(c.project.id, { title: "Build with a watch", state: "backlog", createdByAgentId: null, acceptanceCriteria: [BEFORE, watch], assigneeAgentId: c.dev.id });
    await c.db.update(tickets).set({ mergeCommit: "a".repeat(40), mergedAt: at }).where(eq(tickets.id, built.id));
    const [made] = await openLongWatchChecks(c.db, c.work, built.id, { byAgentId: null, assigneeAgentId: null });
    expect((await c.row(made!.id)).assigneeAgentId).toBe(c.dev.id);
    // Built unassigned, assigned later: the sweep gives the check the build's assignee; a live build wakes them.
    const later = await c.build({ criteria: [BEFORE, watch], at, liveDaysAgo: 0, createdAt: at, assignee: null });
    const orphan = await c.check(later.id, 2, watch.text, { createdAt: at, assignee: null });
    expect((await c.sweep(at)).assigned).toBe(0);
    await c.db.update(tickets).set({ assigneeAgentId: c.dev.id }).where(eq(tickets.id, later.id));
    expect((await c.sweep(at)).assigned).toBe(1);
    expect((await c.row(orphan.id)).assigneeAgentId).toBe(c.dev.id);
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: "check ticket assigned", ticketId: orphan.id }]);
    expect(wakeClass("check ticket assigned")).toBe("waiting");
    expect((await c.sweep(at)).assigned).toBe(0);
    expect(await c.db.select().from(wakes).where(eq(wakes.ticketId, orphan.id))).toEqual([]);
  });
});
