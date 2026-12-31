// BOS-503: a ticket owed the owner's sign-off always has exactly one open card, and nothing merges it without one.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { activity, agents, checkJobs, decisions, reviewHolds, reviewRequests, runners, runs, ticketDependencies, ticketReviews, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { setInfraRetryBase } from "../src/services/review.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

const DIFF = { baseCommit: "a".repeat(40), head: "b".repeat(40), commits: [{ sha: "b".repeat(40), subject: "Work" }], files: [{ path: "x", added: 1, removed: 0 }], diff: "diff --git a/x b/x", truncated: false };
const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";

async function setup(o: { covers?: { covers: boolean; reason: string; newCommits: number; handMerges: number } } = {}) {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const clients: Client[] = [];
  ctx = { close: async () => (await Promise.all(clients.map((c) => c.close())), await built.app.close(), await close()) };
  // BOS-3762: the owner rows without POST /api/setup's password hash (about 80 ms of CPU a test); no test here signs in.
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json();
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json();
  const [senior] = await db.insert(agents).values({ companyId: company.id, name: "Sam", role: "worker", agentKind: "claude", title: "Senior Developer", template: "senior-dev" }).returning();
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json();
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git" });
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json();
  await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  /** Errors the runner answers the next diff requests with, one each (BOS-1396); then it answers normally. */
  const diffErrors: string[] = [];
  built.runners.connect(reg.runnerId, (c) => {
    sent.push(c);
    const ok = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: true, data }));
    if (c.type === "workspace.diff") {
      const error = diffErrors.shift();
      if (error) queueMicrotask(() => built.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: false, error }));
      else ok(DIFF);
    }
    if (c.type === "workspace.verify") ok({ ok: true, exitCode: 0, timedOut: false, output: "ok", ms: 1 });
    if (c.type === "workspace.merge") ok({ status: "merged", commit: "c".repeat(40) });
    if (c.type === "workspace.carried") ok({ carried: [] });
    if (c.type === "workspace.migrations") ok({ needed: false, reason: "free" });
    if (c.type === "workspace.covers" && o.covers) ok(o.covers);
    return true;
  }, o.covers ? ["carried-check", "signoff-covers"] : ["carried-check"]);
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const mcp = async (agentId: string) => {
    const runId = randomUUID();
    await db.insert(runs).values({ id: runId, companyId: company.id, agentId });
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  /** A high-risk ticket in review whose one review passed hours ago: owed the owner's sign-off. */
  const approvedHighRisk = async () => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Fix the deployer", assigneeAgentId: worker.id, risk: "high" })).json() as { id: string };
    await db.update(tickets).set({ branch: `bossman/${t.id}`, systemState: "review", planApprovedAt: new Date() }).where(eq(tickets.id, t.id));
    await db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: senior!.id, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - 4 * 3_600_000) });
    return t;
  };
  const cards = (ticketId: string, status?: "open" | "answered" | "withdrawn") =>
    db.select().from(decisions).where(and(sql`${decisions.context}->>'type' = 'risk_review'`, sql`${decisions.context}->>'ticketId' = ${ticketId}`, ...(status ? [eq(decisions.status, status)] : [])));
  const merges = () => sent.filter((x) => x.type === "workspace.merge").length;
  /** The ticket as the board shows it. */
  const boardCard = async (ticketId: string) => {
    const found: Array<Record<string, unknown>> = [];
    const walk = (x: unknown) => {
      if (Array.isArray(x)) x.forEach(walk);
      else if (x && typeof x === "object") {
        if ((x as { id?: unknown }).id === ticketId && "waitingOnOwner" in x) found.push(x as Record<string, unknown>);
        Object.values(x).forEach(walk);
      }
    };
    walk((await req("GET", `/api/projects/${project.id}/board`)).json());
    return found[0]!;
  };
  /** An owner sign-off on the card, recorded for a commit (DR-013), as the Decisions answer writes it. */
  const signedOffCard = (ticketId: string, head: string) =>
    db.insert(decisions).values({ companyId: company.id, kind: "approval", question: "Merge it?", options: ["Approve and merge", "Send it back"], recommendedOption: "Approve and merge", tier: "owner", status: "answered", answer: "Approve and merge", answeredAt: new Date(Date.now() - 3_600_000), context: { type: "risk_review", ticketId, reviewer: "Sam", head, risk: "high", signedOff: { head, risk: "high", at: new Date(Date.now() - 3_600_000).toISOString(), by: "owner" } } });
  return { ...built, db, req, company, ceo, senior: senior!, worker, row, mcp, approvedHighRisk, cards, merges, boardCard, signedOffCard, diffErrors };
}

describe("what a sign-off card lists (BOS-1236)", () => {
  it("lists each reviewer's verdict (one still open), the last quick check and who built it", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    const ticket = await c.row(t.id);
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "adversarial", reviewerAgentId: c.ceo.id, round: 1, seq: 1, status: "pending" });
    const endedAt = new Date(Date.now() - 600_000);
    await c.db.insert(checkJobs).values({ companyId: c.company.id, projectId: ticket.projectId, ticketId: t.id, kind: "pre_review", scope: "quick", commit: "f".repeat(40), tree: "1".repeat(40), state: "failed", exitCode: 1, endedAt: new Date(endedAt.getTime() - 60_000) });
    await c.db.insert(checkJobs).values({ companyId: c.company.id, projectId: ticket.projectId, ticketId: t.id, kind: "pre_review", scope: "quick", commit: "e".repeat(40), tree: "2".repeat(40), state: "passed", exitCode: 0, endedAt });
    const [card] = await c.db.insert(decisions).values({ companyId: c.company.id, kind: "approval", question: "Merge?", options: ["Approve and merge", "Send it back"], recommendedOption: "Approve and merge", tier: "owner", status: "open", context: { type: "risk_review", ticketId: t.id, reviewer: "Sam", risk: "high", files: 3 } }).returning();
    const listed = ((await c.req("GET", "/api/decisions")).json() as Array<{ id: string; context: Record<string, unknown> }>).find((d) => d.id === card!.id)!;
    expect(listed.context).toMatchObject({
      type: "risk_review",
      risk: "high",
      builder: "Engineer",
      reviews: [{ name: "Sam", kind: "code", verdict: "passed" }, { name: "CEO", kind: "adversarial", verdict: "waiting" }],
      quickCheck: { result: "passed", sha: "e".repeat(40), at: endedAt.toISOString() },
      files: 3,
    });
  });
});

