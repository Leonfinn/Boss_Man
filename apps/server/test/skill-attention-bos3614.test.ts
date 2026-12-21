// BOS-3614: Boss Man watches the skill library and opens one CEO ticket when skills need attention,
// wakes the CEO once for that ticket, updates the list silently, removes recovered skills, closes
// the ticket when empty, and scans every company once on first start after go-live.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CEO_SKILLS_GUIDANCE, CEO_TEMPLATE } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agentSkills, agents, runs, settings, skills, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { SKILL_ATTENTION_SCAN_KEY } from "../src/services/skill-attention.js";
import { UPSTREAM_TTL_MS } from "../src/services/skills.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
const clients: Client[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const A = "a".repeat(40);
const B = "b".repeat(40);
const md = (name: string, body: string) => `---\nname: ${name}\ndescription: Does ${name}.\n---\n\n${body}\n`;
const b64 = (s: string) => Buffer.from(s).toString("base64");
const full = (name: string, body = "Do the thing properly.") => [{ path: "SKILL.md", content: b64(md(name, body)) }];
const empty = (name: string) => [{ path: "SKILL.md", content: b64(md(name, "")) }];

// A fake GitHub whose answers can be switched: moved and gone can be made current for a later check.
let movedOk = false;
let goneOk = false;
const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
const commit = (sha: string, date = "2026-12-01T10:00:00Z") => json([{ sha, commit: { committer: { date } } }]);
const fakeFetch = (async (input: string | URL) => {
  const url = String(input);
  if (url.startsWith("https://api.github.com/repos/acme/moved/commits")) {
    if (movedOk) return commit(A);
    return url.includes(`sha=${A}`) ? commit(A) : commit(B, "2026-12-02T09:00:00Z");
  }
  if (url.startsWith("https://api.github.com/repos/acme/gone/commits")) return goneOk ? commit(A) : new Response("{}", { status: 404 });
  return new Response("not found", { status: 404 });
}) as typeof fetch;

async function setup() {
  movedOk = false;
  goneOk = false;
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", fetch: fakeFetch });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  let n = 0;
  const company = async (label = "Co") => {
    const made = (await req("POST", "/api/companies", { name: `${label} ${++n}` })).json() as { company: { id: string }; ceo: { id: string } };
    const project = (await req("POST", `/api/companies/${made.company.id}/projects`, { name: "Work" })).json() as { id: string };
    return { ...made, project };
  };
  const agentAs = async (companyId: string, agentId: string) => {
    const runId = randomUUID();
    await db.insert(runs).values({ id: runId, companyId, agentId, startedAt: new Date() });
    const token = await issueRunToken(db, { companyId, agentId, runId });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  return { ...built, db, close, req, company, agentAs };
}
const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");

async function companyTickets(c: NonNullable<typeof ctx>, companyId: string) {
  return c.db.select().from(tickets).where(eq(tickets.companyId, companyId));
}
async function ticketWakes(c: NonNullable<typeof ctx>, ticketId: string) {
  return c.db.select().from(wakes).where(eq(wakes.ticketId, ticketId));
}

describe("skills needs-attention ticket (BOS-3614)", () => {
  it("a saved skill with no instructions opens one CEO ticket, wakes once, and a second bad skill updates it with no second wake", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = await c.company("One");
    const base = `/api/companies/${company.id}/skills`;

    expect((await c.req("POST", base, { from: "written", name: "empty-one", description: "Has no body.", body: "" })).statusCode).toBe(201);
    let ts = await companyTickets(c, company.id);
    expect(ts).toHaveLength(1);
    const t1 = ts[0]!;
    expect(t1.assigneeAgentId).toBe(ceo.id);
    expect(t1.title).toMatch(/Skills need attention: 1/);
    expect(t1.body).toContain("empty-one");
    expect(t1.body).toContain("No instructions");
    expect(t1.body).toContain("Recorded source: none recorded");
    expect(t1.body).toContain("Security review and the owner's decision still apply");
    expect(t1.stateNote ?? "").toBe("");
    const wakes1 = await ticketWakes(c, t1.id);
    expect(wakes1.filter((w) => w.agentId === ceo.id)).toHaveLength(1);

    expect((await c.req("POST", base, { from: "written", name: "empty-two", description: "Also empty.", body: "" })).statusCode).toBe(201);
    ts = await companyTickets(c, company.id);
    expect(ts).toHaveLength(1);
    expect(ts[0]!.id).toBe(t1.id);
    expect(ts[0]!.body).toContain("empty-one");
    expect(ts[0]!.body).toContain("empty-two");
    expect(await ticketWakes(c, t1.id)).toHaveLength(1);
  });

  it("lists a newer upstream version and a failed fetch, then closes the ticket when the skills recover", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = await c.company("Links");
    // Both have a holder, so only the source state is listed.
    const [moved] = await c.db.insert(skills).values({ companyId: company.id, name: "moved", description: "Moved.", source: "link", sourceUrl: "https://github.com/acme/moved/tree/main", sourceRef: A, files: full("moved"), sizeBytes: 10 }).returning();
    const [gone] = await c.db.insert(skills).values({ companyId: company.id, name: "gone", description: "Gone.", source: "link", sourceUrl: "https://github.com/acme/gone/tree/main", sourceRef: A, files: full("gone"), sizeBytes: 10 }).returning();
    await c.db.insert(agentSkills).values([{ agentId: ceo.id, skillId: moved!.id }, { agentId: ceo.id, skillId: gone!.id }]);

    const res = await c.skills.upstream(company.id);
    expect(res[moved!.id]).toMatchObject({ status: "newer", commit: B });
    expect(res[gone!.id]).toMatchObject({ status: "error" });
    let ts = await companyTickets(c, company.id);
    expect(ts).toHaveLength(1);
    const t = ts[0]!;
    expect(t.body).toContain("moved");
    expect(t.body).toMatch(/Newer version available/);
    expect(t.body).toContain("https://github.com/acme/moved/tree/main");
    expect(t.body).toContain(A);
    expect(t.body).toContain("gone");
    expect(t.body).toMatch(/Last fetch failed/);
    expect(await ticketWakes(c, t.id)).toHaveLength(1);

    // A later check with nothing changed does not wake again.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + UPSTREAM_TTL_MS + 1000);
    await c.skills.upstream(company.id);
    expect(await ticketWakes(c, t.id)).toHaveLength(1);
    expect((await companyTickets(c, company.id)).length).toBe(1);

    // Both sources are current now: the entries recover and the ticket closes by itself.
    movedOk = true;
    goneOk = true;
    vi.setSystemTime(Date.now() + UPSTREAM_TTL_MS + 1000);
    await c.skills.upstream(company.id);
    ts = await companyTickets(c, company.id);
    expect(ts).toHaveLength(1);
    expect(ts[0]!.systemState).toBe("done");
    expect(ts[0]!.outcome).toBe("completed");
    expect(ts[0]!.stateNote ?? "").toMatch(/no library skill needs attention/i);
    expect(await ticketWakes(c, t.id)).toHaveLength(1);
  });

  it("removes a recovered skill from the open ticket and closes it when the list is empty", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = await c.company("Recover");
    const base = `/api/companies/${company.id}/skills`;
    const alpha = ((await c.req("POST", base, { from: "written", name: "alpha", description: "Alpha.", body: "" })).json() as Array<{ id: string }>)[0]!.id;
    const beta = ((await c.req("POST", base, { from: "written", name: "beta", description: "Beta.", body: "" })).json() as Array<{ id: string }>)[0]!.id;
    let t = (await companyTickets(c, company.id))[0]!;
    expect(t.body).toContain("alpha");
    expect(t.body).toContain("beta");
    expect(await ticketWakes(c, t.id)).toHaveLength(1);

    // Alpha gets instructions and an agent: its two states recover and it drops off, with no new wake.
    expect((await c.req("PUT", `${base}/${alpha}`, { name: "alpha", description: "Alpha.", body: "Do alpha properly." })).statusCode).toBe(200);
    expect((await c.req("PUT", `${base}/${alpha}/agents`, { agentIds: [ceo.id] })).statusCode).toBe(200);
    t = (await companyTickets(c, company.id))[0]!;
    expect(t.systemState).not.toBe("done");
    expect(t.body).not.toContain("alpha");
    expect(t.body).toContain("beta");
    expect(t.title).toMatch(/Skills need attention: 1/);
    expect(await ticketWakes(c, t.id)).toHaveLength(1);

    // Beta recovers too: the list is empty, so the ticket closes.
    expect((await c.req("PUT", `${base}/${beta}`, { name: "beta", description: "Beta.", body: "Do beta properly." })).statusCode).toBe(200);
    expect((await c.req("PUT", `${base}/${beta}/agents`, { agentIds: [ceo.id] })).statusCode).toBe(200);
    t = (await companyTickets(c, company.id))[0]!;
    expect(t.systemState).toBe("done");
    expect(t.stateNote ?? "").toMatch(/no library skill needs attention/i);
    expect(await ticketWakes(c, t.id)).toHaveLength(1);
  });

  it("a batch of 40 broken skills gives one ticket and one wake", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = await c.company("Batch");
    const rows = Array.from({ length: 40 }, (_, i) => ({ companyId: company.id, name: `broken-${String(i + 1).padStart(2, "0")}`, description: "Broken.", source: "upload" as const, files: empty(`broken-${String(i + 1).padStart(2, "0")}`), sizeBytes: 10 }));
    await c.db.insert(skills).values(rows);
    // One refresh, as the import path calls once after a batch.
    await c.skillsAttention.refresh(company.id);
    const ts = await companyTickets(c, company.id);
    expect(ts).toHaveLength(1);
    const t = ts[0]!;
    expect(t.assigneeAgentId).toBe(ceo.id);
    expect(t.body).toContain("broken-01");
    expect(t.body).toContain("broken-40");
    expect(await ticketWakes(c, t.id)).toHaveLength(1);
  });

  it("scans every company once on first start after go-live, then records it so it never repeats", async () => {
    const c = (ctx = await setup());
    const one = await c.company("Scan A");
    const two = await c.company("Scan B");
    await c.db.insert(skills).values([
      { companyId: one.company.id, name: "legacy-empty-a", description: "Broken.", source: "upload", files: empty("legacy-empty-a"), sizeBytes: 10 },
      { companyId: two.company.id, name: "legacy-empty-b", description: "Broken.", source: "upload", files: empty("legacy-empty-b"), sizeBytes: 10 },
    ]);

    const first = await c.skillsAttention.scanOnce();
    expect(first).toMatchObject({ skipped: false, companies: 2, failed: 0 });
    const ta = await companyTickets(c, one.company.id);
    const tb = await companyTickets(c, two.company.id);
    expect(ta).toHaveLength(1);
    expect(tb).toHaveLength(1);
    expect(ta[0]!.body).toContain("legacy-empty-a");
    expect(tb[0]!.body).toContain("legacy-empty-b");
    expect(ta[0]!.assigneeAgentId).toBe(one.ceo.id);
    expect(tb[0]!.assigneeAgentId).toBe(two.ceo.id);
    expect(await ticketWakes(c, ta[0]!.id)).toHaveLength(1);
    expect(await ticketWakes(c, tb[0]!.id)).toHaveLength(1);
    expect((await c.db.select().from(settings).where(eq(settings.key, SKILL_ATTENTION_SCAN_KEY))).length).toBe(1);

    const again = await c.skillsAttention.scanOnce();
    expect(again.skipped).toBe(true);
    expect((await companyTickets(c, one.company.id)).length).toBe(1);
    expect((await companyTickets(c, two.company.id)).length).toBe(1);
    expect(await ticketWakes(c, ta[0]!.id)).toHaveLength(1);
    expect(await ticketWakes(c, tb[0]!.id)).toHaveLength(1);
  });

  it("skills list shows each row's recorded source URL and commit", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = await c.company("List");
    const [s] = await c.db.insert(skills).values({ companyId: company.id, name: "sourced", description: "From a link.", source: "link", sourceUrl: "https://github.com/acme/sourced/tree/main", sourceRef: A, files: full("sourced"), sizeBytes: 10 }).returning();
    await c.db.insert(agentSkills).values({ agentId: ceo.id, skillId: s!.id });
    const m = await c.agentAs(company.id, ceo.id);
    const listed = JSON.parse(textOf(await m.callTool({ name: "skills", arguments: { action: "list" } }))) as Array<{ name: string; sourceUrl: string | null; sourceRef: string | null }>;
    const row = listed.find((x) => x.name === "sourced")!;
    expect(row.sourceUrl).toBe("https://github.com/acme/sourced/tree/main");
    expect(row.sourceRef).toBe(A);
  });

  it("built-in CEO guidance names each state and keeps security review and the owner's decision", async () => {
    expect(CEO_TEMPLATE.instructions).toContain(CEO_SKILLS_GUIDANCE);
    for (const phrase of ["no instructions", "newer version", "last fetch failed", "nobody has it", "outside account", "Security review and the owner's decision still apply"]) expect(CEO_SKILLS_GUIDANCE.toLowerCase()).toContain(phrase.toLowerCase());
    // An existing CEO whose own instructions predate this gets the same guidance in a run's prompt.
    const c = (ctx = await setup());
    const { company, ceo, project } = await c.company("Existing");
    await c.db.update(agents).set({ instructions: "An old custom instruction." }).where(eq(agents.id, ceo.id));
    const reg = (await c.req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
    const commands: Array<{ type: string; prompt?: string }> = [];
    c.runners.connect(reg.runnerId, (cmd) => {
      commands.push(cmd as { type: string; prompt?: string });
      return true;
    });
    expect((await c.req("POST", `/api/projects/${project.id}/tickets`, { title: "Check the library", assigneeAgentId: ceo.id })).statusCode).toBe(201);
    await c.scheduler.slow();
    await c.scheduler.tick();
    const start = commands.find((cmd) => cmd.type === "run.start" && typeof cmd.prompt === "string");
    expect(start?.prompt ?? "").toContain(CEO_SKILLS_GUIDANCE);
  });
});
