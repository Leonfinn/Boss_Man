// BOS-3715: a held or Blocked ticket names its whole wait chain to the end (state and who is on each link), and an
// open ticket three or more finished ones wait on is marked urgent and the CEO is told once.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, decisions, reviewRequests, settings, ticketDependencies, tickets } from "../src/db/schema.js";
import { createHold } from "../src/services/review-holds.js";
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
  const passed = async (id: string) => {
    await db.insert(reviewRequests).values({ id: randomUUID(), ticketId: id, kind: "code", reviewerAgentId: worker.id, round: 1, seq: 1, status: "approved", decidedAt: new Date() });
  };
  const card = async (fields: Record<string, unknown> = {}) =>
    (
      await db
        .insert(decisions)
        .values({ id: randomUUID(), companyId: company.id, kind: "question", question: "Approve the rule?", options: ["Yes", "No"], recommendedOption: "Yes", ...fields })
        .returning()
    )[0]!;
  return { ...built, db, company, ceo, worker, project, ticket, waits, put, passed, card, req, cookie };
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

  it("walks an open review hold's waits at every level, from a real createHold", async () => {
    const c = await setup();
    const a = await c.ticket({ title: "Held at the top" });
    const b = await c.ticket({ title: "Held in the middle" });
    const d = await c.ticket({ title: "Waits on a link" });
    const e = await c.ticket({ title: "Bottom of the chain" });
    await c.put(a.id, { systemState: "review" });
    await c.put(b.id, { systemState: "review" });
    await c.put(d.id, { systemState: "in_progress" });
    await c.put(e.id, { systemState: "blocked" });
    await createHold(c.db, { ticketId: a.id, reviewRequestId: null, reviewerAgentId: c.worker.id, reason: "after B", releaseAt: null, waits: [{ ticketId: b.id }] });
    await createHold(c.db, { ticketId: b.id, reviewRequestId: null, reviewerAgentId: c.worker.id, reason: "after D", releaseAt: null, waits: [{ ticketId: d.id }] });
    await c.waits(d.id, e.id);

    const { links } = await waitChain(c.db, a.id);
    expect(links.map((l) => [l.title, l.depth, l.open])).toEqual([
      ["Held in the middle", 1, true],
      ["Waits on a link", 2, true],
      ["Bottom of the chain", 3, true],
    ]);
    expect(links.every((l) => l.kind === "ticket" && l.ref && l.assignee === "Engineer")).toBe(true);
  });

  it("includes a hold's decision waits as waiting on the owner", async () => {
    const c = await setup();
    const a = await c.ticket({ title: "Held on cards" });
    const openCard = await c.card({ question: "Choose the retention rule" });
    const oldCard = await c.card({ question: "Old question", staleAt: new Date(), recheckStage: "author", raisedByAgentId: c.worker.id, context: {} });
    await c.put(a.id, { systemState: "review" });
    await createHold(c.db, { ticketId: a.id, reviewRequestId: null, reviewerAgentId: c.worker.id, reason: "waiting on cards", releaseAt: null, waits: [{ decisionId: openCard.id }, { decisionId: oldCard.id }] });

    const { links } = await waitChain(c.db, a.id);
    const open = links.find((l) => l.id === openCard.id)!;
    expect(open).toMatchObject({ kind: "decision", state: "open", open: true, assignee: "The owner" });
    const old = links.find((l) => l.id === oldCard.id)!;
    expect(old).toMatchObject({ kind: "decision", state: "open", open: true, assignee: "The owner" });
  });

  it("follows a Boss Man hold on a merge-check fix until the merged fix is live", async () => {
    const c = await setup();
    // The server is this company's own, running an older commit, so the merged fix is not live yet.
    await c.db.insert(settings).values({ key: `live_release:${c.company.id}`, value: { new: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } });
    const a = await c.ticket({ title: "Held behind the fix" });
    const fix = await c.ticket({ title: "Fix the merge check" });
    await c.put(a.id, { systemState: "review" });
    await c.put(fix.id, { systemState: "review", mergeCommit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", fixesMergeCheck: true });
    await createHold(c.db, { ticketId: a.id, reviewRequestId: null, reviewerAgentId: null, reason: "fix must be live", releaseAt: null, waits: [{ ticketId: fix.id }] });

    const { links } = await waitChain(c.db, a.id);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ kind: "ticket", title: "Fix the merge check", open: true, state: "review" });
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

  it("carries lane facts so an owner-waiting blocker reads as the owner's move and a passed review as merging (BOS-3711)", async () => {
    const c = await setup();
    const a = await c.ticket({ title: "Waiter" });
    const onOwner = await c.ticket({ title: "Blocked on the owner" });
    const ownerCard = await c.card({ tier: "owner", question: "Choose the retention rule" });
    await c.put(onOwner.id, { systemState: "blocked" });
    await c.db.insert(ticketDependencies).values({ id: randomUUID(), blockedTicketId: onOwner.id, blockerDecisionId: ownerCard.id, until: "done" });
    await c.waits(a.id, onOwner.id, "done");
    const merging = await c.ticket({ title: "Passed review, merging" });
    await c.put(merging.id, { systemState: "review" });
    await c.passed(merging.id);
    await c.waits(a.id, merging.id, "merged");

    const { links } = await waitChain(c.db, a.id);
    expect(links.find((l) => l.id === onOwner.id)).toMatchObject({ state: "blocked", waitingOnOwner: true, reviewStage: null });
    expect(links.find((l) => l.id === merging.id)).toMatchObject({ state: "review", waitingOnOwner: false, reviewStage: "merging" });
  });

  it("keeps a re-merging blocker open and names a diamond's shared blocker once", async () => {
    const c = await setup();
    const a = await c.ticket({ title: "A" });
    const b = await c.ticket({ title: "B" });
    const d = await c.ticket({ title: "C" });
    const e = await c.ticket({ title: "D" });
    await c.waits(a.id, b.id);
    await c.waits(a.id, d.id);
    await c.waits(b.id, e.id);
    await c.waits(d.id, e.id);
    await c.put(b.id, { systemState: "review" });
    await c.put(d.id, { systemState: "review" });
    await c.put(e.id, { systemState: "in_progress" });
    const diamond = await waitChain(c.db, a.id);
    expect(diamond.links.map((l) => l.title)).toEqual(["B", "C", "D"]);

    // BOS-3568: a blocker merged once, approved again after that merge, still waits on its until-merged link.
    const old = await c.ticket({ title: "Re-merging blocker" });
    const waiter = await c.ticket({ title: "Waiter" });
    const mergedAt = new Date(Date.now() - 3_600_000);
    await c.put(old.id, { systemState: "review", mergeCommit: "abc1234", mergedAt });
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: old.id, kind: "merge_line", summary: "approved", detail: { event: "approved" }, at: new Date() });
    await c.waits(waiter.id, old.id, "merged");
    const remerge = await waitChain(c.db, waiter.id);
    expect(remerge.links.find((l) => l.id === old.id)).toMatchObject({ open: true, title: "Re-merging blocker" });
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
    const links = (await c.req("GET", `/api/tickets/${a.id}/links`)).json();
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
      await c.passed(f.id);
    }
    const crowded = await crowdedBlockers(c.db);
    expect(crowded.map((x) => x.ticketId)).toEqual([blocker.id]);
    expect(crowded[0]!.waitingFinished).toBe(3);
    expect(crowded[0]!.waitingRefs).toHaveLength(3);

    const wakes: Array<{ agentId: string; note?: string | null }> = [];
    const deps = { wake: async (i: { agentId: string; note?: string | null }) => (wakes.push(i), { id: "w1" }) };
    const first = await raiseCrowdedBlockers(c.db, deps);
    expect(first.marked).toBe(1);
    expect(first.told).toBe(1);
    const [row] = await c.db.select().from(tickets).where(eq(tickets.id, blocker.id));
    expect(row!.urgent).toBe(true);
    expect(row!.version).toBeGreaterThan(1);
    expect(wakes[0]!.agentId).toBe(c.ceo.id);
    expect(wakes[0]!.note).toContain("held behind this one");
    expect(wakes[0]!.note).toContain("top of the Merge queue");

    // A second pass tells nobody again: the ticket is already raised.
    const second = await raiseCrowdedBlockers(c.db, deps);
    expect(second.marked).toBe(0);
    expect(second.told).toBe(0);
    expect(await c.db.select().from(activity).where(and(eq(activity.ticketId, blocker.id), eq(activity.kind, "blocker_raised")))).toHaveLength(1);

    // The owner or CEO switches urgent off: the sweep does not put it back.
    await c.put(blocker.id, { urgent: false });
    const third = await raiseCrowdedBlockers(c.db, deps);
    expect(third.marked).toBe(0);
    expect(third.told).toBe(0);
    const [afterOff] = await c.db.select().from(tickets).where(eq(tickets.id, blocker.id));
    expect(afterOff!.urgent).toBe(false);
  });

  it("counts held tickets whose awake wait is in a real createHold, not ticket_dependencies", async () => {
    const c = await setup();
    const blocker = await c.ticket({ title: "Held behind by reviewers" });
    for (const title of ["Held one", "Held two", "Held three"]) {
      const f = await c.ticket({ title });
      await c.put(f.id, { systemState: "review" });
      await createHold(c.db, { ticketId: f.id, reviewRequestId: null, reviewerAgentId: c.worker.id, reason: "after blocker", releaseAt: null, waits: [{ ticketId: blocker.id }] });
    }
    const crowded = await crowdedBlockers(c.db);
    expect(crowded).toHaveLength(1);
    expect(crowded[0]).toMatchObject({ ticketId: blocker.id, waitingFinished: 3 });
  });

  it("does not count an already merged blocker or unapproved tickets in review", async () => {
    const c = await setup();
    const mergedBlocker = await c.ticket({ title: "Already merged" });
    await c.put(mergedBlocker.id, { systemState: "review", mergeCommit: "abc1234" });
    for (let i = 0; i < 3; i++) {
      const f = await c.ticket({ title: `Waiter ${i}` });
      await c.put(f.id, { systemState: "review" });
      await c.passed(f.id);
      await c.waits(f.id, mergedBlocker.id);
    }
    expect(await crowdedBlockers(c.db)).toEqual([]);

    // Three tickets still waiting on reviewers are not finished work.
    const openBlocker = await c.ticket({ title: "Open blocker" });
    for (let i = 0; i < 3; i++) {
      const f = await c.ticket({ title: `Unapproved ${i}` });
      await c.put(f.id, { systemState: "review" });
      await c.waits(f.id, openBlocker.id);
    }
    expect(await crowdedBlockers(c.db)).toEqual([]);
  });

  it("counts a re-merging blocker whose merge is pending again (BOS-3568)", async () => {
    const c = await setup();
    const blocker = await c.ticket({ title: "Merged, then approved again" });
    const mergedAt = new Date(Date.now() - 3_600_000);
    await c.put(blocker.id, { systemState: "review", mergeCommit: "abc1234", mergedAt });
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: blocker.id, kind: "merge_line", summary: "approved", detail: { event: "approved" }, at: new Date() });
    for (let i = 0; i < 3; i++) {
      const f = await c.ticket({ title: `Waiter ${i}` });
      await c.put(f.id, { systemState: "review" });
      await c.passed(f.id);
      await c.waits(f.id, blocker.id);
    }
    expect((await crowdedBlockers(c.db)).map((b) => b.ticketId)).toEqual([blocker.id]);
  });

  it("retries a failed CEO wake and records it only when a wake really started", async () => {
    const c = await setup();
    const blocker = await c.ticket({ title: "Bottleneck" });
    for (let i = 0; i < 3; i++) {
      const f = await c.ticket({ title: `Waiter ${i}` });
      await c.put(f.id, { systemState: "review" });
      await c.passed(f.id);
      await c.waits(f.id, blocker.id);
    }
    const failed = await raiseCrowdedBlockers(c.db, { wake: async () => { throw new Error("wake failed"); } });
    expect(failed).toEqual({ marked: 1, told: 0 });
    expect(await c.db.select().from(activity).where(and(eq(activity.ticketId, blocker.id), eq(activity.kind, "blocker_raised")))).toHaveLength(0);

    let woke = 0;
    const retried = await raiseCrowdedBlockers(c.db, { wake: async () => (woke++, { id: "w2" }) });
    expect(retried).toEqual({ marked: 0, told: 1 });
    expect(woke).toBe(1);
    expect(await c.db.select().from(activity).where(and(eq(activity.ticketId, blocker.id), eq(activity.kind, "blocker_raised")))).toHaveLength(1);

    const again = await raiseCrowdedBlockers(c.db, { wake: async () => (woke++, { id: "w3" }) });
    expect(again).toEqual({ marked: 0, told: 0 });
    expect(woke).toBe(1);
  });

  it("leaves a ticket alone when fewer than three finished tickets wait on it", async () => {
    const c = await setup();
    const blocker = await c.ticket({ title: "Only two wait" });
    for (const f of [await c.ticket(), await c.ticket()]) {
      await c.waits(f.id, blocker.id);
      await c.put(f.id, { systemState: "review" });
      await c.passed(f.id);
    }
    expect(await crowdedBlockers(c.db)).toEqual([]);
  });

  it("a crowded blocker waiting on the owner carries the lane facts so the Merge queue says waiting for you (BOS-3711)", async () => {
    const c = await setup();
    const blocker = await c.ticket({ title: "The one everyone waits on" });
    const ownerCard = await c.card({ tier: "owner", question: "Choose the retention rule" });
    await c.put(blocker.id, { systemState: "blocked" });
    await c.db.insert(ticketDependencies).values({ id: randomUUID(), blockedTicketId: blocker.id, blockerDecisionId: ownerCard.id, until: "done" });
    for (const title of ["Held one", "Held two", "Held three"]) {
      const f = await c.ticket({ title });
      await c.put(f.id, { systemState: "review" });
      await c.passed(f.id);
      await c.waits(f.id, blocker.id);
    }
    const view = (await c.req("GET", `/api/companies/${c.company.id}/merge-queue`)).json() as {
      crowdedBlockers?: Array<{ ticketId: string; reviewStage: string | null; waitingOnOwner: boolean }>;
    };
    expect(view.crowdedBlockers).toHaveLength(1);
    expect(view.crowdedBlockers![0]).toMatchObject({ ticketId: blocker.id, reviewStage: null, waitingOnOwner: true });
  });

  it("shows the crowded blocker at the top of the Merge queue's view, with urgent true only while it is marked", async () => {
    const c = await setup();
    const blocker = await c.ticket({ title: "The one everyone waits on" });
    for (const title of ["Held one", "Held two", "Held three"]) {
      const f = await c.ticket({ title });
      await c.put(f.id, { systemState: "review" });
      await c.passed(f.id);
      await c.waits(f.id, blocker.id);
    }
    const viewOf = async () =>
      (await c.req("GET", `/api/companies/${c.company.id}/merge-queue`)).json() as { crowdedBlockers?: Array<{ ticketId: string; ref: string | null; title: string; urgent: boolean; waitingFinished: number; waitingRefs: string[] }> };
    // Before the sweep marks it urgent, the section still lists it but does not call it urgent.
    const before = await viewOf();
    expect(before.crowdedBlockers).toHaveLength(1);
    expect(before.crowdedBlockers![0]).toMatchObject({ ticketId: blocker.id, title: "The one everyone waits on", urgent: false, waitingFinished: 3 });
    await raiseCrowdedBlockers(c.db, { wake: async () => ({ id: "w1" }) });
    const view = await viewOf();
    expect(view.crowdedBlockers![0]).toMatchObject({ ticketId: blocker.id, urgent: true, waitingFinished: 3 });
    expect(view.crowdedBlockers![0]!.ref).toMatch(/^APP-\d+$/);
    expect(view.crowdedBlockers![0]!.waitingRefs).toHaveLength(3);
    // The owner or CEO switches urgent off: the view follows the ticket.
    await c.put(blocker.id, { urgent: false });
    const off = await viewOf();
    expect(off.crowdedBlockers![0]!.urgent).toBe(false);
  });
});
