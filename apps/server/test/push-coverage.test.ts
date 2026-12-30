// BOS-4266: before an ntfy push is sent (notify_owner page from any agent, or BOS-3866's automatic unasked-chat
// push), check whether its subject is already covered by an open owner card on the same ticket or by an active
// known-cause hold (the GitHub CI pause or a shared gate-fault card). Held pushes are logged with the covering
// card id; chat messages stay posted; new owner-only cards that block work and server-unusable pages are never held.
import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, decisions, notifications, ownerChatMessages, ticketDependencies, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { buildBrief } from "../src/services/brief.js";
import { clearCiPause, pauseCiToken } from "../src/services/ci-token-pause.js";
import { isMergeOrCiSubject, isServerUnusableText, PUSH_HELD_KIND } from "../src/services/push-coverage.js";
import { signedInOwner } from "./helpers/owner-session.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

type Pushed = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

const SETTINGS = {
  quietHours: { start: "22:00", end: "23:00", timeZone: "UTC" },
  agentHourlyCap: 20,
  ntfy: { url: "https://ntfy.example.ts.net", topic: "bossman", token: "tk_secret_value_123" },
  phonePush: "urgent",
  publicUrl: "https://bossman.example.ts.net/",
};

const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";

async function setup(opts: { listen?: boolean } = {}) {
  const { db, close } = await openPglite();
  let clock = new Date("2026-10-17T12:00:00Z");
  const pushed: Pushed[] = [];
  const fakeFetch = (async (input: URL | string, init?: RequestInit) => {
    if (init?.method === "PUT" && String(input).endsWith("/clear")) return new Response("{}", { status: 200 });
    pushed.push({
      url: String(input),
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      body: JSON.parse(String(init?.body)),
    });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    now: () => clock,
    fetch: fakeFetch,
    tickOnWake: false,
    limits: { quickBatchMs: 0 },
    workspaceRoot: "/ws",
  });
  let base = "";
  if (opts.listen) {
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  }
  const clients: Client[] = [];
  ctx = {
    close: async () => {
      for (const cl of clients) await cl.close().catch(() => {});
      await built.app.close();
      await close();
    },
  };
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: unknown) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "Boss Man Co" })).json() as {
    company: { id: string; ticketPrefix: string };
    ceo: { id: string; name: string };
  };
  await req("PATCH", `/api/companies/${company.id}`, { ticketPrefix: "BOS" });
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Penfold" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Core" })).json() as { id: string };
  const createTicket = async (title: string) =>
    (await req("POST", `/api/projects/${project.id}/tickets`, { title })).json() as { id: string; number: number; title: string };
  const message = (fields: Partial<typeof ownerChatMessages.$inferInsert> & { text: string }) =>
    db
      .insert(ownerChatMessages)
      .values({ companyId: company.id, agentId: ceo.id, role: "assistant", createdAt: clock, ...fields })
      .returning()
      .then((r) => r[0]!);
  const mcp = async (agentId: string, runId = randomUUID()) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  const setClock = (d: Date) => (clock = d);
  const getClock = () => clock;
  await req("PUT", "/api/notification-settings", SETTINGS);
  return { ...built, db, req, company, ceo, worker, project, createTicket, message, mcp, pushed, setClock, getClock };
}

