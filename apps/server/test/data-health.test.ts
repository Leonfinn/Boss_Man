import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, companies,decisions, projects, runners, serverSizeReadings, settings, tickets } from "../src/db/schema.js";
import { limitCounts, recordLimitHit, resetLimitCounts } from "../src/db/limit-counts.js";
import { makeLimitWatcher, dbPoolLimits } from "../src/db/client.js";
import { maskQuery, dataHealthService, HEALTH_LIMITS, type BackupsReport, type DockerDf, type ContainerReading, type ContainersStatus } from "../src/services/data-health.js";
import type { RunnerFolders } from "../src/services/disk-breakdown.js";

const GB = 1024 ** 3;
const DAY = 86_400_000;
let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  resetLimitCounts();
  await close?.();
  close = undefined;
});

// reservedGb: space the filesystem keeps back for root, as free blocks a normal user cannot use (bfree − bavail). Left out: no free-block count at all.
const disk = (freeGb: number, totalGb = 100, reservedGb?: number) => () => ({ bsize: 1024, blocks: (totalGb * GB) / 1024, bavail: (freeGb * GB) / 1024, ...(reservedGb === undefined ? {} : { bfree: ((freeGb + reservedGb) * GB) / 1024 }) });

async function setup(opts: { freeGb?: number; totalGb?: number; reservedGb?: number; at?: Date; dockerDf?: () => Promise<DockerDf | null>; workspacesBytes?: () => Promise<number | null>; runnerFolders?: () => Promise<RunnerFolders[]>; backupsBytes?: () => Promise<number | null>; containers?: () => Promise<ContainerReading[] | null>; containersStatus?: () => Promise<ContainersStatus | null>; imageInstall?: () => boolean; backupsReport?: () => Promise<BackupsReport | null> } = {}) {
  await close?.();
  close = undefined;
  const opened = await openPglite();
  close = opened.close;
  let clock = opts.at ?? new Date("2026-11-23T09:00:00Z");
  const [co] = await opened.db.insert(companies).values({ name: "Co" }).returning({ id: companies.id });
  const svc = dataHealthService(opened.db, {
    now: () => clock,
    statfs: disk(opts.freeGb ?? 50, opts.totalGb, opts.reservedGb),
    dockerDf: opts.dockerDf,
    workspacesBytes: opts.workspacesBytes ?? (async () => null),
    // The tests that do not look at the new parts get none, so the figures they check stay as they were.
    runnerFolders: opts.runnerFolders ?? (async () => []),
    backupsBytes: opts.backupsBytes ?? (async () => null),
    containers: opts.containers,
    containersStatus: opts.containersStatus,
    imageInstall: opts.imageInstall,
    backupsReport: opts.backupsReport ?? (async () => null),
  });
  return { db: opened.db, svc, companyId: co!.id, setClock: (d: Date) => (clock = d) };
}

describe("maskQuery", () => {
  it("removes values and cuts at 80 characters", () => {
    expect(maskQuery("select * from users where email = 'a@example.com' and id = 42 and x = $1")).toBe("select * from users where email = ? and id = ? and x = ?");
    expect(maskQuery("select " + "a, ".repeat(60)).length).toBe(80);
    expect(maskQuery("insert into t values ('it''s secret', 7)")).not.toMatch(/secret|7/);
  });
  it("masks dollar-quoted text, with and without a tag", () => {
    expect(maskQuery("update t set a = $$top secret$$ where b = $tag$it's hidden$tag$ and c = 1")).toBe("update t set a = ? where b = ? and c = ?");
  });
  it("masks E'…' strings with escaped quotes", () => {
    expect(maskQuery("select * from t where a = E'it\\'s secret' and b = 2")).toBe("select * from t where a = ? and b = ?");
  });
  it("masks from a quote left open by the text limit to the end", () => {
    expect(maskQuery("select * from t where a = 'half a secret")).toBe("select * from t where a = ?");
    expect(maskQuery("select * from t where a = E'half \\'secret")).toBe("select * from t where a = ?");
    expect(maskQuery("select * from t where a = $$half secret")).toBe("select * from t where a = ?");
  });
});

describe("limit counts", () => {
  it("counts what the limit watcher sees, over the last 24 hours only", () => {
    const watch = makeLimitWatcher(dbPoolLimits({}), () => undefined);
    watch({ code: "57014", message: "canceling statement due to statement timeout" });
    watch({ message: "timeout exceeded when trying to connect" });
    watch({ message: "timeout exceeded when trying to connect" });
    expect(limitCounts()).toEqual({ statementTimeouts: 1, poolFull: 2 });
    recordLimitHit("statement", Date.now() - 2 * DAY);
    expect(limitCounts().statementTimeouts).toBe(1);
  });
});

