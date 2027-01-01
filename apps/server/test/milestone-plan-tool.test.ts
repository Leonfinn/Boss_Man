// BOS-2627: the CEO records the plan line for a milestone the owner put in their hands with the roadmap tool (set_plan),
// and the owner's roadmap reads it back under the milestone's reason. Only for a milestone that is At risk or Late and that
// the CEO manages, so a plan can't appear where nothing explains it. The roadmap list shows each milestone's status and plan.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { issueRunToken } from "../src/mcp.js";
import { decisions, milestones, milestoneScopes, ticketDependencies, tickets as ticketsTable, wikiPages } from "../src/db/schema.js";
import { milestoneDateService } from "../src/services/milestone-date.js";
import { record } from "../src/services/activity.js";
import { backfillMilestoneHistory } from "../src/services/milestone-history.js";
import { eq } from "drizzle-orm";
import { makeApp, signIn, type TestApp } from "./helpers.js";
import { daysFromToday } from "./helpers/today.js";

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const built: TestApp = await makeApp();
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const { cookie } = await signIn(built);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co", ceo: { name: "Chief", agentKind: "claude", model: "claude-opus-5-5" } })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  // A milestone that is Late on the read date: its date has passed with work left. Both come from the same clock.
  const today = daysFromToday(0);
  const targetDate = daysFromToday(-6);
  const objective = (await req("POST", `/api/companies/${company.id}/objectives`, { title: "Ship it", priority: 1 })).json() as { id: string };
  const milestone = (await req("POST", `/api/objectives/${objective.id}/milestones`, { title: "Launch", targetDate })).json() as { id: string };
  await req("POST", `/api/projects/${project.id}/tickets`, { title: "Done work", milestoneId: milestone.id, state: "done" });
  await req("POST", `/api/projects/${project.id}/tickets`, { title: "Left to build", milestoneId: milestone.id, state: "in_progress" });
  return { ...built, cookie, base, req, company, ceo, objective, milestone, project, targetDate, today };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.close();
});

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");

