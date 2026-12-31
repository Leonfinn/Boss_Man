// BOS-3681: BOS-3415's shape: a ticket whose recorded merge (e5b9111) is live, while later commits on its branch
// (head 8997d7dea) are not merged. It is only partly live, so its after-go-live owner steps are not clear: the
// raise_decision hold refuses an after-merge criterion card and marks any other card as not live yet; the go-live release
// pass and markLive keep the wait ("later") instead of waking the assignee. Through the real MCP tools, with the
// branch state from a stand-in runner.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { WorkspaceBranchState } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { companies, decisions, projects, settings, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";

const MERGE = "e5b9111".padEnd(40, "0");
const HEAD = "8997d7dea".padEnd(40, "0");
const LATER: WorkspaceBranchState = { head: HEAD, inDefaultBranch: false, commits: [{ sha: HEAD, subject: "Later work" }] };
const MERGED: WorkspaceBranchState = { head: HEAD, inDefaultBranch: true, commits: [] };
const CRITERION = "The panel shows the host on the real server";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.ceoClient?.close();
  await ctx?.client.close();
  await ctx?.built.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup(opts: { own?: boolean } = {}) {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  // A company that puts its own work live needs an older home company beside it (BOS-1345: home is the oldest).
  if (opts.own) await db.insert(companies).values({ name: "Home before", createdAt: new Date("1980-01-01T00:00:00Z") });
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Site" })).json() as { id: string };
  await db.update(projects).set({ repoUrl: "https://example.com/leon/site.git", defaultBranch: "main" }).where(eq(projects.id, project.id));
  const reg = (await req("POST", `/api/companies/${co.company.id}/runner`)).json() as { runnerId: string };
  const state = { branch: LATER as WorkspaceBranchState };
  const connectRunner = (features = ["branch-state"]) =>
    built.runners.connect(
      reg.runnerId,
      (c) => {
        if (c.type === "workspace.branchState") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: state.branch }));
        return true;
      },
      features,
    );
  const disconnect = connectRunner();
  await db.insert(settings).values({ key: `live_release:${co.company.id}`, value: { old: MERGE, new: MERGE } });
  const clientFor = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: co.company.id, agentId, runId: randomUUID() });
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return client;
  };
  const ticket = async (o: { goLiveWait?: string | null } = {}) => {
    const [t] = await db
      .insert(tickets)
      .values({
        companyId: co.company.id,
        projectId: project.id,
        title: "Partly live change",
        systemState: "watching",
        branch: "bossman/partly-live",
        mergeCommit: MERGE,
        touchesRunner: false,
        acceptanceCriteria: [{ text: CRITERION, after: "merge" }],
        goLiveWait: o.goLiveWait ?? null,
        assigneeAgentId: dev.id,
      })
      .returning();
    return t!;
  };
  const client = await clientFor(dev.id);
  const ceoClient = opts.own ? await clientFor(co.ceo.id) : null;
  const afterMergeWakes = async (ticketId: string) => (await db.select().from(wakes)).filter((w) => w.ticketId === ticketId && w.reason === "after merge");
  const cardsFor = async (ticketId: string) => (await db.select().from(decisions)).filter((d) => (d.context as { ticketId?: string } | null)?.ticketId === ticketId);
  return { built, db, close, state, req, companyId: co.company.id, projectId: project.id, devId: dev.id, client, ceoClient, runnerId: reg.runnerId, connectRunner, disconnect, ticket, afterMergeWakes, cardsFor };
}

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const ask = (c: Client, args: Record<string, unknown>) =>
  c.callTool({ name: "raise_decision", arguments: { options: ["Yes", "No"], recommended: "Yes", recommendedWhy: "Yes settles the after-go-live question using the available evidence.", triedFirst: "Looked at the page myself; only the owner can see their server.", ...args } });

