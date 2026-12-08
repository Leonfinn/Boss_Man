// BOS-3616: the owner removes a skill nobody holds; it is refused with a plain reason while an agent holds it, and logged.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agentSkills, agents, skills } from "../src/db/schema.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const other = (await req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const second = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Designer" })).json() as { id: string };
  const write = async (companyId: string, name: string) => {
    const res = await req("POST", `/api/companies/${companyId}/skills`, { from: "written", name, description: `Does ${name}.`, body: "# Steps\n\nDo it." });
    expect(res.statusCode).toBe(201);
    return (res.json() as Array<{ id: string }>)[0]!.id;
  };
  return { ...built, db, close, company, other: other.company, worker, second, req, write };
}

const removed = (c: Awaited<ReturnType<typeof setup>>) => c.db.select().from(activity).where(eq(activity.kind, "skill.removed_by_owner"));

describe("BOS-3616: removing a skill from the library", () => {
  it("removes a skill nobody holds and says so in Activity, with the owner as the one who removed it", async () => {
    const c = (ctx = await setup());
    const id = await c.write(c.company.id, "claude-seo");
    const res = await c.req("DELETE", `/api/companies/${c.company.id}/skills/${id}`);
    expect(res.statusCode).toBe(204);
    expect(await c.db.select().from(skills).where(eq(skills.id, id))).toEqual([]);
    const [row] = await removed(c);
    expect(row).toMatchObject({ companyId: c.company.id, agentId: null });
    expect(row!.summary).toBe("The owner removed the skill claude-seo from the library. No agent had it.");
    expect(row!.detail).toMatchObject({ skillId: id, name: "claude-seo", source: "written" });
  });

  it("refuses while an agent holds it, names who, keeps the skill and logs nothing", async () => {
    const c = (ctx = await setup());
    const id = await c.write(c.company.id, "claude-seo");
    expect((await c.req("PUT", `/api/companies/${c.company.id}/skills/${id}/agents`, { agentIds: [c.worker.id] })).statusCode).toBe(200);
    const res = await c.req("DELETE", `/api/companies/${c.company.id}/skills/${id}`);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { message: string }).message).toBe('claude-seo can\'t be removed yet: Engineer still has it. Open the skill, untick that agent under "Who has it", save, then remove it.');
    expect(await c.db.select().from(skills).where(eq(skills.id, id))).toHaveLength(1);
    expect(await c.db.select().from(agentSkills).where(eq(agentSkills.skillId, id))).toHaveLength(1);
    expect(await removed(c)).toEqual([]);
  });

  it("names two holders, then removes it once the owner takes it from them", async () => {
    const c = (ctx = await setup());
    const id = await c.write(c.company.id, "claude-seo");
    await c.req("PUT", `/api/companies/${c.company.id}/skills/${id}/agents`, { agentIds: [c.worker.id, c.second.id] });
    const res = await c.req("DELETE", `/api/companies/${c.company.id}/skills/${id}`);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { message: string }).message).toContain("Designer and Engineer still have it");
    await c.req("PUT", `/api/companies/${c.company.id}/skills/${id}/agents`, { agentIds: [] });
    expect((await c.req("DELETE", `/api/companies/${c.company.id}/skills/${id}`)).statusCode).toBe(204);
  });

  it("a retired agent no longer holds a skill back, and its link goes with the skill", async () => {
    const c = (ctx = await setup());
    const id = await c.write(c.company.id, "claude-seo");
    await c.req("PUT", `/api/companies/${c.company.id}/skills/${id}/agents`, { agentIds: [c.worker.id] });
    await c.db.update(agents).set({ retiredAt: new Date() }).where(eq(agents.id, c.worker.id));
    expect((await c.req("DELETE", `/api/companies/${c.company.id}/skills/${id}`)).statusCode).toBe(204);
    expect(await c.db.select().from(agentSkills).where(eq(agentSkills.skillId, id))).toEqual([]);
  });

  it("never removes a built-in skill, or another company's skill", async () => {
    const c = (ctx = await setup());
    const list = (await c.req("GET", `/api/companies/${c.company.id}/skills`)).json() as Array<{ id: string; source: string }>;
    const builtin = list.find((s) => s.source === "builtin");
    expect(builtin).toBeTruthy();
    const res = await c.req("DELETE", `/api/companies/${c.company.id}/skills/${builtin!.id}`);
    expect(res.statusCode).toBe(400);
    expect(await c.db.select().from(skills).where(eq(skills.id, builtin!.id))).toHaveLength(1);
    const theirs = await c.write(c.other.id, "claude-seo");
    expect((await c.req("DELETE", `/api/companies/${c.company.id}/skills/${theirs}`)).statusCode).toBe(404);
    expect(await c.db.select().from(skills).where(eq(skills.id, theirs))).toHaveLength(1);
    expect(await removed(c)).toEqual([]);
  });

  it("works the same in a second company", async () => {
    const c = (ctx = await setup());
    const id = await c.write(c.other.id, "claude-seo");
    expect((await c.req("DELETE", `/api/companies/${c.other.id}/skills/${id}`)).statusCode).toBe(204);
    expect((await removed(c))[0]).toMatchObject({ companyId: c.other.id });
  });

  it("asks for the owner: no session, no removal", async () => {
    const c = (ctx = await setup());
    const id = await c.write(c.company.id, "claude-seo");
    const res = await c.app.inject({ method: "DELETE", url: `/api/companies/${c.company.id}/skills/${id}` });
    expect(res.statusCode).toBe(401);
    expect(await c.db.select().from(skills).where(eq(skills.id, id))).toHaveLength(1);
  });
});
