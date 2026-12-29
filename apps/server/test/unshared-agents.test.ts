// BOS-4727 (DR-099): agents with no account chosen run on their company's own Claude login, outside any shares. The Funding
// card names them; one is put on a shared plan only when its company's login is proven to be that plan's own.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { agentChanges, agents, companies, fundingShares, fundingSources, runs, secretGrantAgents, secretGrants } from "../src/db/schema.js";
import { linkSameLoginAgents, type OutsideCompany } from "../src/services/unshared-agents.js";
import { makeApp, signIn, type TestApp } from "./helpers.js";

const token = (tail: string) => ["sk-ant-oat01", `MadeUpTestTokenNotReal0123456789${tail}`].join("-");
const SAME = token("aaaaaa");
const OTHER = token("bbbbbb");
const MODEL = "claude-opus-5-5";
const ENV = "CLAUDE_CODE_OAUTH_TOKEN";

let t: TestApp;
let cookie: string;
let acme: string;
let birch: string;
let secrets = 0;

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
const raw = (method: Method, url: string, payload?: unknown) => t.app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });
const call = async (method: Method, url: string, payload?: unknown) => {
  const res = await raw(method, url, payload);
  if (res.statusCode >= 300) throw new Error(`${method} ${url}: ${res.statusCode} ${res.body}`);
  return res.body ? res.json() : null;
};
const company = async (name: string): Promise<string> => {
  const { id } = (await call("POST", "/api/companies", { name })).company;
  // The built-in agents every company starts with would be in each list; the ones a test makes are what it is about.
  await t.db.update(agents).set({ retiredAt: new Date() }).where(eq(agents.companyId, id));
  return id;
};
const agent = async (companyId: string, name: string, over: Partial<typeof agents.$inferInsert> = {}): Promise<string> =>
  (await t.db.insert(agents).values({ companyId, name, role: "worker", agentKind: "claude", model: MODEL, ...over }).returning())[0]!.id;
const secret = async (value: string): Promise<string> => (await call("POST", "/api/secrets", { name: `Login ${++secrets}`, kind: "claude_oauth_token", value })).secret.id;
const grant = async (secretId: string, companyId: string, envName = ENV): Promise<string> => (await t.db.insert(secretGrants).values({ secretId, companyId, envName }).returning())[0]!.id;
const plan = async (name: string, over: Partial<typeof fundingSources.$inferInsert> = {}): Promise<string> =>
  (await t.db.insert(fundingSources).values({ name, kind: "subscription", provider: "anthropic", ...over }).returning())[0]!.id;
const share = (id: string, companyId = acme) => t.db.insert(fundingShares).values({ fundingSourceId: id, companyId, percent: 50 });
const outside = async (id: string): Promise<OutsideCompany[] | null> => (await call("GET", `/api/funding-sources/${id}/status`)).outside;
const names = async (id: string) => (await outside(id))!.map((c) => [c.name, ...c.agents.map((a) => a.name)]);
const accountOf = async (id: string) => (await t.db.select().from(agents).where(eq(agents.id, id)))[0]!.fundingSourceId;
const history = (id: string) => t.db.select().from(agentChanges).where(eq(agentChanges.agentId, id));
const link = () => t.linkSameLogin();

beforeEach(async () => {
  t = await makeApp();
  ({ cookie } = await signIn(t));
  [acme, birch] = [await company("Acme"), await company("Birch")];
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});