describe("partly live: after-go-live owner steps are not clear (BOS-3681)", () => {
  it("holds an after-merge criterion card and marks another card not live while later commits are unmerged, and lets both go through once the branch is merged", async () => {
    const x = (ctx = await setup());
    const t1 = await x.ticket();
    const t2 = await x.ticket();
    const t3 = await x.ticket();
    const t4 = await x.ticket();
    const criterionArgs = { question: "Does the panel show the host?", blocksTicketId: t1.id, criterion: 1, optionVerdicts: { Yes: "pass", No: "fail" } };

    // Later commits are unmerged: a card that settles the after-merge criterion is refused.
    const held = textOf(await ask(x.client, criterionArgs));
    expect(held).toContain("isn't live yet");
    expect(held).toContain("later commits to be merged");
    expect(held).toContain("don't raise this card before then");
    expect(await x.cardsFor(t1.id)).toHaveLength(0);

    // Any other card on the partly-live ticket is posted, carrying the server-written "not live yet" line.
    const posted = textOf(await ask(x.client, { question: "Is the new thing live now?", blocksTicketId: t2.id, ownerMustDo: false }));
    expect(posted).toMatch(/Decision [0-9a-f-]{36}/);
    const [d2] = await x.cardsFor(t2.id);
    expect(d2!.question).toContain("This ticket's code isn't live yet");
    expect(d2!.question).toContain("later commits to be merged");

    // The branch is merged into the default branch: both cards go through with no "isn't live yet".
    x.state.branch = MERGED;
    const criterionOut = textOf(await ask(x.client, { ...criterionArgs, question: "Does it show?", blocksTicketId: t3.id }));
    expect(criterionOut).toMatch(/Decision [0-9a-f-]{36}/);
    const [d3] = await x.cardsFor(t3.id);
    expect(d3!.question).not.toContain("isn't live yet");

    const postedOut = textOf(await ask(x.client, { question: "Is it live now?", blocksTicketId: t4.id, ownerMustDo: false }));
    expect(postedOut).toMatch(/Decision [0-9a-f-]{36}/);
    const [d4] = await x.cardsFor(t4.id);
    expect(d4!.question).not.toContain("isn't live yet");
  });

  it("releaseGoLiveWaiters keeps the wait as 'later' while later commits are unmerged, then wakes once when the branch is merged", async () => {
    const x = (ctx = await setup());
    const t = await x.ticket({ goLiveWait: "server" });
    // The recorded merge runs on the server, but the branch has later unmerged commits: stay waiting.
    expect(await x.built.review.releaseGoLiveWaiters(x.companyId)).toBe(0);
    expect((await x.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.goLiveWait).toBe("later");
    expect(await x.afterMergeWakes(t.id)).toEqual([]);

    // The branch head is now inside main: the wait ends and the assignee is woken once.
    x.state.branch = MERGED;
    expect(await x.built.review.releaseGoLiveWaiters(x.companyId)).toBe(1);
    expect((await x.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.goLiveWait).toBeNull();
    const notes = await x.afterMergeWakes(t.id);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.note).toContain(CRITERION);
    expect(await x.built.review.releaseGoLiveWaiters(x.companyId)).toBe(0);
    expect(await x.afterMergeWakes(t.id)).toHaveLength(1);
  });

  it("releaseGoLiveWaiters keeps the wait when the runner can't be asked, then wakes the assignee once when it is back and the branch is merged", async () => {
    const x = (ctx = await setup());
    const t = await x.ticket({ goLiveWait: "server" });
    // Runner away: the branch can't be asked, so keep the wait instead of releasing the ticket as fully live.
    x.disconnect();
    expect(await x.built.review.releaseGoLiveWaiters(x.companyId)).toBe(0);
    expect((await x.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.goLiveWait).toBe("server");
    expect(await x.afterMergeWakes(t.id)).toEqual([]);

    // A stored "later" wait is kept too while the runner is away.
    await x.db.update(tickets).set({ goLiveWait: "later" }).where(eq(tickets.id, t.id));
    expect(await x.built.review.releaseGoLiveWaiters(x.companyId)).toBe(0);
    expect((await x.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.goLiveWait).toBe("later");
    expect(await x.afterMergeWakes(t.id)).toEqual([]);

    // Runner back with the branch merged: the next pass releases the wait and wakes the assignee once.
    x.state.branch = MERGED;
    x.connectRunner();
    expect(await x.built.review.releaseGoLiveWaiters(x.companyId)).toBe(1);
    expect((await x.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.goLiveWait).toBeNull();
    const notes = await x.afterMergeWakes(t.id);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.note).toContain(CRITERION);
    expect(await x.built.review.releaseGoLiveWaiters(x.companyId)).toBe(0);
    expect(await x.afterMergeWakes(t.id)).toHaveLength(1);
  });

  it("releaseGoLiveWaiters releases as before when there is nothing to ask (a runner without branch-state)", async () => {
    const x = (ctx = await setup());
    const t = await x.ticket({ goLiveWait: "server" });
    x.disconnect();
    x.connectRunner([]);
    expect(await x.built.review.releaseGoLiveWaiters(x.companyId)).toBe(1);
    expect((await x.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.goLiveWait).toBeNull();
    expect(await x.afterMergeWakes(t.id)).toHaveLength(1);
  });

  it("markLive keeps the wait when the runner can't be asked, then a later pass wakes the assignee once the branch is merged", async () => {
    const x = (ctx = await setup({ own: true }));
    const t = await x.ticket({ goLiveWait: "own" });
    x.disconnect();
    const out = textOf(await x.ceoClient!.callTool({ name: "update_ticket", arguments: { ticketId: t.id, markLive: "deployed by their release script", reason: "Their release script put it live" } }));
    expect(out).toContain("couldn't be asked");
    expect(out).toContain("wait for go-live continues");
    const row = (await x.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!;
    expect(row.liveMarkedAt).not.toBeNull();
    expect(row.goLiveWait).toBe("own");
    expect(await x.afterMergeWakes(t.id)).toEqual([]);

    x.state.branch = MERGED;
    x.connectRunner();
    expect(await x.built.review.releaseGoLiveWaiters(x.companyId)).toBe(1);
    expect((await x.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.goLiveWait).toBeNull();
    expect(await x.afterMergeWakes(t.id)).toHaveLength(1);
  });

  it("markLive keeps the wait as 'later' and wakes nobody while later commits are unmerged; marking live again once merged wakes the assignee", async () => {
    const x = (ctx = await setup({ own: true }));
    const t = await x.ticket({ goLiveWait: "own" });
    const mark = async (evidence: string) => textOf(await x.ceoClient!.callTool({ name: "update_ticket", arguments: { ticketId: t.id, markLive: evidence, reason: "Their release script put it live" } }));

    const first = await mark("deployed by their release script");
    expect(first).toContain("only partly live");
    expect(first).toContain("not woken");
    const row = (await x.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!;
    expect(row.liveMarkedAt).not.toBeNull();
    expect(row.goLiveWait).toBe("later");
    expect(await x.afterMergeWakes(t.id)).toEqual([]);

    x.state.branch = MERGED;
    const second = await mark("deployed by their release script");
    expect(second).toContain("Marked live");
    expect(second).toContain("assignee was woken");
    expect((await x.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.goLiveWait).toBeNull();
    expect(await x.afterMergeWakes(t.id)).toHaveLength(1);
  });
});
