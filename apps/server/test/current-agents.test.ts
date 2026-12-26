import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { strFromU8, unzipSync } from "fflate";
import { MARKED } from "@boss-man/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { agentsService, currentAgents } from "../src/services/agents.js";
import { skillsService } from "../src/services/skills.js";
import { issueRunToken } from "../src/mcp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, companies, fundingSources, runs, tickets, wakes, watchdogFlags } from "../src/db/schema.js";
import { delegateTarget } from "../src/mcp-common.js";
import { resolveFollowUpAssignees } from "../src/services/hand-offs.js";
import { resolveWaitFor } from "../src/services/event-waits.js";
import { readCompanySettings } from "../src/services/company-settings-read.js";
import { exportCompany } from "../src/services/company-export.js";
import { infraEngineer } from "../src/services/stuck-fixers.js";
import { productManager } from "../src/services/stuck-ledger-readback.js";
import { readSupply } from "../src/services/stuck-ledger-supply.js";
import { legacyMarks, securityReviewers } from "../src/services/review-policy.js";
import { namedColleague } from "../src/services/blocked-who-acts.js";
import { findReleaseManager } from "../src/services/release-log.js";
import { priorityWatchService } from "../src/services/priority-watch.js";
import { HELD_AGENT } from "../src/services/fair-share.js";
import { githubWatchService } from "../src/services/github-watch.js";
import { dueChatReport } from "../src/services/chat-report-back.js";
import { expectCurrentTeamOnly, seedTeam } from "./helpers.js";

let ctx: { close: () => Promise<void> } | undefined;
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  await ctx?.close();
  ctx = undefined;
});

/**
 * BOS-4237: every server agent list reads through the one currentAgents(companyId) helper, so a retired agent
 * cannot reappear on one screen. Each test here seeds the shared team (one active, one paused, one retired) and
 * checks its list with the shared assertion, so every list's test catches the slip the same way.
 */
async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  ctx = { close: async () => (await built.app.close(), await close()) };
  const agent = async (agentId: string) => {
    const runId = randomUUID();
    // A chat run is the one agent run whose server registers the board (BOS-4237 reads board's agent list).
    await db.insert(runs).values({ id: runId, companyId: company.id, agentId, purpose: "chat", startedAt: new Date() });
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  return { db, req, company, ceo, agent, built, base };
}
const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");

