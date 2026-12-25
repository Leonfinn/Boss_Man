// BOS-3819: the CEO asks for skills to be removed from the library with one owner card; nothing goes without the owner's press.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, decisions, runners, skills, ticketMessages, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true));
  void runnerRow;
  const ticket = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Clear the broken skills", assigneeAgentId: worker.id })).json() as { id: string };
  await built.scheduler.tick();
  const runId = sent.find((c): c is Extract<RunnerCommand, { type: "run.start" }> => c.type === "run.start")!.runId;
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return c;
  };
  const write = async (name: string) => {
    const res = await req("POST", `/api/companies/${company.id}/skills`, { from: "written", name, description: `Does ${name}.`, body: "# Steps\n\nDo it." });
    expect(res.statusCode).toBe(201);
    return (res.json() as Array<{ id: string }>)[0]!.id;
  };
  return { ...built, db, close, req, company, ceo, worker, ticket, mcp, write };
}

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;
const names = (c: Awaited<ReturnType<typeof setup>>) => c.db.select({ name: skills.name }).from(skills).where(eq(skills.companyId, c.company.id)).then((r) => r.map((x) => x.name));
const cards = (c: Awaited<ReturnType<typeof setup>>) => c.db.select().from(decisions).where(and(eq(decisions.companyId, c.company.id)))
  .then((r) => r.filter((d) => (d.context as { type?: string }).type === "skill_removal"));

