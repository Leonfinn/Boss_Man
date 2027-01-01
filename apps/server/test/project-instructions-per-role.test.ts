import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_TEMPLATES, type RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, runs, wakes } from "../src/db/schema.js";
import { CODE_TEMPLATES, NON_CODE_TEMPLATES, loadsProjectInstructions, type ToolCaller } from "../src/mcp-audience.js";
import { SCRUM_MASTER } from "../src/services/run-capabilities.js";
import { REVIEW_REASON } from "../src/services/scheduler.js";

// BOS-4253 (trim 2 from BOS-3708): only code-changing developer roles (outside review wakes) receive the
// repository's ~20,000-character developer hand-in file (CLAUDE.md / AGENTS.md). The single source of truth
// is mcp-audience.ts, alongside TOOL_AUDIENCE and wakeProfile.

describe("single-source role table for developer hand-in files (BOS-4253)", () => {
  const EXPECTED_CODE = new Set(["engineer", "senior-dev", "senior-infra", "qa"]);

  it("classifies every built-in agent template in AGENT_TEMPLATES explicitly", () => {
    for (const tpl of AGENT_TEMPLATES) {
      expect(loadsProjectInstructions({ role: tpl.role, template: tpl.id, duty: tpl.duty ?? null }), `template ${tpl.id}`).toBe(EXPECTED_CODE.has(tpl.id));
    }
    expect([...CODE_TEMPLATES].sort()).toEqual([...EXPECTED_CODE].sort());
    expect([...NON_CODE_TEMPLATES].sort()).toEqual(AGENT_TEMPLATES.map((t) => t.id).filter((id) => !EXPECTED_CODE.has(id)).sort());
  });

  const CASES: Array<{ label: string; who: ToolCaller; reviewing?: boolean; expected: boolean }> = [
    // Non-code roles: must NOT receive the developer hand-in file.
    { label: "CEO", who: { role: "ceo", template: null }, expected: false },
    { label: "CEO even with engineer template", who: { role: "ceo", template: "engineer" }, expected: false },
    { label: "manager (with engineer template)", who: { role: "manager", template: "engineer" }, expected: false },
    { label: "manager (with no template)", who: { role: "manager", template: null }, expected: false },
    { label: "product manager", who: { role: "worker", template: "product-manager" }, expected: false },
    { label: "security reviewer", who: { role: "worker", template: "security-reviewer" }, expected: false },
    { label: "adversarial reviewer", who: { role: "worker", template: "adversarial-reviewer" }, expected: false },
    { label: "researcher", who: { role: "worker", template: "researcher" }, expected: false },
    { label: "writer", who: { role: "worker", template: "writer" }, expected: false },
    { label: "data and analytics", who: { role: "worker", template: "data-analytics" }, expected: false },
    { label: "support", who: { role: "worker", template: "support" }, expected: false },
    { label: "scrum master", who: { role: "worker", template: "scrum-master", duty: SCRUM_MASTER }, expected: false },
    { label: "scrum master (no duty set)", who: { role: "worker", template: "scrum-master" }, expected: false },
    { label: "assistant", who: { role: "worker", template: "assistant", duty: "assistant" }, expected: false },
    { label: "release manager", who: { role: "worker", template: "release-manager" }, expected: false },
    { label: "designer", who: { role: "worker", template: "designer" }, expected: false },
    { label: "wiki maintainer duty (no template)", who: { role: "worker", template: null, duty: "wiki" }, expected: false },
    { label: "wiki maintainer duty (even with engineer template)", who: { role: "worker", template: "engineer", duty: "wiki" }, expected: false },
    { label: "assistant duty (even with engineer template)", who: { role: "worker", template: "engineer", duty: "assistant" }, expected: false },
    { label: "plain second reader duty (no template)", who: { role: "worker", template: null, duty: "second_reader" }, expected: false },
    { label: "custom worker with no template and scrum-master duty", who: { role: "worker", template: null, duty: SCRUM_MASTER }, expected: false },
    { label: "null caller (fails closed)", who: null, expected: false },

    // Review wakes: even a developer role reviewing a branch does NOT receive the developer hand-in file.
    { label: "engineer on a review wake", who: { role: "worker", template: "engineer" }, reviewing: true, expected: false },
    { label: "senior developer on a review wake", who: { role: "worker", template: "senior-dev" }, reviewing: true, expected: false },
    { label: "senior infrastructure engineer on a review wake", who: { role: "worker", template: "senior-infra" }, reviewing: true, expected: false },
    { label: "QA on a review wake", who: { role: "worker", template: "qa" }, reviewing: true, expected: false },
    { label: "Blank developer on a review wake", who: { role: "worker", template: null }, reviewing: true, expected: false },
    { label: "engineer picked as Scrum Master on a review wake", who: { role: "worker", template: "engineer", duty: SCRUM_MASTER }, reviewing: true, expected: false },

    // Developer / code roles on non-review runs: MUST still receive the developer hand-in file.
    { label: "engineer", who: { role: "worker", template: "engineer" }, expected: true },
    { label: "senior developer", who: { role: "worker", template: "senior-dev" }, expected: true },
    { label: "senior infrastructure engineer", who: { role: "worker", template: "senior-infra" }, expected: true },
    { label: "QA", who: { role: "worker", template: "qa" }, expected: true },
    { label: "Blank / custom worker with no template and no duty", who: { role: "worker", template: null }, expected: true },
    { label: "unknown template with no duty (only known non-code withheld)", who: { role: "worker", template: "engineer-extra" }, expected: true },
    { label: "engineer picked as Scrum Master in Settings", who: { role: "worker", template: "engineer", duty: SCRUM_MASTER }, expected: true },
    { label: "senior developer picked as Scrum Master in Settings", who: { role: "worker", template: "senior-dev", duty: SCRUM_MASTER }, expected: true },
    { label: "senior infrastructure engineer picked as Scrum Master in Settings", who: { role: "worker", template: "senior-infra", duty: SCRUM_MASTER }, expected: true },
    { label: "QA picked as Scrum Master in Settings", who: { role: "worker", template: "qa", duty: SCRUM_MASTER }, expected: true },
  ];

  for (const c of CASES) {
    it(`${c.label}: loadsProjectInstructions === ${c.expected}`, () => {
      expect(loadsProjectInstructions(c.who, c.reviewing ?? false)).toBe(c.expected);
    });
  }
});

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, workspaceRoot: "/ws" });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "Roles Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Repo App" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example/app.git" });
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true), ["instruction-checkout"]);
  const hire = async (name: string, template?: string) =>
    (await req("POST", `/api/companies/${company.id}/agents`, template ? { name, template } : { name })).json() as { id: string };
  const starts = () => sent.filter((c): c is Extract<RunnerCommand, { type: "run.start" }> => c.type === "run.start");
  return { ...built, db, company, ceo, project, req, hire, starts, sent };
}

