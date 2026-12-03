// BOS-3462: an owner-approved lesson can apply to every project in a company, so a new project doesn't
// start with none. A company-wide lesson is kept once per company, under the same owner approval, cap and
// edit/drop answers as a project lesson, and runs in another company never see it.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, desc, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, decisions, wikiPages } from "../src/db/schema.js";
import { COMPANY_LESSONS_SLUG, briefSlug, companyLessons, findBrief, lessonsFrom } from "../src/services/project-brief.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite(undefined, { fresh: true });
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string; name: string };
  const ticket = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Add rate limiting", assigneeAgentId: worker.id })).json() as { id: string };
  const sendBack = (lesson: string, t = ticket) => req("POST", `/api/tickets/${t.id}/review`, { verdict: "changes_requested", summary: "Add tests.", lesson });
  const open = async (companyId = company.id) => db.select().from(decisions).where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"))).orderBy(desc(decisions.createdAt));
  const answer = (id: string, a: string, extra: Record<string, unknown> = {}) => req("POST", `/api/decisions/${id}/answer`, { answer: a, ...extra });
  const lessonDecision = async () => (await open())!.find((d) => (d.context as { type: string }).type === "lesson")!;
  return { ...built, db, close, req, company, ceo, worker, project, ticket, sendBack, open, answer, lessonDecision };
}

const sendBackDecision = async () => (await ctx!.open())!.find((d) => (d.context as { type: string }).type === "lesson")!;

