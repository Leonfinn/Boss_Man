// BOS-3715: a held or Blocked ticket names its whole wait chain to the end (state and who is on each link), and an
// open ticket three or more finished ones wait on is marked urgent and the CEO is told once.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, ticketDependencies, tickets } from "../src/db/schema.js";
import { crowdedBlockers, raiseCrowdedBlockers, waitChain } from "../src/services/wait-chain.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0, answerBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json();
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json();
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json();
  let n = 0;
  const ticket = async (fields: Record<string, unknown> = {}) =>
    (await req("POST", `/api/projects/${project.id}/tickets`, { title: `Work ${++n}`, assigneeAgentId: worker.id, size: 1, ...fields })).json() as { id: string; number: number };
  const waits = async (blockedId: string, blockerId: string, until: "merged" | "done" = "merged") => {
    await db.insert(ticketDependencies).values({ id: randomUUID(), blockedTicketId: blockedId, blockerTicketId: blockerId, until });
  };
  const put = async (id: string, patch: Partial<typeof tickets.$inferInsert>) => {
    await db.update(tickets).set(patch).where(eq(tickets.id, id));
  };
  return { ...built, db, company, ceo, worker, ticket, waits, put };
}

describe("waitChain (BOS-3715 criterion 1)", () => {
  it("lists every link of a four-link chain to the end, with each state and assignee", async () => {
    const c = await setup();
    const a = await c.ticket({ title: "Build the card" });
    const b = await c.ticket({ title: "Plan the card" });
    const d = await c.ticket({ title: "Decide the plan" });
    const e = await c.ticket({ title: "Agree scope" });
    await c.waits(a.id, b.id);
    await c.waits(b.id, d.id);
    await c.waits(d.id, e.id);
    // A, B, D are open ahead of the last one; E is the end (still open, so it is the bottom).
    await c.put(b.id, { systemState: "in_progress" });
    await c.put(d.id, { systemState: "ready" });
    await c.put(e.id, { systemState: "blocked" });

    const { links, chainEnds } = await waitChain(c.db, a.id);
    expect(chainEnds).toBe(true);
    // Four links: A→B (depth 1), A→B→D (depth 2), A→B→D→E (depth 3); B,D,E all named.
    const byDepth = new Map(links.map((l) => [`${l.title}`, l]));
    expect(byDepth.get("Plan the card")?.depth).toBe(1);
    expect(byDepth.get("Decide the plan")?.depth).toBe(2);
    expect(byDepth.get("Agree scope")?.depth).toBe(3);
    for (const title of ["Plan the card", "Decide the plan", "Agree scope"]) {
      const l = byDepth.get(title)!;
      expect(l.kind).toBe("ticket");
      expect(l.ref).toMatch(/^APP-\d+$/);
      expect(l.assignee).toBe("Engineer");
      expect(l.state).toBeTruthy();
    }
    expect(byDepth.get("Decide the plan")?.state).toBe("ready");
    expect(byDepth.get("Agree scope")?.state).toBe("blocked");
  });

  it("stops at a finished link and does not loop on a cycle", async () => {
    const c = await setup();
    const a = await c.ticket({ title: "A" });
    const b = await c.ticket({ title: "B" });
    const z = await c.ticket({ title: "Z" });
    await c.waits(a.id, b.id);
    await c.waits(b.id, z.id);
    await c.put(z.id, { systemState: "done" });
    const ended = await waitChain(c.db, a.id);
    expect(ended.chainEnds).toBe(true);
    expect(ended.links.find((l) => l.title === "Z")?.open).toBe(false);

    // A cycle P↔Q: it must stop rather than repeat forever, and name each ticket at most once.
    const p = await c.ticket({ title: "P" });
    const q = await c.ticket({ title: "Q" });
    await c.waits(p.id, q.id);
    await c.waits(q.id, p.id);
    const cyc = await waitChain(c.db, p.id);
    expect(cyc.links.length).toBeLessThan(20);
    expect(new Set(cyc.links.map((l) => l.id)).size).toBe(cyc.links.length);
  });
});

describe("the URL the page reads (BOS-3715 criterion 1, end to end)", () => {
  it("the ticket's links request carries the whole chain", async () => {
    const c = await setup();
    const a = await c.ticket({ title: "Top" });
    const b = await c.ticket({ title: "Middle" });
    const d = await c.ticket({ title: "Bottom" });
    await c.waits(a.id, b.id);
    await c.waits(b.id, d.id);
    await c.put(b.id, { systemState: "review" });
    const links = (await c.app.inject({ method: "GET", url: `/api/tickets/${a.id}/links`, headers: { cookie: (await login(c)) } })).json();
    expect(links.chain.links.map((l: { title: string }) => l.title).sort()).toEqual(["Bottom", "Middle"]);
  });
});

describe("raised crowd (BOS-3715 criterion 3)", () => {
  it("marks a ticket three finished ones wait on urgent and tells the CEO once", async () => {
    const c = await setup();
    const blocker = await c.ticket({ title: "The one everyone waits on" });
    const finished = [await c.ticket({ title: "Held one" }), await c.ticket({ title: "Held two" }), await c.ticket({ title: "Held three" })];
    for (const f of finished) {
      await c.waits(f.id, blocker.id);
      await c.put(f.id, { systemState: "review" });
    }
    const crowded = await crowdedBlockers(c.db);
    expect(crowded.map((x) => x.ticketId)).toEqual([blocker.id]);
    expect(crowded[0]!.waitingFinished).toBe(3);

    const wakes: Array<{ agentId: string; note?: string | null }> = [];
    const deps = { wake: async (i: { agentId: string; note?: string | null }) => void wakes.push(i) };
    const first = await raiseCrowdedBlockers(c.db, deps);
    expect(first.marked).toBe(1);
    expect(first.told).toBe(1);
    const [row] = await c.db.select().from(tickets).where(eq(tickets.id, blocker.id));
    expect(row!.urgent).toBe(true);
    expect(wakes[0]!.agentId).toBe(c.ceo.id);
    expect(wakes[0]!.note).toContain("held behind this one");

    // A second pass tells nobody again: the ticket is already raised.
    const second = await raiseCrowdedBlockers(c.db, deps);
    expect(second.marked).toBe(0);
    expect(second.told).toBe(0);
    expect(await c.db.select().from(activity).where(and(eq(activity.ticketId, blocker.id), eq(activity.kind, "blocker_raised")))).toHaveLength(1);
  });

  it("leaves a ticket alone when fewer than three finished tickets wait on it", async () => {
    const c = await setup();
    const blocker = await c.ticket({ title: "Only two wait" });
    for (const f of [await c.ticket(), await c.ticket()]) {
      await c.waits(f.id, blocker.id);
      await c.put(f.id, { systemState: "review" });
    }
    expect(await crowdedBlockers(c.db)).toEqual([]);
  });
});

async function login(c: Awaited<ReturnType<typeof setup>>): Promise<string> {
  const s = await c.app.inject({ method: "POST", url: "/api/login", payload: { username: "leon", password: "correct horse battery" } });
  return `bm_session=${s.cookies.find((x) => x.name === "bm_session")!.value}`;
}
