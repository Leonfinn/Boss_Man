// BOS-4925: a milestone keeps its history (the day its date was set, its first target date, every later date change
// with old/new date, who, when and reason, and the day it was marked done) and the scope it had when its date was set
// (tickets and points, with joins and leaves recorded). Roadmap and roadmap list show these; existing milestones are
// backfilled once from the milestone review log and ticket creation times, marked estimated.
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { activity, features, milestoneHistory, milestoneMembers, milestoneScopes, milestones, objectives, tickets, wikiPages } from "../src/db/schema.js";
import { milestoneDateService } from "../src/services/milestone-date.js";
import { backfillMilestoneHistory, parseMilestoneReviewEntries } from "../src/services/milestone-history.js";
import { makeApp, signIn, type TestApp } from "./helpers.js";
import { daysFromToday } from "./helpers/today.js";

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
  it("records the day its date was set, its first target date and scope, then every date change with old/new date, who, when and reason", async () => {
    const c = await setup();
    const m = await c.milestone("Launch", "2026-11-30");
    const first = await c.history(m.id);
    const set = first.find((e) => e.kind === "date_set")!;
    expect(set).toMatchObject({ newDate: "2026-11-30", oldDate: null, actorKind: "owner", estimated: false });
    expect((await c.scopes(m.id))[0]).toMatchObject({ kind: "date_set", ticketCount: 0, totalPoints: 0, estimated: false });

    // A ticket joins after the date was set, so it shows as added since.
    const ticket = await c.ticket("Build the thing", { milestoneId: m.id, size: 3 });
    expect((await c.history(m.id)).some((e) => e.kind === "joined" && e.ticketId === ticket.id && !e.estimated)).toBe(true);
    const road = (await c.req("GET", "/api/roadmap?today=2026-11-20")).json() as Array<{ objectives: Array<{ milestones: Array<Record<string, unknown>> }> }>;
    const row = road[0]!.objectives[0]!.milestones.find((x) => x.id === m.id)!;
    expect(row.history).toMatchObject({
      dateSetAt: set.at.toISOString(),
      firstTargetDate: "2026-11-30",
      dateSetEstimated: false,
      scope: { kind: "date_set", ticketCount: 0, points: 0, estimated: false },
      addedSince: { count: 1, points: 3, tickets: [{ id: ticket.id, ref: expect.stringMatching(/^[A-Z]+-\d+$/), title: "Build the thing", points: 3 }] },
    });

    // The owner moves the date: old, new, who, when and why are recorded, and the scope is re-taken that day.
    const res = await c.req("PATCH", `/api/milestones/${m.id}`, { targetDate: "2026-12-14", reason: "Waiting on a real install" });
    expect(res.statusCode).toBe(200);
    const after = await c.history(m.id);
    const change = after.filter((e) => e.kind === "date_change").at(-1)!;
    expect(change).toMatchObject({ oldDate: "2026-11-30", newDate: "2026-12-14", actorKind: "owner", reason: "Waiting on a real install", estimated: false });
    const scopes = await c.scopes(m.id);
    expect(scopes.at(-1)).toMatchObject({ kind: "date_change", ticketCount: 1, totalPoints: 3, estimated: false });
    const road2 = (await c.req("GET", "/api/roadmap?today=2026-11-20")).json() as Array<{ objectives: Array<{ milestones: Array<{ id: string; history: { dateChanges: Array<Record<string, unknown>>; scope: { kind: string }; addedSince: { count: number; points: number } } }> }> }>;
    const row2 = road2[0]!.objectives[0]!.milestones.find((x) => x.id === m.id)!;
    expect(row2.history.dateChanges.at(-1)).toMatchObject({ oldDate: "2026-11-30", newDate: "2026-12-14", who: "the owner", reason: "Waiting on a real install", estimated: false });
    expect(row2.history.scope).toMatchObject({ kind: "date_change" });
    expect(row2.history.addedSince).toMatchObject({ count: 0, points: 0 });
  });

  it("an approved date proposal records the owner and the proposal's reason", async () => {
    const c = await setup();
    const m = await c.milestone("Launch", "2026-11-30");
    // The milestone is created on the real clock, so the approval is dated a minute after it, never in the past.
    const approvedAt = new Date(Date.now() + 60_000);
    const svc = milestoneDateService(c.db, { wake: async () => undefined, now: () => approvedAt });
    const ctx = { type: "milestone_date" as const, milestoneId: m.id, targetDate: "2026-12-14", oldTargetDate: "2026-11-30", milestoneTitle: "Launch", reason: "Needs a real install" };
    const result = await svc.answered(ctx, c.company.id, "Approve", { raisedByAgentId: null, question: "Move it?" });
    expect(result.applied).toBe(true);
    const change = (await c.history(m.id)).find((e) => e.kind === "date_change")!;
    expect(change).toMatchObject({ oldDate: "2026-11-30", newDate: "2026-12-14", actorKind: "owner", reason: "Needs a real install", estimated: false });
    expect(change.at.toISOString()).toBe(approvedAt.toISOString());
    const scopes = await c.scopes(m.id);
    expect(scopes.at(-1)).toMatchObject({ kind: "date_change", estimated: false });
  });

  it("records each ticket joining or leaving a milestone, directly or through its feature, and the day it is marked done", async () => {
    const c = await setup();
    const m = await c.milestone("Launch", "2026-11-30");
    const m2 = await c.milestone("Later", daysFromToday(30));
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

  it("records a direct ticket join and leave", async () => {
    const c = await setup();
    const m = await c.milestone("Launch", "2026-11-30");
    const m2 = await c.milestone("Later", daysFromToday(30));
    const ticket = await c.ticket("Direct", { milestoneId: m.id });
    expect((await c.history(m.id)).some((e) => e.kind === "joined" && e.ticketId === ticket.id)).toBe(true);
    await c.req("PATCH", `/api/tickets/${ticket.id}`, { milestoneId: m2.id });
    expect((await c.history(m.id)).some((e) => e.kind === "left" && e.ticketId === ticket.id)).toBe(true);
    expect((await c.history(m2.id)).some((e) => e.kind === "joined" && e.ticketId === ticket.id)).toBe(true);
  });
});

