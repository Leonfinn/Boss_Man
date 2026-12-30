import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { CHATGPT_PLAN_AUTH_FEATURE, CONNECT_OPTIONS, harnessForProvider, harnessProviders, harnessReadsAccount, modelFitProblem, modelForProvider, type RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, companies, deployTargets, fundingSources, runners as runnersTable, secretGrants, settings, tickets } from "../src/db/schema.js";
import { DEFAULT_MAX_RUN_MINUTES } from "../src/services/run-time-limit.js";
import { singleSourceLink } from "../src/services/company-funding.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const GITEA = "http://192.168.1.50:3003";

async function setup(push = true, fetchImpl?: typeof globalThis.fetch) {
  const fetch =
    fetchImpl ??
    ((async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("authorization");
      if (url === `${GITEA}/api/v1/version`) return new Response(JSON.stringify({ version: "28.0.0" }), { status: 200 });
      if (url === `${GITEA}/api/v1/repos/leon/site`) return auth === "token gitea-token" ? new Response(JSON.stringify({ full_name: "leon/site", permissions: { admin: false, push, pull: true } }), { status: 200 }) : new Response(JSON.stringify({ message: "token is required" }), { status: 401 });
      // BOS-5087: the token itself must be allowed to push (the push probe changes nothing).
      if (url === `${GITEA}/leon/site.git/info/refs?service=git-receive-pack`) return new Response(auth === `Basic ${Buffer.from("gitea-token:").toString("base64")}` ? "001e# service=git-receive-pack\n" : "no", { status: auth === `Basic ${Buffer.from("gitea-token:").toString("base64")}` ? 200 : 403 });
      return new Response("{}", { status: 404 });
    }) as typeof globalThis.fetch);
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, fetch });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  return { ...built, db, close, req };
}

/** BOS-5087: runs the real setup-token check through a temporarily connected runner and records a pass. */
async function passClaudeCheck(c: Awaited<ReturnType<typeof setup>>, companyId: string) {
  const rows = await c.db.select().from(runnersTable).where(eq(runnersTable.companyId, companyId));
  const runnerId = rows[0]?.id ?? ((await c.req("POST", `/api/companies/${companyId}/runner`)).json() as { runnerId: string }).runnerId;
  const disconnect = c.runners.connect(runnerId, (cmd) => {
    if (cmd.type === "credential.check") queueMicrotask(() => c.runners.resolveReply({ requestId: cmd.requestId, ok: true, data: { ok: true, status: "passed", message: "Claude Code answered using the setup-token." } }));
    return true;
  });
  try {
    expect((await c.req("POST", `/api/companies/${companyId}/check-claude`)).json()).toMatchObject({ ok: true, status: "passed" });
  } finally {
    disconnect();
  }
}

