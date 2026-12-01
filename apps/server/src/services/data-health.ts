// BOS-2380: data and database health for the server health box (not server-health.ts, the memory and freeze alerts): free space on the data disk, database size and growth, query limit hits,
// long-running queries. Read on demand; checkWarnings() runs inside the hourly disk pass (services/disk.ts).
import { statfsSync } from "node:fs";
import { desc, gte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { companies, decisions, serverSizeReadings } from "../db/schema.js";
import { limitCounts } from "../db/limit-counts.js";

export const HEALTH_LIMITS = { warnPercent: 0.1, warnBytes: 5 * 1024 ** 3, growthWarn: 0.5, slowSeconds: 60, diskDaysToFull: 30, diskGrowthWarn: 0.05 };
const DAY_MS = 86_400_000;
const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const dayKey = (d: Date) => d.toISOString().slice(0, 10);

/** First 80 characters of a query with every value removed: quoted text, numbers and $n placeholders become "?". Never parameters. */
export function maskQuery(text: string): string {
  // One left-to-right pass, closed forms first: $tag$…$tag$, E'…' (backslash escapes), '…' (doubled quotes). Then a string left open
  // (Postgres cut the text off inside it) masks from its opening quote to the end.
  const strings = /\$([A-Za-z_]\w*)?\$[\s\S]*?\$\1\$|\b[Ee]'(?:[^'\\]|\\[\s\S]|'')*'|'(?:[^']|'')*'|\$([A-Za-z_]\w*)?\$[\s\S]*|(?:\b[Ee])?'[\s\S]*/g;
  const flat = text
    .replace(strings, "?")
    .replace(/\$\d+/g, "?")
    .replace(/\b\d+(?:\.\d+)?\b/g, "?")
    .replace(/\s+/g, " ")
    .trim();
  return flat.slice(0, 80);
}

/** BOS-2919: Docker's disk use as the host reported it (one row per category, size and reclaimable bytes). */
export type DockerDf = {
  images?: { size: number; reclaimable: number };
  buildCache?: { size: number; reclaimable: number };
  volumes?: { size: number; reclaimable: number };
  containers?: { size: number; reclaimable: number };
};
/** One Docker category with its today and 7-day-ago size, for the panel and the warning. */
export type DockerCategory = { key: "images" | "buildCache" | "volumes" | "containers"; sizeBytes: number; reclaimableBytes: number; weekAgoBytes: number | null };

export type DataHealth = {
  disk: { freeBytes: number; totalBytes: number; freePercent: number } | null;
  database: { bytes: number | null; dayAgoBytes: number | null; weekAgoBytes: number | null; growthPercent7d: number | null };
  /** The last 14 daily readings, oldest first. */
  history: { day: string; bytes: number }[];
  /** BOS-2918: the last 14 daily disk readings (days with one), oldest first, and the 7-day trend when a week-old reading exists. */
  diskHistory: { day: string; usedBytes: number; totalBytes: number }[];
  diskTrend: { perDayBytes: number; growthPercent7d: number; daysToFull: number | null } | null;
  /** BOS-2919: Docker's disk use today by category, with the 7-day-ago size when a week-old reading exists. Empty: not measured. */
  docker: DockerCategory[];
  limits: { statementTimeouts: number; poolFull: number; since: "last 24 hours (since the server started if less)" };
  slowQueries: { seconds: number; query: string }[];
  warnings: string[];
};

const DOCKER_NAMES: Record<DockerCategory["key"], string> = { images: "Docker images", buildCache: "Docker build cache", volumes: "Docker volumes", containers: "Docker containers" };
const DOCKER_COLUMNS: Record<DockerCategory["key"], { size: keyof typeof serverSizeReadings.$inferInsert; reclaimable: keyof typeof serverSizeReadings.$inferInsert; weekAgo: keyof typeof serverSizeReadings.$inferSelect }> = {
  images: { size: "dockerImagesBytes", reclaimable: "dockerImagesReclaimableBytes", weekAgo: "dockerImagesBytes" },
  buildCache: { size: "dockerBuildCacheBytes", reclaimable: "dockerBuildCacheReclaimableBytes", weekAgo: "dockerBuildCacheBytes" },
  volumes: { size: "dockerVolumesBytes", reclaimable: "dockerVolumesReclaimableBytes", weekAgo: "dockerVolumesBytes" },
  containers: { size: "dockerContainersBytes", reclaimable: "dockerContainersReclaimableBytes", weekAgo: "dockerContainersBytes" },
};

export function dataHealthService(
  db: Db,
  deps: {
    dataDir?: string;
    now?: () => Date;
    statfs?: (dir: string) => { bavail: number; blocks: number; bsize: number };
    /** BOS-2919: Docker's disk use as the host last reported it (null when none was reported). Absent: Docker is not measured. */
    dockerDf?: () => Promise<DockerDf | null>;
  } = {},
) {
  const now = deps.now ?? (() => new Date());
  const dataDir = () => deps.dataDir ?? process.env.BOSSMAN_PGLITE_DIR ?? process.cwd();
  const statfs = deps.statfs ?? ((dir: string) => statfsSync(dir));
  const dockerDf = deps.dockerDf ?? (async () => null);

  function disk() {
    try {
      const s = statfs(dataDir());
      const totalBytes = s.blocks * s.bsize;
      const freeBytes = s.bavail * s.bsize;
      return totalBytes > 0 ? { freeBytes, totalBytes, freePercent: (freeBytes / totalBytes) * 100 } : null;
    } catch {
      return null; // a folder statfs can't read: the page says "not available" rather than failing
    }
  }

  async function dbBytes(): Promise<number | null> {
    try {
      const r = (await db.execute(sql`select pg_database_size(current_database())::bigint as bytes`)) as unknown as { rows?: { bytes: string | number }[] } | { bytes: string | number }[];
      const rows = Array.isArray(r) ? r : (r.rows ?? []);
      return rows[0] ? Number(rows[0].bytes) : null;
    } catch {
      return null;
    }
  }

  async function slowQueries(): Promise<{ seconds: number; query: string }[]> {
    try {
      const r = (await db.execute(sql`
        select extract(epoch from (now() - query_start))::int as seconds, query
          from pg_stat_activity
         where datname = current_database() and state = 'active' and pid <> pg_backend_pid()
           and now() - query_start > make_interval(secs => ${HEALTH_LIMITS.slowSeconds})
         order by query_start limit 20`)) as unknown as { rows?: { seconds: number; query: string }[] } | { seconds: number; query: string }[];
      const rows = Array.isArray(r) ? r : (r.rows ?? []);
      return rows.map((x) => ({ seconds: Number(x.seconds), query: maskQuery(String(x.query ?? "")) }));
    } catch {
      return []; // PGlite has no pg_stat_activity detail worth showing
    }
  }

  /** Keeps today's reading (first one of the day wins) and returns the readings from `days` days ago and the day before. */
  async function recordAndRead(bytes: number | null, d: ReturnType<typeof disk>) {
    const at = now();
    // BOS-2919: Docker's disk use, when the host reported it. Its columns stay null when it did not, which reads as
    // "not measured" and is never compared. `dbBytes` is notNull, so a row is only written when the database size reads.
    const df = await dockerDf().catch(() => null);
    const dockerValues: Partial<typeof serverSizeReadings.$inferInsert> = {};
    if (df?.images) Object.assign(dockerValues, { dockerImagesBytes: df.images.size, dockerImagesReclaimableBytes: df.images.reclaimable });
    if (df?.buildCache) Object.assign(dockerValues, { dockerBuildCacheBytes: df.buildCache.size, dockerBuildCacheReclaimableBytes: df.buildCache.reclaimable });
    if (df?.volumes) Object.assign(dockerValues, { dockerVolumesBytes: df.volumes.size, dockerVolumesReclaimableBytes: df.volumes.reclaimable });
    if (df?.containers) Object.assign(dockerValues, { dockerContainersBytes: df.containers.size, dockerContainersReclaimableBytes: df.containers.reclaimable });
    if (bytes !== null) {
      await db
        .insert(serverSizeReadings)
        .values({ day: dayKey(at), dbBytes: bytes, diskUsedBytes: d ? d.totalBytes - d.freeBytes : null, diskTotalBytes: d ? d.totalBytes : null, ...dockerValues, recordedAt: at })
        .onConflictDoNothing();
    }
    const since = dayKey(new Date(at.getTime() - 13 * DAY_MS));
    const rows = await db.select().from(serverSizeReadings).where(gte(serverSizeReadings.day, since)).orderBy(desc(serverSizeReadings.day));
    const near = (days: number) => rows.find((r) => r.day === dayKey(new Date(at.getTime() - days * DAY_MS)))?.dbBytes ?? null;
    const history = rows.slice(0, 14).reverse().map((r) => ({ day: r.day, bytes: Number(r.dbBytes) }));
    const diskHistory = rows
      .slice(0, 14)
      .reverse()
      .filter((r) => r.diskUsedBytes !== null && r.diskTotalBytes !== null)
      .map((r) => ({ day: r.day, usedBytes: Number(r.diskUsedBytes), totalBytes: Number(r.diskTotalBytes) }));
    const weekRow = rows.find((r) => r.day === dayKey(new Date(at.getTime() - 7 * DAY_MS)));
    const diskWeekAgoUsed = weekRow && weekRow.diskUsedBytes !== null ? Number(weekRow.diskUsedBytes) : null;
    // BOS-2919: today's Docker categories, each with the size it had 7 days ago (null when there is no week-old row for it).
    const docker: DockerCategory[] = [];
    for (const k of ["images", "buildCache", "volumes", "containers"] as const) {
      const v = df?.[k];
      if (!v) continue;
      const weekAgoRaw = weekRow?.[DOCKER_COLUMNS[k].weekAgo] ?? null;
      docker.push({ key: k, sizeBytes: v.size, reclaimableBytes: v.reclaimable, weekAgoBytes: weekAgoRaw === null ? null : Number(weekAgoRaw) });
    }
    return { dayAgo: near(1), weekAgo: near(7), history, diskHistory, diskWeekAgoUsed, docker };
  }

  /** BOS-2918: the disk's 7-day rate, from today's used bytes against the reading 7 days ago. Null without a week-old reading. */
  function diskTrend(d: ReturnType<typeof disk>, weekAgoUsed: number | null) {
    if (!d || weekAgoUsed === null) return null;
    const used = d.totalBytes - d.freeBytes;
    const perDay = (used - weekAgoUsed) / 7;
    return {
      perDayBytes: perDay,
      growthOfDisk7d: (used - weekAgoUsed) / d.totalBytes,
      daysToFull: perDay > 0 ? d.freeBytes / perDay : null,
    };
  }

  /** BOS-2919: the biggest 7-day grower among Docker's categories, with its reclaimable bytes, or null when none grew.
   * The example the ticket wants: "Docker build cache +40 GB this week, 38 GB reclaimable". */
  function biggestDockerGrower(docker: DockerCategory[]): string | null {
    let best: { name: string; grew: number; reclaimable: number } | null = null;
    for (const c of docker) {
      if (c.weekAgoBytes === null) continue;
      const grew = c.sizeBytes - c.weekAgoBytes;
      if (grew <= 0) continue;
      if (!best || grew > best.grew) best = { name: DOCKER_NAMES[c.key], grew, reclaimable: c.reclaimableBytes };
    }
    return best ? `${best.name} +${gb(best.grew)} this week, ${gb(best.reclaimable)} of it reclaimable` : null;
  }

  function warningsFor(d: ReturnType<typeof disk>, bytes: number | null, weekAgo: number | null, diskWeekAgoUsed: number | null = null, docker: DockerCategory[] = []): string[] {
    const out: string[] = [];
    const trend = diskTrend(d, diskWeekAgoUsed);
    if (d && trend) {
      const fast = trend.growthOfDisk7d > HEALTH_LIMITS.diskGrowthWarn;
      const soon = trend.daysToFull !== null && trend.daysToFull < HEALTH_LIMITS.diskDaysToFull;
      if (fast || soon) {
        const rate = `${gb(trend.perDayBytes)} a day`;
        const grower = biggestDockerGrower(docker);
        out.push(
          `The server's disk is filling up: ${gb(diskWeekAgoUsed as number)} to ${gb(d.totalBytes - d.freeBytes)} used in 7 days (${rate}, ${(trend.growthOfDisk7d * 100).toFixed(0)}% of the disk)` +
            (grower ? `, most of the growth in ${grower}` : "") +
            (trend.daysToFull !== null ? `, full in about ${Math.floor(trend.daysToFull)} days at that rate.` : "."),
        );
      }
    }
    if (d && d.freeBytes < Math.max(d.totalBytes * HEALTH_LIMITS.warnPercent, HEALTH_LIMITS.warnBytes)) {
      out.push(`The server's data disk is running low: ${gb(d.freeBytes)} free of ${gb(d.totalBytes)} (${d.freePercent.toFixed(0)}%).`);
    }
    if (bytes !== null && weekAgo !== null && weekAgo > 0 && bytes / weekAgo - 1 > HEALTH_LIMITS.growthWarn) {
      out.push(`The database grew ${Math.round((bytes / weekAgo - 1) * 100)}% in 7 days, from ${gb(weekAgo)} to ${gb(bytes)}.`);
    }
    return out;
  }

  return {
    /** The page's figures, read now. */
    async read(): Promise<DataHealth> {
      const d = disk();
      const bytes = await dbBytes();
      const { dayAgo, weekAgo, history, diskHistory, diskWeekAgoUsed, docker } = await recordAndRead(bytes, d);
      const trend = diskTrend(d, diskWeekAgoUsed);
      return {
        diskHistory,
        diskTrend: trend ? { perDayBytes: Math.round(trend.perDayBytes), growthPercent7d: Math.round(trend.growthOfDisk7d * 1000) / 10, daysToFull: trend.daysToFull === null ? null : Math.floor(trend.daysToFull) } : null,
        disk: d,
        database: { bytes, dayAgoBytes: dayAgo, weekAgoBytes: weekAgo, growthPercent7d: bytes !== null && weekAgo ? Math.round((bytes / weekAgo - 1) * 100) : null },
        history,
        docker,
        limits: { ...limitCounts(now().getTime()), since: "last 24 hours (since the server started if less)" },
        slowQueries: await slowQueries(),
        warnings: warningsFor(d, bytes, weekAgo, diskWeekAgoUsed, docker),
      };
    },

    /** Hourly: record the reading and raise one notice a day per company (the dedupe key holds the date). Returns the number raised. */
    async checkWarnings(): Promise<number> {
      const d = disk();
      const bytes = await dbBytes();
      const { weekAgo, diskWeekAgoUsed, docker } = await recordAndRead(bytes, d);
      const warnings = warningsFor(d, bytes, weekAgo, diskWeekAgoUsed, docker);
      if (!warnings.length) return 0;
      let raised = 0;
      for (const c of await db.select({ id: companies.id }).from(companies)) {
        const rows = await db
          .insert(decisions)
          .values({
            companyId: c.id,
            kind: "question",
            tier: "owner",
            question: `${warnings.join(" ")} See Settings → Updates → Server health. Free space on the server's disk (old Docker images, logs, backups) or move the data folder to a bigger disk; nothing is stopped by this warning.`,
            options: ["Got it"],
            recommendedOption: "Got it",
            dedupeKey: `serverhealth:${c.id}:${dayKey(now())}`,
            context: { type: "question" },
          })
          .onConflictDoNothing()
          .returning({ id: decisions.id });
        raised += rows.length;
      }
      return raised;
    },
  };
}
