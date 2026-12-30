// BOS-1171: Blocked is for every kind of wait. set_ticket_state blocked accepts a waits-on ticket, an open card (plan
// cards too) and a blocked_until date (DR-080: at most 3 days); a plan card moves its ticket to Blocked by itself; and
// blocked tickets never count toward the in-progress limits. DR-080 (BOS-3108): a merged ticket with after-merge checks
// left is refused Blocked and watches in Watching instead.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq, isNull } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { WATCH_DAILY_CHECKS, type RunnerCommand, type RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, decisions, runners, runs, settings, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { agentWipCount } from "../src/services/agent-wip.js";
import { wakeWatchers } from "../src/services/watch-triggers.js";
import { MERGED_BLOCKED_REFUSAL } from "../src/services/watching-state.js";
import { RECEIPT_REFUSAL } from "../src/services/host-fact-gate.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup(limits: { agent?: number } = {}) {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0, answerBatchMs: 0, ...limits }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const clients: Client[] = [];
  ctx = { close: async () => (await Promise.all(clients.map((c) => c.close().catch(() => undefined))), await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json();
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json();
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json();
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json();
  const [runner] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true));
  let seq = 0;
  const emit = (event: RunnerEvent) => built.runners.ingest(runner!, { seq: ++seq, at: new Date().toISOString(), event });
  const ticket = async (fields: Record<string, unknown> = {}) => (await req("POST", `/api/projects/${project.id}/tickets`, { title: `Work ${randomUUID().slice(0, 4)}`, assigneeAgentId: worker.id, ...fields })).json() as { id: string };
  const put = async (id: string, patch: Partial<typeof tickets.$inferInsert>) => {
    await db.update(tickets).set(patch).where(eq(tickets.id, id));
    await db.delete(wakes).where(eq(wakes.ticketId, id));
  };
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  const block = async (c: Client, ticketId: string, extra: Record<string, unknown> = {}) =>
    textOf(await c.callTool({ name: "set_ticket_state", arguments: { ticketId, state: "blocked", summary: "Waiting.", ...extra } }));
  // DR-080 (BOS-3108): a merged ticket's watch is recorded with state watching, never blocked.
  // BOS-3707: a watch names a trigger or an outside reason; a call with neither (and no watching_for to refuse on) gets an outside reason here, so the tests of other rules keep their own shape.
  const watch = async (c: Client, ticketId: string, extra: Record<string, unknown> = {}) =>
    textOf(await c.callTool({ name: "set_ticket_state", arguments: { ticketId, state: "watching", summary: "Watching.", ...(extra.watch_trigger || extra.watch_outside || (extra.watch_until && !extra.watching_for) ? {} : { ...(extra.watching_for ? {} : { watching_for: "a panel only the owner can open" }), watch_outside: "a panel only the owner can open" }), ...extra } }));
  const watchRaw = async (c: Client, ticketId: string, extra: Record<string, unknown> = {}) =>
    textOf(await c.callTool({ name: "set_ticket_state", arguments: { ticketId, state: "watching", summary: "Watching.", ...extra } }));
  return { ...built, db, req, company, ceo, worker, project, sent, emit, ticket, put, row, mcp, block, watch, watchRaw, runnerId: reg.runnerId as string };
}

const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString();

