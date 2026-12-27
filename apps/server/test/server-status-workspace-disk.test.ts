import { afterEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { companies, runners } from "../src/db/schema.js";
import { sectionPart, serverStatusService, serverStatusSummary } from "../src/services/server-status.js";

// BOS-4498: server_status carries the runner's last stored workspace disk report (the figure Settings → Runner "Workspaces" shows),
// so an agent can read it without an owner screenshot. Read from the stored columns; nothing is measured.
const GIB = 1024 ** 3;
const NOW = new Date("2026-12-21T09:00:00Z");

let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

async function setup(runner: null | { used?: number; checkedAt?: Date; folders?: unknown; scratch?: { ticketId: string; bytes: number }[] | null }) {
  const opened = await openPglite();
  close = opened.close;
  const [co] = await opened.db.insert(companies).values({ name: "Co" }).returning();
  if (runner) {
    await opened.db.insert(runners).values({ companyId: co!.id, tokenHash: "h", diskUsedBytes: runner.used ?? null, diskCheckedAt: runner.checkedAt ?? null, diskFolders: runner.folders as never, diskScratch: runner.scratch ?? null });
  }
  const svc = serverStatusService(opened.db, {
    role: () => "leader", isConnected: () => false, hold: async () => null,
    errors: { recent: () => [], count: () => 0, untagged: () => 0 } as never,
    deploy: async () => ({ enabled: true, pending: false, status: null, available: null }),
    commit: "abc", startedAt: new Date(0), now: () => NOW,
  });
  return { status: await svc.status(co!.id) };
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

  it("its note no longer says per-ticket sizes are not stored by the server", async () => {
    const { status } = await setup({ used: 10 * GIB, checkedAt: NOW });
    expect(status.workspaceDisk.note).not.toMatch(/per-ticket sizes are not stored/i);
    expect(status.workspaceDisk.note).toContain("not stored per ticket");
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
