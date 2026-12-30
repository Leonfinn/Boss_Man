// BOS-4147: end-to-end pglite + MCP tests for apps/site/ per-engine screenshots at move-to-review,
// open_attachment recording in ticket_image_opens, review diff listing, and approval enforcement.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, decisions, reviewRequests, ticketDependencies, ticketImageOpens, ticketImages, ticketReviews, tickets, ticketTransitions } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { CHECK_AGAIN, CHECK_SEND_BACK } from "../src/services/card-check.js";
import { siteCheckForMove, siteReviewCheck } from "../src/services/site-shots-move.js";

const BASE: WorkspaceDiff = {
  baseCommit: "a".repeat(40),
  head: "b".repeat(40),
  commits: [{ sha: "b".repeat(40), subject: "Update site hero" }],
  files: [],
  diff: "",
  truncated: false,
};
const SITE_DIFF: WorkspaceDiff = {
  ...BASE,
  files: [{ path: "apps/site/index.html", added: 4, removed: 2 }],
  diff: ["diff --git a/apps/site/index.html b/apps/site/index.html", "+<h1>Boss Man</h1>"].join("\n"),
};
const SERVER_DIFF: WorkspaceDiff = {
  ...BASE,
  files: [{ path: "apps/server/src/example.ts", added: 2, removed: 0 }],
  diff: ["diff --git a/apps/server/src/example.ts b/apps/server/src/example.ts", "+export const x = 1;"].join("\n"),
};
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c626001000000ffff03000006000557bfabd40000000049454e44ae426082",
  "hex",
);

let ctx: Awaited<ReturnType<typeof setup>>;
const clients: Client[] = [];

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    limits: { quickBatchMs: 0 },
    workspaceRoot: "/ws",
  });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST" | "PATCH", url: string, payload?: unknown) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });

  const co = (await req("POST", "/api/companies", { name: "Boss Man Co" })).json() as { company: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const reviewer = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Reviewer" })).json() as { id: string };
  const otherReviewer = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Other Reviewer" })).json() as { id: string };
  const proj = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Boss Man" })).json() as { id: string };
  await req("PATCH", `/api/projects/${proj.id}`, { repoUrl: "https://github.com/example/boss-man.git" });
  const reg = (await req("POST", `/api/companies/${co.company.id}/runner`)).json() as { runnerId: string };

  const runner = { diff: SITE_DIFF, diffFails: false };
  built.runners.connect(reg.runnerId, (c) => {
    if (c.type === "workspace.diff")
      queueMicrotask(() =>
        built.runners.resolveReply(
          runner.diffFails
            ? { requestId: c.requestId, ok: false, error: "no workspace or branch" }
            : { requestId: c.requestId, ok: true, data: runner.diff },
        ),
      );
    if (c.type === "workspace.migrations")
      queueMicrotask(() =>
        built.runners.resolveReply({ requestId: c.requestId, ok: true, data: { needed: false, reason: "ok" } }),
      );
    return true;
  });

  const ticket = async (o: { companyId?: string; projectId?: string; state?: "in_progress" | "review"; assigneeId?: string } = {}) =>
    (
      await db
        .insert(tickets)
        .values({
          companyId: o.companyId ?? co.company.id,
          projectId: o.projectId ?? proj.id,
          title: "Website hero layout",
          systemState: o.state ?? "in_progress",
          assigneeAgentId: o.assigneeId ?? dev.id,
          branch: "bossman/site-test",
        })
        .returning()
    )[0]!;

  const shot = async (
    ticketId: string,
    name: string,
    caption: string | null,
    o: { byAgent?: boolean; createdAt?: Date; companyId?: string } = {},
  ) => {
    const [row] = await db
      .insert(ticketImages)
      .values({
        companyId: o.companyId ?? co.company.id,
        ticketId,
        name,
        caption,
        type: "image/png",
        size: PNG.length,
        bytes: PNG,
        agentId: o.byAgent === false ? null : dev.id,
        ...(o.createdAt ? { createdAt: o.createdAt } : {}),
      })
      .returning({ id: ticketImages.id });
    return row!.id;
  };

  const attachFour = async (ticketId: string) => [
    await shot(ticketId, "chromium_laptop.png", "Chromium laptop"),
    await shot(ticketId, "chromium_phone.png", "Chromium phone"),
    await shot(ticketId, "webkit_laptop.png", "WebKit laptop"),
    await shot(ticketId, "webkit_phone.png", "WebKit phone"),
  ];

  const addReviewRow = async (ticketId: string, reviewerAgentId: string) => {
    await db.insert(reviewRequests).values({
      ticketId,
      round: 1,
      kind: "code",
      reviewerAgentId,
      status: "pending",
    });
  };

  return { ...built, db, close, base, req, co, dev, reviewer, otherReviewer, proj, runner, ticket, shot, attachFour, addReviewRow };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await ctx.app.close();
  await ctx.close();
});

