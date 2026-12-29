// BOS-4651: the CEO can correct the wording of one saved lesson without touching the other lines.
// A project brief's change is kept in the page history; direct wiki edits of the Lessons section stay refused.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, desc, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { wikiPages, wikiRevisions } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { COMPANY_LESSONS_SLUG, LESSON_MAX, briefSlug, companyLessons } from "../src/services/project-brief.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await Promise.all((ctx?.clients ?? []).map((c) => c.close()));
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;

async function setup() {
  const { db, close } = await openPglite(undefined, { fresh: true });
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string; name: string };
  const clients: Client[] = [];
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: randomUUID() });
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(client);
    return client;
  };
  const ceoClient = await mcp(ceo.id);
  const workerClient = await mcp(worker.id);
  return { ...built, db, close, req, company, ceo, worker, project, clients, ceoClient, workerClient };
}

describe("correcting a saved lesson (BOS-4651)", () => {
  it("the CEO corrects one lesson in a project brief, only that line changes, and the page history shows it", async () => {
    const c = (ctx = await setup());
    const original = "Describes commit abc1234 on main.\n\n## Gotchas\n\nBeware.\n\n## Lessons\n\n- First lesson\n- Old wording to correct\n- Third lesson\n\n## Deploy\n\nFriday.\n";
    await c.wiki.write(c.company.id, { slug: briefSlug(c.project.id), title: "Customer app — project brief", body: original, agentId: c.ceo.id, runId: null });
    const called = await c.ceoClient.callTool({ name: "wiki", arguments: { action: "edit_lesson", project: "Customer app", from: "Old wording to correct", to: "Corrected wording" } });
    expect(isError(called)).toBe(false);
    expect(textOf(called)).toContain("Corrected the lesson");
    const [page] = await c.db.select().from(wikiPages).where(and(eq(wikiPages.companyId, c.company.id), eq(wikiPages.slug, briefSlug(c.project.id))));
    expect(page!.body).toBe(original.replace("- Old wording to correct", "- Corrected wording"));
    expect(page!.body).toContain("- First lesson\n- Corrected wording\n- Third lesson");
    expect(page!.body.slice(page!.body.indexOf("## Gotchas"), page!.body.indexOf("## Lessons"))).toBe(original.slice(original.indexOf("## Gotchas"), original.indexOf("## Lessons")));
    expect(page!.body.slice(page!.body.indexOf("## Deploy"))).toBe("## Deploy\n\nFriday.\n");
    // The change is a new version of the page, written by the CEO, with the old wording still in the previous version.
    const versions = await c.db.select().from(wikiRevisions).where(eq(wikiRevisions.pageId, page!.id)).orderBy(desc(wikiRevisions.createdAt));
    expect(versions).toHaveLength(2);
    expect(versions[0]!.body).toContain("- Corrected wording");
    expect(versions[0]!.agentId).toBe(c.ceo.id);
    expect(versions[1]!.body).toBe(original);
    const history = await c.ceoClient.callTool({ name: "wiki", arguments: { action: "history", slug: briefSlug(c.project.id) } });
    expect(textOf(history)).toContain("2 versions");
  });

  it("only the CEO can use edit_lesson; a worker is refused and nothing changes", async () => {
    const c = (ctx = await setup());
    const original = "Describes commit abc1234 on main.\n\n## Lessons\n\n- Old wording\n- Other\n";
    await c.wiki.write(c.company.id, { slug: briefSlug(c.project.id), title: "Customer app — project brief", body: original, agentId: c.ceo.id, runId: null });
    const refused = await c.workerClient.callTool({ name: "wiki", arguments: { action: "edit_lesson", project: "Customer app", from: "Old wording", to: "New wording" } });
    expect(isError(refused)).toBe(true);
    expect(textOf(refused)).toMatch(/Only your company's CEO/);
    const [page] = await c.db.select().from(wikiPages).where(eq(wikiPages.slug, briefSlug(c.project.id)));
    expect(page!.body).toBe(original);
    expect(await c.db.select().from(wikiRevisions).where(eq(wikiRevisions.pageId, page!.id))).toHaveLength(1);
  });

  it("a new wording over the limit is refused with the limit and the length sent", async () => {
    const c = (ctx = await setup());
    const original = "Describes commit abc1234 on main.\n\n## Lessons\n\n- Old wording\n";
    await c.wiki.write(c.company.id, { slug: briefSlug(c.project.id), title: "Customer app — project brief", body: original, agentId: c.ceo.id, runId: null });
    const long = "L".repeat(LESSON_MAX + 4);
    const refused = await c.ceoClient.callTool({ name: "wiki", arguments: { action: "edit_lesson", project: "Customer app", from: "Old wording", to: long } });
    expect(isError(refused)).toBe(true);
    expect(textOf(refused)).toContain(`The lesson is ${LESSON_MAX + 4} characters long`);
    expect(textOf(refused)).toContain(`the limit is ${LESSON_MAX}`);
    expect(textOf(refused)).toContain("Make it shorter.");
    const [page] = await c.db.select().from(wikiPages).where(eq(wikiPages.slug, briefSlug(c.project.id)));
    expect(page!.body).toContain("- Old wording");
  });

  it("direct wiki writes of the Lessons section stay refused, even for the CEO", async () => {
    const c = (ctx = await setup());
    const original = "Describes commit abc1234 on main.\n\n## Lessons\n\n- Old wording\n";
    await c.wiki.write(c.company.id, { slug: briefSlug(c.project.id), title: "Customer app — project brief", body: original, agentId: c.ceo.id, runId: null });
    const edited = original.replace("- Old wording", "- New wording");
    const refused = await c.ceoClient.callTool({ name: "wiki", arguments: { action: "write", slug: briefSlug(c.project.id), title: "Customer app — project brief", body: edited } });
    expect(isError(refused)).toBe(true);
    expect(textOf(refused)).toMatch(/Lessons section of a project brief is owner-approved/);
    const [page] = await c.db.select().from(wikiPages).where(eq(wikiPages.slug, briefSlug(c.project.id)));
    expect(page!.body).toBe(original);
  });

  it("the CEO can correct one company-wide lesson without touching the others", async () => {
    const c = (ctx = await setup());
    await c.db.insert(wikiPages).values({ companyId: c.company.id, slug: COMPANY_LESSONS_SLUG, folder: "", title: "Company-wide lessons", body: "Owner-approved lessons that apply to every project in this company.", companyLessons: ["Old company lesson", "Keep this one"] });
    const called = await c.ceoClient.callTool({ name: "wiki", arguments: { action: "edit_lesson", company: true, from: "Old company lesson", to: "Corrected company lesson" } });
    expect(isError(called)).toBe(false);
    expect(await companyLessons(c.db, c.company.id)).toEqual(["Corrected company lesson", "Keep this one"]);
  });
});
