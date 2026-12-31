// BOS-3462: an owner-approved lesson can apply to every project in a company, so a new project doesn't
// start with none. A company-wide lesson is kept once per company, under the same owner approval, cap and
// edit/drop answers as a project lesson, and runs in another company never see it.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, desc, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, decisions, runners, tickets, wakes, wikiPages, wikiRevisions } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { COMPANY_LESSONS_SLUG, briefSlug, companyLessons, findBrief, lessonsFrom, writeCompanyLesson } from "../src/services/project-brief.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await Promise.all((ctx?.clients ?? []).map((c) => c.close()));
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite(undefined, { fresh: true });
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string; name: string };
  const ticket = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Add rate limiting", assigneeAgentId: worker.id })).json() as { id: string };
  const sendBack = (lesson: string, t = ticket) => req("POST", `/api/tickets/${t.id}/review`, { verdict: "changes_requested", summary: "Add tests.", lesson });
  const open = async (companyId = company.id) => db.select().from(decisions).where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"))).orderBy(desc(decisions.createdAt));
  const lessonDecision = async () => (await open())!.find((d) => (d.context as { type: string }).type === "lesson")!;
  // Lesson cards are answered by the CEO through the decisions tool, which is the route a real CEO uses.
  const clients: Client[] = [];
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: randomUUID() });
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(client);
    return client;
  };
  const ceoClient = await mcp(ceo.id);
  const ceoAnswer = async (id: string, a: string, extra: { note?: string; company?: boolean } = {}) =>
    ceoClient.callTool({ name: "decisions", arguments: { action: "answer", id, answer: a, ...extra } as never });
  // A runner connected to the server, so a launch sends its run.start and the prompt a run actually receives can be read.
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (cmd) => (sent.push(cmd), true));
  /** Wake the worker on a ready ticket and run one scheduler pass: the prompt it sends is what the agent's run reads. */
  const wakePromptFor = async (agentId: string, ticketId: string) => {
    await db.update(tickets).set({ assigneeAgentId: agentId, systemState: "ready" }).where(eq(tickets.id, ticketId));
    await db.delete(wakes);
    sent.length = 0;
    await built.scheduler.wake({ agentId, ticketId, reason: "assigned" });
    await built.scheduler.tick();
    const start = sent.filter((c): c is Extract<RunnerCommand, { type: "run.start" }> => c.type === "run.start").at(-1)!;
    return start.prompt;
  };
  return { ...built, db, close, req, base, company, ceo, worker, project, ticket, sendBack, open, ceoAnswer, ceoClient, mcp, lessonDecision, sent, wakePromptFor, clients };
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
    expect(d!.question).toContain("company: true");
    // Answered from the CEO's own decisions tool, the route a real CEO uses.
    const answered = await c.ceoAnswer(d!.id, "Add", { company: true, note: "Applies to every project." });
    expect((answered as { isError?: boolean }).isError).not.toBe(true);
    expect((answered as { content: Array<{ text: string }> }).content[0]!.text).toBe("Answered: Add.");
    // Stored once for the company, on its own lessons row, not in either project's brief.
    const feed = await c.db.select().from(activity);
    expect(feed.filter((a) => a.kind === "lesson_outcome").map((a) => a.summary)).toEqual([expect.stringContaining("every project: added")]);
    expect(await companyLessons(c.db, c.company.id)).toEqual(["Run the migration check locally before approving."]);
    const briefRows = await c.db.select().from(wikiPages).where(eq(wikiPages.companyId, c.company.id));
    const projectBriefs = briefRows.filter((p) => p.slug === briefSlug(c.project.id) || p.slug === briefSlug(second));
    expect(projectBriefs).toHaveLength(0);
    // The text a run on either project actually receives carries the lesson, marked company-wide.
    // A second worker, so each launch gets its own run slot.
    const worker2 = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer two" })).json() as { id: string };
    const t1 = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "On project one", assigneeAgentId: c.worker.id })).json() as { id: string };
    const t2 = (await c.req("POST", `/api/projects/${second}/tickets`, { title: "On project two", assigneeAgentId: worker2.id })).json() as { id: string };
    for (const [agentId, t] of [[c.worker.id, t1], [worker2.id, t2]] as const) {
      const prompt = await c.wakePromptFor(agentId, t.id);
      expect(prompt).toContain("Company-wide lessons (owner-approved, they apply to every project in this company):");
      expect(prompt).toContain("- Run the migration check locally before approving.");
    }
  });

  it("a project created after the lesson was approved sees it in its first run's brief, with no owner step", async () => {
    const c = (ctx = await setup());
    await c.sendBack("Use the shared logger, not console.log.");
    await c.ceoAnswer((await sendBackDecision())!.id, "Add", { company: true });
    // A brand-new project with no brief page of its own, created after the approval.
    const later = ((await c.req("POST", `/api/companies/${c.company.id}/projects`, { name: "Later project" })).json() as { id: string }).id;
    expect(await c.db.select().from(wikiPages).where(and(eq(wikiPages.companyId, c.company.id), eq(wikiPages.slug, briefSlug(later))))).toHaveLength(0);
    // Nothing the owner does: the company lessons are on the company, read at wake time, not copied into a page,
    // so a project with no brief page still sees them in its run. The wake prompt proves it.
    expect(await findBrief(c.db, c.company.id, later)).toBeNull(); // no brief page of its own …
    const t = (await c.req("POST", `/api/projects/${later}/tickets`, { title: "First work", assigneeAgentId: c.worker.id })).json() as { id: string };
    const prompt = await c.wakePromptFor(c.worker.id, t.id);
    expect(prompt).toContain("- Use the shared logger, not console.log.");
  });

  it("a run in another company on the same server does not receive the lesson", async () => {
    const c = (ctx = await setup());
    await c.sendBack("Keep secrets out of logs.");
    await c.ceoAnswer((await sendBackDecision())!.id, "Add", { company: true });
    // A second company on the same server, with its own project and its own worker.
    const other = (await c.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string } };
    const otherProject = ((await c.req("POST", `/api/companies/${other.company.id}/projects`, { name: "Other app" })).json() as { id: string }).id;
    expect(await companyLessons(c.db, other.company.id)).toEqual([]);
    expect((await findBrief(c.db, other.company.id, otherProject))?.companyLessons ?? []).toEqual([]);
    const otherWorker = (await c.req("POST", `/api/companies/${other.company.id}/agents`, { name: "Other engineer" })).json() as { id: string };
    expect((await c.req("POST", `/api/companies/${other.company.id}/runner`)).statusCode).toBe(201);
    const [runnerRow] = await c.db.select().from(runners).where(eq(runners.companyId, other.company.id));
    c.sent.length = 0;
    c.runners.connect(runnerRow!.id, (cmd) => (c.sent.push(cmd), true));
    const t = (await c.req("POST", `/api/projects/${otherProject}/tickets`, { title: "Other work", assigneeAgentId: otherWorker.id })).json() as { id: string };
    const prompt = await c.wakePromptFor(otherWorker.id, t.id);
    expect(prompt).not.toContain("Company-wide lessons");
    expect(prompt).not.toContain("Keep secrets out of logs.");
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
    await c.ceoAnswer((await sendBackDecision())!.id, "Add");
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
    await c.ceoAnswer(d!.id, "Add", { company: true });
    // Full: the lesson waits for a "which line goes" card, and nothing is added.
    expect(await companyLessons(c.db, c.company.id)).toHaveLength(20);
    const replace = (await c.open())!.find((x) => (x.context as { type: string; company?: boolean }).type === "lesson_replace" && (x.context as { company?: boolean }).company);
    expect(replace).toBeDefined();
    expect(replace!.question).toContain("company-wide lessons are full (20)");
    // The replace card is the CEO's too, and carries the company scope onto the answer.
    await c.ceoAnswer(replace!.id, "Replace #2");
    const after = await companyLessons(c.db, c.company.id);
    expect(after).toContain("One line among many.");
    expect(after).not.toContain("Company 2");
    expect(after).toHaveLength(20);
  });

  it("the owner's Drop and Edit answers work the same for a company-wide lesson", async () => {
    const c = (ctx = await setup());
    await c.sendBack("Read from the environment.");
    const d1 = await sendBackDecision();
    await c.ceoAnswer(d1!.id, "Drop", { company: true });
    expect(await companyLessons(c.db, c.company.id)).toEqual([]);
    // A dropped company-wide lesson was not added, so the feed must not say it applies to every project.
    const afterDrop = (await c.db.select().from(activity)).filter((a) => a.kind === "lesson_outcome").map((a) => a.summary);
    expect(afterDrop).toEqual([expect.stringContaining("not added")]);
    expect(afterDrop[0]).toContain("were not changed");
    expect(afterDrop[0]).not.toContain("It applies to every project from now on");
    await c.sendBack("Read config from a file.");
    const d2 = await sendBackDecision();
    await c.ceoAnswer(d2!.id, "Edit", { company: true, note: "Read the config from the environment." });
    expect(await companyLessons(c.db, c.company.id)).toEqual(["Read the config from the environment."]);
    const afterEdit = (await c.db.select().from(activity)).filter((a) => a.kind === "lesson_outcome").map((a) => a.summary);
    expect(afterEdit.at(-1)).toContain("It applies to every project from now on");
  });

  it("dropping a full-list company lesson tidies the replace card raised from another project", async () => {
    const c = (ctx = await setup());
    const second = ((await c.req("POST", `/api/companies/${c.company.id}/projects`, { name: "No-code site" })).json() as { id: string }).id;
    const [seeded] = await c.db
      .insert(wikiPages)
      .values({ companyId: c.company.id, slug: COMPANY_LESSONS_SLUG, folder: "", title: "Company-wide lessons", body: "Owner-approved lessons that apply to every project in this company." })
      .returning();
    await c.db.update(wikiPages).set({ companyLessons: Array.from({ length: 20 }, (_, i) => `Company ${i + 1}`) }).where(eq(wikiPages.id, seeded!.id));
    // Two projects each raise a company-wide replace card against the same full company list.
    await c.sendBack("From project one.");
    const d1 = await sendBackDecision();
    await c.ceoAnswer(d1!.id, "Add", { company: true });
    const t2 = (await c.req("POST", `/api/projects/${second}/tickets`, { title: "On project two", assigneeAgentId: c.worker.id })).json() as { id: string };
    await c.sendBack("From project two.", t2);
    const d2 = (await c.open())!.find((d) => (d.context as { type: string }).type === "lesson" && d.id !== d1!.id)!;
    await c.ceoAnswer(d2.id, "Add", { company: true });
    const replaces = (await c.open())!.filter((x) => (x.context as { type: string }).type === "lesson_replace");
    expect(replaces).toHaveLength(2);
    const fromOne = replaces.find((x) => (x.context as { projectId: string }).projectId === c.project.id)!;
    const fromTwo = replaces.find((x) => (x.context as { projectId: string }).projectId === second)!;
    // BOS-3853 (D6): when the list is full, not adding the lesson drops nothing, so that is the recommended answer.
    expect(fromOne.recommendedOption).toBe("Don't add it");
    expect(fromOne.recommendedWhy).toContain("the list is full (20), so adding this one removes another; leaving it out removes none");
    await c.ceoAnswer(fromOne.id, "Replace #1");
    const [updated] = await c.db.select().from(decisions).where(eq(decisions.id, fromTwo.id));
    expect(updated!.options as string[]).not.toContain("Replace #1: Company 1");
    expect(updated!.recommendedOption).toBe("Don't add it");
  });

  it("an answer without the tick is project-only, even if the card already carries a company scope", async () => {
    const c = (ctx = await setup());
    await c.sendBack("Use one small change per review.");
    const d = await sendBackDecision();
    // A tick saved by an earlier failed attempt leaves "company: true" on the card. The next answer is the
    // owner's scope whatever the card already says: with no tick, the lesson is a project one (BOS-3462 round 1).
    await c.db.update(decisions).set({ context: { ...(d!.context as object), company: true } }).where(eq(decisions.id, d!.id));
    const added = await c.ceoAnswer(d!.id, "Add");
    expect((added as { isError?: boolean }).isError).not.toBe(true);
    expect(await companyLessons(c.db, c.company.id)).toEqual([]);
    const [brief] = await c.db.select().from(wikiPages).where(and(eq(wikiPages.companyId, c.company.id), eq(wikiPages.slug, briefSlug(c.project.id))));
    expect(brief?.body ?? "").toContain("Use one small change per review.");
  });

  it("no one (agent or owner) may edit or move the company-lessons address as a wiki page", async () => {
    const c = (ctx = await setup());
    await c.sendBack("Use one small change per review.");
    await c.ceoAnswer((await sendBackDecision())!.id, "Add", { company: true });
    expect(await companyLessons(c.db, c.company.id)).toEqual(["Use one small change per review."]);
    // An agent write to the reserved slug is refused with the plain message.
    await expect(c.wiki.write(c.company.id, { slug: COMPANY_LESSONS_SLUG, title: "Hijack", body: "x", agentId: c.ceo.id, runId: null })).rejects.toThrow(/isn't a wiki page you can edit/);
    // The owner's wiki editor is refused too: an edit is never silently thrown away; lessons come from lesson cards.
    await expect(c.wiki.write(c.company.id, { slug: COMPANY_LESSONS_SLUG, title: "Company-wide lessons", body: "Edited by the owner.", agentId: null, runId: null })).rejects.toThrow(/Lessons are set by answering a lesson card/);
    // A write that tries to move the row away with a folder is refused as well: that would drop every company-wide lesson at once.
    await expect(c.wiki.write(c.company.id, { slug: COMPANY_LESSONS_SLUG, folder: "Archive", title: "Company-wide lessons", body: "", agentId: c.ceo.id, runId: null })).rejects.toThrow(/isn't a wiki page you can edit/);
    const row = (await c.db.select().from(wikiPages).where(and(eq(wikiPages.companyId, c.company.id), eq(wikiPages.slug, COMPANY_LESSONS_SLUG))))[0]!;
    expect(row.folder).toBe("");
    expect(await companyLessons(c.db, c.company.id)).toEqual(["Use one small change per review."]);
    expect(await c.db.select().from(wikiPages).where(and(eq(wikiPages.companyId, c.company.id), eq(wikiPages.slug, "archive/company-lessons")))).toHaveLength(0);
  });

  it("revives a binned company-lessons row rather than losing the lesson", async () => {
    const c = (ctx = await setup());
    // A row with the reserved slug was deleted before it became reserved, so it sits in the 30-day bin.
    await c.db.insert(wikiPages).values({ companyId: c.company.id, slug: COMPANY_LESSONS_SLUG, folder: "", title: "Company-wide lessons", body: "Owner-approved lessons that apply to every project in this company.", companyLessons: ["Earlier lesson."], deletedAt: new Date() });
    await c.sendBack("Bring the row back.");
    await c.ceoAnswer((await sendBackDecision())!.id, "Add", { company: true });
    const [row] = await c.db.select().from(wikiPages).where(and(eq(wikiPages.companyId, c.company.id), eq(wikiPages.slug, COMPANY_LESSONS_SLUG)));
    expect(row!.deletedAt).toBeNull();
    expect(await companyLessons(c.db, c.company.id)).toEqual(["Earlier lesson.", "Bring the row back."]);
  });

  it("the owner sees each company-wide lesson with its approval date, and an empty company gets a plain empty list and page", async () => {
    const c = (ctx = await setup());
    expect((await c.req("GET", `/api/companies/${c.company.id}/company-lessons`)).json()).toEqual({ lessons: [] });
    const emptyPage = await c.req("GET", `/api/companies/${c.company.id}/wiki/company-lessons`);
    expect(emptyPage.statusCode).toBe(200);
    expect((emptyPage.json() as { companyLessons: unknown[] }).companyLessons).toEqual([]);
    const before = Date.now();
    await c.sendBack("Read the config from the environment.");
    await c.ceoAnswer((await sendBackDecision())!.id, "Add", { company: true });
    const listed = (await c.req("GET", `/api/companies/${c.company.id}/company-lessons`)).json() as { lessons: Array<{ text: string; approvedAt: string }> };
    expect(listed.lessons).toHaveLength(1);
    expect(listed.lessons[0]!.text).toBe("Read the config from the environment.");
    expect(Date.parse(listed.lessons[0]!.approvedAt)).toBeGreaterThanOrEqual(before - 1000);
    const page = (await c.req("GET", `/api/companies/${c.company.id}/wiki/company-lessons`)).json() as { companyLessons: Array<{ text: string; approvedAt: string }> };
    expect(page.companyLessons).toEqual(listed.lessons);
  });

  it("the owner removes a lesson, and a run started after the removal no longer sees it", async () => {
    const c = (ctx = await setup());
    await c.sendBack("Keep secrets out of logs.");
    await c.ceoAnswer((await sendBackDecision())!.id, "Add", { company: true });
    // A run before the removal gets the lesson in its prompt.
    expect(await c.wakePromptFor(c.worker.id, c.ticket.id)).toContain("- Keep secrets out of logs.");
    const afterWorker = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer after" })).json() as { id: string };
    const afterTicket = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Work after removal", assigneeAgentId: afterWorker.id })).json() as { id: string };
    const removed = await c.req("DELETE", `/api/companies/${c.company.id}/company-lessons`, { text: "Keep secrets out of logs." });
    expect(removed.statusCode).toBe(200);
    expect((removed.json() as { lessons: unknown[] }).lessons).toEqual([]);
    expect(await companyLessons(c.db, c.company.id)).toEqual([]);
    // The run woken after the removal does not get the removed lesson.
    const prompt = await c.wakePromptFor(afterWorker.id, afterTicket.id);
    expect(prompt).not.toContain("Keep secrets out of logs.");
    expect(prompt).not.toContain("Company-wide lessons");
  });

  it("only the owner can remove or change the list: agent wiki calls and direct API calls are refused", async () => {
    const c = (ctx = await setup());
    await c.sendBack("Keep secrets out of logs.");
    await c.ceoAnswer((await sendBackDecision())!.id, "Add", { company: true });
    const list = await c.ceoClient.callTool({ name: "wiki", arguments: { action: "list" } });
    expect((list as { content: Array<{ text: string }> }).content[0]!.text).not.toContain("company-lessons");
    for (const args of [
      { action: "read", slug: COMPANY_LESSONS_SLUG },
      { action: "write", slug: COMPANY_LESSONS_SLUG, title: "Hijack", body: "x" },
      { action: "append", slug: COMPANY_LESSONS_SLUG, entry: "More" },
      { action: "history", slug: COMPANY_LESSONS_SLUG },
      { action: "restore", slug: COMPANY_LESSONS_SLUG, revisionId: randomUUID() },
    ]) {
      const r = await c.ceoClient.callTool({ name: "wiki", arguments: args as never });
      expect((r as { isError?: boolean }).isError, JSON.stringify(args)).toBe(true);
    }
    // An agent run token cannot reach the owner's Remove route.
    const token = await issueRunToken(c.db, { companyId: c.company.id, agentId: c.worker.id, runId: randomUUID() });
    const direct = await c.app.inject({ method: "DELETE", url: `/api/companies/${c.company.id}/company-lessons`, headers: { authorization: `Bearer ${token}` }, payload: { text: "Keep secrets out of logs." } });
    expect(direct.statusCode).toBe(401);
    expect(await companyLessons(c.db, c.company.id)).toEqual(["Keep secrets out of logs."]);
  });

  it("another company never sees, changes or loses its own lessons when this company removes one", async () => {
    const c = (ctx = await setup());
    await c.sendBack("This company's lesson.");
    await c.ceoAnswer((await sendBackDecision())!.id, "Add", { company: true });
    const other = (await c.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string } };
    await writeCompanyLesson(c.db, other.company.id, "Other company's lesson.");
    expect(await companyLessons(c.db, other.company.id)).toEqual(["Other company's lesson."]);
    const otherProject = ((await c.req("POST", `/api/companies/${other.company.id}/projects`, { name: "Other app" })).json() as { id: string }).id;
    const otherWorker = (await c.req("POST", `/api/companies/${other.company.id}/agents`, { name: "Other engineer" })).json() as { id: string };
    await c.req("POST", `/api/companies/${other.company.id}/runner`);
    const [otherRunner] = await c.db.select().from(runners).where(eq(runners.companyId, other.company.id));
    c.sent.length = 0;
    c.runners.connect(otherRunner!.id, (cmd) => (c.sent.push(cmd), true));
    const otherTicket = (await c.req("POST", `/api/projects/${otherProject}/tickets`, { title: "Other work", assigneeAgentId: otherWorker.id })).json() as { id: string };
    // Remove this company's lesson; the other company keeps its own and never sees this one.
    expect((await c.req("DELETE", `/api/companies/${c.company.id}/company-lessons`, { text: "This company's lesson." })).statusCode).toBe(200);
    expect(await companyLessons(c.db, c.company.id)).toEqual([]);
    expect(await companyLessons(c.db, other.company.id)).toEqual(["Other company's lesson."]);
    const otherList = (await c.req("GET", `/api/companies/${other.company.id}/company-lessons`)).json() as { lessons: Array<{ text: string }> };
    expect(otherList.lessons.map((l) => l.text)).toEqual(["Other company's lesson."]);
    const prompt = await c.wakePromptFor(otherWorker.id, otherTicket.id);
    expect(prompt).toContain("Other company's lesson.");
    expect(prompt).not.toContain("This company's lesson.");
  });

  it("Dougal's review case: a page a company already had at company-lessons is moved aside, with its text and versions, and lessons stay on the reserved row", async () => {
    const c = (ctx = await setup());
    const approvedAt = new Date(Date.now() - 26 * 86_400_000).toISOString();
    const [legacy] = await c.db
      .insert(wikiPages)
      .values({ companyId: c.company.id, slug: COMPANY_LESSONS_SLUG, folder: "", title: "Company lessons", body: "Our team's own notes.", companyLessons: [{ text: "Earlier lesson.", approvedAt }] })
      .returning();
    await c.db.insert(wikiRevisions).values({ pageId: legacy!.id, title: legacy!.title, body: legacy!.body });
    // Reading the lessons moves the ordinary page aside and keeps the lesson on Boss Man's canonical row.
    const listed = (await c.req("GET", `/api/companies/${c.company.id}/company-lessons`)).json() as { lessons: Array<{ text: string; approvedAt: string }> };
    expect(listed.lessons).toEqual([{ text: "Earlier lesson.", approvedAt }]);
    const rows = await c.db.select().from(wikiPages).where(eq(wikiPages.companyId, c.company.id));
    const moved = rows.find((r) => r.slug === "company-lessons-page")!;
    expect(moved.title).toBe("Company lessons");
    expect(moved.body).toBe("Our team's own notes.");
    expect(moved.companyLessons).toEqual([]);
    expect(await c.db.select().from(wikiRevisions).where(eq(wikiRevisions.pageId, moved!.id))).toHaveLength(1);
    const reserved = rows.find((r) => r.slug === COMPANY_LESSONS_SLUG)!;
    expect(reserved.title).toBe("Company-wide lessons");
    expect(reserved.body).toContain("Owner-approved lessons");
    expect(await companyLessons(c.db, c.company.id)).toEqual(["Earlier lesson."]);
    // The moved page stays editable and deletable at its new address.
    const edit = await c.req("PUT", `/api/companies/${c.company.id}/wiki/company-lessons-page`, { title: "Company lessons", body: "Owner updated notes.", folder: "" });
    expect(edit.statusCode).toBe(200);
    expect((await c.req("DELETE", `/api/companies/${c.company.id}/wiki/company-lessons-page`)).statusCode).toBe(204);
  });

  it("Dougal's review case: editing an ordinary company-lessons page works, moves it to a free address and keeps any existing page there", async () => {
    const c = (ctx = await setup());
    await c.db.insert(wikiPages).values([
      { companyId: c.company.id, slug: COMPANY_LESSONS_SLUG, folder: "", title: "Company lessons", body: "Our own notes." },
      { companyId: c.company.id, slug: "company-lessons-page", folder: "", title: "Already here", body: "Occupied." },
    ]);
    const edit = await c.req("PUT", `/api/companies/${c.company.id}/wiki/company-lessons`, { title: "Company lessons", body: "Owner edit.", folder: "" });
    expect(edit.statusCode).toBe(200);
    expect((edit.json() as { slug: string }).slug).toBe("company-lessons-page-2");
    const rows = await c.db.select().from(wikiPages).where(eq(wikiPages.companyId, c.company.id));
    expect(rows.find((r) => r.slug === "company-lessons-page-2")!.body).toBe("Owner edit.");
    expect(rows.find((r) => r.slug === "company-lessons-page")!.body).toBe("Occupied.");
    // The reserved address now opens the lessons screen, not the old text.
    const screen = (await c.req("GET", `/api/companies/${c.company.id}/wiki/company-lessons`)).json() as { companyLessons: unknown[] };
    expect(screen.companyLessons).toEqual([]);
  });

  it("an ordinary wiki page GET carries no companyLessons field, so it never opens as the lessons screen", async () => {
    const c = (ctx = await setup());
    const created = await c.req("POST", `/api/companies/${c.company.id}/wiki`, { title: "How we deploy", body: "Run the deploy script.", folder: "" });
    expect(created.statusCode).toBe(201);
    const p = (await c.req("GET", `/api/companies/${c.company.id}/wiki/how-we-deploy`)).json() as Record<string, unknown>;
    expect("companyLessons" in p).toBe(false);
    expect(p.body).toBe("Run the deploy script.");
    // The reserved screen itself still carries the owner's list, even when empty.
    const screen = (await c.req("GET", `/api/companies/${c.company.id}/wiki/company-lessons`)).json() as { companyLessons: unknown[] };
    expect(screen.companyLessons).toEqual([]);
  });
});
