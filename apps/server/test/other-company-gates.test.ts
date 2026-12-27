// BOS-3262: a code company outside Boss Man. Its move to review runs its own project's check (or none, and says so),
// and Boss Man's own review gates (render check, list guard, Surfaces line, New words line), GitHub pre-check and
// owner-card screen checks don't judge its repo. The home company (Boss Man Co, the oldest) keeps all of them.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RunnerCommand, WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, reviewRequests, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { NO_CHECK_COMMAND, projectCheckCommand } from "../src/services/check-request.js";
import { homeCompanyOnly } from "../src/services/ci-preflight.js";
import { otherProducts } from "../src/services/go-live-wait.js";
import { lintOwnerSteps, namesOtherProduct } from "../src/services/steps.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  ctx?.clients.forEach((c) => void c.close());
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

/** Files a Boss Man gate reads as an owner screen and a layout change: in another repo they are that repo's own app. */
const WEB_FILES = ["apps/web/src/pages/Users.tsx", "apps/web/src/styles.css"];

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const clients: Client[] = [];
  // What each company's runner answers: the branch's files, and whether the branch has scripts/check-quick.sh.
  const state = { files: [...WEB_FILES], hasScript: false };
  /** One company with a repo project, a connected runner, a developer and a reviewer. The first one made is the home company. */
  const company = async (name: string, project: string) => {
    const { company: co } = (await req("POST", "/api/companies", { name })).json() as { company: { id: string } };
    const p = (await req("POST", `/api/companies/${co.id}/projects`, { name: project })).json() as { id: string };
    await req("PATCH", `/api/projects/${p.id}`, { repoUrl: `https://github.com/example/${project.toLowerCase()}.git` });
    const reg = (await req("POST", `/api/companies/${co.id}/runner`)).json() as { runnerId: string };
    built.runners.connect(reg.runnerId, (c: RunnerCommand) => {
      const reply = (ok: boolean, data?: unknown, error?: string) => queueMicrotask(() => built.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok, ...(ok ? { data } : { error }) } as never));
      const diff: WorkspaceDiff = { baseCommit: "a".repeat(40), head: "b".repeat(40), tree: "t".repeat(40), commits: [{ sha: "b".repeat(40), subject: "Add it" }], files: state.files.map((path) => ({ path, added: 1, removed: 0 })), diff: "", truncated: false };
      if (c.type === "workspace.diff") reply(true, diff);
      // As the runner's readFile says it: a file the branch lacks is "There's no <path> on that ticket's branch."
      if (c.type === "workspace.file") (state.hasScript ? reply(true, { text: "#!/bin/sh\n", truncated: false, from: "branch" }) : reply(false, undefined, `There's no ${c.path} on that ticket's branch.`));
      if (c.type === "workspace.merge") reply(true, { status: "merged", commit: "c".repeat(40) });
      if (c.type === "workspace.migrations") reply(true, { needed: false, reason: "none" });
      return true;
    }, ["carried-check"]);
    const hire = async (n: string) => (await req("POST", `/api/companies/${co.id}/agents`, { name: n })).json() as { id: string };
    const worker = await hire("Engineer");
    const reviewer = await hire("Reviewer");
    const ticket = async () => (await db.insert(tickets).values({ companyId: co.id, projectId: p.id, title: `T ${randomUUID().slice(0, 6)}`, systemState: "in_progress", assigneeAgentId: worker.id, branch: "bossman/x" }).returning())[0]!;
    const mcp = async (agentId: string) => {
      const token = await issueRunToken(db, { companyId: co.id, agentId, runId: randomUUID() });
      const c = new Client({ name: "t", version: "0" });
      await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      clients.push(c);
      return c;
    };
    return { id: co.id, projectId: p.id, worker, reviewer, ticket, mcp };
  };
  const home = await company("Boss Man Co", "Development");
  const other = await company("Holiday Co", "HolidayHours");
  const read = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const jobs = async (ticketId: string) => db.select().from(checkJobs).where(eq(checkJobs.ticketId, ticketId));
  return { ...built, db, close, req, clients, state, home, other, read, jobs };
}

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;
const toReview = (c: Client, ticketId: string, summary = "Built it.") => c.callTool({ name: "set_ticket_state", arguments: { ticketId, state: "review", summary } });