describe("the agents a plan's shares don't cover", () => {
  it("names one company, then several, then none once an account is chosen", async () => {
    const max = await plan("Claude Max");
    await share(max);
    expect(await outside(max)).toEqual([]);

    const ada = await agent(acme, "Ada");
    expect(await outside(max)).toEqual([{ companyId: acme, name: "Acme", canChoose: true, agents: [{ id: ada, name: "Ada" }] }]);

    // Birch has no share of its own: it uses what the shares leave, so it belongs here too.
    const cy = await agent(birch, "Cy");
    const bo = await agent(acme, "Bo", { model: null });
    expect(await names(max)).toEqual([["Acme", "Ada", "Bo"], ["Birch", "Cy"]]);

    for (const id of [ada, bo, cy]) await call("PATCH", `/api/agents/${id}`, { fundingSourceId: max });
    expect(await outside(max)).toEqual([]);
  });

  it("leaves out retired agents, other programs, models the plan can't run and agents with an account", async () => {
    const max = await plan("Claude Max");
    await share(max);
    await agent(acme, "Retired", { retiredAt: new Date() });
    await agent(acme, "Codex", { agentKind: "codex", model: "gpt-5" });
    await agent(acme, "Other model", { model: "synthetic/some-model" });
    await agent(acme, "Paid", { fundingSourceId: max });
    expect(await outside(max)).toEqual([]);
  });

  it("names nobody while no shares are saved, or on a plan shares don't hold", async () => {
    const [max, key, chatgpt] = [await plan("Claude Max"), await plan("Key", { kind: "api_payg" }), await plan("ChatGPT", { provider: "openai" })];
    await agent(acme, "Ada");
    for (const id of [max, key, chatgpt]) expect(await outside(id)).toEqual([]);
    await share(chatgpt);
    expect(await outside(chatgpt)).toEqual([]);
  });

  it("says when the plan can't be chosen for a company yet, because its login isn't given to it", async () => {
    const login = await secret(SAME);
    const max = await plan("Claude Max", { secretId: login });
    await share(max);
    await agent(acme, "Ada");
    await agent(birch, "Cy");
    await grant(login, birch);
    expect((await outside(max))!.map((c) => [c.name, c.canChoose])).toEqual([["Acme", false], ["Birch", true]]);
  });

  it("a failed read leaves the rest of the card and says so with null", async () => {
    const max = await plan("Claude Max");
    await share(max);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const real = t.db.select.bind(t.db);
    // Only this read asks for an agent's model next to its company's name.
    vi.spyOn(t.db, "select").mockImplementation(((fields: Record<string, unknown>) => {
      if (fields && "model" in fields && fields.company === companies.name) throw new Error("the read failed");
      return real(fields as never);
    }) as never);
    const s = await call("GET", `/api/funding-sources/${max}/status`);
    expect(s.outside).toBeNull();
    expect(s.shares.shares).toHaveLength(1);
    expect(warn.mock.calls.flat().join("\n")).toContain("the agents outside the shares could not be read");
  });
});

describe("an agent whose company login is proven to be the plan's own", () => {
  it("goes on the plan with nothing else changed, once, and the link is in its history", async () => {
    const login = await secret(SAME);
    await grant(login, acme);
    const max = await plan("Claude Max", { secretId: login });
    await share(max);
    const ada = await agent(acme, "Ada", { thinking: "high" });
    const [before] = await t.db.select().from(agents).where(eq(agents.id, ada));

    expect(await link()).toBe(1);
    expect((await t.db.select().from(agents).where(eq(agents.id, ada)))[0]).toEqual({ ...before, fundingSourceId: max });
    expect(await history(ada)).toMatchObject([{ field: "funding_linked", before: null, after: max, byAgentId: null }]);
    expect(await outside(max)).toEqual([]);

    // Every start runs it again: nothing more to do.
    expect(await link()).toBe(0);
    expect(await history(ada)).toHaveLength(1);
  });

  it("two saved copies of the same login count as the same, when the plan is the only ranked one", async () => {
    await grant(await secret(SAME), acme);
    const max = await plan("Claude Max", { secretId: await secret(SAME), fallbackRank: 1 });
    await share(max);
    const ada = await agent(acme, "Ada");
    expect(await link()).toBe(1);
    expect(await accountOf(ada)).toBe(max);
  });

  it("undoing the link holds: it isn't made again, and the agent is named", async () => {
    const login = await secret(SAME);
    await grant(login, acme);
    const max = await plan("Claude Max", { secretId: login });
    await share(max);
    const ada = await agent(acme, "Ada");
    await link();
    await call("POST", `/api/agent-changes/${(await history(ada))[0]!.id}/undo`);
    expect(await accountOf(ada)).toBeNull();
    expect(await link()).toBe(0);
    expect(await accountOf(ada)).toBeNull();
    expect(await names(max)).toEqual([["Acme", "Ada"]]);
  });

  it("a CEO is linked once it has run, not while its company is still being set up", async () => {
    const login = await secret(SAME);
    await grant(login, acme);
    const max = await plan("Claude Max", { secretId: login });
    await share(max);
    const [ceo] = await t.db.update(agents).set({ retiredAt: null, model: MODEL, fundingSourceId: null }).where(and(eq(agents.companyId, acme), eq(agents.role, "ceo"))).returning();
    expect(await link()).toBe(0);
    await t.db.insert(runs).values({ companyId: acme, agentId: ceo!.id, model: MODEL });
    expect(await link()).toBe(1);
    expect(await accountOf(ceo!.id)).toBe(max);
  });
});

