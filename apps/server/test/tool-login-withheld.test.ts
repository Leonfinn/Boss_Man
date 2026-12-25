// BOS-4547: a run that gets no tool servers (the owner chat with the CEO, the Scrum Master or the assistant) never receives a tool server's login
// from the server, and neither does a request that names no run of its own company. Made-up names and values only; no real login is read or printed.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, mcpServers, runners, runs, secretAccessLog, wakes } from "../src/db/schema.js";
import { KIND_CREDENTIALS, MODEL_LOGIN_NAMES } from "../src/services/model-probe.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

type Start = Extract<RunnerCommand, { type: "run.start" }>;
const TOOL = "TOOL_API_TOKEN";
const OTHER = "OWNER_OTHER_KEY";

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json();
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json();
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json();
  const [runner] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true));
  /** A granted secret: its value is the made-up string "v-<env name>". */
  const grant = async (envName: string) => {
    const sid = (await req("POST", "/api/secrets", { name: `n-${envName}`, kind: "generic", value: `v-${envName}` })).json().secret.id;
    await req("POST", `/api/secrets/${sid}/grants`, { companyId: company.id, envName });
  };
  const toolServer = (secretEnv: string) => db.insert(mcpServers).values({ companyId: company.id, name: `srv-${secretEnv.toLowerCase()}`, url: "https://tools.example/mcp", transport: "http", secretEnv });
  /** Sends the agent an owner chat message and returns the run.start the scheduler sent for it. */
  let seq = 0;
  const open: string[] = [];
  const chat = async (agentId: string) => {
    // The one before has finished, so this agent can start again.
    for (const runId of open.splice(0)) await built.runners.ingest(runner!, { seq: ++seq, at: new Date().toISOString(), event: { type: "run.ended", runId, stopReason: "end_turn", error: null } });
    await db.delete(wakes);
    sent.length = 0;
    await req("POST", `/api/companies/${company.id}/chat`, { text: "Hello", agentId });
    await built.scheduler.tick();
    const start = sent.find((x): x is Start => x.type === "run.start" && x.agentId === agentId)!;
    if (start) open.push(start.runId);
    return start;
  };
  return { ...built, db, req, company, ceo, worker, sent, grant, toolServer, chat };
}

const names = (env: Record<string, string>) => Object.keys(env).sort();