describe("the files count on a sign-off card (BOS-1236)", () => {
  it("is saved when the card is raised and listed back; a card raised without it lists null", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    const ticket = await c.row(t.id);
    const { raiseSignoffCard } = await import("../src/services/signoff.js");
    const id = await raiseSignoffCard(c.db, ticket, { reviewer: "Sam", reviewerAgentId: c.senior.id, head: "b".repeat(40), files: 7 });
    const filesOf = async () => ((await c.req("GET", "/api/decisions")).json() as Array<{ id: string; context: { files?: number | null } }>).find((d) => d.id === id)!.context.files;
    expect(await filesOf()).toBe(7);
    const whyOf = async (cardId: string) => (await c.db.select().from(decisions).where(eq(decisions.id, cardId)))[0]!.recommendedWhy;
    // BOS-3855: the Why line is built from this ticket's own reviews and last quick check.
    expect(await whyOf(id)).toBe("1 review passed (code), and the work is checked before it merges");
    await c.db.insert(checkJobs).values({ companyId: c.company.id, projectId: ticket.projectId, ticketId: t.id, kind: "pre_review", scope: "quick", commit: "b".repeat(40), tree: "3".repeat(40), state: "passed", exitCode: 0, endedAt: new Date() });
    const id2 = await raiseSignoffCard(c.db, ticket, { reviewer: "Sam", reviewerAgentId: c.senior.id, head: "b".repeat(40) });
    expect(await whyOf(id2)).toBe("1 review passed (code) and the quick check passed");
    const listed = ((await c.req("GET", "/api/decisions")).json() as Array<{ id: string; context: { files?: number | null } }>).find((d) => d.id === id2)!;
    expect(listed.context.files).toBeNull();
  });

  it("builds the Why line from the reviews and check it has: overruled, failed, none, waiting and a project with no repo (BOS-3855)", async () => {
    const { signoffWhy } = await import("../src/services/signoff.js");
    const at = new Date().toISOString();
    const reviews = [
      { name: "A", kind: "code", verdict: "passed" as const },
      { name: "B", kind: "security", verdict: "overruled" as const },
    ];
    expect(signoffWhy({ reviews, quickCheck: null })).toBe("1 review passed (code) and 1 was overruled (security), and the work is checked before it merges");
    expect(signoffWhy({ reviews: [], quickCheck: null })).toBe("the reviewer approved it, and the work is checked before it merges");
    expect(signoffWhy({ reviews, quickCheck: { result: "passed", sha: "a", at } })).toBe(
      "1 review passed (code) and 1 was overruled (security), and the quick check passed",
    );
    expect(signoffWhy({ reviews, quickCheck: { result: "failed", sha: "a", at } })).toBe(
      "1 review passed (code) and 1 was overruled (security). The last quick check failed, but the work is checked again before it merges",
    );
    expect(signoffWhy({ reviews: [{ name: "A", kind: "security", verdict: "overruled" }], quickCheck: { result: "passed", sha: "a", at } })).toBe(
      "1 review was overruled (security), and the quick check passed",
    );
    expect(
      signoffWhy({
        reviews: [
          { name: "A", kind: "code", verdict: "overruled" },
          { name: "B", kind: "security", verdict: "overruled" },
        ],
        quickCheck: { result: "passed", sha: "a", at },
      }),
    ).toBe("2 reviews were overruled (code, security), and the quick check passed");
    // The "No agent can review it" card: the owner's approval settles the reviews nobody took, and an open agent
    // review holds up the merge (BOS-3855).
    expect(signoffWhy({ reviews: [], quickCheck: null }, { noReviewer: true })).toBe("your approval is the only review it gets, and the work is checked before it merges");
    expect(signoffWhy({ reviews: [{ name: "A", kind: "security", verdict: "waiting", heldByOwner: true }], quickCheck: null }, { noReviewer: true })).toBe(
      "your approval is the only security review it gets, and the work is checked before it merges",
    );
    expect(
      signoffWhy(
        {
          reviews: [
            { name: "A", kind: "code", verdict: "passed" },
            { name: "B", kind: "security", verdict: "waiting", heldByOwner: true },
          ],
          quickCheck: { result: "passed", sha: "a", at },
        },
        { noReviewer: true },
      ),
    ).toBe("1 review passed (code). Your approval is the only security review it gets, and the quick check passed");
    expect(
      signoffWhy(
        {
          reviews: [
            { name: "A", kind: "code", verdict: "passed" },
            { name: "B", kind: "security", verdict: "waiting", heldByOwner: true },
            { name: "C", kind: "infra", verdict: "waiting", heldByOwner: false },
          ],
          quickCheck: { result: "passed", sha: "a", at },
        },
        { noReviewer: true },
      ),
    ).toBe("1 review passed (code). Your approval is the only security review it gets. The infra review isn't finished, so nothing merges yet");
    expect(
      signoffWhy(
        {
          reviews: [
            { name: "A", kind: "code", verdict: "passed" },
            { name: "B", kind: "security", verdict: "overruled" },
            { name: "C", kind: "infra", verdict: "waiting", heldByOwner: true },
          ],
          quickCheck: { result: "failed", sha: "a", at },
        },
        { noReviewer: true },
      ),
    ).toBe("your approval is the only infra review it gets. The last quick check failed, but the work is checked again before it merges");
    expect(signoffWhy({ reviews: [{ name: "A", kind: "code", verdict: "passed" }], quickCheck: null }, { noRepo: true })).toBe("1 review passed (code)");
  });
});