describe("anything short of proof links nothing, and only names the agent", () => {
  /** Acme on the plan's own login, one agent with no account: linked as it stands, so each test below breaks one thing. */
  const proven = async (over: Partial<typeof fundingSources.$inferInsert> = {}) => {
    const login = await secret(SAME);
    const grantId = await grant(login, acme);
    const max = await plan("Claude Max", { secretId: login, ...over });
    await share(max);
    return { login, grantId, max, ada: await agent(acme, "Ada") };
  };
  const onlyNamed = async (c: { max: string; ada: string }) => {
    expect(await link()).toBe(0);
    expect(await accountOf(c.ada)).toBeNull();
    expect((await history(c.ada)).filter((h) => h.field === "funding_linked")).toEqual([]);
    expect((await names(c.max)).flat()).toContain("Ada");
  };

  it("a different token, which may still be the same account", async () => {
    const c = await proven();
    await t.db.update(secretGrants).set({ secretId: await secret(OTHER) }).where(eq(secretGrants.id, c.grantId));
    await onlyNamed(c);
  });
  it("a company with no Claude login saved", async () => {
    const c = await proven();
    await t.db.delete(secretGrants).where(eq(secretGrants.id, c.grantId));
    await onlyNamed(c);
  });
  it("a plan signed in on the runner, with no login to compare", async () => {
    const c = await proven();
    await t.db.update(fundingSources).set({ secretId: null }).where(eq(fundingSources.id, c.max));
    await onlyNamed(c);
  });
  it.each(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_BASE_URL"])("a second way to pay the agent is given: %s", async (envName) => {
    const c = await proven();
    const second = await grant(await secret(OTHER), acme, envName);
    await onlyNamed(c);
    // Given to another agent only, it says nothing about this one.
    await t.db.insert(secretGrantAgents).values({ grantId: second, agentId: await agent(acme, "Bo") });
    expect(await link()).toBe(1);
    expect(await accountOf(c.ada)).toBe(c.max);
  });
  it("the login is given to other agents only", async () => {
    const c = await proven();
    const bo = await agent(acme, "Bo");
    await t.db.insert(secretGrantAgents).values({ grantId: c.grantId, agentId: bo });
    expect(await link()).toBe(1);
    expect(await accountOf(bo)).toBe(c.max);
    await onlyNamed(c);
  });
  it("two plans hold the same login, even when only one of them is shared", async () => {
    const c = await proven();
    await plan("Copy", { secretId: await secret(SAME) });
    await onlyNamed(c);
  });
  it("the plan is ranked with another, so work could move off this login", async () => {
    const c = await proven({ fallbackRank: 1 });
    await plan("Second", { secretId: await secret(OTHER), fallbackRank: 2 });
    await onlyNamed(c);
  });
  it("the plan's own copy of the login isn't given to the company", async () => {
    const c = await proven();
    await t.db.update(fundingSources).set({ secretId: await secret(SAME) }).where(eq(fundingSources.id, c.max));
    await onlyNamed(c);
  });
  it("the owner took the account off the agent", async () => {
    const c = await proven();
    await call("PATCH", `/api/agents/${c.ada}`, { fundingSourceId: c.max });
    await call("PATCH", `/api/agents/${c.ada}`, { fundingSourceId: null });
    await onlyNamed(c);
  });
  it("no shares are saved on the plan", async () => {
    const c = await proven();
    await t.db.delete(fundingShares);
    expect(await link()).toBe(0);
    expect(await accountOf(c.ada)).toBeNull();
  });
  it("a login that can't be read: nothing is linked, nothing throws, and the log holds no login", async () => {
    const c = await proven();
    const said: string[] = [];
    expect(await linkSameLoginAgents(t.db, { reveal: async () => Promise.reject(new Error("bad key")), log: (m) => said.push(m) })).toBe(0);
    expect(said.join("\n")).toMatch(/could not finish.*bad key/);
    expect(said.join("\n")).not.toContain(SAME);
    expect(await accountOf(c.ada)).toBeNull();
  });
  it("an account chosen while it is looking stands", async () => {
    const c = await proven();
    const own = await plan("Own");
    const reveal = async () => {
      await t.db.update(agents).set({ fundingSourceId: own }).where(eq(agents.id, c.ada));
      return SAME;
    };
    expect(await linkSameLoginAgents(t.db, { reveal, log: () => {} })).toBe(0);
    expect(await accountOf(c.ada)).toBe(own);
    expect(await history(c.ada)).toEqual([]);
  });
});

