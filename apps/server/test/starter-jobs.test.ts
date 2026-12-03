import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { STARTER_JOBS } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, tickets, wikiPages, wakes } from "../src/db/schema.js";

// BOS-3264: the role that does each starter regular job is hired, so the job's standing ticket is made with its schedule
// (BOS-3263), and where the job keeps a log, the log's wiki page. Once per company, and only for a company that picked a
// purpose (a company with none is an existing one and is left alone).

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const company = async (name: string) => {
    const r = (await req("POST", "/api/companies", { name })).json() as { company: { id: string }; ceo: { id: string } };
    return { id: r.company.id, ceoId: r.ceo.id };
  };
  const project = async (companyId: string, name = "Main") => (await req("POST", `/api/companies/${companyId}/projects`, { name })).json() as { id: string };
  const purpose = (companyId: string, p: string) => req("PATCH", `/api/companies/${companyId}`, { purpose: p });
  // The starter team runs on the CEO's setup, so the CEO is given a funding source first.
  const hireStarterTeam = async (co: { id: string; ceoId: string }, roleIds: string[]) => {
    const f = (await req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    await req("PATCH", `/api/agents/${co.ceoId}`, { agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: f.id });
    return req("POST", `/api/companies/${co.id}/starter-team`, { roleIds });
  };
  const jobs = (companyId: string) => db.select().from(tickets).where(eq(tickets.companyId, companyId));
  const agentIdOf = async (companyId: string, template: string) => (await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.template, template))))[0]?.id;
  return { ...built, db, close, req, company, project, purpose, hireStarterTeam, jobs, agentIdOf };
}

const byTitle = <T extends { title: string }>(rows: T[], start: string): T[] => rows.filter((t) => t.title.startsWith(start));

describe("starter regular jobs (BOS-3264)", () => {
  it("makes nothing for a company with no purpose, even with a project and a CEO", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Old Co");
    await c.project(co.id);
    expect(await c.jobs(co.id)).toEqual([]);
  });

  it("gives the CEO the monthly spend check and the weekly cock-ups review, with its log page, when the purpose is picked", async () => {
    const c = (ctx = await setup());
    const co = await c.company("New Co");
    await c.project(co.id);
    expect((await c.purpose(co.id, "code")).statusCode).toBe(200);
    const rows = await c.jobs(co.id);
    expect(rows.map((t) => t.title).sort()).toEqual(["Monthly spend check", "Weekly cock-ups review"]);
    const spend = rows.find((t) => t.title === "Monthly spend check")!;
    expect(spend).toMatchObject({ assigneeAgentId: co.ceoId, recurring: true, recurPaused: false, systemState: "backlog", noCode: true, recurSchedule: { kind: "monthly", day: 1, time: "09:00" } });
    expect(spend.recurNextAt).toBeInstanceOf(Date);
    const cockUps = rows.find((t) => t.title === "Weekly cock-ups review")!;
    expect(cockUps).toMatchObject({ assigneeAgentId: co.ceoId, recurSchedule: { kind: "weekly", weekday: 1, time: "09:00" } });
    // The ticket says what the job does and links the log page, which exists and says how to add an entry.
    expect(cockUps.body).toContain("What this job does");
    expect(cockUps.body).toContain("[[engineering/cock-ups-log]]");
    const [page] = await c.db.select().from(wikiPages).where(and(eq(wikiPages.companyId, co.id), eq(wikiPages.slug, "engineering/cock-ups-log")));
    expect(page!.body).toContain("## Log");
    // Nobody is woken for a parked job: the first reopening wakes its assignee.
    expect(await c.db.select().from(wakes).where(eq(wakes.agentId, co.ceoId))).toEqual([]);
  });

  it("gives the Product Manager the 48-hour feature review with its log and the 72-hour milestone review, and hands the cock-ups review to the senior developer, once", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Code Co");
    await c.project(co.id);
    await c.purpose(co.id, "code");
    expect((await c.hireStarterTeam(co, ["product-manager", "senior-developer"])).statusCode).toBe(200);
    const rows = await c.jobs(co.id);
    expect(rows.map((t) => t.title).sort()).toEqual(["Feature review (every 48 hours)", "Milestone review (every 72 hours)", "Monthly spend check", "Weekly cock-ups review"]);
    const pm = await c.agentIdOf(co.id, "product-manager");
    const senior = await c.agentIdOf(co.id, "senior-dev");
    expect(pm && senior).toBeTruthy();
    expect(byTitle(rows, "Feature review")[0]).toMatchObject({ assigneeAgentId: pm, recurSchedule: { kind: "hours", every: 48 } });
    expect(byTitle(rows, "Milestone review")[0]).toMatchObject({ assigneeAgentId: pm, recurSchedule: { kind: "hours", every: 72 } });
    expect(byTitle(rows, "Weekly cock-ups")[0]!.assigneeAgentId).toBe(senior);
    expect(byTitle(rows, "Monthly spend")[0]!.assigneeAgentId).toBe(co.ceoId);
    expect((await c.db.select().from(wikiPages).where(and(eq(wikiPages.companyId, co.id), eq(wikiPages.slug, "product/feature-review-log")))).length).toBe(1);
    // Pressing the card again, or adding another project, makes no second copy; a job the owner closed does not come back.
    await c.db.update(tickets).set({ systemState: "done", outcome: "cancelled" }).where(and(eq(tickets.companyId, co.id), eq(tickets.title, "Monthly spend check")));
    await c.hireStarterTeam(co, ["product-manager", "senior-developer"]);
    await c.project(co.id, "Second");
    expect((await c.jobs(co.id)).length).toBe(4);
  });

  it("a company with no Product Manager has the spend check and cock-ups review only; hiring one later adds the two reviews", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Late PM Co");
    await c.project(co.id);
    await c.purpose(co.id, "code");
    expect((await c.jobs(co.id)).length).toBe(2);
    expect((await c.hireStarterTeam(co, ["product-manager"])).statusCode).toBe(200);
    const rows = await c.jobs(co.id);
    expect(rows.map((t) => t.title).sort()).toEqual(["Feature review (every 48 hours)", "Milestone review (every 72 hours)", "Monthly spend check", "Weekly cock-ups review"]);
    // The CEO keeps the cock-ups review while there is no senior developer.
    expect(byTitle(rows, "Weekly cock-ups")[0]!.assigneeAgentId).toBe(co.ceoId);
  });

  it("waits for a project: a purpose picked first makes the jobs when the first project is added", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Docs Co");
    await c.purpose(co.id, "documents");
    expect(await c.jobs(co.id)).toEqual([]);
    await c.project(co.id);
    expect((await c.jobs(co.id)).map((t) => t.title).sort()).toEqual(["Monthly spend check", "Weekly cock-ups review"]);
  });

  it("names no company or person in any job's words, and every log link points at a page the job makes", () => {
    for (const j of STARTER_JOBS) {
      expect(`${j.title} ${j.body} ${j.log?.intro ?? ""}`).not.toMatch(/Boss Man Co|HolidayHours|Morph|Florence|Brains|Zebedee|Dougal|BOS-\d+/);
      expect(j.body.includes("{log}")).toBe(!!j.log);
    }
  });
});
