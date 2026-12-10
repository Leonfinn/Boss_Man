// BOS-3531: an In progress ticket with no live run says why it is idle. The board now names the two cases only the
// server knows: held back by a server/runner update, and waiting to be woken after a failed check. It also sends the
// same "runs going now" figure the Dashboard's "agents running now" is built from, from the same live-runs read.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { checkJobs, runs, tickets, wakes } from "../src/db/schema.js";
import { HOLD_REASON } from "../src/services/maintenance.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

type Card = { id: string; idleReason?: string | null; working?: string[] };
type BoardBody = { workingAgents: number; columns: Array<{ tickets: Card[] }> };

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  const make = async (title: string, state: string) => ((await req("POST", `/api/projects/${project.id}/tickets`, { title, state, assigneeAgentId: worker.id })).json() as { id: string }).id;
  const board = async () => (await req("GET", `/api/projects/${project.id}/board`)).json() as BoardBody;
  const card = async (id: string) => (await board()).columns.flatMap((c) => c.tickets).find((t) => t.id === id)!;
  return { ...built, db, close, req, company, worker, project, make, board, card };
}

describe("BOS-3531: idle In progress reasons and one runs-going figure", () => {
  it("says an idle In progress ticket is held by an update, from its held wake", async () => {
    const c = (ctx = await setup());
    const id = await c.make("Held by an update", "in_progress");
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: c.worker.id, ticketId: id, reason: "nudge", status: "deferred", statusReason: HOLD_REASON, notBefore: new Date(Date.now() + 600_000) });
    const card = await c.card(id);
    expect(card.working ?? []).toHaveLength(0);
    expect(card.idleReason).toBe("update_hold");
  });

  it("says an idle In progress ticket waits to be woken after a failed check, from its newest check job", async () => {
    const c = (ctx = await setup());
    const id = await c.make("Failed its check", "in_progress");
    await c.db.insert(checkJobs).values({ companyId: c.company.id, projectId: c.project.id, ticketId: id, kind: "pre_review", scope: "quick", commit: "abc1234", tree: "tree1", state: "failed", reason: "check-quick.sh failed" });
    const card = await c.card(id);
    expect(card.idleReason).toBe("failed_check");
  });

  it("says nothing (null) while a run is live, or when no reason is known", async () => {
    const c = (ctx = await setup());
    const live = await c.make("Being worked", "in_progress");
    const quiet = await c.make("No reason known", "in_progress");
    await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.worker.id, ticketId: live });
    expect((await c.card(live)).idleReason ?? null).toBeNull();
    expect((await c.card(quiet)).idleReason ?? null).toBeNull();
  });

  it("sends one runs-going figure the Dashboard's 'agents running now' is built from", async () => {
    const c = (ctx = await setup());
    const a = await c.make("Run A", "in_progress");
    const b = await c.make("Run B", "in_progress");
    await c.make("No run", "in_progress");
    // One agent, two live runs on two tickets: the figure counts distinct working agents (the Dashboard's rule).
    await c.db.insert(runs).values([{ companyId: c.company.id, agentId: c.worker.id, ticketId: a }]);
    const board = await c.board();
    const dash = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json() as { stats: { running: number } };
    expect(board.workingAgents).toBe(dash.stats.running);
    expect(board.workingAgents).toBe(1);
    await c.db.insert(runs).values([{ companyId: c.company.id, agentId: c.worker.id, ticketId: b }]);
    const board2 = await c.board();
    const dash2 = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json() as { stats: { running: number } };
    expect(board2.workingAgents).toBe(dash2.stats.running);
  });
});
