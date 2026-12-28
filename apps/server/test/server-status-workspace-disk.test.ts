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

async function setup(runner: null | { used?: number; checkedAt?: Date; folders?: unknown; scratch?: { ticketId: string; bytes: number }[] | null; tickets?: unknown }) {
  const opened = await openPglite();
  close = opened.close;
  const [co] = await opened.db.insert(companies).values({ name: "Co" }).returning();
  if (runner) {
    await opened.db.insert(runners).values({ companyId: co!.id, tokenHash: "h", diskUsedBytes: runner.used ?? null, diskCheckedAt: runner.checkedAt ?? null, diskFolders: runner.folders as never, diskScratch: runner.scratch ?? null, diskTickets: runner.tickets as never });
  }
  const svc = serverStatusService(opened.db, {
    role: () => "leader", isConnected: () => false, hold: async () => null,
    errors: { recent: () => [], count: () => 0, untagged: () => 0 } as never,
    deploy: async () => ({ enabled: true, pending: false, status: null, available: null }),
    commit: "abc", startedAt: new Date(0), now: () => NOW,
  });
  return { status: await svc.status(co!.id), db: opened.db, co: co! };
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
  });

  it("gives a real 0 when the runner reported an empty kept-scratch list", async () => {
    const { status } = await setup({ used: 10 * GIB, checkedAt: NOW, scratch: [] });
    expect(status.workspaceDisk).toMatchObject({ scratch: { reported: true, totalBytes: 0, totalGb: 0, folderCount: 0, overCeiling: [] } });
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