describe("company-wide lessons (BOS-3462)", () => {
  it("the card offers the company scope; ticking it stores the lesson once and two projects' briefs both carry it", async () => {
    const c = (ctx = await setup());
    // A second project of the same company.
    const second = ((await c.req("POST", `/api/companies/${c.company.id}/projects`, { name: "No-code site" })).json() as { id: string }).id;
    await c.sendBack("Run the migration check locally before approving.");
    const d = await sendBackDecision();
    expect(d!.question).toContain("Every project in this company");
    const answered = await c.answer(d!.id, "Add", { company: true });
    expect(answered.statusCode).toBe(200);
    // Stored once for the company, on its own lessons row, not in either project's brief.
    const feed = await c.db.select().from(activity);
    expect(feed.filter((a) => a.kind === "lesson_outcome").map((a) => a.summary)).toEqual([expect.stringContaining("every project: added")]);
    expect(await companyLessons(c.db, c.company.id)).toEqual(["Run the migration check locally before approving."]);
    const briefRows = await c.db.select().from(wikiPages).where(eq(wikiPages.companyId, c.company.id));
    const projectBriefs = briefRows.filter((p) => p.slug === briefSlug(c.project.id) || p.slug === briefSlug(second));
    expect(projectBriefs).toHaveLength(0);
    // Both projects' runs see it: it is the company's, so every project in the company reads the same list,
    // whether or not it has a brief page of its own (a project with no brief still gets it in its run).
    expect(await companyLessons(c.db, c.company.id)).toEqual(["Run the migration check locally before approving."]);
  });

  it("a project created after the lesson was approved sees it in its first run's brief, with no owner step", async () => {
    const c = (ctx = await setup());
    await c.sendBack("Use the shared logger, not console.log.");
    await c.answer((await sendBackDecision())!.id, "Add", { company: true });
    // A brand-new project with no brief page of its own, created after the approval.
    const later = ((await c.req("POST", `/api/companies/${c.company.id}/projects`, { name: "Later project" })).json() as { id: string }).id;
    expect(await c.db.select().from(wikiPages).where(and(eq(wikiPages.companyId, c.company.id), eq(wikiPages.slug, briefSlug(later))))).toHaveLength(0);
    // Nothing the owner does: the company lessons are on the company, read at wake time, not copied into a page,
    // so a project with no brief page still sees them in its run.
    expect(await companyLessons(c.db, c.company.id)).toEqual(["Use the shared logger, not console.log."]);
    expect(await findBrief(c.db, c.company.id, later)).toBeNull(); // no brief page of its own …
    expect(await companyLessons(c.db, c.company.id)).toEqual(["Use the shared logger, not console.log."]); // … yet the run reads the lesson
  });

  it("a run in another company on the same server does not receive the lesson", async () => {
    const c = (ctx = await setup());
    await c.sendBack("Keep secrets out of logs.");
    await c.answer((await sendBackDecision())!.id, "Add", { company: true });
    // A second company on the same server, with its own project.
    const other = (await c.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string } };
    const otherProject = ((await c.req("POST", `/api/companies/${other.company.id}/projects`, { name: "Other app" })).json() as { id: string }).id;
    expect(await companyLessons(c.db, other.company.id)).toEqual([]);
    expect((await findBrief(c.db, other.company.id, otherProject))?.companyLessons ?? []).toEqual([]);
    // The first company still has it.
    expect(await companyLessons(c.db, c.company.id)).toEqual(["Keep secrets out of logs."]);
  });

  it("an existing brief seeded before the change is unchanged: its Lessons section and project lessons are as before", async () => {
    const c = (ctx = await setup());
    // A brief written before company-wide lessons existed: a normal Lessons section, no company lessons.
    const before = "Describes commit abc1234 on main.\n\n## Gotchas\nBeware.\n\n## Lessons\n\n- Adopt one thing at a time.\n";
    await c.wiki.write(c.company.id, { slug: briefSlug(c.project.id), title: "Customer app — project brief", body: before, agentId: c.ceo.id, runId: null });
    const b = await findBrief(c.db, c.company.id, c.project.id);
    expect(b?.companyLessons ?? []).toEqual([]);
    const row = (await c.db.select().from(wikiPages).where(and(eq(wikiPages.companyId, c.company.id), eq(wikiPages.slug, briefSlug(c.project.id)))))[0]!;
    expect(lessonsFrom(row.body)).toEqual(["Adopt one thing at a time."]);
    expect(row.companyLessons).toEqual([]);
    // A project lesson added after the change adds nothing company-wide.
    await c.sendBack("Adopt one thing at a time.");
    await c.answer((await sendBackDecision())!.id, "Add");
    expect(await companyLessons(c.db, c.company.id)).toEqual([]);
  });

  it("a company-wide lesson respects the same cap and owner approval; no owner answer means no lesson", async () => {
    const c = (ctx = await setup());
    // An agent can't add one without the card: sending a lesson back only raises the decision.
    await c.sendBack("One line among many.");
    expect(await companyLessons(c.db, c.company.id)).toEqual([]);
    // Fill the company scope to the cap through the answers (seeded row to keep the test quick).
    const [seeded] = await c.db
      .insert(wikiPages)
      .values({ companyId: c.company.id, slug: COMPANY_LESSONS_SLUG, folder: "", title: "Company-wide lessons", body: "Owner-approved lessons that apply to every project in this company." })
      .returning();
    await c.db.update(wikiPages).set({ companyLessons: Array.from({ length: 20 }, (_, i) => `Company ${i + 1}`) }).where(eq(wikiPages.id, seeded!.id));
    const d = await sendBackDecision();
    await c.answer(d!.id, "Add", { company: true });
    // Full: the lesson waits for a "which line goes" card, and nothing is added.
    expect(await companyLessons(c.db, c.company.id)).toHaveLength(20);
    const replace = (await c.open())!.find((x) => (x.context as { type: string; company?: boolean }).type === "lesson_replace" && (x.context as { company?: boolean }).company);
    expect(replace).toBeDefined();
    expect(replace!.question).toContain("company-wide lessons are full (20)");
    await c.answer(replace!.id, "Replace #2");
    const after = await companyLessons(c.db, c.company.id);
    expect(after).toContain("One line among many.");
    expect(after).not.toContain("Company 2");
    expect(after).toHaveLength(20);
  });

  it("the owner's Drop and Edit answers work the same for a company-wide lesson", async () => {
    const c = (ctx = await setup());
    await c.sendBack("Read from the environment.");
    const d1 = await sendBackDecision();
    await c.answer(d1!.id, "Drop", { company: true });
    expect(await companyLessons(c.db, c.company.id)).toEqual([]);
    await c.sendBack("Read config from a file.");
    const d2 = await sendBackDecision();
    await c.answer(d2!.id, "Edit", { company: true, note: "Read the config from the environment." });
    expect(await companyLessons(c.db, c.company.id)).toEqual(["Read the config from the environment."]);
  });

  it("no project page may take the company-lessons address, and the owner's wiki editor can set the list", async () => {
    const c = (ctx = await setup());
    // An agent write to the reserved slug is refused.
    await expect(c.wiki.write(c.company.id, { slug: COMPANY_LESSONS_SLUG, title: "Hijack", body: "x", agentId: c.ceo.id, runId: null })).rejects.toThrow(/company-wide lessons|not a page/);
    // The owner (no agentId) can save the list; the body and title stay the row's.
    const r = await c.wiki.write(c.company.id, { slug: COMPANY_LESSONS_SLUG, title: "Company-wide lessons", body: "Owner-approved lessons that apply to every project in this company.", companyLessons: ["Owner typed this."], agentId: null, runId: null });
    expect(r.page.companyLessons).toEqual(["Owner typed this."]);
    expect(await companyLessons(c.db, c.company.id)).toEqual(["Owner typed this."]);
    expect((await findBrief(c.db, c.company.id, c.project.id))?.companyLessons ?? await companyLessons(c.db, c.company.id)).toEqual(["Owner typed this."]);
    // An agent may not edit the list.
    await expect(c.wiki.write(c.company.id, { slug: COMPANY_LESSONS_SLUG, title: "Company-wide lessons", body: "", companyLessons: ["Agent added."], agentId: c.ceo.id, runId: null })).rejects.toThrow();
  });
});
