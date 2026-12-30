// BOS-3259: every company starts with the proven rules and lesson skills, tuned by the company's purpose.
//  - the 5 generic starter rules are in every agent's built-in guidance, the 4 code rules only with the Code purpose,
//    and the company's own rules box stays empty;
//  - the lesson skills (K2) reach every company, the code skills (K3 to K6) and homelab skills reach new hires only
//    when the purpose turns them on;
//  - the text names no Boss Man Co, agent, ticket number or this repository's scripts;
//  - an agent hired before the change keeps its instructions and skills;
//  - a new project brief starts with the starter lessons.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { AGENT_TEMPLATES, CEO_TEMPLATE, STARTER_LESSONS, STARTER_RULES_ALL, STARTER_RULES_CODE, type RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agentSkills, agents, companies, projects, runners, skills, wikiPages } from "../src/db/schema.js";
import { BUILTIN_SKILLS, builtinSkill } from "../src/services/builtin-skills.js";
import { FIXES_MERGE_CHECK_HELP } from "../src/mcp-common.js";
import { STARTER_SKILLS } from "../src/services/builtin-starter-skills.js";
import { MERGED_BLOCKED_REFUSAL } from "../src/services/watching-state.js";
import { briefSlug, writeLesson } from "../src/services/project-brief.js";
import { seedBuiltins, skillsForRun } from "../src/services/skills.js";
import { lessonsFrom, wikiService } from "../src/services/wiki.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.release?.();
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const commands: Extract<RunnerCommand, { type: "run.start" }>[] = [];
  let release: (() => void) | undefined;
  /** A company, optionally with a purpose picked; with a connected fake runner so a ticket can launch. */
  const company = async (name: string, purpose?: "code" | "documents" | "homelab" | "media") => {
    const made = (await req("POST", "/api/companies", { name })).json() as { company: { id: string }; ceo: { id: string } };
    if (purpose) expect((await req("PATCH", `/api/companies/${made.company.id}`, { purpose })).statusCode).toBe(200);
    return made;
  };
  const launchPrompt = async (companyId: string, ceoId: string) => {
    const project = (await req("POST", `/api/companies/${companyId}/projects`, { name: "Work" })).json() as { id: string };
    const reg = (await req("POST", `/api/companies/${companyId}/runner`)).json() as { runnerId: string };
    expect((await db.select().from(runners).where(eq(runners.id, reg.runnerId))).length).toBe(1);
    release = built.runners.connect(reg.runnerId, (c) => {
      if (c.type === "run.start") commands.push(c);
      return true;
    });
    await req("POST", `/api/projects/${project.id}/tickets`, { title: "Write the plan", assigneeAgentId: ceoId });
    await built.scheduler.slow();
    await built.scheduler.tick();
    return commands.at(-1)!.prompt;
  };
  const hire = async (companyId: string, name: string, template: string) => ((await req("POST", `/api/companies/${companyId}/agents`, { name, template })).json() as { id: string; instructions: string | null });
  const held = async (agentId: string) => (await db.select({ name: skills.name }).from(agentSkills).innerJoin(skills, eq(skills.id, agentSkills.skillId)).where(eq(agentSkills.agentId, agentId))).map((r) => r.name).sort();
  return { ...built, db, close, req, company, launchPrompt, hire, held, release: () => release?.() };
}

const names = (xs: Array<{ name: string }>) => xs.map((s) => s.name);
/** The ids of the built-ins by group, as the audit's skills section lists them. */
const K2 = ["hand-off-checklist", "assign-critical-path-first", "queued-lane-tickets-stay-blocked", "future-checks-get-their-own-watch-ticket", "close-the-build-park-the-check"];
const K3 = ["approved-waits-quietly-then-park-the-window", "merged-waits-quietly-for-go-live", "queued-check-waits-quietly"];
const K4 = ["bounded-adversarial-rounds", "bounded-security-rounds", "root-code-one-round-all-blockers", "measure-before-sending-back-on-a-criterion", "review-in-a-working-copy"];
const K5 = ["pre-review-self-check", "class-level-regression-tests", "qa-blocked-by-product-bug", "visual-checks-as-qa-tickets"];
const K6 = ["infra-prove-before-review", "existing-state-rollout-check", "environment-gate-failures"];
const HOMELAB = ["change-control-for-hosts", "host-and-service-inventory", "monitoring-someone-can-act-on"];