async function mcpClient(agentId: string, companyId = ctx.co.company.id) {
  const token = await issueRunToken(ctx.db, { companyId, agentId, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return c;
}

const textOf = (r: unknown) => {
  const content = (r as { content: Array<{ type: string; text?: string }> }).content;
  return content.map((c) => c.text ?? "").join("\n");
};
const stateOf = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;

describe("BOS-4147: apps/site/ per-engine screenshots at move to review", () => {
  it("refuses move to review without all four labelled screenshots, with no noVisualChange bypass", async () => {
    const t = await ctx.ticket();
    const devClient = await mcpClient(ctx.dev.id);

    const out1 = textOf(
      await devClient.callTool({
        name: "set_ticket_state",
        arguments: { ticketId: t.id, state: "review", summary: "Updated site hero. New words: none", noVisualChange: "only tweaked wording in the hero" },
      }),
    );
    expect(out1).toContain("apps/site/index.html");
    expect(out1).toContain("Chromium at laptop width");
    expect(out1).toContain("WebKit at phone width");
    expect((await stateOf(t.id)).systemState).toBe("in_progress");

    // Attach 3 of 4 + an ambiguous one + an owner paste + a pre-start one: still refused.
    await ctx.shot(t.id, "chromium_laptop.png", "Chromium laptop");
    await ctx.shot(t.id, "chromium_phone.png", "Chromium phone");
    await ctx.shot(t.id, "webkit_laptop.png", "WebKit laptop");
    await ctx.shot(t.id, "ambiguous.png", "Chromium WebKit phone");
    await ctx.shot(t.id, "webkit_phone.png", "WebKit phone", { byAgent: false });
    await ctx.shot(t.id, "webkit_phone.png", "WebKit phone", { createdAt: new Date(Date.now() - 24 * 3600_000) });

    const out2 = textOf(
      await devClient.callTool({
        name: "set_ticket_state",
        arguments: { ticketId: t.id, state: "review", summary: "Updated site hero. New words: none" },
      }),
    );
    expect(out2).toContain("Missing: WebKit at phone width");
    expect(out2).toContain("3 pictures attached didn't count");
    expect((await stateOf(t.id)).systemState).toBe("in_progress");

    // Attach the 4th valid shot -> moves to review.
    await ctx.shot(t.id, "safari_mobile.png", "Safari mobile view");
    const out3 = textOf(
      await devClient.callTool({
        name: "set_ticket_state",
        arguments: { ticketId: t.id, state: "review", summary: "Updated site hero. New words: none" },
      }),
    );
    expect(out3).not.toContain("Missing:");
    expect((await stateOf(t.id)).systemState).toBe("review");
  });
});

describe("BOS-4147: reviewer must open all site screenshots before approving", () => {
  it("lists shots in review diff, refuses approval until that reviewer opens every shot, and accepts after", async () => {
    const t = await ctx.ticket({ state: "review" });
    const ids = await ctx.attachFour(t.id);
    await ctx.addReviewRow(t.id, ctx.reviewer.id);

    const revClient = await mcpClient(ctx.reviewer.id);
    const otherClient = await mcpClient(ctx.otherReviewer.id);

    // review diff lists all 4 screenshots as NOT YET OPENED.
    const diffOut = textOf(await revClient.callTool({ name: "review", arguments: { action: "diff", ticketId: t.id } }));
    expect(diffOut).toContain("Website screenshots (apps/site/ change");
    for (const id of ids) {
      expect(diffOut).toContain(`open_attachment id="${id}" (NOT YET OPENED)`);
    }

    // Another agent opening all 4 images does NOT satisfy ctx.reviewer.
    for (const id of ids) {
      await otherClient.callTool({ name: "open_attachment", arguments: { id } });
    }
    const refused1 = textOf(
      await revClient.callTool({
        name: "review",
        arguments: { action: "submit", ticketId: t.id, verdict: "approved", summary: "Looks good. New words: none" },
      }),
    );
    expect(refused1).toContain("haven't opened all of its per-engine screenshots yet");
    for (const id of ids) expect(refused1).toContain(`open_attachment id="${id}"`);

    // approved_hold is also refused before opening.
    const futureHoldDate = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const refusedHold = textOf(
      await revClient.callTool({
        name: "review",
        arguments: { action: "submit", ticketId: t.id, verdict: "approved_hold", holdReason: "Wait for tomorrow", holdUntil: futureHoldDate, summary: "Looks good. New words: none" },
      }),
    );
    expect(refusedHold).toContain("haven't opened all of its per-engine screenshots yet");

    // Open 3 of 4 as the reviewer -> still refused, naming only the 4th.
    for (const id of ids.slice(0, 3)) {
      await revClient.callTool({ name: "open_attachment", arguments: { id } });
    }
    const opens = await ctx.db.select().from(ticketImageOpens).where(eq(ticketImageOpens.agentId, ctx.reviewer.id));
    expect(opens).toHaveLength(3);

    const refused2 = textOf(
      await revClient.callTool({
        name: "review",
        arguments: { action: "submit", ticketId: t.id, verdict: "approved", summary: "Looks good. New words: none" },
      }),
    );
    expect(refused2).toContain(`open_attachment id="${ids[3]}"`);
    expect(refused2).not.toContain(`open_attachment id="${ids[0]}"`);

    // Open the 4th -> diff shows (opened) and approval is accepted.
    await revClient.callTool({ name: "open_attachment", arguments: { id: ids[3] } });
    const diffAfter = textOf(await revClient.callTool({ name: "review", arguments: { action: "diff", ticketId: t.id } }));
    for (const id of ids) {
      expect(diffAfter).toContain(`open_attachment id="${id}" (opened)`);
    }

    const approved = textOf(
      await revClient.callTool({
        name: "review",
        arguments: { action: "submit", ticketId: t.id, verdict: "approved", summary: "Opened all four shots, looks good. New words: none" },
      }),
    );
    expect(approved).toContain("Approved");
  });

  it("allows changes_requested without opening screenshots, and refuses approval when shots are missing", async () => {
    const t = await ctx.ticket({ state: "review" });
    await ctx.addReviewRow(t.id, ctx.reviewer.id);
    const revClient = await mcpClient(ctx.reviewer.id);

    await revClient.callTool({ name: "review", arguments: { action: "diff", ticketId: t.id } });

    const refused = textOf(
      await revClient.callTool({
        name: "review",
        arguments: { action: "submit", ticketId: t.id, verdict: "approved", summary: "Looks good. New words: none" },
      }),
    );
    expect(refused).toContain("missing required per-engine screenshots");

    const sentBack = textOf(
      await revClient.callTool({
        name: "review",
        arguments: {
          action: "submit",
          ticketId: t.id,
          verdict: "changes_requested",
          summary: "Please attach the four per-engine screenshots.",
          comments: [{ path: "apps/site/index.html", line: 1, body: "Missing Chromium/WebKit screenshots." }],
        },
      }),
    );
    expect(sentBack).toContain("Changes requested");
    expect((await stateOf(t.id)).systemState).toBe("in_progress");
  });

  it("refuses approval while the first quick check is running (no review rows) until the shots exist and are opened", async () => {
    const t = await ctx.ticket({ state: "review" });
    await ctx.db.update(tickets).set({ checkHoldAt: new Date() }).where(eq(tickets.id, t.id));
    const [ceo] = await ctx.db.select().from(agents).where(and(eq(agents.companyId, ctx.co.company.id), eq(agents.role, "ceo")));
    const ceoClient = await mcpClient(ceo!.id);

    // No pictures yet: refused.
    const refusedMissing = textOf(
      await ceoClient.callTool({
        name: "review",
        arguments: { action: "submit", ticketId: t.id, verdict: "approved", summary: "Looks good. New words: none" },
      }),
    );
    expect(refusedMissing).toContain("missing required per-engine screenshots");

    // Pictures attached, none opened by this reviewer: refused, naming all four.
    const ids = await ctx.attachFour(t.id);
    const refusedUnopened = textOf(
      await ceoClient.callTool({
        name: "review",
        arguments: { action: "submit", ticketId: t.id, verdict: "approved", summary: "Looks good. New words: none" },
      }),
    );
    expect(refusedUnopened).toContain("haven't opened all of its per-engine screenshots yet");
    for (const id of ids) expect(refusedUnopened).toContain(`open_attachment id="${id}"`);

    // Open all four as the reviewer: accepted.
    for (const id of ids) await ceoClient.callTool({ name: "open_attachment", arguments: { id } });
    const approved = textOf(
      await ceoClient.callTool({
        name: "review",
        arguments: { action: "submit", ticketId: t.id, verdict: "approved", summary: "Opened all four shots, looks good. New words: none" },
      }),
    );
    expect(approved).toContain("Approved");
  });
});

describe("BOS-4147: pictures from before a send-back don't count for the next round", () => {
  const move = async (c: Client, ticketId: string, noCodeChangeReason?: string) =>
    textOf(
      await c.callTool({
        name: "set_ticket_state",
        arguments: { ticketId, state: "review", summary: "Updated site hero. New words: none", ...(noCodeChangeReason ? { noCodeChangeReason } : {}) },
      }),
    );
  const submit = async (c: Client, ticketId: string, verdict: "approved" | "changes_requested") =>
    textOf(await c.callTool({ name: "review", arguments: { action: "submit", ticketId, verdict, summary: "Checked the hero. New words: none" } }));

  it("lets a colleague approve in the round that fails, then needs new pictures at the move and opened again at the approval", async () => {
    const t = await ctx.ticket({ state: "review" });
    const old = await ctx.attachFour(t.id);
    await ctx.addReviewRow(t.id, ctx.reviewer.id);
    await ctx.db.insert(reviewRequests).values({ ticketId: t.id, round: 1, kind: "infra", reviewerAgentId: ctx.otherReviewer.id, status: "pending" });
    const devClient = await mcpClient(ctx.dev.id);
    const revClient = await mcpClient(ctx.reviewer.id);
    const otherClient = await mcpClient(ctx.otherReviewer.id);

    // One reviewer asks for changes; the other is still in the same round, so round 1's pictures are good for its approval.
    await submit(otherClient, t.id, "changes_requested");
    for (const id of old) await revClient.callTool({ name: "open_attachment", arguments: { id } });
    // The reply speaks for the whole round, which this last verdict ends as failed, so read the verdict itself.
    await submit(revClient, t.id, "approved");
    const [mine] = await ctx.db.select().from(reviewRequests).where(eq(reviewRequests.reviewerAgentId, ctx.reviewer.id));
    expect(mine!.status).toBe("approved");
    expect((await stateOf(t.id)).systemState).toBe("in_progress");

    // BOS-4580: the head is the one changes were requested on, so the first move is refused for that.
    const refused = await move(devClient, t.id);
    expect(refused).toContain("the code has not changed since a review asked for changes");
    expect(refused).toContain("Infra review by Other Reviewer");
    expect((await stateOf(t.id)).systemState).toBe("in_progress");

    // With the reason, the move reaches the picture check and is refused until fresh per-engine shots are attached.
    const reason = "No code change is needed for the screenshot request.";
    const refusedShots = await move(devClient, t.id, reason);
    expect(refusedShots).toContain("Chromium at laptop width; Chromium at phone width; WebKit at laptop width; WebKit at phone width");
    expect(refusedShots).toContain("last sent back for changes");
    expect((await stateOf(t.id)).systemState).toBe("in_progress");

    const fresh = await ctx.attachFour(t.id);
    await move(devClient, t.id, reason);
    expect((await stateOf(t.id)).systemState).toBe("review");

    // Round 1's opens don't carry over: the new pictures, and only those, must be opened.
    await ctx.db.delete(reviewRequests).where(eq(reviewRequests.ticketId, t.id));
    await ctx.db.insert(reviewRequests).values({ ticketId: t.id, round: 2, kind: "code", reviewerAgentId: ctx.reviewer.id, status: "pending" });
    await revClient.callTool({ name: "review", arguments: { action: "diff", ticketId: t.id } });
    const unopened = await submit(revClient, t.id, "approved");
    for (const id of fresh) expect(unopened).toContain(`open_attachment id="${id}"`);
    for (const id of old) expect(unopened).not.toContain(id);
    for (const id of fresh) await revClient.callTool({ name: "open_attachment", arguments: { id } });
    expect(await submit(revClient, t.id, "approved")).toContain("Approved");
  });

  // The owner's cards send a ticket back without a ticket_reviews row, so each card goes through the real answer route.
  const ownerCard = async (card: "sign-off" | "question" | "stuck check", answer: string) => {
    const t = await ctx.ticket({ state: "review" });
    // An In progress move from before the pictures: without one the send-back itself would be the ticket's first start.
    await ctx.db.insert(ticketTransitions).values({ companyId: ctx.co.company.id, ticketId: t.id, fromState: "ready", toState: "in_progress", at: new Date(Date.now() - 60_000) });
    const old = await ctx.attachFour(t.id);
    const revClient = await mcpClient(ctx.reviewer.id);
    for (const id of old) await revClient.callTool({ name: "open_attachment", arguments: { id } });
    const reads = { diff: async () => SITE_DIFF };
    const ids = { ticketId: t.id, companyId: ctx.co.company.id };
    const gates = async () => ({
      move: (await siteCheckForMove(ctx.db, reads, ids)).refusal ?? null,
      approval: await siteReviewCheck(ctx.db, reads, { ...ids, reviewerAgentId: ctx.reviewer.id }),
    });
    expect(await gates()).toEqual({ move: null, approval: null });

    const values = {
      "sign-off": { kind: "approval" as const, options: ["Approve and merge", "Send it back"], context: { type: "risk_review", ticketId: t.id, reviewer: "Reviewer" } },
      question: { kind: "question" as const, options: ["Go ahead", "Send it back"], context: { type: "question" } },
      "stuck check": { kind: "approval" as const, options: [CHECK_AGAIN, CHECK_SEND_BACK], context: { type: "check_stuck", ticketId: t.id, command: "pnpm test", output: "timed out" } },
    }[card];
    const [d] = await ctx.db
      .insert(decisions)
      .values({ companyId: ctx.co.company.id, question: "Is the new hero right?", recommendedOption: values.options[0]!, ...values, context: values.context as never, ...(card === "question" ? { raisedByAgentId: ctx.dev.id } : {}) })
      .returning();
    if (card === "question") await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: d!.id });
    const res = await ctx.req("POST", `/api/decisions/${d!.id}/answer`, { answer, note: "The heading overlaps." });
    expect(res.statusCode).toBe(200);
    expect((await stateOf(t.id)).systemState).toBe("in_progress");
    return { t, old, gates };
  };

  it.each(["sign-off", "question"] as const)("needs new pictures, opened again, after the owner answers a %s card with Send it back", async (card) => {
    const { t, gates } = await ownerCard(card, "Send it back");
    const after = await gates();
    expect(after.move).toContain("Missing: Chromium at laptop width; Chromium at phone width; WebKit at laptop width; WebKit at phone width");
    expect(after.approval).toContain("missing required per-engine screenshots");
    // It must not count towards the "review looks stuck" limit, which counts these rows.
    expect(await ctx.db.select().from(ticketReviews).where(eq(ticketReviews.ticketId, t.id))).toEqual([]);

    const fresh = await ctx.attachFour(t.id);
    const next = await gates();
    expect(next.move).toBeNull();
    for (const id of fresh) expect(next.approval).toContain(`open_attachment id="${id}"`);
  });

  it("keeps the pictures when the owner sends back a check that couldn't finish, since nobody judged the page", async () => {
    const { gates } = await ownerCard("stuck check", CHECK_SEND_BACK);
    expect(await gates()).toEqual({ move: null, approval: null });
  });

  it("keeps the pictures when the changes asked for were overruled, since the same code goes on", async () => {
    const t = await ctx.ticket({ state: "review" });
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
    await ctx.db.update(tickets).set({ createdAt: at(60) }).where(eq(tickets.id, t.id));
    for (const name of ["chromium_laptop.png", "chromium_phone.png", "webkit_laptop.png", "webkit_phone.png"]) await ctx.shot(t.id, name, null, { createdAt: at(50) });
    const [row] = await ctx.db
      .insert(reviewRequests)
      .values({ ticketId: t.id, round: 1, kind: "infra", reviewerAgentId: ctx.otherReviewer.id, status: "changes_requested", createdAt: at(40), decidedAt: at(30) })
      .returning();
    await ctx.db.insert(ticketReviews).values({ ticketId: t.id, reviewer: "the infra reviewer", verdict: "changes_requested", createdAt: at(30) });
    const reads = { diff: async () => SITE_DIFF };
    const ids = { ticketId: t.id, companyId: ctx.co.company.id };
    expect((await siteCheckForMove(ctx.db, reads, ids)).refusal).toContain("Missing");

    await ctx.db.update(reviewRequests).set({ status: "overruled", decidedAt: at(10) }).where(eq(reviewRequests.id, row!.id));
    expect(await siteCheckForMove(ctx.db, reads, ids)).toEqual({ site: true });
  });
});

