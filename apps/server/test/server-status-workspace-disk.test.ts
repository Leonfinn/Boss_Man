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

async function setup(runner: null | { used?: number; checkedAt?: Date; folders?: unknown }) {
  const opened = await openPglite();
  close = opened.close;
  const [co] = await opened.db.insert(companies).values({ name: "Co" }).returning();
  if (runner) {
    await opened.db.insert(runners).values({ companyId: co!.id, tokenHash: "h", diskUsedBytes: runner.used ?? null, diskCheckedAt: runner.checkedAt ?? null, diskFolders: runner.folders as never });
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

  it("is readable as its own section and listed in the summary", async () => {
    const { status } = await setup({ used: 10 * GIB, checkedAt: NOW });
    const read = sectionPart(status, "workspaceDisk");
    expect(read.keys).toContain("workspaceDisk");
    expect(JSON.parse(read.part)).toMatchObject({ workspacesGb: 10 });
    expect(Object.keys((serverStatusSummary(status).sections as { sizes: object }).sizes)).toContain("workspaceDisk");
  });
});
