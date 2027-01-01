// BOS-4925: a milestone keeps its history (the day its date was set, its first target date, every later date change
// with old/new date, who, when and reason, and the day it was marked done) and the scope it had when its date was set
// (tickets and points, with joins and leaves recorded). Roadmap and roadmap list show these; existing milestones are
// backfilled once from the milestone review log and ticket creation times, marked estimated.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { activity, decisions, features, milestoneHistory, milestoneMembers, milestoneScopes, milestones, objectives, projects, settings, tickets, wikiPages } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { milestoneDateService } from "../src/services/milestone-date.js";
import { record } from "../src/services/activity.js";
import { backfillMilestoneHistory, parseMilestoneReviewEntries, planMilestoneDateHistory, syncMilestoneMembership, targetDateFromReviewEntry } from "../src/services/milestone-history.js";
import { makeApp, signIn, type TestApp } from "./helpers.js";
import { daysFromToday } from "./helpers/today.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const at = (days: number, hour = 9) => new Date(`${daysFromToday(days)}T${String(hour).padStart(2, "0")}:00:00Z`);
const reviewHeading = (d: Date) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${d.getUTCHours()}:00 UTC`;
const dayMonth = (iso: string) => {
  const d = new Date(`${iso}T00:00:00Z`);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
};

let t: TestApp | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

async function setup() {
  t = await makeApp();
  const { cookie } = await signIn(t);
  const req = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) => t!.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const objective = (await req("POST", `/api/companies/${company.id}/objectives`, { title: "Ship it", priority: 1 })).json() as { id: string };
  const ticket = async (title: string, fields: Record<string, unknown> = {}) => (await req("POST", `/api/projects/${project.id}/tickets`, { title, ...fields })).json() as { id: string };
  const milestone = async (title: string, targetDate?: string) => (await req("POST", `/api/objectives/${objective.id}/milestones`, { title, ...(targetDate ? { targetDate } : {}) })).json() as { id: string; targetDate: string | null };
  const history = async (milestoneId: string) => t!.db.select().from(milestoneHistory).where(eq(milestoneHistory.milestoneId, milestoneId)).orderBy(milestoneHistory.at);
  const scopes = async (milestoneId: string) => t!.db.select().from(milestoneScopes).where(eq(milestoneScopes.milestoneId, milestoneId)).orderBy(milestoneScopes.at);
  return { ...t!, req, company, project, objective, ticket, milestone, history, scopes };
}

describe("milestone history and scope (BOS-4925)", () => {
  it("recording initial membership does not count as a handover from Backlog", async () => {
    const c = await setup();
    const m = await c.milestone("Launch", daysFromToday(20));
    const ticket = await c.ticket("Await handover", { state: "backlog", milestoneId: m.id });
    const [row] = await c.db.select().from(tickets).where(eq(tickets.id, ticket.id));
    expect(row!.systemState).toBe("backlog");
    expect(row!.lastActivityAt).toEqual(row!.createdAt);
  });

  it("records the day its date was set, its first target date and scope, then every date change with old/new date, who, when and reason", async () => {
    const c = await setup();
    const firstDate = daysFromToday(20);
    const movedDate = daysFromToday(40);
    const today = daysFromToday(1);
    const m = await c.milestone("Launch", firstDate);
    const first = await c.history(m.id);
    const set = first.find((e) => e.kind === "date_set")!;
    expect(set).toMatchObject({ newDate: firstDate, oldDate: null, actorKind: "owner", estimated: false });
    expect((await c.scopes(m.id))[0]).toMatchObject({ kind: "date_set", ticketCount: 0, totalPoints: 0, estimated: false });

    // A ticket joins after the date was set, so it shows as added since.
    const ticket = await c.ticket("Build the thing", { milestoneId: m.id, size: 3 });
    expect((await c.history(m.id)).some((e) => e.kind === "joined" && e.ticketId === ticket.id && !e.estimated)).toBe(true);
    const road = (await c.req("GET", `/api/roadmap?today=${today}`)).json() as Array<{ objectives: Array<{ milestones: Array<Record<string, unknown>> }> }>;
    const row = road[0]!.objectives[0]!.milestones.find((x) => x.id === m.id)!;
    expect(row.history).toMatchObject({
      dateSetAt: set.at.toISOString(),
      firstTargetDate: firstDate,
      dateSetEstimated: false,
      scope: { kind: "date_set", ticketCount: 0, points: 0, estimated: false },
      addedSince: { count: 1, points: 3, tickets: [{ id: ticket.id, ref: expect.stringMatching(/^[A-Z]+-\d+$/), title: "Build the thing", points: 3 }] },
    });

    // The owner moves the date: old, new, who, when and why are recorded, and the scope is re-taken that day.
    const res = await c.req("PATCH", `/api/milestones/${m.id}`, { targetDate: movedDate, reason: "Waiting on a real install" });
    expect(res.statusCode).toBe(200);
    const after = await c.history(m.id);
    const change = after.filter((e) => e.kind === "date_change").at(-1)!;
    expect(change).toMatchObject({ oldDate: firstDate, newDate: movedDate, actorKind: "owner", reason: "Waiting on a real install", estimated: false });
    const scopes = await c.scopes(m.id);
    expect(scopes.at(-1)).toMatchObject({ kind: "date_change", ticketCount: 1, totalPoints: 3, estimated: false });
    const road2 = (await c.req("GET", `/api/roadmap?today=${today}`)).json() as Array<{ objectives: Array<{ milestones: Array<{ id: string; history: { dateChanges: Array<Record<string, unknown>>; scope: { kind: string }; addedSince: { count: number; points: number } } }> }> }>;
    const row2 = road2[0]!.objectives[0]!.milestones.find((x) => x.id === m.id)!;
    expect(row2.history.dateChanges.at(-1)).toMatchObject({ oldDate: firstDate, newDate: movedDate, who: "the owner", reason: "Waiting on a real install", estimated: false });
    expect(row2.history.scope).toMatchObject({ kind: "date_change" });
    expect(row2.history.addedSince).toMatchObject({ count: 0, points: 0 });
  });

  it("an approved date proposal records the owner and the proposal's reason", async () => {
    const c = await setup();
    const oldDate = daysFromToday(30);
    const newDate = daysFromToday(60);
    const m = await c.milestone("Launch", oldDate);
    // The milestone is created on the real clock, so the approval is dated a minute after it, never in the past.
    const approvedAt = new Date(Date.now() + 60_000);
    const svc = milestoneDateService(c.db, { wake: async () => undefined, now: () => approvedAt });
    const ctx = { type: "milestone_date" as const, milestoneId: m.id, targetDate: newDate, oldTargetDate: oldDate, milestoneTitle: "Launch", reason: "Needs a real install" };
    const result = await svc.answered(ctx, c.company.id, "Approve", { raisedByAgentId: null, question: "Move it?" });
    expect(result.applied).toBe(true);
    const change = (await c.history(m.id)).find((e) => e.kind === "date_change")!;
    expect(change).toMatchObject({ oldDate, newDate, actorKind: "owner", reason: "Needs a real install", estimated: false });
    expect(change.at.toISOString()).toBe(approvedAt.toISOString());
    const scopes = await c.scopes(m.id);
    expect(scopes.at(-1)).toMatchObject({ kind: "date_change", estimated: false });
  });

  it("records each ticket joining or leaving a milestone, directly or through its feature, and the day it is marked done", async () => {
    const c = await setup();
    const m = await c.milestone("Launch", daysFromToday(20));
    const m2 = await c.milestone("Later", daysFromToday(40));
    // Through a feature: creating the feature in the milestone after the ticket exists would not move the ticket until
    // the ticket gets the feature, so put the ticket in the feature.
    const feature = (await c.req("POST", `/api/companies/${c.company.id}/features`, { title: "Search", milestoneId: m.id })).json() as { id: string };
    const ticket = await c.ticket("Search box", { featureId: feature.id, state: "in_progress" });
    const joined = (await c.history(m.id)).filter((e) => e.kind === "joined" && e.ticketId === ticket.id);
    expect(joined).toHaveLength(1);
    expect(joined[0]).toMatchObject({ estimated: false, actorKind: "owner" });

    // Moving the feature to another milestone moves its ticket: left then joined.
    await c.req("PATCH", `/api/features/${feature.id}`, { milestoneId: m2.id });
    const events = await c.history(m.id);
    expect(events.some((e) => e.kind === "left" && e.ticketId === ticket.id && !e.estimated)).toBe(true);
    expect((await c.history(m2.id)).some((e) => e.kind === "joined" && e.ticketId === ticket.id && !e.estimated)).toBe(true);

    // The last ticket finishes: the day it was marked done is recorded.
    const moved = await c.req("POST", `/api/tickets/${ticket.id}/state`, { state: "done" });
    expect(moved.statusCode).toBe(200);
    const doneEvents = (await c.history(m2.id)).filter((e) => e.kind === "done");
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]).toMatchObject({ estimated: false, actorKind: "system" });
  });

  it("rolls back a ticket and membership together if the join event fails, then retries once", async () => {
    const c = await setup();
    const m = await c.milestone("Launch");
    const ticket = await c.ticket("Existing");
    await c.db.execute(sql.raw("alter table milestone_history add constraint reject_join check (kind <> 'joined')"));
    const join = () => c.req("PATCH", `/api/tickets/${ticket.id}`, { milestoneId: m.id });
    try {
      expect((await join()).statusCode).toBeGreaterThanOrEqual(400);
      expect((await c.db.select().from(tickets).where(eq(tickets.id, ticket.id)))[0]!.milestoneId).toBeNull();
      expect(await c.db.select().from(milestoneMembers)).toHaveLength(0);
      await expect(c.work.createTicket(c.project.id, { title: "Rejected", milestoneId: m.id })).rejects.toThrow();
      expect(await c.db.select().from(tickets).where(eq(tickets.title, "Rejected"))).toHaveLength(0);
    } finally {
      await c.db.execute(sql.raw("alter table milestone_history drop constraint reject_join"));
    }
    expect((await join()).statusCode).toBe(200);
    expect((await c.history(m.id)).filter((e) => e.kind === "joined")).toHaveLength(1);
  });

  it("rolls back feature moves, deletion and completion when their history cannot be saved", async () => {
    const c = await setup();
    const m = await c.milestone("Launch");
    const feature = (await c.req("POST", `/api/companies/${c.company.id}/features`, { title: "Search", milestoneId: m.id })).json();
    const ticket = await c.ticket("Search box", { featureId: feature.id, state: "in_progress" });
    await c.db.execute(sql.raw("alter table milestone_history add constraint reject_change check (kind not in ('left', 'done'))"));
    try {
      await expect(c.feedback.updateFeature(feature.id, { milestoneId: null })).rejects.toThrow();
      await expect(c.feedback.removeFeature(feature.id)).rejects.toThrow();
      expect((await c.db.select().from(features).where(eq(features.id, feature.id)))[0]?.milestoneId).toBe(m.id);
      expect((await c.req("POST", `/api/tickets/${ticket.id}/state`, { state: "done" })).statusCode).toBeGreaterThanOrEqual(400);
      expect((await c.db.select().from(tickets).where(eq(tickets.id, ticket.id)))[0]?.systemState).toBe("in_progress");
      expect(await c.db.select().from(milestoneMembers)).toHaveLength(1);
    } finally {
      await c.db.execute(sql.raw("alter table milestone_history drop constraint reject_change"));
    }
  });

  it("overlapping membership refreshes emit each join and leave once", async () => {
    const c = await setup();
    const m = await c.milestone("Launch");
    const ticket = await c.ticket("Existing");
    const sync = () => syncMilestoneMembership(c.db, [m.id], new Date());
    for (const milestoneId of [m.id, null]) {
      await c.db.update(tickets).set({ milestoneId }).where(eq(tickets.id, ticket.id));
      await Promise.all([sync(), sync()]);
    }
    expect((await c.history(m.id)).map((e) => e.kind)).toEqual(["created", "joined", "left"]);
  });

  it("records a direct ticket join and leave", async () => {
    const c = await setup();
    const m = await c.milestone("Launch", daysFromToday(20));
    const m2 = await c.milestone("Later", daysFromToday(40));
    const ticket = await c.ticket("Direct", { milestoneId: m.id });
    expect((await c.history(m.id)).some((e) => e.kind === "joined" && e.ticketId === ticket.id)).toBe(true);
    await c.req("PATCH", `/api/tickets/${ticket.id}`, { milestoneId: m2.id });
    expect((await c.history(m.id)).some((e) => e.kind === "left" && e.ticketId === ticket.id)).toBe(true);
    expect((await c.history(m2.id)).some((e) => e.kind === "joined" && e.ticketId === ticket.id)).toBe(true);
  });
  it("records a reopening and a second done time at the removal that made it done again, apart from when its last ticket finished", async () => {
    const c = await setup();
    const m = await c.milestone("Launch", daysFromToday(20));
    const oldFinished = at(-5, 10);
    const first = await c.ticket("Done earlier", { state: "done" });
    await c.db.update(tickets).set({ stateChangedAt: oldFinished }).where(eq(tickets.id, first.id));
    // Adding the done ticket to the milestone records it done, with the last finish time distinct from the transition time.
    const beforeFirst = new Date();
    expect((await c.req("PATCH", `/api/tickets/${first.id}`, { milestoneId: m.id })).statusCode).toBe(200);
    const firstDone = (await c.history(m.id)).filter((e) => e.kind === "done");
    expect(firstDone).toHaveLength(1);
    expect(firstDone[0]!.at.getTime()).toBeGreaterThanOrEqual(beforeFirst.getTime());
    expect(firstDone[0]!.lastFinishedAt?.toISOString()).toBe(oldFinished.toISOString());

    // A new open ticket reopens it; taking that open ticket out makes it done again at the removal time.
    const second = await c.ticket("Open later", { milestoneId: m.id, state: "in_progress" });
    expect((await c.history(m.id)).some((e) => e.kind === "reopened" && !e.estimated)).toBe(true);
    const beforeRemove = new Date();
    expect((await c.req("PATCH", `/api/tickets/${second.id}`, { milestoneId: null })).statusCode).toBe(200);
    const doneEvents = (await c.history(m.id)).filter((e) => e.kind === "done");
    expect(doneEvents).toHaveLength(2);
    expect(doneEvents[1]!.at.getTime()).toBeGreaterThanOrEqual(beforeRemove.getTime());
    expect(doneEvents[1]!.at.getTime()).toBeGreaterThan(oldFinished.getTime());
    expect(doneEvents[1]!.lastFinishedAt?.toISOString()).toBe(oldFinished.toISOString());
    const road = (await c.req("GET", `/api/roadmap?today=${daysFromToday(1)}`)).json() as Array<{ objectives: Array<{ milestones: Array<{ id: string; history: { doneAt: string; lastFinishedAt: string } }> }> }>;
    const row = road[0]!.objectives[0]!.milestones.find((x) => x.id === m.id)!;
    expect(row.history.doneAt).toBe(doneEvents[1]!.at.toISOString());
    expect(row.history.lastFinishedAt).toBe(oldFinished.toISOString());
  });

  it("deleting a milestone reconciles a fallback milestone's membership and completion at the deletion time", async () => {
    const c = await setup();
    const a = await c.milestone("Direct", daysFromToday(20));
    const b = await c.milestone("Fallback", daysFromToday(40));
    const feature = (await c.req("POST", `/api/companies/${c.company.id}/features`, { title: "Search", milestoneId: b.id })).json() as { id: string };
    const finishedAt = at(-5, 9);
    const [ticket] = await c.db
      .insert(tickets)
      .values({ companyId: c.company.id, projectId: c.project.id, number: 1, title: "Pinned over feature", milestoneId: a.id, featureId: feature.id, size: 3, systemState: "done", outcome: "completed", createdAt: at(-8, 9), stateChangedAt: finishedAt } as never)
      .returning();
    expect((await c.history(b.id)).some((e) => e.kind === "joined" && e.ticketId === ticket!.id)).toBe(false);

    const beforeDelete = new Date();
    expect((await c.req("DELETE", `/api/milestones/${a.id}`)).statusCode).toBe(204);
    const joined = (await c.history(b.id)).filter((e) => e.kind === "joined" && e.ticketId === ticket!.id);
    expect(joined).toHaveLength(1);
    expect(joined[0]).toMatchObject({ estimated: false, actorKind: "owner" });
    expect(joined[0]!.at.getTime()).toBeGreaterThanOrEqual(beforeDelete.getTime());
    const done = (await c.history(b.id)).find((e) => e.kind === "done");
    expect(done).toBeTruthy();
    expect(done!.at.getTime()).toBeGreaterThanOrEqual(beforeDelete.getTime());
    expect(done!.lastFinishedAt?.toISOString()).toBe(finishedAt.toISOString());
  });

  it("a date change rolls back with its history on a failed scope write, and the same date can be retried", async () => {
    const c = await setup();
    const oldDate = daysFromToday(30);
    const newDate = daysFromToday(60);
    const m = await c.milestone("Launch", oldDate);
    await c.db.execute(sql.raw(`create function refuse_ms_scope() returns trigger language plpgsql as $$ begin if new.kind = 'date_change' and new.milestone_id = '${m.id}' then raise exception 'scope write failed'; end if; return new; end $$`));
    await c.db.execute(sql.raw("create trigger refuse_ms_scope before insert on milestone_scopes for each row execute function refuse_ms_scope()"));
    const failed = await c.req("PATCH", `/api/milestones/${m.id}`, { targetDate: newDate, reason: "Waiting" });
    expect(failed.statusCode).toBeGreaterThanOrEqual(400);
    const [still] = await c.db.select().from(milestones).where(eq(milestones.id, m.id));
    expect(still!.targetDate).toBe(oldDate);
    expect((await c.history(m.id)).some((e) => e.kind === "date_change")).toBe(false);
    expect(await c.scopes(m.id)).toHaveLength(1);
    await c.db.execute(sql.raw("drop trigger refuse_ms_scope on milestone_scopes"));
    await c.db.execute(sql.raw("drop function refuse_ms_scope()"));

    expect((await c.req("PATCH", `/api/milestones/${m.id}`, { targetDate: newDate, reason: "Waiting" })).statusCode).toBe(200);
    const [moved] = await c.db.select().from(milestones).where(eq(milestones.id, m.id));
    expect(moved!.targetDate).toBe(newDate);
    expect((await c.history(m.id)).filter((e) => e.kind === "date_change")).toMatchObject([{ oldDate, newDate, reason: "Waiting" }]);
    expect(await c.scopes(m.id)).toHaveLength(2);
  });

  it("creating a dated milestone rolls back when its date history fails, and a retry records the milestone", async () => {
    const c = await setup();
    const targetDate = daysFromToday(30);
    await c.db.execute(sql.raw(`create function refuse_created_scope() returns trigger language plpgsql as $$ begin if new.kind = 'date_set' and (select title from milestones where id = new.milestone_id) = 'Rollback launch' then raise exception 'scope write failed'; end if; return new; end $$`));
    await c.db.execute(sql.raw("create trigger refuse_created_scope before insert on milestone_scopes for each row execute function refuse_created_scope()"));
    const failed = await c.req("POST", `/api/objectives/${c.objective.id}/milestones`, { title: "Rollback launch", targetDate });
    expect(failed.statusCode).toBeGreaterThanOrEqual(400);
    expect((await c.db.select().from(milestones).where(eq(milestones.title, "Rollback launch"))).length).toBe(0);
    await c.db.execute(sql.raw("drop trigger refuse_created_scope on milestone_scopes"));
    await c.db.execute(sql.raw("drop function refuse_created_scope()"));

    const ok = await c.req("POST", `/api/objectives/${c.objective.id}/milestones`, { title: "Rollback launch", targetDate });
    expect(ok.statusCode).toBe(201);
    const created = (ok.json() as { id: string });
    expect((await c.history(created.id)).some((e) => e.kind === "date_set" && e.newDate === targetDate)).toBe(true);
    expect(await c.scopes(created.id)).toHaveLength(1);
  });

  it("an approved date proposal rolls back with its history on a failed scope write, and can be retried", async () => {
    const c = await setup();
    const oldDate = daysFromToday(30);
    const newDate = daysFromToday(60);
    const m = await c.milestone("Launch", oldDate);
    const approvedAt = new Date(Date.now() + 60_000);
    const svc = milestoneDateService(c.db, { wake: async () => undefined, now: () => approvedAt });
    const ctx = { type: "milestone_date" as const, milestoneId: m.id, targetDate: newDate, oldTargetDate: oldDate, milestoneTitle: "Launch", reason: "Needs a real install" };
    await c.db.execute(sql.raw(`create function refuse_approval_scope() returns trigger language plpgsql as $$ begin if new.kind = 'date_change' and new.milestone_id = '${m.id}' then raise exception 'scope write failed'; end if; return new; end $$`));
    await c.db.execute(sql.raw("create trigger refuse_approval_scope before insert on milestone_scopes for each row execute function refuse_approval_scope()"));
    await expect(svc.answered(ctx, c.company.id, "Approve", { raisedByAgentId: null, question: "Move it?" })).rejects.toThrow();
    const [still] = await c.db.select().from(milestones).where(eq(milestones.id, m.id));
    expect(still!.targetDate).toBe(oldDate);
    expect((await c.history(m.id)).some((e) => e.kind === "date_change")).toBe(false);
    await c.db.execute(sql.raw("drop trigger refuse_approval_scope on milestone_scopes"));
    await c.db.execute(sql.raw("drop function refuse_approval_scope()"));

    const retried = await svc.answered(ctx, c.company.id, "Approve", { raisedByAgentId: null, question: "Move it?" });
    expect(retried.applied).toBe(true);
    const [moved] = await c.db.select().from(milestones).where(eq(milestones.id, m.id));
    expect(moved!.targetDate).toBe(newDate);
    expect((await c.history(m.id)).filter((e) => e.kind === "date_change")).toMatchObject([{ oldDate, newDate, reason: "Needs a real install" }]);
  });

  it("overlapping date edits record the real old date each time and keep both scope snapshots", async () => {
    const c = await setup();
    const a = daysFromToday(20);
    const b = daysFromToday(40);
    const d = daysFromToday(60);
    const m = await c.milestone("Launch", a);
    await c.ticket("Work", { milestoneId: m.id, size: 3 });
    // Start both saves before awaiting either. PGlite queues transactions in call order.
    await Promise.all([
      c.planning.updateMilestone(m.id, { targetDate: b }, { reason: "first move" }),
      c.planning.updateMilestone(m.id, { targetDate: d }, { reason: "second move" }),
    ]);
    expect((await c.history(m.id)).filter((e) => e.kind === "date_change")).toMatchObject([
      { oldDate: a, newDate: b, reason: "first move", actorKind: "owner", estimated: false },
      { oldDate: b, newDate: d, reason: "second move", actorKind: "owner", estimated: false },
    ]);
    expect(await c.scopes(m.id)).toMatchObject([
      { kind: "date_set", ticketCount: 0, totalPoints: 0 },
      { kind: "date_change", ticketCount: 1, totalPoints: 3 },
      { kind: "date_change", ticketCount: 1, totalPoints: 3 },
    ]);
  });

  it("a stale save back to the earlier date records the change rather than erasing it", async () => {
    const c = await setup();
    const a = daysFromToday(20);
    const b = daysFromToday(40);
    const m = await c.milestone("Launch", a);
    // Start both saves before awaiting either. PGlite queues transactions in call order.
    await Promise.all([
      c.planning.updateMilestone(m.id, { targetDate: b }, { reason: "moved on another screen" }),
      c.planning.updateMilestone(m.id, { targetDate: a }, { reason: "old screen" }),
    ]);
    const [nowRow] = await c.db.select().from(milestones).where(eq(milestones.id, m.id));
    expect(nowRow!.targetDate).toBe(a);
    expect((await c.history(m.id)).filter((e) => e.kind === "date_change")).toMatchObject([
      { oldDate: a, newDate: b, reason: "moved on another screen" },
      { oldDate: b, newDate: a, reason: "old screen" },
    ]);
  });
});

describe("existing milestone history backfill (BOS-4925)", () => {
  it("starts an imported milestone with direct and inherited tickets even after startup recovery", async () => {
    const c = await setup();
    await backfillMilestoneHistory(c.db);
    const targetDate = daysFromToday(15);
    const m = await c.milestone("Launch", targetDate);
    const feature = (await c.req("POST", `/api/companies/${c.company.id}/features`, { title: "Search", milestoneId: m.id })).json();
    await c.ticket("Direct", { milestoneId: m.id });
    await c.ticket("Inherited", { featureId: feature.id });
    const zip = (await c.req("GET", `/api/companies/${c.company.id}/export?tickets=all`)).rawPayload.toString("base64");
    const copy = await c.req("POST", "/api/companies/import", { zip, name: "Copy" });
    expect(copy.statusCode).toBe(201);
    const companyId = copy.json().companyId;
    const [project] = await c.db.select().from(projects).where(eq(projects.companyId, companyId));
    const [ms] = await c.db.select({ id: milestones.id }).from(milestones).innerJoin(objectives, eq(objectives.id, milestones.objectiveId)).where(eq(objectives.companyId, companyId));
    const id = ms!.id;
    expect(await c.scopes(id)).toMatchObject([{ estimated: true, ticketCount: 2 }]);
    const added = (await c.req("POST", `/api/projects/${project!.id}/tickets`, { title: "Later", milestoneId: id, size: 3 })).json();
    const read = async () => {
      const road = (await c.req("GET", `/api/roadmap?today=${daysFromToday(1)}`)).json() as Array<{ objectives: Array<{ milestones: Array<{ id: string; history: unknown }> }> }>;
      return road.flatMap(r => r.objectives).flatMap(o => o.milestones).find(x => x.id === id)?.history;
    };
    const history = await read();
    expect(history).toMatchObject({ firstTargetDate: targetDate, dateSetEstimated: true, addedSince: { count: 1, points: 3, tickets: [{ id: added.id }] } });
    expect((await backfillMilestoneHistory(c.db)).applied).toBe(false);
    expect(await read()).toEqual(history);
    const joins = (await c.history(id)).filter(e => e.kind === "joined");
    expect(joins.filter(e => e.estimated)).toHaveLength(2);
    expect(joins.filter(e => !e.estimated)).toMatchObject([{ ticketId: added.id }]);
  });

  it("distinguishes weeks sharing a title even when the review drops the colon", () => {
    const title = "Coherence and Efficiency: week 2";
    const date = at(-1);
    const first = daysFromToday(-11, date);
    const second = daysFromToday(-4, date);
    const text = `| Coherence and Efficiency: week 1 | ${dayMonth(first)} (late) | ${dayMonth(daysFromToday(1, date))} |
