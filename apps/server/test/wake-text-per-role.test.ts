import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { BLOCKED_DATE_MAX_DAYS, BLOCKED_UNTIL_MAX_DAYS, HOW_TO_RUN_CHECK, HOW_TO_WAIT, type RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { BLOCKED_REFUSAL } from "../src/mcp-tickets.js";
import { WAIT_LINK_REFUSAL } from "../src/services/owner-todo.js";
import { TEST_SHAPES_REVIEW_LINE } from "../src/services/hand-offs.js";
import { REVIEW_REASON, REVIEWER_REPORT_BACK, WORKER_REPORT_BACK } from "../src/services/scheduler.js";

// BOS-3713 (findings C6 and C7 of the BOS-3696 review): "how to wait" and "how to run your check" are each one text that the
// tools, the starter rules and the wake prompt reuse; the Blocked date limit is said the same everywhere; and the wake text is
// built per role, so a reviewer is not told to commit work or open tickets.

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const clients: Client[] = [];
  ctx = { close: async () => (await Promise.all(clients.map((c) => c.close())), await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "Words Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const writer = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Wren" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Newsletter" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example/app.git" });
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true), ["instruction-checkout"]);
  const ticket = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Write the March issue", assigneeAgentId: writer.id, state: "in_progress" })).json() as { id: string };
  await db.delete(wakes);
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  const starts = () => sent.filter((c): c is Extract<RunnerCommand, { type: "run.start" }> => c.type === "run.start");
  return { ...built, db, company, ceo, writer, ticket, mcp, starts, req };
}

const count = (text: string, part: string) => text.split(part).length - 1;