describe("BOS-3819: the CEO asks to remove skills", () => {
  it("raises one owner-only card listing every skill, and removes nothing until the owner presses Remove them", async () => {
    const c = (ctx = await setup());
    for (const n of ["seo", "seo-audit", "seo-links", "seo-plan"]) await c.write(n);
    const asCeo = await c.mcp(c.ceo.id);
    const said = textOf(await asCeo.callTool({ name: "skills", arguments: { action: "remove", skillNames: ["seo-audit", "seo-links", "seo-plan"], why: "They are broken and no agent uses them.", ticketId: c.ticket.id } }));
    expect(said).toContain("Nothing is removed until they press");
    const [card, ...rest] = await cards(c);
    expect(rest).toEqual([]);
    expect(card).toMatchObject({ tier: "owner", status: "open", options: ["Remove them", "Keep them"], recommendedOption: "Remove them" });
    expect(card!.question).toContain("seo-audit, seo-links, seo-plan");
    expect(card!.question).toContain("They are broken and no agent uses them.");
    // Asking is not removing.
    expect(await names(c)).toEqual(expect.arrayContaining(["seo-audit", "seo-links", "seo-plan"]));

    // The CEO can neither answer the card nor withdraw it as a duplicate.
    const answered = await asCeo.callTool({ name: "decisions", arguments: { action: "answer", id: card!.id, answer: "Remove them" } });
    // An owner-tier card is not even on the CEO's list ("waiting for you"); OWNER_ONLY_ANSWER_TYPES is the second wall (card-check-option-tables.test.ts).
    expect(isError(answered)).toBe(true);
    const withdrawn = await asCeo.callTool({ name: "decisions", arguments: { action: "withdraw", id: card!.id, note: "This is a duplicate of another card", replacedBy: "none" } });
    expect(isError(withdrawn)).toBe(true);
    expect((await cards(c))[0]!.status).toBe("open");
    expect(await names(c)).toEqual(expect.arrayContaining(["seo-audit", "seo-links", "seo-plan"]));
    await asCeo.close();

    // Asking again for the same skills is the same card.
    const again = await c.mcp(c.ceo.id);
    expect(textOf(await again.callTool({ name: "skills", arguments: { action: "remove", skillNames: ["seo-plan", "seo-audit", "seo-links"], why: "Same ask." } }))).toContain("already has a card");
    await again.close();
    expect(await cards(c)).toHaveLength(1);

    // The owner presses Remove them: all three go, the result is on the ticket, and Activity says who.
    expect((await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: "Remove them" })).statusCode).toBe(200);
    const left = await names(c);
    for (const n of ["seo-audit", "seo-links", "seo-plan"]) expect(left).not.toContain(n);
    // A skill with a shorter, similar name that was not asked about stays.
    expect(left).toContain("seo");
    const messages = (await c.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, c.ticket.id))).map((m) => m.text);
    expect(messages.some((t) => t.includes("Removed from the skill library: seo-audit, seo-links, seo-plan."))).toBe(true);
    const log = await c.db.select().from(activity).where(eq(activity.kind, "skill.removed_by_owner"));
    expect(log.map((r) => (r.detail as { name: string }).name).sort()).toEqual(["seo-audit", "seo-links", "seo-plan"]);
    // The CEO's note may be batched with other notes (BOS-3703), so look at every wake it was given.
    const ceoWakes = await c.db.select().from(wakes).where(eq(wakes.agentId, c.ceo.id));
    expect(ceoWakes.some((w) => (w.reason === "skill decided" || w.note?.includes("skill decided")) && w.note?.includes("Removed from the skill library: seo-audit, seo-links, seo-plan."))).toBe(true);
  }, 20_000);

  it("Keep them removes nothing, tells the CEO, and the same skills can be asked about again", async () => {
    const c = (ctx = await setup());
    await c.write("seo-audit");
    const asCeo = await c.mcp(c.ceo.id);
    await asCeo.callTool({ name: "skills", arguments: { action: "remove", skillNames: ["seo-audit"], why: "Unused." } });
    const [card] = await cards(c);
    expect((await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: "Keep them", note: "Wait until next week." })).statusCode).toBe(200);
    expect((await cards(c))[0]!.status).not.toBe("open");
    expect(await names(c)).toContain("seo-audit");
    expect(await c.db.select().from(activity).where(eq(activity.kind, "skill.removed_by_owner"))).toEqual([]);
    const ceoWakes = await c.db.select().from(wakes).where(eq(wakes.agentId, c.ceo.id));
    expect(ceoWakes.some((w) => (w.reason === "skill decided" || w.note?.includes("skill decided")) && w.note?.includes('The owner pressed "Keep them"') && w.note?.includes("Wait until next week."))).toBe(true);
    expect(textOf(await asCeo.callTool({ name: "skills", arguments: { action: "remove", skillNames: ["seo-audit"], why: "Still unused." } }))).toContain("Asked the owner");
    expect(await cards(c)).toHaveLength(2);
    await asCeo.close();
  });

  it("refuses ask-advice and reissue so the CEO cannot rewrite the card to hide which skills go", async () => {
    const c = (ctx = await setup());
    await c.write("seo-audit");
    await c.write("seo-links");
    const asCeo = await c.mcp(c.ceo.id);
    await asCeo.callTool({ name: "skills", arguments: { action: "remove", skillNames: ["seo-audit", "seo-links"], why: "Unused." } });
    await asCeo.close();
    const [card] = await cards(c);
    const ask = await c.req("POST", `/api/decisions/${card!.id}/ask-advice`, { note: "Which ones?" });
    expect(ask.statusCode).toBe(422);
    expect(ask.body).toContain("The CEO asked to remove these skills, so it can't rewrite this card.");
    // Even if advice.state were somehow "asking", advise(reissue) refuses to rewrite the card in place.
    await c.db
      .update(decisions)
      .set({ context: sql`jsonb_set(${decisions.context}, '{advice}', ${JSON.stringify({ state: "asking", askedAt: new Date().toISOString() })}::jsonb)` })
      .where(eq(decisions.id, card!.id));
    await expect(
      c.decisions.advise({ id: card!.id, companyId: c.company.id, agentId: c.ceo.id, outcome: "reissue", question: "Remove one skill: seo-audit.", options: ["Remove them", "Keep them"], recommended: "Remove them", triedFirst: "Checked." }),
    ).rejects.toThrow("The CEO asked to remove these skills, so it can't rewrite this card.");
    expect((await cards(c))[0]!.question).toBe(card!.question);
  });

  it("refuses, and asks the owner nothing, while an agent holds a skill, for a built-in and for an unknown name, naming each", async () => {
    const c = (ctx = await setup());
    await c.write("seo-audit");
    await c.write("seo-links");
    const held = await c.write("seo-held");
    await c.req("PUT", `/api/companies/${c.company.id}/skills/${held}/agents`, { agentIds: [c.worker.id] });
    const builtin = ((await c.req("GET", `/api/companies/${c.company.id}/skills`)).json() as Array<{ name: string; source: string }>).find((s) => s.source === "builtin")!;
    const asCeo = await c.mcp(c.ceo.id);
    const r = await asCeo.callTool({ name: "skills", arguments: { action: "remove", skillNames: ["seo-audit", "seo-held", builtin.name, "no-such-skill"], why: "Clear out." } });
    expect(isError(r)).toBe(true);
    const said = textOf(r);
    expect(said).toContain("Nothing was asked of the owner.");
    expect(said).toContain("seo-held is still held by Engineer. Take it from them first (skills action take)");
    expect(said).toContain(`${builtin.name} is built in to Boss Man`);
    expect(said).toContain("No skill called no-such-skill.");
    expect(await cards(c)).toEqual([]);
    expect(await names(c)).toEqual(expect.arrayContaining(["seo-audit", "seo-links", "seo-held", builtin.name]));

    // Once the CEO takes it from the agent, the ask goes through.
    await asCeo.callTool({ name: "skills", arguments: { action: "take", skill: "seo-held", agent: "Engineer" } });
    expect(isError(await asCeo.callTool({ name: "skills", arguments: { action: "remove", skillNames: ["seo-held"], why: "Clear out." } }))).toBe(false);
    expect(await cards(c)).toHaveLength(1);
    await asCeo.close();
  });

  it("takes exact skill names only: a pack's name asks about nothing, so one name can't pull in more skills", async () => {
    const c = (ctx = await setup());
    const a = await c.write("seo-audit");
    const b = await c.write("seo-links");
    await c.db.update(skills).set({ pack: "example/seo-pack" }).where(eq(skills.id, a));
    await c.db.update(skills).set({ pack: "example/seo-pack" }).where(eq(skills.id, b));
    const asCeo = await c.mcp(c.ceo.id);
    const r = await asCeo.callTool({ name: "skills", arguments: { action: "remove", skillNames: ["example/seo-pack"], why: "Unused." } });
    expect(isError(r)).toBe(true);
    expect(textOf(r)).toContain("No skill called example/seo-pack.");
    expect(await cards(c)).toEqual([]);
    // Naming one skill of the pack asks about that skill alone.
    expect(isError(await asCeo.callTool({ name: "skills", arguments: { action: "remove", skillNames: ["seo-audit"], why: "Unused." } }))).toBe(false);
    const [card] = await cards(c);
    expect(card!.question).toContain("seo-audit");
    expect(card!.question).not.toContain("seo-links");
    await asCeo.close();
  });

  it("is the CEO's alone: another agent is refused and nothing is asked", async () => {
    const c = (ctx = await setup());
    await c.write("seo-audit");
    const asWorker = await c.mcp(c.worker.id);
    const r = await asWorker.callTool({ name: "skills", arguments: { action: "remove", skillNames: ["seo-audit"], why: "Unused." } });
    expect(isError(r)).toBe(true);
    expect(textOf(r)).toBe("Only your company's CEO can give, take or remove skills.");
    await asWorker.close();
    expect(await cards(c)).toEqual([]);
  });

  it("leaves a skill an agent was given after the card was raised, and says so on the ticket", async () => {
    const c = (ctx = await setup());
    await c.write("seo-audit");
    const late = await c.write("seo-late");
    const asCeo = await c.mcp(c.ceo.id);
    await asCeo.callTool({ name: "skills", arguments: { action: "remove", skillNames: ["seo-audit", "seo-late"], why: "Unused.", ticketId: c.ticket.id } });
    await asCeo.close();
    await c.req("PUT", `/api/companies/${c.company.id}/skills/${late}/agents`, { agentIds: [c.worker.id] });
    const [card] = await cards(c);
    expect((await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: "Remove them" })).statusCode).toBe(200);
    const left = await names(c);
    expect(left).not.toContain("seo-audit");
    expect(left).toContain("seo-late");
    const messages = (await c.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, c.ticket.id))).map((m) => m.text);
    expect(messages.some((t) => t.includes("Removed from the skill library: seo-audit.") && t.includes("Left in the library: seo-late (seo-late can't be removed yet: Engineer still has it."))).toBe(true);
  });

  it("a retired agent does not hold a skill back", async () => {
    const c = (ctx = await setup());
    const id = await c.write("seo-audit");
    await c.req("PUT", `/api/companies/${c.company.id}/skills/${id}/agents`, { agentIds: [c.worker.id] });
    await c.db.update(agents).set({ retiredAt: new Date() }).where(eq(agents.id, c.worker.id));
    const asCeo = await c.mcp(c.ceo.id);
    expect(isError(await asCeo.callTool({ name: "skills", arguments: { action: "remove", skillNames: ["seo-audit"], why: "Unused." } }))).toBe(false);
    await asCeo.close();
  });
});