describe("scheduler run.start projectInstructions flag per role (BOS-4253)", () => {
  it("sends projectInstructions: false for every non-code role and review wake, and leaves it enabled for developer roles", async () => {
    const c = await setup();

    const manager = await c.hire("Boss", "engineer");
    await c.db.update(agents).set({ role: "manager" }).where(eq(agents.id, manager.id));
    const pm = await c.hire("Florence", "product-manager");
    const secReviewer = await c.hire("Jane", "security-reviewer");
    const advReviewer = await c.hire("Freddy", "adversarial-reviewer");
    const researcher = await c.hire("Rhea", "researcher");
    const writer = await c.hire("Soo", "writer");
    const data = await c.hire("Moony", "data-analytics");
    const support = await c.hire("Sam", "support");
    const release = await c.hire("Brian", "release-manager");
    const designer = await c.hire("Dora", "designer");

    const engineer = await c.hire("Penfold", "engineer");
    const seniorDev = await c.hire("Brains", "senior-dev");
    const seniorInfra = await c.hire("Zebedee", "senior-infra");
    const qa = await c.hire("Yaffle", "qa");
    const blankDev = await c.hire("Custom Dev");
    const smDev = await c.hire("Kit", "engineer");
    await c.db.update(agents).set({ duty: SCRUM_MASTER }).where(eq(agents.id, smDev.id));

    const nonCode: Array<[string, string]> = [
      ["CEO", c.ceo.id],
      ["manager", manager.id],
      ["product manager", pm.id],
      ["security reviewer", secReviewer.id],
      ["adversarial reviewer", advReviewer.id],
      ["researcher", researcher.id],
      ["writer", writer.id],
      ["data and analytics", data.id],
      ["support", support.id],
      ["release manager", release.id],
      ["designer", designer.id],
    ];

    const developers: Array<[string, string]> = [
      ["engineer", engineer.id],
      ["senior developer", seniorDev.id],
      ["senior infrastructure engineer", seniorInfra.id],
      ["QA", qa.id],
      ["Blank developer", blankDev.id],
      ["engineer picked as Scrum Master", smDev.id],
    ];

    // Check every non-code role assigned a ticket in a repo project.
    for (const [label, agentId] of nonCode) {
      await c.db.delete(wakes);
      c.sent.length = 0;
      const ticket = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: `Work for ${label}`, assigneeAgentId: agentId, state: "in_progress" })).json() as { id: string };
      await c.db.delete(wakes);
      await c.scheduler.wake({ agentId, ticketId: ticket.id, reason: "assigned", note: "Go." });
      await c.scheduler.tick();
      const start = c.starts().find((s) => s.agentId === agentId);
      expect(start, `${label} run started`).toBeDefined();
      expect(start!.projectInstructions, `${label} must not load developer hand-in file`).toBe(false);
      await c.db.update(runs).set({ endedAt: new Date() });
    }

    // Check every developer role assigned a ticket in a repo project.
    for (const [label, agentId] of developers) {
      await c.db.delete(wakes);
      c.sent.length = 0;
      const ticket = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: `Code for ${label}`, assigneeAgentId: agentId, state: "in_progress" })).json() as { id: string };
      await c.db.delete(wakes);
      await c.scheduler.wake({ agentId, ticketId: ticket.id, reason: "assigned", note: "Go." });
      await c.scheduler.tick();
      const start = c.starts().find((s) => s.agentId === agentId);
      expect(start, `${label} run started`).toBeDefined();
      expect(start!.projectInstructions, `${label} must still load developer hand-in file`).not.toBe(false);
      await c.db.update(runs).set({ endedAt: new Date() });
    }

    // Check a senior developer woken specifically for a review wake: must NOT load the developer hand-in file.
    await c.db.delete(wakes);
    c.sent.length = 0;
    const reviewTicket = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Review target", assigneeAgentId: engineer.id, state: "review" })).json() as { id: string };
    await c.db.delete(wakes);
    await c.scheduler.wake({
      agentId: seniorDev.id,
      ticketId: reviewTicket.id,
      reason: REVIEW_REASON,
      priority: 3,
      note: `- ${reviewTicket.id} "Review target": ready\n  Your code review, round 1.`,
    });
    await c.scheduler.tick();
    const reviewStart = c.starts().find((s) => s.agentId === seniorDev.id);
    expect(reviewStart, "senior developer review run started").toBeDefined();
    expect(reviewStart!.projectInstructions, "senior developer on review wake must not load developer hand-in file").toBe(false);
  }, 60_000);
});