describe("currentAgents: every agent list leaves the retired agent out (BOS-4237)", () => {
  it("the helper itself returns the company's non-retired agents, CEO first", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const rows = await currentAgents(c.db, c.company.id);
    expectCurrentTeamOnly(rows, team, (r) => r.id, "The currentAgents helper");
    // The CEO of a new company is first, ahead of the seeded workers.
    expect(rows[0]!.role).toBe("ceo");
  });

  it("the companies list (/api/companies) leaves the retired agent out", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const companies = (await c.req("GET", "/api/companies")).json() as Array<{ id: string; agents: Array<{ id: string }> }>;
    const mine = companies.find((x) => x.id === c.company.id)!;
    expectCurrentTeamOnly(mine.agents, team, (r) => r.id, "The companies list");
  });

  it("the dashboard's agent cards leave the retired agent out", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const data = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json() as { agents: Array<{ id: string }> };
    expectCurrentTeamOnly(data.agents, team, (r) => r.id, "The dashboard's agent cards");
  });

  it("the agent-records list (/api/companies/:id/agent-records) leaves the retired agent out", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const body = (await c.req("GET", `/api/companies/${c.company.id}/agent-records`)).json() as { agents: Array<{ agentId: string }> };
    expectCurrentTeamOnly(body.agents, team, (r) => r.agentId, "The agent-records list");
  });

  it("the board's agent list (MCP board) leaves the retired agent out", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const raw = await (await c.agent(c.ceo.id)).callTool({ name: "board", arguments: {} });
    const board = JSON.parse(textOf(raw)) as { agents: Array<{ id: string }> };
    expectCurrentTeamOnly(board.agents, team, (r) => r.id, "The board's agent list");
  });

  it("the model options list (MCP model_options) leaves the retired agent out", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const raw = await (await c.agent(c.ceo.id)).callTool({ name: "model_options", arguments: {} });
    const options = JSON.parse(textOf(raw)) as { current: Array<{ id: string }> };
    expectCurrentTeamOnly(options.current, team, (r) => r.id, "The model options list");
  });

  it("the agent setup list (MCP agent_setup) leaves the retired agent out", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const raw = await (await c.agent(c.ceo.id)).callTool({ name: "agent_setup", arguments: {} });
    const rows = JSON.parse(textOf(raw)) as Array<{ name: string }>;
    const idOf = new Map([["Active Hand", team.active], ["On Break", team.paused], ["Gone Away", team.retired]]);
    expectCurrentTeamOnly(rows, team, (r) => idOf.get(r.name) ?? null, "The agent setup list");
  });

  it("the skills list and skill page leave the retired agent out of who has a skill", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const skills = skillsService(c.db);
    const skill = await skills.write(c.company.id, { name: "test-skill", description: "A test skill", body: "# Test\n\nDo it." });
    await skills.setHolders(c.company.id, skill.id, [team.active, team.paused, team.retired]);
    const list = await skills.list(c.company.id);
    expectCurrentTeamOnly(list.find((s) => s.id === skill.id)!.agents, team, (r) => r.id, "The skills list's holders");
    const page = await skills.get(c.company.id, skill.id);
    expectCurrentTeamOnly(page.agents, team, (r) => r.id, "The skill page's holders");
  });

  it("skills give and propose resolve agents through currentAgents and refuse the retired agent", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    await skillsService(c.db).write(c.company.id, { name: "test-skill", description: "A test skill", body: "# Test\n\nDo it." });
    const ceo = await c.agent(c.ceo.id);
    const give = (agent: string) => ceo.callTool({ name: "skills", arguments: { action: "give", skill: "test-skill", agent } });
    expect(textOf(await give("Active Hand"))).toContain("Active Hand has the test-skill skill");
    expect(textOf(await give("On Break"))).toContain("On Break has the test-skill skill");
    const retired = await give("Gone Away");
    expect(retired.isError).toBe(true);
    expect(textOf(retired)).toContain("No agent called Gone Away");
    const proposed = await ceo.callTool({
      name: "skills",
      arguments: { action: "propose", name: "draft-skill", why: "because", agents: ["Active Hand", "On Break", "Gone Away"], files: [{ path: "SKILL.md", content: "---\ndescription: x\n---\nBody." }] },
    });
    expect(proposed.isError).toBe(true);
    expect(textOf(proposed)).toContain("Gone Away");
    expect(team.retired).toBeTruthy();
  });

  it("ticket assignee, delegate, follow-up and event-wait lookups leave the retired agent out", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const project = await c.built.work.createProject(c.company.id, "App");
    const scope = { companyId: c.company.id, agentId: c.ceo.id, runId: randomUUID() };
    expect(await delegateTarget(c.db, scope, "Active Hand")).toEqual({ id: team.active });
    const delegateRetired = await delegateTarget(c.db, scope, "Gone Away");
    expect(delegateRetired).toEqual({ error: expect.stringContaining("No active agent called Gone Away") });
    if ("error" in delegateRetired) {
      expect(delegateRetired.error.split("Valid names: ")[1]).toContain("Active Hand");
      expect(delegateRetired.error.split("Valid names: ")[1]).not.toContain("Gone Away");
    }
    expect(await resolveFollowUpAssignees(c.db, c.company.id, [{ title: "Next step", assignee: "Active Hand", why: "because" }], true)).toEqual({ ids: [team.active], suggested: [null] });
    const followRetired = await resolveFollowUpAssignees(c.db, c.company.id, [{ title: "Next step", assignee: "Gone Away", why: "because" }], true);
    expect(followRetired).toEqual({ error: expect.stringContaining("No active agent called Gone Away") });
    if ("error" in followRetired) {
      expect(followRetired.error.split("Valid names: ")[1]).toContain("Active Hand");
      expect(followRetired.error.split("Valid names: ")[1]).not.toContain("Gone Away");
    }
    const ceo = await c.agent(c.ceo.id);
    const created = await ceo.callTool({ name: "create_ticket", arguments: { title: "Assigned work", project: "App", size: 1, assignee: "Gone Away" } });
    expect(created.isError).toBe(true);
    expect(textOf(created)).toContain("No active agent called Gone Away");
    const t = await c.built.work.createTicket(project.id, { title: "Ticket for update", assigneeAgentId: c.ceo.id });
    const updated = await ceo.callTool({ name: "update_ticket", arguments: { ticketId: t.id, assignee: "Gone Away", reason: "test" } });
    expect(updated.isError).toBe(true);
    expect(textOf(updated)).toContain("No active agent called Gone Away");
    const waiting = await c.built.work.createTicket(project.id, { title: "Waiting ticket", assigneeAgentId: c.ceo.id });
    await expect(resolveWaitFor(c.db, waiting, { event: "reply", from: "Gone Away" })).rejects.toThrow(/No colleague named "Gone Away"/);
    expect(await resolveWaitFor(c.db, waiting, { event: "reply", from: "Active Hand" })).toMatchObject({ event: "reply", spec: { from: "Active Hand", fromAgentId: team.active } });
    expect(await resolveWaitFor(c.db, waiting, { event: "reply", from: "On Break" })).toMatchObject({ event: "reply", spec: { from: "On Break", fromAgentId: team.paused } });
  });

  it("nudge and the Scrum Master's assign leave the retired agent out", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const nudge = await c.built.scheduler.nudge({ runId: randomUUID(), fromAgentId: c.ceo.id, to: "Gone Away", why: "please pick this up" });
    expect(nudge).toMatchObject({ ok: false });
    if (!nudge.ok) {
      const names = nudge.error.split("Names: ")[1] ?? "";
      expect(names).toContain("Active Hand");
      expect(names).toContain("On Break");
      expect(names).not.toContain("Gone Away");
    }
    const [sm] = await c.db.insert(agents).values({ companyId: c.company.id, name: "Scrum Master", role: "worker", agentKind: "claude", duty: "scrum_master", template: "scrum-master" } as never).returning();
    const on = await c.req("PATCH", `/api/companies/${c.company.id}/watchdog`, { scrumMasterAgentId: sm!.id, enabled: true, fixedSteps: false });
    expect(on.statusCode).toBe(200);
    const project = await c.built.work.createProject(c.company.id, "App");
    const t = await c.built.work.createTicket(project.id, { title: "Unassigned work" });
    await c.db.insert(watchdogFlags).values({ companyId: c.company.id, ticketId: t.id, rule: "unassigned", status: "open", lastFlaggedAt: new Date(), dueAt: new Date() });
    let message = "";
    try {
      await c.built.watchdog.assign(c.company.id, sm!.id, randomUUID(), { ticketId: t.id, to: "Gone Away", reason: "It needs an owner." });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("Assign to the CEO");
    expect(message).toContain("Active Hand");
    expect(message).not.toContain("Gone Away");
    expect(message).not.toContain("On Break");
    expect(team.active).toBeTruthy();
  });

  it("company export includes only current agents and keeps createdAt order", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    await c.db.update(agents).set({ createdAt: new Date("2027-01-01T00:00:00Z") }).where(eq(agents.id, team.active));
    await c.db.update(agents).set({ createdAt: new Date("2026-01-01T00:00:00Z") }).where(eq(agents.id, team.paused));
    const zip = await exportCompany(c.db, c.company.id, { wiki: false, tickets: "none" });
    const files = unzipSync(zip!.bytes);
    const rows = Object.keys(files)
      .filter((p) => /^agents\/[^/]+\/agent\.json$/.test(p))
      .map((p) => JSON.parse(strFromU8(files[p]!)) as { ref: string; name: string });
    expectCurrentTeamOnly(rows, team, (r) => r.ref, "The company export's agents");
    const seededOrder = rows.filter((r) => [team.active, team.paused].includes(r.ref)).map((r) => r.ref);
    expect(seededOrder).toEqual([team.paused, team.active]);
  });

  it("company settings read lists only current agents in funding and team sections", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const nameToId = new Map([["Active Hand", team.active], ["On Break", team.paused], ["Gone Away", team.retired]]);
    const noFunding = (await readCompanySettings(c.db, c.company.id, ["Funding"]))!.sections["Funding"] as { "Agents with no funding source": string[] };
    expectCurrentTeamOnly(noFunding["Agents with no funding source"].map((name) => ({ name })), team, (r) => nameToId.get(r.name) ?? null, "Settings agents with no funding source");
    const [source] = await c.db.insert(fundingSources).values({ name: "Example plan", kind: "subscription", provider: "anthropic" } as never).returning();
    await c.db.update(agents).set({ fundingSourceId: source!.id }).where(eq(agents.companyId, c.company.id));
    const withFunding = (await readCompanySettings(c.db, c.company.id, ["Funding"]))!.sections["Funding"] as { "Funding sources": Array<{ usedBy: string[] }> };
    const usedBy = withFunding["Funding sources"].find((s: any) => s.name === "Example plan")!.usedBy;
    expectCurrentTeamOnly(usedBy.map((name) => ({ name })), team, (r) => nameToId.get(r.name) ?? null, "Settings funding source usedBy");
  });

  it("start block lists only current agents as having no funding", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const body = (await c.req("GET", `/api/companies/${c.company.id}/start-block`)).json() as { noFunding: string[] };
    // Paused agents are not expected to start (BOS-4794), so the start block leaves the paused one out too.
    expectCurrentTeamOnly(body.noFunding.map((id) => ({ id })), team, (r) => r.id, "Start block agents with no funding", { paused: false });
    expect(body.noFunding).not.toContain(team.paused);
  });

  it("starter team hiring does not treat a retired agent as an existing hire", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id, {
      active: { template: "engineer" },
      paused: { template: "engineer" },
      retired: { template: "scrum-master" },
    });
    const funding = (await c.req("POST", "/api/funding-sources", { name: "Example plan", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    await c.req("PATCH", `/api/agents/${c.ceo.id}`, { agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: funding.id });
    await c.req("PATCH", `/api/companies/${c.company.id}`, { purpose: "code" });
    const res = await c.req("POST", `/api/companies/${c.company.id}/starter-team`, { roleIds: ["scrum-master"] });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { hired: string[] }).hired).toContain("Scrum Master");
    const all = await c.db.select().from(agents).where(eq(agents.companyId, c.company.id));
    const activeSm = all.filter((a) => a.template === "scrum-master" && !a.retiredAt);
    expect(activeSm).toHaveLength(1);
    expect(activeSm[0]!.id).not.toBe(team.retired);
  });

  it("wake-model harnesses in use leave the retired agent out", async () => {
    const c = await setup();
    await seedTeam(c.db, c.company.id, {
      active: { agentKind: "opencode" },
      paused: { agentKind: "codex" },
      retired: { agentKind: "antigravity" },
    });
    const body = (await c.req("GET", `/api/companies/${c.company.id}/wake-models`)).json() as { harnessesInUse: string[] };
    expect(body.harnessesInUse).toContain("opencode");
    expect(body.harnessesInUse).toContain("codex");
    expect(body.harnessesInUse).not.toContain("antigravity");
  });

  it("recommended setup offers template lines only for current agents", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id, {
      active: { template: "engineer", instructions: "- Legacy line." },
      paused: { template: "engineer", instructions: "- Legacy line." },
      retired: { template: "engineer", instructions: "- Legacy line." },
    });
    await c.req("PATCH", `/api/companies/${c.company.id}`, { purpose: "code" });
    const body = (await c.req("GET", `/api/companies/${c.company.id}/recommended-setup`)).json() as { items: Array<{ key: string; kind: string }> };
    const lines = body.items.filter((i) => i.kind === "lines").map((i) => ({ id: i.key.replace(/^lines:/, "") }));
    expectCurrentTeamOnly(lines, team, (r) => r.id, "Recommended setup template lines");
  });

  it("retro runner and release manager pick current agents, oldest first", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id, {
      active: { name: "Zed PM", template: "product-manager", createdAt: new Date("2026-01-02T00:00:00Z") },
      paused: { template: "product-manager" },
      retired: { name: "A Retired PM", template: "product-manager", createdAt: new Date("2025-01-01T00:00:00Z") },
    });
    const [alpha] = await c.db.insert(agents).values({ companyId: c.company.id, name: "Alpha PM", role: "worker", agentKind: "claude", template: "product-manager", createdAt: new Date("2026-02-01T00:00:00Z") } as never).returning();
    expect(await c.built.retro.isRetroAgent(c.company.id, team.active)).toBe(true);
    expect(await c.built.retro.isRetroAgent(c.company.id, alpha!.id)).toBe(false);
    expect(await c.built.retro.isRetroAgent(c.company.id, team.retired)).toBe(false);
    await c.db.update(agents).set({ template: "release-manager" }).where(eq(agents.companyId, c.company.id));
    expect((await findReleaseManager(c.db, c.company.id))?.id).toBe(team.active);
  });

  it("colleaguesMentioning and namedColleague leave the retired agent out", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id, {
      active: { instructions: "Ask Old Name about it." },
      paused: { instructions: "Ask Old Name about it." },
      retired: { instructions: "Ask Old Name about it." },
    });
    const found = await agentsService(c.db).colleaguesMentioning(c.company.id, c.ceo.id, "Old Name");
    expectCurrentTeamOnly(found, team, (r) => r.id, "Colleagues mentioning a renamed agent");
    expect(await namedColleague(c.db, c.company.id, c.ceo.id, "Waiting on Active Hand")).toBe("Active Hand");
    expect(await namedColleague(c.db, c.company.id, c.ceo.id, "Waiting on On Break")).toBe("On Break");
    expect(await namedColleague(c.db, c.company.id, c.ceo.id, "Waiting on Gone Away")).toBeNull();
  });

  it("review policy marks and security reviewers leave the retired agent out", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id, {
      active: { reviewKind: "security" },
      paused: { reviewKind: "security" },
      retired: { reviewKind: "security" },
    });
    const marks = (await legacyMarks(c.db, c.company.id)).security ?? [];
    expectCurrentTeamOnly(marks.map((id) => ({ id })), team, (r) => r.id, "Review policy legacy marks");
    const [co] = await c.db.select().from(companies).where(eq(companies.id, c.company.id));
    await c.db
      .update(companies)
      .set({ reviewPolicy: { ...co!.reviewPolicy, critical: { ...co!.reviewPolicy.critical, kinds: { ...co!.reviewPolicy.critical.kinds, security: MARKED } } } })
      .where(eq(companies.id, c.company.id));
    const reviewers = await securityReviewers(c.db, c.company.id);
    expectCurrentTeamOnly(reviewers, team, (r) => r.id, "Review policy security reviewers");
  });

  it("candidate lists for builders, fixers and free agents leave the retired agent out", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id, {
      active: { template: "engineer" },
      paused: { template: "engineer" },
      retired: { template: "engineer" },
    });
    const supply = await readSupply(c.db, c.company.id, new Date());
    expect(supply.demand).toContain("Active Hand");
    expect(supply.demand).not.toContain("On Break");
    expect(supply.demand).not.toContain("Gone Away");
    const teamIds = [team.active, team.paused, team.retired];
    await c.db.update(agents).set({ template: "senior-infra" }).where(inArray(agents.id, teamIds));
    expect((await infraEngineer(c.db, c.company.id))?.id).toBe(team.active);
    await c.db.update(agents).set({ template: "product-manager" }).where(inArray(agents.id, teamIds));
    expect((await productManager(c.db, c.company.id))?.id).toBe(team.active);
    await c.db.update(agents).set({ template: "engineer", title: "Developer" }).where(inArray(agents.id, teamIds));
    const project = await c.built.work.createProject(c.company.id, "App");
    const [busy] = await c.db.insert(agents).values({ companyId: c.company.id, name: "Dylan", title: "Developer", role: "worker", agentKind: "claude" } as never).returning();
    const now = new Date();
    const [t] = await c.db
      .insert(tickets)
      .values({ companyId: c.company.id, projectId: project.id, title: "Main's CI is failing", systemState: "ready", assigneeAgentId: busy!.id, urgent: true, lastActivityAt: new Date(now.getTime() - 10 * 60_000), stateChangedAt: new Date(now.getTime() - 10 * 60_000) })
      .returning();
    const [long] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: project.id, title: "Long low-priority job", systemState: "in_progress", assigneeAgentId: busy!.id, lastActivityAt: now, stateChangedAt: new Date(now.getTime() - 100 * 60_000) }).returning();
    await c.db.insert(runs).values({ companyId: c.company.id, agentId: busy!.id, ticketId: long!.id, startedAt: new Date(now.getTime() - 100 * 60_000) });
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: busy!.id, ticketId: t!.id, reason: "assigned", status: "queued", statusReason: HELD_AGENT, createdAt: new Date(now.getTime() - 31 * 60_000) });
    const told: string[] = [];
    const watch = priorityWatchService(c.db, { tellCeo: async ({ note }) => ({ id: String(told.push(note)) }), notify: async () => null, now: () => now });
    await watch.run(true);
    const note = told.join("\n");
    expect(note).toContain("Active Hand (Developer)");
    expect(note).not.toContain("Gone Away");
    expect(note).not.toContain("On Break");
  });

  it("GitHub watcher picks the Support agent and Security Reviewer through currentAgents", async () => {
    const c = await setup();
    const project = await c.built.work.createProject(c.company.id, "Site");
    const now = new Date();
    const stub = (handler: (u: URL) => unknown) =>
      (async (input: string | URL | Request) => {
        const u = new URL(String(input));
        const res = handler(u);
        return new Response(JSON.stringify(res ?? { message: "not found" }), { status: res === undefined ? 404 : 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
    {
      const team = await seedTeam(c.db, c.company.id, {
        active: { name: "Active Hand", template: "support" },
        paused: { name: "On Break", template: "support" },
        retired: { name: "Gone Away", template: "support" },
      });
      const woken: string[] = [];
      const svc = githubWatchService(c.db, {
        fetch: stub((u) => {
          if (u.pathname.endsWith("/issues")) return [{ id: 1, number: 1, title: "A new issue", body: "Hello", user: { login: "stranger" }, updated_at: now.toISOString() }];
          if (u.pathname.endsWith("/issues/comments")) return [];
          if (u.pathname === "/graphql") return { data: { repository: { discussions: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } }, rateLimit: { remaining: 4000, resetAt: new Date(now.getTime() + 3_600_000).toISOString() } } };
          return undefined;
        }),
        now: () => now,
        token: async () => "example-token",
        feedback: { createExternalNote: async () => ({ id: "note-1" }) },
        notify: async (agentId) => void woken.push(agentId),
        createTicket: async () => ({ id: "t-1" }),
        closeTicket: async () => undefined,
        alert: async () => undefined,
        clearCard: async () => undefined,
      });
      await svc.save(project.id, c.company.id, { enabled: true, repo: "example-owner/example-repo", watchIssues: true, watchDiscussions: false, watchAlerts: false });
      await svc.runOne(project.id);
      expect(woken).toEqual([team.active]);
    }
    {
      await seedTeam(c.db, c.company.id, {
        active: { name: "Active Hand", template: "security-reviewer" },
        paused: { name: "On Break", template: "security-reviewer" },
        retired: { name: "Gone Away", template: "security-reviewer" },
      });
      const created: Array<{ assigneeAgentId: string | null }> = [];
      const svc = githubWatchService(c.db, {
        fetch: stub((u) => {
          if (u.pathname.endsWith("/dependabot/alerts")) return [];
          if (u.pathname.endsWith("/secret-scanning/alerts")) return [{ number: 7, state: "open", secret_type_display_name: "Example token", secret: "should-not-appear" }];
          if (u.pathname.includes("/secret-scanning/alerts/7/locations")) return [{ type: "commit", details: { path: "src/config.ts", start_line: 1, commit_sha: "abcdef1234567" } }];
          return undefined;
        }),
        now: () => now,
        token: async () => "example-token",
        feedback: { createExternalNote: async () => null },
        notify: async () => undefined,
        createTicket: async (_projectId, input) => {
          created.push(input);
          return { id: "t-1" };
        },
        closeTicket: async () => undefined,
        alert: async () => undefined,
        clearCard: async () => undefined,
      });
      const project2 = await c.built.work.createProject(c.company.id, "Site 2");
      await svc.save(project2.id, c.company.id, { enabled: true, repo: "example-owner/example-repo", watchIssues: false, watchDiscussions: false, watchAlerts: true });
      await svc.runOne(project2.id);
      expect(created).toHaveLength(1);
      expect(created[0]!.assigneeAgentId).toBeTruthy();
      const secTeam = await c.db.select().from(agents).where(eq(agents.companyId, c.company.id));
      const activeSec = secTeam.find((a) => a.template === "security-reviewer" && !a.paused && !a.retiredAt);
      expect(created[0]!.assigneeAgentId).toBe(activeSec!.id);
    }
  });

  it("Synthetic usage names only current agents paid from the plan", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const [source] = await c.db.insert(fundingSources).values({ name: "Synthetic plan", kind: "subscription", provider: "synthetic" } as never).returning();
    await c.db.update(agents).set({ fundingSourceId: source!.id }).where(eq(agents.companyId, c.company.id));
    const view = await c.built.funding.syntheticUsage(c.company.id);
    const mine = view.find((v) => v.fundingSourceId === source!.id)!;
    const nameToId = new Map([["Active Hand", team.active], ["On Break", team.paused], ["Gone Away", team.retired]]);
    expectCurrentTeamOnly(mine.agents, team, (a) => nameToId.get(a.name) ?? null, "Synthetic usage agents");
  });

  it("chat report-back sends to the CEO when the ticket's chat agent is retired", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const project = await c.built.work.createProject(c.company.id, "App");
    const t = await c.built.work.createTicket(project.id, { title: "Chat ticket" });
    await c.db.update(tickets).set({ reportInChatAgentId: team.retired, reportInChatAt: new Date(), chatReportDueAt: new Date() }).where(eq(tickets.id, t.id));
    expect(await dueChatReport(c.db, t.id)).toEqual({ agentId: c.ceo.id });
  });
});