describe("a link Boss Man made is taken off when its proof has gone", () => {
  /** Ada linked by Boss Man to a plan whose login is saved apart from Acme's copy, so either can change alone. */
  const linked = async (over: Partial<typeof fundingSources.$inferInsert> = {}) => {
    const [own, planLogin] = [await secret(SAME), await secret(SAME)];
    const grantId = await grant(own, acme);
    await grant(planLogin, acme, "PLAN_LOGIN");
    const max = await plan("Claude Max", { secretId: planLogin, ...over });
    await share(max);
    const ada = await agent(acme, "Ada");
    expect(await link()).toBe(1);
    return { own, planLogin, grantId, max, ada };
  };
  const steps = async (id: string) => (await history(id)).sort((a, b) => +a.createdAt - +b.createdAt).map((h) => [h.field, h.before, h.after]);
  const takenOff = async (c: { max: string; ada: string }) => {
    await vi.waitFor(async () => expect(await accountOf(c.ada)).toBeNull(), { timeout: 20_000 });
    expect(await steps(c.ada)).toEqual([["funding_linked", null, c.max], ["funding_linked", c.max, null]]);
    expect(await names(c.max)).toEqual([["Acme", "Ada"]]);
    // Nothing more to do on the next start.
    expect(await link()).toBe(0);
    expect(await steps(c.ada)).toHaveLength(2);
  };

  it("the company is given a different login, then the plan's own again: off, then back on", async () => {
    const c = await linked();
    await call("DELETE", `/api/grants/${c.grantId}`);
    await takenOff(c);
    const other = await call("POST", `/api/secrets/${await secret(OTHER)}/grants`, { companyId: acme, envName: ENV, everyAgent: true });
    expect(await link()).toBe(0);
    expect(await accountOf(c.ada)).toBeNull();
    // Taking a link off is not the owner clearing the account, so proof brings it back. Two changes in a row end on the last.
    await call("DELETE", `/api/grants/${other.id}`);
    await call("POST", `/api/secrets/${c.own}/grants`, { companyId: acme, envName: ENV, everyAgent: true });
    await vi.waitFor(async () => expect(await accountOf(c.ada)).toBe(c.max), { timeout: 20_000 });
  });

  it("the company's saved login is replaced in place, on a plan that is no longer shared too", async () => {
    const c = await linked();
    await t.db.delete(fundingShares);
    await call("PUT", `/api/secrets/${c.own}/value`, { value: OTHER });
    expect(await accountOf(c.ada)).toBeNull();
    await share(c.max);
    await takenOff(c);
  });

  it("the plan's own login is replaced, though it is given to no company", async () => {
    const c = await linked({ fallbackRank: 1 });
    await t.db.delete(secretGrants).where(eq(secretGrants.envName, "PLAN_LOGIN"));
    await call("PUT", `/api/secrets/${c.planLogin}/value`, { value: OTHER });
    await takenOff(c);
  });

  it("another way to pay reaches the agent", async () => {
    const c = await linked();
    await call("POST", `/api/secrets/${await secret(OTHER)}/grants`, { companyId: acme, envName: "ANTHROPIC_AUTH_TOKEN", everyAgent: true });
    await takenOff(c);
  });

  it("the login goes to other agents only", async () => {
    const c = await linked();
    const bo = await agent(acme, "Bo", { model: "synthetic/some-model" });
    await call("PUT", `/api/grants/${c.grantId}/agents`, { agentIds: [bo] });
    await takenOff(c);
  });

  it("nothing changes while a login can't be read, or when both copies hold the same new login", async () => {
    const c = await linked();
    const said: string[] = [];
    expect(await linkSameLoginAgents(t.db, { reveal: async () => Promise.reject(new Error("bad key")), log: (m) => said.push(m) })).toBe(0);
    expect(said.join("\n")).toMatch(/could not finish.*bad key/);
    expect(await linkSameLoginAgents(t.db, { reveal: async () => OTHER, log: () => {} })).toBe(0);
    expect(await accountOf(c.ada)).toBe(c.max);
    expect(await steps(c.ada)).toHaveLength(1);
  });

  it("an account the owner chose stays, even the same plan chosen again after a link", async () => {
    const c = await linked();
    const bo = await agent(acme, "Bo", { fundingSourceId: c.max });
    await call("PATCH", `/api/agents/${c.ada}`, { fundingSourceId: null });
    await call("PATCH", `/api/agents/${c.ada}`, { fundingSourceId: c.max });
    await call("DELETE", `/api/grants/${c.grantId}`);
    expect(await link()).toBe(0);
    expect([await accountOf(c.ada), await accountOf(bo)]).toEqual([c.max, c.max]);
  });
});

