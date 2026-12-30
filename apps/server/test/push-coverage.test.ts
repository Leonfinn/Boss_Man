// BOS-4266: before an ntfy push is sent (notify_owner page from any agent, or BOS-3866's automatic unasked-chat
// push), check whether its subject is already covered by an open owner card on the same ticket or by an active
// known-cause hold (the GitHub CI pause or a shared gate-fault card). Held pushes are logged with the covering
// card id; chat messages stay posted; new owner-only cards that block work, server-unusable pages, and security
// emergencies are never held.
import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, decisions, notifications, ownerChatMessages, ticketDependencies } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { buildBrief } from "../src/services/brief.js";
import { clearCiPause, pauseCiToken } from "../src/services/ci-token-pause.js";
import {
  isMergeOrCiSubject,
  isSecurityEmergencyText,
  isServerUnusableText,
  matchesSecurityEmergencyPattern,
  opensWithSecurity,
  opensWithSecurityAlert,
  PUSH_COVERAGE_BYPASSED_KIND,
  PUSH_HELD_KIND,
} from "../src/services/push-coverage.js";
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

/** Returns today's UTC date at the given wall-clock time so tests never depend on fixed calendar dates. */
function utcTodayAt(hour: number, minute = 0, second = 0): Date {
  const d = new Date();
  d.setUTCHours(hour, minute, second, 0);
  return d;
}

const plusMinutes = (base: Date, minutes: number) => new Date(base.getTime() + minutes * 60_000);

