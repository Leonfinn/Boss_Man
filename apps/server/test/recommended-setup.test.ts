import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { STARTER_LESSONS, STARTER_RULES_ALL } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, companies, fundingSources, projects, settings, tickets, wikiPages } from "../src/db/schema.js";
import { briefSlug } from "../src/services/project-brief.js";
import { lessonsFrom } from "../src/services/wiki.js";

// BOS-3265: Settings → Company → Recommended setup. An existing company is never changed silently: the list shows what
// differs, and each row changes things only when its Apply is pressed, and can be undone.

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

type Item = { key: string; kind: string; title: string; lines: string[]; status: "todo" | "applied"; canApply: boolean; blockedBy?: string };

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const company = async (name: string) => {
    const r = (await req("POST", "/api/companies", { name })).json() as { company: { id: string }; ceo: { id: string } };
    return { id: r.company.id, ceoId: r.ceo.id };
  };
  const list = async (id: string) => ((await req("GET", `/api/companies/${id}/recommended-setup`)).json() as { purpose: string | null; items: Item[] }).items;
  const apply = (id: string, key: string) => req("POST", `/api/companies/${id}/recommended-setup/apply`, { key });
  const undo = (id: string, key: string) => req("POST", `/api/companies/${id}/recommended-setup/undo`, { key });
  const withModel = async (co: { id: string; ceoId: string }) => {
    const f = (await req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    await req("PATCH", `/api/agents/${co.ceoId}`, { agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: f.id });
  };
  return { ...built, db, close, req, company, list, apply, undo, withModel };
}