async function agent() {
  const token = await issueRunToken(ctx.db, { companyId: ctx.company.id, agentId: ctx.ceo.id, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return c;
}

const readMilestone = async (today = ctx.today) => (await ctx.req("GET", `/api/roadmap?today=${today}`)).json()[0].objectives[0].milestones[0] as { status: string; ceoPlan: string | null; ceoManagesRisk: boolean };

describe("the CEO's plan for a milestone (BOS-2627)", () => {
  it("set_plan is refused on a milestone the CEO doesn't manage, so a plan only lands where a wake explains it", async () => {
    const c = await agent();
    const res = await c.callTool({ name: "roadmap", arguments: { action: "set_plan", milestoneId: ctx.milestone.id, plan: "Move the rest to next week.", reason: "Planning the milestone." } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/CEO manages at risk/);
    expect((await readMilestone()).ceoPlan).toBeNull();
    await c.close();
  });

  it("set_plan records the line, list shows it with the status, and null clears it", async () => {
    const c = await agent();
    await ctx.req("PATCH", `/api/milestones/${ctx.milestone.id}`, { ceoManagesRisk: true });
    expect((await readMilestone()).status).toBe("late");
    const res = await c.callTool({ name: "roadmap", arguments: { action: "set_plan", milestoneId: ctx.milestone.id, plan: "Move the rest to next week and ship the smaller part.", reason: "Planning the milestone." } });
    expect(textOf(res)).toMatch(/Recorded the plan/);
    expect(res.isError).not.toBe(true);
    expect((await readMilestone()).ceoPlan).toBe("Move the rest to next week and ship the smaller part.");
    // The list carries it, so the CEO can see what is already planned.
    const listed = JSON.parse(textOf(await c.callTool({ name: "roadmap", arguments: { action: "list" } }))) as Array<{ milestones: Array<{ id: string; status: string; ceoPlan: string | null }> }>;
    expect(listed[0]!.milestones[0]).toMatchObject({ id: ctx.milestone.id, status: "late", ceoPlan: "Move the rest to next week and ship the smaller part." });
    const cleared = await c.callTool({ name: "roadmap", arguments: { action: "set_plan", milestoneId: ctx.milestone.id, plan: null, reason: "No remedy needed." } });
    expect(cleared.isError).not.toBe(true);
    expect((await readMilestone()).ceoPlan).toBeNull();
    await c.close();
  });

  it.each(["done", "dropped"])("keeps completed milestone history when the objective is %s", async (status) => {
    const [left] = await ctx.db.select().from(ticketsTable).where(eq(ticketsTable.systemState, "in_progress"));
    expect((await ctx.req("POST", `/api/tickets/${left!.id}/state`, { state: "done" })).statusCode).toBe(200);
    expect((await ctx.req("PATCH", `/api/objectives/${ctx.objective.id}`, { status })).statusCode).toBe(200);
    const page = (await ctx.req("GET", "/api/roadmap?closed=1")).json()[0].objectives[0].milestones[0];
    expect(page).toMatchObject({ id: ctx.milestone.id, status: "done", history: { firstTargetDate: ctx.targetDate, doneAt: expect.any(String) } });
    const c = await agent();
    try {
      const list = JSON.parse(textOf(await c.callTool({ name: "roadmap", arguments: { action: "list" } })));
      expect(list[0].milestones[0]).toMatchObject({ id: page.id, status: "done", history: { ...page.history, addedSince: null } });
    } finally {
      await c.close();
    }
  });

  it("counts a ticket under its feature only after clearing its direct link to a hidden milestone", async () => {
    const o = (await ctx.req("POST", `/api/companies/${ctx.company.id}/objectives`, { title: "Next release", priority: 2 })).json();
    const m = (await ctx.req("POST", `/api/objectives/${o.id}/milestones`, { title: "Search" })).json();
    const feature = (await ctx.req("POST", `/api/companies/${ctx.company.id}/features`, { title: "Search box", milestoneId: m.id })).json();
    const ticket = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, {
      title: "Search ranking", featureId: feature.id, milestoneId: ctx.milestone.id, size: 3,
    })).json();
    expect((await ctx.req("PATCH", `/api/milestones/${m.id}`, { targetDate: daysFromToday(30) })).statusCode).toBe(200);
    expect((await ctx.req("PATCH", `/api/objectives/${ctx.objective.id}`, { status: "done" })).statusCode).toBe(200);
    const c = await agent();
    const check = async (addedSince: object) => {
      const list = JSON.parse(textOf(await c.callTool({ name: "roadmap", arguments: { action: "list" } })));
      const page = async (query: string) => (await ctx.req("GET", "/api/roadmap" + query)).json()[0].objectives;
      for (const rows of [await page(""), await page("?closed=1"), list]) {
        const row = rows.find((r: { id: string }) => r.id === o.id).milestones[0];
        expect(row).toMatchObject({ id: m.id, history: { scope: { ticketCount: 0, points: 0 }, addedSince } });
      }
    };
    try {
      await check({ count: 0, points: 0, tickets: [] });
      expect((await ctx.req("PATCH", `/api/tickets/${ticket.id}`, { milestoneId: null })).statusCode).toBe(200);
      await check({ count: 1, points: 3, tickets: [{ id: ticket.id, points: 3 }] });
    } finally {
      await c.close();
    }
  });

  it.each(["PATCH", "approval"])("keeps both changes when replacing a cleared legacy target via %s", async (via) => {
    const oldDate = daysFromToday(10);
    const targetDate = daysFromToday(20);
    const [ms] = await ctx.db.insert(milestones).values({ objectiveId: ctx.objective.id, title: "Earlier launch", targetDate: oldDate }).returning();
    const id = ms!.id;
    await backfillMilestoneHistory(ctx.db);
    const edit = (date: string | null, reason: string) => ctx.req("PATCH", `/api/milestones/${id}`, { targetDate: date, reason });
    expect((await edit(null, "Supplier delayed")).statusCode).toBe(200);
    const reason = "Supplier confirmed delivery";
    if (via === "PATCH") {
      expect((await edit(targetDate, reason)).statusCode).toBe(200);
    } else {
      const svc = milestoneDateService(ctx.db, { wake: async () => undefined, now: () => new Date() });
      const result = await svc.answered({ type: "milestone_date", milestoneId: id, milestoneTitle: ms!.title,
        oldTargetDate: null, targetDate, reason }, ctx.company.id, "Approve", { raisedByAgentId: null, question: "Set date?" });
      expect(result.applied).toBe(true);
    }
    await backfillMilestoneHistory(ctx.db);
    const c = await agent();
    try {
      const list = JSON.parse(textOf(await c.callTool({ name: "roadmap", arguments: { action: "list" } })));
      const page = (await ctx.req("GET", "/api/roadmap")).json()[0].objectives;
      for (const objectives of [list, page]) {
        const row = objectives[0].milestones.find((m: { id: string }) => m.id === id);
        expect(row.history).toMatchObject({
          dateSetAt: null, firstTargetDate: null,
          dateChanges: [
            { oldDate, newDate: null, who: "the owner", reason: "Supplier delayed", estimated: false },
            { oldDate: null, newDate: targetDate, who: "the owner", reason, estimated: false },
          ],
          scope: { kind: "date_change", estimated: false },
        });
      }
      const scopes = await ctx.db.select().from(milestoneScopes).where(eq(milestoneScopes.milestoneId, id));
      expect(scopes.map(s => s.kind)).toEqual(["date_change", "date_change"]);
    } finally {
      await c.close();
    }
  });

  it("keeps the CEO's explicit move on both reads across restarts without inferring it from risk management", async () => {
    const date = (offset: number) => new Date(daysFromToday(offset) + "T21:00:00Z").toUTCString().slice(5, 16);
    const oldDate = daysFromToday(14);
    const newDate = daysFromToday(3);
    const cases = [
      { title: "Ready for anyone to install", note: `the CEO moved it from ${date(14).slice(0, 6)} and manages its risk`, who: "the CEO" },
      { title: "Public beta", note: "CEO manages risk", who: null },
      { title: "Release", note: `the CEO moved it from ${date(12).slice(0, 6)}`, who: null },
    ];
    await ctx.db.insert(milestones).values(cases.map(({ title }) => ({ objectiveId: ctx.objective.id, title, targetDate: newDate })));
    await ctx.db.insert(wikiPages).values({
      companyId: ctx.company.id, slug: "product/milestone-review-log", title: "Reviews",
      body: [
        `### Review 2: ${date(-5)}, 21:00 UTC`,
        ...cases.map(({ title }) => `| ${title} | ${date(14).slice(0, 6)} | On track (CEO manages risk) |`),
        `### Review 3: ${date(-2)}, 21:00 UTC`,
        ...cases.map(({ title, note, who }) => `| ${title} | ${date(3).slice(0, 6)} (${note}) | At risk | ${who ? "the CEO set this date, so I left it." : ""} |`),
      ].join("\n"),
    });
    const c = await agent();
    try {
      for (const applied of [true, false]) {
        expect((await backfillMilestoneHistory(ctx.db)).applied).toBe(applied);
        const list = JSON.parse(textOf(await c.callTool({ name: "roadmap", arguments: { action: "list" } })));
        const page = (await ctx.req("GET", "/api/roadmap")).json()[0].objectives;
        for (const objectives of [list, page]) {
          for (const { title, who } of cases) {
            const row = objectives[0].milestones.find((m: { title: string }) => m.title === title);
            expect(row.history.dateChanges).toMatchObject([{ oldDate, newDate, who, estimated: true }]);
          }
        }
      }
    } finally {
      await c.close();
    }
  });

  it.each(["short bullet", "comma", "parentheses", "new row", "activity", "empty"])("keeps the first target (%s) on both reads across restarts", async (format) => {
    const date = (offset: number) => new Date(daysFromToday(offset) + "T21:05:00Z");
    const heading = (offset: number) => date(offset).toUTCString().slice(5, 16) + ", 21:05 UTC";
    const name = "People find the app in search";
    const title = name + ": weekly reports";
    const day = date(10).toUTCString().slice(5, 11);
    const first = {
      "short bullet": `- **${name} (${day}): realistic, 14 points left.**`,
      comma: `- New milestone "${title}", ${day}, Launch public beta, Next.`,
      parentheses: `- New milestone "${title}" (Launch public beta, Now, ${day}).`,
      "new row": `| **New:** ${name} | ${day} | (new) | ${daysFromToday(15)} |`,
    }[format];
    const targetDate = daysFromToday(10);
    const [ms] = await ctx.db.insert(milestones).values({ objectiveId: ctx.objective.id, title, targetDate }).returning();
    if (format === "activity" || format === "empty") {
      await record(ctx.db, { companyId: ctx.company.id, kind: "roadmap", at: date(-5),
        summary: `Chief added the milestone "${title}" (${targetDate}) under "Ship it": Start tracking` });
    }
    const [added] = format === "empty" ? [] : await ctx.db.insert(ticketsTable).values({
      companyId: ctx.company.id, projectId: ctx.project.id, number: 3, title: "Between reviews",
      milestoneId: ms!.id, size: 3, createdAt: date(-4), stateChangedAt: date(-4), systemState: "in_progress",
    }).returning();
    if (format !== "empty") await ctx.db.insert(wikiPages).values({
      companyId: ctx.company.id, slug: "product/milestone-review-log", title: "Milestone review log",
      body: [
        ...(first ? [`### Review 5: ${heading(-5)}`, first] : []),
        `### Review 6: ${heading(-2)}`,
        `| ${name} | ${targetDate} | On track |`,
      ].join("\n"),
    });
    const c = await agent();
    try {
      for (const applied of [true, false]) {
        expect((await backfillMilestoneHistory(ctx.db)).applied).toBe(applied);
        const list = JSON.parse(textOf(await c.callTool({ name: "roadmap", arguments: { action: "list" } })));
        const page = (await ctx.req("GET", "/api/roadmap")).json()[0].objectives;
        for (const objectives of [list, page]) {
          const row = objectives[0].milestones.find((m: { id: string }) => m.id === ms!.id);
          expect(row.history).toMatchObject({
            dateSetAt: date(-5).toISOString(), dateSetEstimated: true, firstTargetDate: targetDate, dateChanges: [],
            scope: { at: date(-5).toISOString(), estimated: true, ticketCount: 0, points: 0 },
            addedSince: added ? { count: 1, points: 3, tickets: [{ id: added.id }] } : { count: 0, points: 0, tickets: [] },
          });
        }
      }
    } finally {
      await c.close();
    }
  });

  it.each(["before", "after"])("lists confirmed additions %s recovery until departure or a date reset", async (when) => {
    const [ms] = await ctx.db.insert(milestones).values({ objectiveId: ctx.objective.id, title: "Earlier launch", targetDate: daysFromToday(30) }).returning();
    if (when === "after") await backfillMilestoneHistory(ctx.db);
    const ticket = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "New work", milestoneId: ms!.id, size: 3 })).json();
    await backfillMilestoneHistory(ctx.db);
    const c = await agent();
    const check = async (expected: object) => {
      const list = JSON.parse(textOf(await c.callTool({ name: "roadmap", arguments: { action: "list" } })));
      const page = (await ctx.req("GET", "/api/roadmap")).json()[0].objectives;
      for (const objectives of [list, page]) {
        expect(objectives[0].milestones).toContainEqual(expect.objectContaining({ id: ms!.id, history: expect.objectContaining(expected) }));
      }
    };
    try {
      const unknown = { dateSetAt: null, firstTargetDate: null, scope: null };
      const addition = { ...unknown, addedSince: expect.objectContaining({ partial: true, count: 1, points: 3, tickets: [expect.objectContaining({ id: ticket.id })] }) };
      await check(addition);
      const move = (milestoneId: string | null) => ctx.req("PATCH", `/api/tickets/${ticket.id}`, { milestoneId });
      await move(null);
      await check({ ...unknown, addedSince: null });
      await move(ms!.id);
      await check(addition);
      await ctx.req("PATCH", `/api/milestones/${ms!.id}`, { targetDate: daysFromToday(40) });
      await check({ scope: expect.objectContaining({ ticketCount: 1, points: 3 }), addedSince: { count: 0, points: 0, tickets: [] } });
    } finally {
      await c.close();
    }
  });

  it("BOS-4925: roadmap list shows each milestone's history, its scope at date set and the tickets and points added since", async () => {
    await ctx.db.update(ticketsTable).set({ size: 3 }).where(eq(ticketsTable.companyId, ctx.company.id));
    const c = await agent();
    const listed = JSON.parse(textOf(await c.callTool({ name: "roadmap", arguments: { action: "list" } }))) as Array<{ milestones: Array<{ id: string; history: { dateSetAt: string | null; firstTargetDate: string | null; dateSetEstimated: boolean; scope: { ticketCount: number; points: number; estimated: boolean } | null; addedSince: { count: number; points: number; tickets: Array<{ ref: string; points: number }> } | null } }> }>;
    const m = listed.flatMap((o) => o.milestones).find((x) => x.id === ctx.milestone.id)!;
    expect(m.history.dateSetAt).toEqual(expect.any(String));
    expect(m.history.firstTargetDate).toBe(ctx.targetDate);
    expect(m.history.dateSetEstimated).toBe(false);
    expect(m.history.scope).toMatchObject({ ticketCount: 0, points: 0, estimated: false });
    expect(m.history.addedSince).toMatchObject({ count: 2, points: 6 });
    expect(m.history.addedSince!.tickets.every((t) => t.points === 3)).toBe(true);
    await c.close();
  });

  it("set_plan is accepted on a milestone At risk only because a ticket waits on the owner's card, as list shows it (BOS-2627)", async () => {
    const c = await agent();
    const o = (await ctx.req("POST", `/api/companies/${ctx.company.id}/objectives`, { title: "Owner waits", priority: 2 })).json() as { id: string };
    // BOS-3564: due a year out from now, so the only reason for At risk is the open card (a literal date would expire).
    const m = (await ctx.req("POST", `/api/objectives/${o.id}/milestones`, { title: "Card bound", targetDate: daysFromToday(365) })).json() as { id: string };
    const made = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Waiting on the owner", milestoneId: m.id, state: "ready" })).json() as { id: string };
    await ctx.db.update(ticketsTable).set({ size: 1 }).where(eq(ticketsTable.id, made.id));
    const [d] = await ctx.db.insert(decisions).values({ companyId: ctx.company.id, kind: "question", question: "Do it this way?", options: ["Yes", "No"], recommendedOption: "Yes", raisedByAgentId: ctx.ceo.id }).returning();
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: made.id, blockerDecisionId: d!.id });
    await ctx.req("PATCH", `/api/milestones/${m.id}`, { ceoManagesRisk: true });
    const listed = JSON.parse(textOf(await c.callTool({ name: "roadmap", arguments: { action: "list" } }))) as Array<{ milestones: Array<{ id: string; status: string }> }>;
    expect(listed.flatMap((x) => x.milestones).find((x) => x.id === m.id)?.status).toBe("at_risk");
    const res = await c.callTool({ name: "roadmap", arguments: { action: "set_plan", milestoneId: m.id, plan: "Ask the owner for a yes on the card.", reason: "Planning the milestone." } });
    expect(res.isError).not.toBe(true);
    expect(textOf(res)).toMatch(/Recorded the plan/);
    await c.close();
  });
});