async function setup(opts: { listen?: boolean } = {}) {
  const { db, close } = await openPglite();
  const baseClock = utcTodayAt(12, 0);
  let clock = baseClock;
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
  const createTicket = async (title: string, projectId = project.id) =>
    (await req("POST", `/api/projects/${projectId}/tickets`, { title })).json() as { id: string; number: number; title: string };
  const message = (fields: Partial<typeof ownerChatMessages.$inferInsert> & { text: string }) =>
    db
      .insert(ownerChatMessages)
      .values({ companyId: company.id, agentId: ceo.id, role: "assistant", createdAt: clock, ...fields })
      .returning()
      .then((r) => r[0]!);
  const mcp = async (agentId: string, companyId = company.id, runId = randomUUID()) => {
    const token = await issueRunToken(db, { companyId, agentId, runId });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  const setClock = (d: Date) => (clock = d);
  const getClock = () => clock;
  await req("PUT", "/api/notification-settings", SETTINGS);
  return { ...built, db, req, company, ceo, worker, project, createTicket, message, mcp, pushed, baseClock, setClock, getClock };
}

describe("push subject classifiers (BOS-4266)", () => {
  it("recognises server-unusable and operational emergencies and ignores ordinary merge or ticket updates", () => {
    expect(isServerUnusableText("Server is unusable: PostgreSQL ran out of disk space")).toBe(true);
    expect(isServerUnusableText("Boss Man is down — cannot reach the server (BOS-42)")).toBe(true);
    expect(isServerUnusableText("App Co's runner is offline for 10+ minutes")).toBe(true);
    expect(isServerUnusableText("Deploy not healthy: runners still offline")).toBe(true);
    expect(isServerUnusableText("Out of memory: server crashed")).toBe(true);
    expect(isServerUnusableText("The server has been down since 03:00")).toBe(true);
    expect(isServerUnusableText("Boss Man will not start after the update")).toBe(true);
    expect(isServerUnusableText("The disk is 99% full")).toBe(true);
    expect(isServerUnusableText("Out of disk space on the host")).toBe(true);
    expect(isServerUnusableText("Runner crashed mid-check")).toBe(true);
    expect(isServerUnusableText("The runner is down")).toBe(true);
    expect(isServerUnusableText("Daily backup failed overnight")).toBe(true);
    expect(isServerUnusableText("Backups have failed twice tonight\nThe last merge was at 01:00")).toBe(true);
    expect(isServerUnusableText("Database connection refused on port 5432")).toBe(true);
    expect(isServerUnusableText("Boss Man is not responding")).toBe(true);
    expect(isServerUnusableText("The server stopped responding")).toBe(true);

    expect(isServerUnusableText("Merges are stuck because GitHub CI is paused")).toBe(false);
    expect(isServerUnusableText("BOS-42 is blocked waiting on your card")).toBe(false);
    expect(isServerUnusableText("BOS-42 is finished and ready")).toBe(false);
    expect(isServerUnusableText("GitHub CI is paused: the second account's token was refused")).toBe(false);
  });

  it("recognises security emergencies (leaked secrets, break-ins) and keeps ordinary CI-pause notices non-security", () => {
    expect(isSecurityEmergencyText("Live API key exposed in the public repo: revoke it now (AAA-42)")).toBe(true);
    expect(isSecurityEmergencyText("Security: someone outside can sign in without a password (AAA-42)")).toBe(true);
    expect(isSecurityEmergencyText("GIT_CI_TOKEN leaked in a public log: revoke it now")).toBe(true);
    expect(isSecurityEmergencyText("A pull request leaked the deploy key; it is not revoked yet")).toBe(true);
    expect(isSecurityEmergencyText("A secret was found in a pull request and pushed to GitHub. Revoke it now; the run failed")).toBe(true);
    expect(isSecurityEmergencyText("GitHub's secret scanning found a token in the public repo")).toBe(true);
    expect(isSecurityEmergencyText("Unauthorised access detected on the admin panel")).toBe(true);
    // Plain-wording break-in and exposed-secret lines (round 2 security review + Rod optional note).
    expect(isSecurityEmergencyText("Someone got into the server")).toBe(true);
    expect(isSecurityEmergencyText("Someone outside got in")).toBe(true);
    expect(isSecurityEmergencyText("We have been hacked")).toBe(true);
    expect(isSecurityEmergencyText("Anyone can sign in to Boss Man")).toBe(true);
    expect(isSecurityEmergencyText("Your GitHub token is visible in a public log")).toBe(true);
    expect(isSecurityEmergencyText("The Stripe key is in the public repo: rotate it now")).toBe(true);
    expect(isSecurityEmergencyText("Merges are stopped: someone got into the runner")).toBe(true);
    expect(isSecurityEmergencyText("Merges are paused: a live key is in the public repo")).toBe(true);
    expect(isSecurityEmergencyText("Security: check an unusual login right now")).toBe(true);

    expect(opensWithSecurity("Security: unusual login on BOS-42")).toBe(true);
    expect(opensWithSecurity("**Security:** check BOS-42")).toBe(true);
    expect(opensWithSecurity("Boss Man: Security — rotate the key")).toBe(true);
    expect(opensWithSecurity("Security review of BOS-42 passed")).toBe(true);
    expect(opensWithSecurity("BOS-42: security review is waiting on your card")).toBe(false);
    expect(opensWithSecurity("Merges are stuck (no security issue)")).toBe(false);

    expect(opensWithSecurityAlert("Security: unusual login on BOS-42")).toBe(true);
    expect(opensWithSecurityAlert("**Security:** check BOS-42")).toBe(true);
    expect(opensWithSecurityAlert("**Security**: check BOS-42")).toBe(true);
    expect(opensWithSecurityAlert("Boss Man: Security — rotate the key")).toBe(true);
    expect(opensWithSecurityAlert("Security — unusual traffic")).toBe(true);
    expect(opensWithSecurityAlert("Security! Check the server")).toBe(true);
    expect(opensWithSecurityAlert("**Security!** Check the server")).toBe(true);
    expect(opensWithSecurityAlert("Security - unusual traffic")).toBe(true);
    expect(opensWithSecurityAlert("Security review of BOS-42 passed")).toBe(false);
    expect(opensWithSecurityAlert("Security review of BOS-42 is waiting on your card")).toBe(false);
    expect(opensWithSecurityAlert("Security-only tickets are paused")).toBe(false);
    expect(opensWithSecurityAlert("BOS-42: security review is waiting on your card")).toBe(false);
    expect(matchesSecurityEmergencyPattern("Security review of BOS-42 passed")).toBe(false);
    expect(matchesSecurityEmergencyPattern("Someone got into the server")).toBe(true);

    expect(isSecurityEmergencyText("GitHub CI is paused: the second account's token was refused")).toBe(false);
    expect(isSecurityEmergencyText("Merges are stuck — GitHub CI is failing")).toBe(false);
    expect(isSecurityEmergencyText("BOS-42 is still waiting on your approval")).toBe(false);
    expect(isSecurityEmergencyText("Someone else is reviewing BOS-42")).toBe(false);
    // Large repetitive non-matching strings stay linear-time and return false.
    expect(isSecurityEmergencyText(`${"key ".repeat(25_000)}done`)).toBe(false);
    expect(isSecurityEmergencyText(`${"someone ".repeat(15_000)}waiting`)).toBe(false);
    expect(opensWithSecurity(`${" ".repeat(100_000)}nothing`)).toBe(false);
    expect(opensWithSecurityAlert(`${" ".repeat(100_000)}nothing`)).toBe(false);
    expect(opensWithSecurityAlert(`Security${" ".repeat(100_000)}review`)).toBe(false);
  });

  it("recognises merges stuck/failing/CI-pause headlines and ignores good news or unrelated topics", () => {
    expect(isMergeOrCiSubject("Merges are stuck — GitHub CI is failing")).toBe(true);
    expect(isMergeOrCiSubject("Can't merge BOS-42 until GitHub restores the account")).toBe(true);
    expect(isMergeOrCiSubject("Merge queue is stalled on the shared gate fault")).toBe(true);
    expect(isMergeOrCiSubject("GitHub CI is paused on the second account's token")).toBe(true);
    expect(isMergeOrCiSubject("GitHub CI is paused: the second account's token was refused")).toBe(true);
    expect(isMergeOrCiSubject("13 merges held waiting on GitHub Actions")).toBe(true);

    expect(isMergeOrCiSubject("BOS-42 merged and is ready for the server update")).toBe(false);
    expect(isMergeOrCiSubject("Merges are moving again")).toBe(false);
    expect(isMergeOrCiSubject("BOS-42 is finished: the export button works")).toBe(false);
    expect(isMergeOrCiSubject("Monthly spend reached 80% of budget")).toBe(false);

    // Unrelated notices that mention a merge or pull request in passing must NOT match.
    expect(isMergeOrCiSubject("Your Anthropic account is suspended\nUsage stopped at 04:00; 12 merges went in before that.")).toBe(false);
    expect(isMergeOrCiSubject("Backups have failed twice tonight\nThe last merge was at 01:00")).toBe(false);
    expect(isMergeOrCiSubject("Monthly budget is nearly spent; agents are paused — should merges carry on?")).toBe(false);
    expect(isMergeOrCiSubject("A secret was found in a pull request and pushed to GitHub. Revoke it now; the run failed")).toBe(false);
    expect(isMergeOrCiSubject("Merges are fine, but the website is not loading and sign-up is blocked")).toBe(false);
    expect(isMergeOrCiSubject("Failed backup noticed while checking the merge queue")).toBe(false);
    expect(isMergeOrCiSubject("Staging deploy failed after a merge")).toBe(false);
    expect(isMergeOrCiSubject("GIT_CI_TOKEN leaked in a public log: revoke it now")).toBe(false);
    expect(isMergeOrCiSubject("A pull request leaked the deploy key; it is not revoked yet")).toBe(false);
  });
});

describe("ntfy push coverage (BOS-4266)", () => {
  it("criterion 1: holds CEO notify_owner page and automatic unasked-chat push when an open owner card covers the ticket, keeps the chat message, logs the covering card id, and attributes brief lines to Boss Man (CEO only)", async () => {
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
    expect(textOf(pageRes)).toContain(
      "If this is something the open card does not cover, such as a leak or an outage, send it again with stillNeeded saying why.",
    );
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
    c.setClock(plusMinutes(c.baseClock, 3));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 0, suppressed: 1 });
    expect(c.pushed).toHaveLength(0);

    // The chat message is still posted untouched, and marked handled so it won't retry.
    const [chatRow] = await c.db.select().from(ownerChatMessages).where(eq(ownerChatMessages.id, posted.id));
    expect(chatRow).toMatchObject({ text: `${ref} is still waiting for your approval in Decisions.` });
    expect(chatRow!.pushHandledAt).not.toBeNull();

    // Held pushes are logged in activity with the covering card id, attributed to Boss Man in the CEO's brief (not "owner"),
    // and kept out of non-CEO worker briefs.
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

    const ceoBrief = await buildBrief(c.db, {
      companyId: c.company.id,
      agentId: c.ceo.id,
      role: "ceo",
      since: plusMinutes(c.baseClock, -5),
      now: plusMinutes(c.baseClock, 4),
    });
    const heldLines = ceoBrief.split("\n").filter((l) => l.includes("Held ntfy push"));
    expect(heldLines.length).toBe(3);
    for (const line of heldLines) {
      expect(line).toContain("Boss Man");
      expect(line).not.toMatch(/^\s*-\s+\S+\s+owner\b/);
      expect(line).toContain(`covered by card ${card!.id}`);
    }

    // Assign the ticket to the worker and verify held-push rows (which can contain owner-chat headlines) stay out of worker briefs.
    await c.req("PATCH", `/api/tickets/${t.id}`, { assigneeAgentId: c.worker.id });
    const workerBrief = await buildBrief(c.db, {
      companyId: c.company.id,
      agentId: c.worker.id,
      role: "worker",
      since: plusMinutes(c.baseClock, -5),
      now: plusMinutes(c.baseClock, 4),
    });
    expect(workerBrief).not.toContain("Held ntfy push");

    // Once the card is answered, a new push about the ticket goes through.
    await c.db.update(decisions).set({ status: "answered", answer: "Approve" }).where(eq(decisions.id, card!.id));
    await c.message({ text: `${ref} is done now.`, createdAt: plusMinutes(c.baseClock, 5) });
    c.setClock(plusMinutes(c.baseClock, 8));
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
    c.setClock(plusMinutes(c.baseClock, 3));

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

  it("criterion 2: holds merge-stuck/CI-failure pushes while the GitHub CI pause is on, sends unrelated notices during the pause, and sends the held push once the pause ends", async () => {
    const c = await setup({ listen: true });
    const ceoClient = await c.mcp(c.ceo.id);

    // Activate GitHub CI pause (BOS-4238 / BOS-4254), which creates the settings row and the single pause card.
    await pauseCiToken(c.db, c.company.id, { status: 403, said: "Your account is suspended." }, c.getClock());
    const [pauseCard] = await c.db.select({ id: decisions.id }).from(decisions).where(eq(decisions.companyId, c.company.id));
    expect(pauseCard).toBeDefined();

    // 1. notify_owner pages about merges stuck or GitHub CI pause are held (including "second account's token was refused").
    const heldPage = await ceoClient.callTool({
      name: "notify_owner",
      arguments: {
        level: "page",
        title: "Merges are stuck",
        body: "Merges are failing because GitHub CI is paused on the second account.",
      },
    });
    expect(textOf(heldPage)).toContain(`covered by card ${pauseCard!.id} (GitHub CI pause)`);

    const heldTokenRefused = await ceoClient.callTool({
      name: "notify_owner",
      arguments: {
        level: "page",
        title: "GitHub CI is paused: the second account's token was refused",
        body: "Waiting on GitHub support to restore the account.",
      },
    });
    expect(textOf(heldTokenRefused)).toContain(`covered by card ${pauseCard!.id} (GitHub CI pause)`);
    expect(c.pushed).toHaveLength(0);

    // 2. Unasked chat push about merges stuck is also held.
    const chatHeld = await c.message({ text: "Merges are stuck until GitHub restores the second account." });
    c.setClock(plusMinutes(c.baseClock, 3));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 0, suppressed: 1 });
    expect(c.pushed).toHaveLength(0);
    const [keptChat] = await c.db.select().from(ownerChatMessages).where(eq(ownerChatMessages.id, chatHeld.id));
    expect(keptChat!.text).toBe("Merges are stuck until GitHub restores the second account.");

    // 3. Unrelated pages that happen to mention merges/pull requests in passing are STILL sent during the CI pause.
    const notHeldCases = [
      { title: "Your Anthropic account is suspended", body: "Usage stopped at 04:00; 12 merges went in before that." },
      { title: "Backups have failed twice tonight", body: "The last merge was at 01:00." },
      { title: "Monthly budget is nearly spent; agents are paused — should merges carry on?", body: "Budget is at 95%." },
      { title: "Merges are fine, but the website is not loading and sign-up is blocked", body: "502 from nginx." },
      { title: "Staging deploy failed after a merge", body: "Container exited 137." },
      { title: "Failed backup noticed while checking the merge queue", body: "Backup job exited 1." },
    ];
    for (const tc of notHeldCases) {
      const res = await ceoClient.callTool({ name: "notify_owner", arguments: { level: "page", title: tc.title, body: tc.body } });
      expect(textOf(res)).toBe("Sent as a page.");
    }
    expect(c.pushed).toHaveLength(notHeldCases.length);

    // 4. End the GitHub CI pause: the exact same merge-stuck push is now sent.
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
    expect(c.pushed).toHaveLength(notHeldCases.length + 1);

    // Chat push with the same subject after the pause ends is also sent.
    await c.message({ text: "Merges are stuck until GitHub restores the second account.", createdAt: plusMinutes(c.baseClock, 4) });
    c.setClock(plusMinutes(c.baseClock, 7));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1, suppressed: 0 });
    expect(c.pushed).toHaveLength(notHeldCases.length + 2);

    await ceoClient.close();
  });

  it("holds merge-stuck pushes only for owner-tier shared gate-fault cards (never CEO or Scrum Master cards) and sends once closed", async () => {
    const c = await setup();

    // 1. A CEO-tier shared gate-fault card the owner has never seen does NOT hold owner pushes.
    const [ceoFault] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        tier: "ceo",
        status: "open",
        question: "Shared check failure on main (CEO tier).",
        options: ["Got it"],
        recommendedOption: "Got it",
        context: { type: "question", decisionsKind: "alert:fault", fault: { kind: "shared-check-failure", key: "ci/build" } },
      })
      .returning();

    // 2. An owner-tier card still parked on an earlier alert-ladder rung (ceo / scrum_master) also does NOT hold owner pushes.
    const [ladderCeoFault] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        tier: "owner",
        status: "open",
        question: "Shared check failure parked on CEO rung.",
        options: ["Got it"],
        recommendedOption: "Got it",
        context: {
          type: "question",
          decisionsKind: "alert:fault_owner",
          ladder: { rung: "ceo", hops: [{ to: "ceo", at: c.baseClock.toISOString(), why: "first rung" }] },
          fault: { kind: "shared-check-failure", key: "ci/build" },
        },
      })
      .returning();

    const [ladderSmFault] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        tier: "owner",
        status: "open",
        question: "Shared check failure parked on Scrum Master rung.",
        options: ["Got it"],
        recommendedOption: "Got it",
        context: {
          type: "question",
          decisionsKind: "alert:fault_owner",
          ladder: { rung: "scrum_master", hops: [{ to: "scrum_master", at: c.baseClock.toISOString(), why: "first rung" }] },
          fault: { kind: "shared-check-failure", key: "ci/build" },
        },
      })
      .returning();

    const notHeldYet = await c.notes.notify({
      companyId: c.company.id,
      agentId: c.ceo.id,
      level: "page",
      title: "Merge checks are failing",
      body: "Several branches cannot merge because the merge gate check keeps failing.",
      link: `#/merge-queue/${c.company.id}`,
    });
    expect(notHeldYet?.pushHeldReason).toBeUndefined();
    expect(c.pushed).toHaveLength(1);

    // Withdraw the non-owner cards and raise an owner-rung shared gate-fault card.
    await c.db.update(decisions).set({ status: "withdrawn" }).where(eq(decisions.id, ceoFault!.id));
    await c.db.update(decisions).set({ status: "withdrawn" }).where(eq(decisions.id, ladderCeoFault!.id));
    await c.db.update(decisions).set({ status: "withdrawn" }).where(eq(decisions.id, ladderSmFault!.id));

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
    expect(c.pushed).toHaveLength(1);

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
    expect(c.pushed).toHaveLength(2);
  });

  it("criterion 3: never holds a push for a new owner-only card that blocks work, a server-unusable/infra emergency, or a security emergency (on both notify_owner and owner chat)", async () => {
    const c = await setup({ listen: true });
    await c.req("PUT", "/api/notification-settings", { ...SETTINGS, phonePush: "all" });
    const t = await c.createTicket("Button colour tweak");
    const ref = `BOS-${t.number}`;

    // Existing unrelated open owner card C1 already covers the ticket, and GitHub CI pause is also active.
    const [existingCard] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        tier: "owner",
        status: "open",
        question: `Approve the button colour for ${ref}?`,
        options: ["Yes", "No"],
        recommendedOption: "Yes",
        context: { type: "question", ticketId: t.id },
      })
      .returning();
    await c.notes.syncDecisions();
    const pushesBefore = c.pushed.length;

    await pauseCiToken(c.db, c.company.id, { status: 403, said: "Your account is suspended." }, c.getClock());

    // Sanity check: an ordinary CEO notify_owner page on the same ticket IS held by existingCard, and "Merges are stuck" is held by CI pause.
    const ceoClient = await c.mcp(c.ceo.id);
    const heldNormal = await ceoClient.callTool({
      name: "notify_owner",
      arguments: { level: "page", title: `Status update on ${ref}`, body: "Still waiting.", ticketId: t.id },
    });
    expect(textOf(heldNormal)).toContain(`covered by card ${existingCard!.id}`);
    const heldMerges = await ceoClient.callTool({
      name: "notify_owner",
      arguments: { level: "page", title: "Merges are stuck", body: "Waiting on GitHub CI." },
    });
    expect(textOf(heldMerges)).toContain("GitHub CI pause");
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

    await c.req("PUT", "/api/notification-settings", { ...SETTINGS, phonePush: "urgent" });
    await c.notes.syncDecisions();
    const blockingPushes = c.pushed.slice(pushesBefore).filter((p) => String(p.body.message).includes("Grant the production secret"));
    expect(blockingPushes).toHaveLength(1);

    // 2. Server-unusable & infra emergencies naming the covered ticket (during CI pause) are STILL pushed on notify_owner.
    const countBeforePages = c.pushed.length;
    const infraPages = [
      { title: `Server is unusable while working on ${ref}`, body: "Database disk is full and Boss Man cannot start.", ticketId: t.id },
      { title: `The server has been down since 03:00 (${ref})`, body: "Boss Man will not start after the update.", ticketId: t.id },
      { title: `The disk is 99% full (${ref})`, body: "Runner crashed with database connection refused.", ticketId: t.id },
    ];
    for (const p of infraPages) {
      const res = await ceoClient.callTool({ name: "notify_owner", arguments: { level: "page", ...p } });
      expect(textOf(res)).toBe("Sent as a page.");
    }
    expect(c.pushed).toHaveLength(countBeforePages + infraPages.length);

    // 3. Security emergencies (leaked secrets / break-ins, including plain wordings) are NEVER held on notify_owner,
    // even with an unrelated open card on the ticket AND CI pause on.
    const securityMessages = [
      { title: `Live API key exposed in the public repo: revoke it now (${ref})`, ticketId: t.id },
      { title: `Security: someone outside can sign in without a password (${ref})`, ticketId: t.id },
      { title: "GIT_CI_TOKEN leaked in a public log: revoke it now" },
      { title: "A pull request leaked the deploy key; it is not revoked yet" },
      { title: "A secret was found in a pull request and pushed to GitHub. Revoke it now; the run failed" },
      { title: "Someone got into the server", ticketId: t.id },
      { title: "Someone outside got in", ticketId: t.id },
      { title: "We have been hacked", ticketId: t.id },
      { title: "Anyone can sign in to Boss Man", ticketId: t.id },
      { title: "Your GitHub token is visible in a public log", ticketId: t.id },
      { title: "The Stripe key is in the public repo: rotate it now", ticketId: t.id },
      { title: "Merges are stopped: someone got into the runner" },
      { title: "Merges are paused: a live key is in the public repo" },
      { title: "Boss Man is not responding", ticketId: t.id },
    ];
    const countBeforeSec = c.pushed.length;
    for (const sm of securityMessages) {
      const res = await ceoClient.callTool({
        name: "notify_owner",
        arguments: { level: "page", title: sm.title, body: "Act immediately.", ...(sm.ticketId ? { ticketId: sm.ticketId } : {}) },
      });
      expect(textOf(res)).toBe("Sent as a page.");
    }
    expect(c.pushed).toHaveLength(countBeforeSec + securityMessages.length);

    // 4. Security emergencies and infra emergencies (including all 7 plain-wording lines) are ALSO never held on the automatic owner-chat push path.
    let chatAt = plusMinutes(c.baseClock, 10);
    for (const text of [
      `Live API key exposed in the public repo: revoke it now (${ref})`,
      `Security: someone outside can sign in without a password (${ref})`,
      "GIT_CI_TOKEN leaked in a public log: revoke it now",
      "A pull request leaked the deploy key; it is not revoked yet",
      `The server has been down since 03:00 (${ref})`,
      `Someone got into the server (${ref})`,
      `Someone outside got in (${ref})`,
      `We have been hacked (${ref})`,
      `Anyone can sign in to Boss Man (${ref})`,
      `Your GitHub token is visible in a public log (${ref})`,
      `The Stripe key is in the public repo: rotate it now (${ref})`,
      "Merges are stopped: someone got into the runner",
      "Merges are paused: a live key is in the public repo",
      `Boss Man is not responding (${ref})`,
    ]) {
      const before = c.pushed.length;
      await c.message({ text, createdAt: chatAt });
      chatAt = plusMinutes(chatAt, 3);
      c.setClock(chatAt);
      expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1, suppressed: 0 });
      expect(c.pushed).toHaveLength(before + 1);
      expect(c.pushed.at(-1)!.body.message).toBe(text);
    }

    // 5. A system server-unusable page (e.g. runner offline) is also STILL pushed.
    const countBeforeSys = c.pushed.length;
    await c.notes.notify({
      companyId: null,
      agentId: null,
      level: "page",
      title: "Boss Man Co's runner is offline",
      body: "It has been offline for 5+ minutes.",
      link: "#/settings",
    });
    expect(c.pushed).toHaveLength(countBeforeSys + 1);

    await ceoClient.close();
  });

  it("isolates push coverage strictly per company (Company B's open card, CI pause or fault card never holds Company A's pushes)", async () => {
    const c = await setup();

    // Create Company B with its own project, ticket, open owner card, CI pause, and owner-tier shared gate-fault card.
    const companyB = (await c.req("POST", "/api/companies", { name: "Other Co" })).json() as {
      company: { id: string };
      ceo: { id: string };
    };
    await c.req("PATCH", `/api/companies/${companyB.company.id}`, { ticketPrefix: "BOS" });
    const projectB = (await c.req("POST", `/api/companies/${companyB.company.id}/projects`, { name: "Other App" })).json() as { id: string };
    const ticketB = await c.createTicket("Other Co ticket", projectB.id);
    const ticketA = await c.createTicket("Company A ticket");

    await c.db.insert(decisions).values({
      companyId: companyB.company.id,
      kind: "question",
      tier: "owner",
      status: "open",
      question: "Other Co open owner card",
      options: ["Yes", "No"],
      recommendedOption: "Yes",
      context: { type: "question", ticketId: ticketB.id },
    });
    await pauseCiToken(c.db, companyB.company.id, { status: 403, said: "Your account is suspended." }, c.getClock());
    await c.db.insert(decisions).values({
      companyId: companyB.company.id,
      kind: "question",
      tier: "owner",
      status: "open",
      question: "Other Co shared gate-fault card",
      options: ["Got it"],
      recommendedOption: "Got it",
      context: { type: "question", decisionsKind: "alert:fault_owner", fault: { kind: "shared-check-failure", key: "ci/build" } },
    });

    // Company A pushes about merges stuck AND about its own ticket (with the same number BOS-1) AND even mentions Company B's ticket link: none are held.
    const page1 = await c.notes.notify({
      companyId: c.company.id,
      agentId: c.ceo.id,
      level: "page",
      title: "Merges are stuck — GitHub CI is failing",
      body: `Checking BOS-${ticketA.number} and #/tickets/${ticketB.id}`,
      link: `#/tickets/${ticketA.id}`,
      ticketId: ticketA.id,
    });
    expect(page1?.pushHeldReason).toBeUndefined();
    expect(c.pushed).toHaveLength(1);

    await c.message({ text: `Merges are stuck for BOS-${ticketA.number} (#/tickets/${ticketB.id}).` });
    c.setClock(plusMinutes(c.baseClock, 3));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1, suppressed: 0 });
    expect(c.pushed).toHaveLength(2);
  });

  it("does not let a suppressed urgent chat message wake a non-urgent message during quiet hours", async () => {
    const c = await setup();
    await c.req("PUT", "/api/notification-settings", { ...SETTINGS, quietHours: { start: "00:00", end: "08:00", timeZone: "UTC" } });
    const quietStart = utcTodayAt(3, 0);
    c.setClock(quietStart);
    await pauseCiToken(c.db, c.company.id, { status: 403, said: "Your account is suspended." }, c.getClock());

    await c.message({ text: "Nightly summary: 2 tickets closed." });
    await c.message({ text: "Urgent: merges are stuck because GitHub CI is paused." });

    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 0, held: 1, suppressed: 1 });
    expect(c.pushed).toHaveLength(0);

    // At 08:01 UTC the non-urgent summary goes out normally.
    c.setClock(utcTodayAt(8, 1));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1, held: 0, suppressed: 0 });
    expect(c.pushed).toHaveLength(1);
    expect(c.pushed[0]!.body.message).toBe("Nightly summary: 2 tickets closed.");
  });

  it("lets notify_owner bypass coverage with stillNeeded (logging the reason) and never holds owner chat messages opening with Security", async () => {
    const c = await setup({ listen: true });
    const t = await c.createTicket("Button colour tweak");
    const ref = `BOS-${t.number}`;

    const [openCard] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        tier: "owner",
        status: "open",
        question: `Approve the button colour for ${ref}?`,
        options: ["Yes", "No"],
        recommendedOption: "Yes",
        context: { type: "question", ticketId: t.id },
      })
      .returning();
    await pauseCiToken(c.db, c.company.id, { status: 403, said: "Your account is suspended." }, c.getClock());

    const workerClient = await c.mcp(c.worker.id);

    // 1. An ordinary page naming the ticket is held and tells the agent how to send an uncovered emergency with stillNeeded.
    const firstTry = await workerClient.callTool({
      name: "notify_owner",
      arguments: {
        level: "page",
        title: `Unusual billing spike noticed on ${ref}`,
        body: "Charge rate jumped 10x in five minutes.",
        ticketId: t.id,
      },
    });
    expect(textOf(firstTry)).toContain(`phone push held (covered by card ${openCard!.id})`);
    expect(textOf(firstTry)).toContain(
      "If this is something the open card does not cover, such as a leak or an outage, send it again with stillNeeded saying why.",
    );
    expect(c.pushed).toHaveLength(0);

    // 2. Resending the exact same page with stillNeeded skips the coverage check, delivers the push, and logs the reason.
    const secondTry = await workerClient.callTool({
      name: "notify_owner",
      arguments: {
        level: "page",
        title: `Unusual billing spike noticed on ${ref}`,
        body: "Charge rate jumped 10x in five minutes.",
        ticketId: t.id,
        stillNeeded: "Billing runaway is unrelated to the open button colour card",
      },
    });
    expect(textOf(secondTry)).toBe("Sent as a page.");
    expect(c.pushed).toHaveLength(1);
    expect(c.pushed[0]!.body.title).toBe(`Unusual billing spike noticed on ${ref}`);

    // 3. Resending a merge-headline page during CI pause with stillNeeded also goes through.
    const heldMerge = await workerClient.callTool({
      name: "notify_owner",
      arguments: { level: "page", title: "Merges are stuck", body: "Still paused." },
    });
    expect(textOf(heldMerge)).toContain("GitHub CI pause");
    expect(c.pushed).toHaveLength(1);

    const bypassMerge = await workerClient.callTool({
      name: "notify_owner",
      arguments: {
        level: "page",
        title: "Merges are stuck",
        body: "Different cause: production repository permissions were altered.",
        stillNeeded: "Repo permissions changed outside the CI pause",
      },
    });
    expect(textOf(bypassMerge)).toBe("Sent as a page.");
    expect(c.pushed).toHaveLength(2);

    // Both stillNeeded bypasses are logged with the agent's reason and visible in the CEO's brief (not worker briefs).
    const bypassRows = await c.db.select().from(activity).where(eq(activity.kind, PUSH_COVERAGE_BYPASSED_KIND));
    expect(bypassRows).toHaveLength(2);
    expect(bypassRows.map((r) => (r.detail as { stillNeeded: string }).stillNeeded).sort()).toEqual([
      "Billing runaway is unrelated to the open button colour card",
      "Repo permissions changed outside the CI pause",
    ]);
    for (const r of bypassRows) expect(r.agentId).toBe(c.worker.id);

    const ceoBrief = await buildBrief(c.db, {
      companyId: c.company.id,
      agentId: c.ceo.id,
      role: "ceo",
      since: plusMinutes(c.baseClock, -5),
      now: plusMinutes(c.baseClock, 5),
    });
    expect(ceoBrief).toContain("Penfold");
    expect(ceoBrief).toContain("Sent ntfy push with stillNeeded");

    const workerBrief = await buildBrief(c.db, {
      companyId: c.company.id,
      agentId: c.worker.id,
      role: "worker",
      since: plusMinutes(c.baseClock, -5),
      now: plusMinutes(c.baseClock, 5),
    });
    expect(workerBrief).not.toContain("Sent ntfy push with stillNeeded");

    // 4. Owner chat: a message whose first line opens with "Security" is never held (even with novel wording, open card,
    // active CI pause, and quiet hours), while a message mentioning "security" mid-sentence is still held.
    await c.req("PUT", "/api/notification-settings", { ...SETTINGS, quietHours: { start: "00:00", end: "08:00", timeZone: "UTC" } });
    c.setClock(utcTodayAt(3, 0));
    await c.message({ text: `Security: check unusual webhook traffic on ${ref}`, createdAt: utcTodayAt(3, 0) });
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1, suppressed: 0 });
    expect(c.pushed).toHaveLength(3);
    expect(c.pushed[2]!.body.message).toBe(`Security: check unusual webhook traffic on ${ref}`);

    await c.message({ text: `**Security:** merges stopped for an unknown reason`, createdAt: utcTodayAt(3, 1) });
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1, suppressed: 0 });
    expect(c.pushed).toHaveLength(4);
    expect(c.pushed[3]!.body.message).toBe("**Security:** merges stopped for an unknown reason");

    // Mid-sentence "security" on a covered ticket is still held (outside quiet hours).
    c.setClock(utcTodayAt(12, 0));
    await c.message({ text: `${ref}: security docs are still waiting on your card.`, createdAt: utcTodayAt(12, 0) });
    c.setClock(utcTodayAt(12, 3));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 0, suppressed: 1 });
    expect(c.pushed).toHaveLength(4);

    await workerClient.close();
  });

  it("holds routine chat messages opening with Security during quiet hours and batching, while Security: alerts and real emergencies go through", async () => {
    const c = await setup();
    const t = await c.createTicket("Audit check");
    const ref = `BOS-${t.number}`;

    // Open owner card covering the ticket: routine "Security ..." messages still skip coverage once quiet hours end.
    await c.db.insert(decisions).values({
      companyId: c.company.id,
      kind: "question",
      tier: "owner",
      status: "open",
      question: `Approve the audit scope for ${ref}?`,
      options: ["Yes", "No"],
      recommendedOption: "Yes",
      context: { type: "question", ticketId: t.id },
    });
    await c.req("PUT", "/api/notification-settings", { ...SETTINGS, quietHours: { start: "00:00", end: "08:00", timeZone: "UTC" } });

    // 1. During quiet hours, routine messages starting with "Security" are held and do not wake the owner.
    const quietAt = utcTodayAt(3, 0);
    c.setClock(quietAt);
    await c.message({ text: `Security review of ${ref} passed`, createdAt: quietAt });
    await c.message({ text: `Security review of ${ref} is waiting on your card`, createdAt: plusMinutes(quietAt, 1) });
    await c.message({ text: "Security-only tickets are paused", createdAt: plusMinutes(quietAt, 2) });
    c.setClock(plusMinutes(quietAt, 5));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 0, held: 3, suppressed: 0 });
    expect(c.pushed).toHaveLength(0);

    // 2. Once quiet hours end, those messages are pushed (still never suppressed by coverage because opensWithSecurity stays true).
    c.setClock(utcTodayAt(8, 1));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1, held: 0, suppressed: 0 });
    expect(c.pushed).toHaveLength(1);

    // 3. Outside quiet hours, a routine "Security ..." message still waits for the 2-minute batch window.
    const midday = utcTodayAt(12, 0);
    c.setClock(midday);
    await c.message({ text: `Security review of ${ref} passed`, createdAt: midday });
    c.setClock(plusMinutes(midday, 1));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 0, held: 1, suppressed: 0 });
    expect(c.pushed).toHaveLength(1);
    c.setClock(plusMinutes(midday, 3));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1, held: 0, suppressed: 0 });
    expect(c.pushed).toHaveLength(2);

    // 4. During quiet hours, "Security:" / "Security —" / "Security!" alerts and real security emergencies break through immediately.
    let nextQuiet = plusMinutes(utcTodayAt(3, 0), 24 * 60);
    for (const urgentText of [
      `Security: unusual login detected on ${ref}`,
      `**Security** — check webhook traffic on ${ref}`,
      `Boss Man: Security! Rotate the deploy key`,
      "Someone got into the server",
    ]) {
      const before = c.pushed.length;
      c.setClock(nextQuiet);
      await c.message({ text: urgentText, createdAt: nextQuiet });
      expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1, held: 0, suppressed: 0 });
      expect(c.pushed).toHaveLength(before + 1);
      expect(c.pushed.at(-1)!.body.message).toBe(urgentText);
      nextQuiet = plusMinutes(nextQuiet, 1);
    }
  });
});