describe("BOS-4147: non-site tickets and other companies are unaffected", () => {
  it("skips, and says so, when the runner couldn't measure from main and main's own site edits may be in the list", async () => {
    ctx.runner.diff = {
      ...SERVER_DIFF,
      files: [...SERVER_DIFF.files, { path: "apps/site/src/guides/glossary.md", added: 1, removed: 0 }],
      staleBase: "fetching origin failed: could not resolve host",
    };
    const t = await ctx.ticket();
    const devClient = await mcpClient(ctx.dev.id);
    const revClient = await mcpClient(ctx.reviewer.id);

    const moved = textOf(
      await devClient.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "review", summary: "Server helper. New words: none" } }),
    );
    expect(moved).toContain("website screenshot check (BOS-4147) was skipped");
    expect((await stateOf(t.id)).systemState).toBe("review");

    await ctx.db.update(reviewRequests).set({ reviewerAgentId: ctx.reviewer.id }).where(eq(reviewRequests.ticketId, t.id));
    const diffOut = textOf(await revClient.callTool({ name: "review", arguments: { action: "diff", ticketId: t.id } }));
    expect(diffOut).toContain("they may be main's");
    expect(diffOut).not.toContain("Missing required slots");
    const approved = textOf(
      await revClient.callTool({ name: "review", arguments: { action: "submit", ticketId: t.id, verdict: "approved", summary: "Looks good. New words: none" } }),
    );
    expect(approved).toContain("Approved");
  });

  it("allows move to review and approval on non-site branches with no screenshots", async () => {
    ctx.runner.diff = SERVER_DIFF;
    const t = await ctx.ticket();
    const devClient = await mcpClient(ctx.dev.id);
    const revClient = await mcpClient(ctx.reviewer.id);

    await devClient.callTool({
      name: "set_ticket_state",
      arguments: { ticketId: t.id, state: "review", summary: "Server helper. New words: none" },
    });
    expect((await stateOf(t.id)).systemState).toBe("review");

    await ctx.db.update(reviewRequests).set({ reviewerAgentId: ctx.reviewer.id }).where(eq(reviewRequests.ticketId, t.id));
    const diffOut = textOf(await revClient.callTool({ name: "review", arguments: { action: "diff", ticketId: t.id } }));
    expect(diffOut).not.toContain("Website screenshots");

    const approved = textOf(
      await revClient.callTool({
        name: "review",
        arguments: { action: "submit", ticketId: t.id, verdict: "approved", summary: "Looks good. New words: none" },
      }),
    );
    expect(approved).toContain("Approved");
  });

  it("does not apply Boss Man's apps/site/ gate to another company's repo", async () => {
    const otherCo = (await ctx.req("POST", "/api/companies", { name: "Client Co" })).json() as { company: { id: string } };
    const otherDev = (await ctx.req("POST", `/api/companies/${otherCo.company.id}/agents`, { name: "Client Dev" })).json() as { id: string };
    const otherProj = (await ctx.req("POST", `/api/companies/${otherCo.company.id}/projects`, { name: "Client Site" })).json() as { id: string };
    await ctx.req("PATCH", `/api/projects/${otherProj.id}`, { repoUrl: "https://github.com/example/client-site.git" });
    const otherReg = (await ctx.req("POST", `/api/companies/${otherCo.company.id}/runner`)).json() as { runnerId: string };
    ctx.runners.connect(otherReg.runnerId, (c) => {
      if (c.type === "workspace.diff") queueMicrotask(() => ctx.runners.resolveReply({ requestId: c.requestId, ok: true, data: SITE_DIFF }));
      if (c.type === "workspace.migrations") queueMicrotask(() => ctx.runners.resolveReply({ requestId: c.requestId, ok: true, data: { needed: false, reason: "ok" } }));
      return true;
    });

    const t = await ctx.ticket({ companyId: otherCo.company.id, projectId: otherProj.id, assigneeId: otherDev.id });
    const client = await mcpClient(otherDev.id, otherCo.company.id);
    await client.callTool({
      name: "set_ticket_state",
      arguments: { ticketId: t.id, state: "review", summary: "Client site tweak" },
    });
    expect((await stateOf(t.id)).systemState).toBe("review");
  });
});