describe("starter rules in a run's prompt (BOS-3259)", () => {
  it("a Documents company's agent reads the 5 generic rules and none of the code rules, and its rules box is still empty", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = await c.company("Docs Co", "documents");
    const prompt = await c.launchPrompt(company.id, ceo.id);
    for (const rule of STARTER_RULES_ALL) expect(prompt).toContain(rule);
    for (const rule of STARTER_RULES_CODE) expect(prompt).not.toContain(rule);
    // The generic rules sit with the four safety rules, in the trusted part, before the untrusted brief.
    expect(prompt.indexOf(STARTER_RULES_ALL[0]!)).toBeLessThan(prompt.indexOf("<untrusted"));
    const [row] = await c.db.select({ rules: companies.standingRules }).from(companies).where(eq(companies.id, company.id));
    expect(row!.rules ?? "").toBe("");
  });

  it("a Code company's agent reads the 5 generic rules plus the 4 code rules, and its rules box is still empty", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = await c.company("Code Co", "code");
    const prompt = await c.launchPrompt(company.id, ceo.id);
    for (const rule of [...STARTER_RULES_ALL, ...STARTER_RULES_CODE]) expect(prompt).toContain(rule);
    const [row] = await c.db.select({ rules: companies.standingRules }).from(companies).where(eq(companies.id, company.id));
    expect(row!.rules ?? "").toBe("");
  });

  it("an existing company with no purpose set reads the generic rules and no code rules", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = await c.company("Old Co");
    const prompt = await c.launchPrompt(company.id, ceo.id);
    for (const rule of STARTER_RULES_ALL) expect(prompt).toContain(rule);
    for (const rule of STARTER_RULES_CODE) expect(prompt).not.toContain(rule);
  });
});

