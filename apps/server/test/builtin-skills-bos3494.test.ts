// BOS-3494: Boss Man ships the outcome-first-design skill (BOS-3486) to every company, so the agents who
// write or review plans and designs have it from their first run with no proposal, no security review and
// no owner setup. It reaches the hire templates listed on the built-in entry and the CEO; an existing
// company gets it once on seeding (respecting a Take); and a CEO can still give it to any other agent.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AGENT_TEMPLATES, CEO_TEMPLATE } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, agentSkills, runs, skills } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { BUILTIN_SKILLS, builtinSkillsForTemplate } from "../src/services/builtin-skills.js";
import { seedBuiltins, skillsForRun } from "../src/services/skills.js";

const SKILL = "outcome-first-design";
// The templates the ticket names whose agents write or review plans, plus the CEO.
const TEMPLATES = ["senior-dev", "engineer", "senior-infra", "product-manager", "designer", "security-reviewer", "adversarial-reviewer", "qa"];

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: Buffer.alloc(32, 7) }, secureCookies: false, tickOnWake: false, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const agentAs = async (agentId: string) => {
    const runId = randomUUID();
    await db.insert(runs).values({ id: runId, companyId: company.id, agentId, startedAt: new Date() });
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  return { ...built, db, close, base, req, company, ceo, agentAs };
}

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");

/** The built-in's names an agent holds, read from the join table. */
async function heldSkillNames(c: NonNullable<typeof ctx>, agentId: string) {
  const rows = await c.db.select({ name: skills.name }).from(agentSkills).innerJoin(skills, eq(skills.id, agentSkills.skillId)).where(eq(agentSkills.agentId, agentId));
  return rows.map((r) => r.name);
}