describe("push subject classifiers (BOS-4266)", () => {
  it("recognises server-unusable emergencies and ignores ordinary merge or ticket updates", () => {
    expect(isServerUnusableText("Server is unusable: PostgreSQL ran out of disk space")).toBe(true);
    expect(isServerUnusableText("Boss Man is down — cannot reach the server (BOS-42)")).toBe(true);
    expect(isServerUnusableText("App Co's runner is offline for 10+ minutes")).toBe(true);
    expect(isServerUnusableText("Deploy not healthy: runners still offline")).toBe(true);
    expect(isServerUnusableText("Out of memory: server crashed")).toBe(true);

    expect(isServerUnusableText("Merges are stuck because GitHub CI is paused")).toBe(false);
    expect(isServerUnusableText("BOS-42 is blocked waiting on your card")).toBe(false);
    expect(isServerUnusableText("BOS-42 is finished and ready")).toBe(false);
  });

  it("recognises merges stuck/failing/CI-pause subjects and ignores good news or unrelated topics", () => {
    expect(isMergeOrCiSubject("Merges are stuck — GitHub CI is failing")).toBe(true);
    expect(isMergeOrCiSubject("Can't merge BOS-42 until GitHub restores the account")).toBe(true);
    expect(isMergeOrCiSubject("Merge queue is stalled on the shared gate fault")).toBe(true);
    expect(isMergeOrCiSubject("GitHub CI is paused on the second account's token")).toBe(true);
    expect(isMergeOrCiSubject("13 merges held waiting on GitHub Actions")).toBe(true);

    expect(isMergeOrCiSubject("BOS-42 merged and is ready for the server update")).toBe(false);
    expect(isMergeOrCiSubject("Merges are moving again")).toBe(false);
    expect(isMergeOrCiSubject("BOS-42 is finished: the export button works")).toBe(false);
    expect(isMergeOrCiSubject("Monthly spend reached 80% of budget")).toBe(false);
  });
});