describe("owner sign-off cards (BOS-503)", () => {
  it("puts a lost card back once, tells the CEO once, and never merges the ticket meanwhile", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    // The card the owner never saw: raised, then gone (withdrawn, its hold dropped).
    const [lost] = await c.db.insert(decisions).values({ companyId: c.company.id, kind: "approval", question: "old", options: ["Approve and merge", "Send it back"], recommendedOption: "Approve and merge", tier: "owner", status: "withdrawn", context: { type: "risk_review", ticketId: t.id, reviewer: "Sam" } }).returning();
    expect((await c.req("GET", `/api/tickets/${t.id}`)).json().signoff).toBe("missing");
    await c.db.delete(wakes);

    expect(await c.sweeps.run()).toMatchObject({ signoffCards: 1, unmergedApprovals: 0 });
    const open = await c.cards(t.id, "open");
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ tier: "owner", options: ["Approve and merge", "Send it back"], raisedByAgentId: c.senior.id });
    expect(open[0]!.id).not.toBe(lost!.id);
    // It holds the ticket, so it is in the owner's queue and the board's Your review lane.
    expect(await c.db.select().from(ticketDependencies).where(and(eq(ticketDependencies.blockedTicketId, t.id), eq(ticketDependencies.blockerDecisionId, open[0]!.id)))).toHaveLength(1);
    expect(((await c.req("GET", "/api/decisions")).json() as Array<{ id: string }>).map((d) => d.id)).toContain(open[0]!.id);
    const ceoWakes = await c.db.select().from(wakes).where(eq(wakes.agentId, c.ceo.id));
    expect(ceoWakes).toHaveLength(1);
    expect(ceoWakes[0]!.note).toContain(open[0]!.id);

    // The next sweeps add nothing: one card per ticket, one word to the CEO, and still no merge.
    expect(await c.sweeps.run()).toMatchObject({ signoffCards: 0, unmergedApprovals: 0 });
    expect(await c.cards(t.id, "open")).toHaveLength(1);
    expect(await c.db.select().from(wakes).where(eq(wakes.agentId, c.ceo.id))).toHaveLength(1);
    expect(c.merges()).toBe(0);

    // The page and the tools say where it stands.
    expect((await c.req("GET", `/api/tickets/${t.id}`)).json()).toMatchObject({ signoff: "waiting", signoffWaiting: true });
    expect(textOf(await (await c.mcp(c.worker.id)).callTool({ name: "tickets", arguments: { action: "read", ticketId: t.id } }))).toMatch(new RegExp(`Owner sign-off: waiting on the owner since .* \\(card ${open[0]!.id}`));
  });

  it("refuses a merge retry for a ticket whose card is missing, and raises the card instead", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    await expect(c.review.land(t.id, "Boss Man")).rejects.toThrow(/sign-off/);
    expect(await c.cards(t.id, "open")).toHaveLength(1);
    expect(c.merges()).toBe(0);
    expect((await c.row(t.id)).systemState).toBe("review");
  });

  it("answering the card in Decisions settles the one card and merges once", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    await c.sweeps.run();
    const [card] = await c.cards(t.id, "open");
    expect((await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: "Approve and merge" })).statusCode).toBe(200);
    await vi.waitFor(async () => expect((await c.row(t.id)).systemState).toBe("done"));
    expect(c.merges()).toBe(1);
    expect(await c.cards(t.id)).toHaveLength(1);
    expect(await c.cards(t.id, "answered")).toHaveLength(1);
  });

  it("Approve and merge on the ticket page settles the same card and merges once", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    await c.sweeps.run();
    const r = await c.req("POST", `/api/tickets/${t.id}/approve-merge`);
    expect(r.json()).toMatchObject({ signoffAnswered: true });
    await vi.waitFor(async () => expect((await c.row(t.id)).systemState).toBe("done"));
    expect(c.merges()).toBe(1);
    expect(await c.cards(t.id)).toHaveLength(1);
    expect(await c.cards(t.id, "answered")).toHaveLength(1);
  });

  it("Approve and merge on the page before the sweep runs is the sign-off itself: it merges, and no card follows", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    await c.req("POST", `/api/tickets/${t.id}/approve-merge`);
    await vi.waitFor(async () => expect((await c.row(t.id)).systemState).toBe("done"));
    expect(c.merges()).toBe(1);
    expect(await c.sweeps.run()).toMatchObject({ signoffCards: 0 });
    expect(await c.cards(t.id)).toHaveLength(0);
  });

  it("raises the card itself when an agent's reply asks the owner to review and none covers it", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    const out = textOf(await (await c.mcp(c.worker.id)).callTool({ name: "ticket_reply", arguments: { ticketId: t.id, text: "All reviews passed. Please review and approve it, or send it back." } }));
    const open = await c.cards(t.id, "open");
    expect(open).toHaveLength(1);
    expect(out).toContain(`Boss Man raised it (card ${open[0]!.id})`);
    // A second ask finds the card and adds nothing.
    const again = textOf(await (await c.mcp(c.worker.id)).callTool({ name: "ticket_reply", arguments: { ticketId: t.id, text: "Please review it." } }));
    expect(again).not.toContain("raise_decision");
    expect(await c.cards(t.id, "open")).toHaveLength(1);
  });

  it("restores the missing card for a CEO reply too, and the reply then posts (BOS-901)", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    const out = textOf(await (await c.mcp(c.ceo.id)).callTool({ name: "ticket_reply", arguments: { ticketId: t.id, text: "All reviews passed. Please review and approve it, or send it back." } }));
    expect(await c.cards(t.id, "open")).toHaveLength(1);
    expect(out).toContain("Boss Man raised it");
    expect(out).toContain("Posted on the ticket's conversation.");
  });

  it("shows a ticket waiting on sign-off in Your review even with no card (DR-021)", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    expect(await c.cards(t.id)).toHaveLength(0);
    expect(await c.boardCard(t.id)).toMatchObject({ waitingOnOwner: true, approvedBy: "Sam", noReviewer: false });
  });

  it("refuses a merge whose recorded sign-off is for another commit, in plain sight (DR-013, DR-021)", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    // Signed off an hour ago for commit d…; the runner says b… would merge now.
    await c.signedOffCard(t.id, "d".repeat(40));
    await expect(c.review.land(t.id, "Boss Man")).rejects.toThrow(/signed off commit dddddddd, but the branch is now at bbbbbbbb/);
    expect(c.merges()).toBe(0);
    expect((await c.row(t.id)).systemState).toBe("review");
    // In plain sight: the merge card says why and lets the owner send it back; no sign-off card for unreviewed code.
    const stuck = await c.db.select().from(decisions).where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'check_stuck'`));
    expect(stuck).toHaveLength(1);
    expect(await c.cards(t.id, "open")).toHaveLength(0);
  });

  it("a diff the runner couldn't read is asked again, never compared with the sign-off or called a new commit (BOS-1396)", async () => {
    setInfraRetryBase(1);
    const c = await setup();
    const t = await c.approvedHighRisk();
    await c.signedOffCard(t.id, "b".repeat(40));
    c.diffErrors.push("The runner couldn't read the branch.");
    // land() resolves with what it did: assert on that rather than polling the row, which raced under a loaded suite.
    const land = await c.review.land(t.id, "Boss Man");
    expect(land.outcome).toBe("merged");
    expect(c.merges()).toBe(1);
    const stuck = await c.db.select().from(decisions).where(sql`${decisions.context}->>'type' = 'check_stuck'`);
    expect(stuck).toHaveLength(0);
  });

  it("a lock-wait timeout from the runner is asked again by itself, with no card (BOS-1396)", async () => {
    setInfraRetryBase(1);
    const c = await setup();
    const t = await c.approvedHighRisk();
    await c.signedOffCard(t.id, "b".repeat(40));
    c.diffErrors.push("Timed out waiting for the lock on project-1.");
    const land = await c.review.land(t.id, "Boss Man");
    expect(land.outcome).toBe("merged");
    expect(c.merges()).toBe(1);
    expect(await c.db.select().from(decisions).where(sql`${decisions.context}->>'type' = 'check_stuck'`)).toHaveLength(0);
  });

  it("merges when the recorded sign-off covers the commit being merged, with no card raised", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    await c.signedOffCard(t.id, "b".repeat(40));
    await c.review.land(t.id, "Boss Man");
    await vi.waitFor(async () => expect((await c.row(t.id)).systemState).toBe("done"));
    expect(c.merges()).toBe(1);
    expect(await c.cards(t.id, "open")).toHaveLength(0);
  });

  it("the sweep never retries a merge for a ticket waiting on sign-off, card or not", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    await c.sweeps.run();
    // Card open, merge window long past: still not retried.
    expect(await c.sweeps.run()).toMatchObject({ unmergedApprovals: 0, signoffCards: 0 });
    expect(c.merges()).toBe(0);
    expect((await c.row(t.id)).systemState).toBe("review");
  });

  it("the card closes itself when a new review round starts, and no second card is raised meanwhile", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    await c.sweeps.run();
    const [card] = await c.cards(t.id, "open");
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: c.senior.id, round: 2, seq: 0, status: "pending" });
    await c.sweeps.run();
    expect(await c.cards(t.id, "open")).toHaveLength(0);
    const [gone] = await c.db.select().from(decisions).where(eq(decisions.id, card!.id));
    expect(gone).toMatchObject({ status: "withdrawn" });
    expect((gone!.context as { withdrawn?: { note?: string } }).withdrawn?.note).toContain("new review round");
    // Its hold went with it.
    expect(await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockerDecisionId, card!.id))).toHaveLength(0);
  });

  it("the card closes itself when the ticket leaves review (cancelled or merged elsewhere)", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    await c.sweeps.run();
    await c.db.update(tickets).set({ systemState: "done", outcome: "cancelled" }).where(eq(tickets.id, t.id));
    await c.sweeps.run();
    expect(await c.cards(t.id, "open")).toHaveLength(0);
    expect(await c.cards(t.id, "withdrawn")).toHaveLength(1);
  });

  it("raising the card twice still leaves one open card", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    const { restoreSignoffCard } = await import("../src/services/signoff.js");
    const row = await c.row(t.id);
    const [a, b] = await Promise.all([restoreSignoffCard(c.db, row, "test"), restoreSignoffCard(c.db, row, "test")]);
    expect(a ?? b).toBeTruthy();
    await c.sweeps.run();
    expect(await c.cards(t.id, "open")).toHaveLength(1);
  });

  it("the owner's own approval from an earlier round doesn't sign off the next round (Freddy, round 1)", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    const { derivedSignoff } = await import("../src/services/signoff.js");
    // Round 1 (requested 5 h ago): the owner approved on the page (no card), then the merge failed and the work went back.
    await c.db.update(reviewRequests).set({ createdAt: new Date(Date.now() - 5 * 3_600_000) }).where(eq(reviewRequests.ticketId, t.id));
    await c.db.insert(ticketReviews).values({ ticketId: t.id, reviewer: "the owner", verdict: "approved", createdAt: new Date(Date.now() - 3 * 3_600_000) });
    expect((await derivedSignoff(c.db, await c.row(t.id))).state).toBe("signed_off");
    // Round 2 starts: the old approval no longer counts, and nothing merges it.
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: c.senior.id, round: 2, seq: 0, status: "pending", createdAt: new Date(Date.now() - 3_600_000) });
    expect((await derivedSignoff(c.db, await c.row(t.id))).state).toBe("reviews_pending");
    await expect(c.review.land(t.id, "Boss Man")).rejects.toThrow(/sign-off/);
    // Round 2 passes: it waits on the owner again, with one card, and still isn't merged.
    await c.db.update(reviewRequests).set({ status: "approved", decidedAt: new Date(Date.now() - 1_800_000) }).where(and(eq(reviewRequests.ticketId, t.id), eq(reviewRequests.round, 2)));
    expect((await derivedSignoff(c.db, await c.row(t.id))).state).toBe("waiting");
    expect(await c.sweeps.run()).toMatchObject({ signoffCards: 1, unmergedApprovals: 0 });
    expect(c.merges()).toBe(0);
  });

  it("a medium-risk ticket (no sign-off) is not touched", async () => {
    const c = await setup();
    const mid = await c.approvedHighRisk();
    await c.db.update(tickets).set({ risk: "medium" }).where(eq(tickets.id, mid.id));
    expect((await c.req("GET", `/api/tickets/${mid.id}`)).json().signoff).toBeNull();
    expect(await c.sweeps.run()).toMatchObject({ signoffCards: 0 });
    await vi.waitFor(async () => expect((await c.row(mid.id)).systemState).toBe("done"));
  });
});

// BOS-734 / DR-038: a card for older code is never left for the owner to press, and a sign-off carries over only a clean main merge.
describe("a sign-off and the branch moving on (BOS-734)", () => {
  const COVERS = { covers: true, reason: "main only", newCommits: 0, handMerges: 0 };
  const NOT = { covers: false, reason: "1 new commit of the ticket's own since the sign-off", newCommits: 1, handMerges: 0 };
  const openCard = (c: Awaited<ReturnType<typeof setup>>, ticketId: string, head: string) =>
    c.db.insert(decisions).values({ companyId: c.company.id, kind: "approval", question: "Merge it, or send it back?", options: ["Approve and merge", "Send it back"], recommendedOption: "Approve and merge", tier: "owner", status: "open", context: { type: "risk_review", ticketId, reviewer: "Sam", head, risk: "high" } }).returning();

  it("merges on a sign-off for an earlier commit when only clean main merges came in", async () => {
    const c = await setup({ covers: COVERS });
    const t = await c.approvedHighRisk();
    await c.signedOffCard(t.id, "d".repeat(40));
    await c.review.land(t.id, "Boss Man");
    await vi.waitFor(async () => expect((await c.row(t.id)).systemState).toBe("done"));
    expect(c.merges()).toBe(1);
  });

  it("still refuses when the runner says the changes aren't just clean main merges", async () => {
    const c = await setup({ covers: NOT });
    const t = await c.approvedHighRisk();
    await c.signedOffCard(t.id, "d".repeat(40));
    await expect(c.review.land(t.id, "Boss Man")).rejects.toThrow(/signed off commit dddddddd/);
    expect(c.merges()).toBe(0);
  });

  it("pressing a card for older code is refused with the reason, the card is withdrawn and the ticket goes back for review, with no new card", async () => {
    const c = await setup({ covers: NOT });
    const t = await c.approvedHighRisk();
    const [card] = await openCard(c, t.id, "d".repeat(40));
    const res = await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: "Approve and merge" });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.body).toMatch(/changed after this card was raised/);
    expect(c.merges()).toBe(0);
    // Unreviewed code never gets a fresh "Approve and merge" card: the reviewers must pass it first.
    expect(await c.cards(t.id, "open")).toHaveLength(0);
    expect((await c.row(t.id)).systemState).toBe("in_progress");
    expect(c.merges()).toBe(0);
  });

  it("the sweep moves a card to the new head when only clean main merges came in, and replaces it otherwise", async () => {
    const same = await setup({ covers: COVERS });
    const t1 = await same.approvedHighRisk();
    const [card] = await openCard(same, t1.id, "d".repeat(40));
    await same.sweeps.run();
    const [kept] = await same.cards(t1.id, "open");
    expect(kept!.id).toBe(card!.id);
    expect((kept!.context as { head?: string }).head).toBe("b".repeat(40));
    await ctx?.close();
    ctx = undefined;

    const diff = await setup({ covers: NOT });
    const t2 = await diff.approvedHighRisk();
    const [old] = await openCard(diff, t2.id, "d".repeat(40));
    await diff.sweeps.run();
    expect(await diff.cards(t2.id, "open")).toHaveLength(0);
    expect((await diff.cards(t2.id, "withdrawn")).map((x) => x.id)).toContain(old!.id);
    expect((await diff.row(t2.id)).systemState).toBe("in_progress");
  });
});

describe("a signed-off head may only sit in review (BOS-1879)", () => {
  const OUT = "This head is signed off; the gate only merges from review.";
  it("refuses in_progress, blocked and schedule_check on a signed-off unchanged head, allows them on a new head", async () => {
    const c = await setup();
    const t = await c.approvedHighRisk();
    await c.signedOffCard(t.id, "b".repeat(40));
    const client = await c.mcp(c.worker.id);
    // In review a check may be booked; the move out is refused.
    expect(textOf(await client.callTool({ name: "schedule_check", arguments: { ticketId: t.id, note: "poll", outside: "an outside service", inMinutes: 60 } }))).not.toContain(OUT);
    const v = (await c.row(t.id)).version;
    const out = await client.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "in_progress", expected_version: v } });
    expect(textOf(out)).toContain(OUT);
    expect((await c.row(t.id)).systemState).toBe("review");
    // Outside review a booked check is refused (polling only makes it look active).
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, t.id));
    expect(textOf(await client.callTool({ name: "schedule_check", arguments: { ticketId: t.id, note: "poll", outside: "an outside service", inMinutes: 60 } }))).toContain(OUT);
    await c.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, t.id));
    const blocked = await client.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "blocked", summary: "waiting", blocked_until: new Date(Date.now() + 3_600_000).toISOString(), expected_version: v } });
    expect(textOf(blocked)).toContain(OUT);
    // A signed-off card for another commit does not cover the head: the move is allowed.
    const t2 = await c.approvedHighRisk();
    await c.signedOffCard(t2.id, "9".repeat(40));
    const ok = await client.callTool({ name: "schedule_check", arguments: { ticketId: t2.id, note: "poll", outside: "an outside service", inMinutes: 60 } });
    expect(textOf(ok)).not.toContain(OUT);
  });

  it("the sweep moves a stuck signed-off ticket to review with a note, and leaves a fresh or unsigned one", async () => {
    const c = await setup();
    const { sweepSignedOffStuck } = await import("../src/services/signoff.js");
    const old = new Date(Date.now() - 3 * 3_600_000);
    const stuck = await c.approvedHighRisk();
    await c.signedOffCard(stuck.id, "b".repeat(40));
    const fresh = await c.approvedHighRisk();
    await c.signedOffCard(fresh.id, "b".repeat(40));
    const unsigned = await c.approvedHighRisk();
    await c.db.update(tickets).set({ systemState: "in_progress", stateChangedAt: old }).where(eq(tickets.id, stuck.id));
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, fresh.id));
    await c.db.update(tickets).set({ systemState: "in_progress", stateChangedAt: old }).where(eq(tickets.id, unsigned.id));
    const head = async () => "b".repeat(40);
    expect(await sweepSignedOffStuck(c.db, { headOf: head, now: new Date(), graceMs: 30 * 60_000 })).toBe(1);
    const moved = await c.row(stuck.id);
    expect(moved.systemState).toBe("review");
    expect(moved.stateNote).toContain("Moved to review");
    expect((await c.row(fresh.id)).systemState).toBe("in_progress");
    expect((await c.row(unsigned.id)).systemState).toBe("in_progress");
  });

  it("BOS-4580: leaves a signed-off ticket alone while a reviewer's request for changes on that head is unanswered", async () => {
    const c = await setup();
    const { sweepSignedOffStuck } = await import("../src/services/signoff.js");
    const old = new Date(Date.now() - 3 * 3_600_000);
    const stuck = await c.approvedHighRisk();
    await c.signedOffCard(stuck.id, "b".repeat(40));
    await c.db.update(tickets).set({ systemState: "in_progress", stateChangedAt: old }).where(eq(tickets.id, stuck.id));
    const [reqRow] = await c.db.insert(reviewRequests).values({ ticketId: stuck.id, kind: "code", round: 2, status: "changes_requested", head: "b".repeat(40), notes: "Escape the filter." }).returning();
    const head = async () => "b".repeat(40);
    expect(await sweepSignedOffStuck(c.db, { headOf: head, now: new Date(), graceMs: 30 * 60_000 })).toBe(0);
    expect((await c.row(stuck.id)).systemState).toBe("in_progress");
    await c.db.update(reviewRequests).set({ status: "overruled" }).where(eq(reviewRequests.id, reqRow!.id));
    expect(await sweepSignedOffStuck(c.db, { headOf: head, now: new Date(), graceMs: 30 * 60_000 })).toBe(1);
    expect((await c.row(stuck.id)).systemState).toBe("review");
  });
});

describe("a review no agent can take has a card too (BOS-2582, DR-021)", () => {
  it("raises one card for a pending review with no reviewer, none for a ticket that already has one, and none twice", async () => {
    const c = await setup();
    const seed = await c.approvedHighRisk();
    const projectId = (await c.row(seed.id)).projectId;
    const mk = async (title: string) => ((await c.req("POST", `/api/projects/${projectId}/tickets`, { title, assigneeAgentId: c.worker.id, risk: "medium" })).json() as { id: string });
    const orphan = await mk("Orphan review");
    await c.db.update(tickets).set({ branch: `bossman/${orphan.id}`, systemState: "review" }).where(eq(tickets.id, orphan.id));
    await c.db.insert(reviewRequests).values({ ticketId: orphan.id, kind: "code", reviewerAgentId: null, round: 1, seq: 0, status: "pending" });
    // A second one that already has an open sign-off card (the sweep must add nothing for it).
    const held = await mk("Has a card");
    await c.db.update(tickets).set({ branch: `bossman/${held.id}`, systemState: "review" }).where(eq(tickets.id, held.id));
    await c.db.insert(reviewRequests).values({ ticketId: held.id, kind: "code", reviewerAgentId: null, round: 1, seq: 0, status: "pending" });
    const { raiseSignoffCard, sweepNoReviewerCards } = await import("../src/services/signoff.js");
    const existing = await raiseSignoffCard(c.db, await c.row(held.id), { reviewer: "Sam", reviewerAgentId: c.senior.id });
    expect((await c.boardCard(orphan.id)).waitingOnOwner).toBe(true);
    expect((await c.boardCard(orphan.id)).waitingDecisionId).toBeNull();
    expect(await sweepNoReviewerCards(c.db)).toBe(1);
    expect(await sweepNoReviewerCards(c.db)).toBe(0);
    const open = await c.cards(orphan.id, "open");
    expect(open).toHaveLength(1);
    expect((await c.boardCard(orphan.id)).waitingDecisionId).toBe(open[0]!.id);
    const heldCards = await c.cards(held.id, "open");
    expect(heldCards.map((d) => d.id)).toEqual([existing]);
    // The card closes by itself: still open while nobody can review, closed once a reviewer holds the review.
    const { alertClearing } = await import("../src/services/alert-clearing.js");
    const closer = alertClearing(c.db, { isConnected: () => false, hasRoom: async () => true });
    await closer.check();
    expect(await c.cards(orphan.id, "open")).toHaveLength(1);
    await c.db.update(reviewRequests).set({ reviewerAgentId: c.senior.id }).where(eq(reviewRequests.ticketId, orphan.id));
    await closer.check();
    expect(await c.cards(orphan.id, "open")).toHaveLength(0);
    // And when the ticket leaves review.
    await c.db.update(reviewRequests).set({ reviewerAgentId: null }).where(eq(reviewRequests.ticketId, orphan.id));
    await sweepNoReviewerCards(c.db);
    expect(await c.cards(orphan.id, "open")).toHaveLength(1);
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, orphan.id));
    await closer.check();
    expect(await c.cards(orphan.id, "open")).toHaveLength(0);
  });
  it("both cardless sources end with exactly one card, each on its own, and the board points at it (derived sign-off, no reviewer)", async () => {
    const c = await setup();
    const derived = await c.approvedHighRisk(); // source 3: derived sign-off, no card
    const projectId = (await c.row(derived.id)).projectId;
    const orphan = (await c.req("POST", `/api/projects/${projectId}/tickets`, { title: "Orphan review", assigneeAgentId: c.worker.id, risk: "medium" })).json() as { id: string };
    await c.db.update(tickets).set({ branch: `bossman/${orphan.id}`, systemState: "review" }).where(eq(tickets.id, orphan.id));
    await c.db.insert(reviewRequests).values({ ticketId: orphan.id, kind: "code", reviewerAgentId: null, round: 1, seq: 0, status: "pending" }); // source 4
    for (const id of [derived.id, orphan.id]) {
      expect(await c.cards(id)).toHaveLength(0);
      expect((await c.boardCard(id)).waitingOnOwner).toBe(true);
    }
    const { sweepMissingSignoffs, sweepNoReviewerCards } = await import("../src/services/signoff.js");
    expect(await sweepMissingSignoffs(c.db)).toBe(1);
    expect(await sweepNoReviewerCards(c.db, undefined, async () => "a".repeat(40))).toBe(1);
    expect(await sweepMissingSignoffs(c.db)).toBe(0);
    expect(await sweepNoReviewerCards(c.db)).toBe(0);
    for (const id of [derived.id, orphan.id]) {
      const open = await c.cards(id, "open");
      expect(open).toHaveLength(1);
      expect((await c.boardCard(id)).waitingDecisionId).toBe(open[0]!.id);
    }
    // The no-reviewer card is bound to the commit the owner looked at, so the head rules apply to it.
    expect(((await c.cards(orphan.id, "open"))[0]!.context as { head?: string }).head).toBe("a".repeat(40));
  });
  it("adds no card for a ticket held by an open CEO-tier card (a review-loop hold)", async () => {
    const c = await setup();
    const seed = await c.approvedHighRisk();
    const projectId = (await c.row(seed.id)).projectId;
    const t = (await c.req("POST", `/api/projects/${projectId}/tickets`, { title: "Looped", assigneeAgentId: c.worker.id, risk: "medium" })).json() as { id: string };
    await c.db.update(tickets).set({ branch: `bossman/${t.id}`, systemState: "review", stateChangedAt: new Date(Date.now() - 20 * 60_000) }).where(eq(tickets.id, t.id));
    const [card] = await c.db.insert(decisions).values({ companyId: c.company.id, kind: "question", question: "Reviews keep rejecting it", options: ["Go on"], recommendedOption: "Go on", tier: "ceo", status: "open" }).returning();
    await c.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: card!.id });
    const { sweepNoReviewerCards } = await import("../src/services/signoff.js");
    expect(await sweepNoReviewerCards(c.db)).toBe(0);
    expect(await c.cards(t.id, "open")).toHaveLength(0);
  });
  it("gives a ticket with nothing open a 10-minute grace, then a card", async () => {
    const c = await setup();
    const seed = await c.approvedHighRisk();
    const projectId = (await c.row(seed.id)).projectId;
    const t = (await c.req("POST", `/api/projects/${projectId}/tickets`, { title: "Nobody opened", assigneeAgentId: c.worker.id, risk: "medium" })).json() as { id: string };
    await c.db.update(tickets).set({ branch: `bossman/${t.id}`, systemState: "review", stateChangedAt: new Date() }).where(eq(tickets.id, t.id));
    const { sweepNoReviewerCards } = await import("../src/services/signoff.js");
    expect(await sweepNoReviewerCards(c.db)).toBe(0);
    await c.db.update(tickets).set({ stateChangedAt: new Date(Date.now() - 20 * 60_000) }).where(eq(tickets.id, t.id));
    expect(await sweepNoReviewerCards(c.db)).toBe(1);
    expect(await c.cards(t.id, "open")).toHaveLength(1);
  });
  it("BOS-3875: a ticket whose quick check just passed, or that has an open hold, gets no card though it moved to review long ago", async () => {
    const c = await setup();
    const seed = await c.approvedHighRisk();
    const projectId = (await c.row(seed.id)).projectId;
    const mk = async (title: string) => ((await c.req("POST", `/api/projects/${projectId}/tickets`, { title, assigneeAgentId: c.worker.id, risk: "medium" })).json() as { id: string });
    const checked = await mk("Checked a while");
    const held = await mk("Held before review");
    const old = new Date(Date.now() - 3 * 3_600_000);
    for (const t of [checked, held]) await c.db.update(tickets).set({ branch: `bossman/${t.id}`, systemState: "review", stateChangedAt: old }).where(eq(tickets.id, t.id));
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: checked.id, kind: "check_passed_review_opened", summary: "The quick check passed, so the reviews opened." });
    await c.db.insert(reviewHolds).values({ ticketId: held.id, reason: "waits for another ticket", status: "open" });
    const { sweepNoReviewerCards } = await import("../src/services/signoff.js");
    expect(await sweepNoReviewerCards(c.db)).toBe(0);
    // The check passed long ago and nothing opened the reviews: the card comes.
    await c.db.update(activity).set({ at: old }).where(eq(activity.ticketId, checked.id));
    expect(await sweepNoReviewerCards(c.db)).toBe(1);
    expect(await c.cards(checked.id, "open")).toHaveLength(1);
    expect(await c.cards(held.id, "open")).toHaveLength(0);
  });
  it("BOS-3875: the card says why each listed reviewer was left out", async () => {
    const c = await setup();
    const seed = await c.approvedHighRisk();
    const projectId = (await c.row(seed.id)).projectId;
    const t = (await c.req("POST", `/api/projects/${projectId}/tickets`, { title: "Nobody can", assigneeAgentId: c.worker.id, risk: "medium" })).json() as { id: string };
    await c.db.update(tickets).set({ branch: `bossman/${t.id}`, systemState: "review", stateChangedAt: new Date(Date.now() - 20 * 60_000) }).where(eq(tickets.id, t.id));
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: t.id, kind: "review_fallback", summary: "No listed code reviewer can take it (Rod is paused; Rex worked on it), so the owner reviews it" });
    const { sweepNoReviewerCards } = await import("../src/services/signoff.js");
    expect(await sweepNoReviewerCards(c.db)).toBe(1);
    expect((await c.cards(t.id, "open"))[0]!.question).toContain("Why: No listed code reviewer can take it (Rod is paused; Rex worked on it)");
  });
});

describe('no "no agent can review" card while a review asks for changes (BOS-4575)', () => {
  const old = () => new Date(Date.now() - 20 * 60_000);
  const mkReviewTicket = async (c: Awaited<ReturnType<typeof setup>>, title: string) => {
    const seed = await c.approvedHighRisk();
    const projectId = (await c.row(seed.id)).projectId;
    const t = (await c.req("POST", `/api/projects/${projectId}/tickets`, { title, assigneeAgentId: c.worker.id, risk: "medium" })).json() as { id: string };
    await c.db.update(tickets).set({ branch: `bossman/${t.id}`, systemState: "review", stateChangedAt: old() }).where(eq(tickets.id, t.id));
    return t;
  };

  it("raises no card for a ticket still in review whose latest review of the current head asked for changes", async () => {
    const c = await setup();
    const t = await mkReviewTicket(c, "Jane sent it back");
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "security", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "changes_requested", head: "b".repeat(40), decidedAt: new Date() });
    const { sweepNoReviewerCards } = await import("../src/services/signoff.js");
    expect(await sweepNoReviewerCards(c.db)).toBe(0);
    expect(await c.cards(t.id, "open")).toHaveLength(0);
  });

  it("checks again just before writing the card: a changes-requested verdict that lands during the sweep raises nothing", async () => {
    const c = await setup();
    const t = await mkReviewTicket(c, "Verdict lands during the sweep");
    const { sweepNoReviewerCards } = await import("../src/services/signoff.js");
    expect(
      await sweepNoReviewerCards(c.db, undefined, async () => {
        await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "security", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "changes_requested", head: "b".repeat(40), decidedAt: new Date() });
        return "b".repeat(40);
      }),
    ).toBe(0);
    expect(await c.cards(t.id, "open")).toHaveLength(0);
  });

  it("sends the ticket back when an agent asks for changes while another review has no agent, with no card raised", async () => {
    const c = await setup();
    const t = await mkReviewTicket(c, "Code asks, security has no reviewer");
    await c.db.insert(reviewRequests).values([
      { ticketId: t.id, kind: "code", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "pending" },
      { ticketId: t.id, kind: "security", reviewerAgentId: null, round: 1, seq: 0, status: "pending" },
    ]);
    const result = await c.review.submit(t.id, { verdict: "changes_requested", summary: "Fix the bug.", reviewer: "Sam", reviewerAgentId: c.senior.id, kind: "code" });
    expect(result).toMatchObject({ verdict: "changes_requested", outcome: "sent_back" });
    expect((await c.row(t.id)).systemState).toBe("in_progress");
    const rows = await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id));
    expect(rows.find((r) => r.kind === "security")!.status).toBe("skipped");
    expect(rows.find((r) => r.kind === "code")!.status).toBe("changes_requested");
    expect(await c.cards(t.id, "open")).toHaveLength(0);
  });

  it("sends the ticket back and clears the open card when an agent asks for changes while another review has no agent", async () => {
    const c = await setup();
    const t = await mkReviewTicket(c, "Card open before the agent asks");
    await c.db.insert(reviewRequests).values([
      { ticketId: t.id, kind: "code", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "pending" },
      { ticketId: t.id, kind: "security", reviewerAgentId: null, round: 1, seq: 0, status: "pending" },
    ]);
    const { sweepNoReviewerCards } = await import("../src/services/signoff.js");
    expect(await sweepNoReviewerCards(c.db)).toBe(1);
    expect(await c.cards(t.id, "open")).toHaveLength(1);
    const result = await c.review.submit(t.id, { verdict: "changes_requested", summary: "Fix the bug.", reviewer: "Sam", reviewerAgentId: c.senior.id, kind: "code" });
    expect(result).toMatchObject({ verdict: "changes_requested", outcome: "sent_back" });
    expect((await c.row(t.id)).systemState).toBe("in_progress");
    expect(await c.cards(t.id, "open")).toHaveLength(0);
    const rows = await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id));
    expect(rows.find((r) => r.kind === "security")!.status).toBe("skipped");
    expect(rows.find((r) => r.kind === "code")!.status).toBe("changes_requested");
  });

  it("rebuilds the Why line on the open 'No agent can review it' card when an agent's review passes (BOS-3855)", async () => {
    const c = await setup();
    const t = await mkReviewTicket(c, "Infra passes while security waits for the owner");
    await c.db.insert(reviewRequests).values([
      { ticketId: t.id, kind: "infra", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "pending" },
      { ticketId: t.id, kind: "security", reviewerAgentId: null, round: 1, seq: 1, status: "pending" },
    ]);
    const { sweepNoReviewerCards } = await import("../src/services/signoff.js");
    expect(await sweepNoReviewerCards(c.db, undefined, async () => "b".repeat(40))).toBe(1);
    const [card] = await c.cards(t.id, "open");
    expect(card!.recommendedWhy).toBe("your approval is the only security review it gets. The infra review isn't finished, so nothing merges yet");
    const result = await c.review.submit(t.id, { verdict: "approved", reviewer: "Sam", reviewerAgentId: c.senior.id, kind: "infra" });
    expect(result).toMatchObject({ outcome: "waiting" });
    const [after] = await c.cards(t.id, "open");
    expect(after!.id).toBe(card!.id);
    expect(after!.recommendedWhy).toBe("1 review passed (infra). Your approval is the only security review it gets, and the work is checked before it merges");
  });

  it("sends the ticket back when a review asks for changes while the only other open review has no reviewer (mixed round through submit)", async () => {
    const c = await setup();
    const t = await mkReviewTicket(c, "Security asks, code review has no reviewer");
    await c.db.insert(reviewRequests).values([
      { ticketId: t.id, kind: "code", reviewerAgentId: null, round: 1, seq: 0, status: "pending" },
      { ticketId: t.id, kind: "security", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "pending" },
    ]);
    const result = await c.review.submit(t.id, { verdict: "changes_requested", summary: "Fix the auth check.", reviewer: "Sam", reviewerAgentId: c.senior.id, kind: "security" });
    expect(result).toMatchObject({ verdict: "changes_requested", outcome: "sent_back" });
    expect((await c.row(t.id)).systemState).toBe("in_progress");
    const rows = await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id));
    expect(rows.find((r) => r.kind === "code")!.status).toBe("skipped");
    expect(rows.find((r) => r.kind === "security")!.status).toBe("changes_requested");
    expect(await c.cards(t.id, "open")).toHaveLength(0);
  });

  it("the sweep sends back a ticket left in review past a changes-requested verdict, and leaves a fresh one alone", async () => {
    const c = await setup();
    const old = await mkReviewTicket(c, "Stuck after a changes request");
    const fresh = await mkReviewTicket(c, "Just sent back");
    await c.db.insert(reviewRequests).values({ ticketId: old.id, kind: "security", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "changes_requested", head: "b".repeat(40), decidedAt: new Date(Date.now() - 20 * 60_000) });
    await c.db.insert(reviewRequests).values({ ticketId: old.id, kind: "code", reviewerAgentId: null, round: 1, seq: 0, status: "pending" });
    await c.db.insert(reviewRequests).values({ ticketId: fresh.id, kind: "security", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "changes_requested", head: "b".repeat(40), decidedAt: new Date() });
    await c.sweeps.run();
    expect((await c.row(old.id)).systemState).toBe("in_progress");
    expect((await c.row(fresh.id)).systemState).toBe("review");
    const rows = await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, old.id));
    expect(rows.find((r) => r.kind === "code")!.status).toBe("skipped");
    expect(rows.find((r) => r.kind === "security")!.status).toBe("changes_requested");
    expect(await c.cards(old.id, "open")).toHaveLength(0);
    expect(await c.cards(fresh.id, "open")).toHaveLength(0);
  });

  it("leaves a resubmitted ticket Being checked alone though the old round's verdict is past the grace (BOS-1906)", async () => {
    const c = await setup();
    const t = await mkReviewTicket(c, "Being checked after a resubmit");
    const r = await c.row(t.id);
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "security", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "changes_requested", head: "b".repeat(40), decidedAt: new Date(Date.now() - 20 * 60_000) });
    await c.db.update(tickets).set({ checkHoldAt: new Date() }).where(eq(tickets.id, t.id));
    await c.db.insert(checkJobs).values({ companyId: c.company.id, projectId: r.projectId, ticketId: t.id, kind: "pre_review", scope: "quick", commit: "b".repeat(40), tree: "tree-1", state: "queued" });
    await c.sweeps.run();
    expect((await c.row(t.id)).systemState).toBe("review");
    const rows = await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id));
    expect(rows.map((x) => x.status)).toEqual(["changes_requested"]);
  });

  it("leaves a resubmitted ticket held before review on the same files alone (BOS-2968, BOS-3884)", async () => {
    const c = await setup();
    const t = await mkReviewTicket(c, "Held before review after a resubmit");
    const r = await c.row(t.id);
    const blocker = (await c.req("POST", `/api/projects/${r.projectId}/tickets`, { title: "Ahead in the merge queue", assigneeAgentId: c.worker.id, risk: "medium" })).json() as { id: string };
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "security", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "changes_requested", head: "b".repeat(40), decidedAt: new Date(Date.now() - 20 * 60_000) });
    await c.db.update(tickets).set({ reviewHeldAt: new Date() }).where(eq(tickets.id, t.id));
    await c.db.insert(activity).values([
      { companyId: c.company.id, ticketId: t.id, kind: "overlap_hold", summary: "Held before review", detail: { blockerIds: [blocker.id] } },
      { companyId: c.company.id, ticketId: blocker.id, kind: "merge_line", summary: "Approved", detail: { event: "approved" } },
    ]);
    await c.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerTicketId: blocker.id });
    await c.sweeps.run();
    const after = await c.row(t.id);
    expect(after.systemState).toBe("review");
    expect(after.reviewHeldAt).not.toBeNull();
    const rows = await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id));
    expect(rows.map((x) => x.status)).toEqual(["changes_requested"]);
  });

  it("leaves a ticket moved back to review after the verdict alone while the new round has not opened (BOS-1958)", async () => {
    const c = await setup();
    const t = await mkReviewTicket(c, "Moved back to review after the verdict");
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "security", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "changes_requested", head: "b".repeat(40), decidedAt: new Date(Date.now() - 20 * 60_000) });
    await c.db.update(tickets).set({ stateChangedAt: new Date(Date.now() - 5 * 60_000) }).where(eq(tickets.id, t.id));
    await c.sweeps.run();
    expect((await c.row(t.id)).systemState).toBe("review");
    const rows = await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id));
    expect(rows.map((x) => x.status)).toEqual(["changes_requested"]);
  });

  it("opens the missed round after a restart when a resubmitted ticket never got one (BOS-4575)", async () => {
    const c = await setup();
    const t = await mkReviewTicket(c, "Resubmitted, round never opened");
    const at = new Date(Date.now() - 20 * 60_000);
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "security", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "changes_requested", head: "b".repeat(40), decidedAt: new Date(at.getTime() - 60_000) });
    await c.db.update(tickets).set({ stateChangedAt: at }).where(eq(tickets.id, t.id));
    // The restart: this app closes and a new one starts on the same database, as a server update does.
    await c.app.close();
    const again = await buildApp({ db: c.db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
    const closeOld = ctx!.close;
    ctx = { close: async () => { await again.app.close(); await closeOld(); } };
    await again.sweeps.run();
    expect((await c.row(t.id)).systemState).toBe("review");
    const rows = await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id));
    expect(rows.some((r) => r.round === 2 && r.status === "pending")).toBe(true);
    expect(rows.some((r) => r.round === 1 && r.status === "changes_requested")).toBe(true);
    expect(await c.cards(t.id, "open")).toHaveLength(0);
  });

  it("runs a resubmitted ticket's grace from when its reviews became free to open, not from the move to review (BOS-3875, BOS-4575)", async () => {
    const c = await setup();
    const t = await mkReviewTicket(c, "Long quick check passed just now");
    const movedAt = new Date(Date.now() - 30 * 60_000);
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "security", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "changes_requested", head: "b".repeat(40), decidedAt: new Date(movedAt.getTime() - 60_000) });
    await c.db.update(tickets).set({ stateChangedAt: movedAt }).where(eq(tickets.id, t.id));
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: t.id, kind: "check_passed_review_opened", summary: "The quick check passed, so the reviews opened." });
    await c.sweeps.run();
    expect((await c.row(t.id)).systemState).toBe("review");
    const rows = await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id));
    expect(rows.map((x) => x.status)).toEqual(["changes_requested"]);
  });

  it("still sends back a genuinely stuck ticket after a server restart (a freshly built app)", async () => {
    const c = await setup();
    const t = await mkReviewTicket(c, "Stuck through a restart");
    const at = new Date(Date.now() - 20 * 60_000);
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "security", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "changes_requested", head: "b".repeat(40), decidedAt: at });
    await c.db.update(tickets).set({ stateChangedAt: new Date(at.getTime() - 60_000) }).where(eq(tickets.id, t.id));
    // The restart: this app closes and a new one starts on the same database, as a server update does.
    await c.app.close();
    const again = await buildApp({ db: c.db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
    const closeOld = ctx!.close;
    ctx = { close: async () => { await again.app.close(); await closeOld(); } };
    await again.sweeps.run();
    expect((await c.row(t.id)).systemState).toBe("in_progress");
  });

  it("still raises the card when a review truly has no agent to take it", async () => {
    const c = await setup();
    const t = await mkReviewTicket(c, "Nobody can take it");
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: null, round: 1, seq: 0, status: "pending" });
    const { sweepNoReviewerCards } = await import("../src/services/signoff.js");
    expect(await sweepNoReviewerCards(c.db)).toBe(1);
    expect(await c.cards(t.id, "open")).toHaveLength(1);
  });

  it("does not tell the CEO about a card that was withdrawn before the note was sent", async () => {
    const c = await setup();
    const t = await mkReviewTicket(c, "Gone before the note");
    const { restoreNoReviewerCard, tellCeoOfRaisedCard } = await import("../src/services/signoff.js");
    const id = await restoreNoReviewerCard(c.db, await c.row(t.id));
    expect(id).not.toBeNull();
    const told: string[] = [];
    const tell = async (_companyId: string, note: string) => void told.push(note);
    // Still open: the CEO hears about it.
    expect(await tellCeoOfRaisedCard(c.db, id!, c.company.id, "it is in the owner's Decisions", tell)).toBe(true);
    expect(told).toHaveLength(1);
    // Withdrawn (the ticket left review first): the CEO hears nothing.
    await c.db.update(decisions).set({ status: "withdrawn", answeredAt: new Date() }).where(eq(decisions.id, id!));
    told.length = 0;
    expect(await tellCeoOfRaisedCard(c.db, id!, c.company.id, "it is in the owner's Decisions", tell)).toBe(false);
    expect(told).toEqual([]);
  });
});
