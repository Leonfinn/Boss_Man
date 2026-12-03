// BOS-3465: the CEO's read-only `company_settings` tool. Every name, address and value here is made up.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";
import { agents, companies, companyNetworkExtras, feedbackSettings, fundingSources, mcpServers, settings } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { readCompanySettings, shownAddress } from "../src/services/company-settings-read.js";

const SECRET_VALUE = "example-secret-value-4f9a1c7e22b0";
const GIT_TOKEN = "example-git-token-value-83d1e55a9c01";
const FUNDING_KEY = "example-funding-key-value-61be0d7f3a99";
const URL_TOKEN = "urltoken-5c2e8a7710d4";
const PORTAL_TOKEN = "portal-link-example-only";
const PASTED = "ghp_0123456789abcdefghijABCDEFGHIJ0123";

let ctx: Awaited<ReturnType<typeof setup>>;
async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const mk = async (name: string) => (await req("POST", "/api/companies", { name })).json() as { company: { id: string }; ceo: { id: string } };
  return { ...built, db, close, base, cookie, req, a: await mk("App Co"), b: await mk("Other Co") };
}
beforeEach(async () => { ctx = await setup(); });
afterEach(async () => { await ctx.app.close(); await ctx.close(); });

/** Gives company A its saved settings: reviews, watchdog, toggles, extra addresses, a secret, a git token and a funding credential. */
async function seed() {
  const { db, a } = ctx;
  const secret = (await ctx.req("POST", "/api/secrets", { name: "Deploy key", kind: "generic", value: SECRET_VALUE })).json().secret as { id: string };
  await ctx.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: a.company.id, envName: "DEPLOY_KEY" });
  const git = (await ctx.req("POST", "/api/secrets", { name: "Git token", kind: "generic", value: GIT_TOKEN })).json().secret as { id: string };
  await ctx.req("POST", `/api/secrets/${git.id}/grants`, { companyId: a.company.id, envName: "GIT_TOKEN" });
  const fundingSecret = (await ctx.req("POST", "/api/secrets", { name: "Funding key", kind: "generic", value: FUNDING_KEY })).json().secret as { id: string };
  const funding = (await ctx.req("POST", "/api/funding-sources", { name: "Example credit", kind: "api_credit", provider: "openrouter", monthlyGrantMicros: 50_000_000 })).json() as { id: string };
  await db.update(fundingSources).set({ secretId: fundingSecret.id, monthlyGrantMicros: 50_000_000 } as never).where(eq(fundingSources.id, funding.id));
  await db.update(agents).set({ fundingSourceId: funding.id }).where(eq(agents.id, a.ceo.id));
  await db
    .update(companies)
    .set({
      reviewPolicy: { trivial: { planApprover: "none", reviewer: "ceo", ownerSignoff: false }, low: { planApprover: "ceo", reviewer: "ceo", ownerSignoff: true }, medium: { planApprover: "ceo", reviewer: "ceo", ownerSignoff: false }, high: { planApprover: "owner", reviewer: "ceo", ownerSignoff: true }, critical: { planApprover: "owner", reviewer: "ceo", ownerSignoff: true } },
      watchdog: { ...(await db.select().from(companies).where(eq(companies.id, a.company.id)))[0]!.watchdog, enabled: false, inProgressHours: 7 },
      purpose: "documents",
      purposeToggles: { ...(await db.select().from(companies).where(eq(companies.id, a.company.id)))[0]!.purposeToggles!, setupCodeSteps: false, usabilityGateNoCode: true },
      standingRules: `Never push to main. Do not paste ${PASTED} anywhere.`,
      nudgesPerHour: 11,
    } as never)
    .where(eq(companies.id, a.company.id));
  await db.insert(companyNetworkExtras).values({ companyId: a.company.id, address: "nas.example.com:5000", note: "Example NAS API" });
  await db.insert(companyNetworkExtras).values({ companyId: ctx.b.company.id, address: "other-co-only.example.com:80", note: "Other company's address" });
  await db.insert(mcpServers).values({ companyId: a.company.id, name: "Example tools", url: `https://tools.example.com/mcp?key=${URL_TOKEN}`, transport: "http", secretEnv: "DEPLOY_KEY" });
  await db.insert(settings).values({ key: `second-opinion:${a.company.id}`, value: { enabled: true, baseUrl: "https://llm.example.com/v1", model: "example-model", secretId: fundingSecret.id } });
  await db.insert(settings).values({ key: `weekly_summary:${a.company.id}`, value: { enabled: true, to: "owner@example.com", lastSentAt: null } });
  await db.insert(feedbackSettings).values({ companyId: a.company.id, portalEnabled: true, portalToken: PORTAL_TOKEN, portalTitle: "Example portal" });
  await db.update(companies).set({ standingRules: `Never push to main. Do not paste ${PASTED} anywhere.` }).where(eq(companies.id, ctx.b.company.id));
}

