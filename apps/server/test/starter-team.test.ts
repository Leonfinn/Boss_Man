import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { CEO_WRITER_LINE, REVIEWS_FIRST } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, companies } from "../src/db/schema.js";

// BOS-3258: a new company is offered its starter team on one card after its purpose, and one approval hires every
// ticked role on the company's normal model and starts the Wiki Maintainer. The second reader is named in the review
// policy so medium-risk work no longer goes to the CEO. An existing company (no purpose) sees no card and nothing is
// hired when this ships.

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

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
  const funding = async () => ((await req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string });
  // The CEO is the first agent; a company's starter team runs on the same setup it runs on.
  const setUpCeo = async (co: { id: string; ceoId: string }, sourceId: string) => {
    await req("PATCH", `/api/agents/${co.ceoId}`, { agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: sourceId });
  };
  const team = async (id: string) => (await req("GET", `/api/companies/${id}/starter-team`)).json() as { purpose: string | null; roles: Array<{ id: string; name: string }>; hired: boolean };
  const hirePost = async (id: string, roleIds: string[]) => req("POST", `/api/companies/${id}/starter-team`, { roleIds });
  const live = async (id: string) => db.select({ name: agents.name, template: agents.template, duty: agents.duty, paused: agents.paused, agentKind: agents.agentKind, model: agents.model, fundingSourceId: agents.fundingSourceId, retiredAt: agents.retiredAt }).from(agents).where(and(eq(agents.companyId, id)));
  return { ...built, db, close, req, company, funding, setUpCeo, team, hirePost, live };
}