describe("another company's move to review (BOS-3262)", () => {
  it("with no check set and no check script: goes to review, queues nothing, and says no quick check is set", async () => {
    const c = (ctx = await setup());
    c.state.files = ["src/index.ts"];
    const t = await c.other.ticket();
    const r = await toReview(await c.other.mcp(c.other.worker.id), t.id);
    expect(isError(r), textOf(r)).toBe(false);
    expect(textOf(r)).toContain(NO_CHECK_COMMAND);
    const after = await c.read(t.id);
    expect(after.systemState).toBe("review");
    expect(after.checkHoldAt).toBeNull();
    expect(after.stateNote).toContain(NO_CHECK_COMMAND);
    expect(await c.jobs(t.id)).toHaveLength(0);
  });

  it("with a check command set: that command runs as the quick check, and the ticket waits as Being checked", async () => {
    const c = (ctx = await setup());
    c.state.files = ["src/index.ts"];
    await c.db.update(projects).set({ verifyCommand: "npm ci && npm test" }).where(eq(projects.id, c.other.projectId));
    const t = await c.other.ticket();
    const r = await toReview(await c.other.mcp(c.other.worker.id), t.id);
    expect(isError(r), textOf(r)).toBe(false);
    const queued = await c.jobs(t.id);
    expect(queued.map((j) => [j.kind, j.command])).toEqual([["pre_review", "npm ci && npm test"]]);
    expect((await c.read(t.id)).checkHoldAt).not.toBeNull();
  });

  it("asks for no Surfaces line, render test, New words line or list-guard edits when its own app lives in apps/web/src", async () => {
    const c = (ctx = await setup());
    c.state.files = [...WEB_FILES];
    const t = await c.other.ticket();
    const r = await toReview(await c.other.mcp(c.other.worker.id), t.id);
    expect(isError(r), textOf(r)).toBe(false);
    expect(textOf(r)).not.toMatch(/surfaces|render test|New words|owner-controls/i);
    expect((await c.read(t.id)).systemState).toBe("review");
  });

  it("its reviewer approves a change to apps/web/src without a New words line", async () => {
    const c = (ctx = await setup());
    c.state.files = [...WEB_FILES];
    const t = await c.other.ticket();
    await c.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, t.id));
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: c.other.reviewer.id, round: 1, status: "pending" });
    await expect(c.review.submit(t.id, { verdict: "approved", summary: "Looks right.", reviewer: "Reviewer", reviewerAgentId: c.other.reviewer.id, background: true })).resolves.toBeTruthy();
  });
});

describe("Boss Man Co keeps its gates and its script (BOS-3262)", () => {
  it("the same apps/web/src move is still refused for its Surfaces line, render test and New words line", async () => {
    const c = (ctx = await setup());
    c.state.files = [...WEB_FILES];
    const t = await c.home.ticket();
    const r = await toReview(await c.home.mcp(c.home.worker.id), t.id);
    expect(isError(r)).toBe(true);
    expect(textOf(r)).toMatch(/surfaces/i);
    expect(textOf(r)).toMatch(/New words/);
    expect(textOf(r)).toMatch(/render/i);
    expect((await c.read(t.id)).systemState).toBe("in_progress");
  });

  it("its reviewer still needs a New words line on an owner-screen change", async () => {
    const c = (ctx = await setup());
    c.state.files = [...WEB_FILES];
    const t = await c.home.ticket();
    await c.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, t.id));
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: c.home.reviewer.id, round: 1, status: "pending" });
    await expect(c.review.submit(t.id, { verdict: "approved", summary: "Looks right.", reviewer: "Reviewer", reviewerAgentId: c.home.reviewer.id, background: true })).rejects.toThrow(/New words:/);
  });

  it("with scripts/check-quick.sh in the repo and no check set, the move queues that script", async () => {
    const c = (ctx = await setup());
    c.state.files = ["apps/server/src/a.ts"];
    c.state.hasScript = true;
    const t = await c.home.ticket();
    const r = await toReview(await c.home.mcp(c.home.worker.id), t.id);
    expect(isError(r), textOf(r)).toBe(false);
    expect((await c.jobs(t.id)).map((j) => j.command)).toEqual(["scripts/check-quick.sh"]);
  });
});