describe("the setup wizard (R56)", () => {
  it("saves where the owner is, so it resumes, and can be dismissed", async () => {
    const c = (ctx = await setup());
    expect((await c.req("GET", "/api/setup-progress")).json()).toEqual({ dismissed: false, step: 0, companyId: null, firstMerge: null });
    await c.req("PUT", "/api/setup-progress", { step: 3 });
    expect((await c.req("GET", "/api/setup-progress")).json()).toMatchObject({ step: 3, dismissed: false });
    await c.req("PUT", "/api/setup-progress", { dismissed: true });
    expect((await c.req("GET", "/api/setup-progress")).json()).toMatchObject({ step: 3, dismissed: true });
    // The owner account's own setup route is untouched.
    expect((await c.app.inject({ method: "GET", url: "/api/setup" })).statusCode).toBe(200);
  });

  it("works the checklist out from what's set up, and checks the git token against the repo", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = (await c.req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const todo = async () => ((await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>).filter((i) => !i.done).map((i) => i.id);
    // Without a choice, or a repo, a company gets the no-code list (see the test below); "Code" keeps the code items.
    await c.req("PUT", "/api/setup-progress", { work: "code" });
    expect(await todo()).toEqual(["company", "project", "runner", "credential", "git", "checks", "funding", "ticket", "merged"]);

    await c.req("PATCH", `/api/companies/${company.id}`, { mission: "Ship the shop." });
    const project = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
    expect((await c.req("POST", `/api/projects/${project.id}/check-git-token`)).json()).toMatchObject({ ok: false });
    await c.req("PATCH", `/api/projects/${project.id}`, { repoUrl: `${GITEA}/leon/site.git` });
    expect((await c.req("POST", `/api/projects/${project.id}/check-git-token`)).json().message).toContain("no git token saved yet");

    const grant = async (name: string, kind: string, value: string, envName: string) => {
      const { secret } = (await c.req("POST", "/api/secrets", { name, kind, value })).json();
      await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName });
      return secret.id as string;
    };
    await grant("Claude", "claude_oauth_token", "sk-ant-oat01-example-token-value", "CLAUDE_CODE_OAUTH_TOKEN");
    await grant("Gitea", "generic", "gitea-token", "GIT_TOKEN");
    expect((await c.req("POST", `/api/projects/${project.id}/check-git-token`)).json()).toEqual({ ok: true, canPush: true, status: "passed", host: "gitea", repo: "leon/site", message: "The token works: Boss Man can read leon/site and save to it." });
    await passClaudeCheck(c, company.id);
    const source = (await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    await c.req("PATCH", `/api/agents/${ceo.id}`, { fundingSourceId: source.id });
    await c.req("POST", `/api/projects/${project.id}/tickets`, { title: "Plan the shop" });
    expect(await todo()).toContain("checks");
    await c.req("PATCH", `/api/projects/${project.id}`, { verifyCommand: "pnpm test" });
    // Only the runner is left: it isn't connected.
    expect(await todo()).toEqual(["runner", "merged"]);

    // The first merge: the earliest merged ticket, timed from the owner account's creation, stored once.
    const mergedAt = new Date(Date.now() + (2 * 60 + 40) * 60_000);
    const [t] = await c.db.select({ id: tickets.id, number: tickets.number }).from(tickets).where(eq(tickets.projectId, project.id));
    await c.db.update(tickets).set({ mergedAt, mergeCommit: "abc123" }).where(eq(tickets.id, t!.id));
    const checklist = async () => (await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Array<{ id: string; done: boolean; label: string }>;
    const item = (await checklist()).find((i) => i.id === "merged")!;
    expect(item.done).toBe(true);
    expect(item.label).toMatch(/^First ticket merged: .+-\d+, 2 h 4\d min after setup started$/);
    const fm = ((await c.req("GET", "/api/setup-progress")).json() as { firstMerge: { ref: string; minutes: number } }).firstMerge;
    expect(fm.minutes).toBeGreaterThanOrEqual(160);
    // Deleting the ticket doesn't change what was recorded.
    await c.db.delete(tickets).where(eq(tickets.id, t!.id));
    expect(((await c.req("GET", "/api/setup-progress")).json() as { firstMerge: unknown }).firstMerge).toEqual(fm);
    expect((await checklist()).find((i) => i.id === "merged")!.done).toBe(true);
  });

  it("BOS-2815: counts a key saved for any listed option as the connect step done, and leaves an existing company's setup token and CEO link alone", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = (await c.req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const item = async () => ((await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>).find((i) => i.id === "credential")!.done;
    expect(await item()).toBe(false);

    // An OpenRouter key, which agents could already run on but the checklist ignored: it counts for an OpenCode CEO.
    const openCode = (await c.req("POST", "/api/companies", { name: "Router Co", ceo: { name: "CEO", agentKind: "opencode" } })).json() as { company: { id: string } };
    const { secret } = (await c.req("POST", "/api/secrets", { name: "App Co OpenRouter", kind: "generic", value: "sk-or-example-key" })).json();
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: openCode.company.id, envName: "OPENROUTER_API_KEY" });
    const itemOf = async (id: string) => ((await c.req("GET", `/api/companies/${id}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>).find((i) => i.id === "credential")!.done;
    expect(await itemOf(openCode.company.id)).toBe(true);

    // An existing company keeps its setup-token source and the CEO on it, whatever else is saved.
    const { secret: token } = (await c.req("POST", "/api/secrets", { name: "Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json();
    await c.req("POST", `/api/secrets/${token.id}/grants`, { companyId: company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const source = (await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic", secretId: token.id })).json() as { id: string };
    await c.req("PATCH", `/api/agents/${ceo.id}`, { fundingSourceId: source.id });
    // BOS-5087: a Claude plan token ticks the connect step only after its real test passes.
    expect(await item()).toBe(false);
    await passClaudeCheck(c, company.id);
    expect(await item()).toBe(true);
    const before = (await c.req("GET", "/api/funding-sources")).json() as Array<{ id: string; secretId: string | null }>;
    const ceoRow = (await c.req("GET", "/api/companies")).json() as Array<{ agents: Array<{ id: string; fundingSourceId: string | null }> }>;
    expect(before.find((s) => s.id === source.id)!.secretId).toBe(token.id);
    expect(ceoRow[0]!.agents.find((a) => a.id === ceo.id)!.fundingSourceId).toBe(source.id);
  });

  it("BOS-4646: with exactly one funding source a new company's CEO starts on it; with two it waits for a choice", async () => {
    const c = (ctx = await setup());
    const source = (await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    const one = (await c.req("POST", "/api/companies", { name: "One Source Co" })).json() as { ceo: { id: string; fundingSourceId: string | null } };
    expect(one.ceo.fundingSourceId).toBe(source.id);
    await c.req("POST", "/api/funding-sources", { name: "OpenAI", kind: "api_credit", provider: "openai" });
    const two = (await c.req("POST", "/api/companies", { name: "Two Sources Co" })).json() as { ceo: { id: string; fundingSourceId: string | null } };
    expect(two.ceo.fundingSourceId).toBeNull();
  });

  it("BOS-3586/BOS-4646: with two Claude plans a new company's CEO waits for the owner's pick on the first screen", async () => {
    const c = (ctx = await setup());
    await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" });
    await c.req("POST", "/api/funding-sources", { name: "Claude Max 2", kind: "subscription", provider: "anthropic" });
    const made = (await c.req("POST", "/api/companies", { name: "Two Plans Co" })).json() as { company: { id: string }; ceo: { id: string; fundingSourceId: string | null } };
    expect(made.ceo.fundingSourceId).toBeNull();
    const choices = (await c.req("GET", `/api/companies/${made.company.id}/funding-sources`)).json() as Array<{ name: string }>;
    expect(choices.map((s) => s.name).sort()).toEqual(["Claude Max", "Claude Max 2"]);
  });

  it("BOS-4646: a single funding source whose provider can't run the CEO's harness is not attached to the CEO", async () => {
    const c = (ctx = await setup());
    const source = (await c.req("POST", "/api/funding-sources", { name: "OpenAI", kind: "api_credit", provider: "openai" })).json() as { id: string };
    const claudeCeo = (await c.req("POST", "/api/companies", { name: "Mismatch Co" })).json() as { ceo: { id: string; fundingSourceId: string | null } };
    expect(claudeCeo.ceo.fundingSourceId).toBeNull();
    const codexCeo = (await c.req("POST", "/api/companies", { name: "Matching Co", ceo: { name: "CEO", agentKind: "codex" } })).json() as { ceo: { id: string; fundingSourceId: string | null } };
    expect(codexCeo.ceo.fundingSourceId).toBe(source.id);
    // BOS-4794: an OpenRouter key is read only by OpenCode, so it isn't attached to a new Claude Code CEO either.
    const c2 = await setup();
    try {
      const router = (await c2.req("POST", "/api/funding-sources", { name: "OpenRouter", kind: "api_payg", provider: "openrouter" })).json() as { id: string };
      const openRouterClaude = (await c2.req("POST", "/api/companies", { name: "Router Claude Co" })).json() as { ceo: { fundingSourceId: string | null } };
      expect(openRouterClaude.ceo.fundingSourceId).toBeNull();
      const openRouterOpenCode = (await c2.req("POST", "/api/companies", { name: "Router OpenCode Co", ceo: { name: "CEO", agentKind: "opencode" } })).json() as { ceo: { fundingSourceId: string | null } };
      expect(openRouterOpenCode.ceo.fundingSourceId).toBe(router.id);
    } finally {
      await c2.app.close();
      await c2.close();
    }
  });

  it("BOS-4646: the company item ticks from the purpose, and Boss Man's regular jobs do not tick the first ticket item", async () => {
    const c = (ctx = await setup());
    const { company } = (await c.req("POST", "/api/companies", { name: "Purpose Co" })).json() as { company: { id: string } };
    const item = async (id: string) => ((await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>).find((i) => i.id === id)!;
    expect((await item("company")).done).toBe(false);
    await c.req("PATCH", `/api/companies/${company.id}`, { purpose: "code" });
    expect((await item("company")).done).toBe(true);
    const project = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
    // Adding the first project makes the CEO's two regular jobs; they are Boss Man's, not the owner's first ticket.
    const jobs = await c.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.companyId, company.id));
    expect(jobs).toHaveLength(2);
    expect((await item("ticket")).done).toBe(false);
    await c.req("POST", `/api/projects/${project.id}/tickets`, { title: "Plan the launch" });
    expect((await item("ticket")).done).toBe(true);
  });

  it("BOS-4987: Boss Man's own \"Write the project brief\" ticket does not tick First task on a code company", async () => {
    const c = (ctx = await setup());
    const { company } = (await c.req("POST", "/api/companies", { name: "Code Co" })).json() as { company: { id: string } };
    await c.req("PATCH", `/api/companies/${company.id}`, { purpose: "code" });
    const project = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
    await c.req("PATCH", `/api/projects/${project.id}`, { repoUrl: `${GITEA}/leon/site.git` });
    const { secret } = (await c.req("POST", "/api/secrets", { name: "Gitea", kind: "generic", value: "gitea-token" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
    await c.briefUpkeep();
    const rows = await c.db.select({ title: tickets.title }).from(tickets).where(eq(tickets.companyId, company.id));
    expect(rows.map((r) => r.title)).toContain("Write the project brief");
    const ticketItem = async () => ((await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>).find((i) => i.id === "ticket")!;
    // The brief ticket is Boss Man's, so First task stays unticked until the owner writes one.
    expect((await ticketItem()).done).toBe(false);
    await c.req("POST", `/api/projects/${project.id}/tickets`, { title: "Plan the launch" });
    expect((await ticketItem()).done).toBe(true);
  });

  it("BOS-4987: the owner's project-brief button does not tick First task", async () => {
    const c = (ctx = await setup());
    const { company } = (await c.req("POST", "/api/companies", { name: "Brief Co" })).json() as { company: { id: string } };
    await c.req("PATCH", `/api/companies/${company.id}`, { purpose: "documents" });
    const project = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: "Research" })).json() as { id: string };
    const brief = await c.req("POST", `/api/projects/${project.id}/brief`);
    expect(brief.statusCode).toBe(201);
    const checklist = (await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>;
    expect(checklist.find((i) => i.id === "ticket")!.done).toBe(false);
  });

  it("BOS-4987: a ticket an agent made does not tick First task on a no-code company", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = (await c.req("POST", "/api/companies", { name: "Docs Co" })).json() as { company: { id: string }; ceo: { id: string } };
    await c.req("PATCH", `/api/companies/${company.id}`, { purpose: "documents" });
    const project = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: "Research" })).json() as { id: string };
    const ticketItem = async () => ((await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>).find((i) => i.id === "ticket")!;
    // Boss Man's regular jobs do not tick it.
    expect((await ticketItem()).done).toBe(false);
    // A task the CEO wrote on its own ("Plan the research") is not the owner's first ticket either.
    await c.db.insert(tickets).values({ companyId: company.id, projectId: project.id, title: "Plan the research", systemState: "backlog", createdByAgentId: ceo.id });
    expect((await ticketItem()).done).toBe(false);
    await c.req("POST", `/api/projects/${project.id}/tickets`, { title: "Summarise the market" });
    expect((await ticketItem()).done).toBe(true);
  });

  it("BOS-4794: every pickable connect row saves a CEO setup the server accepts and starts a run on it", async () => {
    const rows = CONNECT_OPTIONS.filter((o) => !o.notAvailable && o.id !== "other");
    for (const o of rows) {
      // A fresh install for each row, so an earlier row's plan is never already paying for this CEO.
      const c = await setup();
      try {
        const made = (await c.req("POST", "/api/companies", { name: `Row Co ${o.id}` })).json() as { company: { id: string }; ceo: { id: string } };
        const sourceRes = await c.req("POST", "/api/funding-sources", { name: `Row source ${o.id}`, kind: o.kind, provider: o.provider });
        expect(sourceRes.statusCode, `${o.id}: funding source`).toBe(201);
        const source = sourceRes.json() as { id: string };
        const saved = await c.req("PATCH", `/api/agents/${made.ceo.id}`, { fundingSourceId: source.id, agentKind: o.harness, model: o.model });
        expect(saved.statusCode, `${o.id}: save`).toBe(200);
        const [row] = await c.db.select().from(agents).where(eq(agents.id, made.ceo.id));
        expect(row, o.id).toMatchObject({ agentKind: o.harness, model: o.model, fundingSourceId: source.id });
        expect(harnessProviders(row!.agentKind), o.id).toContain(o.provider);
        expect(modelFitProblem(row!.agentKind, o.provider, row!.model ?? ""), o.id).toBeNull();
        const reg = (await c.req("POST", `/api/companies/${made.company.id}/runner`)).json() as { runnerId: string };
        const sent: RunnerCommand[] = [];
        const features = o.provider === "google" ? ["antigravity"] : o.id === "chatgpt-plan" ? [CHATGPT_PLAN_AUTH_FEATURE] : undefined;
        c.runners.connect(reg.runnerId, (cmd) => (sent.push(cmd), true), features);
        if (o.provider === "google") {
          const [runnerRow] = await c.db.select().from(runnersTable).where(eq(runnersTable.id, reg.runnerId));
          c.runners.ingest(runnerRow!, { seq: 1, at: new Date().toISOString(), event: { type: "runner.antigravity", version: "1.5.23", signedIn: true, windows: [], readAt: new Date().toISOString() } });
        }
        if (o.id === "chatgpt-plan") {
          const now = new Date().toISOString();
          await c.db.update(runnersTable).set({ chatgptFundingSourceId: source.id, chatgptSignin: { state: "signed_in", reason: null, email: "owner@example.com", consentAt: now, renewedAt: now, readAt: now } }).where(eq(runnersTable.id, reg.runnerId));
        }
        await c.req("POST", `/api/agents/${made.ceo.id}/wake`, { note: "Say hello." });
        await c.scheduler.tick();
        const start = sent.find((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start" && x.agentId === made.ceo.id);
        expect(start, `${o.id}: run start`).toMatchObject({ agentKind: o.harness, model: o.model, fundingSourceId: source.id, ...(o.id === "chatgpt-plan" ? { planAuth: "chatgpt" } : {}) });
      } finally {
        await c.app.close();
        await c.close();
      }
    }
  });

  it("BOS-4796: an Ollama Cloud plan key saves a subscription and the CEO's first task starts on OpenCode with an ollama-cloud model", async () => {
    const c = (ctx = await setup());
    const made = (await c.req("POST", "/api/companies", { name: "Ollama Plan Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const { secret } = (await c.req("POST", "/api/secrets", { name: "Ollama Plan Co Ollama Cloud plan", kind: "generic", value: "made-up-ollama-key" })).json() as { secret: { id: string } };
    expect((await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: made.company.id, envName: "OLLAMA_API_KEY", everyAgent: true })).statusCode).toBeLessThan(300);
    const sourceRes = await c.req("POST", "/api/funding-sources", { name: "Ollama Plan Co Ollama", kind: "subscription", provider: "ollama", secretId: secret.id });
    expect(sourceRes.statusCode).toBe(201);
    const source = sourceRes.json() as { id: string };
    const saved = await c.req("PATCH", `/api/agents/${made.ceo.id}`, { fundingSourceId: source.id, agentKind: "opencode", model: "ollama-cloud/kimi-k3.1-pro" });
    expect(saved.statusCode).toBe(200);
    const [row] = await c.db.select().from(agents).where(eq(agents.id, made.ceo.id));
    expect(row).toMatchObject({ agentKind: "opencode", model: "ollama-cloud/kimi-k3.1-pro", fundingSourceId: source.id });
    const credential = ((await c.req("GET", `/api/companies/${made.company.id}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>).find((i) => i.id === "credential")!;
    expect(credential.done).toBe(true);
    const reg = (await c.req("POST", `/api/companies/${made.company.id}/runner`)).json() as { runnerId: string };
    const sent: RunnerCommand[] = [];
    c.runners.connect(reg.runnerId, (cmd) => (sent.push(cmd), true));
    await c.req("POST", `/api/agents/${made.ceo.id}/wake`, { note: "Say hello." });
    await c.scheduler.tick();
    const start = sent.find((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start" && x.agentId === made.ceo.id);
    expect(start).toMatchObject({ agentKind: "opencode", model: "ollama-cloud/kimi-k3.1-pro", fundingSourceId: source.id });
  });

  it("BOS-4794: refuses an account and program that don't fit even with no model, and says what to change", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = (await c.req("POST", "/api/companies", { name: "Mismatch Wizard Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const openai = (await c.req("POST", "/api/funding-sources", { name: "OpenAI key", kind: "api_payg", provider: "openai" })).json() as { id: string };
    const refused = await c.req("PATCH", `/api/agents/${ceo.id}`, { fundingSourceId: openai.id });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().message).toContain("Claude Code can't run on OpenAI");
    expect(refused.json().message).toContain("OpenCode");
    const [afterRefusal] = await c.db.select().from(agents).where(eq(agents.id, ceo.id));
    expect(afterRefusal).toMatchObject({ agentKind: "claude", model: null, fundingSourceId: null });
    // The matching program with the same account and no model is accepted, then saving a mismatched pair is refused.
    expect((await c.req("PATCH", `/api/agents/${ceo.id}`, { agentKind: "codex", fundingSourceId: openai.id })).statusCode).toBe(200);
    const back = await c.req("PATCH", `/api/agents/${ceo.id}`, { agentKind: "claude", fundingSourceId: openai.id });
    expect(back.statusCode).toBe(422);
    expect(back.json().message).toContain("Claude Code can't run on OpenAI");
    // A new hire is refused the same way.
    const hired = await c.req("POST", `/api/companies/${company.id}/agents`, { name: "Wrong Program", agentKind: "claude", fundingSourceId: openai.id });
    expect(hired.statusCode).toBe(422);
    expect(hired.json().message).toContain("Claude Code can't run on OpenAI");
    // A Claude or ChatGPT plan is refused on a program that can't read its sign-in, and the message doesn't suggest OpenCode.
    const plan = (await c.req("POST", "/api/funding-sources", { name: "Claude Plan", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    const planHire = await c.req("POST", `/api/companies/${company.id}/agents`, { name: "Wrong Plan", agentKind: "opencode", fundingSourceId: plan.id });
    expect(planHire.statusCode).toBe(422);
    expect(planHire.json().message).toContain("OpenCode can't use a Claude plan");
    expect(planHire.json().message).not.toContain("choose OpenCode");
    const chatgpt = (await c.req("POST", "/api/funding-sources", { name: "ChatGPT Plan", kind: "subscription", provider: "openai" })).json() as { id: string };
    for (const agentKind of ["claude", "opencode"]) {
      const res = await c.req("PATCH", `/api/agents/${ceo.id}`, { agentKind, fundingSourceId: chatgpt.id, model: null });
      expect(res.statusCode, agentKind).toBe(422);
      expect(res.json().message).toContain("can't use a ChatGPT plan");
      expect(res.json().message, agentKind).not.toContain("choose OpenCode");
    }
  });

  it("BOS-4794: the hire auto-pick skips a plan the program can't read and saves no mismatch", async () => {
    const c = (ctx = await setup());
    const plan = (await c.req("POST", "/api/funding-sources", { name: "Claude Plan", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    const { company } = (await c.req("POST", "/api/companies", { name: "Auto Pick Co", ceo: { name: "CEO", agentKind: "opencode" } })).json() as { company: { id: string }; ceo: { id: string } };
    const skipped = await c.req("POST", `/api/companies/${company.id}/agents`, { name: "OpenCode Hire", agentKind: "opencode" });
    expect(skipped.statusCode).toBe(201);
    expect((skipped.json() as { fundingSourceId: string | null }).fundingSourceId).toBeNull();
    const fitted = await c.req("POST", `/api/companies/${company.id}/agents`, { name: "Claude Hire", agentKind: "claude" });
    expect(fitted.statusCode).toBe(201);
    expect((fitted.json() as { fundingSourceId: string | null }).fundingSourceId).toBe(plan.id);
  });

  it("BOS-4794: a Google account counts only while its runner sign-in is good, and the start block says where to sign in", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = (await c.req("POST", "/api/companies", { name: "Google Setup Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const checklist = async () => (await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Array<{ id: string; label: string; done: boolean }>;
    const block = async () => (await c.req("GET", `/api/companies/${company.id}/start-block`)).json() as { items: Array<{ id: string; label: string; reason: string }>; noFunding: string[] };
    const before = (await checklist()).find((i) => i.id === "credential")!;
    expect(before.done).toBe(false);
    expect(before.label).not.toContain("Claude");
    expect((await block()).items.map((i) => i.id)).toEqual(["claude", "funding", "runner"]);
    // Google AI plan: a subscription with no pasted key, signed in through Google's own tool on the runner.
    const google = (await c.req("POST", "/api/funding-sources", { name: "Google AI Pro", kind: "subscription", provider: "google" })).json() as { id: string };
    expect((await c.req("PATCH", `/api/agents/${ceo.id}`, { fundingSourceId: google.id, agentKind: "antigravity", model: null })).statusCode).toBe(200);
    // Never signed in yet: not working, and the start block names the Google sign-in and where to do it.
    expect((await checklist()).find((i) => i.id === "credential")!.done).toBe(false);
    let item = (await block()).items.find((i) => i.id === "claude")!;
    expect(item.label).toContain("Google sign-in");
    expect(item.reason).toContain("Settings → Funding");
    const reg = (await c.req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
    const [runnerRow] = await c.db.select().from(runnersTable).where(eq(runnersTable.id, reg.runnerId));
    const report = async (seq: number, event: Record<string, unknown>) =>
      c.runners.ingest(runnerRow!, { seq, at: new Date(Date.now() + seq * 1000).toISOString(), event: { type: "runner.antigravity", version: "1.5.23", signedIn: false, windows: [], readAt: new Date().toISOString(), ...event } as never });
    await report(1, { signedIn: false });
    expect((await checklist()).find((i) => i.id === "credential")!.done).toBe(false);
    item = (await block()).items.find((i) => i.id === "claude")!;
    expect(item.reason).toContain("signed out");
    await report(2, { signedIn: true });
    expect((await checklist()).find((i) => i.id === "credential")!.done).toBe(true);
    expect((await block()).items.some((i) => i.id === "claude")).toBe(false);
    await report(3, { signedIn: false });
    expect((await checklist()).find((i) => i.id === "credential")!.done).toBe(false);
    // A runner where agy can't start is not ready either, and says why.
    await report(4, { signedIn: "unknown", stopped: { reason: "agy can't start on this runner", sure: true } });
    expect((await checklist()).find((i) => i.id === "credential")!.done).toBe(false);
    item = (await block()).items.find((i) => i.id === "claude")!;
    expect(item.reason).toContain("agy can't start on this runner");
  });

  it("BOS-4794 review: the start block judges each agent's account, so a working worker isn't blocked by the CEO", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = (await c.req("POST", "/api/companies", { name: "Mixed Team Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const { secret } = (await c.req("POST", "/api/secrets", { name: "Fern Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const claude = (await c.req("POST", "/api/funding-sources", { name: "Fern Claude plan", kind: "subscription", provider: "anthropic", secretId: secret.id })).json() as { id: string };
    const google = (await c.req("POST", "/api/funding-sources", { name: "CEO Google plan", kind: "subscription", provider: "google" })).json() as { id: string };
    expect((await c.req("PATCH", `/api/agents/${ceo.id}`, { fundingSourceId: google.id, agentKind: "antigravity", model: null })).statusCode).toBe(200);
    const fern = (await c.req("POST", `/api/companies/${company.id}/agents`, { name: "Fern", agentKind: "claude", fundingSourceId: claude.id, model: "claude-opus-4-5" })).json() as { id: string };
    const reg = (await c.req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
    c.runners.connect(reg.runnerId, () => true, ["antigravity"]);
    const block = async () =>
      (await c.req("GET", `/api/companies/${company.id}/start-block`)).json() as { items: Array<{ id: string; label: string; reason: string }>; noFunding: string[]; blockedNames: string[]; someCanStart: boolean };
    // Google is signed out: the CEO is blocked, Fern on a working Claude plan is not.
    const out = await block();
    expect(out.items.some((i) => i.id === "claude")).toBe(true);
    expect(out.noFunding).toContain(ceo.id);
    expect(out.noFunding).not.toContain(fern.id);
    expect(out.blockedNames).toEqual(["the CEO"]);
    expect(out.someCanStart).toBe(true);
    // Once Google is signed in, nobody is blocked.
    const [runnerRow] = await c.db.select().from(runnersTable).where(eq(runnersTable.id, reg.runnerId));
    c.runners.ingest(runnerRow!, { seq: 1, at: new Date(Date.now() + 1000).toISOString(), event: { type: "runner.antigravity", version: "1.5.23", signedIn: true, windows: [], readAt: new Date().toISOString() } });
    const clear = await block();
    expect(clear.items).toEqual([]);
    expect(clear.noFunding).toEqual([]);
  });

  it("BOS-4794 review: a keyless account counts when its program reads a granted login, as CEO and as worker", async () => {
    const c = (ctx = await setup());
    const checklistDone = async (companyId: string) => ((await c.req("GET", `/api/companies/${companyId}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>).find((i) => i.id === "credential")!.done;
    const readBlock = async (companyId: string) =>
      (await c.req("GET", `/api/companies/${companyId}/start-block`)).json() as { items: Array<{ id: string }>; noFunding: string[]; blockedNames: string[]; ceoBlocked: boolean; someCanStart: boolean };

    // A local Ollama account (no stored key) used through OPENCODE_CONFIG_CONTENT ticks the CEO's checklist and clears the bar.
    const ollamaCo = (await c.req("POST", "/api/companies", { name: "Local Ollama Linked Co", ceo: { name: "CEO", agentKind: "opencode" } })).json() as { company: { id: string }; ceo: { id: string } };
    const { secret: ollamaConfig } = (await c.req("POST", "/api/secrets", { name: "Local Ollama config", kind: "generic", value: "{}" })).json();
    await c.req("POST", `/api/secrets/${ollamaConfig.id}/grants`, { companyId: ollamaCo.company.id, envName: "OPENCODE_CONFIG_CONTENT" });
    const ollama = (await c.req("POST", "/api/funding-sources", { name: "Local Ollama", kind: "api_payg", provider: "ollama" })).json() as { id: string };
    expect((await c.req("PATCH", `/api/agents/${ollamaCo.ceo.id}`, { fundingSourceId: ollama.id, agentKind: "opencode", model: "qwen3:8b" })).statusCode).toBe(200);
    expect(await checklistDone(ollamaCo.company.id)).toBe(true);
    expect((await readBlock(ollamaCo.company.id)).items.some((i) => i.id === "claude")).toBe(false);

    // The same account on workers while the CEO is on a working Claude plan: neither worker is reported blocked.
    const mixedCo = (await c.req("POST", "/api/companies", { name: "Mixed Keyless Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const { secret: claudeToken } = (await c.req("POST", "/api/secrets", { name: "CEO Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json();
    await c.req("POST", `/api/secrets/${claudeToken.id}/grants`, { companyId: mixedCo.company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const claude = (await c.req("POST", "/api/funding-sources", { name: "CEO Claude plan", kind: "subscription", provider: "anthropic", secretId: claudeToken.id })).json() as { id: string };
    expect((await c.req("PATCH", `/api/agents/${mixedCo.ceo.id}`, { fundingSourceId: claude.id, agentKind: "claude", model: "claude-sonnet-4-5" })).statusCode).toBe(200);
    const { secret: workerConfig } = (await c.req("POST", "/api/secrets", { name: "Worker Ollama config", kind: "generic", value: "{}" })).json();
    await c.req("POST", `/api/secrets/${workerConfig.id}/grants`, { companyId: mixedCo.company.id, envName: "OPENCODE_CONFIG_CONTENT" });
    const workerOllama = (await c.req("POST", "/api/funding-sources", { name: "Worker local Ollama", kind: "api_payg", provider: "ollama" })).json() as { id: string };
    const fern = (await c.req("POST", `/api/companies/${mixedCo.company.id}/agents`, { name: "Fern", agentKind: "opencode", fundingSourceId: workerOllama.id, model: "qwen3:8b" })).json() as { id: string };
    // A Claude Code worker on a keyless OpenRouter account through ANTHROPIC_AUTH_TOKEN also counts.
    const { secret: workerAuthToken } = (await c.req("POST", "/api/secrets", { name: "Worker router token", kind: "generic", value: "sk-or-example-key" })).json();
    await c.req("POST", `/api/secrets/${workerAuthToken.id}/grants`, { companyId: mixedCo.company.id, envName: "ANTHROPIC_AUTH_TOKEN" });
    const workerRouter = (await c.req("POST", "/api/funding-sources", { name: "Worker keyless router", kind: "api_payg", provider: "openrouter" })).json() as { id: string };
    const gus = (await c.req("POST", `/api/companies/${mixedCo.company.id}/agents`, { name: "Gus", agentKind: "claude", fundingSourceId: workerRouter.id, model: "claude-sonnet-4-5" })).json() as { id: string };
    const reg = (await c.req("POST", `/api/companies/${mixedCo.company.id}/runner`)).json() as { runnerId: string };
    c.runners.connect(reg.runnerId, () => true);
    const mixed = await readBlock(mixedCo.company.id);
    expect(mixed.items).toEqual([]);
    expect(mixed.noFunding).not.toContain(fern.id);
    expect(mixed.noFunding).not.toContain(gus.id);
    expect(mixed.blockedNames).toEqual([]);
    expect(mixed.ceoBlocked).toBe(false);

    // Claude Code on a keyless OpenRouter account with ANTHROPIC_AUTH_TOKEN counts for the CEO too.
    const routerCo = (await c.req("POST", "/api/companies", { name: "Router Gateway Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const { secret: authToken } = (await c.req("POST", "/api/secrets", { name: "Router auth token", kind: "generic", value: "sk-or-example-key" })).json();
    await c.req("POST", `/api/secrets/${authToken.id}/grants`, { companyId: routerCo.company.id, envName: "ANTHROPIC_AUTH_TOKEN" });
    const router = (await c.req("POST", "/api/funding-sources", { name: "Router keyless", kind: "api_payg", provider: "openrouter" })).json() as { id: string };
    expect((await c.req("PATCH", `/api/agents/${routerCo.ceo.id}`, { fundingSourceId: router.id, agentKind: "claude", model: "claude-sonnet-4-5" })).statusCode).toBe(200);
    expect(await checklistDone(routerCo.company.id)).toBe(true);
    expect((await readBlock(routerCo.company.id)).items.some((i) => i.id === "claude")).toBe(false);

    // An unrelated login still doesn't tick: OpenCode on a keyless OpenRouter account reads no ANTHROPIC_AUTH_TOKEN.
    const wrongCo = (await c.req("POST", "/api/companies", { name: "Wrong Login Co", ceo: { name: "CEO", agentKind: "opencode" } })).json() as { company: { id: string }; ceo: { id: string } };
    const { secret: unrelated } = (await c.req("POST", "/api/secrets", { name: "Unrelated token", kind: "generic", value: "sk-or-example-key" })).json();
    await c.req("POST", `/api/secrets/${unrelated.id}/grants`, { companyId: wrongCo.company.id, envName: "ANTHROPIC_AUTH_TOKEN" });
    const router2 = (await c.req("POST", "/api/funding-sources", { name: "Router keyless 2", kind: "api_payg", provider: "openrouter" })).json() as { id: string };
    expect((await c.req("PATCH", `/api/agents/${wrongCo.ceo.id}`, { fundingSourceId: router2.id })).statusCode).toBe(200);
    expect(await checklistDone(wrongCo.company.id)).toBe(false);
    expect((await readBlock(wrongCo.company.id)).items.some((i) => i.id === "claude")).toBe(true);
  });

  it("BOS-4794: counts a shared ranked Claude subscription from another company as a working account", async () => {
    const c = (ctx = await setup());
    const first = (await c.req("POST", "/api/companies", { name: "First Co" })).json() as { company: { id: string } };
    const { secret } = (await c.req("POST", "/api/secrets", { name: "Shared Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json();
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: first.company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const shared = (await c.req("POST", "/api/funding-sources", { name: "Claude Max shared", kind: "subscription", provider: "anthropic", secretId: secret.id })).json() as { id: string };
    await c.db.update(fundingSources).set({ fallbackRank: 1 }).where(eq(fundingSources.id, shared.id));
    const second = (await c.req("POST", "/api/companies", { name: "Second Co" })).json() as { company: { id: string }; ceo: { id: string } };
    expect((await c.req("PATCH", `/api/agents/${second.ceo.id}`, { fundingSourceId: shared.id, agentKind: "claude", model: "claude-sonnet-4-5" })).statusCode).toBe(200);
    const checklist = (await c.req("GET", `/api/companies/${second.company.id}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>;
    expect(checklist.find((i) => i.id === "credential")!.done).toBe(true);
    const block = (await c.req("GET", `/api/companies/${second.company.id}/start-block`)).json() as { items: Array<{ id: string }> };
    expect(block.items.some((i) => i.id === "claude")).toBe(false);
  });

  it("BOS-4794: a key granted only to a deploy target is not a working account", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = (await c.req("POST", "/api/companies", { name: "Deploy Grant Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const { secret } = (await c.req("POST", "/api/secrets", { name: "Deploy Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json();
    const [target] = await c.db.insert(deployTargets).values({ companyId: company.id, name: "prod", kind: "ssh", endpoint: "deploy@example.com" }).returning();
    await c.db.insert(secretGrants).values({ secretId: secret.id, companyId: company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN", deployTargetId: target!.id });
    const source = (await c.req("POST", "/api/funding-sources", { name: "Deploy Claude", kind: "api_payg", provider: "anthropic", secretId: secret.id })).json() as { id: string };
    // Stored on the CEO (as an older save could): still not working because the grant is deploy-only.
    await c.db.update(agents).set({ fundingSourceId: source.id }).where(eq(agents.id, ceo.id));
    const checklist = (await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>;
    expect(checklist.find((i) => i.id === "credential")!.done).toBe(false);
    const block = (await c.req("GET", `/api/companies/${company.id}/start-block`)).json() as { items: Array<{ id: string }> };
    expect(block.items.some((i) => i.id === "claude")).toBe(true);
  });

  it("BOS-4794: a granted key the CEO's program can't use does not count as a working account", async () => {
    const c = (ctx = await setup());
    const { company } = (await c.req("POST", "/api/companies", { name: "Wrong Key Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const { secret } = (await c.req("POST", "/api/secrets", { name: "OpenAI key", kind: "openai_api_key", value: "sk-example-openai-key" })).json();
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "OPENAI_API_KEY" });
    const checklist = (await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>;
    expect(checklist.find((i) => i.id === "credential")!.done).toBe(false);
  });

  it("BOS-4794: the checklist and start block check the login the CEO's program reads, not just the provider", async () => {
    const c = (ctx = await setup());
    const done = async (companyId: string) => ((await c.req("GET", `/api/companies/${companyId}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>).find((i) => i.id === "credential")!.done;
    const blocked = async (companyId: string) => ((await c.req("GET", `/api/companies/${companyId}/start-block`)).json() as { items: Array<{ id: string }> }).items.some((i) => i.id === "claude");

    // Claude Code on an OpenRouter account that grants only OPENROUTER_API_KEY: Claude Code reads no OpenRouter login.
    const routerCo = (await c.req("POST", "/api/companies", { name: "Claude On Router Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const { secret: routerKey } = (await c.req("POST", "/api/secrets", { name: "Router key", kind: "generic", value: "sk-or-example-key" })).json();
    await c.req("POST", `/api/secrets/${routerKey.id}/grants`, { companyId: routerCo.company.id, envName: "OPENROUTER_API_KEY" });
    const routerSource = (await c.req("POST", "/api/funding-sources", { name: "Router account", kind: "api_payg", provider: "openrouter", secretId: routerKey.id })).json() as { id: string };
    expect((await c.req("PATCH", `/api/agents/${routerCo.ceo.id}`, { fundingSourceId: routerSource.id })).statusCode).toBe(200);
    expect(await done(routerCo.company.id)).toBe(false);
    expect(await blocked(routerCo.company.id)).toBe(true);
    // OpenCode reads OPENROUTER_API_KEY, so the same account counts once the CEO is OpenCode.
    expect((await c.req("PATCH", `/api/agents/${routerCo.ceo.id}`, { agentKind: "opencode", model: "openrouter/anthropic/claude-sonnet-4" })).statusCode).toBe(200);
    expect(await done(routerCo.company.id)).toBe(true);
    expect(await blocked(routerCo.company.id)).toBe(false);

    // OpenCode on a Claude plan that grants CLAUDE_CODE_OAUTH_TOKEN: OpenCode reads no setup-token.
    const planCo = (await c.req("POST", "/api/companies", { name: "OpenCode On Plan Co", ceo: { name: "CEO", agentKind: "opencode" } })).json() as { company: { id: string }; ceo: { id: string } };
    const { secret: planToken } = (await c.req("POST", "/api/secrets", { name: "Plan token", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json();
    await c.req("POST", `/api/secrets/${planToken.id}/grants`, { companyId: planCo.company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const planSource = (await c.req("POST", "/api/funding-sources", { name: "Plan account", kind: "subscription", provider: "anthropic", secretId: planToken.id })).json() as { id: string };
    const refusedPlan = await c.req("PATCH", `/api/agents/${planCo.ceo.id}`, { fundingSourceId: planSource.id });
    expect(refusedPlan.statusCode).toBe(422);
    expect(refusedPlan.json().message).toContain("OpenCode can't use a Claude plan");
    expect(refusedPlan.json().message).not.toContain("choose OpenCode");
    expect((await c.db.select().from(agents).where(eq(agents.id, planCo.ceo.id)))[0]).toMatchObject({ agentKind: "opencode", fundingSourceId: null });
    expect(await done(planCo.company.id)).toBe(false);
    expect(await blocked(planCo.company.id)).toBe(true);
    expect((await c.req("PATCH", `/api/agents/${planCo.ceo.id}`, { agentKind: "claude", fundingSourceId: planSource.id })).statusCode).toBe(200);
    await passClaudeCheck(c, planCo.company.id);
    expect(await done(planCo.company.id)).toBe(true);
    expect(await blocked(planCo.company.id)).toBe(false);

    // Claude Code on OpenRouter through the documented gateway credential (ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN) counts.
    const gatewayCo = (await c.req("POST", "/api/companies", { name: "Gateway Router Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const { secret: gatewayKey } = (await c.req("POST", "/api/secrets", { name: "Gateway key", kind: "generic", value: "sk-or-example-key" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${gatewayKey.id}/grants`, { companyId: gatewayCo.company.id, envName: "ANTHROPIC_AUTH_TOKEN" });
    await c.req("POST", `/api/secrets/${gatewayKey.id}/grants`, { companyId: gatewayCo.company.id, envName: "ANTHROPIC_BASE_URL" });
    const gatewaySource = (await c.req("POST", "/api/funding-sources", { name: "Gateway router account", kind: "api_payg", provider: "openrouter", secretId: gatewayKey.id })).json() as { id: string };
    expect((await c.req("PATCH", `/api/agents/${gatewayCo.ceo.id}`, { fundingSourceId: gatewaySource.id })).statusCode).toBe(200);
    expect(await done(gatewayCo.company.id)).toBe(true);
    expect(await blocked(gatewayCo.company.id)).toBe(false);

    // A documented local Ollama (OPENCODE_CONFIG_CONTENT) counts for OpenCode, and CODEX_API_KEY counts for Codex.
    const localCo = (await c.req("POST", "/api/companies", { name: "Local Ollama Co", ceo: { name: "CEO", agentKind: "opencode" } })).json() as { company: { id: string } };
    const { secret: config } = (await c.req("POST", "/api/secrets", { name: "Local Ollama config", kind: "generic", value: "{}" })).json();
    await c.req("POST", `/api/secrets/${config.id}/grants`, { companyId: localCo.company.id, envName: "OPENCODE_CONFIG_CONTENT" });
    expect(await done(localCo.company.id)).toBe(true);
    const codexCo = (await c.req("POST", "/api/companies", { name: "Codex Key Co", ceo: { name: "CEO", agentKind: "codex" } })).json() as { company: { id: string } };
    const { secret: codexKey } = (await c.req("POST", "/api/secrets", { name: "Codex key", kind: "generic", value: "sk-example-codex-key" })).json();
    await c.req("POST", `/api/secrets/${codexKey.id}/grants`, { companyId: codexCo.company.id, envName: "CODEX_API_KEY" });
    expect(await done(codexCo.company.id)).toBe(true);
    // A Claude Code CEO can't use CODEX_API_KEY.
    const codexOnClaude = (await c.req("POST", "/api/companies", { name: "Codex Key Claude Co" })).json() as { company: { id: string } };
    const { secret: codexKey2 } = (await c.req("POST", "/api/secrets", { name: "Codex key 2", kind: "generic", value: "sk-example-codex-key" })).json();
    await c.req("POST", `/api/secrets/${codexKey2.id}/grants`, { companyId: codexOnClaude.company.id, envName: "CODEX_API_KEY" });
    expect(await done(codexOnClaude.company.id)).toBe(false);
  });

  it("BOS-4794: the picker's saved OpenRouter and Claude-plan sets start a run with a login the program reads", async () => {
    const c = (ctx = await setup());
    const pick = async (o: { provider: string; kind: string; harness: string }, current: { companyId: string; ceoId: string }, grantEnv: string, secretKind: string) => {
      const value = secretKind === "claude_oauth_token" ? "sk-ant-oat01-example-token-value" : "sk-or-example-key";
      const { secret } = (await c.req("POST", "/api/secrets", { name: `Picker ${o.provider}`, kind: secretKind, value })).json() as { secret: { id: string } };
      await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: current.companyId, envName: grantEnv });
      const source = (await c.req("POST", "/api/funding-sources", { name: `Picker source ${o.provider}`, kind: o.kind, provider: o.provider, secretId: secret.id })).json() as { id: string };
      const harness = harnessForProvider(o.provider, o.harness, o.kind);
      const model = modelForProvider(o.provider, harness, null, o.harness);
      expect(harnessReadsAccount(o.provider, o.kind, harness)).toBe(true);
      expect((await c.req("PATCH", `/api/agents/${current.ceoId}`, { fundingSourceId: source.id, agentKind: harness, model })).statusCode).toBe(200);
      const reg = (await c.req("POST", `/api/companies/${current.companyId}/runner`)).json() as { runnerId: string };
      const sent: RunnerCommand[] = [];
      c.runners.connect(reg.runnerId, (cmd) => (sent.push(cmd), true));
      await c.req("POST", `/api/agents/${current.ceoId}/wake`, { note: "Say hello." });
      await c.scheduler.tick();
      const start = sent.find((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start" && x.agentId === current.ceoId);
      expect(start).toMatchObject({ agentKind: harness, fundingSourceId: source.id, model });
      if (secretKind === "claude_oauth_token") await passClaudeCheck(c, current.companyId);
      const checklist = (await c.req("GET", `/api/companies/${current.companyId}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>;
      expect(checklist.find((i) => i.id === "credential")!.done).toBe(true);
    };
    // A new Claude Code CEO picks an OpenRouter key: it moves to OpenCode with the row's model and starts.
    const first = (await c.req("POST", "/api/companies", { name: "Picker Router Co" })).json() as { company: { id: string }; ceo: { id: string } };
    await pick({ provider: "openrouter", kind: "api_payg", harness: "claude" }, { companyId: first.company.id, ceoId: first.ceo.id }, "OPENROUTER_API_KEY", "generic");
    // An OpenCode CEO picks a Claude plan: it moves to Claude Code with its own default model and starts.
    const second = (await c.req("POST", "/api/companies", { name: "Picker Plan Co", ceo: { name: "CEO", agentKind: "opencode" } })).json() as { company: { id: string }; ceo: { id: string } };
    await pick({ provider: "anthropic", kind: "subscription", harness: "opencode" }, { companyId: second.company.id, ceoId: second.ceo.id }, "CLAUDE_CODE_OAUTH_TOKEN", "claude_oauth_token");
  });

  it("BOS-4861: a company's funding sources carry their real login env names, and a gateway-login OpenRouter account keeps a Claude Code CEO starting on a login it reads", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = (await c.req("POST", "/api/companies", { name: "Gateway Picker Co" })).json() as { company: { id: string }; ceo: { id: string } };
    // Real use (Funding.tsx): the base URL and the auth token are two secrets, and the funding source points at the token.
    const { secret: gatewayBaseSecret } = (await c.req("POST", "/api/secrets", { name: "OpenRouter gateway URL", kind: "generic", value: "https://openrouter.ai/api" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${gatewayBaseSecret.id}/grants`, { companyId: company.id, envName: "ANTHROPIC_BASE_URL" });
    const { secret: gatewayTokenSecret } = (await c.req("POST", "/api/secrets", { name: "OpenRouter gateway token", kind: "generic", value: "sk-or-example-key" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${gatewayTokenSecret.id}/grants`, { companyId: company.id, envName: "ANTHROPIC_AUTH_TOKEN" });
    const gateway = (await c.req("POST", "/api/funding-sources", { name: "OpenRouter gateway", kind: "api_payg", provider: "openrouter", secretId: gatewayTokenSecret.id })).json() as { id: string };
    const { secret: keySecret } = (await c.req("POST", "/api/secrets", { name: "OpenRouter key", kind: "generic", value: "sk-or-example-key-2" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${keySecret.id}/grants`, { companyId: company.id, envName: "OPENROUTER_API_KEY" });
    const key = (await c.req("POST", "/api/funding-sources", { name: "OpenRouter key", kind: "api_payg", provider: "openrouter", secretId: keySecret.id })).json() as { id: string };

    const listed = (await c.req("GET", `/api/companies/${company.id}/funding-sources`)).json() as Array<{ id: string; provider: string; kind: string; loginEnvs: string[] }>;
    const gotGateway = listed.find((s) => s.id === gateway.id)!;
    const gotKey = listed.find((s) => s.id === key.id)!;
    expect(gotGateway.loginEnvs).toEqual(["ANTHROPIC_AUTH_TOKEN"]);
    expect(gotKey.loginEnvs).toEqual(["OPENROUTER_API_KEY"]);

    // The picker keeps a Claude Code CEO on Claude Code for the gateway login, and an API key still moves it to OpenCode.
    const gatewayHarness = harnessForProvider(gotGateway.provider, "claude", gotGateway.kind, gotGateway.loginEnvs);
    expect(gatewayHarness).toBe("claude");
    expect(harnessForProvider(gotKey.provider, "claude", gotKey.kind, gotKey.loginEnvs)).toBe("opencode");
    expect((await c.req("PATCH", `/api/agents/${ceo.id}`, { fundingSourceId: gateway.id, agentKind: gatewayHarness, model: modelForProvider(gotGateway.provider, gatewayHarness, null, "claude") })).statusCode).toBe(200);
    const reg = (await c.req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
    const sent: RunnerCommand[] = [];
    c.runners.connect(reg.runnerId, (cmd) => (sent.push(cmd), true));
    await c.req("POST", `/api/agents/${ceo.id}/wake`, { note: "Say hello." });
    await c.scheduler.tick();
    expect(sent.find((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start" && x.agentId === ceo.id)).toMatchObject({ agentKind: "claude", fundingSourceId: gateway.id, model: null });
    const checklist = (await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>;
    expect(checklist.find((i) => i.id === "credential")!.done).toBe(true);
    const block = (await c.req("GET", `/api/companies/${company.id}/start-block`)).json() as { items: Array<{ id: string }> };
    expect(block.items.some((i) => i.id === "claude")).toBe(false);
  });

  it("BOS-4861 review: a plan CEO with no login its program reads is not a working account", async () => {
    const c = (ctx = await setup());
    const done = async (companyId: string) => ((await c.req("GET", `/api/companies/${companyId}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>).find((i) => i.id === "credential")!.done;
    const blocked = async (companyId: string) => ((await c.req("GET", `/api/companies/${companyId}/start-block`)).json() as { items: Array<{ id: string }> }).items.some((i) => i.id === "claude");

    // A keyless Claude plan with only a local-Ollama config granted gives Claude Code no login it can read.
    const keylessCo = (await c.req("POST", "/api/companies", { name: "Keyless Plan Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const { secret: ollamaConfig } = (await c.req("POST", "/api/secrets", { name: "Local Ollama config", kind: "generic", value: "{}" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${ollamaConfig.id}/grants`, { companyId: keylessCo.company.id, envName: "OPENCODE_CONFIG_CONTENT" });
    const keylessPlan = (await c.req("POST", "/api/funding-sources", { name: "Keyless Claude plan", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    expect((await c.req("PATCH", `/api/agents/${keylessCo.ceo.id}`, { fundingSourceId: keylessPlan.id })).statusCode).toBe(200);
    expect(await done(keylessCo.company.id)).toBe(false);
    expect(await blocked(keylessCo.company.id)).toBe(true);

    // A keyed Claude plan whose secret is granted under a name Claude Code does not read gives it no login either.
    const wrongEnvCo = (await c.req("POST", "/api/companies", { name: "Wrong Env Plan Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const { secret: routerKey } = (await c.req("POST", "/api/secrets", { name: "Router key", kind: "generic", value: "sk-or-example-key" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${routerKey.id}/grants`, { companyId: wrongEnvCo.company.id, envName: "OPENROUTER_API_KEY" });
    const wrongEnvPlan = (await c.req("POST", "/api/funding-sources", { name: "Wrong env Claude plan", kind: "subscription", provider: "anthropic", secretId: routerKey.id })).json() as { id: string };
    expect((await c.req("PATCH", `/api/agents/${wrongEnvCo.ceo.id}`, { fundingSourceId: wrongEnvPlan.id })).statusCode).toBe(200);
    expect(await done(wrongEnvCo.company.id)).toBe(false);
    expect(await blocked(wrongEnvCo.company.id)).toBe(true);

    // A Codex CEO on a keyless ChatGPT plan with only the local-Ollama config granted is blocked too.
    const codexCo = (await c.req("POST", "/api/companies", { name: "Codex Keyless Plan Co", ceo: { name: "CEO", agentKind: "codex" } })).json() as { company: { id: string }; ceo: { id: string } };
    const { secret: codexConfig } = (await c.req("POST", "/api/secrets", { name: "Codex local Ollama config", kind: "generic", value: "{}" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${codexConfig.id}/grants`, { companyId: codexCo.company.id, envName: "OPENCODE_CONFIG_CONTENT" });
    const codexPlan = (await c.req("POST", "/api/funding-sources", { name: "Keyless ChatGPT plan", kind: "subscription", provider: "openai" })).json() as { id: string };
    expect((await c.req("PATCH", `/api/agents/${codexCo.ceo.id}`, { fundingSourceId: codexPlan.id })).statusCode).toBe(200);
    expect(await done(codexCo.company.id)).toBe(false);
    expect(await blocked(codexCo.company.id)).toBe(true);

    // Granted under CLAUDE_CODE_OAUTH_TOKEN, the same kind of plan is a working account for Claude Code.
    const { secret: token } = (await c.req("POST", "/api/secrets", { name: "Plan token", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${token.id}/grants`, { companyId: wrongEnvCo.company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const goodPlan = (await c.req("POST", "/api/funding-sources", { name: "Token Claude plan", kind: "subscription", provider: "anthropic", secretId: token.id })).json() as { id: string };
    expect((await c.req("PATCH", `/api/agents/${wrongEnvCo.ceo.id}`, { fundingSourceId: goodPlan.id })).statusCode).toBe(200);
    await passClaudeCheck(c, wrongEnvCo.company.id);
    expect(await done(wrongEnvCo.company.id)).toBe(true);
    expect(await blocked(wrongEnvCo.company.id)).toBe(false);
  });

  it("BOS-4861: the new-company auto-link uses the same login rule as the picker", async () => {
    const c = (ctx = await setup());
    const source = (await c.req("POST", "/api/funding-sources", { name: "OpenRouter", kind: "api_payg", provider: "openrouter" })).json() as { id: string };
    const [row] = await c.db.select().from(fundingSources).where(eq(fundingSources.id, source.id));
    const gateway = [{ secretId: "g", envName: "ANTHROPIC_BASE_URL" }, { secretId: "g", envName: "ANTHROPIC_AUTH_TOKEN" }];
    const apiKey = [{ secretId: "k", envName: "OPENROUTER_API_KEY" }];
    expect(singleSourceLink([row!], gateway, "claude")).toBe(source.id);
    expect(singleSourceLink([row!], gateway, "opencode")).toBeNull();
    expect(singleSourceLink([row!], apiKey, "claude")).toBeNull();
    expect(singleSourceLink([row!], apiKey, "opencode")).toBe(source.id);
    // A brand-new company has no grants yet, so the fallback agrees with the picker for an OpenRouter key.
    const claudeCo = (await c.req("POST", "/api/companies", { name: "Auto Link Claude Co" })).json() as { ceo: { fundingSourceId: string | null } };
    expect(claudeCo.ceo.fundingSourceId).toBeNull();
    const openCodeCo = (await c.req("POST", "/api/companies", { name: "Auto Link OpenCode Co", ceo: { name: "CEO", agentKind: "opencode" } })).json() as { ceo: { fundingSourceId: string | null } };
    expect(openCodeCo.ceo.fundingSourceId).toBe(source.id);
    expect(harnessForProvider("openrouter", "claude", "api_payg")).toBe("opencode");
  });

  it("gives a company with no repo a list that can finish: no git token or checks, first task finished", async () => {
    const c = (ctx = await setup());
    const { company } = (await c.req("POST", "/api/companies", { name: "Docs Co" })).json() as { company: { id: string } };
    const list = async () => (await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Array<{ id: string; label: string; done: boolean }>;
    expect((await list()).map((i) => i.id)).toEqual(["company", "project", "runner", "credential", "funding", "ticket", "merged"]);
    expect((await list()).find((i) => i.id === "project")).toMatchObject({ label: "Choose what you work on", done: false });
    const project = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: "Research" })).json() as { id: string };
    expect((await list()).find((i) => i.id === "project")!.done).toBe(true);
    const t = (await c.req("POST", `/api/projects/${project.id}/tickets`, { title: "Summarise the market" })).json() as { id: string };
    expect((await list()).find((i) => i.id === "merged")).toMatchObject({ label: "First task finished", done: false });
    // A finished task counts, merged or not; a cancelled one doesn't.
    await c.db.update(tickets).set({ systemState: "done", outcome: "cancelled" }).where(eq(tickets.id, t.id));
    expect((await list()).find((i) => i.id === "merged")!.done).toBe(false);
    await c.db.update(tickets).set({ systemState: "done", outcome: "completed" }).where(eq(tickets.id, t.id));
    expect((await list()).find((i) => i.id === "merged")!.done).toBe(true);
    // A repo brings the code items back.
    await c.req("PATCH", `/api/projects/${project.id}`, { repoUrl: `${GITEA}/leon/site.git` });
    expect((await list()).map((i) => i.id)).toContain("git");
  });

  it("names what keeps agents from starting, and clears it as each must-have is set (BOS-2814)", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = (await c.req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const read = async () => (await c.req("GET", `/api/companies/${company.id}/start-block`)).json() as { items: Array<{ id: string; label: string; reason: string }>; noFunding: string[] };
    const first = await read();
    expect(first.items.map((i) => i.id)).toEqual(["claude", "funding", "runner"]);
    expect(first.items.find((i) => i.id === "claude")!.label).toBe("an account to run on");
    expect(first.items.find((i) => i.id === "funding")!.reason).toBe("the CEO has no account to run on yet");
    expect(first.items.find((i) => i.id === "runner")!.reason).toBe("the runner isn't connected");
    expect(first.noFunding).toContain(ceo.id);
    const { secret } = (await c.req("POST", "/api/secrets", { name: "Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json();
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const source = (await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    await c.req("PATCH", `/api/agents/${ceo.id}`, { fundingSourceId: source.id });
    const after = await read();
    // Only the runner is left (the account was added first), and the CEO is paid for.
    expect(after.items.map((i) => i.id)).toEqual(["runner"]);
    expect(after.noFunding).not.toContain(ceo.id);
    expect((await c.req("GET", "/api/companies/00000000-0000-4000-8000-000000000000/start-block")).statusCode).toBe(404);
  });

  it("clears the start block in either order, and says nothing once the runner reports connected (BOS-2814)", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = (await c.req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const read = async () => (await c.req("GET", `/api/companies/${company.id}/start-block`)).json() as { items: Array<{ id: string }>; noFunding: string[] };
    // Runner first: register it and have its socket open, then the account arrives last.
    const reg = (await c.req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
    const [row] = await c.db.select().from(runnersTable).where(eq(runnersTable.id, reg.runnerId));
    await c.runners.touch(row!, null);
    c.runners.connect(reg.runnerId, () => true);
    expect((await read()).items.map((i) => i.id)).toEqual(["claude", "funding"]);
    const { secret } = (await c.req("POST", "/api/secrets", { name: "Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json();
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const source = (await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    await c.req("PATCH", `/api/agents/${ceo.id}`, { fundingSourceId: source.id });
    const done = await read();
    expect(done.items).toEqual([]);
    // Connecting the Claude plan also pays the paused Wiki Maintainer on its Default model (BOS-3586), so no agent is
    // left without an account.
    expect(done.noFunding).toEqual([]);
  });

  it("says when the token can't push", async () => {
    const c = (ctx = await setup(false));
    const { company } = (await c.req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
    const project = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
    await c.req("PATCH", `/api/projects/${project.id}`, { repoUrl: `${GITEA}/leon/site.git` });
    const { secret } = (await c.req("POST", "/api/secrets", { name: "Gitea", kind: "generic", value: "gitea-token" })).json();
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
    expect((await c.req("POST", `/api/projects/${project.id}/check-git-token`)).json()).toMatchObject({ ok: true, canPush: false, status: "read_only" });
  });

  it("BOS-5087: a Claude plan token ticks the connect step only after the real test passes", async () => {
    const c = (ctx = await setup());
    const { company, ceo } = (await c.req("POST", "/api/companies", { name: "Plan Co" })).json() as { company: { id: string }; ceo: { id: string } };
    type Item = { id: string; done: boolean; test?: { status: string; message: string } };
    const item = async () => ((await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Item[]).find((i) => i.id === "credential")!;
    const { secret } = (await c.req("POST", "/api/secrets", { name: "Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const source = (await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic", secretId: secret.id })).json() as { id: string };
    await c.req("PATCH", `/api/agents/${ceo.id}`, { fundingSourceId: source.id });
    // Saved, not yet tested: old code ticked it; now it waits for a pass.
    expect(await item()).toMatchObject({ done: false });
    expect((await item()).test).toBeUndefined();

    // Runner not connected: not tested yet, never a bad token or a pass.
    const reg = (await c.req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
    expect((await c.req("POST", `/api/companies/${company.id}/check-claude`)).json()).toMatchObject({ ok: false, status: "not_tested", message: expect.stringContaining("isn't connected") });
    expect(await item()).toMatchObject({ done: false, test: { status: "not_tested" } });

    let reply: Record<string, unknown> = { ok: false, status: "refused", message: "Claude refused the token: HTTP 401" };
    c.runners.connect(reg.runnerId, (cmd) => {
      if (cmd.type === "credential.check") queueMicrotask(() => c.runners.resolveReply({ requestId: cmd.requestId, ok: true, data: reply }));
      return true;
    });
    // A refused token leaves the step unticked and records why.
    expect((await c.req("POST", `/api/companies/${company.id}/check-claude`)).json()).toMatchObject({ ok: false, status: "refused" });
    expect(await item()).toMatchObject({ done: false, test: { status: "refused", message: "Claude refused the token: HTTP 401" } });

    // Try again with a good token: the pass ticks the step.
    reply = { ok: true, status: "passed", message: "Claude Code answered using the setup-token." };
    expect((await c.req("POST", `/api/companies/${company.id}/check-claude`)).json()).toMatchObject({ ok: true, status: "passed" });
    expect(await item()).toMatchObject({ done: true, test: { status: "passed" } });
  });

  it("BOS-5087: a git token ticks only after a pass; refused, read-only and not tested stay unticked", async () => {
    const c = (ctx = await setup());
    await c.req("PUT", "/api/setup-progress", { work: "code" });
    const make = async (name: string, token: string) => {
      const { company } = (await c.req("POST", "/api/companies", { name })).json() as { company: { id: string } };
      const project = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
      await c.req("PATCH", `/api/projects/${project.id}`, { repoUrl: `${GITEA}/leon/site.git` });
      const { secret } = (await c.req("POST", "/api/secrets", { name: `${name} git`, kind: "generic", value: token })).json() as { secret: { id: string } };
      await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
      type Item = { id: string; done: boolean; tests?: Record<string, { status: string; message: string }> };
      const item = async () => ((await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Item[]).find((i) => i.id === "git")!;
      return { company, project, item };
    };

    // Good token: saved, untested, then ticks on a pass.
    const good = await make("Good Git Co", "gitea-token");
    expect(await good.item()).toMatchObject({ done: false });
    expect((await c.req("POST", `/api/projects/${good.project.id}/check-git-token`)).json()).toEqual({ ok: true, canPush: true, status: "passed", host: "gitea", repo: "leon/site", message: "The token works: Boss Man can read leon/site and save to it." });
    expect(await good.item()).toMatchObject({ done: true, tests: { [good.project.id]: { status: "passed" } } });

    // Wrong token: the host refuses it, the step stays unticked and records refused.
    const bad = await make("Bad Git Co", "wrong-token");
    expect((await c.req("POST", `/api/projects/${bad.project.id}/check-git-token`)).json()).toMatchObject({ ok: false, canPush: false, status: "refused" });
    expect(await bad.item()).toMatchObject({ done: false, tests: { [bad.project.id]: { status: "refused" } } });

    // Read-only token: a real test that fails its job, not a pass.
    await c.app.close();
    await c.close();
    ctx = undefined;
    const ro = (ctx = await setup(false));
    await ro.req("PUT", "/api/setup-progress", { work: "code" });
    const { company: roCompany } = (await ro.req("POST", "/api/companies", { name: "RO Git Co" })).json() as { company: { id: string } };
    const roProject = (await ro.req("POST", `/api/companies/${roCompany.id}/projects`, { name: "Site" })).json() as { id: string };
    await ro.req("PATCH", `/api/projects/${roProject.id}`, { repoUrl: `${GITEA}/leon/site.git` });
    const { secret: roSecret } = (await ro.req("POST", "/api/secrets", { name: "RO git", kind: "generic", value: "gitea-token" })).json() as { secret: { id: string } };
    await ro.req("POST", `/api/secrets/${roSecret.id}/grants`, { companyId: roCompany.id, envName: "GIT_TOKEN" });
    expect((await ro.req("POST", `/api/projects/${roProject.id}/check-git-token`)).json()).toMatchObject({ ok: true, canPush: false, status: "read_only", message: "This token can read leon/site but not save to it, so agents couldn't deliver work. Make a new token with the steps under \"How do I get a token?\" above, using a Gitea account that can save to this repo." });
    type Item = { id: string; done: boolean; tests?: Record<string, { status: string; message: string }> };
    const roItem = ((await ro.req("GET", `/api/companies/${roCompany.id}/setup-checklist`)).json() as Item[]).find((i) => i.id === "git")!;
    expect(roItem).toMatchObject({ done: false, tests: { [roProject.id]: { status: "read_only" } } });

    // Soo's second reading: the repo answer can say the person may push while the token may only read. The push probe decides.
    const tokenBasic = `Basic ${Buffer.from("gitea-token:").toString("base64")}`;
    const limitedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("authorization");
      if (url === `${GITEA}/api/v1/version`) return new Response(JSON.stringify({ version: "28.0.0" }), { status: 200 });
      if (url === `${GITEA}/api/v1/repos/leon/site`) return new Response(JSON.stringify({ full_name: "leon/site", permissions: { admin: true, push: true, pull: true } }), { status: 200 });
      if (url === `${GITEA}/leon/site.git/info/refs?service=git-receive-pack`) return new Response("no", { status: auth === tokenBasic ? 403 : 401 });
      return new Response("{}", { status: 404 });
    }) as typeof globalThis.fetch;
    await ro.app.close();
    await ro.close();
    ctx = undefined;
    const limited = (ctx = await setup(true, limitedFetch));
    await limited.req("PUT", "/api/setup-progress", { work: "code" });
    const { company: limitedCompany } = (await limited.req("POST", "/api/companies", { name: "Limited Git Co" })).json() as { company: { id: string } };
    const limitedProject = (await limited.req("POST", `/api/companies/${limitedCompany.id}/projects`, { name: "Site" })).json() as { id: string };
    await limited.req("PATCH", `/api/projects/${limitedProject.id}`, { repoUrl: `${GITEA}/leon/site.git` });
    const { secret: limitedSecret } = (await limited.req("POST", "/api/secrets", { name: "Limited git", kind: "generic", value: "gitea-token" })).json() as { secret: { id: string } };
    await limited.req("POST", `/api/secrets/${limitedSecret.id}/grants`, { companyId: limitedCompany.id, envName: "GIT_TOKEN" });
    expect((await limited.req("POST", `/api/projects/${limitedProject.id}/check-git-token`)).json()).toMatchObject({ ok: true, canPush: false, status: "read_only", reason: "read_only" });
    expect(((await limited.req("GET", `/api/companies/${limitedCompany.id}/setup-checklist`)).json() as Item[]).find((i) => i.id === "git")).toMatchObject({ done: false, tests: { [limitedProject.id]: { status: "read_only" } } });
  });

  it("BOS-5087: a git host that can't be reached is not tested yet, and a company with no repo leaves git skippable", async () => {
    const unreachable = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === `${GITEA}/api/v1/version`) return new Response(JSON.stringify({ version: "28.0.0" }), { status: 200 });
      throw new Error("getaddrinfo ENOTFOUND");
    }) as typeof globalThis.fetch;
    const c = (ctx = await setup(true, unreachable));
    await c.req("PUT", "/api/setup-progress", { work: "code" });
    const { company } = (await c.req("POST", "/api/companies", { name: "Offline Git Co" })).json() as { company: { id: string } };
    const project = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
    await c.req("PATCH", `/api/projects/${project.id}`, { repoUrl: `${GITEA}/leon/site.git` });
    const { secret } = (await c.req("POST", "/api/secrets", { name: "Offline git", kind: "generic", value: "gitea-token" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
    expect((await c.req("POST", `/api/projects/${project.id}/check-git-token`)).json()).toMatchObject({ ok: false, canPush: false, status: "not_tested", reason: "unreachable", host: "gitea", repo: "leon/site", detail: "getaddrinfo ENOTFOUND", message: "Not tested yet. Boss Man couldn't reach Gitea. Check the repo address and your internet connection, then test it again." });
    type Item = { id: string; done: boolean; tests?: Record<string, { status: string }> };
    const item = async () => ((await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Item[]).find((i) => i.id === "git")!;
    expect(await item()).toMatchObject({ done: false, tests: { [project.id]: { status: "not_tested" } } });

    // No repo yet: the git item stays unticked (the wizard keeps Skip this step), never ticked by an untestable token.
    const noRepo = (await c.req("POST", "/api/companies", { name: "No Repo Co" })).json() as { company: { id: string } };
    await c.req("POST", `/api/companies/${noRepo.company.id}/projects`, { name: "Notes" });
    const { secret: gitSecret } = (await c.req("POST", "/api/secrets", { name: "No repo git", kind: "generic", value: "gitea-token" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${gitSecret.id}/grants`, { companyId: noRepo.company.id, envName: "GIT_TOKEN" });
    const noRepoItem = ((await c.req("GET", `/api/companies/${noRepo.company.id}/setup-checklist`)).json() as Item[]).find((i) => i.id === "git")!;
    expect(noRepoItem).toMatchObject({ done: false });
  });

  it("BOS-5087: a company already set up before this change keeps its ticked token steps without a new test", async () => {
    const c = (ctx = await setup());
    await c.req("PUT", "/api/setup-progress", { work: "code" });
    const { company, ceo } = (await c.req("POST", "/api/companies", { name: "Old Setup Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const project = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
    await c.req("PATCH", `/api/projects/${project.id}`, { repoUrl: `${GITEA}/leon/site.git` });
    const { secret: claude } = (await c.req("POST", "/api/secrets", { name: "Old Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${claude.id}/grants`, { companyId: company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const { secret: git } = (await c.req("POST", "/api/secrets", { name: "Old git", kind: "generic", value: "gitea-token" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${git.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
    const source = (await c.req("POST", "/api/funding-sources", { name: "Old Claude Max", kind: "subscription", provider: "anthropic", secretId: claude.id })).json() as { id: string };
    await c.req("PATCH", `/api/agents/${ceo.id}`, { fundingSourceId: source.id });
    // Before this change a company had no token-check record: the first checklist read after the update snapshots
    // what it had already ticked and keeps it.
    await c.db.delete(settings).where(eq(settings.key, `setup-token-checks:${company.id}`));
    const checklist = (await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Array<{ id: string; done: boolean; test?: unknown; tests?: unknown }>;
    expect(checklist.find((i) => i.id === "credential")).toMatchObject({ done: true });
    expect(checklist.find((i) => i.id === "credential")!.test).toBeUndefined();
    expect(checklist.find((i) => i.id === "git")).toMatchObject({ done: true });
    expect(checklist.find((i) => i.id === "git")!.tests).toBeUndefined();

    // Replacing either token later makes it a new token, so its old tick (and grandfather) no longer counts.
    await c.req("PUT", `/api/secrets/${claude.id}/value`, { value: "sk-ant-oat01-example-token-2" });
    await c.req("PUT", `/api/secrets/${git.id}/value`, { value: "gitea-token-2" });
    const rotated = (await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>;
    expect(rotated.find((i) => i.id === "credential")).toMatchObject({ done: false, label: "Test your Claude setup token" });
    expect(rotated.find((i) => i.id === "git")).toMatchObject({ done: false, label: "Test your git token" });
  });

  it("BOS-5087 review: passing results from several repos tested at once are all kept", async () => {
    const tokenBasic = `Basic ${Buffer.from("gitea-token:").toString("base64")}`;
    const repos = ["one", "two", "three"];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("authorization");
      if (url === `${GITEA}/api/v1/version`) return new Response(JSON.stringify({ version: "28.0.0" }), { status: 200 });
      const repo = /^(.+)\/api\/v1\/repos\/leon\/(one|two|three)$/.exec(url);
      if (repo && repo[1] === GITEA) return new Response(JSON.stringify({ full_name: `leon/${repo[2]}`, permissions: { push: true, pull: true } }), { status: 200 });
      const push = /^(.+)\/(one|two|three)\.git\/info\/refs\?service=git-receive-pack$/.exec(url);
      if (push && push[1] === `${GITEA}/leon`) return new Response("ok", { status: auth === tokenBasic ? 200 : 403 });
      return new Response("{}", { status: 404 });
    }) as typeof globalThis.fetch;
    const c = (ctx = await setup(true, fetchImpl));
    await c.req("PUT", "/api/setup-progress", { work: "code" });
    const { company } = (await c.req("POST", "/api/companies", { name: "Many Repos Co" })).json() as { company: { id: string } };
    const ids: string[] = [];
    for (const name of repos) {
      const project = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: `Site ${name}` })).json() as { id: string };
      await c.req("PATCH", `/api/projects/${project.id}`, { repoUrl: `${GITEA}/leon/${name}.git` });
      ids.push(project.id);
    }
    const { secret } = (await c.req("POST", "/api/secrets", { name: "Many git", kind: "generic", value: "gitea-token" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
    const results = await Promise.all(ids.map((id) => c.req("POST", `/api/projects/${id}/check-git-token`)));
    expect(results.map((r) => r.json().status)).toEqual(["passed", "passed", "passed"]);
    type Item = { id: string; done: boolean; tests?: Record<string, { status: string }> };
    const item = ((await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Item[]).find((i) => i.id === "git")!;
    expect(item.done).toBe(true);
    expect(Object.keys(item.tests ?? {}).sort()).toEqual([...ids].sort());
  });

  it("BOS-5087 review: a not tested result does not undo an earlier pass for the same token", async () => {
    let offline = false;
    const tokenBasic = `Basic ${Buffer.from("gitea-token:").toString("base64")}`;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (offline) throw new Error("getaddrinfo ENOTFOUND");
      const url = String(input);
      const auth = new Headers(init?.headers).get("authorization");
      if (url === `${GITEA}/api/v1/version`) return new Response(JSON.stringify({ version: "28.0.0" }), { status: 200 });
      if (url === `${GITEA}/api/v1/repos/leon/site`) return new Response(JSON.stringify({ full_name: "leon/site", permissions: { push: true, pull: true } }), { status: 200 });
      if (url === `${GITEA}/leon/site.git/info/refs?service=git-receive-pack`) return new Response("ok", { status: auth === tokenBasic ? 200 : 403 });
      return new Response("{}", { status: 404 });
    }) as typeof globalThis.fetch;
    const c = (ctx = await setup(true, fetchImpl));
    await c.req("PUT", "/api/setup-progress", { work: "code" });
    const { company } = (await c.req("POST", "/api/companies", { name: "Keep Pass Git Co" })).json() as { company: { id: string } };
    const project = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
    await c.req("PATCH", `/api/projects/${project.id}`, { repoUrl: `${GITEA}/leon/site.git` });
    const { secret } = (await c.req("POST", "/api/secrets", { name: "Keep git", kind: "generic", value: "gitea-token" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
    expect((await c.req("POST", `/api/projects/${project.id}/check-git-token`)).json()).toMatchObject({ ok: true, status: "passed" });
    offline = true;
    expect((await c.req("POST", `/api/projects/${project.id}/check-git-token`)).json()).toMatchObject({ ok: false, status: "not_tested", reason: "unreachable" });
    type Item = { id: string; done: boolean; tests?: Record<string, { status: string }> };
    const item = ((await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Item[]).find((i) => i.id === "git")!;
    expect(item).toMatchObject({ done: true, tests: { [project.id]: { status: "passed" } } });
  });

  it("BOS-5087 review: a Claude not tested result does not undo an earlier pass for the same token", async () => {
    const c = (ctx = await setup(false));
    const { company, ceo } = (await c.req("POST", "/api/companies", { name: "Keep Pass Claude Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const { secret } = (await c.req("POST", "/api/secrets", { name: "Keep Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const source = (await c.req("POST", "/api/funding-sources", { name: "Keep Claude Max", kind: "subscription", provider: "anthropic", secretId: secret.id })).json() as { id: string };
    await c.req("PATCH", `/api/agents/${ceo.id}`, { fundingSourceId: source.id });
    const reg = (await c.req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
    const release = c.runners.connect(reg.runnerId, (cmd) => {
      if (cmd.type === "credential.check") queueMicrotask(() => c.runners.resolveReply({ requestId: cmd.requestId, ok: true, data: { ok: true, status: "passed", message: "Claude answered, so your token works." } }));
      return true;
    });
    expect((await c.req("POST", `/api/companies/${company.id}/check-claude`)).json()).toMatchObject({ ok: true, status: "passed" });
    release();
    expect((await c.req("POST", `/api/companies/${company.id}/check-claude`)).json()).toMatchObject({ ok: false, status: "not_tested", reason: "runner_offline" });
    type Item = { id: string; done: boolean; test?: { status: string } };
    const item = ((await c.req("GET", `/api/companies/${company.id}/setup-checklist`)).json() as Item[]).find((i) => i.id === "credential")!;
    expect(item).toMatchObject({ done: true, test: { status: "passed" } });
  });

  it("BOS-5087 review: the push test uses the configured API address, not the repo URL guess", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      seen.push(url);
      if (url === `${GITEA}/api/v1/version`) return new Response(JSON.stringify({ version: "28.0.0" }), { status: 200 });
      if (url === `${GITEA}/api/v1/repos/leon/site`) return new Response(JSON.stringify({ full_name: "leon/site", permissions: { push: true, pull: true } }), { status: 200 });
      if (url === `${GITEA}/leon/site.git/info/refs?service=git-receive-pack`) return new Response("ok", { status: 200 });
      if (url === "https://api.github.com/repos/leon/site") return new Response(JSON.stringify({ full_name: "leon/site", permissions: { push: true, pull: true }, default_branch: "main" }), { status: 200 });
      if (url === "https://github.com/leon/site.git/info/refs?service=git-receive-pack") return new Response("ok", { status: 200 });
      if (url === "https://api.github.com/repos/leon/site/actions/runs?per_page=1") return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as typeof globalThis.fetch;
    const c = (ctx = await setup(true, fetchImpl));
    await c.req("PUT", "/api/setup-progress", { work: "code" });
    const { company } = (await c.req("POST", "/api/companies", { name: "Address Co" })).json() as { company: { id: string } };
    const { secret } = (await c.req("POST", "/api/secrets", { name: "Address git", kind: "generic", value: "gitea-token" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
    const gitea = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: "LAN Site" })).json() as { id: string };
    await c.req("PATCH", `/api/projects/${gitea.id}`, { repoUrl: "git@192.168.1.50:leon/site.git", gitHost: "gitea", gitApiBase: `${GITEA}/api/v1` });
    expect((await c.req("POST", `/api/projects/${gitea.id}/check-git-token`)).json()).toMatchObject({ ok: true, status: "passed", host: "gitea", repo: "leon/site" });
    expect(seen).toContain(`${GITEA}/leon/site.git/info/refs?service=git-receive-pack`);
    expect(seen.some((u) => u.startsWith("https://192.168.1.50"))).toBe(false);

    const github = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: "WWW Site" })).json() as { id: string };
    await c.req("PATCH", `/api/projects/${github.id}`, { repoUrl: "https://www.github.com/leon/site.git", gitHost: "github", gitApiBase: "https://api.github.com" });
    expect((await c.req("POST", `/api/projects/${github.id}/check-git-token`)).json()).toMatchObject({ ok: true, status: "passed", host: "github" });
    expect(seen).toContain("https://github.com/leon/site.git/info/refs?service=git-receive-pack");
    expect(seen.some((u) => u.startsWith("https://www.github.com"))).toBe(false);
  });

  it("BOS-5087 security review: a git token with a line break is refused before the host is called, and never stored in the clear", async () => {
    let hostCalls = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      hostCalls++;
      const url = String(input);
      if (url === `${GITEA}/api/v1/version`) return new Response(JSON.stringify({ version: "28.0.0" }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as typeof globalThis.fetch;
    const c = (ctx = await setup(true, fetchImpl));
    const { company } = (await c.req("POST", "/api/companies", { name: "Bad Paste Co" })).json() as { company: { id: string } };
    const project = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
    await c.req("PATCH", `/api/projects/${project.id}`, { repoUrl: `${GITEA}/leon/site.git` });
    const { secret } = (await c.req("POST", "/api/secrets", { name: "Bad paste git", kind: "generic", value: "made-up\nFAKEVALUE" })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
    hostCalls = 0;
    const r = await c.req("POST", `/api/projects/${project.id}/check-git-token`);
    expect(r.json()).toMatchObject({ ok: false, status: "refused", reason: "unauthorized" });
    expect(hostCalls).toBe(0);
    expect(JSON.stringify(r.json())).not.toContain("FAKEVALUE");
    const rows = await c.db.select().from(settings);
    expect(rows.filter((x) => x.key.startsWith("setup-token-checks:")).some((x) => JSON.stringify(x.value).includes("FAKEVALUE"))).toBe(false);
  });

  it("BOS-5087 security review: a host error that quotes the token does not store or return it", async () => {
    const token = "made-up-token-FAKE9";
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === `${GITEA}/api/v1/version`) return new Response(JSON.stringify({ version: "28.0.0" }), { status: 200 });
      if (url === `${GITEA}/api/v1/repos/leon/site`) throw new Error(`request failed with ${token}`);
      return new Response("{}", { status: 404 });
    }) as typeof globalThis.fetch;
    const c = (ctx = await setup(true, fetchImpl));
    const { company } = (await c.req("POST", "/api/companies", { name: "Echo Co" })).json() as { company: { id: string } };
    const project = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
    await c.req("PATCH", `/api/projects/${project.id}`, { repoUrl: `${GITEA}/leon/site.git` });
    const { secret } = (await c.req("POST", "/api/secrets", { name: "Echo git", kind: "generic", value: token })).json() as { secret: { id: string } };
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
    const r = await c.req("POST", `/api/projects/${project.id}/check-git-token`);
    expect(r.json()).toMatchObject({ ok: false, status: "not_tested", reason: "unreachable" });
    expect(JSON.stringify(r.json())).not.toContain(token);
    expect(r.json().detail).toContain("[removed]");
    const rows = await c.db.select().from(settings);
    expect(rows.filter((x) => x.key.startsWith("setup-token-checks:")).some((x) => JSON.stringify(x.value).includes(token))).toBe(false);
  });

  it("BOS-3666: a company created through the wizard starts with the default run time limit, and the owner can clear it", async () => {
    const c = (ctx = await setup());
    const { company } = (await c.req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
    const read = async () => (await c.db.select({ v: companies.maxRunMinutes }).from(companies).where(eq(companies.id, company.id)))[0]!.v;
    // The shared default, picked from the runs history (see run-time-limit.ts); not "no limit" as before.
    expect(await read()).toBe(DEFAULT_MAX_RUN_MINUTES);
    // Editable on the step: the owner can set a different number.
    await c.req("PATCH", `/api/companies/${company.id}`, { maxRunMinutes: 120 });
    expect(await read()).toBe(120);
    // Or clear it, and clearing stays cleared.
    await c.req("PATCH", `/api/companies/${company.id}`, { maxRunMinutes: null });
    expect(await read()).toBeNull();
  });

  it("BOS-3666: a company that already exists keeps its run time limit when a new company is made", async () => {
    const c = (ctx = await setup());
    // An existing company: created before this default, so no limit. Insert it directly as a past row would be.
    const [old] = await c.db.insert(companies).values({ name: "Old Co", ticketPrefix: "OLD" }).returning();
    expect(old!.maxRunMinutes).toBeNull();
    // Making a new company through the wizard must not touch the old one.
    await c.req("POST", "/api/companies", { name: "New Co" });
    const [after] = await c.db.select({ v: companies.maxRunMinutes }).from(companies).where(eq(companies.id, old!.id));
    expect(after!.v).toBeNull();
  });
});