describe("server health", () => {
  it("reads the disk and database size, and keeps one reading a day", async () => {
    const { svc, db } = await setup();
    const h = await svc.read();
    expect(h.disk).toMatchObject({ freeBytes: 50 * GB, totalBytes: 100 * GB, freePercent: 50 });
    expect(h.database.bytes).toBeGreaterThan(0);
    await svc.read();
    expect(await db.select().from(serverSizeReadings)).toHaveLength(1);
    expect(h.warnings).toEqual([]);
  });

  it("returns the last 14 daily readings, oldest first", async () => {
    const { svc, db } = await setup({ at: new Date("2026-11-23T09:00:00Z") });
    for (let i = 1; i <= 20; i++) {
      const day = new Date(Date.UTC(2026, 10, 23) - i * 86_400_000).toISOString().slice(0, 10);
      await db.insert(serverSizeReadings).values({ day, dbBytes: 1000 + i, recordedAt: new Date() });
    }
    const h = await svc.read();
    expect(h.history).toHaveLength(14);
    expect(h.history[0]!.day).toBe("2026-11-10");
    expect(h.history[13]!.day).toBe("2026-11-23");
    expect(h.history[12]).toEqual({ day: "2026-11-22", bytes: 1001 });
  });

  it("returns 3 readings as 3 and an empty history without error", async () => {
    const { svc, db } = await setup();
    for (const [i, day] of ["2026-11-20", "2026-11-21", "2026-11-22"].entries()) {
      await db.insert(serverSizeReadings).values({ day, dbBytes: 100 + i, recordedAt: new Date() });
    }
    const h = await svc.read(); // today's reading makes 4
    expect(h.history.map((r) => r.day)).toEqual(["2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23"]);
    expect(h.database.dayAgoBytes).toBe(102);
    expect(h.database.weekAgoBytes).toBeNull();
  });

  it("returns an empty history when the size can't be read and nothing is stored", async () => {
    const none = await setup();
    const stubbed = new Proxy(none.db, { get: (t, p, r) => (p === "execute" ? async () => { throw new Error("no size"); } : Reflect.get(t, p, r)) });
    const h = await dataHealthService(stubbed, { statfs: disk(50) }).read();
    expect(h.history).toEqual([]);
    expect(h.database.bytes).toBeNull();
  });

  it("warns below 10% or 5 GB free, with one open card per company", async () => {
    const low = await setup({ freeGb: 9 }); // 9% of 100 GB
    expect(await low.svc.checkWarnings()).toBe(1);
    expect(await low.svc.checkWarnings()).toBe(0);
    const [d] = await low.db.select().from(decisions).where(eq(decisions.companyId, low.companyId));
    expect(d!.question).toMatch(/9\.0 GB free of 100\.0 GB/);
    low.setClock(new Date("2026-11-24T09:00:00Z"));
    expect(await low.svc.checkWarnings()).toBe(0);
  });

  it("raises again when the disk is fixed and fills up again the same day, and a day after an answer (BOS-4788)", async () => {
    let freeGb = 9;
    const at = new Date("2026-11-23T09:00:00Z");
    const low = await setup({ at });
    const svc = dataHealthService(low.db, { now: () => clock, statfs: () => disk(freeGb)(), workspacesBytes: async () => null, runnerFolders: async () => [], backupsBytes: async () => null, backupsReport: async () => null });
    let clock = at;
    const cards = async () => (await low.db.select().from(decisions).where(eq(decisions.companyId, low.companyId))).filter((d) => d.question.startsWith("The server's data disk is running low"));
    const answer =() => low.db.update(decisions).set({ status: "answered", answer: "Got it", answeredAt: clock }).where(eq(decisions.status, "open"));
    expect(await svc.checkWarnings()).toBe(1);
    await answer();
    expect(await svc.checkWarnings()).toBe(0);
    // Hovering just over the 10 GB level is not "fixed".
    freeGb = 10.5;
    expect(await svc.checkWarnings()).toBe(0);
    freeGb = 9;
    expect(await svc.checkWarnings()).toBe(0);
    freeGb = 50;
    expect(await svc.checkWarnings()).toBe(0);
    freeGb = 9;
    expect(await svc.checkWarnings()).toBe(1);
    // Unchanged and answered: quiet for a day, then asked again.
    await answer();
    clock = new Date(at.getTime() + DAY - 1);
    expect(await svc.checkWarnings()).toBe(0);
    clock = new Date(at.getTime() + DAY);
    expect(await svc.checkWarnings()).toBe(1);
    expect(await cards()).toHaveLength(3);
  });

  it("closes an unpressed disk card once the space is back, so the next shortage is a new card (BOS-4788)", async () => {
    let freeGb = 9;
    const low = await setup();
    const svc = dataHealthService(low.db, { statfs: () => disk(freeGb)(), workspacesBytes: async () => null, runnerFolders: async () => [], backupsBytes: async () => null, backupsReport: async () => null });
    const cards = async () => (await low.db.select().from(decisions).where(eq(decisions.companyId, low.companyId))).filter((d) => d.question.startsWith("The server's data disk is running low"));
    expect(await svc.checkWarnings()).toBe(1);
    // Hovering just over the 10 GB level leaves the card open.
    freeGb = 10.5;
    await svc.checkWarnings();
    expect((await cards()).map((d) => d.status)).toEqual(["open"]);
    freeGb = 50;
    await svc.checkWarnings();
    expect((await cards()).map((d) => d.status)).toEqual(["withdrawn"]);
    freeGb = 1;
    expect(await svc.checkWarnings()).toBe(1);
    const open = (await cards()).filter((d) => d.status === "open");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toContain("1.0 GB free");
  });

  it("does not warn at 10% or more, and warns on under 5 GB of a small disk", async () => {
    const ok = await setup({ freeGb: 11 });
    expect(await ok.svc.checkWarnings()).toBe(0);
    await close?.();
    const small = await setup({ freeGb: 4 });
    const svc = dataHealthService(small.db, { now: () => new Date("2026-11-23T09:00:00Z"), statfs: disk(4, 20) });
    expect(await svc.checkWarnings()).toBe(1);
  });

  it("warns when the database grew more than 50% in 7 days", async () => {
    const { svc, db, companyId } = await setup();
    const now = await svc.read();
    const bytes = now.database.bytes!;
    await db.insert(serverSizeReadings).values({ day: "2026-11-16", dbBytes: Math.floor(bytes / 1.6) });
    const h = await svc.read();
    expect(h.database.growthPercent7d).toBeGreaterThanOrEqual(59);
    expect(h.warnings.join(" ")).toMatch(/grew \d+% in 7 days/);
    expect(await svc.checkWarnings()).toBe(1);
    expect((await db.select().from(decisions).where(eq(decisions.companyId, companyId)))[0]!.question).toMatch(/grew/);
  });

  it("does not warn on 40% growth", async () => {
    const { svc, db } = await setup();
    const bytes = (await svc.read()).database.bytes!;
    await db.insert(serverSizeReadings).values({ day: "2026-11-16", dbBytes: Math.floor(bytes / 1.4) });
    expect((await svc.read()).warnings).toEqual([]);
  });

  it("keeps the disk's used and total bytes in the day's reading and lists them as the disk line", async () => {
    const { svc, db } = await setup({ freeGb: 50 });
    const h = await svc.read();
    const [row] = await db.select().from(serverSizeReadings);
    expect(row).toMatchObject({ diskUsedBytes: 50 * GB, diskTotalBytes: 100 * GB });
    expect(h.diskHistory).toEqual([{ day: "2026-11-23", usedBytes: 50 * GB, totalBytes: 100 * GB }]);
    expect(h.diskTrend).toBeNull(); // no reading from 7 days ago yet
  });

  it("warns when days to full at the 7-day rate is under 30, with 5% growth not reached", async () => {
    const { svc, db, companyId } = await setup({ freeGb: 50 }); // 50 GB used, 50 free
    // 7 days ago 46 GB used: +4 GB in 7 days (4% of the disk, under 5%), 0.57 GB a day, 87 days to full: no warning
    await db.insert(serverSizeReadings).values({ day: "2026-11-16", dbBytes: 50_000_000, diskUsedBytes: 46 * GB, diskTotalBytes: 100 * GB });
    expect((await svc.read()).warnings).toEqual([]);
    await db.delete(serverSizeReadings);
    const fast = dataHealthService(db, { now: () => new Date("2026-11-23T09:00:00Z"), statfs: disk(15, 100) }); // 85 used, 15 free (15%, above the last-line warning)
    await db.insert(serverSizeReadings).values({ day: "2026-11-16", dbBytes: 50_000_000, diskUsedBytes: 82 * GB, diskTotalBytes: 100 * GB });
    const h = await fast.read(); // +3 GB in 7 days = 0.43 GB a day, 35 days to full: no warning
    expect(h.warnings).toEqual([]);
    expect(h.diskTrend).toMatchObject({ daysToFull: 35 });
    await db.delete(serverSizeReadings);
    await db.insert(serverSizeReadings).values({ day: "2026-11-16", dbBytes: 50_000_000, diskUsedBytes: 79 * GB, diskTotalBytes: 100 * GB });
    const soon = dataHealthService(db, { now: () => new Date("2026-11-23T09:00:00Z"), statfs: disk(15, 100) }); // +6 GB (6%)
    expect((await soon.read()).warnings.join(" ")).toMatch(/filling up/);
    expect(await soon.checkWarnings()).toBe(1);
    expect(await soon.checkWarnings()).toBe(0);
    expect((await db.select().from(decisions).where(eq(decisions.companyId, companyId)))[0]!.question).toMatch(/full in about \d+ days/);
  });

  it("warns on days to full under 30 even when growth is under 5% of the disk", async () => {
    const { db } = await setup();
    await db.insert(serverSizeReadings).values({ day: "2026-11-16", dbBytes: 50_000_000, diskUsedBytes: 66 * GB, diskTotalBytes: 100 * GB });
    const svc = dataHealthService(db, { now: () => new Date("2026-11-23T09:00:00Z"), statfs: disk(15, 100) }); // 85 used, +19 GB: far over 5%
    expect((await svc.read()).warnings.join(" ")).toMatch(/filling up/);
    await db.delete(serverSizeReadings);
    const big = dataHealthService(db, { now: () => new Date("2026-11-23T09:00:00Z"), statfs: disk(100, 1000) }); // 900 used, 100 free
    await db.insert(serverSizeReadings).values({ day: "2026-11-16", dbBytes: 50_000_000, diskUsedBytes: 865 * GB, diskTotalBytes: 1000 * GB }); // +35 GB = 3.5%, 5 GB a day, 20 days
    const h = await big.read();
    expect(h.diskTrend).toMatchObject({ daysToFull: 20 });
    expect(h.warnings.join(" ")).toMatch(/full in about 20 days/);
  });

  it("does not warn on a shrinking or flat disk", async () => {
    const { db } = await setup();
    await db.insert(serverSizeReadings).values({ day: "2026-11-16", dbBytes: 50_000_000, diskUsedBytes: 60 * GB, diskTotalBytes: 100 * GB });
    const svc = dataHealthService(db, { now: () => new Date("2026-11-23T09:00:00Z"), statfs: disk(50, 100) }); // 50 used now
    const h = await svc.read();
    expect(h.warnings).toEqual([]);
    expect(h.diskTrend!.daysToFull).toBeNull();
  });

  it("lists a query running over 60 s with its duration and text with values removed", async () => {
    const { db } = await setup();
    // PGlite has one connection, so no second one can be seen running: stub the pg_stat_activity answer, keep the rest real.
    const stubbed = Object.create(db) as typeof db;
    const real = db.execute.bind(db);
    stubbed.execute = (async (q: Parameters<typeof db.execute>[0]) =>
      JSON.stringify(q).includes("pg_stat_activity") ? { rows: [{ seconds: 75, query: `select * from users where email = 'jo@example.com' and token = $1 ${"x".repeat(100)}` }] } : real(q)) as typeof db.execute;
    const h = await dataHealthService(stubbed, { statfs: disk(50) }).read();
    expect(h.slowQueries).toHaveLength(1);
    expect(h.slowQueries[0]!.seconds).toBe(75);
    expect(h.slowQueries[0]!.query.length).toBeLessThanOrEqual(80);
    expect(h.slowQueries[0]!.query).not.toMatch(/jo@example|\$1/);
  });

  it("says 'not available' for an unreadable folder instead of failing", async () => {
    const opened = await openPglite();
    close = opened.close;
    const svc = dataHealthService(opened.db, { statfs: () => { throw new Error("nope"); } });
    expect((await svc.read()).disk).toBeNull();
  });

  // BOS-2919: Docker's disk use from the host report.
  it("keeps Docker's categories in the day's reading and lists them with no week-old figure yet", async () => {
    const df: DockerDf = {
      images: { size: 40 * GB, reclaimable: 12 * GB },
      buildCache: { size: 30 * GB, reclaimable: 30 * GB },
      volumes: { size: 5 * GB, reclaimable: 1 * GB },
      containers: { size: 2 * GB, reclaimable: 1 * GB },
    };
    const { svc, db } = await setup({ dockerDf: async () => df });
    const h = await svc.read();
    const [row] = await db.select().from(serverSizeReadings);
    expect(row).toMatchObject({ dockerImagesBytes: 40 * GB, dockerImagesReclaimableBytes: 12 * GB, dockerBuildCacheBytes: 30 * GB, dockerBuildCacheReclaimableBytes: 30 * GB });
    expect(h.docker).toEqual([
      { key: "images", sizeBytes: 40 * GB, reclaimableBytes: 12 * GB, weekAgoBytes: null },
      { key: "buildCache", sizeBytes: 30 * GB, reclaimableBytes: 30 * GB, weekAgoBytes: null },
      { key: "volumes", sizeBytes: 5 * GB, reclaimableBytes: 1 * GB, weekAgoBytes: null },
      { key: "containers", sizeBytes: 2 * GB, reclaimableBytes: 1 * GB, weekAgoBytes: null },
    ]);
  });

  it("is empty when the host did not report Docker, and the row's Docker columns stay null", async () => {
    const { svc, db } = await setup();
    const h = await svc.read();
    expect(h.docker).toEqual([]);
    const [row] = await db.select().from(serverSizeReadings);
    expect(row!.dockerImagesBytes).toBeNull();
  });

  // BOS-2919, criterion 3: when the disk trend warning fires, it names the largest 7-day Docker grower with its reclaimable bytes.
  it("names the largest 7-day Docker grower, with its reclaimable bytes, in the disk warning", async () => {
    // Disk filling fast (so the warning fires), and build cache grew the most of the Docker categories.
    const df: DockerDf = {
      images: { size: 40 * GB, reclaimable: 5 * GB },
      buildCache: { size: 70 * GB, reclaimable: 68 * GB },
      volumes: { size: 5 * GB, reclaimable: 1 * GB },
      containers: { size: 2 * GB, reclaimable: 0 },
    };
    const { svc, db, companyId } = await setup({ freeGb: 15, dockerDf: async () => df });
    // 7 days ago: 79 GB used (so 85 now = +6 GB in 7 days, over 5% of 100 GB) and the docker categories then.
    await db.insert(serverSizeReadings).values({
      day: "2026-11-16",
      dbBytes: 50_000_000,
      diskUsedBytes: 79 * GB,
      diskTotalBytes: 100 * GB,
      dockerImagesBytes: 38 * GB,
      dockerImagesReclaimableBytes: 5 * GB,
      dockerBuildCacheBytes: 30 * GB,
      dockerBuildCacheReclaimableBytes: 68 * GB,
      dockerVolumesBytes: 5 * GB,
      dockerVolumesReclaimableBytes: 1 * GB,
      dockerContainersBytes: 2 * GB,
      dockerContainersReclaimableBytes: 0,
    });
    const h = await svc.read();
    const disk = h.warnings.join(" ");
    expect(disk).toMatch(/filling up/);
    // Build cache grew 40 GB (30 -> 70); images only 2 GB. The warning names the build cache with its reclaimable bytes.
    expect(disk).toMatch(/Rebuild leftovers \+40\.0 GB this week; 68\.0 GB in all can be freed/);
    expect(disk).not.toMatch(/Docker images \+/);
    expect(await svc.checkWarnings()).toBe(1);
    expect((await db.select().from(decisions).where(eq(decisions.companyId, companyId)))[0]!.question).toMatch(/Rebuild leftovers \+40\.0 GB this week/);
  });

  it("names no Docker grower when none grew, and keeps the plain disk wording", async () => {
    const df: DockerDf = { buildCache: { size: 30 * GB, reclaimable: 30 * GB }, images: { size: 40 * GB, reclaimable: 5 * GB }, volumes: { size: 5 * GB, reclaimable: 1 * GB }, containers: { size: 2 * GB, reclaimable: 0 } };
    const { svc, db } = await setup({ freeGb: 15, dockerDf: async () => df });
    await db.insert(serverSizeReadings).values({
      day: "2026-11-16",
      dbBytes: 50_000_000,
      diskUsedBytes: 79 * GB,
      diskTotalBytes: 100 * GB,
      dockerBuildCacheBytes: 35 * GB, // shrank
      dockerImagesBytes: 45 * GB, // shrank
      dockerVolumesBytes: 5 * GB,
      dockerContainersBytes: 2 * GB,
    });
    const disk = (await svc.read()).warnings.join(" ");
    expect(disk).toMatch(/filling up/);
    expect(disk).not.toMatch(/most of the growth in/);
  });

  // BOS-2919, criterion 3: Boss Man's workspaces take part in the biggest-7-day-grower comparison alongside Docker.
  it("names the workspaces when they grew more than any Docker category", async () => {
    const df: DockerDf = { buildCache: { size: 30 * GB, reclaimable: 30 * GB }, images: { size: 40 * GB, reclaimable: 5 * GB }, volumes: { size: 5 * GB, reclaimable: 1 * GB }, containers: { size: 2 * GB, reclaimable: 0 } };
    // Disk filling fast so the warning fires; build cache grew 5 GB, but workspaces grew 12 GB: the workspaces win.
    const { svc, db, companyId } = await setup({ freeGb: 15, dockerDf: async () => df, workspacesBytes: async () => 20 * GB });
    await db.insert(serverSizeReadings).values({
      day: "2026-11-16",
      dbBytes: 50_000_000,
      diskUsedBytes: 79 * GB,
      diskTotalBytes: 100 * GB,
      dockerBuildCacheBytes: 25 * GB,
      dockerImagesBytes: 40 * GB,
      workspacesBytes: 8 * GB,
    });
    const h = await svc.read();
    expect(h.workspaces).toEqual({ sizeBytes: 20 * GB, weekAgoBytes: 8 * GB });
    const disk = h.warnings.join(" ");
    expect(disk).toMatch(/filling up/);
    expect(disk).toMatch(/most of the growth in ticket workspaces \+12\.0 GB this week/);
    expect(disk).not.toMatch(/Rebuild leftovers \+/);
    expect(await svc.checkWarnings()).toBe(1);
    expect((await db.select().from(decisions).where(eq(decisions.companyId, companyId)))[0]!.question).toMatch(/ticket workspaces \+12\.0 GB this week/);
  });

  it("still names a Docker grower when Docker grew more than the workspaces", async () => {
    const df: DockerDf = { buildCache: { size: 70 * GB, reclaimable: 68 * GB }, images: { size: 40 * GB, reclaimable: 5 * GB }, volumes: { size: 5 * GB, reclaimable: 1 * GB }, containers: { size: 2 * GB, reclaimable: 0 } };
    const { svc, db } = await setup({ freeGb: 15, dockerDf: async () => df, workspacesBytes: async () => 10 * GB });
    await db.insert(serverSizeReadings).values({
      day: "2026-11-16",
      dbBytes: 50_000_000,
      diskUsedBytes: 79 * GB,
      diskTotalBytes: 100 * GB,
      dockerBuildCacheBytes: 30 * GB, // grew 40 GB
      dockerImagesBytes: 40 * GB,
      workspacesBytes: 9 * GB, // grew 1 GB
    });
    const disk = (await svc.read()).warnings.join(" ");
    expect(disk).toMatch(/Rebuild leftovers \+40\.0 GB this week; 68\.0 GB in all can be freed/);
    expect(disk).not.toMatch(/ticket workspaces \+/);
  });

  // BOS-2919, code review: when the day's first reading comes before the host has reported Docker (or workspaces), the
  // row is inserted without them; they must be filled in when they arrive, so a week later there is a week-old row.
  it("fills today's Docker and workspace columns when the data arrives after the first reading", async () => {
    let df: DockerDf | null = null;
    let ws: number | null = null;
    const { svc, db } = await setup({ dockerDf: async () => df, workspacesBytes: async () => ws });
    await svc.read(); // first reading of the day: no Docker, no workspaces yet
    let [row] = await db.select().from(serverSizeReadings);
    expect(row!.dockerImagesBytes).toBeNull();
    expect(row!.workspacesBytes).toBeNull();
    // The host reports Docker and the runner reports its disk use; the next reading fills the same day's row.
    df = { images: { size: 40 * GB, reclaimable: 12 * GB } };
    ws = 9 * GB;
    const h = await svc.read();
    [row] = await db.select().from(serverSizeReadings);
    expect(await db.select().from(serverSizeReadings)).toHaveLength(1); // still one row for the day
    expect(row).toMatchObject({ dockerImagesBytes: 40 * GB, dockerImagesReclaimableBytes: 12 * GB, workspacesBytes: 9 * GB });
    expect(h.docker.find((d) => d.key === "images")?.sizeBytes).toBe(40 * GB);
    expect(h.workspaces?.sizeBytes).toBe(9 * GB);
  });

  it("never overwrites a value already recorded that day when filling the rest", async () => {
    let df: DockerDf | null = { images: { size: 40 * GB, reclaimable: 12 * GB } };
    let ws: number | null = 9 * GB;
    const { svc, db } = await setup({ dockerDf: async () => df, workspacesBytes: async () => ws });
    await svc.read(); // records images 40 GB, workspaces 9 GB
    df = { images: { size: 99 * GB, reclaimable: 12 * GB }, buildCache: { size: 30 * GB, reclaimable: 30 * GB } };
    ws = 1 * GB;
    await svc.read();
    const [row] = await db.select().from(serverSizeReadings);
    expect(row).toMatchObject({ dockerImagesBytes: 40 * GB, workspacesBytes: 9 * GB, dockerBuildCacheBytes: 30 * GB }); // image and ws keep the first value; build cache (was null) is filled
  });
});

