import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { featureProgressText } from "@boss-man/shared";
import { features, reviewHolds, reviewRequests, runs, tickets } from "../src/db/schema.js";
import { makeApp, signIn, type TestApp } from "./helpers.js";

let t: TestApp | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

async function setup() {
  t = await makeApp();
  const { cookie } = await signIn(t);
  const req = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) => t!.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json();
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json();
  const feature = async (body: Record<string, unknown>) => (await req("POST", `/api/companies/${company.id}/features`, { title: "A feature", ...body })).json();
  const ticket = async (body: Record<string, unknown>) => (await req("POST", `/api/projects/${project.id}/tickets`, { title: "A ticket", ...body })).json();
  return { req, company, project, feature, ticket, db: t!.db };
}

describe("feature roadmap", () => {
  it("places features in Now, Next, Later and Released, grouped by objective with their milestones and progress", async () => {
    const c = await setup();
    const launch = (await c.req("POST", `/api/companies/${c.company.id}/objectives`, { title: "Launch the beta", priority: 1 })).json();
    const growth = (await c.req("POST", `/api/companies/${c.company.id}/objectives`, { title: "Grow revenue", priority: 2 })).json();
    const beta = (await c.req("POST", `/api/objectives/${launch.id}/milestones`, { title: "Beta", targetDate: "2026-12-01" })).json();

    // BOS-2682: tickets can't be filed on a released feature through the route, so the work is made first and the
    // feature kept in progress; going to released here releases it with its tickets already on it.
    const building = await c.feature({ title: "Dark mode", status: "in_progress", milestoneId: beta.id, rank: 2 });
    const planned = await c.feature({ title: "CSV export", status: "planned", objectiveId: growth.id });
    const idea = await c.feature({ title: "Mobile app", status: "idea" });
    const shipped = await c.feature({ title: "Sign-in", status: "released", objectiveId: launch.id });
    const dropped = await c.feature({ title: "Not this", status: "declined", objectiveId: launch.id });

    // BOS-2682: both tickets go on the feature while it is still in progress (a release takes the open one with it), and
    // the done one is created second so the feature is not released after the first (which would refuse the second).
    await c.ticket({ title: "Persist the choice", featureId: building.id, state: "in_progress" });
    await c.ticket({ title: "Build the toggle", featureId: building.id, milestoneId: beta.id, state: "done" });

    const board = (await c.req("GET", "/api/roadmap/features")).json();
    const [co] = board.filter((x: { id: string }) => x.id === c.company.id);
    const byTitle = (title: string) => co.features.find((f: { title: string }) => f.title === title);

    expect(byTitle("Dark mode")).toMatchObject({
      column: "now",
      rank: 2,
      objective: { id: launch.id, title: "Launch the beta", priority: 1 },
      tickets: { total: 2, done: 1 },
      milestones: [{ id: beta.id, title: "Beta", targetDate: "2026-12-01" }],
    });
    expect(byTitle("CSV export")).toMatchObject({ column: "next", objective: { id: growth.id, priority: 2 } });
    expect(byTitle("Mobile app")).toMatchObject({ column: "later", objective: null });
    expect(byTitle("Sign-in")).toMatchObject({ column: "released" });
    // Declined features are not on the roadmap at all.
    expect(byTitle("Not this")).toBeUndefined();

    // A pin moves a feature between columns, and clearing it follows the status again.
    expect((await c.req("PATCH", `/api/features/${idea.id}`, { horizon: "now" })).json().horizon).toBe("now");
    expect((await c.req("GET", "/api/roadmap/features")).json().find((x: { id: string }) => x.id === c.company.id).features.find((f: { id: string }) => f.id === idea.id).column).toBe("now");
    expect((await c.req("PATCH", `/api/features/${idea.id}`, { horizon: null })).json().horizon).toBeNull();
    expect((await c.req("GET", "/api/roadmap/features")).json().find((x: { id: string }) => x.id === c.company.id).features.find((f: { id: string }) => f.id === idea.id).column).toBe("later");
  });

  it("BOS-3632: a feature being built shows under Now even when pinned to Next, with no horizon write", async () => {
    const c = await setup();
    const building = await c.feature({ title: "Dark mode", status: "in_progress", horizon: "next" });
    const board = (await c.req("GET", "/api/roadmap/features")).json();
    const [co] = board.filter((x: { id: string }) => x.id === c.company.id);
    expect(co.features.find((f: { id: string }) => f.id === building.id)).toMatchObject({ column: "now" });
    // The stored horizon is untouched: no write was made to force the column.
    expect((await t!.db.select().from(features).where(eq(features.id, building.id)))[0]!.horizon).toBe("next");
  });

  it("keeps a public summary and a show-publicly switch, off by default and never on without a summary", async () => {
    const c = await setup();
    const f = await c.feature({ title: "Dark mode" });
    expect(f).toMatchObject({ publicSummary: null, showPublicly: false });

    // Switching it on without a summary is refused.
    expect((await c.req("PATCH", `/api/features/${f.id}`, { showPublicly: true })).statusCode).toBe(422);
    expect((await c.req("POST", `/api/companies/${c.company.id}/features`, { title: "No summary", showPublicly: true })).statusCode).toBe(422);

    const saved = (await c.req("PATCH", `/api/features/${f.id}`, { publicSummary: "  A choice of light and dark themes.  " })).json();
    expect(saved.publicSummary).toBe("A choice of light and dark themes.");
    expect((await c.req("PATCH", `/api/features/${f.id}`, { showPublicly: true })).json().showPublicly).toBe(true);
    // Clearing the summary while it is shown is refused until the switch goes off.
    expect((await c.req("PATCH", `/api/features/${f.id}`, { publicSummary: null })).statusCode).toBe(422);
    expect((await c.req("PATCH", `/api/features/${f.id}`, { showPublicly: false })).json().showPublicly).toBe(false);
    expect((await c.req("PATCH", `/api/features/${f.id}`, { publicSummary: null })).json().publicSummary).toBeNull();
  });

  // The YYYY-MM-DD pattern let 2026-02-30 through to Postgres, which refused it with a 500 (BOS-1968).
  it("refuses a date that doesn't exist with a plain 400, and still takes a real one like 29 February in a leap year", async () => {
    const c = await setup();
    const goal = (await c.req("POST", `/api/companies/${c.company.id}/objectives`, { title: "Launch", priority: 1 })).json();
    const plain = "That date doesn't exist. Use YYYY-MM-DD.";
    const refused = async (res: Promise<{ statusCode: number; json: () => { error: string; message: string } }>) => {
      const r = await res;
      expect(r.statusCode).toBe(400);
      expect(r.json().message).toContain(plain);
    };

    await refused(c.req("POST", `/api/objectives/${goal.id}/milestones`, { title: "Beta", targetDate: "2026-02-30" }));
    await refused(c.req("POST", `/api/objectives/${goal.id}/milestones`, { title: "Beta", targetDate: "2026-13-01" }));
    const beta = (await c.req("POST", `/api/objectives/${goal.id}/milestones`, { title: "Beta", targetDate: "2028-02-29" })).json();
    expect(beta.targetDate).toBe("2028-02-29");
    await refused(c.req("PATCH", `/api/milestones/${beta.id}`, { targetDate: "2027-02-29" }));
    await refused(c.req("GET", "/api/roadmap?today=2026-04-31"));

    await refused(c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Due never", dueDate: "2026-02-30" }));
    const tk = await c.ticket({ dueDate: "2026-02-28" });
    expect(tk.dueDate).toBe("2026-02-28");
    await refused(c.req("PATCH", `/api/tickets/${tk.id}`, { dueDate: "2026-06-31" }));
    const leap = await c.req("PATCH", `/api/tickets/${tk.id}`, { dueDate: "2028-02-29" });
    expect(leap.statusCode).toBe(200);
    expect(leap.json().dueDate).toBe("2028-02-29");

    // A wrong shape still gets the format hint, not the "doesn't exist" one.
    const shape = await c.req("PATCH", `/api/tickets/${tk.id}`, { dueDate: "30/02/2026" });
    expect(shape.statusCode).toBe(400);
    expect(shape.json().message).toContain("Use YYYY-MM-DD");
    expect(shape.json().message).not.toContain("doesn't exist");
  });

  it("BOS-4379: counts tickets by stage and names what holds approved work, on the feature card and its milestone list", async () => {
    const c = await setup();
    const objective = (await c.req("POST", `/api/companies/${c.company.id}/objectives`, { title: "Coherence", priority: 1 })).json();
    const milestone = (await c.req("POST", `/api/objectives/${objective.id}/milestones`, { title: "Week 1", targetDate: "2026-12-31" })).json();
    const feature = await c.feature({ title: "Efficiency", status: "in_progress", milestoneId: milestone.id });
    const held = await c.ticket({ title: "Approved and held", featureId: feature.id, milestoneId: milestone.id });
    const building = await c.ticket({ title: "Being built", featureId: feature.id });
    const fix = await c.ticket({ title: "Fix the merge check" });
    await c.db.update(tickets).set({ fixesMergeCheck: true, systemState: "in_progress" }).where(eq(tickets.id, fix.id));
    await c.db.update(tickets).set({ systemState: "review", branch: "bossman/held" }).where(eq(tickets.id, held.id));
    await c.db.insert(reviewRequests).values({ ticketId: held.id, kind: "code", round: 1, seq: 0, status: "approved" });
    await c.db.insert(reviewHolds).values({ ticketId: held.id, reason: "held behind the merge-check fixes", status: "open" });
    await c.db.update(tickets).set({ systemState: "in_progress", branch: "bossman/building" }).where(eq(tickets.id, building.id));

    const board = (await c.req("GET", "/api/roadmap/features")).json();
    const got = board.find((x: { id: string }) => x.id === c.company.id).features.find((f: { id: string }) => f.id === feature.id);
    expect(got.progress).toMatchObject({ total: 2, done: 0, approved: 1, building: 1, held: "held behind the merge-check fixes" });
    expect(featureProgressText(got.progress)).toBe("1 approved, waiting to merge · held behind the merge-check fixes · 1 being built · 0 of 2 done");
    expect(got.milestones[0].progress).toMatchObject({ total: 2, done: 0, approved: 1, building: 1, held: "held behind the merge-check fixes" });
    expect(featureProgressText(got.milestones[0].progress)).toBe("1 approved, waiting to merge · held behind the merge-check fixes · 1 being built · 0 of 2 done");
  });

  it("BOS-4379: says Not started only when no ticket has a branch or a run", async () => {
    const c = await setup();
    const feature = await c.feature({ title: "Not begun", status: "planned" });
    const a = await c.ticket({ title: "Backlog one", featureId: feature.id });
    const b = await c.ticket({ title: "Backlog two", featureId: feature.id });
    const read = async () => {
      const board = (await c.req("GET", "/api/roadmap/features")).json();
      return board.find((x: { id: string }) => x.id === c.company.id).features.find((f: { id: string }) => f.id === feature.id);
    };
    let got = await read();
    expect(got.progress).toMatchObject({ total: 2, done: 0, notStarted: 2, building: 0 });
    expect(featureProgressText(got.progress)).toBe("Not started");

    // A branch on one ticket and a run on the other mean the work has started.
    await c.db.update(tickets).set({ branch: "bossman/one" }).where(eq(tickets.id, a.id));
    await c.db.insert(runs).values({ companyId: c.company.id, ticketId: b.id });
    got = await read();
    expect(got.progress).toMatchObject({ total: 2, done: 0, building: 2, notStarted: 0 });
    expect(featureProgressText(got.progress)).toBe("2 being built · 0 of 2 done");
  });
});