describe("starter team at setup (BOS-3258)", () => {
  it("shows no card and hires nobody for a company with no purpose (an existing company)", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Old Co");
    const t = await c.team(co.id);
    expect(t).toMatchObject({ purpose: null, roles: [] });
    // The Wiki Maintainer a new company starts with is paused; nothing else was added.
    const before = await c.live(co.id);
    expect(before.filter((a) => !a.retiredAt).map((a) => a.name).sort()).toEqual(["CEO", "Wiki Maintainer"]);
    // the call is refused without a purpose, so no hire happens there
    expect((await c.hirePost(co.id, ["scrum-master"])).statusCode).toBe(409);
    expect((await c.live(co.id)).length).toBe(before.length);
  });

  it("lists the Code roles: Scrum Master, Product Manager, second reviewer, Wiki Maintainer, Senior Developer and Security Reviewer", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Code Co");
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    const t = await c.team(co.id);
    expect(t.purpose).toBe("code");
    expect(t.roles.map((r) => r.name)).toEqual(["Scrum Master", "Product Manager", "Wiki Maintainer", "Senior Developer", "Security Reviewer"]);
    // the Senior Developer is the second reader for Code; it is not listed twice
    expect(t.roles.filter((r) => r.name === "Senior Developer").length).toBe(1);
  });

  it("hires every ticked Code role in one call, on the CEO's setup, unpaused, and names the senior developer for medium reviews", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Code Co");
    const f = await c.funding();
    await c.setUpCeo(co, f.id);
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    const ids = (await c.team(co.id)).roles.map((r) => r.id);
    const r = (await c.hirePost(co.id, ids)).json() as { hired: string[]; skipped: string[]; secondReader: string };
    expect(r.hired.sort()).toEqual(["Product Manager", "Scrum Master", "Security Reviewer", "Senior Developer", "Wiki Maintainer"].sort());
    const team = (await c.live(co.id)).filter((a) => !a.retiredAt);
    // nobody is paused and every starter role uses the CEO's normal model setup
    for (const a of team) {
      expect(a.paused, a.name).toBe(false);
      expect(a.agentKind).toBe("claude");
      expect(a.model).toBe("claude-opus-4-5");
      expect(a.fundingSourceId).toBe(f.id);
    }
    const seniorRow = (await c.live(co.id)).find((a) => a.template === "senior-dev");
    const seniorId = (await c.db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, co.id), eq(agents.template, "senior-dev"))))[0]!.id;
    expect(r.secondReader).toBe(seniorId);
    const [co2] = await c.db.select({ policy: companies.reviewPolicy }).from(companies).where(eq(companies.id, co.id));
    expect(co2!.policy.medium.reviewer).toBe(seniorId);
    expect(seniorRow).toBeTruthy();
    // The Scrum Master hired here is the one the watchdog watches with (duty scrum_master), not just a worker.
    const scrum = (await c.live(co.id)).find((a) => a.template === "scrum-master")!;
    expect(scrum.duty).toBe("scrum_master");
  });

  it("does not hire a role the owner unticked", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Code Co");
    const f = await c.funding();
    await c.setUpCeo(co, f.id);
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    const r = (await c.hirePost(co.id, ["scrum-master", "product-manager"])).json() as { hired: string[] };
    expect(r.hired.sort()).toEqual(["Product Manager", "Scrum Master"]);
    const team = (await c.live(co.id)).filter((a) => !a.retiredAt).map((a) => a.name);
    expect(team).toContain("Scrum Master");
    expect(team).toContain("Product Manager");
    expect(team).not.toContain("Senior Developer");
    expect(team).not.toContain("Security Reviewer");
    // leaving the second reader (the senior developer) unticked leaves the policy alone
    const [co2] = await c.db.select({ policy: companies.reviewPolicy }).from(companies).where(eq(companies.id, co.id));
    expect(co2!.policy.medium.reviewer).not.toBe("ceo");
    const seniorIds = await c.db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, co.id), eq(agents.template, "senior-dev")));
    expect(seniorIds.length).toBe(0);
  });

  it("adds each purpose's extra roles from the spec", async () => {
    const c = (ctx = await setup());
    const expectations: Record<string, string[]> = {
      documents: ["Writer"],
      homelab: ["Infrastructure Engineer"],
      media: ["Designer", "Writer"],
    };
    for (const [purpose, extras] of Object.entries(expectations)) {
      const co = await c.company(`${purpose} Co`);
      await c.req("PATCH", `/api/companies/${co.id}`, { purpose });
      const names = (await c.team(co.id)).roles.map((r) => r.name);
      for (const extra of extras) expect(names, `${purpose} adds ${extra}`).toContain(extra);
    }
  });

  it("refuses an empty tick and an unknown role rather than guessing", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Code Co");
    const f = await c.funding();
    await c.setUpCeo(co, f.id);
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    expect((await c.hirePost(co.id, [])).statusCode).toBe(400);
    expect((await c.hirePost(co.id, ["not-a-role"])).statusCode).toBe(400);
  });

  // BOS-3258 review: the plain second reader has no template, so it needs a marker the card finds on a later visit.
  // Without one the card never says "set up" and every repeat press makes another Second reviewer.
  it("hires exactly one Second reviewer for a purpose other than Code, and the card settles after one press", async () => {
    const c = (ctx = await setup());
    const f = await c.funding();
    for (const purpose of ["documents", "homelab", "media"]) {
      const co = await c.company(`${purpose} Co`);
      await c.setUpCeo(co, f.id);
      await c.req("PATCH", `/api/companies/${co.id}`, { purpose });
      const roles = (await c.team(co.id)).roles;
      expect(roles.some((r) => r.id === "second-reader"), `${purpose} offers a second reader`).toBe(true);
      const second = roles.find((r) => r.id === "second-reader")!;
      const res = await c.hirePost(co.id, [second.id]);
      expect(res.statusCode, `${purpose}: ${res.body}`).toBe(200);
      const first = res.json() as { hired: string[]; secondReader: string };
      expect(first.hired).toEqual(["Second reviewer"]);
      // A second press finds the one already hired instead of making another, and the review policy keeps that one.
      const again = (await c.hirePost(co.id, [second.id])).json() as { hired: string[]; skipped: string[]; secondReader: string };
      expect(again.hired).toEqual([]);
      expect(again.skipped).toEqual(["Second reviewer"]);
      expect(again.secondReader).toBe(first.secondReader);
      const readers = (await c.live(co.id)).filter((a) => a.duty === "second_reader");
      expect(readers.length, `${purpose} has one second reader`).toBe(1);
      const [co2] = await c.db.select({ policy: companies.reviewPolicy }).from(companies).where(eq(companies.id, co.id));
      expect(co2!.policy.medium.reviewer).toBe(first.secondReader);
      // Every listed role already on the team means the card reports the team as set up, so it stops asking.
      const full = (await c.hirePost(co.id, roles.map((r) => r.id))).json() as { hired: string[] };
      expect(full.hired).not.toContain("Second reviewer");
      expect((await c.team(co.id)).hired).toBe(true);
    }
  });

  it("BOS-4794: refuses a CEO setup whose account and program don't fit, naming what to fix and hiring nobody", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Code Co");
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    // Stored as an older save could leave it: an OpenAI source saved onto a Claude Code CEO directly (bypassing the
    // save check, as older rows could be).
    const openai = (await c.req("POST", "/api/funding-sources", { name: "OpenAI", kind: "api_payg", provider: "openai" })).json() as { id: string };
    await c.db.update(agents).set({ agentKind: "claude", fundingSourceId: openai.id }).where(eq(agents.id, co.ceoId));
    const before = (await c.live(co.id)).length;
    const res = await c.hirePost(co.id, ["scrum-master", "product-manager"]);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("Claude Code can't run on OpenAI");
    expect((await c.live(co.id)).length).toBe(before);
    expect((await c.live(co.id)).some((a) => a.template === "scrum-master" || a.template === "product-manager")).toBe(false);
    // The same for an OpenCode CEO on a Claude plan: its provider fits, but the plan's sign-in is Claude Code's.
    const plan = (await c.req("POST", "/api/funding-sources", { name: "Claude plan only", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    await c.db.update(agents).set({ agentKind: "opencode", fundingSourceId: plan.id }).where(eq(agents.id, co.ceoId));
    const planRes = await c.hirePost(co.id, ["scrum-master"]);
    expect(planRes.statusCode).toBe(409);
    expect(planRes.json().message).toContain("OpenCode can't use a Claude plan");
    expect((await c.live(co.id)).length).toBe(before);
  });

  it("refuses to hire before what pays for the CEO is set, so no role runs on an unknown account", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Code Co");
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "code" });
    expect((await c.hirePost(co.id, ["scrum-master"])).statusCode).toBe(409);
    expect((await c.live(co.id)).filter((a) => a.template === "scrum-master").length).toBe(0);
  });

  it("BOS-3864: a company created from the company list can set what pays for the CEO and then hire its starter team through the real routes", async () => {
    const c = (ctx = await setup());
    const created = (await c.req("POST", "/api/companies", { name: "Created Co", purpose: "code" })).json() as { company: { id: string; purpose: string }; ceo: { id: string } };
    const co = { id: created.company.id, ceoId: created.ceo.id };
    expect(created.company.purpose).toBe("code");
    // The new company has no account paying for its CEO yet, so the hire explains what is missing.
    expect((await c.hirePost(co.id, ["scrum-master"])).statusCode).toBe(409);
    const f = await c.funding();
    await c.setUpCeo(co, f.id);
    const roles = (await c.team(co.id)).roles;
    const hired = await c.hirePost(co.id, roles.map((r) => r.id));
    expect(hired.statusCode, hired.body).toBe(200);
    expect((await c.team(co.id)).hired).toBe(true);
  });

  it("BOS-5127: one starter-team approval gives the Second reviewer the reviews-first line and a Writer's company the CEO line", async () => {
    const c = (ctx = await setup());
    const f = await c.funding();
    for (const purpose of ["documents", "media"] as const) {
      const co = await c.company(`${purpose} Co`);
      await c.setUpCeo(co, f.id);
      await c.req("PATCH", `/api/companies/${co.id}`, { purpose });
      const roles = (await c.team(co.id)).roles;
      const res = await c.hirePost(co.id, roles.map((r) => r.id));
      expect(res.statusCode, res.body).toBe(200);
      const [ceo] = await c.db.select({ instructions: agents.instructions }).from(agents).where(eq(agents.id, co.ceoId));
      expect(ceo!.instructions, `${purpose} CEO`).toContain(CEO_WRITER_LINE);
      expect((ceo!.instructions ?? "").split(CEO_WRITER_LINE).length - 1, `${purpose} CEO line count`).toBe(1);
      const [reader] = await c.db.select({ instructions: agents.instructions }).from(agents).where(and(eq(agents.companyId, co.id), eq(agents.duty, "second_reader")));
      expect(reader!.instructions, `${purpose} second reader`).toContain(REVIEWS_FIRST);
    }
  });

  it("BOS-5127: a company with no Writer gets the second reader's line but not the CEO's Writer line", async () => {
    const c = (ctx = await setup());
    const f = await c.funding();
    const homelab = await c.company("Homelab Co");
    await c.setUpCeo(homelab, f.id);
    await c.req("PATCH", `/api/companies/${homelab.id}`, { purpose: "homelab" });
    const homelabRoles = (await c.team(homelab.id)).roles;
    expect((await c.hirePost(homelab.id, homelabRoles.map((r) => r.id))).statusCode).toBe(200);
    const [homelabCeo] = await c.db.select({ instructions: agents.instructions }).from(agents).where(eq(agents.id, homelab.ceoId));
    expect(homelabCeo!.instructions).not.toContain(CEO_WRITER_LINE);
    const [homelabReader] = await c.db.select({ instructions: agents.instructions }).from(agents).where(and(eq(agents.companyId, homelab.id), eq(agents.duty, "second_reader")));
    expect(homelabReader!.instructions).toContain(REVIEWS_FIRST);

    const docs = await c.company("Docs without Writer Co");
    await c.setUpCeo(docs, f.id);
    await c.req("PATCH", `/api/companies/${docs.id}`, { purpose: "documents" });
    expect((await c.hirePost(docs.id, ["second-reader"])).statusCode).toBe(200);
    const [docsCeo] = await c.db.select({ instructions: agents.instructions }).from(agents).where(eq(agents.id, docs.ceoId));
    expect(docsCeo!.instructions).not.toContain(CEO_WRITER_LINE);
  });

  it("starts the Wiki Maintainer on the normal model instead of skipping the paused one", async () => {
    const c = (ctx = await setup());
    const co = await c.company("Docs Co");
    const f = await c.funding();
    await c.setUpCeo(co, f.id);
    await c.req("PATCH", `/api/companies/${co.id}`, { purpose: "documents" });
    // It starts paused with no model (R73).
    const before = (await c.live(co.id)).find((a) => a.duty === "wiki")!;
    expect(before.paused).toBe(true);
    expect(before.model).toBeNull();
    await c.hirePost(co.id, ["wiki-maintainer"]);
    const after = (await c.live(co.id)).find((a) => a.duty === "wiki")!;
    expect(after.paused).toBe(false);
    expect(after.model).toBe("claude-opus-4-5");
    expect(after.fundingSourceId).toBe(f.id);
  });
});