| Coherence and Efficiency: week 2 | ${dayMonth(second)} (late) | ${dayMonth(daysFromToday(8, date))} |`;
    expect(targetDateFromReviewEntry({ text, at: date }, title)).toBe(second);
    expect(targetDateFromReviewEntry({ text: text.replaceAll(":", ""), at: date }, title)).toBe(second);
    expect(targetDateFromReviewEntry({ text: text.split("\n")[0]!, at: date }, title)).toBeNull();
  });

  it("reads an unambiguous short table title without treating forecasts or other rows as targets", () => {
    const title = "Launch readiness: installer";
    const entry = { at: at(-4), text: `| Other | ${daysFromToday(3)} | Launch readiness: installer |
| Launch readiness | ${daysFromToday(5)} | ${daysFromToday(6)} |` };
    expect(targetDateFromReviewEntry(entry, title)).toBeNull();
    expect(targetDateFromReviewEntry(entry, title, true)).toBe(daysFromToday(5));
    expect(targetDateFromReviewEntry({ ...entry, text: `| Launch readiness | unknown | ${dayMonth(daysFromToday(6))} |` }, title, true)).toBeNull();
  });

  it("only accepts a unique short subject immediately labelling a target", () => {
    const title = "Launch readiness: installer";
    const target = dayMonth(daysFromToday(5));
    const read = (text: string, unique = true) => targetDateFromReviewEntry({ text, at: at(-4) }, title, unique);
    expect(read(`- **Launch readiness (${target})**`, false)).toBeNull();
    expect(read(`See Launch readiness (${target})`)).toBeNull();
    expect(read(`Launch readiness forecast (${target})`)).toBeNull();
    expect(read(`Launch readiness (${target} forecast)`)).toBeNull();
    expect(read(`Launch readiness moved to ${target}`)).toBeNull();
    expect(read(`| **New:** Launch readiness | ${target} |`, false)).toBeNull();
    expect(read(`- New milestone "${title} extras", ${target}, Launch, Next.`)).toBeNull();
    expect(read(`- New milestone "${title}", forecast ${target}, Launch, Next.`)).toBeNull();
  });

  it("keeps a qualified successor's target out of the original milestone", async () => {
    const c = await setup();
    const title = "Launch readiness: installer";
    const [original, successor] = await c.db.insert(milestones).values([
      { objectiveId: c.objective.id, title, targetDate: daysFromToday(2) },
      { objectiveId: c.objective.id, title: "Launch readiness (moved from alpha): installer", targetDate: daysFromToday(9) },
    ]).returning();
    await c.db.insert(wikiPages).values({
      companyId: c.company.id, slug: "product/milestone-review-log", title: "Reviews",
      body: [
        `### Review 1: ${reviewHeading(at(-8))}`,
        `- **New: "${title}" (Alpha, Now, ${dayMonth(daysFromToday(2))}).**`,
        `### Review 2: ${reviewHeading(at(-5))}`,
        `| Launch readiness (moved from alpha) | ${daysFromToday(9)} |`,
        `### Review 3: ${reviewHeading(at(-2))}`,
        `| Launch readiness | ${daysFromToday(9)} |`,
      ].join("\n"),
    });
    expect((await backfillMilestoneHistory(c.db)).applied).toBe(true);
    expect(await c.history(original!.id)).toMatchObject([{ at: at(-8), newDate: daysFromToday(2), estimated: true }]);
    expect(await c.history(successor!.id)).toMatchObject([{ at: at(-5), newDate: daysFromToday(9), estimated: true }]);
  });

  it("keeps a confirmed move even if the first observation already shows its destination", () => {
    const move = { at: at(-2), oldDate: daysFromToday(5), newDate: daysFromToday(9), reason: "More work" };
    for (const earlier of [[], [{ at: at(-5), targetDate: daysFromToday(3) }]]) {
      const events = planMilestoneDateHistory([...earlier, { at: at(-3), targetDate: move.newDate }], [move]);
      expect(events.filter((e) => !e.estimated)).toMatchObject([{ ...move, kind: "date_change", actorKind: "owner" }]);
      expect(events.filter((e) => e.newDate === move.newDate)).toHaveLength(1);
    }
  });

  it("parses dated review headings, oldest first", () => {
    const first = at(-3, 21);
    const second = at(-1, 21);
    const body = ["# Milestone review log", "## Reviews", `### Review 2: ${reviewHeading(second)}`, "Launch is on track", `### Review 1: ${reviewHeading(first)}`, "Launch starts"].join("\n");
    const entries = parseMilestoneReviewEntries(body);
    expect(entries).toHaveLength(2);
    expect(entries[0]!.at.toISOString()).toBe(first.toISOString());
    expect(entries[0]!.text).toContain("Launch starts");
    expect(entries[1]!.at.toISOString()).toBe(second.toISOString());
  });

  it("fills an existing milestone once from the review log and ticket creation times, every figure marked estimated, and never repeats", async () => {
    const c = await setup();
    // An existing milestone with its date and two tickets, one created before and one after the first review entry.
    const targetDate = daysFromToday(30);
    const old = at(-10, 9);
    const newer = at(-2, 9);
    const oldFinished = at(-6, 9);
    const newFinished = at(-1, 9);
    const firstReview = at(-7, 21);
    const secondReview = at(-4, 21);
    const [ms] = await c.db.insert(milestones).values({ objectiveId: c.objective.id, title: "Existing launch", targetDate }).returning();
    const [t1] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 1, title: "Old ticket", milestoneId: ms!.id, size: 3, systemState: "done", outcome: "completed", createdAt: old, stateChangedAt: oldFinished } as never).returning();
    const [t2] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 2, title: "New ticket", milestoneId: ms!.id, size: 5, systemState: "done", outcome: "completed", createdAt: newer, stateChangedAt: newFinished } as never).returning();
    await c.db.insert(wikiPages).values({ companyId: c.company.id, slug: "product/milestone-review-log", title: "Milestone review log", body: ["# Milestone review log", `### Review 2: ${reviewHeading(secondReview)}`, "| Existing launch | ... |", `### Review 1: ${reviewHeading(firstReview)}`, "There were no milestones in use before this."].join("\n") });

    const first = await backfillMilestoneHistory(c.db);
    expect(first.applied).toBe(true);
    expect(first.milestones).toBe(1);

    const events = await c.history(ms!.id);
    const set = events.find((e) => e.kind === "date_set")!;
    expect(set).toMatchObject({ newDate: targetDate, estimated: true, actorKind: "system" });
    expect(set.at.toISOString()).toBe(secondReview.toISOString());
    // Scope at the date set: only the ticket created by that day, and marked estimated.
    const scope = (await c.scopes(ms!.id))[0]!;
    expect(scope).toMatchObject({ ticketCount: 1, totalPoints: 3, estimated: true });
    // Joins are estimated from ticket creation times, and the done day from its last finished ticket.
    expect(events.find((e) => e.kind === "joined" && e.ticketId === t1!.id)).toMatchObject({ estimated: true, at: old });
    expect(events.find((e) => e.kind === "joined" && e.ticketId === t2!.id)).toMatchObject({ estimated: true, at: newer });
    expect(events.find((e) => e.kind === "done")).toMatchObject({ estimated: true });
    expect(events.find((e) => e.kind === "done")!.at.toISOString()).toBe(newFinished.toISOString());
    const members = await c.db.select().from(milestoneMembers).where(eq(milestoneMembers.milestoneId, ms!.id));
    expect(members).toHaveLength(2);
    expect(members.every((x) => x.estimated)).toBe(true);
    // The roadmap shows the estimated figures with the estimate marks, and added since the date set.
    const road = (await c.req("GET", `/api/roadmap?today=${daysFromToday(1)}`)).json() as Array<{ objectives: Array<{ milestones: Array<{ id: string; history: Record<string, unknown> }> }> }>;
    const row = road[0]!.objectives[0]!.milestones.find((x) => x.id === ms!.id)!;
    expect(row.history).toMatchObject({
      firstTargetDate: targetDate,
      dateSetEstimated: true,
      doneEstimated: true,
      scope: { kind: "date_set", ticketCount: 1, points: 3, estimated: true },
      addedSince: { count: 1, points: 5, tickets: [{ id: t2!.id, ref: expect.stringMatching(/^[A-Z]+-\d+$/), title: "New ticket", points: 5 }] },
    });

    // A second run is a no-op: no duplicate events or scopes.
    const second = await backfillMilestoneHistory(c.db);
    expect(second).toMatchObject({ applied: false, milestones: 0 });
    expect(await c.history(ms!.id)).toHaveLength(events.length);
    expect(await c.scopes(ms!.id)).toHaveLength(1);
    // Nothing was written to the activity log as a fact about when the date was set.
    expect((await c.db.select().from(activity).where(and(eq(activity.companyId, c.company.id), eq(activity.kind, "roadmap")))).length).toBe(0);
  });

  it("rolls back a milestone's backfill on a failure part way and fills the full estimated history on retry", async () => {
    const c = await setup();
    const targetDate = daysFromToday(30);
    const [ms] = await c.db.insert(milestones).values({ objectiveId: c.objective.id, title: "Interrupted launch", targetDate }).returning();
    const [ticket] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 1, title: "Done work", milestoneId: ms!.id, size: 3, systemState: "done", outcome: "completed", createdAt: at(-3, 9), stateChangedAt: at(-1, 9) } as never).returning();
    // Fail the last write of this milestone's transaction, after date_set, scope, member and join were written.
    await c.db.execute(sql.raw(`create function refuse_milestone_done() returns trigger language plpgsql as $$ begin if new.kind = 'done' and new.milestone_id = '${ms!.id}' then raise exception 'done write failed'; end if; return new; end $$`));
    await c.db.execute(sql.raw("create trigger refuse_milestone_done before insert on milestone_history for each row execute function refuse_milestone_done()"));

    const failed = await backfillMilestoneHistory(c.db);
    expect(failed).toMatchObject({ applied: false, milestones: 0 });
    expect(await c.history(ms!.id)).toHaveLength(0);
    expect(await c.scopes(ms!.id)).toHaveLength(0);
    expect(await c.db.select().from(milestoneMembers).where(eq(milestoneMembers.milestoneId, ms!.id))).toHaveLength(0);
    expect(await c.db.select().from(settings).where(eq(settings.key, "milestone_history_backfill:bos-4925"))).toHaveLength(0);

    await c.db.execute(sql.raw("drop trigger refuse_milestone_done on milestone_history"));
    await c.db.execute(sql.raw("drop function refuse_milestone_done()"));
    const retried = await backfillMilestoneHistory(c.db);
    expect(retried).toMatchObject({ applied: true, milestones: 1 });
    const events = await c.history(ms!.id);
    expect(events.find((e) => e.kind === "date_set")).toMatchObject({ newDate: targetDate, estimated: true });
    expect((await c.scopes(ms!.id))[0]).toMatchObject({ ticketCount: 1, totalPoints: 3, estimated: true });
    expect(events.find((e) => e.kind === "joined" && e.ticketId === ticket!.id)).toMatchObject({ estimated: true });
    expect(events.find((e) => e.kind === "done")).toMatchObject({ estimated: true });
    expect(await c.db.select().from(milestoneMembers).where(eq(milestoneMembers.milestoneId, ms!.id))).toHaveLength(1);
  });

  it("records the join when an agent creates a ticket through create_ticket in a feature that sits in a milestone", async () => {
    const c = await setup();
    const m = await c.milestone("Launch", daysFromToday(30));
    const feature = (await c.req("POST", `/api/companies/${c.company.id}/features`, { title: "Search", milestoneId: m.id })).json() as { id: string };
    const worker = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer" })).json() as { id: string };
    await c.app.listen({ host: "127.0.0.1", port: 0 });
    const base = `127.0.0.1:${(c.app.server.address() as { port: number }).port}`;
    const token = await issueRunToken(c.db, { companyId: c.company.id, agentId: worker.id, runId: randomUUID() });
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    try {
      const before = new Date();
      const out = (await client.callTool({ name: "create_ticket", arguments: { title: "Search ranking", size: 3, project: "Customer app", featureId: feature.id } })) as { content: Array<{ text: string }>; isError?: boolean };
      expect(out.isError).not.toBe(true);
      expect(out.content[0]?.text).toMatch(/^Created ticket /);
      const [created] = await c.db.select().from(tickets).where(and(eq(tickets.companyId, c.company.id), eq(tickets.title, "Search ranking")));
      expect(created).toBeTruthy();
      const joined = (await c.history(m.id)).filter((e) => e.kind === "joined" && e.ticketId === created!.id);
      expect(joined).toHaveLength(1);
      expect(joined[0]).toMatchObject({ estimated: false, actorKind: "agent", agentId: worker.id });
      expect(joined[0]!.at.getTime()).toBeGreaterThanOrEqual(before.getTime());
      expect(joined[0]!.at.getTime()).toBeLessThanOrEqual(Date.now());
      const members = await c.db.select().from(milestoneMembers).where(and(eq(milestoneMembers.milestoneId, m.id), eq(milestoneMembers.ticketId, created!.id)));
      expect(members).toHaveLength(1);
      expect(members[0]).toMatchObject({ estimated: false });
      expect(members[0]!.joinedAt.toISOString()).toBe(joined[0]!.at.toISOString());
    } finally {
      await client.close();
    }
  });

  it("does not record a date set for a dateless milestone, then records its first date as fact when one is set", async () => {
    const c = await setup();
    const [ms] = await c.db.insert(milestones).values({ objectiveId: c.objective.id, title: "Dateless", targetDate: null }).returning();
    await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 1, title: "Old work", milestoneId: ms!.id, size: 2, systemState: "in_progress", createdAt: at(-20, 9) } as never);

    await backfillMilestoneHistory(c.db);
    const before = await c.history(ms!.id);
    expect(before.some((e) => e.kind === "date_set")).toBe(false);
    expect(await c.scopes(ms!.id)).toHaveLength(0);
    // Its membership is still backfilled as estimated, from the ticket's creation day.
    expect(before.some((e) => e.kind === "joined" && e.estimated)).toBe(true);

    const firstDate = daysFromToday(20);
    const res = await c.req("PATCH", `/api/milestones/${ms!.id}`, { targetDate: firstDate });
    expect(res.statusCode).toBe(200);
    const after = await c.history(ms!.id);
    const set = after.filter((e) => e.kind === "date_set");
    expect(set).toHaveLength(1);
    expect(set[0]).toMatchObject({ oldDate: null, newDate: firstDate, actorKind: "owner", estimated: false });
    expect(await c.scopes(ms!.id)).toMatchObject([{ kind: "date_set", ticketCount: 1, totalPoints: 2, estimated: false }]);
    const road = (await c.req("GET", `/api/roadmap?today=${daysFromToday(1)}`)).json() as Array<{ objectives: Array<{ milestones: Array<{ id: string; history: { firstTargetDate: string | null; dateSetEstimated: boolean } }> }> }>;
    const row = road[0]!.objectives[0]!.milestones.find((x) => x.id === ms!.id)!;
    expect(row.history).toMatchObject({ firstTargetDate: firstDate, dateSetEstimated: false });
  });

  it("does not lose the old date of a dated milestone that the backfill skipped when its date is moved", async () => {
    const c = await setup();
    const oldDate = daysFromToday(40);
    const newDate = daysFromToday(80);
    const [ms] = await c.db.insert(milestones).values({ objectiveId: c.objective.id, title: "Empty dated one", targetDate: oldDate }).returning();
    await backfillMilestoneHistory(c.db);
    // No tickets and no review-log mention, so the backfill wrote nothing for it.
    expect(await c.history(ms!.id)).toHaveLength(0);

    const res = await c.req("PATCH", `/api/milestones/${ms!.id}`, { targetDate: newDate, reason: "Waiting on a supplier" });
    expect(res.statusCode).toBe(200);
    const events = await c.history(ms!.id);
    expect(events.some((e) => e.kind === "date_set")).toBe(false);
    expect(events.filter((e) => e.kind === "date_change")).toMatchObject([{ oldDate, newDate, actorKind: "owner", reason: "Waiting on a supplier", estimated: false }]);
  });

  it("saves no reason when the owner moves a date without giving one, and names the owner", async () => {
    const c = await setup();
    const oldDate = daysFromToday(40);
    const newDate = daysFromToday(80);
    const m = await c.milestone("Launch", oldDate);
    const res = await c.req("PATCH", `/api/milestones/${m.id}`, { targetDate: newDate });
    expect(res.statusCode).toBe(200);
    const change = (await c.history(m.id)).filter((e) => e.kind === "date_change").at(-1)!;
    expect(change).toMatchObject({ oldDate, newDate, actorKind: "owner", reason: null, estimated: false });
    const road = (await c.req("GET", `/api/roadmap?today=${daysFromToday(1)}`)).json() as Array<{ objectives: Array<{ milestones: Array<{ id: string; history: { dateChanges: Array<Record<string, unknown>> } }> }> }>;
    const row = road[0]!.objectives[0]!.milestones.find((x) => x.id === m.id)!;
    expect(row.history.dateChanges.at(-1)).toMatchObject({ oldDate, newDate, who: "the owner", reason: null });
  });

  it.each(["direct", "feature", "delete feature"])("recovers membership before a %s change during startup", async (mode) => {
    const c = await setup();
    const [source, dest] = await c.db.insert(milestones).values(["Old", "Empty"].map(title => ({
      objectiveId: c.objective.id, title, targetDate: daysFromToday(30),
    }))).returning();
    const feature = mode === "direct" ? null : (await c.req("POST", `/api/companies/${c.company.id}/features`, { title: "Search", milestoneId: source!.id })).json();
    const [ticket] = await c.db.insert(tickets).values({
      companyId: c.company.id, projectId: c.project.id, number: 1, title: "Old ticket", size: 3,
      milestoneId: feature ? null : source!.id, featureId: feature?.id ?? null, createdAt: at(-10),
    }).returning();
    const start = new Date();
    if (mode === "delete feature") await c.feedback.removeFeature(feature.id);
    else if (feature) await c.feedback.updateFeature(feature.id, { milestoneId: dest!.id });
    else {
      const leave = () => c.req("PATCH", `/api/tickets/${ticket!.id}`, { milestoneId: null });
      await c.db.execute(sql.raw("alter table milestone_history add constraint reject_leave check (kind <> 'left')"));
      try {
        expect((await leave()).statusCode).toBeGreaterThanOrEqual(400);
        expect(await c.history(source!.id)).toEqual([]);
        expect(await c.scopes(source!.id)).toEqual([]);
        expect((await c.db.select().from(tickets).where(eq(tickets.id, ticket!.id)))[0]!.milestoneId).toBe(source!.id);
      } finally {
        await c.db.execute(sql.raw("alter table milestone_history drop constraint reject_leave"));
      }
      expect((await leave()).statusCode).toBe(200);
    }
    await backfillMilestoneHistory(c.db);
    expect((await backfillMilestoneHistory(c.db)).applied).toBe(false);
    expect(await c.scopes(source!.id)).toMatchObject([{ estimated: true, ticketCount: 1, totalPoints: 3, tickets: [{ id: ticket!.id }] }]);
    const events = await c.history(source!.id);
    expect(events.filter(e => e.kind === "joined")).toMatchObject([{ estimated: true, at: at(-10) }]);
    expect(events.filter(e => e.kind === "left")).toMatchObject([{ estimated: false, ticketId: ticket!.id }]);
    if (mode === "feature") {
      const joined = await c.history(dest!.id);
      expect(joined).toMatchObject([{ kind: "joined", estimated: false, ticketId: ticket!.id }]);
      expect(joined[0]!.at.getTime()).toBeGreaterThanOrEqual(start.getTime());
      expect(await c.scopes(dest!.id)).toEqual([]);
    }
  });

  it.each(["before", "after"])("records a ticket added %s backfill to an empty milestone as fact, not an estimate", async (when) => {
    const c = await setup();
    const [ms] = await c.db.insert(milestones).values({ objectiveId: c.objective.id, title: "Empty old one", targetDate: daysFromToday(30) }).returning();
    if (when === "after") await backfillMilestoneHistory(c.db);
    expect(await c.history(ms!.id)).toHaveLength(0);

    const ticket = await c.ticket("First one", { milestoneId: ms!.id, size: 3 });
    await backfillMilestoneHistory(c.db);
    expect(await c.scopes(ms!.id)).toEqual([]);
    const joined = (await c.history(ms!.id)).filter((e) => e.kind === "joined" && e.ticketId === ticket.id);
    expect(joined).toHaveLength(1);
    expect(joined[0]).toMatchObject({ estimated: false, actorKind: "owner" });
  });

  it("keeps one target and scope when a later list dates the owner's rule", async () => {
    const c = await setup();
    const title = "Coherence1 and Efficiency1 live";
    const targetDate = daysFromToday(-10);
    const [ms] = await c.db.insert(milestones).values({ objectiveId: c.objective.id, title, targetDate }).returning();
    const rule = dayMonth(daysFromToday(-1));
    await c.db.insert(wikiPages).values({
      companyId: c.company.id, slug: "product/milestone-review-log", title: "Milestone review log",
      body: [
        `### Review 5: ${reviewHeading(at(-12))}`,
        `- **${title} (${dayMonth(targetDate)}): at risk, 23 points left.**`,
        `### Review 9: ${reviewHeading(at(-1))}`,
        `**Finished milestones (owner's rule, ${rule}):** no open tickets in "Other", "${title}" or "Another".`,
      ].join("\n"),
    });
    expect((await backfillMilestoneHistory(c.db)).applied).toBe(true);
    expect((await backfillMilestoneHistory(c.db)).applied).toBe(false);
    expect(await c.history(ms!.id)).toMatchObject([{ kind: "date_set", newDate: targetDate, at: at(-12), estimated: true }]);
    expect(await c.scopes(ms!.id)).toMatchObject([{ kind: "date_set", at: at(-12), estimated: true }]);
    const read = (text: string) => targetDateFromReviewEntry({ text, at: at(-1) }, title);
    expect(read(`${title} reviewed on ${rule}. Other moved to ${rule}.`)).toBeNull();
    expect(read(`${title} moved from ${rule} to ${targetDate}.`)).toBe(targetDate);
    expect(read(`- **${title} (${targetDate} on the roadmap; the CEO's plan says ${rule})**`)).toBe(targetDate);
    expect(read(`- **${title} (${targetDate}, CEO manages): late.**`)).toBe(targetDate);
    expect(read(`- **${title} (${rule} review): late.**`)).toBeNull();
  });

  it("recovers dated targets and a move from two reviews, snapshots each scope and stays a no-op on a second startup", async () => {
    const c = await setup();
    const firstTarget = daysFromToday(30);
    const secondTarget = daysFromToday(50);
    const firstReview = at(-10, 21);
    const secondReview = at(-5, 21);
    const [ms] = await c.db.insert(milestones).values({ objectiveId: c.objective.id, title: "Two-date launch", targetDate: secondTarget }).returning();
    const [t1] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 1, title: "Before first", milestoneId: ms!.id, size: 3, systemState: "in_progress", createdAt: at(-12, 9), stateChangedAt: at(-12, 9) } as never).returning();
    const [t2] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 2, title: "Between reviews", milestoneId: ms!.id, size: 5, systemState: "in_progress", createdAt: at(-7, 9), stateChangedAt: at(-7, 9) } as never).returning();
    const [t3] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 3, title: "After second", milestoneId: ms!.id, size: 2, systemState: "in_progress", createdAt: at(-2, 9), stateChangedAt: at(-2, 9) } as never).returning();
    await c.db.insert(wikiPages).values({
      companyId: c.company.id,
      slug: "product/milestone-review-log",
      title: "Milestone review log",
      body: [
        "# Milestone review log",
        `### Review 2: ${reviewHeading(secondReview)}`,
        `| Two-date launch | ${dayMonth(secondTarget)} | On track |`,
        `### Review 1: ${reviewHeading(firstReview)}`,
        `| Two-date launch | ${dayMonth(firstTarget)} | On track |`,
      ].join("\n"),
    });

    const first = await backfillMilestoneHistory(c.db);
    expect(first).toMatchObject({ applied: true, milestones: 1 });
    const events = await c.history(ms!.id);
    const set = events.find((e) => e.kind === "date_set")!;
    expect(set).toMatchObject({ newDate: firstTarget, oldDate: null, estimated: true, actorKind: "system" });
    expect(set.at.toISOString()).toBe(firstReview.toISOString());
    const move = events.find((e) => e.kind === "date_change")!;
    expect(move).toMatchObject({ oldDate: firstTarget, newDate: secondTarget, estimated: true, actorKind: "system", reason: null });
    expect(move.at.toISOString()).toBe(secondReview.toISOString());
    const scopes = await c.scopes(ms!.id);
    expect(scopes).toHaveLength(2);
    expect(scopes[0]).toMatchObject({ kind: "date_set", ticketCount: 1, totalPoints: 3, estimated: true });
    expect(scopes[1]).toMatchObject({ kind: "date_change", ticketCount: 2, totalPoints: 8, estimated: true });
    // The latest scope is the moved date, so only the ticket added after it shows as added since.
    const road = (await c.req("GET", `/api/roadmap?today=${daysFromToday(1)}`)).json() as Array<{ objectives: Array<{ milestones: Array<{ id: string; history: { firstTargetDate: string; dateChanges: Array<Record<string, unknown>>; scope: Record<string, unknown>; addedSince: { count: number; points: number; tickets: Array<{ id: string }> } } }> }> }>;
    const row = road[0]!.objectives[0]!.milestones.find((x) => x.id === ms!.id)!;
    expect(row.history.firstTargetDate).toBe(firstTarget);
    expect(row.history.dateChanges).toMatchObject([{ oldDate: firstTarget, newDate: secondTarget, who: null, reason: null, estimated: true }]);
    expect(row.history.scope).toMatchObject({ kind: "date_change", ticketCount: 2, points: 8, estimated: true });
    expect(row.history.addedSince).toMatchObject({ count: 1, points: 2, tickets: [{ id: t3!.id }] });
    expect(events.filter((e) => e.kind === "joined").map((e) => e.ticketId).sort()).toEqual([t1!.id, t2!.id, t3!.id].sort());

    // A second startup writes nothing more.
    const second = await backfillMilestoneHistory(c.db);
    expect(second).toMatchObject({ applied: false, milestones: 0 });
    expect(await c.history(ms!.id)).toHaveLength(events.length);
    expect(await c.scopes(ms!.id)).toHaveLength(2);
  });

  it.each(["edit", "approval"])("keeps the reviewed scope when a live %s beats startup recovery", async (mode) => {
    const c = await setup();
    const oldDate = daysFromToday(10);
    const targetDate = daysFromToday(20);
    const [m] = await c.db.insert(milestones).values({ objectiveId: c.objective.id, title: "Launch", targetDate: oldDate }).returning();
    const id = m!.id;
    await c.db.insert(wikiPages).values({ companyId: c.company.id, slug: "product/milestone-review-log", title: "Reviews",
      body: `### Review 1: ${reviewHeading(at(-3))}\n| Launch | ${oldDate} |` });
    await c.db.insert(tickets).values([-4, -2].map((day, i) => ({ companyId: c.company.id, projectId: c.project.id, number: i + 1, title: "Work", milestoneId: id, createdAt: at(day), size: 2 })));
    if (mode === "edit") {
      expect((await c.req("PATCH", `/api/milestones/${id}`, { title: "Renamed", targetDate })).statusCode).toBe(200);
    } else {
      const svc = milestoneDateService(c.db, { wake: async () => undefined });
      await svc.answered({ type: "milestone_date", milestoneId: id, milestoneTitle: "Launch", oldTargetDate: oldDate, targetDate, reason: "More work" }, c.company.id, "Approve", { raisedByAgentId: null, question: "Move?" });
    }
    expect((await backfillMilestoneHistory(c.db)).applied).toBe(true);
    expect((await backfillMilestoneHistory(c.db)).applied).toBe(false);
    expect((await c.history(id)).filter(e => e.kind.startsWith("date_"))).toMatchObject([
      { kind: "date_set", newDate: oldDate, at: at(-3), estimated: true },
      { kind: "date_change", oldDate, newDate: targetDate, estimated: false },
    ]);
    expect(await c.scopes(id)).toMatchObject([{ ticketCount: 1, estimated: true }, { ticketCount: 2, estimated: false }]);
  });

  it("ignores ambiguous, incomplete, unrelated and conflicting milestone creation activity", async () => {
    const c = await setup();
    const targetDate = daysFromToday(15);
    const rows = await c.db.insert(milestones).values(
      ["Twice", "Same", "Same", "Incomplete", "Elsewhere", "Conflict", "Undated", "Other company"]
        .map(title => ({ title, targetDate, objectiveId: c.objective.id })),
    ).returning();
    const other = (await c.req("POST", "/api/companies", { name: "Other Co" })).json().company;
    const log = (summary: string, companyId = c.company.id) => record(c.db, {
      companyId, kind: "roadmap", at: at(-6), summary: `Chief added the milestone ${summary}`,
    });
    await log(`"Twice" (${targetDate}) under "Ship it": first`);
    await log(`"Twice" (${targetDate}) under "Ship it": again`);
    await log(`"Same" (${targetDate}) under "Ship it": duplicate title`);
    await log(`"Incomplete" (${targetDate}) under "Ship it`);
    await log(`"Elsewhere" (${targetDate}) under "Another objective": unrelated`);
    await log(`"Conflict" (${daysFromToday(9)}) under "Ship it": different date`);
    await log('"Undated" under "Ship it": no date');
    await log(`"Other company" (${targetDate}) under "Ship it": unrelated`, other.id);
    expect((await backfillMilestoneHistory(c.db)).applied).toBe(true);
    for (const row of rows) expect(await c.history(row.id)).toEqual([]);
  });

  it.each([true, false])("recovers a confirmed owner-approved move with its full reason and scope (creation logged: %s)", async (logged) => {
    const c = await setup();
    const oldDate = daysFromToday(30);
    const newDate = daysFromToday(60);
    const answeredAt = at(-3, 12);
    const reason = "Needs   more time ".padEnd(240, "x");
    const [ms] = await c.db.insert(milestones).values({ objectiveId: c.objective.id, title: "Approved launch", targetDate: newDate }).returning();
    if (logged) await record(c.db, { companyId: c.company.id, kind: "roadmap", at: at(-5),
      summary: `Chief added the milestone "Approved launch" (${oldDate}) under "Ship it": Start tracking` });
    await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 1, title: "Work", milestoneId: ms!.id, size: 3, systemState: "in_progress", createdAt: at(-4, 9), stateChangedAt: at(-4, 9) } as never);
    await c.db.insert(decisions).values({
      companyId: c.company.id,
      kind: "approval",
      question: "Move it?",
      options: ["Approve", "Keep the old date"],
      recommendedOption: "Approve",
      status: "answered",
      answer: "Approve",
      answeredAt,
      context: { type: "milestone_date", milestoneId: ms!.id, targetDate: newDate, oldTargetDate: oldDate, milestoneTitle: "Approved launch", reason },
    });
    await record(c.db, { companyId: c.company.id, kind: "roadmap", at: answeredAt,
      summary: `The owner approved moving the milestone "Approved launch" from ${oldDate} to ${newDate}: ${reason}` });
    await backfillMilestoneHistory(c.db);
    const move = (await c.history(ms!.id)).find((e) => e.kind === "date_change")!;
    expect(move).toMatchObject({ oldDate, newDate, actorKind: "owner", reason, estimated: false });
    expect(move.at.toISOString()).toBe(answeredAt.toISOString());
    const initial = (await c.history(ms!.id)).filter((e) => e.kind === "date_set");
    expect(initial).toMatchObject(logged ? [{ at: at(-5), newDate: oldDate, estimated: true, reason: null }] : []);
    if (logged) expect((await c.scopes(ms!.id))[0]).toMatchObject({ at: at(-5), ticketCount: 0, totalPoints: 0, estimated: true });
    expect((await c.scopes(ms!.id)).at(-1)).toMatchObject({ kind: "date_change", at: answeredAt, ticketCount: 1, totalPoints: 3, estimated: true });
  });

  it("a confirmed approval replaces the review-log estimate of the same move, using the owner's day and scope", async () => {
    const c = await setup();
    const firstTarget = daysFromToday(30);
    const secondTarget = daysFromToday(50);
    const firstReview = at(-10, 21);
    const secondReview = at(-5, 21);
    const answeredAt = at(-2, 12);
    const [ms] = await c.db.insert(milestones).values({ objectiveId: c.objective.id, title: "Observed launch", targetDate: secondTarget }).returning();
    const [t1] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 1, title: "Before first", milestoneId: ms!.id, size: 3, systemState: "in_progress", createdAt: at(-12, 9), stateChangedAt: at(-12, 9) } as never).returning();
    const [t2] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 2, title: "Between reviews", milestoneId: ms!.id, size: 5, systemState: "in_progress", createdAt: at(-7, 9), stateChangedAt: at(-7, 9) } as never).returning();
    const [t3] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 3, title: "Before approval", milestoneId: ms!.id, size: 2, systemState: "in_progress", createdAt: at(-3, 9), stateChangedAt: at(-3, 9) } as never).returning();
    await c.db.insert(wikiPages).values({
      companyId: c.company.id,
      slug: "product/milestone-review-log",
      title: "Milestone review log",
      body: [
        "# Milestone review log",
        `### Review 2: ${reviewHeading(secondReview)}`,
        `| Observed launch | ${dayMonth(secondTarget)} (the CEO moved it from ${dayMonth(firstTarget)}) | On track |`,
        `### Review 1: ${reviewHeading(firstReview)}`,
        `| Observed launch | ${dayMonth(firstTarget)} | On track |`,
      ].join("\n"),
    });
    await c.db.insert(decisions).values({
      companyId: c.company.id,
      kind: "approval",
      question: "Move it?",
      options: ["Approve", "Keep the old date"],
      recommendedOption: "Approve",
      status: "answered",
      answer: "Approve",
      answeredAt,
      context: { type: "milestone_date", milestoneId: ms!.id, targetDate: secondTarget, oldTargetDate: firstTarget, milestoneTitle: "Observed launch", reason: "Needs a real install" },
    });
    await c.db.insert(activity).values({
      companyId: c.company.id,
      kind: "roadmap",
      at: answeredAt,
      summary: `The owner approved moving the milestone "Observed launch" from ${firstTarget} to ${secondTarget}: Needs a real install`,
    });

    await backfillMilestoneHistory(c.db);
    const events = await c.history(ms!.id);
    expect(events.find((e) => e.kind === "date_set")).toMatchObject({ newDate: firstTarget, estimated: true });
    const changes = events.filter((e) => e.kind === "date_change");
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ oldDate: firstTarget, newDate: secondTarget, actorKind: "owner", reason: "Needs a real install", estimated: false });
    expect(changes[0]!.at.toISOString()).toBe(answeredAt.toISOString());
    const scopes = await c.scopes(ms!.id);
    expect(scopes).toHaveLength(2);
    expect(scopes[0]).toMatchObject({ kind: "date_set", ticketCount: 1, totalPoints: 3, estimated: true });
    // The confirmed day is the approval day, so tickets joining between the reviews and before the approval are in scope.
    expect(scopes[1]).toMatchObject({ kind: "date_change", at: answeredAt, ticketCount: 3, totalPoints: 10, estimated: true });
    expect((scopes[1]!.tickets as Array<{ id: string }>).map((t) => t.id).sort()).toEqual([t1!.id, t2!.id, t3!.id].sort());
  });

  it.each(["already", "renamed", "missing", "ambiguous", "shared"])("keeps the review estimate when approval evidence is %s", async (mode) => {
    const c = await setup();
    const firstTarget = daysFromToday(30);
    const secondTarget = daysFromToday(50);
    const firstReview = at(-10, 21);
    const secondReview = at(-5, 21);
    const approvedAt = at(-2, 12);
    const [ms] = await c.db.insert(milestones).values({ objectiveId: c.objective.id, title: "Already on date", targetDate: secondTarget }).returning();
    await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 1, title: "Before first", milestoneId: ms!.id, size: 3, systemState: "in_progress", createdAt: at(-12, 9), stateChangedAt: at(-12, 9) } as never);
    await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 2, title: "Between reviews", milestoneId: ms!.id, size: 5, systemState: "in_progress", createdAt: at(-7, 9), stateChangedAt: at(-7, 9) } as never);
    await c.db.insert(wikiPages).values({
      companyId: c.company.id,
      slug: "product/milestone-review-log",
      title: "Milestone review log",
      body: [
        "# Milestone review log",
        `### Review 2: ${reviewHeading(secondReview)}`,
        `| Already on date | ${dayMonth(secondTarget)} | On track |`,
        `### Review 1: ${reviewHeading(firstReview)}`,
        `| Already on date | ${dayMonth(firstTarget)} | On track |`,
      ].join("\n"),
    });
    const ctx = { type: "milestone_date" as const, milestoneId: ms!.id, targetDate: secondTarget, oldTargetDate: firstTarget, milestoneTitle: "Already on date", reason: "Proposed later" };
    if (mode === "renamed") ctx.milestoneTitle = "Original title";
    if (mode === "shared") ctx.reason = "Proposed   later ".padEnd(240, "x");
    const answer = {
      companyId: c.company.id,
      kind: "approval",
      question: "Move it?",
      options: ["Approve", "Keep the old date"],
      recommendedOption: "Approve",
      status: "answered",
      answer: "Approve",
      answeredAt: approvedAt,
      context: ctx,
    } satisfies typeof decisions.$inferInsert;
    await c.db.insert(decisions).values(answer);
    if (mode === "shared") await c.db.insert(decisions).values({ ...answer, context: { ...ctx, reason: ctx.reason.slice(0, -1) + "y" } });
    // milestone-date.ts writes the "already its date" activity line and no history for an approval that moved nothing.
    const svc = milestoneDateService(c.db, { wake: async () => undefined, now: () => approvedAt });
    if (mode !== "missing" && mode !== "shared") expect((await svc.answered(ctx, c.company.id, "Approve", { raisedByAgentId: null, question: "Move it?" })).applied).toBe(true);
    if (mode === "ambiguous" || mode === "shared") await record(c.db, { companyId: c.company.id, kind: "roadmap", at: approvedAt,
      summary: `The owner approved moving the milestone "Already on date" from ${firstTarget} to ${secondTarget}: ${ctx.reason}` });
    expect(await c.history(ms!.id)).toHaveLength(0);

    await backfillMilestoneHistory(c.db);
    const changed = (await c.history(ms!.id)).filter((e) => e.kind === "date_change");
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ oldDate: firstTarget, newDate: secondTarget, actorKind: "system", reason: null, estimated: true });
    expect(changed[0]!.at.toISOString()).toBe(secondReview.toISOString());
    expect(await c.scopes(ms!.id)).toMatchObject([
      { kind: "date_set", ticketCount: 1, totalPoints: 3, estimated: true },
      { kind: "date_change", at: secondReview, ticketCount: 2, totalPoints: 8, estimated: true },
    ]);
  });
});
