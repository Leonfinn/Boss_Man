import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, companies, projects, runs, tickets, wikiPages, wikiRevisions } from "../src/db/schema.js";
import { wikiService } from "../src/services/wiki.js";

// BOS-3684: a wiki page names the ticket that made it, and the tickets that changed it, from the record
// (the ticket on each saved version, else the ticket of the run that wrote it), never from what a writer typed.

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function setup() {
  const o = await openPglite();
  close = o.close;
  const { db } = o;
  const [co] = await db.insert(companies).values({ name: "Wiki Co", ticketPrefix: "WK" }).returning();
  const [other] = await db.insert(companies).values({ name: "Other Co", ticketPrefix: "OT" }).returning();
  const companyId = co!.id;
  const [project] = await db.insert(projects).values({ companyId, name: "Site" }).returning();
  const [otherProject] = await db.insert(projects).values({ companyId: other!.id, name: "Elsewhere" }).returning();
  const [agent] = await db.insert(agents).values({ companyId, name: "Kit", role: "worker", agentKind: "claude" } as typeof agents.$inferInsert).returning();
  const ticket = async (title: string) => (await db.insert(tickets).values({ companyId, projectId: project!.id, title }).returning())[0]!;
  const otherTicket = (await db.insert(tickets).values({ companyId: other!.id, projectId: otherProject!.id, title: "Not ours" }).returning())[0]!;
  const run = async (ticketId: string | null, origin: string | null = null, forCompany = companyId) =>
    (await db.insert(runs).values({ companyId: forCompany, agentId: agent!.id, ticketId, origin } as typeof runs.$inferInsert).returning())[0]!;
  const wiki = wikiService(db);
  const write = (slug: string, body: string, who: { agentId: string | null; runId: string | null }, extra: { ticketId?: string } = {}) =>
    wiki.write(companyId, { slug, title: "Guide", body, replace: true, ...who, ...extra });
  return { db, wiki, companyId, agent: agent!, ticket, otherTicket, run, write };
}