describe("Blocked accepts every kind of wait (BOS-1171)", () => {
  it("refuses a ticket with nothing it waits on, and the message lists the accepted waits", async () => {
    const c = await setup();
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress" });
    const msg = await c.block(await c.mcp(c.worker.id), t.id);
    expect(msg).toMatch(/waits on another ticket/);
    expect(msg).toMatch(/plan card included/);
    expect(msg).toMatch(/blocked_until/);
    // DR-080: a date at most 3 days ahead, and merged work is never Blocked (it is in Watching).
    expect(msg).toMatch(/at most 3 days away/);
    expect(msg).toMatch(/Watching/);
    expect((await c.row(t.id)).systemState).toBe("in_progress");
  });

  it("accepts a known date (blocked_until with blocked_reason)", async () => {
    const c = await setup();
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress" });
    expect(await c.block(await c.mcp(c.worker.id), t.id, { blocked_until: tomorrow(), blocked_reason: "72h of data" })).toContain("is now blocked");
    const r = await c.row(t.id);
    expect(r.systemState).toBe("blocked");
    expect(r.blockedUntilReason).toBe("72h of data");
  });

  // DR-080: a date holds a ticket in Blocked for at most 3 days; a longer wait is refused and pointed at Backlog's re-check date.
  it("refuses a Blocked date more than 3 days ahead and points at Backlog, which still takes it", async () => {
    const c = await setup();
    const agent = await c.mcp(c.worker.id);
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress" });
    const far = new Date(Date.now() + 5 * 86_400_000).toISOString();
    expect(await c.block(agent, t.id, { blocked_until: far, blocked_reason: "five days of data" })).toMatch(/at most 3 days ahead.*backlog/);
    expect((await c.row(t.id)).systemState).toBe("in_progress");
    const parked = textOf(await agent.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "backlog", summary: "Re-check when the data is in.", blocked_until: far, blocked_reason: "five days of data" } }));
    expect(parked).toContain("is now backlog");
    expect((await c.row(t.id)).blockedUntil?.toISOString()).toBe(far);
  });

  it("accepts an open card on the ticket, a plan card included, even when it is not linked", async () => {
    const c = await setup();
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress" });
    await c.db.insert(decisions).values({ companyId: c.company.id, kind: "approval", question: "Plan?", options: ["Approve plan", "Keep planning"], recommendedOption: "Approve plan", tier: "ceo", context: { type: "permission", plan: true, ticketId: t.id, runnerId: randomUUID(), runId: randomUUID(), requestId: "r1" } });
    expect(await c.block(await c.mcp(c.worker.id), t.id)).toContain("is now blocked");
    expect((await c.row(t.id)).systemState).toBe("blocked");
  });

  // BOS-1907 criterion 2: the agent records a watch (one line and an end date) when it moves a merged ticket to Blocked.
  it("records a watch on a merged ticket, refuses one on an unmerged ticket or without a future date", async () => {
    const c = await setup();
    const agent = await c.mcp(c.worker.id);
    const crit = [{ text: "A week of real use shows no new alerts", after: "merge" as const }];
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress", mergeCommit: "d".repeat(40), mergedAt: new Date(), acceptanceCriteria: crit });
    const until = new Date(Date.now() + 7 * 86_400_000).toISOString();
    // DR-080: Blocked is refused for merged work; the watch goes with state watching.
    expect(await c.block(agent, t.id, { blocked_until: tomorrow(), blocked_reason: "y" })).toMatch(/never waits in Blocked/);
    expect(await c.watch(agent, t.id, { watching_for: "a week with no new stuck alerts", watch_until: until })).toContain("is now watching");
    const r = await c.row(t.id);
    expect(r.systemState).toBe("watching");
    expect(r.watchingFor).toBe("a week with no new stuck alerts");
    expect(r.watchUntil?.toISOString()).toBe(until);
    // Already Watching: a new line replaces the watch.
    expect(await c.watch(agent, t.id, { watching_for: "two weeks, not one", watch_until: until })).toContain("is now watching");
    expect((await c.row(t.id)).watchingFor).toBe("two weeks, not one");
    // Open-ended: only the line; the end date stays empty and the 14-day default applies (shared watchEndsAt).
    const open = await c.ticket();
    await c.put(open.id, { systemState: "in_progress", mergeCommit: "e".repeat(40), mergedAt: new Date(), acceptanceCriteria: crit });
    expect(await c.watch(agent, open.id, { watching_for: "the nightly job" })).toContain("is now watching");
    expect((await c.row(open.id)).watchUntil).toBeNull();
    // Refused: not merged (Watching is Boss Man's state for merged work), a watch with Blocked, a past date, a date without a line.
    const plain = await c.ticket();
    expect(await c.watch(agent, plain.id, { watching_for: "x" })).toMatch(/Only Boss Man puts a ticket in Watching/);
    expect(await c.block(agent, plain.id, { watching_for: "x", blocked_until: tomorrow(), blocked_reason: "y" })).toMatch(/only go with state watching/);
    // test-lines-ok: a date one second in the past is refused however slow the machine is
    expect(await c.watch(agent, t.id, { watching_for: "x", watch_until: new Date(Date.now() - 1000).toISOString() })).toMatch(/must be in the future/);
    expect(await c.watch(agent, t.id, { watch_until: until })).toMatch(/goes with watching_for/);
  });

  // BOS-2863: a watch on an event ends 7 days after go-live; later needs a reason, earlier is fine, a duration watch keeps 14 days.
  it("a hand watch on an event defaults to 7 days from go-live; a later date needs a reason", async () => {
    const c = await setup();
    const agent = await c.mcp(c.worker.id);
    const day = 86_400_000;
    const liveAt = new Date(Date.now() - 1 * day);
    const merged = { systemState: "in_progress" as const, mergeCommit: "d".repeat(40), mergedAt: liveAt, liveAt, acceptanceCriteria: [{ text: "On the next real server update the card closes", after: "merge" as const }] };
    const t = await c.ticket();
    await c.put(t.id, merged);
    const reply = await c.watch(agent, t.id, { watching_for: "the next real server update", watch_trigger: "server_update" });
    expect(reply).toContain("ends 7 days after go-live");
    expect((await c.row(t.id)).watchUntil?.getTime()).toBe(liveAt.getTime() + 7 * day);
    const later = new Date(Date.now() + 20 * day).toISOString();
    const t2 = await c.ticket();
    await c.put(t2.id, merged);
    expect(await c.watch(agent, t2.id, { watching_for: "the next real server update", watch_trigger: "server_update", watch_until: later })).toMatch(/watch_until_reason/);
    expect(await c.watch(agent, t2.id, { watching_for: "the next real server update", watch_trigger: "server_update", watch_until: later, watch_until_reason: "updates only ship monthly" })).toContain("is now watching");
    expect((await c.row(t2.id)).watchUntil?.toISOString()).toBe(later);
    const earlier = new Date(Date.now() + 2 * day).toISOString();
    const t3 = await c.ticket();
    await c.put(t3.id, merged);
    expect(await c.watch(agent, t3.id, { watching_for: "the next real server update", watch_trigger: "server_update", watch_until: earlier })).toContain("is now watching");
    // A duration watch keeps the 14-day default (no date stored).
    const t4 = await c.ticket();
    await c.put(t4.id, merged);
    expect(await c.watch(agent, t4.id, { watching_for: "a week of real use with no new stuck alerts" })).toContain("is now watching");
    expect((await c.row(t4.id)).watchUntil).toBeNull();
  });

  // BOS-2967: a check ticket never merges; it may watch an event once the build it checks is merged and live, ending
  // 7 days after that build's go-live, it is woken by the trigger, and parking it so never counts as "parked by date".
  it("a check ticket watches an event for its live build, is woken by it, and is never parked by date", async () => {
    const c = await setup();
    const agent = await c.mcp(c.worker.id);
    const day = 86_400_000;
    const liveAt = new Date(Date.now() - 2 * day);
    const build = await c.ticket();
    await c.put(build.id, { systemState: "done", mergeCommit: "e".repeat(40), mergedAt: liveAt, liveAt, acceptanceCriteria: [{ text: "On the next real server update the card closes", after: "merge" as const }] });
    const check = await c.ticket();
    await c.put(check.id, { systemState: "in_progress", noCode: true, checksTicketId: build.id, checksCriterion: 1 });
    const watch = { watching_for: "the next real server update", watch_trigger: "server_update" };

    // Not a check ticket and not merged: still refused.
    const plain = await c.ticket();
    await c.put(plain.id, { systemState: "in_progress" });
    expect(await c.watch(agent, plain.id, watch)).toMatch(/Only Boss Man puts a ticket in Watching/);
    // The build not merged yet (not a watch: DR-080 refuses Watching), or merged and waiting for go-live: refused with the reason.
    await c.put(build.id, { mergeCommit: null });
    expect(await c.watch(agent, check.id, watch)).toMatch(/Only Boss Man puts a ticket in Watching/);
    await c.put(build.id, { mergeCommit: "e".repeat(40), liveAt: null, goLiveWait: "server" });
    expect(await c.watch(agent, check.id, watch)).toMatch(/not live yet/);
    await c.put(build.id, { liveAt, goLiveWait: null });

    const reply = await c.watch(agent, check.id, watch);
    expect(reply).toContain("is now watching");
    expect(reply).toContain("ends 7 days after go-live");
    const r = await c.row(check.id);
    expect(r.systemState).toBe("watching");
    expect(r.watchTrigger).toBe("server_update");
    expect(r.watchUntil?.getTime()).toBe(liveAt.getTime() + 7 * day);

    const woken: string[] = [];
    const notify = async (_agentId: string, input: { ticketId: string; reason: string; note: string }) => (woken.push(input.ticketId), { status: "queued" });
    expect(await wakeWatchers(c.db, notify, "server_update", "update")).toBe(1);
    expect(woken).toEqual([check.id]);

    // DR-080: a check of a merged build is never parked in Blocked by date (it watches), so no "parked by date" count builds up.
    for (let i = 0; i < 3; i++) {
      await c.put(check.id, { systemState: "in_progress" });
      expect(await c.block(agent, check.id, { blocked_until: tomorrow(), blocked_reason: "re-read tomorrow" })).toMatch(/never waits in Blocked/);
    }
    const kinds = (await c.db.select({ kind: activity.kind }).from(activity).where(eq(activity.ticketId, check.id))).map((a) => a.kind);
    expect(kinds).not.toContain("date_park");
    expect(kinds).not.toContain("date_park_alert");
  });

  // BOS-3707: a watch names the event that wakes it or one outside reason; with neither the move is refused, and the words never wake it.
  it("refuses a watch that names neither a trigger nor an outside reason, and a move into Watching with neither", async () => {
    const c = await setup();
    const agent = await c.mcp(c.worker.id);
    const merged = { systemState: "in_progress" as const, mergeCommit: "d".repeat(40), mergedAt: new Date(), acceptanceCriteria: [{ text: "A week of real use shows no new alerts", after: "merge" as const }] };
    const t = await c.ticket();
    await c.put(t.id, merged);
    // The words of a watch, even "the next real update", name nothing Boss Man records.
    const refused = await c.watchRaw(agent, t.id, { watching_for: "the next real update" });
    expect(refused).toMatch(/A watch names what wakes it/);
    expect(refused).toContain("or with watch_outside");
    // A move into Watching with no watching_for at all is refused the same way.
    expect(await c.watchRaw(agent, t.id)).toMatch(/A watch names what wakes it/);
    expect((await c.row(t.id)).systemState).toBe("in_progress");
    // Both, or an outside reason with no line, are refused too.
    expect(await c.watchRaw(agent, t.id, { watching_for: "x", watch_trigger: "server_update", watch_outside: "a panel only the owner can open" })).toMatch(/not both/);
    expect(await c.watchRaw(agent, t.id, { watch_outside: "a panel only the owner can open" })).toMatch(/goes with watching_for/);
    expect(await c.watchRaw(agent, t.id, { watching_for: "x", watch_outside: "two\nlines" })).toMatch(/one line/);
    // An outside reason is stored and moves the ticket.
    expect(await c.watchRaw(agent, t.id, { watching_for: "the owner's own panel", watch_outside: "a panel only the owner can open" })).toContain("is now watching");
    const r = await c.row(t.id);
    expect([r.systemState, r.watchOutside, r.watchTrigger]).toEqual(["watching", "a panel only the owner can open", null]);
    // Already in Watching, a note-only call keeps the watch it has.
    expect(await c.watchRaw(agent, t.id)).toContain("is now watching");
    expect((await c.row(t.id)).watchOutside).toBe("a panel only the owner can open");
    // A new watching_for with neither is refused again.
    expect(await c.watchRaw(agent, t.id, { watching_for: "something else" })).toMatch(/A watch names what wakes it/);
  });

  // BOS-3707: the refusals that send an agent to Watching say what a watch needs.
  it("the merged-work Blocked refusal and the receipt refusal both offer watch_outside", () => {
    expect(MERGED_BLOCKED_REFUSAL).toContain("watch_outside");
    expect(RECEIPT_REFUSAL).toContain("watch_outside");
  });

  it("naming the event of a watch already on keeps its end date and stops the daily re-read", async () => {
    const c = await setup();
    const agent = await c.mcp(c.worker.id);
    const day = 86_400_000;
    const liveAt = new Date(Date.now() - 10 * day);
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress", mergeCommit: "d".repeat(40), mergedAt: liveAt, liveAt, acceptanceCriteria: [{ text: "A week of real use shows no new alerts", after: "merge" as const }] });
    await c.watchRaw(agent, t.id, { watching_for: "the owner's own panel", watch_outside: "a panel only the owner can open" });
    expect((await c.row(t.id)).monitorNote).toMatch(/Daily re-read of your watch/);
    expect((await c.row(t.id)).monitorAt).not.toBeNull();

    // No watch_until: the watch keeps the end date it had (14 days after go-live), not the event default (a day from now here).
    const reply = await c.watchRaw(agent, t.id, { watching_for: "the next real server update", watch_trigger: "server_update" });
    expect(reply).toContain("keeps its end date");
    const r = await c.row(t.id);
    expect(r.watchUntil?.getTime()).toBe(liveAt.getTime() + 14 * day);
    expect([r.watchTrigger, r.watchOutside]).toEqual(["server_update", null]);
    expect([r.monitorAt, r.monitorNote]).toEqual([null, null]);

    // A date the agent gave earlier stays too, when the watch is re-set without one.
    const chosen = new Date(Date.now() + 20 * day);
    await c.watchRaw(agent, t.id, { watching_for: "the owner's own panel", watch_outside: "a panel only the owner can open", watch_until: chosen.toISOString() });
    await c.watchRaw(agent, t.id, { watching_for: "the owner's own panel, again", watch_outside: "a panel only the owner can open" });
    expect((await c.row(t.id)).watchUntil?.getTime()).toBe(chosen.getTime());
  });

  // BOS-2288: a watch names the event that wakes it, or gets a daily re-read; the event wakes only the matching watchers.
  it("a watch with an outside reason books a daily re-read and says so; a named trigger is stored and wakes its watchers", async () => {
    const c = await setup();
    const agent = await c.mcp(c.worker.id);
    const merged = { systemState: "in_progress" as const, mergeCommit: "d".repeat(40), mergedAt: new Date(), acceptanceCriteria: [{ text: "A week of real use shows no new alerts", after: "merge" as const }] };
    const none = await c.ticket();
    await c.put(none.id, merged);
    const reply = await c.watch(agent, none.id, { watching_for: "a week of real use" });
    expect(reply).toMatch(/booked a re-read of this watch once a day/);
    expect(reply).toMatch(/Outside reason: a panel only the owner can open/);
    const r = await c.row(none.id);
    expect(r.watchTrigger).toBeNull();
    expect(r.monitorNote).toMatch(/Daily re-read of your watch: a week of real use/);
    // BOS-3049: the count the reply promises is the count booked, which the scheduler then re-books day by day.
    expect(reply).toContain(`up to ${WATCH_DAILY_CHECKS} times`);
    expect(r.monitorMax).toBe(WATCH_DAILY_CHECKS);
    // test-lines-ok: the booking is a day ahead, so a 23 h margin holds on any machine speed
    expect(r.monitorAt!.getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);

    const ci = await c.ticket();
    await c.put(ci.id, merged);
    const reply2 = await c.watch(agent, ci.id, { watching_for: "no failed GitHub runs", watch_trigger: "gate_ci_failed" });
    expect(reply2).toMatch(/Watch trigger: gate_ci_failed/);
    expect(reply2).not.toMatch(/booked a re-read/);
    expect((await c.row(ci.id)).watchTrigger).toBe("gate_ci_failed");
    expect((await c.row(ci.id)).monitorAt).toBeNull();
    expect(await c.watch(agent, ci.id, { watch_trigger: "gate_ci_failed" })).toMatch(/goes with watching_for/);

    const main = await c.ticket();
    await c.put(main.id, merged);
    await c.watch(agent, main.id, { watching_for: "main stays green", watch_trigger: "github_main_failed" });

    const woken: Array<{ agentId: string; ticketId: string; reason: string }> = [];
    const notify = async (agentId: string, input: { ticketId: string; reason: string; note: string }) => (woken.push({ agentId, ticketId: input.ticketId, reason: input.reason }), { status: "queued" });
    expect(await wakeWatchers(c.db, notify, "gate_ci_failed", "ticket X")).toBe(1);
    expect(woken).toEqual([{ agentId: c.worker.id, ticketId: ci.id, reason: "watch trigger" }]);
    woken.length = 0;
    expect(await wakeWatchers(c.db, notify, "gate_ci_failed", "ticket X", { exceptTicketId: ci.id })).toBe(0);
    expect(await wakeWatchers(c.db, notify, "github_main_failed", "build")).toBe(1);
    expect(woken[0]!.ticketId).toBe(main.id);
  });

  // DR-080 (BOS-3108): merged work, waiting for go-live or live, is Watching and never Blocked; Watching only while a check is left.
  it("puts a merged ticket waiting to go live, or live with checks left, in Watching and refuses Blocked; nothing left refuses both", async () => {
    const c = await setup();
    const t = await c.ticket();
    const crit = [{ text: "Panel shows the host", after: "merge" as const }];
    await c.put(t.id, { systemState: "in_progress", mergeCommit: "a".repeat(40), goLiveWait: "server", acceptanceCriteria: crit });
    const agent = await c.mcp(c.worker.id);
    expect(await c.block(agent, t.id)).toMatch(/never waits in Blocked/);
    expect(await c.watch(agent, t.id)).toContain("is now watching");
    expect((await c.row(t.id)).systemState).toBe("watching");

    const live = await c.ticket();
    await c.put(live.id, { systemState: "in_progress", mergeCommit: "c".repeat(40), goLiveWait: null, acceptanceCriteria: crit });
    expect(await c.block(agent, live.id)).toMatch(/never waits in Blocked/);
    expect(await c.watch(agent, live.id)).toContain("is now watching");
    expect((await c.row(live.id)).systemState).toBe("watching");

    // Every after-merge check already reported: nothing is left to watch, so Watching refuses it too.
    const u = await c.ticket();
    await c.put(u.id, { systemState: "in_progress", mergeCommit: "b".repeat(40), acceptanceCriteria: crit, stateNote: "1 pass" });
    expect(await c.block(agent, u.id)).toMatch(/never waits in Blocked/);
    expect(await c.watch(agent, u.id)).toMatch(/Only Boss Man puts a ticket in Watching/);
  });

  it("a plan card moves its ticket to Blocked by itself, and answering it releases the ticket", async () => {
    const c = await setup();
    const t = await c.ticket({ planFirst: true, state: "ready" });
    await c.db.delete(wakes);
    await c.scheduler.wake({ agentId: c.worker.id, ticketId: t.id, reason: "assigned" });
    await c.scheduler.tick();
    const start = c.sent.find((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start")!;
    expect((await c.row(t.id)).systemState).toBe("in_progress");
    await c.emit({ type: "run.permission_request", runId: start.runId, requestId: "p1", title: "Approve Plan", kind: "switch_mode", rawInput: {}, optionKinds: ["allow_once", "allow_always", "reject_once"], detail: "For the owner: This change finishes the work you asked for. You will see it on the board when it is done.\n\nOutcome: When this works, the owner sees the work on the board.\n\nDesign A (chosen): update board state directly.\nDesign B (rejected): manual refresh.\n\n1. Do it." });
    expect((await c.row(t.id)).systemState).toBe("blocked");
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Approve plan" });
    expect((await c.row(t.id)).systemState).not.toBe("blocked");
  });
});

