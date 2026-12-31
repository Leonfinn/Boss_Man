import { afterEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { companies, projects, runners, tickets } from "../src/db/schema.js";
import { sectionPart, serverStatusService, serverStatusSummary } from "../src/services/server-status.js";

// BOS-4498: server_status carries the runner's last stored workspace disk report (the figure Settings → Runner "Workspaces" shows),
// so an agent can read it without an owner screenshot. Read from the stored columns; nothing is measured.
const GIB = 1024 ** 3;
const NOW = new Date("2026-12-21T09:00:00Z");

let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

type TicketSpec = {
  id: string;
  number: number;
  state: "backlog" | "ready" | "in_progress" | "blocked" | "watching" | "review" | "done";
  outcome?: string | null;
  changedAt?: Date;
};

type RunnerSpec = { used?: number; checkedAt?: Date; folders?: unknown; scratch?: { ticketId: string; bytes: number }[] | null; tickets?: unknown };

async function seedCompany(db: Awaited<ReturnType<typeof openPglite>>["db"], name: string, prefix: string | null, runner: RunnerSpec | null | undefined, ticketSpecs: TicketSpec[] = []) {
  const [co] = await db.insert(companies).values({ name, ...(prefix ? { ticketPrefix: prefix } : {}) }).returning();
  if (runner) {
    await db.insert(runners).values({ companyId: co!.id, tokenHash: "h", diskUsedBytes: runner.used ?? null, diskCheckedAt: runner.checkedAt ?? null, diskFolders: runner.folders as never, diskScratch: runner.scratch ?? null, diskTickets: runner.tickets as never });
  }
  if (ticketSpecs.length) {
    const [proj] = await db.insert(projects).values({ companyId: co!.id, name: `${name} App` }).returning({ id: projects.id });
    for (const t of ticketSpecs) {
      await db.insert(tickets).values({ id: t.id, companyId: co!.id, projectId: proj!.id, number: t.number, title: `Ticket ${t.number}`, systemState: t.state, outcome: t.outcome ?? null, ...(t.changedAt ? { stateChangedAt: t.changedAt } : {}) });
    }
  }
  return co!;
}

async function setup(
  runner: null | RunnerSpec,
  extra: { companyName?: string; prefix?: string; tickets?: TicketSpec[]; other?: { name: string; prefix?: string; runner: RunnerSpec | null | undefined; tickets?: TicketSpec[] } } = {},
) {
  const opened = await openPglite();
  close = opened.close;
  const co = await seedCompany(opened.db, extra.companyName ?? "Co", extra.prefix ?? null, runner, extra.tickets ?? []);
  if (extra.other) await seedCompany(opened.db, extra.other.name, extra.other.prefix ?? null, extra.other.runner, extra.other.tickets ?? []);
  const svc = serverStatusService(opened.db, {
    role: () => "leader", isConnected: () => false, hold: async () => null,
    errors: { recent: () => [], count: () => 0, untagged: () => 0 } as never,
    deploy: async () => ({ enabled: true, pending: false, status: null, available: null }),
    commit: "abc", startedAt: new Date(0), now: () => NOW,
  });
  return { status: await svc.status(co.id), db: opened.db, co, companyId: co.id };
}

describe("server_status workspaceDisk section", () => {
  it("gives the stored figure, when it was read and the folder sizes", async () => {
    const { status } = await setup({
      used: Math.round(47.26 * GIB),
      checkedAt: new Date(NOW.getTime() - 25 * 60_000),
      folders: { totalBytes: 491 * GIB, folders: [{ key: "workspaces", bytes: 60 * GIB, inDockerVolume: false }, { key: "opencode", bytes: 5.5 * GIB, inDockerVolume: true, insideKey: "runnerData" }] },
    });
    expect(status.workspaceDisk).toMatchObject({
      reported: true,
      workspacesGb: 47.3,
      readAt: "2026-12-21T08:35:00.000Z",
      ageSeconds: 25 * 60,
      folders: { note: expect.stringContaining("may be older than readAt"), volumeTotalBytes: 491 * GIB, list:[{ key: "workspaces", gb: 60 }, { key: "opencode", gb: 5.5, insideKey: "runnerData" }] },
    });
  });

  it("says no report yet, without a made-up figure, when the runner has not sent one", async () => {
    const { status } = await setup({});
    expect(status.workspaceDisk).toMatchObject({ reported: false });
    expect(status.workspaceDisk).not.toHaveProperty("workspacesGb");
  });

  it("says there is no runner when the company has none", async () => {
    const { status } = await setup(null);
    expect(status.workspaceDisk).toMatchObject({ reported: false, note: "This company has no runner." });
  });

  it("keeps folders null for an older runner that sent no folder sizes", async () => {
    const { status } = await setup({ used: 10 * GIB, checkedAt: NOW });
    expect(status.workspaceDisk).toMatchObject({ reported: true, workspacesGb: 10, ageSeconds: 0, folders: null });
  });

  // BOS-4561: per-ticket copy sizes come from the runner's last stored disk report, biggest first, with the stated cap.
  it("lists each ticket copy's size from the runner's last disk report, with the stated limit and total", async () => {
    const { status, db, co } = await setup({ used: 10 * GIB, checkedAt: NOW, tickets: { total: 52, tickets: [] } });
    const [p] = await db.insert(projects).values({ companyId: co.id, name: "Project" }).returning();
    const [big] = await db.insert(tickets).values({ companyId: co.id, projectId: p!.id, title: "Big" }).returning();
    const [small] = await db.insert(tickets).values({ companyId: co.id, projectId: p!.id, title: "Small" }).returning();
    await db.update(runners).set({ diskTickets: { total: 52, tickets: [{ ticketId: big!.id, bytes: 2 * GIB }, { ticketId: small!.id, bytes: 1000 }] } });
    const fresh = serverStatusService(db, {
      role: () => "leader", isConnected: () => false, hold: async () => null,
      errors: { recent: () => [], count: () => 0, untagged: () => 0 } as never,
      deploy: async () => ({ enabled: true, pending: false, status: null, available: null }),
      commit: "abc", startedAt: new Date(0), now: () => NOW,
    });
    const read = await fresh.status(co.id);
    expect(read.workspaceDisk).toMatchObject({
      reported: true,
      tickets: {
        limit: 50,
        total: 52,
        count: 2,
        list: [{ ticketId: big!.id, bytes: 2 * GIB, gb: 2 }, { ticketId: small!.id, bytes: 1000, gb: 0 }],
      },
    });
    expect(status.workspaceDisk).toMatchObject({ tickets: { limit: 50, total: 52, list: [] } });
  });

  // BOS-4561: never list another company's ticket, even if the stored list somehow names one.
  it("lists only the company's own tickets and says the list's size limit", async () => {
    const { db, co } = await setup({ used: 10 * GIB, checkedAt: NOW });
    const [p] = await db.insert(projects).values({ companyId: co.id, name: "Project" }).returning();
    const [own] = await db.insert(tickets).values({ companyId: co.id, projectId: p!.id, title: "Own" }).returning();
    const [other] = await db.insert(companies).values({ name: "Other" }).returning();
    const [op] = await db.insert(projects).values({ companyId: other!.id, name: "Theirs" }).returning();
    const [theirs] = await db.insert(tickets).values({ companyId: other!.id, projectId: op!.id, title: "Theirs" }).returning();
    await db.update(runners).set({ diskTickets: { total: 2, tickets: [{ ticketId: theirs!.id, bytes: 9 * GIB }, { ticketId: own!.id, bytes: GIB }] } });
    const svc = serverStatusService(db, {
      role: () => "leader", isConnected: () => false, hold: async () => null,
      errors: { recent: () => [], count: () => 0, untagged: () => 0 } as never,
      deploy: async () => ({ enabled: true, pending: false, status: null, available: null }),
      commit: "abc", startedAt: new Date(0), now: () => NOW,
    });
    const read = await svc.status(co.id);
    const t = (read.workspaceDisk as { tickets: { limit: number; total: number; note: string; list: { ticketId: string }[] } }).tickets;
    expect(t.limit).toBe(50);
    expect(t.note).toContain("At most 50");
    expect(t.list.map((x) => x.ticketId)).toEqual([own!.id]);
  });

  it("gives the stored kept-scratch total and lists only folders over the per-ticket ceiling", async () => {
    const { status } = await setup({
      used: 20 * GIB,
      checkedAt: NOW,
      scratch: [
        { ticketId: "11111111-1111-4111-8111-111111111111", bytes: 6 * GIB },
        { ticketId: "22222222-2222-4222-8222-222222222222", bytes: 2 * GIB },
        { ticketId: "33333333-3333-4333-8333-333333333333", bytes: 5 * GIB },
        { ticketId: "44444444-4444-4444-8444-444444444444", bytes: 8 * GIB },
      ],
    });
    expect(status.workspaceDisk).toMatchObject({
      scratch: {
        reported: true,
        totalBytes: 21 * GIB,
        totalGb: 21,
        folderCount: 4,
        overCeilingBytes: 5 * GIB,
        overCeiling: [
          { ticketId: "44444444-4444-4444-8444-444444444444", bytes: 8 * GIB, gb: 8 },
          { ticketId: "11111111-1111-4111-8111-111111111111", bytes: 6 * GIB, gb: 6 },
        ],
      },
    });
  });

  it("says kept scratch is not reported, never 0, when none is stored", async () => {
    const { status } = await setup({ used: 10 * GIB, checkedAt: NOW });
    expect(status.workspaceDisk).toMatchObject({ scratch: { reported: false } });
    const scratch = (status.workspaceDisk as { scratch: Record<string, unknown> }).scratch;
    expect(scratch).not.toHaveProperty("totalGb");
    expect(scratch).not.toHaveProperty("totalBytes");
    expect(scratch).not.toHaveProperty("groups");
    expect(scratch).not.toHaveProperty("finishedOver7h");
    expect(scratch).not.toHaveProperty("largest");
  });

  it("gives a real 0 when the runner reported an empty kept-scratch list", async () => {
    const { status } = await setup({ used: 10 * GIB, checkedAt: NOW, scratch: [] });
    expect(status.workspaceDisk).toMatchObject({
      scratch: {
        reported: true, readAt: NOW.toISOString(), totalBytes: 0, totalGb: 0, folderCount: 0, overCeiling: [], largest: [],
        groups: {
          doneOrCancelled: { folderCount: 0, bytes: 0, gb: 0 },
          watching: { folderCount: 0, bytes: 0, gb: 0 },
          otherOpen: { folderCount: 0, bytes: 0, gb: 0 },
          unmatched: { folderCount: 0, bytes: 0, gb: 0 },
        },
        finishedOver7h: { hours: 7, count: 0, totalBytes: 0, totalGb: 0, largest: [] },
      },
    });
  });

  // BOS-4993: the stored kept-scratch list is split by each ticket's state, with the groups adding up to the total.
  it("splits kept scratch by ticket state and the groups add up to the scratch total (BOS-4993)", async () => {
    const done = "a0000000-0000-4000-8000-000000000001";
    const cancelled = "a0000000-0000-4000-8000-000000000002";
    const watching = "a0000000-0000-4000-8000-000000000003";
    const open = "a0000000-0000-4000-8000-000000000004";
    const unknown = "a0000000-0000-4000-8000-000000000099";
    const { status } = await setup(
      {
        used: 30 * GIB,
        checkedAt: NOW,
        scratch: [
          { ticketId: done, bytes: 10 * GIB },
          { ticketId: cancelled, bytes: 3 * GIB },
          { ticketId: watching, bytes: 4 * GIB },
          { ticketId: open, bytes: 2 * GIB },
          { ticketId: unknown, bytes: 5 * GIB },
        ],
      },
      {
        prefix: "TST",
        tickets: [
          { id: done, number: 1, state: "done", changedAt: new Date(NOW.getTime() - 2 * 3_600_000) },
          { id: cancelled, number: 2, state: "done", outcome: "cancelled", changedAt: new Date(NOW.getTime() - 2 * 3_600_000) },
          { id: watching, number: 3, state: "watching", changedAt: new Date(NOW.getTime() - 2 * 3_600_000) },
          { id: open, number: 4, state: "in_progress", changedAt: new Date(NOW.getTime() - 2 * 3_600_000) },
        ],
      },
    );
    const scratch = (status.workspaceDisk as { scratch: Record<string, any> }).scratch;
    expect(scratch).toMatchObject({
      reported: true,
      readAt: NOW.toISOString(),
      totalBytes: 24 * GIB,
      folderCount: 5,
      groups: {
        doneOrCancelled: { folderCount: 2, bytes: 13 * GIB, gb: 13 },
        watching: { folderCount: 1, bytes: 4 * GIB, gb: 4 },
        otherOpen: { folderCount: 1, bytes: 2 * GIB, gb: 2 },
        unmatched: { folderCount: 1, bytes: 5 * GIB, gb: 5 },
      },
    });
    const groups = Object.values(scratch.groups) as { folderCount: number; bytes: number }[];
    expect(groups.reduce((sum, g) => sum + g.bytes, 0)).toBe(scratch.totalBytes);
    expect(groups.reduce((sum, g) => sum + g.folderCount, 0)).toBe(scratch.folderCount);
    expect(scratch.largest.map((f: { ref: string | null; state: string; bytes: number }) => [f.ref, f.state, f.bytes])).toEqual([
      ["TST-1", "done", 10 * GIB],
      [null, "unknown", 5 * GIB],
      ["TST-3", "watching", 4 * GIB],
      ["TST-2", "cancelled", 3 * GIB],
      ["TST-4", "in_progress", 2 * GIB],
    ]);
  });

  // BOS-4993: done or cancelled tickets finished more than 7 hours before the reading and still holding scratch are called out.
  it("lists done tickets finished over 7 hours before the reading as still held, not recent ones or watching tickets (BOS-4993)", async () => {
    const oldDone = "b0000000-0000-4000-8000-000000000001";
    const oldCancelled = "b0000000-0000-4000-8000-000000000002";
    const recentDone = "b0000000-0000-4000-8000-000000000003";
    const oldWatching = "b0000000-0000-4000-8000-000000000004";
    const { status } = await setup(
      {
        used: 30 * GIB,
        checkedAt: NOW,
        scratch: [
          { ticketId: oldDone, bytes: 10 * GIB },
          { ticketId: oldCancelled, bytes: 1 * GIB },
          { ticketId: recentDone, bytes: 9 * GIB },
          { ticketId: oldWatching, bytes: 8 * GIB },
        ],
      },
      {
        prefix: "TST",
        tickets: [
          { id: oldDone, number: 1, state: "done", changedAt: new Date(NOW.getTime() - 8 * 3_600_000) },
          { id: oldCancelled, number: 2, state: "done", outcome: "cancelled", changedAt: new Date(NOW.getTime() - 8 * 3_600_000) },
          { id: recentDone, number: 3, state: "done", changedAt: new Date(NOW.getTime() - 6 * 3_600_000) },
          { id: oldWatching, number: 4, state: "watching", changedAt: new Date(NOW.getTime() - 100 * 3_600_000) },
        ],
      },
    );
    const finished = (status.workspaceDisk as { scratch: { finishedOver7h: any } }).scratch.finishedOver7h;
    expect(finished).toMatchObject({ hours: 7, count: 2, totalBytes: 11 * GIB, totalGb: 11 });
    expect(finished.largest.map((f: { ref: string; state: string; bytes: number }) => [f.ref, f.state, f.bytes])).toEqual([
      ["TST-1", "done", 10 * GIB],
      ["TST-2", "cancelled", 1 * GIB],
    ]);
    expect(finished.largest[0].finishedAt).toBe(new Date(NOW.getTime() - 8 * 3_600_000).toISOString());
  });

  // BOS-4993: only the asking company's runner and tickets are read; another company's ticket id in the list matches no ticket.
  it("never shows another company's runner or tickets (BOS-4993)", async () => {
    const mine = "c0000000-0000-4000-8000-000000000001";
    const theirs = "c0000000-0000-4000-8000-000000000002";
    const { status } = await setup(
      { used: 12 * GIB, checkedAt: NOW, scratch: [{ ticketId: mine, bytes: 6 * GIB }, { ticketId: theirs, bytes: 4 * GIB }] },
      {
        companyName: "Mine",
        prefix: "MINE",
        tickets: [{ id: mine, number: 1, state: "done", changedAt: new Date(NOW.getTime() - 10 * 3_600_000) }],
        other: {
          name: "Other",
          prefix: "OTH",
          runner: { used: 99 * GIB, checkedAt: NOW, scratch: [{ ticketId: theirs, bytes: 90 * GIB }] },
          tickets: [{ id: theirs, number: 7, state: "done", changedAt: new Date(NOW.getTime() - 10 * 3_600_000) }],
        },
      },
    );
    const scratch = (status.workspaceDisk as { scratch: Record<string, any> }).scratch;
    expect(scratch.totalBytes).toBe(10 * GIB);
    expect(scratch.groups).toMatchObject({
      doneOrCancelled: { folderCount: 1, bytes: 6 * GIB },
      unmatched: { folderCount: 1, bytes: 4 * GIB },
    });
    expect(scratch.finishedOver7h).toMatchObject({ count: 1, totalBytes: 6 * GIB });
    expect(scratch.finishedOver7h.largest.map((f: { ref: string }) => f.ref)).toEqual(["MINE-1"]);
    expect(scratch.largest.map((f: { ref: string | null; state: string; bytes: number }) => [f.ref, f.state, f.bytes])).toEqual([
      ["MINE-1", "done", 6 * GIB],
      [null, "unknown", 4 * GIB],
    ]);
    const shown = JSON.stringify(status.workspaceDisk);
    expect(shown).not.toContain("OTH-7");
    expect(shown).not.toContain(String(90 * GIB));
    expect(shown).not.toContain(String(99 * GIB));
  });

  it("says both per-ticket figures are stored below, not that sizes are missing", async () => {
    const { status } = await setup({ used: 10 * GIB, checkedAt: NOW });
    expect(status.workspaceDisk.note).not.toMatch(/not stored per ticket/i);
    expect(status.workspaceDisk.note).toContain("ticket working-copy sizes");
    expect(status.workspaceDisk.note).toContain("kept scratch");
  });

  it("is readable as its own section and listed in the summary", async () => {
    const { status } = await setup({ used: 10 * GIB, checkedAt: NOW });
    const read = sectionPart(status, "workspaceDisk");
    expect(read.keys).toContain("workspaceDisk");
    expect(JSON.parse(read.part)).toMatchObject({ workspacesGb: 10 });
    expect(Object.keys((serverStatusSummary(status).sections as { sizes: object }).sizes)).toContain("workspaceDisk");
  });
});