describe("wiki page provenance (BOS-3684)", () => {
  it("names the ticket of the run that wrote the page, though the writer passed no ticketId", async () => {
    const c = await setup();
    const t = await c.ticket("Guide the owner");
    const run = await c.run(t.id);
    await c.write("guide", "first", { agentId: c.agent.id, runId: run.id });
    const p = await c.wiki.get(c.companyId, "guide");
    expect(p.createdByTicket).toEqual({ id: t.id, ref: `WK-${t.number}`, title: "Guide the owner" });
    expect(p.createdIn).toBeNull();
    expect(p.updatedByTickets).toEqual([]);
    const [rev] = await c.db.select().from(wikiRevisions).where(eq(wikiRevisions.pageId, p.id));
    expect(rev?.ticketId).toBe(t.id);
  });

  it("lists each later ticket once under Updated by, never the creating ticket, and keeps appends and restores on the record", async () => {
    const c = await setup();
    const a = await c.ticket("First");
    const b = await c.ticket("Second");
    const d = await c.ticket("Third");
    const runA = await c.run(a.id);
    const runB = await c.run(b.id);
    const runD = await c.run(d.id);
    await c.write("guide", "one", { agentId: c.agent.id, runId: runA.id });
    await c.write("guide", "one two", { agentId: c.agent.id, runId: runB.id });
    await c.write("guide", "one two three", { agentId: c.agent.id, runId: runA.id });
    await c.wiki.append(c.companyId, { slug: "guide", entry: "four", position: "bottom", agentId: c.agent.id, runId: runD.id });
    await c.wiki.append(c.companyId, { slug: "guide", entry: "five", position: "bottom", agentId: c.agent.id, runId: runB.id });
    const p = await c.wiki.get(c.companyId, "guide");
    expect(p.createdByTicket?.ref).toBe(`WK-${a.number}`);
    expect(p.updatedByTickets.map((t) => t.ref)).toEqual([`WK-${b.number}`, `WK-${d.number}`]);
    expect(p.updatedByMore).toBe(0);
    // A restore from a run records that run's ticket too.
    const [first] = await c.wiki.versions(c.companyId, "guide", { limit: 1, offset: 4 });
    await c.wiki.restore(c.companyId, { slug: "guide", revisionId: first!.id, agentId: c.agent.id, runId: runD.id, isCeo: true });
    const restored = await c.db.select().from(wikiRevisions).where(eq(wikiRevisions.pageId, p.id));
    expect(restored).toHaveLength(6);
    expect(restored.filter((r) => r.runId === runD.id && r.ticketId === d.id)).toHaveLength(2);
  });

  it("a ticketId the writer passes wins over the run's ticket", async () => {
    const c = await setup();
    const runTicket = await c.ticket("Run ticket");
    const named = await c.ticket("Named ticket");
    const run = await c.run(runTicket.id);
    await c.write("guide", "one", { agentId: c.agent.id, runId: run.id }, { ticketId: named.id });
    expect((await c.wiki.get(c.companyId, "guide")).createdByTicket?.id).toBe(named.id);
  });

  it("says where a page without a ticket was written: the owner, a chat, or an agent run with no ticket", async () => {
    const c = await setup();
    await c.write("by-owner", "x", { agentId: null, runId: null });
    expect((await c.wiki.get(c.companyId, "by-owner")).createdIn).toEqual({ kind: "owner", by: null });
    expect((await c.wiki.get(c.companyId, "by-owner")).createdByTicket).toBeNull();
    const chat = await c.run(null, "owner_chat");
    await c.write("by-chat", "x", { agentId: c.agent.id, runId: chat.id });
    expect((await c.wiki.get(c.companyId, "by-chat")).createdIn).toEqual({ kind: "chat", by: "Kit" });
    const upkeep = await c.run(null, "wiki upkeep");
    await c.write("by-upkeep", "x", { agentId: c.agent.id, runId: upkeep.id });
    expect((await c.wiki.get(c.companyId, "by-upkeep")).createdIn).toEqual({ kind: "outside_ticket", by: "Kit" });
  });

  it("old pages: takes the ticket from the first version's run, and shows nothing where the record has none", async () => {
    const c = await setup();
    const t = await c.ticket("Old work");
    const run = await c.run(t.id);
    // A version saved before the column existed: no ticket on it, but its run is on a ticket.
    await c.write("old-with-run", "x", { agentId: c.agent.id, runId: run.id });
    await c.db.update(wikiRevisions).set({ ticketId: null });
    const withRun = await c.wiki.get(c.companyId, "old-with-run");
    expect(withRun.createdByTicket?.id).toBe(t.id);
    // An agent's version with no run on record: not the owner, not known to be chat, so nothing is claimed.
    await c.write("old-no-run", "x", { agentId: c.agent.id, runId: null });
    const noRun = await c.wiki.get(c.companyId, "old-no-run");
    expect(noRun.createdByTicket).toBeNull();
    expect(noRun.createdIn).toBeNull();
    expect(noRun.updatedByTickets).toEqual([]);
    // The page's own first-ticket field is a record too, and is used when no version names one.
    await c.write("old-page-ticket", "x", { agentId: c.agent.id, runId: null });
    await c.db.update(wikiPages).set({ ticketId: t.id }).where(eq(wikiPages.slug, "old-page-ticket"));
    expect((await c.wiki.get(c.companyId, "old-page-ticket")).createdByTicket?.id).toBe(t.id);
  });

  it("ignores a run of another company, so a page never names a ticket outside its company", async () => {
    const c = await setup();
    const foreign = await c.run(c.otherTicket.id, null, (await c.db.select().from(companies).where(eq(companies.name, "Other Co")))[0]!.id);
    await c.write("guide", "x", { agentId: c.agent.id, runId: foreign.id });
    const p = await c.wiki.get(c.companyId, "guide");
    expect(p.createdByTicket).toBeNull();
    const [rev] = await c.db.select().from(wikiRevisions).where(eq(wikiRevisions.pageId, p.id));
    expect(rev?.ticketId).toBeNull();
  });

  it("caps the Updated by list and counts the rest", async () => {
    const c = await setup();
    const first = await c.ticket("Creator");
    await c.write("guide", "v0", { agentId: c.agent.id, runId: (await c.run(first.id)).id });
    for (let i = 0; i < 10; i++) {
      const t = await c.ticket(`Later ${i}`);
      await c.write("guide", `v${i + 1}`, { agentId: c.agent.id, runId: (await c.run(t.id)).id });
    }
    const p = await c.wiki.get(c.companyId, "guide");
    expect(p.updatedByTickets).toHaveLength(8);
    expect(p.updatedByMore).toBe(2);
  });
});