describe("existing milestone history backfill (BOS-4925)", () => {
  it("parses dated review headings, oldest first", () => {
    const body = ["# Milestone review log", "## Reviews", "### Review 2: 26 Nov 2026, 21:00 UTC", "Launch is on track", "### Review 1: 23 Nov 2026, 21:00 UTC", "Launch starts"].join("\n");
    const entries = parseMilestoneReviewEntries(body);
    expect(entries).toHaveLength(2);
    expect(entries[0]!.at.toISOString()).toBe("2026-11-23T21:00:00.000Z");
    expect(entries[0]!.text).toContain("Launch starts");
    expect(entries[1]!.at.toISOString()).toBe("2026-11-26T21:00:00.000Z");
  });

  it("fills an existing milestone once from the review log and ticket creation times, every figure marked estimated, and never repeats", async () => {
    const c = await setup();
    // An existing milestone with its date and two tickets, one created before and one after the first review entry.
    const [ms] = await c.db.insert(milestones).values({ objectiveId: c.objective.id, title: "Existing launch", targetDate: "2026-12-14" }).returning();
    const old = new Date("2026-11-20T09:00:00Z");
    const newer = new Date("2026-11-27T09:00:00Z");
    const [t1] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 1, title: "Old ticket", milestoneId: ms!.id, size: 3, systemState: "done", outcome: "completed", createdAt: old, stateChangedAt: new Date("2026-11-24T09:00:00Z") } as never).returning();
    const [t2] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 2, title: "New ticket", milestoneId: ms!.id, size: 5, systemState: "done", outcome: "completed", createdAt: newer, stateChangedAt: new Date("2026-12-01T09:00:00Z") } as never).returning();
    await c.db.insert(wikiPages).values({ companyId: c.company.id, slug: "product/milestone-review-log", title: "Milestone review log", body: ["# Milestone review log", "### Review 2: 26 Nov 2026, 21:00 UTC", "| Existing launch | 14 Dec |", "### Review 1: 23 Nov 2026, 21:00 UTC", "There were no milestones in use before this."].join("\n") });

    const first = await backfillMilestoneHistory(c.db);
    expect(first.applied).toBe(true);
    expect(first.milestones).toBe(1);

    const events = await c.history(ms!.id);
    const set = events.find((e) => e.kind === "date_set")!;
    expect(set).toMatchObject({ newDate: "2026-12-14", estimated: true, actorKind: "system" });
    expect(set.at.toISOString()).toBe("2026-11-26T21:00:00.000Z");
    // Scope at the date set: only the ticket created by that day, and marked estimated.
    const scope = (await c.scopes(ms!.id))[0]!;
    expect(scope).toMatchObject({ ticketCount: 1, totalPoints: 3, estimated: true });
    // Joins are estimated from ticket creation times, and the done day from its last finished ticket.
    expect(events.find((e) => e.kind === "joined" && e.ticketId === t1!.id)).toMatchObject({ estimated: true, at: old });
    expect(events.find((e) => e.kind === "joined" && e.ticketId === t2!.id)).toMatchObject({ estimated: true, at: newer });
    expect(events.find((e) => e.kind === "done")).toMatchObject({ estimated: true });
    expect(events.find((e) => e.kind === "done")!.at.toISOString()).toBe("2026-12-01T09:00:00.000Z");
    const members = await c.db.select().from(milestoneMembers).where(eq(milestoneMembers.milestoneId, ms!.id));
    expect(members).toHaveLength(2);
    expect(members.every((x) => x.estimated)).toBe(true);
    // The roadmap shows the estimated figures with the estimate marks, and added since the date set.
    const road = (await c.req("GET", "/api/roadmap?today=2026-11-20")).json() as Array<{ objectives: Array<{ milestones: Array<{ id: string; history: Record<string, unknown> }> }> }>;
    const row = road[0]!.objectives[0]!.milestones.find((x) => x.id === ms!.id)!;
    expect(row.history).toMatchObject({
      firstTargetDate: "2026-12-14",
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

  it("does not record a date set for a dateless milestone, then records its first date as fact when one is set", async () => {
    const c = await setup();
    const [ms] = await c.db.insert(milestones).values({ objectiveId: c.objective.id, title: "Dateless", targetDate: null }).returning();
    await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 1, title: "Old work", milestoneId: ms!.id, size: 2, systemState: "in_progress", createdAt: new Date("2026-11-20T09:00:00Z") } as never);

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

  it("records a ticket added after backfill to an empty milestone as fact, not an estimate", async () => {
    const c = await setup();
    const [ms] = await c.db.insert(milestones).values({ objectiveId: c.objective.id, title: "Empty old one", targetDate: daysFromToday(30) }).returning();
    await backfillMilestoneHistory(c.db);
    // No review-log match and no tickets, so nothing was written for it during the backfill.
    expect(await c.history(ms!.id)).toHaveLength(0);

    const ticket = await c.ticket("First one", { milestoneId: ms!.id, size: 3 });
    const joined = (await c.history(ms!.id)).filter((e) => e.kind === "joined" && e.ticketId === ticket.id);
    expect(joined).toHaveLength(1);
    expect(joined[0]).toMatchObject({ estimated: false, actorKind: "owner" });
  });
});