describe("the tools, the starter rules and the wake prompt use one text each (BOS-3713)", () => {
  it("puts how to wait in the schedule_check and set_ticket_state tools, and how to run a check in request_check", async () => {
    const c = await setup();
    const tools = (await (await c.mcp(c.writer.id)).listTools()).tools;
    const description = (name: string) => tools.find((t) => t.name === name)?.description ?? "";
    expect(description("schedule_check")).toContain(HOW_TO_WAIT);
    expect(description("set_ticket_state")).toContain(HOW_TO_WAIT);
    expect(description("request_check")).toContain(HOW_TO_RUN_CHECK);
    // The old claim: a check of "2-5 minutes", which the measured median (about 11) contradicts.
    expect(description("request_check")).not.toMatch(/2-5 minute|2 to 5 minute/);
  });

  it("says one limit for a Blocked date in every place that names it", async () => {
    const c = await setup();
    const tools = (await (await c.mcp(c.writer.id)).listTools()).tools;
    const state = tools.find((t) => t.name === "set_ticket_state")!.description!;
    // set_ticket_state used to say "at most 3 days ahead" and, further down, "within 30 days" for the same date.
    expect(state).not.toMatch(/blocked_until[^.]*within 30 days/);
    expect(state).toContain(`blocked_until (a future date and time at most ${BLOCKED_DATE_MAX_DAYS} days ahead`);
    for (const text of [BLOCKED_REFUSAL, WAIT_LINK_REFUSAL]) {
      expect(text).toContain(`${BLOCKED_DATE_MAX_DAYS} days`);
      expect(text).toContain(`${BLOCKED_UNTIL_MAX_DAYS} days`);
      expect(text).not.toMatch(/blocked_until[^;]*\(within 30 days\)/);
    }
    // schedule_check used to say a ticket that only waits belongs in Blocked, against "finished work stays in review".
    const sched = tools.find((t) => t.name === "schedule_check")!.description!;
    expect(sched).not.toContain("(a ticket that only waits belongs in Blocked");
    expect(sched).toContain("unfinished work that only waits belongs in Blocked");
  });

  it("carries how to wait once in a worker's prompt, and does not repeat it in the in-progress line", async () => {
    const c = await setup();
    await c.scheduler.wake({ agentId: c.writer.id, ticketId: c.ticket.id, reason: "assigned", note: "Go." });
    await c.scheduler.tick();
    const start = c.starts().find((s) => s.agentId === c.writer.id)!;
    expect(count(start.prompt, HOW_TO_WAIT)).toBe(1);
    expect(start.prompt).toContain(WORKER_REPORT_BACK);
    expect(start.prompt).toContain("Commit your work on the ticket's branch");
    expect(start.prompt).toContain("Before you end your run, record the ticket's current state");
    expect(start.prompt).not.toContain(REVIEWER_REPORT_BACK);
  });

  it("does not tell a reviewer to commit work, record a ticket state or open tickets", async () => {
    const c = await setup();
    // A review wake as the review service queues it: the ticket listed in the note, woken for the CEO as the reviewer.
    const woke = await c.scheduler.wake({ agentId: c.ceo.id, ticketId: c.ticket.id, reason: REVIEW_REASON, priority: 3, note: `- ${c.ticket.id} "Write the March issue": ready\n  Your code review, round 1.` });
    await c.scheduler.tick();
    const start = c.starts().find((s) => s.agentId === c.ceo.id && s.prompt.includes("These tickets are ready for review"));
    expect(start, `a reviewer's run started (wake ${JSON.stringify(woke)})`).toBeDefined();
    expect(start!.prompt).not.toContain("Commit your work");
    expect(start!.prompt).not.toContain("Before you end your run, record the ticket's current state");
    expect(start!.prompt).not.toContain("create_ticket for follow-up work");
    expect(start!.prompt).toContain(REVIEWER_REPORT_BACK);
    expect(start!.prompt).not.toContain(WORKER_REPORT_BACK);
    // BOS-3954: every review wake carries the three test shapes that passed the gate and failed on GitHub.
    expect(start!.prompt).toContain(TEST_SHAPES_REVIEW_LINE);
  });

  // BOS-3722 (review round 1): in a company with the code rules on, the starter rules and the log line used to tell a reviewer to
  // commit, call request_check, move the ticket to review and run the check scripts.
  it("with the code rules on, a reviewer's wake has no commit, check or move-to-review line and a developer's wake keeps them", async () => {
    const c = await setup();
    expect((await c.req("PATCH", `/api/companies/${c.company.id}`, { purpose: "code" })).statusCode).toBe(200);
    // A developer's wake carries them.
    await c.scheduler.wake({ agentId: c.writer.id, ticketId: c.ticket.id, reason: "assigned", note: "Go." });
    await c.scheduler.tick();
    const dev = c.starts().find((s) => s.agentId === c.writer.id)!;
    expect(dev.prompt).toContain(HOW_TO_RUN_CHECK);
    expect(dev.prompt).toContain("request_check");
    expect(dev.prompt).toContain("scripts/check-quick.sh and scripts/check-all.sh write their logs");
    expect(dev.prompt).toContain("move the ticket back to review so the CEO can retry");
    expect(dev.prompt).toContain("Commit your work on the ticket's branch");
    // A reviewer's does not.
    await c.scheduler.wake({ agentId: c.ceo.id, ticketId: c.ticket.id, reason: REVIEW_REASON, priority: 3, note: `- ${c.ticket.id} "Write the March issue": ready\n  Your code review, round 1.` });
    await c.scheduler.tick();
    const rev = c.starts().find((s) => s.agentId === c.ceo.id && s.prompt.includes("These tickets are ready for review"))!;
    expect(rev, "a reviewer's run started").toBeDefined();
    for (const gone of [HOW_TO_RUN_CHECK, "request_check", "scripts/check-quick.sh", "scripts/check-all.sh", "move the ticket back to review", "Commit your work", "commit and"]) expect(rev.prompt, gone).not.toContain(gone);
    // What a reviewer can use stays: the scratch-copy rule, and where proofs go.
    expect(rev.prompt).toContain("Scratch copies of a repository");
    expect(rev.prompt).toContain("Keep proofs and check logs");
  });
});