// BOS-3455: the used space as parts that add up. Made-up figures in the proportions of the case that was reported: a data disk
// with a fifth of its used space in the parts Docker reports and the rest in the runner's own folders.
describe("memory by container part (BOS-4108)", () => {
  const MB = 1024 ** 2;
  it("shows each runner and other container part, with the total, and names any log with no size limit", async () => {
    const readings: ContainerReading[] = [
      { name: "bm-server-1", part: "server", memoryBytes: 900 * MB, memoryLimitBytes: 2 * GB, logBytes: 40 * MB, logLimitBytes: 50 * MB },
      { name: "bm-db-1", part: "database", memoryBytes: 300 * MB, memoryLimitBytes: 1 * GB, logBytes: 5 * MB, logLimitBytes: 10 * MB },
      { name: "bm-runner-1", part: "runner", memoryBytes: 3 * GB, memoryLimitBytes: 6 * GB, logBytes: 250 * MB, logLimitBytes: null },
      { name: "bm-runner-2", part: "runner", memoryBytes: 500 * MB, memoryLimitBytes: 2 * GB, logBytes: 0, logLimitBytes: null },
      // A container with no memory limit first, then one with a limit: the part must still say it has no limit in all.
      { name: "penpot-frontend", part: "other", memoryBytes: 200 * MB, memoryLimitBytes: null, logBytes: 2 * MB, logLimitBytes: null },
      // Another project's names are "other" (classified by labels in host-facts.ts), never Server or Database.
      { name: "penpot-postgres", part: "other", memoryBytes: 100 * MB, memoryLimitBytes: null, logBytes: 0, logLimitBytes: 10 * MB },
      { name: "boss-man-staging-server-1", part: "other", memoryBytes: 150 * MB, memoryLimitBytes: 3 * GB, logBytes: 0, logLimitBytes: 10 * MB },
      { name: "boss-man-staging-db-1", part: "other", memoryBytes: 50 * MB, memoryLimitBytes: 1 * GB, logBytes: 0, logLimitBytes: 10 * MB },
      { name: "bm-worker-2", part: "other", memoryBytes: 1 * GB, memoryLimitBytes: 4 * GB, logBytes: 0, logLimitBytes: null },
    ];
    const { svc } = await setup({ containers: async () => readings });
    const h = await svc.read();
    expect(h.memory).not.toBeNull();
    const m = h.memory!;
    expect(m.totalBytes).toBe(900 * MB + 300 * MB + 3 * GB + 500 * MB + 200 * MB + 100 * MB + 150 * MB + 50 * MB + 1 * GB);
    const by = Object.fromEntries(m.parts.map((p) => [p.key, p]));
    expect(by.server).toMatchObject({ label: "Server", kind: "server", memoryBytes: 900 * MB, memoryLimitBytes: 2 * GB });
    expect(by.db).toMatchObject({ label: "Database", memoryBytes: 300 * MB, memoryLimitBytes: 1 * GB });
    // Each runner is its own part, not one combined total.
    expect(by["runner:bm-runner-1"]).toMatchObject({ label: "Runner bm-runner-1", kind: "runner", memoryBytes: 3 * GB, memoryLimitBytes: 6 * GB });
    expect(by["runner:bm-runner-2"]).toMatchObject({ label: "Runner bm-runner-2", kind: "runner", memoryBytes: 500 * MB, memoryLimitBytes: 2 * GB });
    // A check worker, a front end and another project's Postgres/server/db containers land in "other". One container
    // with no limit leaves the combined part with no limit.
    expect(by.other).toMatchObject({ label: "Other containers", memoryBytes: 1 * GB + 200 * MB + 100 * MB + 150 * MB + 50 * MB, memoryLimitBytes: null });
    // A log with no size limit is named even when it is still empty: it can grow until the disk is full.
    expect(m.noLogLimit).toEqual(["bm-runner-1", "bm-runner-2", "penpot-frontend", "bm-worker-2"]);
    expect(m.missingMemory).toEqual([]);
  });

  it("leaves out a container whose memory was not read (never 0) and marks the total partial (BOS-4108)", async () => {
    const readings: ContainerReading[] = [
      { name: "bm-server-1", part: "server", memoryBytes: 900 * MB, memoryLimitBytes: 2 * GB, logBytes: 0, logLimitBytes: 10 * MB },
      { name: "bm-db-1", part: "database", memoryBytes: null, memoryLimitBytes: 1 * GB, logBytes: 5 * MB, logLimitBytes: 10 * MB },
      { name: "bm-runner-1", part: "runner", memoryBytes: 3 * GB, memoryLimitBytes: 6 * GB, logBytes: 1 * MB, logLimitBytes: null },
    ];
    const m = (await (await setup({ containers: async () => readings })).svc.read()).memory!;
    expect(m.totalBytes).toBe(900 * MB + 3 * GB);
    expect(m.missingMemory).toEqual(["bm-db-1"]);
    expect(m.parts.map((p) => p.key).sort()).toEqual(["runner:bm-runner-1", "server"]);
    expect(m.noLogLimit).toEqual(["bm-runner-1"]);
    // When no memory figure could be read at all, the total is unknown (null), never 0.
    const none = (await (await setup({ containers: async () => [{ ...readings[1]! }] })).svc.read()).memory!;
    expect(none.totalBytes).toBeNull();
    expect(none.missingMemory).toEqual(["bm-db-1"]);
    expect(none.parts).toEqual([]);
  });

  it("says why memory is not measured on an image install or before the host report includes it", async () => {
    const host = await setup({ containers: async () => null });
    const h = await host.svc.read();
    expect(h.memory).toBeNull();
    expect(h.memoryMissing).toBe("host-report");
    const image = await setup({ containers: async () => [], imageInstall: () => true });
    const hi = await image.svc.read();
    expect(hi.memory).toBeNull();
    expect(hi.memoryMissing).toBe("image-install");
    const measured = await setup({ containers: async () => [{ name: "bm-server-1", part: "server", memoryBytes: 1 * MB, memoryLimitBytes: null, logBytes: 0, logLimitBytes: 10 * MB }] });
    expect((await measured.svc.read()).memoryMissing).toBeNull();
  });

  it("reports memory by part on an image install, names uncapped logs even with logBytes null, and flags logSizeNotMeasured (BOS-4655)", async () => {
    const readings: ContainerReading[] = [
      { name: "boss-man-server-blue", part: "server", memoryBytes: 900 * MB, memoryLimitBytes: 2 * GB, logBytes: null, logLimitBytes: 10 * MB, logLimited: true },
      { name: "boss-man-db-1", part: "database", memoryBytes: 300 * MB, memoryLimitBytes: null, logBytes: null, logLimitBytes: null, logLimited: false },
      { name: "boss-man-runner-acme", part: "runner", memoryBytes: 2 * GB, memoryLimitBytes: 6 * GB, logBytes: null, logLimitBytes: 10 * MB, logLimited: true },
      { name: "boss-man-proxy-1", part: "other", memoryBytes: 80 * MB, memoryLimitBytes: 256 * MB, logBytes: null, logLimitBytes: null, logLimited: true },
      { name: "boss-man-updater", part: "other", memoryBytes: 60 * MB, memoryLimitBytes: 256 * MB, logBytes: null, logLimitBytes: 10 * MB, logLimited: true },
    ];
    const { svc } = await setup({ containers: async () => readings, imageInstall: () => true });
    const h = await svc.read();
    expect(h.memoryMissing).toBeNull();
    expect(h.memory).not.toBeNull();
    expect(h.memory!.totalBytes).toBe(900 * MB + 300 * MB + 2 * GB + 80 * MB + 60 * MB);
    expect(h.memory!.noLogLimit).toEqual(["boss-man-db-1"]);
    expect(h.memory!.logSizeNotMeasured).toBe(true);
    const by = Object.fromEntries(h.memory!.parts.map((p) => [p.key, p]));
    expect(by.server).toMatchObject({ label: "Server", memoryBytes: 900 * MB, memoryLimitBytes: 2 * GB });
    expect(by.db).toMatchObject({ label: "Database", memoryBytes: 300 * MB, memoryLimitBytes: null });
    expect(by["runner:boss-man-runner-acme"]).toMatchObject({ label: "Runner boss-man-runner-acme", memoryBytes: 2 * GB, memoryLimitBytes: 6 * GB });
    expect(by.other).toMatchObject({ label: "Other containers", memoryBytes: 140 * MB, memoryLimitBytes: 512 * MB });
  });

  it("withholds stale container readings and reports memoryStaleSince instead of showing old figures (BOS-4655)", async () => {
    const readAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
    const { svc } = await setup({
      containersStatus: async () => ({ readings: [], readAt, stale: true }),
      imageInstall: () => true,
    });
    const h = await svc.read();
    expect(h.memory).toBeNull();
    expect(h.memoryMissing).toBe("image-install");
    expect(h.memoryStaleSince).toBe(readAt);
  });
});