describe("the server's answer to a run's secrets fetch leaves tool logins out (BOS-4547)", () => {
  it("gives a run that has no tool servers none of the company's tool logins, whoever the agent is, and a run that has them still gets them", async () => {
    const c = await setup();
    await c.grant(TOOL);
    await c.grant(OTHER);
    await c.toolServer(TOOL);

    const kinds: Array<{ label: string; agentId: string; given: boolean }> = [];
    const ceo = await c.chat(c.ceo.id);
    kinds.push({ label: "CEO chat", agentId: c.ceo.id, given: false });
    await c.db.update(agents).set({ duty: "scrum_master" }).where(eq(agents.id, c.worker.id));
    const scrum = await c.chat(c.worker.id);
    kinds.push({ label: "Scrum Master chat", agentId: c.worker.id, given: false });
    await c.db.update(agents).set({ duty: "assistant" }).where(eq(agents.id, c.worker.id));
    const assistant = await c.chat(c.worker.id);
    kinds.push({ label: "assistant chat", agentId: c.worker.id, given: false });
    await c.db.update(agents).set({ duty: null }).where(eq(agents.id, c.worker.id));
    const worker = await c.chat(c.worker.id);
    kinds.push({ label: "worker chat", agentId: c.worker.id, given: true });

    for (const [i, start] of [ceo, scrum, assistant, worker].entries()) {
      const { label, given } = kinds[i]!;
      expect(start, label).toBeDefined();
      // The one decision: what the run row records is what run.start carries.
      const [row] = await c.db.select({ g: runs.toolServersGiven }).from(runs).where(eq(runs.id, start.runId));
      expect(row?.g, label).toBe(given);
      expect(Boolean(start.mcpServers?.length), label).toBe(given);
      const env = await c.secrets.resolveCompanyEnv(c.company.id, "run", start.runId);
      expect(names(env), label).toEqual(given ? [OTHER, TOOL].sort() : [OTHER]);
    }

    // Every harness gets the same answer: the server decides before the runner starts any program.
    for (const agentKind of ["claude", "codex", "opencode", "antigravity"]) {
      await c.db.update(agents).set({ agentKind, duty: "assistant" }).where(eq(agents.id, c.worker.id));
      const start = await c.chat(c.worker.id);
      expect(start?.agentKind, agentKind).toBe(agentKind);
      expect(names(await c.secrets.resolveCompanyEnv(c.company.id, "run", start.runId)), agentKind).toEqual([OTHER]);
    }
  });

  it("answers from the record, not from the agent as it is now: a role or duty edited after the run started changes nothing", async () => {
    const c = await setup();
    await c.grant(TOOL);
    await c.toolServer(TOOL);
    const ceo = await c.chat(c.ceo.id);
    await c.db.update(agents).set({ role: "worker", duty: null }).where(eq(agents.id, c.ceo.id));
    expect(names(await c.secrets.resolveCompanyEnv(c.company.id, "run", ceo.runId))).toEqual([]);
    await c.db.update(runs).set({ purpose: null }).where(eq(runs.id, ceo.runId));
    expect(names(await c.secrets.resolveCompanyEnv(c.company.id, "run", ceo.runId))).toEqual([]);
  });

  it("hands over no tool login to a request tied to no run of this company, or to a run recorded as having none or not recorded at all", async () => {
    const c = await setup();
    await c.grant(TOOL);
    await c.grant(OTHER);
    await c.toolServer(TOOL);
    const given = await c.chat(c.worker.id);
    expect(names(await c.secrets.resolveCompanyEnv(c.company.id, "run", given.runId))).toEqual([OTHER, TOOL].sort());

    // No run id, an unknown id, and an id of a run of another company.
    expect(names(await c.secrets.resolveCompanyEnv(c.company.id, "run"))).toEqual([OTHER]);
    expect(names(await c.secrets.resolveCompanyEnv(c.company.id, "run", "00000000-0000-4000-8000-000000000000"))).toEqual([OTHER]);
    // The other company has its own tool login granted and a tool server on it, but the run is not its own.
    const other = (await c.req("POST", "/api/companies", { name: "Other Co" })).json().company;
    const sid = (await c.req("POST", "/api/secrets", { name: "n-other-co", kind: "generic", value: "v-other" })).json().secret.id;
    await c.req("POST", `/api/secrets/${sid}/grants`, { companyId: other.id, envName: TOOL });
    await c.db.insert(mcpServers).values({ companyId: other.id, name: "theirs", url: "https://tools.example/theirs", transport: "http", secretEnv: TOOL });
    expect(names(await c.secrets.resolveCompanyEnv(other.id, "run", given.runId))).toEqual([]);
    // The runner's company-level fetches name no run.
    for (const purpose of ["merge", "check", "deploy_tag"]) expect(names(await c.secrets.resolveCompanyEnv(c.company.id, purpose)), purpose).toEqual([OTHER]);
    // A run row from before the record (null) is treated as given none.
    await c.db.update(runs).set({ toolServersGiven: null }).where(eq(runs.id, given.runId));
    expect(names(await c.secrets.resolveCompanyEnv(c.company.id, "run", given.runId))).toEqual([OTHER]);
    await c.db.update(runs).set({ toolServersGiven: false }).where(eq(runs.id, given.runId));
    expect(names(await c.secrets.resolveCompanyEnv(c.company.id, "run", given.runId))).toEqual([OTHER]);
  });

  it("covers a tool server added later, with an unusual login name, two servers on one login, and only the logins of tool servers", async () => {
    const c = await setup();
    for (const n of ["ODD_name_9", "SHARED_LOGIN", TOOL, OTHER]) await c.grant(n);
    await c.toolServer("ODD_name_9");
    await c.toolServer("SHARED_LOGIN");
    await c.db.insert(mcpServers).values({ companyId: c.company.id, name: "second", url: "https://tools.example/two", transport: "sse", secretEnv: "SHARED_LOGIN" });
    const ceo = await c.chat(c.ceo.id);
    expect(names(await c.secrets.resolveCompanyEnv(c.company.id, "run", ceo.runId))).toEqual([OTHER, TOOL]);
    await c.toolServer(TOOL);
    expect(names(await c.secrets.resolveCompanyEnv(c.company.id, "run", ceo.runId))).toEqual([OTHER]);
  });

  it("writes the access log for what it handed over only", async () => {
    const c = await setup();
    await c.grant(TOOL);
    await c.grant(OTHER);
    await c.toolServer(TOOL);
    const ceo = await c.chat(c.ceo.id);
    await c.secrets.resolveCompanyEnv(c.company.id, "run", ceo.runId);
    const logged = await c.db.select({ grant: secretAccessLog.grantId }).from(secretAccessLog).where(and(eq(secretAccessLog.runId, ceo.runId), eq(secretAccessLog.purpose, "run")));
    expect(logged).toHaveLength(1);
  });

  it("keeps a name that is also a model login, still takes out every other tool login, and keeps the git login the daemon needs", async () => {
    const c = await setup();
    for (const n of ["OPENAI_API_KEY", TOOL, "GIT_TOKEN"]) await c.grant(n);
    await c.toolServer("OPENAI_API_KEY");
    await c.toolServer(TOOL);
    await c.toolServer("GIT_TOKEN");
    const ceo = await c.chat(c.ceo.id);
    expect(names(await c.secrets.resolveCompanyEnv(c.company.id, "run", ceo.runId))).toEqual(["GIT_TOKEN", "OPENAI_API_KEY"]);
    expect(names(await c.secrets.resolveCompanyEnv(c.company.id, "merge"))).toEqual(["GIT_TOKEN", "OPENAI_API_KEY"]);
  });

  it("leaves the server's own GitHub watch its token when a tool server names it, and still gives it to no run or runner job", async () => {
    const c = await setup();
    await c.grant("GITHUB_WATCH_TOKEN");
    await c.toolServer("GITHUB_WATCH_TOKEN");
    expect(names(await c.secrets.resolveCompanyEnv(c.company.id, "github_watch"))).toEqual(["GITHUB_WATCH_TOKEN"]);
    const ceo = await c.chat(c.ceo.id);
    const worker = await c.chat(c.worker.id);
    for (const start of [ceo, worker]) expect(names(await c.secrets.resolveCompanyEnv(c.company.id, "run", start.runId))).toEqual([]);
    for (const purpose of ["merge", "check", "deploy_tag"]) expect(names(await c.secrets.resolveCompanyEnv(c.company.id, purpose)), purpose).toEqual([]);
  });

  it("refuses the fetch, handing over nothing, when it can't read the tool servers", async () => {
    const c = await setup();
    await c.grant(TOOL);
    await c.toolServer(TOOL);
    const ceo = await c.chat(c.ceo.id);
    await c.db.execute(sql`alter table mcp_servers rename to mcp_servers_unreadable`);
    await expect(c.secrets.resolveCompanyEnv(c.company.id, "run", ceo.runId)).rejects.toThrow();
    await c.db.execute(sql`alter table mcp_servers_unreadable rename to mcp_servers`);
    expect(names(await c.secrets.resolveCompanyEnv(c.company.id, "run", ceo.runId))).toEqual([]);
  });

  it("keeps every harness's model login names in the list a tool server may not take out", () => {
    for (const list of Object.values(KIND_CREDENTIALS)) for (const n of list) expect(MODEL_LOGIN_NAMES.has(n), n).toBe(true);
    for (const n of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "CODEX_API_KEY", "OPENROUTER_API_KEY", "OLLAMA_API_KEY", "SYNTHETIC_API_KEY", "OPENCODE_CONFIG_CONTENT", "CLAUDE_CODE_OAUTH_TOKEN"]) expect(MODEL_LOGIN_NAMES.has(n), n).toBe(true);
  });
});