describe("built-in outcome-first-design skill (BOS-3494)", () => {
  it("is a built-in that names the plan-writing and reviewing templates and the CEO", () => {
    const skill = BUILTIN_SKILLS.find((s) => s.name === SKILL)!;
    expect(skill).toBeTruthy();
    expect(skill.when, "ungated: every company gets it").toBeUndefined();
    for (const t of [...TEMPLATES, "ceo"]) expect(builtinSkillsForTemplate(t)).toContain(SKILL);
    // A template nobody listed does not get it by default.
    expect(builtinSkillsForTemplate("writer")).not.toContain(SKILL);
    // Every listed worker template and the CEO show it as a default skill on the hire card.
    for (const t of TEMPLATES) expect(AGENT_TEMPLATES.find((x) => x.id === t)!.defaultSkills ?? [], t).toContain(SKILL);
    expect(CEO_TEMPLATE.defaultSkills ?? []).toContain(SKILL);
  });

  it("a fresh company's hires on every listed template, and its CEO, have it from their first run", async () => {
    const c = (ctx = await setup());
    // The CEO is created with the company; the seed on its first run gives it the skill.
    expect((await skillsForRun(c.db, c.ceo.id)).give.map((s) => s.name)).toContain(SKILL);
    expect(await heldSkillNames(c, c.ceo.id)).toContain(SKILL);
    for (const t of TEMPLATES) {
      const a = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: `A-${t}`, template: t })).json() as { id: string };
      expect((await skillsForRun(c.db, a.id)).give.map((s) => s.name), t).toContain(SKILL);
    }
    // Exactly one library row, and it carries both files with no second copy.
    const rows = await c.db.select().from(skills).where(and(eq(skills.companyId, c.company.id), eq(skills.name, SKILL)));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.source).toBe("builtin");
    expect((rows[0]!.files as Array<{ path: string }>).map((f) => f.path).sort()).toEqual(["SKILL.md", "worked-example-unpriced-model.md"]);
  });

  it("in an existing company, agents on the listed templates and the CEO get it once on seeding", async () => {
    const c = (ctx = await setup());
    // Hires made before the library had this built-in. Give them the template only, with no skills, then
    // remove the skill row and every give so this is the state an already-running company is in the first
    // time the seed runs after the update.
    const ids: string[] = [];
    for (const t of TEMPLATES) {
      const a = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: `Old-${t}`, template: t })).json() as { id: string };
      ids.push(a.id);
    }
    const [oldRow] = await c.db.select().from(skills).where(and(eq(skills.companyId, c.company.id), eq(skills.name, SKILL)));
    await c.db.delete(agentSkills).where(eq(agentSkills.skillId, oldRow!.id));
    await c.db.delete(skills).where(eq(skills.id, oldRow!.id));
    expect(await heldSkillNames(c, c.ceo.id)).not.toContain(SKILL);

    await seedBuiltins(c.db, c.company.id);
    for (const id of ids) expect(await heldSkillNames(c, id)).toContain(SKILL);
    expect(await heldSkillNames(c, c.ceo.id)).toContain(SKILL);
    // Never added twice: seeding again leaves exactly one row per holder.
    await seedBuiltins(c.db, c.company.id);
    const count = await c.db.select().from(agentSkills).innerJoin(skills, eq(skills.id, agentSkills.skillId)).where(eq(skills.name, SKILL));
    expect(count.filter((r) => r.agent_skills.agentId === ids[0])).toHaveLength(1);
  });

  it("a Take is respected: reseeding does not put it back", async () => {
    const c = (ctx = await setup());
    const engineer = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Ed", template: "engineer" })).json() as { id: string };
    expect(await heldSkillNames(c, engineer.id)).toContain(SKILL);
    const m = await c.agentAs(c.ceo.id);
    expect(textOf(await m.callTool({ name: "skills", arguments: { action: "take", skill: SKILL, agent: "Ed" } }))).toContain("no longer has");
    await seedBuiltins(c.db, c.company.id);
    expect(await heldSkillNames(c, engineer.id)).not.toContain(SKILL);
    // The library row stays, so an explicit give can bring it back.
    expect((await c.db.select().from(skills).where(and(eq(skills.companyId, c.company.id), eq(skills.name, SKILL)))).length).toBe(1);
  });

  it("the CEO can give it to any agent with skills give, with no proposal or review", async () => {
    const c = (ctx = await setup());
    // A writer is not on any listed template, so it does not have the skill by default.
    const writer = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Wren", template: "writer" })).json() as { id: string };
    expect(await heldSkillNames(c, writer.id)).not.toContain(SKILL);
    const m = await c.agentAs(c.ceo.id);
    expect(textOf(await m.callTool({ name: "skills", arguments: { action: "give", skill: SKILL, agent: "Wren" } }))).toBe("Wren has the outcome-first-design skill from their next run.");
    expect(await heldSkillNames(c, writer.id)).toContain(SKILL);
    expect((await skillsForRun(c.db, writer.id)).give.map((s) => s.name)).toContain(SKILL);
  });

  it("skills list shows a readable source label on every skill, and the built-in reads 'Built in to Boss Man' (BOS-3522)", async () => {
    const c = (ctx = await setup());
    const m = await c.agentAs(c.ceo.id);
    // A skill the CEO wrote, so the list holds more than one source.
    await c.req("POST", `/api/companies/${c.company.id}/skills`, { name: "house-style", description: "How we write", body: "Write plainly." });
    const listed = JSON.parse(textOf(await m.callTool({ name: "skills", arguments: { action: "list" } }))) as Array<{ name: string; source?: string }>;
    expect(listed.find((s) => s.name === SKILL)?.source).toBe("Built in to Boss Man");
    expect(listed.length).toBeGreaterThan(0);
    for (const s of listed) expect(typeof s.source === "string" && s.source.length > 0, `${s.name} has a source label`).toBe(true);
  });

  it("skills give without skill is refused with a message that names the skill field (BOS-3522)", async () => {
    const c = (ctx = await setup());
    await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Wren", template: "writer" });
    const m = await c.agentAs(c.ceo.id);
    // `name` is the wrong field: the old refusal read as if both skill and agent were missing.
    const noSkill = textOf(await m.callTool({ name: "skills", arguments: { action: "give", name: SKILL, agent: "Wren" } }));
    expect(noSkill).toContain("`skill`");
    expect(noSkill).not.toContain("agent's name");
    const noAgent = textOf(await m.callTool({ name: "skills", arguments: { action: "give", skill: SKILL } }));
    expect(noAgent).toContain("`agent`");
    expect(noAgent).not.toContain("skill's name");
  });

  it("a built-in cannot be deleted, so every company keeps it", async () => {
    const c = (ctx = await setup());
    await seedBuiltins(c.db, c.company.id);
    const [row] = await c.db.select().from(skills).where(and(eq(skills.companyId, c.company.id), eq(skills.name, SKILL)));
    const del = await c.req("DELETE", `/api/companies/${c.company.id}/skills/${row!.id}`);
    expect(del.statusCode).toBe(400);
    expect((del.json() as { message?: string }).message ?? "").toMatch(/built in/i);
  });
});