const call = async (companyId: string, agentId: string | null, args: Record<string, unknown> = {}) => {
  const token = await issueRunToken(ctx.db, { companyId, agentId, runId: randomUUID() });
  const c = new Client({ name: "t", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  try {
    return (await c.callTool({ name: "company_settings", arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  } finally {
    await c.close();
  }
};
const json = (out: { content: Array<{ text: string }> }) => JSON.parse(out.content[0]!.text) as { company: { name: string }; sections: Record<string, any>; notCovered: Record<string, string> };

describe("company_settings: the values", () => {
  it("returns reviews, watchdog, purpose toggles and network-guard extra addresses under the Settings page names", async () => {
    await seed();
    const out = await call(ctx.a.company.id, ctx.a.ceo.id);
    expect(out.isError).toBeUndefined();
    const r = json(out);
    expect(r.company.name).toBe("App Co");
    expect(r.sections["Reviews"]["Company policy"].low.ownerSignoff).toBe(true);
    expect(r.sections["Reviews"]["Company policy"].high.planApprover).toBe("owner");
    expect(r.sections["Watchdog"].settings).toMatchObject({ enabled: false, inProgressHours: 7 });
    expect(r.sections["Purpose and toggles"].Purpose).toBe("Documents and wiki");
    expect(r.sections["Purpose and toggles"].Toggles).toMatchObject({ setupCodeSteps: "Off", usabilityGateNoCode: "On" });
    expect(r.sections["This server: network guard extra addresses"]).toEqual([{ address: "nas.example.com:5000", note: "Example NAS API", mayBePrivate: false }]);
    expect(r.sections["Team and CEO"].Nudges).toEqual({ mostPerHour: 11 });
    expect(r.sections["Permissions"]["Second opinion"]).toMatchObject({ on: true, address: "https://llm.example.com/v1", model: "example-model", key: "set" });
    expect(r.sections["Weekly summary"]).toMatchObject({ on: true, emailAddress: "set" });
    expect(r.sections["Funding"]["Funding sources"][0]).toMatchObject({ name: "Example credit", provider: "openrouter", monthlyGrantDollars: 50, credential: "set", usedBy: [expect.any(String)] });
    expect(r.notCovered).toBeTruthy();
  });

  it("returns one section when asked, and refuses a name that is not a Settings page", async () => {
    await seed();
    const one = json(await call(ctx.a.company.id, ctx.a.ceo.id, { section: ["watchdog"] }));
    expect(Object.keys(one.sections)).toEqual(["Watchdog"]);
    const bad = await call(ctx.a.company.id, ctx.a.ceo.id, { section: ["Nope"] });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toContain("Reviews");
  });

  it("reads a company that saved nothing without failing", async () => {
    const r = json(await call(ctx.b.company.id, ctx.b.ceo.id));
    expect(r.sections["Secrets"]).toEqual([]);
    expect(r.sections["Feedback portal"]).toEqual({ portalOn: false });
  });
});

describe("company_settings: secrets never come back", () => {
  it("shows a secret, a git token, a funding credential, a tool address token and the portal link only as set", async () => {
    await seed();
    const out = await call(ctx.a.company.id, ctx.a.ceo.id);
    const all = out.content[0]!.text;
    for (const v of [SECRET_VALUE, GIT_TOKEN, FUNDING_KEY, URL_TOKEN, PORTAL_TOKEN, PASTED, "owner@example.com"]) expect(all).not.toContain(v);
    const r = json(out);
    const secrets = r.sections["Secrets"] as Array<{ name: string; value: string; givenAs: string }>;
    expect(secrets.map((s) => [s.name, s.givenAs, s.value])).toEqual([["Deploy key", "DEPLOY_KEY", "set"], ["Git token", "GIT_TOKEN", "set"]]);
    expect(Object.keys(secrets[0]!)).not.toContain("hint");
    expect(r.sections["Tools and deploys"]["Tool servers"][0]).toMatchObject({ address: "https://tools.example.com/mcp", secret: "set" });
    expect(r.sections["Feedback portal"]).toMatchObject({ portalOn: true, link: "set" });
    expect(r.sections["Team and CEO"]["Standing rules"].text).toContain("Never push to main.");
  });

  it("cuts a user name, password, query and fragment off an address", () => {
    expect(shownAddress("https://user:pw@tools.example.com/mcp?token=abc#x")).toBe("https://tools.example.com/mcp");
    expect(shownAddress("deploy@host.example.com?x=1")).toBe("host.example.com");
    expect(shownAddress("nas.example.com:5000")).toBe("nas.example.com:5000");
  });
});

describe("company_settings: who may read, and whose", () => {
  it("refuses a worker and a token with no agent, and gives them no data", async () => {
    await seed();
    const [worker] = await ctx.db.insert(agents).values({ companyId: ctx.a.company.id, name: "Wes", role: "worker", agentKind: "claude" } as never).returning();
    for (const who of [worker!.id, null]) {
      const out = await call(ctx.a.company.id, who);
      expect(out.isError).toBe(true);
      expect(out.content[0]!.text).toBe("Only the CEO reads the company's saved Settings.");
    }
  });

  it("a CEO reads only its own company, and the tool takes no company to point at another", async () => {
    await seed();
    const asB = json(await call(ctx.b.company.id, ctx.b.ceo.id));
    const text = JSON.stringify(asB);
    expect(asB.company.name).toBe("Other Co");
    expect(text).not.toContain("nas.example.com");
    expect(text).not.toContain("Deploy key");
    expect(text).not.toContain("Example credit");
    expect(asB.sections["This server: network guard extra addresses"]).toEqual([{ address: "other-co-only.example.com:80", note: "Other company's address", mayBePrivate: false }]);
    // A company id passed as an argument is not part of the tool's input, so it changes nothing.
    const sneaky = json(await call(ctx.b.company.id, ctx.b.ceo.id, { companyId: ctx.a.company.id }));
    expect(sneaky.company.name).toBe("Other Co");
    // A token for company B that names company A's CEO is no CEO of company B: refused, no data.
    const crossed = await call(ctx.b.company.id, ctx.a.ceo.id);
    expect(crossed.isError).toBe(true);
    expect(JSON.stringify(crossed)).not.toContain("nas.example.com");
  });
});

describe("company_settings: read-only", () => {
  it("leaves every row of every table as it was", async () => {
    await seed();
    const dump = async () => {
      const out: Record<string, string> = {};
      for (const [name, t] of Object.entries(schema)) {
        if (!is(t, PgTable)) continue;
        // Every table is compared, none left out.
        out[name] = JSON.stringify(await ctx.db.select().from(t));
      }
      return out;
    };
    // The run token and run row the test's own sign-in helper writes are made first, so only the tool's calls sit between the dumps.
    const token = await issueRunToken(ctx.db, { companyId: ctx.a.company.id, agentId: ctx.a.ceo.id, runId: randomUUID() });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const before = await dump();
    expect(Object.values(before).join("").length).toBeGreaterThan(1000);
    await c.callTool({ name: "company_settings", arguments: {} });
    await c.callTool({ name: "company_settings", arguments: { section: ["Secrets", "Funding"] } });
    await c.close();
    // Compared table by table, so a failure names the table.
    expect(await dump()).toEqual(before);
  });

  it("the service itself only reads: it returns the same answer twice", async () => {
    await seed();
    expect(JSON.stringify(await readCompanySettings(ctx.db, ctx.a.company.id))).toBe(JSON.stringify(await readCompanySettings(ctx.db, ctx.a.company.id)));
    expect(await readCompanySettings(ctx.db, randomUUID())).toBeNull();
  });
});