describe("when it runs by itself", () => {
  /** A company on a login, and an agent there with no account. */
  const ready = async () => {
    const login = await secret(SAME);
    await call("POST", `/api/secrets/${login}/grants`, { companyId: acme, envName: ENV, everyAgent: true });
    return { login, ada: await agent(acme, "Ada") };
  };
  const shares = { shares: [{ companyId: "", percent: 50 }] };
  const save = (id: string) => call("PUT", `/api/funding-sources/${id}/shares`, { shares: shares.shares.map((s) => ({ ...s, companyId: acme })) });

  it("when shares are saved, and no answer or log line holds the login", async () => {
    const { login, ada } = await ready();
    const max = (await call("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic", secretId: login })).id;
    expect(await accountOf(ada)).toBeNull();
    const said: string[] = [];
    vi.spyOn(t.app.log, "info").mockImplementation(((m: unknown) => void said.push(JSON.stringify(m))) as never);
    const answer = await save(max);
    expect(await accountOf(ada)).toBe(max);
    const all = [JSON.stringify(answer), JSON.stringify(await call("GET", `/api/funding-sources/${max}/status`)), JSON.stringify(await call("GET", `/api/agents/${ada}/history`)), ...said].join("\n");
    expect(all).toContain("chose the shared plan for 1 agent ");
    expect(all).not.toContain(SAME);
  });

  it("when a subscription is changed to use that login", async () => {
    const { login, ada } = await ready();
    const max = await plan("Claude Max");
    await save(max);
    expect(await accountOf(ada)).toBeNull();
    await call("PATCH", `/api/funding-sources/${max}`, { secretId: login });
    expect(await accountOf(ada)).toBe(max);
  });

  it("when the login is given to the company, or to more of its agents", async () => {
    const login = await secret(SAME);
    const max = await plan("Claude Max", { secretId: login });
    await share(max);
    const [ada, bo] = [await agent(acme, "Ada"), await agent(acme, "Bo")];
    const g = await call("POST", `/api/secrets/${login}/grants`, { companyId: acme, envName: ENV, agentIds: [ada] });
    await vi.waitFor(async () => expect(await accountOf(ada)).toBe(max), { timeout: 20_000 });
    expect(await accountOf(bo)).toBeNull();
    await call("PUT", `/api/grants/${g.id}/agents`, { agentIds: [] });
    await vi.waitFor(async () => expect(await accountOf(bo)).toBe(max), { timeout: 20_000 });
    expect(await t.db.select().from(agents).where(and(inArray(agents.id, [ada, bo]), isNull(agents.fundingSourceId)))).toEqual([]);
  });
});