describe("Blocked on an open card is freed when the card is answered (BOS-1209)", () => {
  const plan = (c: Awaited<ReturnType<typeof setup>>, ticketId: string) =>
    c.db.insert(decisions).values({ companyId: c.company.id, kind: "approval", question: "Plan?", options: ["Approve plan", "Keep planning"], recommendedOption: "Approve plan", tier: "ceo", context: { type: "permission", plan: true, ticketId, runnerId: randomUUID(), runId: randomUUID(), requestId: randomUUID() } }).returning();

  it("an unlinked card the agent blocked on gets a hold row, so the answer releases the ticket with a plain note", async () => {
    const c = await setup();
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress" });
    const [d] = await plan(c, t.id);
    expect(await c.block(await c.mcp(c.worker.id), t.id)).toContain("is now blocked");
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Approve plan" });
    const r = await c.row(t.id);
    expect(r.systemState).toBe("ready");
    expect(r.stateNote).toMatch(/^Ready: the owner answered "Plan\?" \(Approve plan\)\. Engineer is woken to start building it as soon as there is a free slot\.$/);
  });

  // BOS-3000: a plan card answered after its run ended reached nobody: the ticket went to Ready and no wake was queued.
  const endedPlanRun = async (c: Awaited<ReturnType<typeof setup>>, ticketId: string) => {
    const runId = randomUUID();
    await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, ticketId, startedAt: new Date(Date.now() - 60_000), endedAt: new Date(), outcome: "done" });
    const [d] = await c.db.insert(decisions).values({ companyId: c.company.id, kind: "approval", question: "Plan?", options: ["Approve plan", "Keep planning"], recommendedOption: "Approve plan", tier: "ceo", raisedByAgentId: c.worker.id, context: { type: "permission", plan: true, ticketId, runnerId: randomUUID(), runId, requestId: randomUUID() } }).returning();
    return d!;
  };

  it("approving a plan card whose run has ended wakes the assignee on that ticket, and the note no longer says wait", async () => {
    const c = await setup();
    const t = await c.ticket({ planFirst: true });
    await c.put(t.id, { systemState: "in_progress" });
    const d = await endedPlanRun(c, t.id);
    expect(await c.block(await c.mcp(c.worker.id), t.id)).toContain("is now blocked");
    // The MCP call above opened a run row for the agent; the agent's real run is over by the time the owner answers.
    await c.db.update(runs).set({ endedAt: new Date() }).where(isNull(runs.endedAt));
    await c.req("POST", `/api/decisions/${d.id}/answer`, { answer: "Approve plan" });
    const r = await c.row(t.id);
    expect(r.systemState).toBe("ready");
    expect(r.stateNote).not.toMatch(/Starts when/);
    const rows = await c.db.select().from(wakes).where(eq(wakes.ticketId, t.id));
    const w = rows.find((x) => x.reason === "decision answered");
    expect(w?.agentId).toBe(c.worker.id);
    expect(w?.note).toContain("The owner approved your plan: start building it now.");
    // The wake is named in the ticket's activity: who was woken.
    const acts = await c.db.select().from(activity).where(eq(activity.ticketId, t.id));
    expect(acts.find((a) => a.kind === "plan_answer_wake")?.summary).toContain("Woke Engineer");
    // The next pass launches it: Ready -> In progress.
    await c.scheduler.tick();
    expect((await c.row(t.id)).systemState).toBe("in_progress");
  });

  // BOS-3042: an agent's own non-plan card answered Allow after its run ended queues no wake, so the note must not promise one.
  it("Allow on the assignee's own non-plan card whose run ended: the note says it starts at a free slot, not that a wake was queued", async () => {
    const c = await setup();
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress" });
    const runId = randomUUID();
    await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, ticketId: t.id, startedAt: new Date(Date.now() - 60_000), endedAt: new Date(), outcome: "done" });
    const [d] = await c.db.insert(decisions).values({ companyId: c.company.id, kind: "approval", question: "Run npm test?", options: ["Allow once", "Deny"], recommendedOption: "Allow once", tier: "ceo", raisedByAgentId: c.worker.id, context: { type: "permission", ticketId: t.id, runnerId: randomUUID(), runId, requestId: randomUUID() } }).returning();
    expect(await c.block(await c.mcp(c.worker.id), t.id)).toContain("is now blocked");
    await c.db.update(runs).set({ endedAt: new Date() }).where(isNull(runs.endedAt));
    await c.db.delete(wakes);
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Allow once" });
    const r = await c.row(t.id);
    expect(r.systemState).toBe("ready");
    expect(r.stateNote).not.toMatch(/woken/);
    expect(r.stateNote).toMatch(/Starts when Engineer has a free slot\.$/);
  });

  it("keeping planning on an ended plan card wakes the assignee too, with the feedback and without the start line", async () => {
    const c = await setup();
    const t = await c.ticket({ planFirst: true });
    await c.put(t.id, { systemState: "in_progress" });
    const d = await endedPlanRun(c, t.id);
    expect(await c.block(await c.mcp(c.worker.id), t.id)).toContain("is now blocked");
    await c.db.update(runs).set({ endedAt: new Date() }).where(isNull(runs.endedAt));
    await c.req("POST", `/api/decisions/${d.id}/answer`, { answer: "Keep planning", note: "split it in two" });
    const w = (await c.db.select().from(wakes).where(eq(wakes.ticketId, t.id))).find((x) => x.reason === "decision answered");
    expect(w?.note).toContain("split it in two");
    expect(w?.note).not.toContain("start building it now");
  });

  // BOS-3688: the live shape of 5 Dec (BOS-3670). Two plan cards on one ticket, one raised by the CEO and one by the assignee, both
  // from runs that had ended, the runner connected (so the verdict "reaches" it though nothing waits for it), and the assignee
  // busy on another ticket. The runner's connection said "delivered", so the BOS-3000 wake never ran and the ticket sat Ready.
  it.each([
    ["the assignee's card is answered last", ["ceo", "worker"], true],
    ["the CEO's card is answered last", ["worker", "ceo"], true],
    ["the assignee's card is answered last, the assignee idle", ["ceo", "worker"], false],
  ] as const)("two plan cards from ended runs on a connected runner: %s, a wake for the assignee on that ticket is queued", async (_name, order, busy) => {
    // The live agent could run two at once (Kit's missed-work run started beside his run on BOS-3680).
    const c = await setup({ agent: 2 });
    const t = await c.ticket({ planFirst: true });
    await c.put(t.id, { systemState: "in_progress" });
    const other = await c.ticket();
    await c.put(other.id, { systemState: "in_progress" });
    // The assignee's live run on another ticket (BOS-3680 in the live case).
    if (busy) await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.worker.id, ticketId: other.id, startedAt: new Date(Date.now() - 60_000) });
    const card = async (agentId: string) => {
      const runId = randomUUID();
      await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId, ticketId: t.id, startedAt: new Date(Date.now() - 120_000), endedAt: new Date(Date.now() - 90_000), outcome: "done" });
      const [d] = await c.db.insert(decisions).values({ companyId: c.company.id, kind: "approval", question: "Approve the plan?", options: ["Approve plan", "Keep planning"], recommendedOption: "Approve plan", tier: "owner", raisedByAgentId: agentId, context: { type: "permission", plan: true, ticketId: t.id, runnerId: c.runnerId, runId, requestId: randomUUID() } }).returning();
      await c.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: d!.id });
      return d!;
    };
    const cards = { ceo: await card(c.ceo.id), worker: await card(c.worker.id) };
    // The puts above set In progress directly, which the first-start trigger records; this case is about a ticket never started (BOS-4466).
    await c.db.update(tickets).set({ systemState: "blocked", firstStartedAt: null }).where(eq(tickets.id, t.id));
    await c.db.delete(wakes);
    for (const who of order) await c.req("POST", `/api/decisions/${cards[who].id}/answer`, { answer: "Approve plan" });
    expect((await c.row(t.id)).systemState).toBe("ready");
    const rows = (await c.db.select().from(wakes).where(eq(wakes.ticketId, t.id))).filter((x) => x.agentId === c.worker.id);
    expect(rows.map((x) => x.reason)).toHaveLength(1);
    expect(rows[0]!.status).toBe("queued");
    await c.scheduler.tick();
    const [after] = (await c.db.select().from(wakes).where(eq(wakes.ticketId, t.id))).filter((x) => x.agentId === c.worker.id);
    expect(after!.status).toBe("launched");
    // An idle assignee starts on the next pass: Ready -> In progress. A busy one launches the wake too, and the ticket stays in
    // Ready as its Next up (BOS-1908) until the other run ends, when the finished run offers it (BOS-3000).
    expect((await c.row(t.id)).systemState).toBe(busy ? "ready" : "in_progress");
  });

  it("the first run on an approved-plan ticket is told to start building; later ones are not", async () => {
    const c = await setup();
    const t = await c.ticket({ planFirst: true, state: "ready" });
    await c.put(t.id, { systemState: "ready", planApprovedAt: new Date(Date.now() - 60_000) });
    await c.scheduler.wake({ agentId: c.worker.id, ticketId: t.id, reason: "assigned" });
    await c.scheduler.tick();
    const start = c.sent.find((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start")!;
    expect(start.prompt).toContain("The owner approved your plan: start building it now.");
  });

  it("a finished run offers the agent's oldest approved Ready ticket, and skips one whose plan isn't approved", async () => {
    const c = await setup();
    const approved = await c.ticket({ planFirst: true });
    const unapproved = await c.ticket({ planFirst: true });
    await c.put(approved.id, { systemState: "ready", planApprovedAt: new Date(Date.now() - 120_000) });
    await c.put(unapproved.id, { systemState: "ready" });
    // A second approved plan, seconds later: it waits in Ready while the first one's wake holds the slot.
    const second = await c.ticket({ planFirst: true });
    await c.put(second.id, { systemState: "ready", planApprovedAt: new Date(Date.now() - 110_000) });
    const runId = randomUUID();
    // A ticketless re-check run: it must not stand in for the ticket's own wake.
    await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, startedAt: new Date(Date.now() - 30_000), endedAt: new Date(), outcome: "done" });
    await c.scheduler.afterRunOffersApprovedPlan(runId);
    const rows = await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id));
    expect(rows.filter((x) => x.ticketId === approved.id && x.reason === "decision answered")).toHaveLength(1);
    expect(rows.some((x) => x.ticketId === unapproved.id)).toBe(false);
    expect(rows.some((x) => x.ticketId === second.id)).toBe(false);
    const acts = await c.db.select().from(activity).where(eq(activity.ticketId, approved.id));
    expect(acts.find((a) => a.kind === "plan_slot_wake")?.summary).toContain("Woke Engineer");
    await c.scheduler.tick();
    expect((await c.row(approved.id)).systemState).toBe("in_progress");
  });

  it("the sweep frees a Blocked ticket nothing holds, but not one with a card, a date or an unreported after-merge check", async () => {
    const c = await setup();
    const old = new Date(Date.now() - 3_600_000);
    const stranded = await c.ticket();
    const withCard = await c.ticket();
    const withDate = await c.ticket();
    const merged = await c.ticket();
    await c.put(stranded.id, { systemState: "blocked", stateChangedAt: old, stateNote: "Waiting on the owner." });
    await c.put(withCard.id, { systemState: "blocked", stateChangedAt: old });
    await plan(c, withCard.id);
    await c.put(withDate.id, { systemState: "blocked", stateChangedAt: old, blockedUntil: new Date(Date.now() + 86_400_000) });
    await c.put(merged.id, { systemState: "blocked", stateChangedAt: old, mergeCommit: "a".repeat(40), goLiveWait: "server", acceptanceCriteria: [{ text: "Panel shows the host", after: "merge" as const }] });
    // BOS-1907: live, with after-merge checks unreported and nothing else holding it: never freed to Ready.
    const live = await c.ticket();
    await c.put(live.id, { systemState: "blocked", stateChangedAt: old, mergeCommit: "b".repeat(40), goLiveWait: null, acceptanceCriteria: [{ text: "Panel shows the host", after: "merge" as const }] });
    await c.sweeps.run();
    expect((await c.row(stranded.id)).systemState).toBe("ready");
    expect((await c.row(stranded.id)).stateNote).toMatch(/^Ready: nothing is holding it any more/);
    for (const id of [withCard.id, withDate.id]) expect((await c.row(id)).systemState).toBe("blocked");
    // DR-080: the two merged watches left in Blocked from before move to Watching on the same pass.
    for (const id of [merged.id, live.id]) expect((await c.row(id)).systemState).toBe("watching");
  });

  it("BOS-2871: an unassigned stranded ticket is freed and the rest of the pass still runs", async () => {
    const c = await setup();
    const old = new Date(Date.now() - 3_600_000);
    const stranded = await c.ticket({ assigneeAgentId: null });
    await c.put(stranded.id, { systemState: "blocked", stateChangedAt: old, assigneeAgentId: null });
    // On the old code the name lookup compared the uuid column with "" and the whole pass rejected.
    const pass = await c.sweeps.run();
    expect(pass.failedSteps).toEqual([]);
    const r = await c.row(stranded.id);
    expect(r.systemState).toBe("ready");
    expect(r.stateNote).toBe("Ready: nothing is holding it any more. It has no assignee yet.");
  });

  it("refuses a note that names a colleague with only a date behind it, and accepts it once their ticket is linked (R36)", async () => {
    const c = await setup();
    const other = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Brian - Release Manager" })).json();
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress" });
    const agent = await c.mcp(c.worker.id);
    const args = { blocked_until: tomorrow(), blocked_reason: "redeploy", summary: "Waiting for Brian's redeploy." };
    const msg = await c.block(agent, t.id, args);
    expect(msg).toMatch(/waits on Brian/);
    expect((await c.row(t.id)).systemState).toBe("in_progress");
    const theirs = await c.ticket({ assigneeAgentId: other.id });
    await c.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerTicketId: theirs.id, until: "done" });
    expect(await c.block(agent, t.id, args)).toContain("is now blocked");
    // No name, a date alone: still fine.
    const u = await c.ticket();
    await c.put(u.id, { systemState: "in_progress" });
    expect(await c.block(agent, u.id, { blocked_until: tomorrow(), blocked_reason: "72h of data", summary: "Collecting data." })).toContain("is now blocked");
  });

  it("refuses a note that names only another ticket with no waits-on link, merged-watch or not, and accepts it once linked (BOS-2142)", async () => {
    const c = await setup();
    const agent = await c.mcp(c.worker.id);
    const note = { blocked_until: tomorrow(), blocked_reason: "redeploy", summary: "Waiting on BOS-2078 to finish." }; // the BOS-2070 note shape
    // Unmerged.
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress" });
    expect(await c.block(agent, t.id, note)).toMatch(/waits on BOS-2078, but nothing links it/);
    expect((await c.row(t.id)).systemState).toBe("in_progress");
    // Merged, watching (after-merge criterion unreported, live): DR-080, the watch note in Watching is held the same way.
    const m = await c.ticket();
    await c.put(m.id, { systemState: "in_progress", mergeCommit: "c".repeat(40), goLiveWait: null, acceptanceCriteria: [{ text: "Panel shows the host", after: "merge" as const }] });
    expect(await c.watch(agent, m.id, { summary: note.summary })).toMatch(/waits on BOS-2078, but nothing links it/);
    // A ticket named in passing, not waited on, and a date alone, are fine.
    const u = await c.ticket();
    await c.put(u.id, { systemState: "in_progress" });
    expect(await c.block(agent, u.id, { blocked_until: tomorrow(), blocked_reason: "72h of data", summary: "Collecting data; the fix shipped in BOS-2078." })).toContain("is now blocked");
    // With a waits-on link it is accepted.
    const theirs = await c.ticket();
    await c.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerTicketId: theirs.id, until: "done" });
    expect(await c.block(agent, t.id, note)).toContain("is now blocked");
  });

  it("BOS-2141: a merged ticket in its watch is refused a note that names a colleague without a link, but a quiet watch note is accepted", async () => {
    const c = await setup();
    const other = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Brian - Release Manager" })).json();
    const crit = [{ text: "Panel shows the host", after: "merge" as const }];
    const agent = await c.mcp(c.worker.id);
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress", mergeCommit: "d".repeat(40), goLiveWait: null, acceptanceCriteria: crit });
    expect(await c.watch(agent, t.id, { summary: "Waiting on Brian's check." })).toMatch(/waits on Brian/);
    expect((await c.row(t.id)).systemState).toBe("in_progress");
    // No name, no date: Watching (DR-080; BOS-1907 had it in Blocked).
    expect(await c.watch(agent, t.id, { summary: "Watching for a week of real use." })).toContain("is now watching");
    // Named and linked: accepted.
    const u = await c.ticket();
    await c.put(u.id, { systemState: "in_progress", mergeCommit: "e".repeat(40), goLiveWait: null, acceptanceCriteria: crit });
    const theirs = await c.ticket({ assigneeAgentId: other.id });
    await c.db.insert(ticketDependencies).values({ blockedTicketId: u.id, blockerTicketId: theirs.id, until: "done" });
    expect(await c.watch(agent, u.id, { summary: "Waiting on Brian's check." })).toContain("is now watching");
  });

  it("BOS-2141: a merged ticket in its watch is refused a note that waits on a ticket number without a link", async () => {
    const c = await setup();
    const crit = [{ text: "Panel shows the host", after: "merge" as const }];
    const agent = await c.mcp(c.worker.id);
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress", mergeCommit: "f".repeat(40), goLiveWait: null, acceptanceCriteria: crit });
    expect(await c.watch(agent, t.id, { summary: "Waiting on the check in BOS-2078." })).toMatch(/waits on BOS-2078/);
    expect((await c.row(t.id)).systemState).toBe("in_progress");
    // A ticket number that is only history, not a wait: still a quiet watch.
    expect(await c.watch(agent, t.id, { summary: "Merged as BOS-2078's follow-up; watching a week of real use." })).toContain("is now watching");
    // Waits on it and links it: accepted.
    const u = await c.ticket();
    await c.put(u.id, { systemState: "in_progress", mergeCommit: "1".repeat(40), goLiveWait: null, acceptanceCriteria: crit });
    const theirs = await c.ticket();
    await c.db.insert(ticketDependencies).values({ blockedTicketId: u.id, blockerTicketId: theirs.id, until: "done" });
    expect(await c.watch(agent, u.id, { summary: "Waiting on the check in BOS-2078." })).toContain("is now watching");
  });

  it("wakes the CEO once on the third date-only park in a row (R36)", async () => {
    const c = await setup();
    const t = await c.ticket();
    const agent = await c.mcp(c.worker.id);
    const ceoWakes = async () => (await c.db.select().from(wakes).where(eq(wakes.ticketId, t.id))).filter((w) => w.agentId === c.ceo.id).length;
    for (let i = 1; i <= 4; i++) {
      await c.put(t.id, { systemState: "in_progress" });
      expect(await c.block(agent, t.id, { blocked_until: tomorrow(), blocked_reason: "waiting for data", summary: `Park ${i}.` })).toContain("is now blocked");
      expect(await ceoWakes(), `after park ${i}`).toBe(i === 3 ? 1 : 0); // put() clears the ticket's wakes each round, so a 4th wake would show
    }
  });
});