describe("starter skills by purpose (BOS-3259)", () => {
  it("ships the groups the audit lists: 5 lesson skills, K3 to K6, and 3 homelab skills, none twice", () => {
    expect(STARTER_SKILLS.map((s) => s.name).sort()).toEqual([...K2, ...K3, ...K4, ...K5, ...K6, ...HOMELAB].sort());
    expect(new Set(BUILTIN_SKILLS.map((s) => s.name)).size).toBe(BUILTIN_SKILLS.length);
    for (const name of K2) expect(builtinSkill(name)!.when).toBeUndefined();
    for (const name of [...K3, ...K4, ...K5]) expect(builtinSkill(name)!.when).toEqual(["codeLessonSkills"]);
    for (const name of K6) expect(builtinSkill(name)!.when).toEqual(["codeLessonSkills", "homelabSkills"]);
    for (const name of HOMELAB) expect(builtinSkill(name)!.when).toEqual(["homelabSkills"]);
  });

  it("every company's CEO holds the 5 lesson skills from its first run, whatever the purpose", async () => {
    const c = (ctx = await setup());
    for (const purpose of ["documents", "code", "homelab", "media", undefined] as const) {
      const { company, ceo } = await c.company(`Co ${purpose ?? "none"}`, purpose);
      const give = names((await skillsForRun(c.db, ceo.id)).give);
      for (const k of K2) expect(give, `${purpose}: ${k}`).toContain(k);
      // The CEO holds no gated skill, and a company whose purpose doesn't turn them on doesn't carry them in its library.
      for (const k of [...K3, ...K4, ...K5, ...K6, ...HOMELAB]) expect(give, `${purpose}: ${k}`).not.toContain(k);
      const library = (await c.db.select({ name: skills.name }).from(skills).where(eq(skills.companyId, company.id))).map((r) => r.name);
      expect(library, purpose).toEqual(expect.arrayContaining(K2));
      if (purpose !== "code" && purpose !== "homelab") for (const k of [...K3, ...K4, ...K5, ...K6, ...HOMELAB]) expect(library, `${purpose}: ${k}`).not.toContain(k);
    }
  });

  it("a Documents company's hires hold no code or homelab skill", async () => {
    const c = (ctx = await setup());
    const { company } = await c.company("Docs Co", "documents");
    for (const [name, template] of [["Ina", "senior-infra"], ["Dev", "engineer"], ["Rev", "security-reviewer"], ["Des", "designer"], ["Qi", "qa"]] as const) {
      const a = await c.hire(company.id, name, template);
      // BOS-3494: the ungated outcome-first-design reaches every listed template; no code or homelab skill does.
      expect(await c.held(a.id), template).toEqual(["outcome-first-design"]);
    }
  });

  it("a Code company's hires hold the code skills for their role (K3 to K6), and its infrastructure engineer holds no homelab skill", async () => {
    const c = (ctx = await setup());
    const { company } = await c.company("Code Co", "code");
    const infra = await c.hire(company.id, "Ina", "senior-infra");
    const dev = await c.hire(company.id, "Dev", "engineer");
    const rev = await c.hire(company.id, "Rev", "security-reviewer");
    const adv = await c.hire(company.id, "Adv", "adversarial-reviewer");
    const qa = await c.hire(company.id, "Qi", "qa");
    const designer = await c.hire(company.id, "Des", "designer");
    const heldBy = { infra: await c.held(infra.id), dev: await c.held(dev.id), rev: await c.held(rev.id), adv: await c.held(adv.id), qa: await c.held(qa.id), designer: await c.held(designer.id) };
    expect(heldBy.infra).toEqual(expect.arrayContaining([...K3, ...K6, "review-in-a-working-copy"]));
    expect(heldBy.dev).toEqual(expect.arrayContaining([...K3, "pre-review-self-check", "class-level-regression-tests"]));
    expect(heldBy.rev).toEqual(expect.arrayContaining(["bounded-security-rounds", "root-code-one-round-all-blockers", "measure-before-sending-back-on-a-criterion", "review-in-a-working-copy"]));
    expect(heldBy.adv).toEqual(expect.arrayContaining(["bounded-adversarial-rounds", "root-code-one-round-all-blockers", "review-in-a-working-copy"]));
    expect(heldBy.qa).toEqual(expect.arrayContaining(["qa-blocked-by-product-bug", "visual-checks-as-qa-tickets", "class-level-regression-tests"]));
    expect(heldBy.designer).toEqual(expect.arrayContaining([...K3, "visual-checks-as-qa-tickets"]));
    // Between them the code-purpose hires hold every one of K3 to K6.
    const all = new Set(Object.values(heldBy).flat());
    for (const k of [...K3, ...K4, ...K5, ...K6]) expect(all.has(k), k).toBe(true);
    for (const k of HOMELAB) expect(all.has(k), k).toBe(false);
  });

  it("a Homelab company's infrastructure engineer holds the 3 homelab skills and K6; a Code company's does not hold the homelab ones", async () => {
    const c = (ctx = await setup());
    const home = await c.company("Home Lab", "homelab");
    const infra = await c.hire(home.company.id, "Ina", "senior-infra");
    const held = await c.held(infra.id);
    expect(held).toEqual(expect.arrayContaining([...HOMELAB, ...K6]));
    // Homelab leaves out the code habits of K3 to K5.
    for (const k of [...K3, ...K4, ...K5]) expect(held, k).not.toContain(k);
    // A homelab company's engineer is the only role that gets them: an engineer hired there holds nothing gated.
    expect(await c.held((await c.hire(home.company.id, "Dev", "engineer")).id)).toEqual(["outcome-first-design"]);
    const code = await c.company("Code Co", "code");
    const codeInfra = await c.hire(code.company.id, "Ina", "senior-infra");
    const codeHeld = await c.held(codeInfra.id);
    for (const k of HOMELAB) expect(codeHeld, k).not.toContain(k);
  });

  it("the owner's switch on a toggle decides: code skills off in a Code company, or homelab skills on in a Documents one", async () => {
    const c = (ctx = await setup());
    const code = await c.company("Code Co", "code");
    expect((await c.req("PATCH", `/api/companies/${code.company.id}`, { purposeToggles: { codeLessonSkills: false } })).statusCode).toBe(200);
    expect(await c.held((await c.hire(code.company.id, "Dev", "engineer")).id)).toEqual(["outcome-first-design"]);
    const docs = await c.company("Docs Co", "documents");
    expect((await c.req("PATCH", `/api/companies/${docs.company.id}`, { purposeToggles: { homelabSkills: true } })).statusCode).toBe(200);
    expect(await c.held((await c.hire(docs.company.id, "Ina", "senior-infra")).id)).toEqual(expect.arrayContaining(HOMELAB));
  });
});