describe("where the used space goes (BOS-3455)", () => {
  const df: DockerDf = { images: { size: 19 * GB, reclaimable: 4 * GB }, buildCache: { size: 20 * GB, reclaimable: 20 * GB }, volumes: { size: 5 * GB, reclaimable: 0 }, containers: { size: 1 * GB, reclaimable: 0 } };
  const hostFolders = (over: Partial<RunnerFolders> = {}): RunnerFolders => ({
    totalBytes: 500 * GB,
    folders: [
      { key: "workspaces", bytes: 60 * GB, inDockerVolume: false },
      { key: "runnerData", bytes: 12 * GB, inDockerVolume: false },
      { key: "opencode", bytes: 80 * GB, inDockerVolume: false },
      { key: "claude", bytes: 10 * GB, inDockerVolume: false },
    ],
    ...over,
  });
  // A 500 GB disk (setup's statfs default is 100 GB total, so the disk is given here) with 250 GB used.
  const base = { freeGb: 250, totalGb: 500, dockerDf: async () => df } as const;
  type Bd = NonNullable<Awaited<ReturnType<ReturnType<typeof dataHealthService>["read"]>>["breakdown"]>;
  const part = (b: Bd, key: string) => b.parts.find((r) => r.key === key);
  const apartRow = (b: Bd, key: string) => b.apart.find((r) => r.key === key);

  it("lists every part it can measure, and 'Not itemised' closes it so the parts plus the leftover are the used figure", async () => {
    const { svc } = await setup({ ...base, runnerFolders: async () => [hostFolders()], backupsBytes: async () => 3 * GB });
    const b = (await svc.read()).breakdown!;
    expect(b.total).toBe(250 * GB);
    expect(b.parts.map((r) => r.key)).toEqual(["images", "buildCache", "volumes", "containers", "workspaces", "runnerData", "opencode", "claude", "backups"]);
    // 45 (Docker) + 162 (runner folders) + 3 (backups) = 210 GB counted; the database is inside Docker's volumes, so it is shown apart, not added again.
    expect(b.sum).toBe(210 * GB);
    expect(b.remainder).toBe(40 * GB);
    expect(b.sum + b.remainder).toBe(b.total);
    expect(b.remainderLabel).toBe("Not itemised");
    expect(apartRow(b, "database")).toMatchObject({ value: expect.any(Number) });
    expect(b.overlap).toBe(0);
    expect(b.mostlyNotItemised).toBe(false); // 40 of 250 GB
  });

  it("says what each folder is made of, adds two runners' parts of the same name, and says it once on the working data line that OpenCode databases are there (BOS-3475)", async () => {
    const one = hostFolders({
      folders: [
        { key: "runnerData", bytes: 87 * GB, inDockerVolume: false, inside: [{ name: "OpenCode history in agent homes", bytes: 60 * GB }, { name: "opencode-prune", bytes: 20 * GB }] },
        { key: "opencode", bytes: 10 * GB, inDockerVolume: false, inside: [{ name: "snapshot", bytes: 9 * GB }] },
      ],
      opencodeDatabases: { databases: 20, bytes: 60 * GB, freeBytes: 40 * GB, notIncremental: 18, sessions: 3000, oldestDays: 40, largestBytes: 9 * GB },
    });
    const two = hostFolders({
      folders: [{ key: "runnerData", bytes: 3 * GB, inDockerVolume: false, inside: [{ name: "opencode-prune", bytes: 2 * GB }, { name: "OpenCode history in agent homes", bytes: 1 * GB }] }],
      opencodeDatabases: { databases: 1, bytes: 1 * GB, freeBytes: 0, notIncremental: 0, sessions: 10, oldestDays: 2, largestBytes: 1 * GB },
    });
    const { svc } = await setup({ ...base, runnerFolders: async () => [one, two] });
    const b = (await svc.read()).breakdown!;
    const data = part(b, "runnerData")!;
    expect(data.value).toBe(90 * GB);
    // No ceiling yet: the review found the homes hold far more than OpenCode, so it is set from a reading (the growth watch covers it until then).
    expect(data.ceiling ?? null).toBeNull();
    expect(data.note).toMatch(/Inside: OpenCode history in agent homes 61\.0 GB, opencode-prune 22\.0 GB/);
    expect(data.note).toMatch(/21 agents' own OpenCode databases take 61\.0 GB \(largest 9\.0 GB\), 40\.0 GB of that space not yet given back; 18 not yet set up to shrink, so deleting old sessions does not make them smaller; 3010 sessions, the oldest 40 days old/);
    // The OpenCode line says it is the runner's own folder and that agents' own databases are counted under working data, not here.
    const oc = part(b, "opencode")!;
    expect(oc.ceiling).toBe(15 * GB);
    expect(oc.note).toMatch(/agents' own databases are in Runner working data, not counted here too/);
    expect(oc.note).toMatch(/Inside: snapshot 9\.0 GB/);
    expect(oc.note).not.toMatch(/OpenCode databases? takes?/);
    // Nothing is added twice: the parts' sum is still the folders' sizes, however much the notes say.
    expect(b.sum).toBe((45 + 90 + 10) * GB);
  });

  it("shows the space the filesystem keeps back for root as its own part", async () => {
    // 25 GB reserved: the disk's used figure (total − available) counts it, and nothing stored uses it.
    const { svc } = await setup({ ...base, reservedGb: 25, runnerFolders: async () => [hostFolders()], backupsBytes: async () => 3 * GB });
    const b = (await svc.read()).breakdown!;
    expect(part(b, "reserved")).toMatchObject({ value: 25 * GB });
    expect(b.remainder).toBe(15 * GB);
    expect(b.sum + b.remainder).toBe(250 * GB);
    // None on a filesystem without one (ZFS, or no free-block count): no part at all.
    const { svc: zfs } = await setup({ ...base, reservedGb: 0 });
    expect(part((await zfs.read()).breakdown!, "reserved")).toBeUndefined();
  });

  it("does not add a folder twice when this host keeps it in a Docker volume", async () => {
    const runner = hostFolders({ folders: [{ key: "workspaces", bytes: 60 * GB, inDockerVolume: true }, { key: "opencode", bytes: 80 * GB, inDockerVolume: false }] });
    const { svc } = await setup({ ...base, runnerFolders: async () => [runner] });
    const b = (await svc.read()).breakdown!;
    expect(part(b, "workspaces")).toBeUndefined();
    expect(apartRow(b, "workspaces")).toMatchObject({ value: 60 * GB });
    expect(b.sum).toBe((45 + 80) * GB);
    expect(b.remainder).toBe(125 * GB);
    expect(b.mostlyNotItemised).toBe(true); // half of the used space
  });

  it("counts only the runners on this data disk, adds two that are, and lists one on another disk apart", async () => {
    const elsewhere = hostFolders({ totalBytes: 250 * GB }); // another machine's disk
    const second = hostFolders({ folders: [{ key: "opencode", bytes: 5 * GB, inDockerVolume: false }] }); // a second company's runner on this host
    const { svc } = await setup({ ...base, runnerFolders: async () => [hostFolders(), elsewhere, second] });
    const b = (await svc.read()).breakdown!;
    expect(part(b, "opencode")!.value).toBe(85 * GB);
    expect(part(b, "workspaces")!.value).toBe(60 * GB);
    expect(apartRow(b, "otherDisk")!.value).toBe(162 * GB); // its four folders, shown, never subtracted from this disk
    expect(b.sum).toBe((45 + 60 + 12 + 85 + 10) * GB);
  });

  it("never clips a negative leftover: the parts coming to more than the used figure are reported as an overlap", async () => {
    const { svc } = await setup({ ...base, freeGb: 400, runnerFolders: async () => [hostFolders()] }); // 100 GB used, 207 GB listed (read at different times)
    const b = (await svc.read()).breakdown!;
    expect(b.remainder).toBe(-107 * GB);
    expect(b.overlap).toBe(107 * GB);
    expect(b.sum + b.remainder).toBe(b.total);
  });

  it("with nothing but the disk read, the whole used figure is not itemised", async () => {
    const { svc } = await setup({ freeGb: 250, totalGb: 500 });
    const b = (await svc.read()).breakdown!;
    expect(b.parts).toEqual([]);
    expect(b.remainder).toBe(250 * GB);
    expect(b.mostlyNotItemised).toBe(true);
  });

  it("keeps each day's parts, and shows the 7-day change against the week-old row", async () => {
    const { svc, db } = await setup({ ...base, runnerFolders: async () => [hostFolders()], backupsBytes: async () => 3 * GB });
    await db.insert(serverSizeReadings).values({ day: "2026-11-16", dbBytes: 50_000_000, diskUsedBytes: 200 * GB, diskTotalBytes: 500 * GB, parts: { opencode: 50 * GB, backups: 3 * GB } });
    const b = (await svc.read()).breakdown!;
    expect(part(b, "opencode")).toMatchObject({ value: 80 * GB, weekAgo: 50 * GB });
    expect(part(b, "backups")!.weekAgo).toBe(3 * GB);
    expect(part(b, "claude")!.weekAgo).toBeNull(); // not in the week-old row: no change shown, never a guess
    const [today] = await db.select().from(serverSizeReadings).where(eq(serverSizeReadings.day, "2026-11-23"));
    expect(today!.parts).toEqual({ workspaces: 60 * GB, runnerData: 12 * GB, opencode: 80 * GB, claude: 10 * GB, backups: 3 * GB });
  });

  it("fills a day's parts when the runner reports after the first reading, and keeps them once set", async () => {
    let folders: RunnerFolders[] = [];
    const { svc, db } = await setup({ ...base, runnerFolders: async () => folders });
    await svc.read();
    expect((await db.select().from(serverSizeReadings))[0]!.parts).toBeNull();
    folders = [hostFolders()];
    await svc.read();
    folders = [hostFolders({ folders: [{ key: "claude", bytes: 1 * GB, inDockerVolume: false }] })];
    await svc.read();
    expect((await db.select().from(serverSizeReadings))[0]!.parts).toMatchObject({ opencode: 80 * GB });
  });

  it("names a runner folder that grew most in the disk warning", async () => {
    const { svc, db } = await setup({ freeGb: 15, dockerDf: async () => df, runnerFolders: async () => [hostFolders({ totalBytes: 100 * GB, folders: [{ key: "opencode", bytes: 30 * GB, inDockerVolume: false }] })] });
    await db.insert(serverSizeReadings).values({ day: "2026-11-16", dbBytes: 50_000_000, diskUsedBytes: 79 * GB, diskTotalBytes: 100 * GB, parts: { opencode: 20 * GB } });
    expect((await svc.read()).warnings.join(" ")).toMatch(/most of the growth in OpenCode run history \+10\.0 GB this week/);
  });

  it("reads the daily backups' total and the runners' folders from the database by default", async () => {
    const opened = await openPglite();
    close = opened.close;
    const [co] = await opened.db.insert(companies).values({ name: "Co" }).returning({ id: companies.id });
    const now = new Date("2026-11-23T09:00:00Z");
    await opened.db.insert(settings).values({ key: "daily_backup_last", value: { at: "2026-11-23T03:00:00Z", file: "daily-example.sql.gz", bytes: 1 * GB, totalBytes: 14 * GB, files: 14 } });
    await opened.db.insert(runners).values({ companyId: co!.id, tokenHash: "hash-one", diskCheckedAt: now, diskFolders: hostFolders({ totalBytes: 100 * GB }) });
    const [co2] = await opened.db.insert(companies).values({ name: "Other Co" }).returning({ id: companies.id }); // one runner per company
    await opened.db.insert(runners).values({ companyId: co2!.id, tokenHash: "hash-gone", diskCheckedAt: new Date(now.getTime() - 10 * DAY), diskFolders: hostFolders({ totalBytes: 100 * GB }) });
    const svc = dataHealthService(opened.db, { now: () => now, statfs: disk(50), dockerDf: async () => null, workspacesBytes: async () => null });
    const b = (await svc.read()).breakdown!;
    expect(part(b, "backups")!.value).toBe(14 * GB);
    expect(part(b, "opencode")!.value).toBe(80 * GB); // once: the runner not seen for 10 days is left out
  });

  it("names the database's biggest tables", async () => {
    const { svc } = await setup();
    const t = (await svc.read()).biggestTables;
    expect(t.length).toBeGreaterThan(0);
    expect(t.length).toBeLessThanOrEqual(5);
    expect(t[0]).toEqual({ name: expect.any(String), bytes: expect.any(Number), weekAgoBytes: null }); // no week-old reading yet: no change is guessed
    expect(t.map((x) => x.bytes)).toEqual([...t.map((x) => x.bytes)].sort((a, b) => b - a));
  });

  it("names tickets whose kept scratch is over the 5 GiB ceiling, biggest first (BOS-4051)", async () => {
    const opened = await openPglite();
    close = opened.close;
    const [co] = await opened.db.insert(companies).values({ name: "Co" }).returning({ id: companies.id });
    const [proj] = await opened.db.insert(projects).values({ companyId: co!.id, name: "App" }).returning({ id: projects.id });
    const now = new Date();
    const [soak]= await opened.db.insert(tickets).values({ companyId: co!.id, projectId: proj!.id, number: 1, title: "OpenCode soak" }).returning({ id: tickets.id });
    const [proofs] = await opened.db.insert(tickets).values({ companyId: co!.id, projectId: proj!.id, number: 2, title: "Long proof run" }).returning({ id: tickets.id });
    const [small] = await opened.db.insert(tickets).values({ companyId: co!.id, projectId: proj!.id, number: 3, title: "Small job" }).returning({ id: tickets.id });
    const [dev] = await opened.db.insert(agents).values({ companyId: co!.id, name: "Busy Developer", role: "worker", agentKind: "claude_code" }).returning({ id: agents.id });
    // The runner's last report: 23, 7 and 6 GiB (over the ceiling, the last from an agent's runs with no ticket) and 1 GiB (under it).
    await opened.db.insert(runners).values({
      companyId: co!.id,
      tokenHash: "hash-one",
      diskCheckedAt: now,
      diskScratch: [{ ticketId: proofs!.id, bytes: 7 * GB }, { ticketId: dev!.id, bytes: 6 * GB }, { ticketId: small!.id, bytes: 1 * GB }, { ticketId: soak!.id, bytes: 23 * GB }],
    });
    const svc = dataHealthService(opened.db, { now: () => now, statfs: disk(50), dockerDf: async () => null, workspacesBytes: async () => null });
    const scratch = (await svc.read()).scratch;
    expect(scratch).toEqual([
      { ticketId: soak!.id, title: "OpenCode soak", bytes: 23 * GB },
      { ticketId: proofs!.id, title: "Long proof run", bytes: 7 * GB },
      { ticketId: dev!.id, title: "Busy Developer's runs with no ticket", bytes: 6 * GB },
    ]);
  });

  // BOS-4051: the per-ticket scratch rows are a list beside the disk card, not parts of it: kept scratch already sits inside
  // "Runner workspaces", so naming the tickets must not add a figure or move "Not itemised". A fixture shaped like the case that
  // was reported (one ticket's folder 23 GiB, another 7.4 GiB, on a 500 GB disk with 250 GB used) shows the parts, "Not itemised"
  // and the total still add up with the rows present, and are the same figures as with no scratch list at all.
  it("lists the over-ceiling scratch tickets without changing the card's parts, 'Not itemised' or total (BOS-4051)", async () => {
    const opened = await openPglite();
    close = opened.close;
    const [co] = await opened.db.insert(companies).values({ name: "Co" }).returning({ id: companies.id });
    const [proj] = await opened.db.insert(projects).values({ companyId: co!.id, name: "App" }).returning({ id: projects.id });
    const now = new Date();
    const [soak]= await opened.db.insert(tickets).values({ companyId: co!.id, projectId: proj!.id, number: 1, title: "OpenCode soak" }).returning({ id: tickets.id });
    const [proofs] = await opened.db.insert(tickets).values({ companyId: co!.id, projectId: proj!.id, number: 2, title: "Long proof run" }).returning({ id: tickets.id });
    const soakBytes = 23 * GB;
    const proofsBytes = Math.round(7.4 * GB);
    const [runner] = await opened.db.insert(runners).values({ companyId: co!.id, tokenHash: "hash-one", diskCheckedAt: now, diskFolders: hostFolders() }).returning({ id: runners.id });
    const svc = dataHealthService(opened.db, { now: () => now, statfs: disk(250, 500), dockerDf: async () => df, workspacesBytes: async () => null, backupsBytes: async () => 3 * GB });

    const without = await svc.read();
    expect(without.scratch).toEqual([]);

    await opened.db.update(runners).set({ diskScratch: [{ ticketId: proofs!.id, bytes: proofsBytes }, { ticketId: soak!.id, bytes: soakBytes }] }).where(eq(runners.id, runner!.id));
    const withRows = await svc.read();
    const b = withRows.breakdown!;
    // The rows are there, biggest first.
    expect(withRows.scratch).toEqual([
      { ticketId: soak!.id, title: "OpenCode soak", bytes: soakBytes },
      { ticketId: proofs!.id, title: "Long proof run", bytes: proofsBytes },
    ]);
    // The card: 45 GB Docker + 162 GB runner folders + 3 GB backups = 210 GB counted, "Not itemised" 40 GB, total 250 GB.
    expect(b.total).toBe(250 * GB);
    expect(b.sum).toBe(210 * GB);
    expect(b.remainder).toBe(40 * GB);
    expect(b.sum + b.remainder).toBe(b.total);
    expect(b.parts.reduce((a, p) => a + p.value, 0)).toBe(b.sum);
    // No part of the card is a scratch row: the tickets' folders are inside the Runner workspaces figure, which is big enough to hold them.
    expect(b.parts.map((p) => p.key)).toEqual(["images", "buildCache", "volumes", "containers", "workspaces", "runnerData", "opencode", "claude", "backups"]);
    expect(soakBytes + proofsBytes).toBeLessThanOrEqual(part(b, "workspaces")!.value);
    // Naming the tickets changed none of the card's figures.
    const w = without.breakdown!;
    expect({ total: b.total, sum: b.sum, remainder: b.remainder, parts: b.parts.map((p) => [p.key, p.value]) }).toEqual({ total: w.total, sum: w.sum, remainder: w.remainder, parts: w.parts.map((p) => [p.key, p.value]) });
  });

  it("BOS-3476: keeps the day's ten biggest tables, and shows each one's size from the week-old row", async () => {
    const { svc, db } = await setup();
    const first = (await svc.read()).biggestTables;
    const [today] = await db.select().from(serverSizeReadings).where(eq(serverSizeReadings.day, "2026-11-23"));
    const kept = today!.tables!;
    expect(Object.keys(kept).length).toBe(10); // ten kept, five shown
    // jsonb does not keep key order, so the shown five are compared with the five biggest kept by size.
    // Equal sizes can swap places, so the sizes are compared, and each shown table's size must be the kept one.
    expect(first.map((x) => x.bytes)).toEqual(Object.values(kept).sort((a, b) => b - a).slice(0, 5));
    expect(first.every((x) => kept[x.name] === x.bytes)).toBe(true);
    expect(Object.values(kept).every((n) => typeof n === "number" && n > 0)).toBe(true);
    // A week-old row that names the biggest table (but not the second): its change shows, the other stays unknown, never zero.
    await db.insert(serverSizeReadings).values({ day: "2026-11-16", dbBytes: 50_000_000, tables: { [first[0]!.name]: 1000 } });
    const t = (await svc.read()).biggestTables;
    expect(t.find((x) => x.name === first[0]!.name)).toMatchObject({ weekAgoBytes: 1000 });
    expect(t.filter((x) => x.weekAgoBytes === null).length).toBe(t.length - 1);
    // The first set of the day is kept: a later read the same day does not overwrite it.
    const [again] = await db.select().from(serverSizeReadings).where(eq(serverSizeReadings.day, "2026-11-23"));
    expect(again!.tables).toEqual(kept);
  });

  it("BOS-3476: a table the week-old row does not name has no change shown, even when the row exists", async () => {
    const { svc, db } = await setup();
    await db.insert(serverSizeReadings).values({ day: "2026-11-16", dbBytes: 50_000_000, tables: { some_old_table: 5 } });
    expect((await svc.read()).biggestTables.every((x) => x.weekAgoBytes === null)).toBe(true);
  });
});

// BOS-4053: backup folders' total from the host report, 35 GiB ceiling, and >20% 7-day growth alert.
describe("database backup ceiling and disk alert (BOS-4053)", () => {
  const makeBackups = (bossmanGb: number, rebuildGb: number, dailyGb: number): BackupsReport => ({
    totalBytes: Math.round((bossmanGb + rebuildGb + dailyGb) * GB),
    bossman: { bytes: Math.round(bossmanGb * GB), files: 8 },
    rebuild: { bytes: Math.round(rebuildGb * GB), files: 2 },
    daily: { bytes: Math.round(dailyGb * GB), files: 8 },
  });

  it("raises the disk alert card over 35 GiB with the three folder sizes, and not at or under 35 GiB", async () => {
    // Under 35 GiB (34 GiB): no alert card raised.
    const under = await setup({ backupsReport: async () => makeBackups(15, 2, 17) });
    const hUnder = await under.svc.read();
    expect(hUnder.warnings).toEqual([]);
    expect(hUnder.backups?.ceilingBytes).toBe(HEALTH_LIMITS.backupsMaxBytes);
    expect(hUnder.breakdown?.parts.find((p) => p.key === "backups")).toMatchObject({
      label: "Database backups",
      value: 34 * GB,
      ceiling: 35 * GB,
    });
    expect(await under.svc.checkWarnings()).toBe(0);
    expect(await under.db.select().from(decisions)).toHaveLength(0);
    await close?.();

    // At exactly 35 GiB: still not over the limit.
    const exact = await setup({ backupsReport: async () => makeBackups(16, 2, 17) });
    expect(await exact.svc.checkWarnings()).toBe(0);
    await close?.();

    // Over 35 GiB (36 GiB): raises the disk alert card naming all three folder sizes.
    const over = await setup({ backupsReport: async () => makeBackups(16, 3, 17) });
    expect(await over.svc.checkWarnings()).toBe(1);
    expect(await over.svc.checkWarnings()).toBe(0); // deduped once per day
    const [card] = await over.db.select().from(decisions).where(eq(decisions.companyId, over.companyId));
    expect(card!.question).toMatch(/Database backups use 36\.0 GB, over the 35\.0 GB limit/);
    expect(card!.question).toMatch(/update backups 16\.0 GB \(8\)/);
    expect(card!.question).toMatch(/rebuild backups 3\.0 GB \(2\)/);
    expect(card!.question).toMatch(/daily backups 17\.0 GB \(8\)/);
  });

  it("raises the disk alert card when backups grow more than 20% in 7 days even under 35 GiB, and not at 15%", async () => {
    const { svc, db, companyId } = await setup({ backupsReport: async () => makeBackups(12, 1, 12) }); // 25 GiB today
    await db.insert(serverSizeReadings).values({ day: "2026-11-16", dbBytes: 50_000_000, parts: { allBackups: 20 * GB } }); // +25% in 7 days
    expect(await svc.checkWarnings()).toBe(1);
    const [card] = await db.select().from(decisions).where(eq(decisions.companyId, companyId));
    expect(card!.question).toMatch(/Database backups grew 25% in 7 days, from 20\.0 GB to 25\.0 GB/);
    expect(card!.question).toMatch(/update backups 12\.0 GB \(8\), rebuild backups 1\.0 GB \(2\), daily backups 12\.0 GB \(8\)/);
    await close?.();

    // 15% growth (20 -> 23 GiB): no alert.
    const ok = await setup({ backupsReport: async () => makeBackups(11, 1, 11) });
    await ok.db.insert(serverSizeReadings).values({ day: "2026-11-16", dbBytes: 50_000_000, parts: { allBackups: 20 * GB } });
    expect(await ok.svc.checkWarnings()).toBe(0);
  });

  const weekAgo = (db: Awaited<ReturnType<typeof setup>>["db"], bytes: number) => db.insert(serverSizeReadings).values({ day: "2026-11-16", dbBytes: 50_000_000, parts: { allBackups: bytes } });
  const question = async (s: Awaited<ReturnType<typeof setup>>) => (await s.db.select().from(decisions).where(eq(decisions.companyId, s.companyId))).map((c) => c.question).join("\n");

  it("says nothing about a new install filling its first weeks of backups: growth counts only over half the limit", async () => {
    const small = await setup({ backupsReport: async () => makeBackups(0.2, 0, 0.2) }); // about 400 MB today, 50 MB a week ago
    await weekAgo(small.db, 50 * 1024 ** 2);
    expect(await small.svc.checkWarnings()).toBe(0);
    await close?.();

    const file = 6 * 1024 ** 2; // one small file a week ago, eight today
    const few = await setup({ backupsReport: async () => ({ totalBytes: 8 * file, bossman: { bytes: 0, files: 0 }, rebuild: { bytes: 0, files: 0 }, daily: { bytes: 8 * file, files: 8 } }) });
    await weekAgo(few.db, file);
    expect(await few.svc.checkWarnings()).toBe(0);
    await close?.();

    // Doubled, but still at half of 35 GiB; a little over half does raise it.
    const half = await setup({ backupsReport: async () => makeBackups(8, 0, 9.5) });
    await weekAgo(half.db, 8 * GB);
    expect(await half.svc.checkWarnings()).toBe(0);
    await close?.();
    const past = await setup({ backupsReport: async () => makeBackups(8, 0, 10) });
    await weekAgo(past.db, 8 * GB);
    expect(await past.svc.checkWarnings()).toBe(1);
  });

  it("works to the limit set in .env as the host reports it: 60 GiB", async () => {
    const limitBytes = 60 * GB;
    const under = await setup({ backupsReport: async () => ({ ...makeBackups(25, 0, 25), limitBytes }) });
    const h = await under.svc.read();
    expect(h.warnings).toEqual([]);
    expect(h.backups?.ceilingBytes).toBe(limitBytes);
    expect(h.breakdown?.parts.find((p) => p.key === "backups")?.ceiling).toBe(limitBytes);
    expect(await under.svc.checkWarnings()).toBe(0);
    await close?.();

    const over = await setup({ backupsReport: async () => ({ ...makeBackups(31, 0, 30), limitBytes }) });
    expect(await over.svc.checkWarnings()).toBe(1);
    expect(await question(over)).toMatch(/Database backups use 61\.0 GB, over the 60\.0 GB limit/);
  });

  it("raises no size alert when the limit is off, and still says when a large total grows fast", async () => {
    const off = await setup({ backupsReport: async () => ({ ...makeBackups(40, 0, 40), limitBytes: 0 }) });
    const h = await off.svc.read();
    expect(h.warnings).toEqual([]);
    expect(h.backups?.ceilingBytes).toBeNull();
    expect(h.breakdown?.parts.find((p) => p.key === "backups")?.ceiling).toBeNull();
    await weekAgo(off.db, 40 * GB);
    expect(await off.svc.checkWarnings()).toBe(1);
    const text = await question(off);
    expect(text).toMatch(/Database backups grew 100% in 7 days, from 40\.0 GB to 80\.0 GB/);
    expect(text).not.toMatch(/over the .* limit/);
  });

  it("does not raise again for a reading that dips just under its limit after an answer (BOS-4788)", async () => {
    let backupsGb = 36;
    const s = await setup({ freeGb: 50, backupsReport: async () => makeBackups(backupsGb, 0, 0) });
    const bytes = (await s.svc.read()).database.bytes!;
    await s.db.delete(serverSizeReadings);
    await s.db.insert(serverSizeReadings).values({ day: "2026-11-16", dbBytes: 1, diskTotalBytes: 100 * GB });
    // Sets how much the database and the used disk grew over the last 7 days.
    const grown = (database: number, diskGb: number) =>
      s.db.update(serverSizeReadings).set({ dbBytes: Math.floor(bytes / (1 + database)), diskUsedBytes: Math.round((50 - diskGb) * GB) }).where(eq(serverSizeReadings.day, "2026-11-16"));
    const check = async (database: number, diskGb: number, backups: number) => {
      backupsGb = backups;
      await grown(database, diskGb);
      return s.svc.checkWarnings();
    };
    expect(await check(0.6, 6, 36)).toBe(3);
    await s.db.update(decisions).set({ status: "answered", answer: "Got it", answeredAt: new Date("2026-11-23T09:00:00Z") });
    expect(await check(0.47, 4.8, 34)).toBe(0);
    expect(await check(0.6, 6, 36)).toBe(0);
    expect(await check(0.2, 1, 10)).toBe(0);
    expect(await check(0.6, 6, 36)).toBe(3);
  });
});