describe("one 'held in Blocked' rule on the way in and the way out (BOS-1532, DR-061 Q2a)", () => {
  const card = (c: Awaited<ReturnType<typeof setup>>, ticketId: string) =>
    c.db.insert(decisions).values({ companyId: c.company.id, kind: "approval", question: "Plan?", options: ["Approve plan", "Keep planning"], recommendedOption: "Approve plan", tier: "ceo", context: { type: "permission", plan: true, ticketId, runnerId: randomUUID(), runId: randomUUID(), requestId: randomUUID() } }).returning();

  it("answering a linked card does not release a ticket whose date is still ahead", async () => {
    const c = await setup();
    const t = await c.ticket();
    await c.put(t.id, { systemState: "blocked", blockedUntil: new Date(Date.now() + 86_400_000) });
    const [d] = await card(c, t.id);
    await c.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: d!.id });
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Approve plan" });
    expect((await c.row(t.id)).systemState).toBe("blocked");
  });

  it("answering one card does not release a ticket another open card (not linked) still names", async () => {
    const c = await setup();
    const t = await c.ticket();
    await c.put(t.id, { systemState: "blocked" });
    const [a] = await card(c, t.id);
    await card(c, t.id);
    await c.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: a!.id });
    await c.req("POST", `/api/decisions/${a!.id}/answer`, { answer: "Approve plan" });
    expect((await c.row(t.id)).systemState).toBe("blocked");
  });

  it("answering the last card releases a ticket whose date has passed", async () => {
    const c = await setup();
    const t = await c.ticket();
    await c.put(t.id, { systemState: "blocked", blockedUntil: new Date(Date.now() - 3_600_000) });
    const [d] = await card(c, t.id);
    await c.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: d!.id });
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Approve plan" });
    expect((await c.row(t.id)).systemState).toBe("ready");
  });

  it("the stranded sweep releases a ticket whose date has passed and keeps a go-live wait", async () => {
    const c = await setup();
    const old = new Date(Date.now() - 3_600_000);
    const past = await c.ticket();
    const live = await c.ticket();
    await c.put(past.id, { systemState: "blocked", stateChangedAt: old, blockedUntil: new Date(Date.now() - 1_800_000) });
    await c.put(live.id, { systemState: "blocked", stateChangedAt: old, goLiveWait: "own" });
    await c.sweeps.run();
    expect((await c.row(past.id)).systemState).toBe("ready");
    expect((await c.row(live.id)).systemState).toBe("blocked");
  });

  // DR-080 (BOS-3108): a go-live wait is a merged ticket's, so it is never Blocked by an agent (Boss Man keeps it in Watching).
  it("Blocked refuses a merged ticket's go-live wait (the sweep still keeps an old row)", async () => {
    const c = await setup();
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress", mergeCommit: "a".repeat(40), goLiveWait: "own" });
    expect(await c.block(await c.mcp(c.worker.id), t.id)).toMatch(/never waits in Blocked/);
  });
});

describe("blocked tickets do not count toward the in-progress limits (BOS-1171)", () => {
  it("an agent with blocked tickets can still start new ones, and the count ignores them", async () => {
    const c = await setup();
    await c.db.insert(settings).values({ key: "wip_limits", value: { agent: 2, company: 2 } });
    for (let i = 0; i < 3; i++) {
      const b = await c.ticket();
      await c.put(b.id, { systemState: "blocked" });
    }
    expect(await agentWipCount(c.db, c.worker.id)).toBe(0);
    const a = await c.ticket();
    const b = await c.ticket();
    await c.put(a.id, { systemState: "ready" });
    await c.put(b.id, { systemState: "ready" });
    await c.work.updateTicket(a.id, { state: "in_progress" });
    await c.work.updateTicket(b.id, { state: "in_progress" });
    expect((await c.row(a.id)).systemState).toBe("in_progress");
    expect((await c.row(b.id)).systemState).toBe("in_progress");
    expect(await agentWipCount(c.db, c.worker.id)).toBe(2);
  });
});