describe("template lines and existing agents (BOS-3259)", () => {
  it("a new hire in a Code company starts with the code lines; in a Documents company, and with the form's unchanged text, as the template says", async () => {
    const c = (ctx = await setup());
    const code = await c.company("Code Co", "code");
    const docs = await c.company("Docs Co", "documents");
    const tpl = AGENT_TEMPLATES.find((t) => t.id === "security-reviewer")!;
    const a = await c.hire(code.company.id, "Jay", "security-reviewer");
    expect(a.instructions).toContain(tpl.codeLines![0]);
    // The Hire form sends the template's own text back; that still counts as "as the template says".
    const viaForm = (await c.req("POST", `/api/companies/${code.company.id}/agents`, { name: "Kay", template: "security-reviewer", instructions: tpl.instructions })).json() as { instructions: string };
    expect(viaForm.instructions).toContain(tpl.codeLines![0]);
    // Text the owner changed is kept exactly.
    const edited = (await c.req("POST", `/api/companies/${code.company.id}/agents`, { name: "Lee", template: "security-reviewer", instructions: `${tpl.instructions}\nAlso: be brief.` })).json() as { instructions: string };
    expect(edited.instructions).toBe(`${tpl.instructions}\nAlso: be brief.`);
    const d = await c.hire(docs.company.id, "Moe", "security-reviewer");
    expect(d.instructions).toBe(tpl.instructions);
  });

  it("agents hired before the change keep their instructions and skills when a purpose is picked and the library is seeded", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = await c.company("Old Co");
    const eng = await c.hire(company.id, "Dev", "engineer");
    const rev = await c.hire(company.id, "Rev", "security-reviewer");
    const infra = await c.hire(company.id, "Ina", "senior-infra");
    // An agent row from before this change, with instructions that are no template's text at all.
    const [old] = await c.db.insert(agents).values({ companyId: company.id, name: "Olga", role: "worker", agentKind: "claude", template: "senior-dev", title: "Senior Developer", instructions: "You are the old senior developer.\nHand off to: nobody." }).returning();
    const before = await c.db.select({ id: agents.id, instructions: agents.instructions }).from(agents).where(eq(agents.companyId, company.id));
    // Picking Code now, and seeding the library as every list and run does, adds nothing to the agents already there.
    expect((await c.req("PATCH", `/api/companies/${company.id}`, { purpose: "code" })).statusCode).toBe(200);
    await seedBuiltins(c.db, company.id);
    await skillsForRun(c.db, eng.id);
    const after = await c.db.select({ id: agents.id, instructions: agents.instructions }).from(agents).where(eq(agents.companyId, company.id));
    expect(after.sort((x, y) => x.id.localeCompare(y.id))).toEqual(before.sort((x, y) => x.id.localeCompare(y.id)));
    expect(after.find((a) => a.id === eng.id)!.instructions).toBe(AGENT_TEMPLATES.find((t) => t.id === "engineer")!.instructions);
    expect(after.find((a) => a.id === ceo.id)!.instructions).toBe(CEO_TEMPLATE.instructions);
    expect(after.find((a) => a.id === old!.id)!.instructions).toBe("You are the old senior developer.\nHand off to: nobody.");
    // No gated skill arrives for an agent already hired; the ungated outcome-first-design (BOS-3494) may,
    // and nothing else.
    for (const a of [eng, rev, infra, old!]) {
      const held = await c.held(a.id);
      expect(held.filter((n) => n !== "outcome-first-design")).toEqual([]);
    }
  });
});