describe("ntfy push coverage (BOS-4266)", () => {
  it("criterion 1: holds CEO notify_owner page and automatic unasked-chat push when an open owner card covers the ticket, keeps the chat message, and logs the covering card id", async () => {
    const c = await setup({ listen: true });
    const t = await c.createTicket("Add OAuth callback");
    const ref = `BOS-${t.number}`;

    const [card] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        tier: "owner",
        status: "open",
        question: `Approve the redirect URL for ${ref}?`,
        options: ["Approve", "Reject"],
        recommendedOption: "Approve",
        context: { type: "question", ticketId: t.id },
      })
      .returning();

    // 1. CEO calls notify_owner(level: "page") about the covered ticket.
    const ceoClient = await c.mcp(c.ceo.id);
    const pageRes = await ceoClient.callTool({
      name: "notify_owner",
      arguments: {
        level: "page",
        title: `${ref} still waiting on OAuth callback`,
        body: "Nothing can move until the redirect URL is approved.",
        ticketId: t.id,
      },
    });
    expect(textOf(pageRes)).toContain(`phone push held (covered by card ${card!.id})`);
    expect(c.pushed).toHaveLength(0);
    // Feed notification row is still saved, without a phone push.
    const feedRows = await c.db.select().from(notifications).where(eq(notifications.link, `#/tickets/${t.id}`));
    expect(feedRows).toHaveLength(1);
    expect(feedRows[0]!.pushedAt).toBeNull();

    // 2. Any agent (non-CEO worker) calling notify_owner page referencing the ticket by BOS-n is also held.
    const workerClient = await c.mcp(c.worker.id);
    const workerRes = await workerClient.callTool({
      name: "notify_owner",
      arguments: {
        level: "page",
        title: `Update on ${ref}`,
        body: `Still waiting on the owner for ${ref}.`,
      },
    });
    expect(textOf(workerRes)).toContain(`covered by card ${card!.id}`);
    expect(c.pushed).toHaveLength(0);

    // 3. Automatic unasked-chat push naming the same ticket is held while the chat message stays posted.
    const posted = await c.message({ text: `${ref} is still waiting for your approval in Decisions.` });
    c.setClock(new Date("2026-10-17T12:03:00Z"));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 0, suppressed: 1 });
    expect(c.pushed).toHaveLength(0);

    // The chat message is still posted untouched, and marked handled so it won't retry.
    const [chatRow] = await c.db.select().from(ownerChatMessages).where(eq(ownerChatMessages.id, posted.id));
    expect(chatRow).toMatchObject({ text: `${ref} is still waiting for your approval in Decisions.` });
    expect(chatRow!.pushHandledAt).not.toBeNull();

    // Held pushes are logged in activity with the covering card id, and visible in the CEO's brief.
    const heldLogs = await c.db.select().from(activity).where(eq(activity.kind, PUSH_HELD_KIND));
    expect(heldLogs).toHaveLength(3);
    expect(heldLogs.map((l) => (l.detail as { source: string; coveringCardId: string }).source).sort()).toEqual([
      "chat_push",
      "notify_owner",
      "notify_owner",
    ]);
    for (const log of heldLogs) {
      expect(log.summary).toContain(`covered by card ${card!.id}`);
      expect(log.detail).toMatchObject({ coveringKind: "open_card", coveringCardId: card!.id });
      expect(log.agentId).toBeNull();
    }

    const brief = await buildBrief(c.db, {
      companyId: c.company.id,
      agentId: c.ceo.id,
      role: "ceo",
      since: new Date("2026-10-17T11:55:00Z"),
      now: new Date("2026-10-17T12:04:00Z"),
    });
    expect(brief).toContain(`covered by card ${card!.id}`);

    // Once the card is answered, a new push about the ticket goes through.
    await c.db.update(decisions).set({ status: "answered", answer: "Approve" }).where(eq(decisions.id, card!.id));
    await c.message({ text: `${ref} is done now.`, createdAt: new Date("2026-10-17T12:05:00Z") });
    c.setClock(new Date("2026-10-17T12:08:00Z"));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1, suppressed: 0 });
    expect(c.pushed).toHaveLength(1);
    expect(c.pushed[0]!.body.message).toBe(`${ref} is done now.`);

    await ceoClient.close();
    await workerClient.close();
  });

  it("handles ticket_dependencies links, ignores CEO-tier/ladder cards, and keeps uncovered messages in a mixed chat batch", async () => {
    const c = await setup();
    const coveredTicket = await c.createTicket("Ticket with linked card");
    const uncoveredTicket = await c.createTicket("Ticket with CEO-tier card");

    // Linked via ticketDependencies (no context.ticketId).
    const [ownerCard] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        tier: "owner",
        status: "open",
        question: "Confirm DNS cutover?",
        options: ["Yes", "No"],
        recommendedOption: "Yes",
        context: { type: "question" },
      })
      .returning();
    await c.db.insert(ticketDependencies).values({ blockedTicketId: coveredTicket.id, blockerDecisionId: ownerCard!.id });

    // CEO-tier card on uncoveredTicket does NOT cover the owner.
    await c.db.insert(decisions).values({
      companyId: c.company.id,
      kind: "question",
      tier: "ceo",
      status: "open",
      question: "CEO question",
      options: ["A", "B"],
      recommendedOption: "A",
      context: { type: "question", ticketId: uncoveredTicket.id },
    });

    // Mixed chat batch: one covered message, one uncovered message.
    await c.message({ text: `BOS-${coveredTicket.number} is still waiting on DNS.` });
    await c.message({ text: `BOS-${uncoveredTicket.number} finished its checks.` });
    c.setClock(new Date("2026-10-17T12:03:00Z"));

    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1, suppressed: 1 });
    expect(c.pushed).toHaveLength(1);
    expect(c.pushed[0]!.body.title).toBe(`New message from ${c.ceo.name}`);
    expect(c.pushed[0]!.body.message).toBe(`BOS-${uncoveredTicket.number} finished its checks.`);

    // A single push naming BOTH a covered and an uncovered ticket still sends (not fully covered).
    await c.notes.notify({
      companyId: c.company.id,
      agentId: c.ceo.id,
      level: "page",
      title: `BOS-${coveredTicket.number} and BOS-${uncoveredTicket.number} need attention`,
      link: `#/tickets/${uncoveredTicket.id}`,
    });
    expect(c.pushed).toHaveLength(2);
  });

  it("criterion 2: holds merge-stuck/CI-failure pushes while the GitHub CI pause is on, and sends the same push once the pause ends", async () => {
    const c = await setup({ listen: true });
    const ceoClient = await c.mcp(c.ceo.id);

    // Activate GitHub CI pause (BOS-4238 / BOS-4254), which creates the settings row and the single pause card.
    await pauseCiToken(c.db, c.company.id, { status: 403, said: "Your account is suspended." }, c.getClock());
    const [pauseCard] = await c.db.select({ id: decisions.id }).from(decisions).where(eq(decisions.companyId, c.company.id));
    expect(pauseCard).toBeDefined();

    // 1. notify_owner page about merges stuck because of GitHub CI is held.
    const heldPage = await ceoClient.callTool({
      name: "notify_owner",
      arguments: {
        level: "page",
        title: "Merges are stuck",
        body: "Merges are failing because GitHub CI is paused on the second account.",
      },
    });
    expect(textOf(heldPage)).toContain(`covered by card ${pauseCard!.id} (GitHub CI pause)`);
    expect(c.pushed).toHaveLength(0);

    // 2. Unasked chat push about merges stuck is also held (and even an "Urgent:" one during quiet hours).
    const chatHeld = await c.message({ text: "Merges are stuck until GitHub restores the second account." });
    c.setClock(new Date("2026-10-17T12:03:00Z"));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 0, suppressed: 1 });
    expect(c.pushed).toHaveLength(0);
    const [keptChat] = await c.db.select().from(ownerChatMessages).where(eq(ownerChatMessages.id, chatHeld.id));
    expect(keptChat!.text).toBe("Merges are stuck until GitHub restores the second account.");

    // 3. Unrelated push while the CI pause is on is STILL sent.
    const unrelated = await ceoClient.callTool({
      name: "notify_owner",
      arguments: {
        level: "page",
        title: "Beta release notes ready for review",
        body: "The draft is in the wiki.",
      },
    });
    expect(textOf(unrelated)).toBe("Sent as a page.");
    expect(c.pushed).toHaveLength(1);

    // 4. End the GitHub CI pause: the exact same push is now sent.
    await clearCiPause(c.db, c.company.id, "granted");
    const afterPause = await ceoClient.callTool({
      name: "notify_owner",
      arguments: {
        level: "page",
        title: "Merges are stuck",
        body: "Merges are failing because GitHub CI is paused on the second account.",
      },
    });
    expect(textOf(afterPause)).toBe("Sent as a page.");
    expect(c.pushed).toHaveLength(2);

    // Chat push with the same subject after the pause ends is also sent.
    await c.message({ text: "Merges are stuck until GitHub restores the second account.", createdAt: new Date("2026-10-17T12:04:00Z") });
    c.setClock(new Date("2026-10-17T12:07:00Z"));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1, suppressed: 0 });
    expect(c.pushed).toHaveLength(3);

    await ceoClient.close();
  });

  it("holds merge-stuck pushes while an open shared gate-fault card is active and sends once it closes", async () => {
    const c = await setup();
    const [faultCard] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        tier: "owner",
        status: "open",
        question: "Shared check failure on main is blocking merges.",
        options: ["Got it"],
        recommendedOption: "Got it",
        context: { type: "question", decisionsKind: "alert:fault_owner", fault: { kind: "shared-check-failure", key: "ci/build" } },
      })
      .returning();

    const held = await c.notes.notify({
      companyId: c.company.id,
      agentId: c.ceo.id,
      level: "page",
      title: "Merge checks are failing",
      body: "Several branches cannot merge because the merge gate check keeps failing.",
      link: `#/merge-queue/${c.company.id}`,
    });
    expect(held?.pushHeldReason).toBe(`covered by card ${faultCard!.id} (shared gate-fault card)`);
    expect(c.pushed).toHaveLength(0);

    // Close the shared gate-fault card: the same push now goes through.
    await c.db.update(decisions).set({ status: "withdrawn" }).where(eq(decisions.id, faultCard!.id));
    const sent = await c.notes.notify({
      companyId: c.company.id,
      agentId: c.ceo.id,
      level: "page",
      title: "Merge checks are failing",
      body: "Several branches cannot merge because the merge gate check keeps failing.",
      link: `#/merge-queue/${c.company.id}`,
    });
    expect(sent?.pushHeldReason).toBeUndefined();
    expect(c.pushed).toHaveLength(1);
  });

  it("criterion 3: never holds a push for a new owner-only card that blocks work or a server-unusable page, even when another card covers the same ticket", async () => {
    const c = await setup({ listen: true });
    await c.req("PUT", "/api/notification-settings", { ...SETTINGS, phonePush: "all" });
    const t = await c.createTicket("Rotate database credentials");
    const ref = `BOS-${t.number}`;

    // Existing open owner card C1 already covers the ticket, and GitHub CI pause is also active.
    const [existingCard] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        tier: "owner",
        status: "open",
        question: `Earlier question on ${ref}`,
        options: ["Yes", "No"],
        recommendedOption: "Yes",
        context: { type: "question", ticketId: t.id },
      })
      .returning();
    await c.notes.syncDecisions();
    const pushesBefore = c.pushed.length;

    await pauseCiToken(c.db, c.company.id, { status: 403, said: "Your account is suspended." }, c.getClock());

    // Sanity check: an ordinary CEO notify_owner page on the same ticket IS held by existingCard.
    const ceoClient = await c.mcp(c.ceo.id);
    const heldNormal = await ceoClient.callTool({
      name: "notify_owner",
      arguments: { level: "page", title: `Status update on ${ref}`, body: "Still waiting.", ticketId: t.id },
    });
    expect(textOf(heldNormal)).toContain(`covered by card ${existingCard!.id}`);
    expect(c.pushed).toHaveLength(pushesBefore);

    // 1. A NEW owner-only card that blocks work on the same ticket is STILL pushed.
    const [blockingCard] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        tier: "owner",
        status: "open",
        question: `Grant the production secret for ${ref} so work can continue.`,
        options: ["Done", "Not now"],
        recommendedOption: "Done",
        context: {
          type: "question",
          ticketId: t.id,
          ownerOnly: "secret",
          urgentPush: { by: c.ceo.id, at: c.getClock().toISOString(), why: "blocks production credential rotation" },
        },
      })
      .returning();
    await c.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: blockingCard!.id });

    // Switch back to urgent-only mode too, proving urgent owner-only blocking cards push even with existingCard open.
    await c.req("PUT", "/api/notification-settings", { ...SETTINGS, phonePush: "urgent" });
    await c.notes.syncDecisions();
    const blockingPushes = c.pushed.slice(pushesBefore).filter((p) => String(p.body.message).includes("Grant the production secret"));
    expect(blockingPushes).toHaveLength(1);

    // 2. A server-unusable page from the CEO referencing the same covered ticket (and during CI pause) is STILL pushed.
    const countBeforePages = c.pushed.length;
    const serverPage = await ceoClient.callTool({
      name: "notify_owner",
      arguments: {
        level: "page",
        title: `Server is unusable while working on ${ref}`,
        body: "Database disk is full and Boss Man cannot start.",
        ticketId: t.id,
      },
    });
    expect(textOf(serverPage)).toBe("Sent as a page.");
    expect(c.pushed).toHaveLength(countBeforePages + 1);
    expect(c.pushed.at(-1)!.body.title).toContain("Server is unusable");

    // 3. A system server-unusable page (e.g. runner offline) is also STILL pushed.
    await c.notes.notify({
      companyId: null,
      agentId: null,
      level: "page",
      title: "Boss Man Co's runner is offline",
      body: "It has been offline for 5+ minutes.",
      link: "#/settings",
    });
    expect(c.pushed).toHaveLength(countBeforePages + 2);

    await ceoClient.close();
  });

  it("does not let a suppressed urgent chat message wake a non-urgent message during quiet hours", async () => {
    const c = await setup();
    await c.req("PUT", "/api/notification-settings", { ...SETTINGS, quietHours: { start: "00:00", end: "08:00", timeZone: "UTC" } });
    c.setClock(new Date("2026-10-17T03:00:00Z"));
    await pauseCiToken(c.db, c.company.id, { status: 403, said: "Your account is suspended." }, c.getClock());

    await c.message({ text: "Nightly summary: 2 tickets closed." });
    await c.message({ text: "Urgent: merges are stuck because GitHub CI is paused." });

    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 0, held: 1, suppressed: 1 });
    expect(c.pushed).toHaveLength(0);

    // At 08:01 the non-urgent summary goes out normally.
    c.setClock(new Date("2026-10-17T08:01:00Z"));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1, held: 0, suppressed: 0 });
    expect(c.pushed).toHaveLength(1);
    expect(c.pushed[0]!.body.message).toBe("Nightly summary: 2 tickets closed.");
  });
});