describe("recommended setup for existing companies (BOS-3265)", () => {
  it("lists only 'pick a purpose' for a company with no purpose, and changes nothing by listing", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Old Co");
    const before = await c.db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, co.id));
    const items = await c.list(co.id);
    expect(items.find((i) => i.kind === "purpose")).toMatchObject({ status: "todo", canApply: false });
    expect(items.some((i) => i.kind === "team" || i.kind === "toggle")).toBe(false);
    expect((await c.apply(co.id, "purpose")).statusCode).toBe(409);
    expect((await c.db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, co.id))).length).toBe(before.length);
  });

  it("offers the starter team after a purpose is picked, hires it on the CEO's model only on Apply, and undoes it", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Code Co");
    await c.withModel(co);
    const sourcesBefore = (await c.db.select().from(fundingSources)).length;
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    const team = (await c.list(co.id)).find((i) => i.key === "team")!;
    expect(team.status).toBe("todo");
    expect(team.lines.join(" ")).toContain("Scrum Master");
    // listing hired nobody
    expect((await c.db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, co.id), eq(agents.template, "scrum-master")))).length).toBe(0);
    expect((await c.apply(co.id, "team")).statusCode).toBe(200);
    const hired = await c.db.select({ id: agents.id, model: agents.model, retiredAt: agents.retiredAt }).from(agents).where(and(eq(agents.companyId, co.id), eq(agents.template, "scrum-master")));
    expect(hired.length).toBe(1);
    expect(hired[0]!.model).toBe("claude-opus-4-5");
    expect((await c.db.select().from(fundingSources)).length).toBe(sourcesBefore);
    expect((await c.list(co.id)).find((i) => i.key === "team")!.status).toBe("applied");
    // a second Apply makes no second copy
    await c.apply(co.id, "team");
    expect((await c.db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, co.id), eq(agents.template, "scrum-master")))).length).toBe(1);
    expect((await c.undo(co.id, "team")).statusCode).toBe(200);
    const after = await c.db.select({ retiredAt: agents.retiredAt }).from(agents).where(and(eq(agents.companyId, co.id), eq(agents.template, "scrum-master")));
    expect(after[0]!.retiredAt).not.toBeNull();
    expect((await c.list(co.id)).find((i) => i.key === "team")!.status).toBe("todo");
  });

  it("shows the template lines an agent lacks, adds them at the end on Apply, and takes exactly those out on Undo", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Lines Co");
    await c.withModel(co);
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    await c.apply(co.id, "team");
    const [senior] = await c.db.select({ id: agents.id, instructions: agents.instructions }).from(agents).where(and(eq(agents.companyId, co.id), eq(agents.template, "senior-dev")));
    // an agent hired before the lines existed: they are missing, and the owner's own line stays
    const old = (senior!.instructions ?? "").split("\n").filter((l) => !l.startsWith("- Reviews come first") && !l.startsWith("- Prove the cause")).concat("- My own house rule.").join("\n");
    await c.db.update(agents).set({ instructions: old }).where(eq(agents.id, senior!.id));
    const row = (await c.list(co.id)).find((i) => i.key === `lines:${senior!.id}`)!;
    expect(row.lines.length).toBeGreaterThanOrEqual(2);
    const before = (await c.db.select({ i: agents.instructions }).from(agents).where(eq(agents.id, senior!.id)))[0]!.i;
    expect(before).toBe(old);
    expect((await c.apply(co.id, row.key)).statusCode).toBe(200);
    const applied = (await c.db.select({ i: agents.instructions }).from(agents).where(eq(agents.id, senior!.id)))[0]!.i!;
    for (const l of row.lines) expect(applied).toContain(l);
    expect(applied).toContain("- My own house rule.");
    expect((await c.undo(co.id, row.key)).statusCode).toBe(200);
    expect((await c.db.select({ i: agents.instructions }).from(agents).where(eq(agents.id, senior!.id)))[0]!.i).toBe(old);
  });

  it("adds the 4 starter lessons to a brief that lacks them on Apply, and removes them on Undo", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Brief Co");
    // BOS-3864: the rest of the list (lessons included) appears once a purpose is chosen.
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    const [project] = await c.db.insert(projects).values({ companyId: co.id, name: "App", defaultBranch: "main" }).returning();
    await c.db.insert(wikiPages).values({ companyId: co.id, slug: briefSlug(project!.id), folder: "Projects/App", title: "App — project brief", body: "Describes commit abc1234 on main.\n\n## Lessons\n\n- Check the migration number first.\n" });
    const key = `lessons:${project!.id}`;
    const row = (await c.list(co.id)).find((i) => i.key === key)!;
    expect(row.lines).toEqual([...STARTER_LESSONS]);
    const body = async () => (await c.db.select({ b: wikiPages.body }).from(wikiPages).where(eq(wikiPages.slug, briefSlug(project!.id))))[0]!.b;
    expect(lessonsFrom(await body())).toEqual(["Check the migration number first."]);
    expect((await c.apply(co.id, key)).statusCode).toBe(200);
    expect(lessonsFrom(await body())).toEqual(["Check the migration number first.", ...STARTER_LESSONS]);
    expect((await c.undo(co.id, key)).statusCode).toBe(200);
    expect(lessonsFrom(await body())).toEqual(["Check the migration number first."]);
  });

  it("lists only jobs a purpose's roles can run but that were not started for it, and the CEO's jobs start when the purpose is picked", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Jobs Co");
    // BOS-3864: the rest of the list appears only once a purpose is chosen. BOS-3264 then starts the jobs the roles on
    // the team can do (the CEO's two), so they are not offered as Apply rows; the Product Manager's jobs are listed as
    // blocked until one is hired, and hiring one starts them (BOS-3264), so a job is never started by the list itself.
    await c.req("POST", `/api/companies/${co.id}/projects`, { name: "Main" });
    expect((await c.list(co.id)).some((i) => i.kind === "job")).toBe(false);
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    const pm = (await c.list(co.id)).find((i) => i.key === "job:feature-review")!;
    expect(pm.canApply).toBe(false);
    expect(pm.blockedBy).toContain("Product Manager");
    // The CEO's jobs were started by the purpose (BOS-3264), with their schedules, and are not offered for another Apply.
    expect((await c.list(co.id)).some((i) => i.key === "job:spend-check")).toBe(false);
    const made = (await c.db.select().from(tickets).where(eq(tickets.companyId, co.id))).filter((t) => t.title === "Monthly spend check");
    expect(made.length).toBe(1);
    expect(made[0]!.recurSchedule).not.toBeNull();
  });

  it("BOS-3877: a company that picks its purpose through the API gets the CEO's jobs by itself, so the list doesn't offer them, and the PM job waits for a PM", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Auto Co");
    await c.req("POST", `/api/companies/${co.id}/projects`, { name: "Main" });
    expect((await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" })).statusCode).toBe(200);
    const items = await c.list(co.id);
    // BOS-3264 started both CEO jobs when the purpose was picked: nothing for the owner to apply or undo.
    expect(items.some((i) => i.key === "job:spend-check" || i.key === "job:cock-ups-review")).toBe(false);
    expect((await c.db.select().from(tickets).where(eq(tickets.companyId, co.id))).some((t) => t.title === "Monthly spend check" && t.recurSchedule)).toBe(true);
    // The Product Manager's job is the one row left, as a hint: no button until the role is hired.
    expect(items.find((i) => i.key === "job:feature-review")).toMatchObject({ status: "todo", canApply: false });
    expect((await c.apply(co.id, "job:feature-review")).statusCode).toBe(409);
  });

  it("BOS-3877: a company whose purpose was saved before the jobs started by themselves still gets Apply and Undo for each job", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Early Co");
    await c.req("POST", `/api/companies/${co.id}/projects`, { name: "Main" });
    // The purpose is written straight to the row, as it was before BOS-3264: no hire or purpose change has run the auto-start.
    await c.db.update(companies).set({ purpose: "code" }).where(eq(companies.id, co.id));
    const row = (await c.list(co.id)).find((i) => i.key === "job:spend-check")!;
    expect(row).toMatchObject({ status: "todo", canApply: true });
    expect((await c.apply(co.id, row.key)).statusCode).toBe(200);
    expect((await c.list(co.id)).find((i) => i.key === row.key)!.status).toBe("applied");
    expect((await c.undo(co.id, row.key)).statusCode).toBe(200);
    expect((await c.list(co.id)).find((i) => i.key === row.key)).toMatchObject({ status: "todo", canApply: true });
  });

  it("lists a purpose toggle that differs from its preset and sets it back on Apply, then restores it on Undo", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Toggle Co");
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    await c.req("PATCH", `/api/companies/${co.id}`, { purposeToggles: { codeRules: false } });
    const row = (await c.list(co.id)).find((i) => i.key === "toggle:codeRules")!;
    expect(row.status).toBe("todo");
    const read = async () => (await c.db.select({ t: companies.purposeToggles }).from(companies).where(eq(companies.id, co.id)))[0]!.t!.codeRules;
    expect(await read()).toBe(false);
    await c.apply(co.id, row.key);
    expect(await read()).toBe(true);
    await c.undo(co.id, row.key);
    expect(await read()).toBe(false);
  });

  it("lists a company rule that repeats built-in guidance, names the line it removes, removes only that line on Apply, and puts it back on Undo", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Rules Co");
    // BOS-3864: rule rows list only once a purpose is chosen, along with the rest of the recommended setup.
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    const dup = STARTER_RULES_ALL[0]!.slice(2);
    const own = "Always greet the owner by first name in chat.";
    const text = `${own}\n${dup}\nNever deploy on a Friday.`;
    await c.req("PUT", `/api/companies/${co.id}/standing-rules`, { text });
    const items = await c.list(co.id);
    const rows = items.filter((i) => i.kind === "rule");
    expect(rows.length).toBe(1);
    expect(rows[0]!.lines[0]).toBe(dup);
    // BOS-3864: the heading names the rule line, so several such rows don't read as one repeated heading.
    expect(rows[0]!.title).toContain(dup.slice(0, 40));
    const read = async () => (await c.db.select({ t: companies.standingRules }).from(companies).where(eq(companies.id, co.id)))[0]!.t;
    expect((await c.apply(co.id, rows[0]!.key)).statusCode).toBe(200);
    expect(await read()).toBe(`${own}\nNever deploy on a Friday.`);
    expect((await c.undo(co.id, rows[0]!.key)).statusCode).toBe(200);
    expect(await read()).toBe(text);
  });

  it("lists no apply rows at all until a purpose is chosen (BOS-3864)", async () => {
    const c = (ctx = await setup());
    const co = await c.company("No Purpose Co");
    const dup = STARTER_RULES_ALL[0]!.slice(2);
    await c.req("PUT", `/api/companies/${co.id}/standing-rules`, { text: dup });
    const items = await c.list(co.id);
    expect(items.map((i) => i.kind)).toEqual(["purpose"]);
    // Once a purpose is picked the rest fills in, including the rule row.
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    expect((await c.list(co.id)).some((i) => i.kind === "rule")).toBe(true);
  });

  it("a company made with a purpose from the create form stores and records it, with the real merge-train switch (BOS-3864)", async () => {
    const c = (ctx = await setup());
    await c.db.insert(settings).values({ key: "merge_train", value: true });
    const r = (await c.req("POST", "/api/companies", { name: "Born With Purpose", purpose: "documents" })).json() as { company: { id: string; purpose: string; purposeToggles: Record<string, unknown> } };
    expect(r.company.purpose).toBe("documents");
    expect(r.company.purposeToggles?.documentsCloseWithoutRepo).toBe(true);
    // BOS-3941: the server-wide merge train switch stays what it really is, not the preset's "off".
    expect(r.company.purposeToggles?.mergeTrain).toBe(true);
    // BOS-3864: giving a purpose on create leaves the same activity record as picking it later.
    const records = await c.db.select({ summary: activity.summary }).from(activity).where(and(eq(activity.companyId, r.company.id), eq(activity.kind, "settings")));
    expect(records.some((x) => x.summary.includes("Owner picked the purpose Documents and wiki"))).toBe(true);
    // Its recommended setup is the purpose-gated list from the start, not the lone prompt.
    expect((await c.list(r.company.id)).some((i) => i.kind === "team")).toBe(true);
  });

  it("BOS-4645: applying the starter team starts no regular jobs or wiki pages, and Undo puts everything back", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Team Only Co");
    await c.withModel(co);
    await c.req("POST", `/api/companies/${co.id}/projects`, { name: "Main" });
    // The purpose is written straight to the row, as before BOS-3264: no starter job has run yet.
    await c.db.update(companies).set({ purpose: "code" }).where(eq(companies.id, co.id));
    const ticketIds = async () => (await c.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.companyId, co.id))).map((t) => t.id).sort();
    const pageIds = async () => (await c.db.select({ id: wikiPages.id }).from(wikiPages).where(eq(wikiPages.companyId, co.id))).map((p) => p.id).sort();
    const ticketsBefore = await ticketIds();
    const pagesBefore = await pageIds();
    expect((await c.apply(co.id, "team")).statusCode).toBe(200);
    // Only the roles were hired: no regular-job tickets and no log wiki pages.
    expect(await ticketIds()).toEqual(ticketsBefore);
    expect(await pageIds()).toEqual(pagesBefore);
    // The job rows stay on the list, now applyable with the Product Manager hired.
    const rows = await c.list(co.id);
    expect(rows.find((i) => i.key === "job:feature-review")).toMatchObject({ status: "todo", canApply: true });
    expect(rows.find((i) => i.key === "job:milestone-review")).toMatchObject({ status: "todo", canApply: true });
    expect(rows.find((i) => i.key === "team")!.status).toBe("applied");
    expect((await c.undo(co.id, "team")).statusCode).toBe(200);
    expect(await ticketIds()).toEqual(ticketsBefore);
    expect(await pageIds()).toEqual(pagesBefore);
    expect((await c.list(co.id)).find((i) => i.key === "team")!.status).toBe("todo");
  });

  it("BOS-4645: with the purpose set through the API, team Apply hands the cock-ups review to the senior developer and Undo gives it back to the CEO", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Handover Co");
    await c.withModel(co);
    await c.req("POST", `/api/companies/${co.id}/projects`, { name: "Main" });
    expect((await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" })).statusCode).toBe(200);
    const cockUps = async () => (await c.db.select().from(tickets).where(and(eq(tickets.companyId, co.id), eq(tickets.title, "Weekly cock-ups review"))))[0]!;
    expect((await cockUps()).assigneeAgentId).toBe(co.ceoId);
    const jobsBefore = (await c.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.companyId, co.id))).map((t) => t.id).sort();
    expect((await c.apply(co.id, "team")).statusCode).toBe(200);
    const senior = (await c.db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, co.id), eq(agents.template, "senior-dev"))))[0]!;
    expect((await cockUps()).assigneeAgentId).toBe(senior.id);
    // Apply added no jobs beyond the two the purpose already started for the CEO.
    expect((await c.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.companyId, co.id))).map((t) => t.id).sort()).toEqual(jobsBefore);
    expect((await c.undo(co.id, "team")).statusCode).toBe(200);
    expect((await cockUps()).assigneeAgentId).toBe(co.ceoId);
  });

  it("BOS-4645: the team row is disabled with the reason when the CEO has no funding", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Unfunded Co");
    await c.req("POST", `/api/companies/${co.id}/projects`, { name: "Main" });
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    const row = (await c.list(co.id)).find((i) => i.key === "team")!;
    expect(row.canApply).toBe(false);
    expect(row.blockedBy).toContain("Set what pays for the CEO first");
    expect((await c.apply(co.id, "team")).statusCode).toBe(409);
  });

  it("BOS-5137: ignores legacy stored toggle values and an applied row for a removed toggle, without touching them", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Legacy Toggles Co");
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    const [beforeRow] = await c.db.select({ t: companies.purposeToggles }).from(companies).where(eq(companies.id, co.id));
    const legacy = { ...beforeRow!.t!, decisionRecords: true, infraReviewOffered: true };
    await c.db.update(companies).set({ purposeToggles: legacy as never }).where(eq(companies.id, co.id));
    await c.db.insert(settings).values({
      key: `recommended-setup:${co.id}`,
      value: { applied: { "toggle:decisionRecords": { at: "2026-01-01T00:00:00.000Z", undo: { toggle: "decisionRecords", prev: false, title: "Decision records in the wiki: recommended On", what: "Applied from this list." } } } },
    });
    const res = await c.req("GET", `/api/companies/${co.id}/recommended-setup`);
    expect(res.statusCode).toBe(200);
    const items = (res.json() as { items: Item[] }).items;
    expect(items.some((i) => /decisionRecords|infraReviewOffered/.test(i.key))).toBe(false);
    expect((await c.db.select({ t: companies.purposeToggles }).from(companies).where(eq(companies.id, co.id)))[0]!.t).toMatchObject(legacy);
    // Another toggle can still be changed and saved, and its recommended row still works.
    await c.req("PATCH", `/api/companies/${co.id}`, { purposeToggles: { codeRules: false } });
    const after = (await c.db.select({ t: companies.purposeToggles }).from(companies).where(eq(companies.id, co.id)))[0]!.t!;
    expect(after).toMatchObject({ ...legacy, codeRules: false });
    expect((await c.list(co.id)).find((i) => i.key === "toggle:codeRules")).toMatchObject({ status: "todo", canApply: true });
  });

  it("refuses an item that is not on the list", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Nothing Co");
    expect((await c.apply(co.id, "toggle:codeRules")).statusCode).toBe(404);
    expect((await c.undo(co.id, "team")).statusCode).toBe(404);
  });
});