describe("the text every company reads (BOS-3259)", () => {
  // The same check as the shared test, here over everything the server ships: skills, rules, lines and lessons.
  const OWN = /Boss Man Co\b|HolidayHours|Stainbeck|\bBOS-\d+|\bDR-\d+|check-quick|check-all|check-guards|scripts\/|\bBoss Man's repo\b|\b(?:Kit|Penfold|Geoffrey|Brains|Florence|Rod|Rex|Jane|Freddy|Dougal|Zebedee|Soo|Bungle|Sooty|Morph|Zippy|Yaffle|Bagpuss|Moony|Brian)\b/;
  const textOf = (name: string) => Buffer.from(builtinSkill(name)!.files.find((f) => f.path === "SKILL.md")!.content, "base64").toString("utf8");

  it("no new skill, rule, template line or lesson names Boss Man Co, its agents, its scripts or a ticket number", () => {
    for (const s of STARTER_SKILLS) {
      const text = textOf(s.name);
      expect(text, s.name).not.toMatch(OWN);
      expect(text, s.name).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b|https?:\/\/|\/home\/|\/opt\/|\/var\//);
      expect(text.startsWith(`---\nname: ${s.name}\ndescription: ${s.description}\n---\n`), s.name).toBe(true);
      expect(s.description, s.name).not.toMatch(/: |\n/);
      expect(s.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(text.length, s.name).toBeLessThan(6000);
    }
    for (const line of [...STARTER_RULES_ALL, ...STARTER_RULES_CODE, ...STARTER_LESSONS]) expect(line).not.toMatch(OWN);
    for (const t of [...AGENT_TEMPLATES, CEO_TEMPLATE]) for (const line of t.codeLines ?? []) expect(line, t.id).not.toMatch(OWN);
  });

  // BOS-3890: work nobody has started waits in Backlog with its link; only started work that now waits goes to Blocked.
  it("no skill tells agents to park work they have not started in Blocked", () => {
    for (const s of STARTER_SKILLS) expect(textOf(s.name), s.name).not.toMatch(/\bqueue\b[^.\n]*\bas Blocked\b|\bthe rest are Blocked\b/i);
    expect(STARTER_SKILLS.map((s) => textOf(s.name)).join("\n")).toContain("leave it in Backlog with a waits-on link to their current one");
  });

  // Round 3 review: two skills told agents to do what the server refuses or handles another way. Each is pinned to the
  // product's own wording, so a change in the product that moves the rule fails here too.
  it("the go-live skill parks merged work in Watching, never Blocked (the server refuses Blocked for merged work)", () => {
    const text = textOf("merged-waits-quietly-for-go-live");
    expect(text).toMatch(/Watching/);
    expect(text).toMatch(/watching_for/);
    expect(text).toMatch(/watch_until/);
    expect(text).not.toMatch(/Blocked with blocked_until/);
    expect(text).toMatch(/never waits in Blocked/);
    // The product's own refusal names the same two facts, so the skill does not drift from it.
    expect(MERGED_BLOCKED_REFUSAL).toMatch(/never waits in Blocked/);
    expect(MERGED_BLOCKED_REFUSAL).toMatch(/state watching with watching_for/);
  });

  it("the gate-fault skill sends its worker readers to the CEO or a manager for the fixesMergeCheck mark (BOS-3427)", () => {
    const skill = builtinSkill("environment-gate-failures")!;
    // Both templates are workers: update_ticket refuses fixesMergeCheck from non-managers.
    expect(skill.templates).toEqual(["senior-infra", "scrum-master"]);
    const step4 = textOf("environment-gate-failures").split("\n").find((l) => l.startsWith("4. "))!;
    expect(step4).toMatch(/Ask the CEO or a manager/);
    expect(step4).not.toMatch(/on create_ticket/);
    expect(step4).toMatch(/refused/);
  });

  it("the skill's claim matches the server: update_ticket refuses fixesMergeCheck from a non-manager, create_ticket has no such input (BOS-3427)", () => {
    const src = readFileSync(fileURLToPath(new URL("../src/mcp-tickets.ts", import.meta.url)), "utf8");
    const tool = (name: string, next: string) => src.slice(src.indexOf(`"${name}",`), src.indexOf(`"${next}",`));
    // create_ticket exposes no fixesMergeCheck input, so a worker cannot set the mark there.
    const create = tool("create_ticket", "schedule_check");
    expect(create.length).toBeGreaterThan(1000);
    expect(create).not.toMatch(/fixesMergeCheck/);
    // update_ticket counts fixesMergeCheck as a change that only a manager (or the narrow own-assignee cases, which exclude it) may make.
    const update = tool("update_ticket", "set_ticket_state");
    expect(update).toMatch(/otherChange = [^\n]*fixesMergeCheck !== undefined/);
    expect(update).toMatch(/setupOnly = [^\n]*fixesMergeCheck === undefined/);
    expect(update).toMatch(/featureOnly = [^\n]*fixesMergeCheck === undefined/);
    expect(update).toMatch(/if \(!manager && !featureOnly && !setupOnly && \(otherChange[^\n]*Only your company's CEO or a manager can reorganise tickets/);
  });

  it("the shared gate-fault skill teaches the fixesMergeCheck mark, not hand-made waits-on links", () => {
    const text = textOf("environment-gate-failures");
    expect(text).toMatch(/fixesMergeCheck/);
    expect(text).toMatch(/Do not add waits-on links by hand/);
    expect(text).not.toMatch(/Link each affected ticket/);
    expect(builtinSkill("environment-gate-failures")!.description).not.toMatch(/waits-on/);
    // The product's mark holds the others in review until the fix is merged and live.
    expect(FIXES_MERGE_CHECK_HELP).toMatch(/merged and live/);
    expect(FIXES_MERGE_CHECK_HELP).toMatch(/Passed, held/);
  });
});

describe("starter lessons in a new project brief (BOS-3259)", () => {
  async function wikiSetup() {
    const c = (ctx = await setup());
    const { company } = await c.company("Brief Co");
    const [project] = await c.db.insert(projects).values({ companyId: company.id, name: "App", defaultBranch: "main" }).returning();
    return { c, company, project: project! };
  }

  it("the brief's first save gets the 4 starter lessons in its Lessons section, and a later save of it keeps them", async () => {
    const { c, company, project } = await wikiSetup();
    const wiki = wikiService(c.db);
    const body = "Describes commit abc1234 on main.\n\n## Objectives\n\nBuild it.\n";
    const first = await wiki.write(company.id, { slug: briefSlug(project.id), title: "App — project brief", body, agentId: null, runId: null });
    expect(lessonsFrom(first.page.body)).toEqual([...STARTER_LESSONS]);
    expect(first.page.body.startsWith(body.trimEnd())).toBe(true);
    // The owner approves a lesson: it adds to the starters, never replaces them.
    await writeLesson(c.db, { companyId: company.id, projectId: project.id, projectName: "App" }, "Check the migration number first.");
    const [page] = await c.db.select().from(wikiPages).where(eq(wikiPages.slug, briefSlug(project.id)));
    expect(lessonsFrom(page!.body)).toEqual([...STARTER_LESSONS, "Check the migration number first."]);
  });

  it("a brief an agent wrote with its own Lessons section keeps it, and a page that is not a brief gets nothing", async () => {
    const { c, company, project } = await wikiSetup();
    const wiki = wikiService(c.db);
    const own = "Describes commit abc1234 on main.\n\n## Lessons\n\n- Only this one.\n";
    const first = await wiki.write(company.id, { slug: briefSlug(project.id), title: "App — project brief", body: own, agentId: null, runId: null });
    expect(lessonsFrom(first.page.body)).toEqual(["Only this one."]);
    const other = await wiki.write(company.id, { title: "Meeting notes", body: "Notes.\n", agentId: null, runId: null });
    expect(other.page.body).toBe("Notes.\n");
  });

  it("a brief made by an owner-approved lesson with no page yet starts with the starters too", async () => {
    const { c, company, project } = await wikiSetup();
    await writeLesson(c.db, { companyId: company.id, projectId: project.id, projectName: "App" }, "First lesson.");
    const [page] = await c.db.select().from(wikiPages).where(eq(wikiPages.slug, briefSlug(project.id)));
    expect(lessonsFrom(page!.body)).toEqual([...STARTER_LESSONS, "First lesson."]);
  });
});