describe("projectCheckCommand (BOS-3262)", () => {
  it("takes the project's check first, then the repo's script for the scope, then none; an unanswered file read keeps the script", async () => {
    const { db, close } = await openPglite();
    try {
      const [co] = await db.insert(companies).values({ name: "Co" }).returning();
      const [p] = await db.insert(projects).values({ companyId: co!.id, name: "P" }).returning();
      const has = (yes: boolean) => async () => yes;
      expect(await projectCheckCommand(db, "quick", p!.id, has(true))).toBe("scripts/check-quick.sh");
      expect(await projectCheckCommand(db, "full", p!.id, has(true))).toBe("scripts/check-all.sh");
      expect(await projectCheckCommand(db, "quick", p!.id, has(false))).toBeNull();
      await db.update(projects).set({ verifyCommand: "make test" }).where(eq(projects.id, p!.id));
      expect(await projectCheckCommand(db, "quick", p!.id, has(false))).toBe("make test");
    } finally {
      await close();
    }
  });
});

describe("GitHub's CI before review (BOS-3262)", () => {
  it("is never even looked up for another company's project; the home company's still is", async () => {
    const c = (ctx = await setup());
    const asked: string[] = [];
    const context = homeCompanyOnly(c.db, async (t) => (asked.push(t.companyId), "ctx"));
    expect(await context({ id: randomUUID(), companyId: c.other.id, projectId: c.other.projectId })).toBeNull();
    expect(await context({ id: randomUUID(), companyId: c.home.id, projectId: c.home.projectId })).toBe("ctx");
    expect(asked).toEqual([c.home.id]);
  });
});

describe("owner cards about another product (BOS-3262)", () => {
  const ABOUT_OTHER = "In HolidayHours, open Settings → Users and press Add user.";
  const OURS = "Open Settings → Users and press Add user.";
  const r78 = (steps: string[], products?: string[]) => lintOwnerSteps(steps, products ? { products } : {}).refuse.filter((f) => f.rule === "R8" || f.rule === "R7");

  it("accepts another product's Settings → Users path when the step names that product", () => {
    expect(r78([ABOUT_OTHER])).not.toHaveLength(0); // what Boss Man Co's check says: no Users page in Boss Man
    expect(r78([ABOUT_OTHER], ["Holiday Co", "HolidayHours"])).toEqual([]);
  });

  it("still refuses the same path when the step names no product, or names Boss Man too", () => {
    expect(r78([OURS], ["Holiday Co", "HolidayHours"])).not.toHaveLength(0);
    expect(r78(["In HolidayHours and in Boss Man, open Settings → Users and press Add user."], ["HolidayHours"])).not.toHaveLength(0);
  });

  it("matches a product name as a whole word, and ignores names under 3 characters", () => {
    expect(namesOtherProduct("Open the holidayhours admin", ["HolidayHours"])).toBe(true);
    expect(namesOtherProduct("Open HolidayHoursX", ["HolidayHours"])).toBe(false);
    expect(namesOtherProduct("Open AB settings", ["AB"])).toBe(false);
  });

  it("gives another company its own names and the home company none", async () => {
    const c = (ctx = await setup());
    expect(await otherProducts(c.db, c.home.id)).toEqual([]);
    expect((await otherProducts(c.db, c.other.id)).sort()).toEqual(["Holiday Co", "HolidayHours"]);
  });

  it("raise_decision in another company takes the card; the same steps naming no product are refused", async () => {
    const c = (ctx = await setup());
    const ceo = (await c.db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, c.other.id))).find(Boolean)!;
    const client = await c.other.mcp(ceo.id);
    const raise = (step: string) => client.callTool({ name: "raise_decision", arguments: { question: "Add the new guide as a user in HolidayHours?", options: ["Done", "Not now"], recommended: "Done", recommendedWhy: "the new guide needs an account to sign in to HolidayHours", triedFirst: "Agents have no HolidayHours admin login, so only the owner can add a user there.", ownerMustDo: true, steps: [step, "In HolidayHours, open Settings → Users and check the list shows guide@example.com."], why: "The new guide can sign in to HolidayHours.", minutes: 2 } });
    const ok = await raise("In HolidayHours, open Settings → Users and press Add user, then set Email to `guide@example.com`.");
    expect(isError(ok), textOf(ok)).toBe(false);
    const refused = await raise("Open Settings → Users and press Add user, then set Email to `guide@example.com`.");
    expect(isError(refused)).toBe(true);
    expect(textOf(refused)).toContain(`there is no "Users" under Settings`);
  });
});
