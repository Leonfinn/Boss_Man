import { afterEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { companies, runners } from "../src/db/schema.js";
import { dataHealthService, type BackupsReport, type DockerDf } from "../src/services/data-health.js";
import { sectionPart, serverStatusService, serverStatusSummary } from "../src/services/server-status.js";

// BOS-4721: server_status carries the Server health disk card's last stored figures (every line's name, size, ceiling
// when it has one, what is inside it, used and total, when read) from the same service and stored reports the card reads.
const GB = 1024 ** 3;
const NOW = new Date();
const REPORTED_AT = new Date(NOW.getTime() - 30 * 60_000);
const statfs = () => ({ bsize: 1024, blocks: (500 * GB) / 1024, bavail: (200 * GB) / 1024 });
const df: DockerDf = { images: { size: 19 * GB, reclaimable: 4 * GB }, buildCache: { size: 20 * GB, reclaimable: 20 * GB }, volumes: { size: 5 * GB, reclaimable: 0 }, containers: { size: 1 * GB, reclaimable: 0 } };
const backups: BackupsReport = { totalBytes: 3 * GB, limitBytes: 35 * GB, bossman: { bytes: 1 * GB, files: 4 }, rebuild: { bytes: 1 * GB, files: 2 }, daily: { bytes: 1 * GB, files: 7 } };
const storedFolders = {
  totalBytes: 500 * GB,
  foldersReadAt: REPORTED_AT.toISOString(),
  folders: [
    { key: "workspaces" as const, bytes: 60 * GB, inDockerVolume: false, inside: [{ name: "tickets", bytes: 40 * GB }, { name: "scratch", bytes: 20 * GB }] },
    {
      key: "runnerData" as const,
      bytes: 87 * GB,
      inDockerVolume: false,
      inside: [
        { name: "OpenCode history in agent homes", bytes: 34 * GB },
        { name: "Claude run history in agent homes", bytes: 20 * GB },
        { name: "download caches in agent homes", bytes: 15 * GB },
        { name: "the rest of the agent homes", bytes: 18 * GB },
      ],
    },
    { key: "opencode" as const, bytes: 75 * GB, inDockerVolume: false, inside: [{ name: "opencode.db", bytes: 60 * GB }, { name: "snapshots", bytes: 15 * GB }] },
  ],
  opencodeDatabases: { databases: 2, bytes: 50 * GB, freeBytes: 0, notIncremental: 0, sessions: 100, oldestDays: 2, largestBytes: 25 * GB },
};

let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

async function setup(opts: { report?: boolean; hostReports?: boolean; legacyFolders?: boolean; otherCompany?: string } = {}) {
  const opened = await openPglite();
  close = opened.close;
  const [co] = await opened.db.insert(companies).values({ name: "Co" }).returning();
  if (opts.otherCompany) {
    const [other] = await opened.db.insert(companies).values({ name: opts.otherCompany }).returning();
    await opened.db.insert(runners).values({ companyId: other!.id, tokenHash: "other", diskCheckedAt: REPORTED_AT, diskFolders: { totalBytes: 500 * GB, folders: [{ key: "claude", bytes: 4 * GB, inDockerVolume: false }] } as never });
  }
  if (opts.report !== false) {
    const { foldersReadAt: _readAt, ...storedWithoutReadTime } = storedFolders;
    await opened.db.insert(runners).values({ companyId: co!.id, tokenHash: "h", diskUsedBytes: 47 * GB, diskCheckedAt: REPORTED_AT, diskFolders: (opts.legacyFolders ? storedWithoutReadTime : storedFolders) as never });
  }
  const hasRunner = opts.report !== false;
  const stored = opts.hostReports ?? hasRunner;
  const deps = {
    role: () => "leader", isConnected: () => false, hold: async () => null,
    errors: { recent: () => [], count: () => 0, untagged: () => 0 } as never,
    deploy: async () => ({ enabled: true, pending: false, status: null, available: null }),
    dockerDf: async () => (stored ? df : null),
    backupsReport: async () => (stored ? backups : null),
    statfs,
    commit: "abc", startedAt: new Date(0), now: () => NOW,
  };
  const svc = serverStatusService(opened.db, deps);
  const cardSvc = dataHealthService(opened.db, { now: deps.now, statfs, dockerDf: deps.dockerDf, backupsReport: deps.backupsReport });
  return { status: await svc.status(co!.id), cardSvc };
}

describe("server_status diskCard section (BOS-4721)", () => {
  it("has every disk card line, ceiling, inside split, used/total and read time, equal to what the card's own service gives on the same stored report", async () => {
    const { status, cardSvc } = await setup();
    const card = await cardSvc.read();
    const cardView = await cardSvc.diskCard();
    const view = status.diskCard;
    expect(view.reported).toBe(true);
    if (!view.reported) throw new Error("expected a stored report");
    expect(cardView.reported).toBe(true);
    if (!cardView.reported) throw new Error("expected the card service to see the stored report");

    // Equal to the card's own service on the same stored reports: used, total, every line, and when the report was read.
    expect(view.usedBytes).toBe(card.breakdown!.total);
    expect(view.totalBytes).toBe(card.disk!.totalBytes);
    expect(view.freeBytes).toBe(card.disk!.freeBytes);
    expect(view.readAt).toBe(REPORTED_AT.toISOString());
    expect(view.readAt).toBe(cardView.readAt);
    expect(view.ageSeconds).toBe(30 * 60);

    const cardLines = [
      ...card.breakdown!.parts.map((p) => ({ p, kind: "part" as const })),
      ...card.breakdown!.apart.map((p) => ({ p, kind: "apart" as const })),
    ];
    const viewLines = view.lines.filter((l) => l.kind !== "leftover");
    expect(viewLines).toHaveLength(cardLines.length);
    cardLines.forEach(({ p, kind }, i) => {
      const l = viewLines[i]!;
      expect(l.name).toBe(p.label);
      expect(l.kind).toBe(kind);
      expect(l.bytes).toBe(p.value);
      expect(l.ceilingBytes).toBe(p.ceiling);
      expect(l.inside).toEqual(p.inside ? p.inside.map((x) => ({ ...x, gb: Math.round((x.bytes / GB) * 10) / 10 })) : undefined);
      expect(l.note).toBe(p.note ?? null);
    });
    expect(view.sumBytes).toBe(card.breakdown!.sum);
    expect(view.remainderBytes).toBe(card.breakdown!.remainder);
    const leftover = view.lines.find((l) => l.kind === "leftover");
    expect(leftover).toMatchObject({ name: "Not itemised", bytes: card.breakdown!.remainder });

    // The lines the ticket names: OpenCode run history with its ceiling and inside parts, Runner working data with its four-way split.
    const opencode = view.lines.find((l) => l.key === "opencode")!;
    expect(opencode).toMatchObject({ name: "OpenCode run history", bytes: 75 * GB, gb: 75, ceilingBytes: 15 * GB, ceilingGb: 15 });
    expect(opencode.inside).toEqual([{ name: "opencode.db", bytes: 60 * GB, gb: 60 }, { name: "snapshots", bytes: 15 * GB, gb: 15 }]);
    const working = view.lines.find((l) => l.key === "runnerData")!;
    expect(working).toMatchObject({ name: "Runner working data", bytes: 87 * GB, gb: 87, ceilingBytes: null });
    expect(working.inside?.map((x) => [x.name, x.gb])).toEqual([
      ["OpenCode history in agent homes", 34], ["Claude run history in agent homes", 20], ["the rest of the agent homes", 18], ["download caches in agent homes", 15],
    ]);
  });

  it("says no report is stored yet instead of showing zeros", async () => {
    const { status } = await setup({ report: false });
    const view = status.diskCard;
    expect(view).toMatchObject({ reported: false });
    expect(view).toMatchObject({ note: expect.stringContaining("No Server health disk report has been stored yet") });
    expect(view).not.toHaveProperty("usedBytes");
    expect(view).not.toHaveProperty("lines");
    expect(JSON.stringify(view)).not.toContain('"gb":0');
  });

  it("does not claim a read time when only the Docker and backup host reports are stored (no runner folder report)", async () => {
    const { status } = await setup({ report: false, hostReports: true });
    const view = status.diskCard;
    expect(view.reported).toBe(true);
    if (!view.reported) throw new Error("expected stored host reports");
    expect(view.readAt).toBeNull();
    expect(view.ageSeconds).toBeNull();
    expect(view.note).toMatch(/When the folder sizes were read is unknown/);
  });

  it("does not claim a read time for a runner folder row saved before its read time was kept", async () => {
    const { status } = await setup({ legacyFolders: true });
    const view = status.diskCard;
    expect(view.reported).toBe(true);
    if (!view.reported) throw new Error("expected a stored report");
    expect(view.readAt).toBeNull();
    expect(view.ageSeconds).toBeNull();
    expect(view.note).toMatch(/saved before its read time was kept/);
  });

  it("holds no host path, address or other company's name", async () => {
    const { status } = await setup({ otherCompany: "Example Other Co" });
    const json = JSON.stringify(status.diskCard);
    expect(json).not.toContain("Example Other Co");
    expect(json).not.toMatch(/\/home\/|\/var\/|\/tmp\/|\/opt\/|\/srv\//);
    expect(json).not.toMatch(/https?:\/\//);
    expect(json).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
  });

  it("is readable as its own section and listed in the summary", async () => {
    const { status } = await setup();
    const read = sectionPart(status, "diskCard");
    expect(read.keys).toContain("diskCard");
    expect(JSON.parse(read.part)).toMatchObject({ reported: true });
    expect(Object.keys((serverStatusSummary(status).sections as { sizes: object }).sizes)).toContain("diskCard");
  });
});
