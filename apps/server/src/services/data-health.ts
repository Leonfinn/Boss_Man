// BOS-2380: data and database health for the server health box (not server-health.ts, the memory and freeze alerts): free space on the data disk, database size and growth, query limit hits,
// long-running queries. Read on demand; checkWarnings() runs inside the hourly disk pass (services/disk.ts).
import { statfsSync } from "node:fs";
import { and, desc, eq, gte, inArray, isNotNull, isNull, sql, type AnyColumn } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, companies, decisions, runners, serverSizeReadings, settings, tickets } from "../db/schema.js";
import { limitCounts } from "../db/limit-counts.js";
import { trackFolders } from "./folder-ceilings.js";
import { releaseAnsweredKey, REPEAT_AFTER_MS } from "./card-keys.js";
import { closeClearedCard } from "./card-validity.js";
import { diskBreakdown, foldersOnThisDisk, type DiskBreakdown, type RunnerFolders } from "./disk-breakdown.js";
import type { OwnerRoutesLastDay } from "./owner-route-timing.js";
import { OVERLAP_NOTE, SCRATCH_TICKET_CEILING_BYTES, type Breakdown } from "@boss-man/shared";
import { DEFAULT_GITHUB_WRITES_PER_HOUR, readGithubWriteHealth, type GithubWriteHealth, type GithubWriteLimiter } from "./github-write-limiter.js";
import { readActiveGithubRateLimits, type GithubRateLimitEntry } from "./github-rate-limit.js";
import type { ContainerPart } from "./host-facts.js";

export const HEALTH_LIMITS = { warnPercent: 0.1, warnBytes: 5 * 1024 ** 3, growthWarn: 0.5, slowSeconds: 60, diskDaysToFull: 30, diskGrowthWarn: 0.05, backupsMaxBytes: 35 * 1024 ** 3, backupsGrowthWarn: 0.2 };
const DAY_MS = 86_400_000;
/** BOS-3476: how many of the biggest tables a day's reading keeps (the card shows the first five). */
const TABLES_KEPT = 10;
const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const dayKey = (d: Date) => d.toISOString().slice(0, 10);

/** BOS-4051: each kept scratch folder's size from the runners' reports of the last three days; two runners reporting one folder keep the bigger figure. */
export async function reportedScratch(db: Db, now: Date, companyId?: string): Promise<Map<string, number>> {
  const rows = await db
    .select({ f: runners.diskScratch })
    .from(runners)
    .where(and(isNotNull(runners.diskScratch), gte(runners.diskCheckedAt, new Date(now.getTime() - 3 * DAY_MS)), companyId ? eq(runners.companyId, companyId) : undefined));
  // not state: built from the database on each call.
  const sizes = new Map<string, number>();
  for (const s of rows.flatMap((r) => r.f ?? [])) sizes.set(s.ticketId, Math.max(sizes.get(s.ticketId) ?? 0, s.bytes));
  return sizes;
}

/** BOS-4051: whose each scratch folder is. A folder is named by its ticket's id, or by its agent's for runs with no ticket. */
export async function scratchNames(db: Db, ids: string[]): Promise<Map<string, { name: string; isTicket: boolean }>> {
  if (!ids.length) return new Map();
  const titled = await db.select({ id: tickets.id, title: tickets.title }).from(tickets).where(inArray(tickets.id, ids));
  const people = await db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, ids));
  return new Map<string, { name: string; isTicket: boolean }>([
    ...titled.map((t): [string, { name: string; isTicket: boolean }] => [t.id, { name: t.title, isTicket: true }]),
    ...people.map((a): [string, { name: string; isTicket: boolean }] => [a.id, { name: `${a.name}'s runs with no ticket`, isTicket: false }]),
  ]);
}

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
/** BOS-4053: database backup folder sizes as the host reported them (update, rebuild and daily dumps). */
export type BackupsReport = {
  totalBytes: number;
  /** The size limit the clean-up works to (`BOSSMAN_BACKUP_MAX_GB` in .env); 0 when it is off. Absent from an older host script. */
  limitBytes?: number;
  bossman: { bytes: number; files: number };
  rebuild: { bytes: number; files: number };
  daily: { bytes: number; files: number };
};
/** BOS-4053: the size limit in use for the backups: what the host reports, 35 GiB when it reports none, null when it is off. */
function backupsLimit(bk: BackupsReport | null): number | null {
  const limit = bk?.limitBytes ?? HEALTH_LIMITS.backupsMaxBytes;
  return limit > 0 ? limit : null;
}
/** One Docker category with its today and 7-day-ago size, for the panel and the warning. */
export type DockerCategory = { key: "images" | "buildCache" | "volumes" | "containers"; sizeBytes: number; reclaimableBytes: number; weekAgoBytes: number | null };

/** BOS-4108: one container's reading for the Server health memory-by-part list. `part` is set by the host facts from
 * this install's own project/stack labels, so another project's containers stay "other". A null memoryBytes is a
 * container whose memory Docker could not read, never 0. BOS-4655: `logLimited` is set on image installs so containers
 * whose log has no size limit are still named even though log size (`logBytes`) is not measured. */
export type ContainerReading = { name: string; memoryBytes: number | null; memoryLimitBytes: number | null; logBytes: number | null; logLimitBytes: number | null; logLimited?: boolean; part: ContainerPart };
/** BOS-4655: container readings together with when they were read and whether they are too old to show as current. */
export type ContainersStatus = {
  readings: ContainerReading[];
  readAt: string | null;
  stale: boolean;
};

/** BOS-4108: memory in use by part (server, database, each runner, other containers) with the total, and the containers
 * whose log has no size limit (they can grow until the disk is full). `missingMemory` names containers whose
 * memory was not read; the total leaves them out and is partial (or null when none could be read). */
export type MemoryByPart = {
  totalBytes: number | null;
  parts: { key: string; label: string; kind: "server" | "database" | "runner" | "other"; memoryBytes: number; memoryLimitBytes: number | null }[];
  noLogLimit: string[];
  missingMemory: string[];
  /** BOS-4655: true on an image install, where container log file size is not measured (Docker API does not report it). */
  logSizeNotMeasured?: boolean;
  /** BOS-4655: ISO timestamp when these container readings were taken, when known. */
  readAt?: string | null;
};

export type DataHealth = {
  disk: { freeBytes: number; totalBytes: number; freePercent: number; reservedBytes: number } | null;
  database: { bytes: number | null; dayAgoBytes: number | null; weekAgoBytes: number | null; growthPercent7d: number | null };
  /** The last 14 daily readings, oldest first. */
  history: { day: string; bytes: number }[];
  /** BOS-2918: the last 14 daily disk readings (days with one), oldest first, and the 7-day trend when a week-old reading exists. */
  diskHistory: { day: string; usedBytes: number; totalBytes: number }[];
  diskTrend: { perDayBytes: number; growthPercent7d: number; daysToFull: number | null } | null;
  /** BOS-2919: Docker's disk use today by category, with the 7-day-ago size when a week-old reading exists. Empty: not measured. */
  docker: DockerCategory[];
  /** BOS-2919 criterion 3: Boss Man's ticket workspaces on the runner today, with the size 7 days ago when known. Null: not measured. */
  workspaces: { sizeBytes: number; weekAgoBytes: number | null } | null;
  /** BOS-3455: the used space as parts that add up to it (Docker, the runner's folders, the daily backups) and "Other", the rest. Null when the disk could not be read. */
  breakdown: DiskBreakdown | null;
  /** BOS-3455: the database's biggest tables today, so a growing database says what grew. Empty when they could not be read. */
  biggestTables: { name: string; bytes: number; /** BOS-3476: its size 7 days ago; null when no week-old reading names it. */ weekAgoBytes: number | null }[];
  /** BOS-4108: memory in use by container part with the total, and the containers whose log has no size limit. Null when
   * the host reported no per-container readings (an older reporter, or Docker absent). */
  memory: MemoryByPart | null;
  /** BOS-4108: why `memory` is null: an image install has no host report yet, or the host deployer has not reported
   * the per-container readings. Null when memory was measured. */
  memoryMissing: "image-install" | "host-report" | null;
  /** BOS-4655: ISO timestamp of the last container reading when it is too old to present as current ("not read since <time>"). Null when current or never read. */
  memoryStaleSince: string | null;
  /** BOS-4051: tickets whose kept scratch is over the per-ticket ceiling, biggest first, with their titles, so the Server health
   * runner-folder list names them. Empty when every ticket is under the ceiling or nothing was measured. */
  scratch: { ticketId: string; title: string; bytes: number }[];
  /** BOS-4053: database backup folder sizes from the host report, with 7-day-ago total and the size limit in use (null: switched off). Null: not reported. */
  backups: (BackupsReport & { weekAgoBytes: number | null; ceilingBytes: number | null }) | null;
  limits: { statementTimeouts: number; poolFull: number; since: "last 24 hours (since the server started if less)" };
  /** BOS-4241: last 24 hours' GitHub writes per kind and token from the hourly write limiter. */
  githubWrites: GithubWriteHealth;
  slowQueries: { seconds: number; query: string }[];
  /** BOS-4319: active GitHub rate-limit waits (repositories Boss Man is waiting on and until when). Empty when none. */
  githubRateLimits: { repo: string; until: string; tokenName: string; status: number }[];
  warnings: string[];
  /** BOS-3623: each owner screen's typical and slowest load over the last day (route patterns only). Null: not measured. */
  screenSpeed: OwnerRoutesLastDay | null;
};

/** BOS-4721: one line of the Server health disk card, as agent-readable data: the name, size, ceiling when it has one, what is inside it. */
export type DiskCardLine = {
  key: string;
  kind: "part" | "apart" | "leftover";
  name: string;
  bytes: number;
  gb: number;
  /** The ceiling the card shows, when this line is watched against one (null: watched with no limit set yet). Absent on lines with no ceiling. */
  ceilingBytes?: number | null;
  ceilingGb?: number | null;
  /** What is inside this folder (the split the runner reported), when it has parts. */
  inside?: { name: string; bytes: number; gb: number }[];
  note?: string | null;
  weekAgoBytes?: number | null;
  insideKey?: string;
};

/** BOS-4721: the disk card's figures from stored reports, read-only, in the shape server_status shows them. */
export type DiskCardView =
  | { reported: false; note: string }
  | {
      reported: true;
      /** BOS-4721: when the oldest folder report counted on this disk was read; null when unknown (no folder report, or one saved before its time was kept). */
      readAt: string | null;
      ageSeconds: number | null;
      note: string;
      usedBytes: number;
      usedGb: number;
      totalBytes: number;
      totalGb: number;
      freeBytes: number;
      freeGb: number;
      sumBytes: number;
      remainderBytes: number;
      overlapBytes: number;
      lines: DiskCardLine[];
    };

const cardGb = (bytes: number) => Math.round((bytes / 1024 ** 3) * 10) / 10;

const DOCKER_NAMES: Record<DockerCategory["key"], string> = { images: "Docker images", buildCache: "Rebuild leftovers", volumes: "Volumes", containers: "Containers" };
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
    statfs?: (dir: string) => { bavail: number; blocks: number; bsize: number; bfree?: number };
    /** BOS-2919: Docker's disk use as the host last reported it (null when none was reported). Absent: Docker is not measured. */
    dockerDf?: () => Promise<DockerDf | null>;
    /** BOS-2919 criterion 3: the runner's ticket-workspace used bytes from its last disk report (null when none reported).
     * Absent: workspaces are not measured. */
    workspacesBytes?: () => Promise<number | null>;
    /** BOS-3455: the folder sizes each runner reported last (one entry per runner that has reported them). Default: the runners table. */
    runnerFolders?: () => Promise<RunnerFolders[]>;
    /** BOS-3455: what the daily database backups take together, from the backup service's status row (null when it has none). Default: the settings table. */
    backupsBytes?: () => Promise<number | null>;
    /** BOS-4108: each container's memory in use, memory limit, log size and log limit, as the host last reported them
     * (empty when none). Null when no per-container reading was reported. */
    containers?: () => Promise<ContainerReading[] | null>;
    /** BOS-4655: container readings together with reading time and staleness flag (takes precedence over `containers`). */
    containersStatus?: () => Promise<ContainersStatus | null>;
    /** BOS-4108: true on an install from ready-made images (BOSSMAN_IMAGE_INSTALL=1), which has no host report yet. */
    imageInstall?: () => boolean;
    /** BOS-3623: each owner screen's typical and slowest load over the last day (owner-route-timing.ts). Absent: not shown. */
    screenSpeed?: () => OwnerRoutesLastDay;
    /** BOS-4053: all database backup folder sizes as the host last reported them (null when none was reported). */
    backupsReport?: () => Promise<BackupsReport | null>;
    /** BOS-4241: the server's GitHub write limiter, for the last 24 hours' write counts per kind and token. */
    githubWrites?: Pick<GithubWriteLimiter, "stats24h">;
    /** BOS-4319: active GitHub rate-limit waits (repositories Boss Man is waiting on until GitHub's named reset time). Default: the settings table. */
    githubRateLimits?: () => Promise<Pick<GithubRateLimitEntry, "repo" | "until" | "tokenName" | "status">[]>;
  } = {},
) {
  const now = deps.now ?? (() => new Date());
  const dataDir = () => deps.dataDir ?? process.env.BOSSMAN_PGLITE_DIR ?? process.cwd();
  const statfs = deps.statfs ?? ((dir: string) => statfsSync(dir));
  const dockerDf = deps.dockerDf ?? (async () => null);
  const backupsReport = deps.backupsReport ?? (async () => null);
  // BOS-2919 criterion 3: Boss Man's ticket workspaces on the runner, from its last disk report (R54). The most
  // recently checked runner's figure, which is the disk the host report is about; null when none has reported.
  const workspacesBytes =
    deps.workspacesBytes ??
    (async () => {
      try {
        const [r] = await db
          .select({ bytes: runners.diskUsedBytes })
          .from(runners)
          .where(isNotNull(runners.diskCheckedAt))
          .orderBy(desc(runners.diskCheckedAt))
          .limit(1);
        return r?.bytes ?? null;
      } catch {
        return null;
      }
    });

  // BOS-3455: runners that reported their folder sizes in the last 3 days (an older report is of a runner that is gone).
  // BOS-4721: the folders' own time lives inside diskFolders (diskCheckedAt moves on reports that carry no folders).
  const runnerFolders =
    deps.runnerFolders ??
    (async () => {
      try {
        const since = new Date(now().getTime() - 3 * DAY_MS);
        const rows = await db.select({ f: runners.diskFolders }).from(runners).where(and(isNotNull(runners.diskFolders), gte(runners.diskCheckedAt, since)));
        return rows.flatMap((r) => (r.f ? [r.f] : []));
      } catch {
        return [];
      }
    });
  const backupsBytes =
    deps.backupsBytes ??
    (async () => {
      try {
        const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, "daily_backup_last"));
        const total = (row?.value as { totalBytes?: unknown } | null | undefined)?.totalBytes;
        return typeof total === "number" && total >= 0 ? total : null;
      } catch {
        return null;
      }
    });
  const githubRateLimits =
    deps.githubRateLimits ??
    (async () =>
      (await readActiveGithubRateLimits(db, now())).map(({ repo, until, tokenName, status }) => ({ repo, until, tokenName, status })));

  /** The database's ten biggest tables (data and indexes), or none when this database cannot say. The card shows five; the day's ten are kept (BOS-3476). */
  async function biggestTables(): Promise<{ name: string; bytes: number }[]> {
    try {
      const r = (await db.execute(sql`
        select c.relname as name, pg_total_relation_size(c.oid)::bigint as bytes
          from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where c.relkind = 'r' and n.nspname = 'public'
         order by 2 desc limit ${TABLES_KEPT}`)) as unknown as { rows?: { name: string; bytes: string | number }[] } | { name: string; bytes: string | number }[];
      const rows = Array.isArray(r) ? r : (r.rows ?? []);
      return rows.map((x) => ({ name: String(x.name), bytes: Number(x.bytes) }));
    } catch {
      return [];
    }
  }

  /** BOS-4108 / BOS-4655: the containers' memory grouped into the parts the owner knows (server, database, each runner,
   * other), the total, and the containers whose log has no size limit. Null when nothing per container was reported. */
  function memoryByPart(readings: ContainerReading[] | null, imageInstall = false, readAt?: string | null): MemoryByPart | null {
    if (!readings || !readings.length) return null;
    // The part comes from the host report's labels for this install's own project, stack and install label, so another
    // project's containers (Penpot, staging, an unrelated app) land in "Other" rather than being counted as ours.
    const partOf = (name: string, kind: ContainerPart): { key: string; label: string; kind: MemoryByPart["parts"][number]["kind"] } => {
      if (kind === "runner") return { key: `runner:${name}`, label: `Runner ${name}`, kind: "runner" };
      if (kind === "database") return { key: "db", label: "Database", kind: "database" };
      if (kind === "server") return { key: "server", label: "Server", kind: "server" };
      return { key: "other", label: "Other containers", kind: "other" };
    };
    const parts = new Map<string, MemoryByPart["parts"][number]>();
    const unlimited = new Set<string>();
    let totalBytes = 0;
    let known = 0;
    const noLogLimit: string[] = [];
    const missingMemory: string[] = [];
    for (const c of readings) {
      const p = partOf(c.name, c.part);
      if (c.memoryBytes === null) {
        // Docker could not read this container's memory: leave it out of the total (never add 0) and say it was not read.
        missingMemory.push(c.name);
        const cur = parts.get(p.key);
        if (cur) {
          unlimited.add(p.key);
          cur.memoryLimitBytes = null;
        }
      } else {
        const cur = parts.get(p.key) ?? { key: p.key, label: p.label, kind: p.kind, memoryBytes: 0, memoryLimitBytes: null };
        cur.memoryBytes += c.memoryBytes;
        // A limit is only summed when every container in the part has one; one without a limit means the part has none,
        // whichever order the containers are read in.
        if (c.memoryLimitBytes === null) {
          unlimited.add(p.key);
          cur.memoryLimitBytes = null;
        } else if (!unlimited.has(p.key)) cur.memoryLimitBytes = (cur.memoryLimitBytes ?? 0) + c.memoryLimitBytes;
        parts.set(p.key, cur);
        totalBytes += c.memoryBytes;
        known++;
      }
      if (c.logLimited === false || (c.logLimited === undefined && c.logBytes !== null && c.logLimitBytes === null)) noLogLimit.push(c.name);
    }
    return { totalBytes: known ? totalBytes : null, parts: [...parts.values()], noLogLimit, missingMemory, ...(imageInstall ? { logSizeNotMeasured: true } : {}), ...(readAt ? { readAt } : {}) };
  }

  /** BOS-4051: the kept scratch folders the runner last measured over the per-folder ceiling, biggest first, named so the
   * Server health runner-folder list says whose they are. Empty when every folder is under it or nothing was measured. */
  async function overCeilingScratch(): Promise<{ ticketId: string; title: string; bytes: number }[]> {
    try {
      const over = [...(await reportedScratch(db, now()))].filter(([, bytes]) => bytes > SCRATCH_TICKET_CEILING_BYTES).sort((a, b) => b[1] - a[1]);
      const names = await scratchNames(db, over.map(([id]) => id));
      return over.map(([ticketId, bytes]) => ({ ticketId, title: names.get(ticketId)?.name ?? ticketId, bytes }));
    } catch {
      return [];
    }
  }

  function disk() {
    try {
      const s = statfs(dataDir());
      const totalBytes = s.blocks * s.bsize;
      const freeBytes = s.bavail * s.bsize;
      // BOS-3455: what the filesystem keeps back for root (free blocks minus the ones a normal user can use). Used is total − available,
      // so it counts them; the breakdown lists them as a part. 0 when statfs gives no free-block count, and on ZFS.
      const reservedBytes = typeof s.bfree === "number" ? Math.max(0, (s.bfree - s.bavail) * s.bsize) : 0;
      return totalBytes > 0 ? { freeBytes, totalBytes, freePercent: (freeBytes / totalBytes) * 100, reservedBytes } : null;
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

  type SizeRow = typeof serverSizeReadings.$inferSelect;

  async function weekRowFor(at: Date): Promise<SizeRow | null> {
    const [row] = await db.select().from(serverSizeReadings).where(eq(serverSizeReadings.day, dayKey(new Date(at.getTime() - 7 * DAY_MS))));
    return row ?? null;
  }

  /**
   * BOS-4721: the disk card's inputs from stored reports (Docker and backup host reports, the runners' stored folder reports,
   * the stored week-old reading), and the one `diskBreakdown` sum both the card and server_status use. Never writes.
   */
  async function diskInputs(d: ReturnType<typeof disk>, bytes: number | null, weekRow: SizeRow | null) {
    const df = await dockerDf().catch(() => null);
    const wsBytes = await workspacesBytes().catch(() => null);
    const reports = await runnerFolders().catch(() => []);
    const { here: folders, elsewhereBytes, opencode, foldersReadAt } = d ? foldersOnThisDisk(reports, d.totalBytes) : { here: [], elsewhereBytes: 0, opencode: undefined, foldersReadAt: null };
    const backups = await backupsBytes().catch(() => null);
    const bkReport = await backupsReport().catch(() => null);
    const docker: DockerCategory[] = [];
    for (const k of ["images", "buildCache", "volumes", "containers"] as const) {
      const v = df?.[k];
      if (!v) continue;
      const weekAgoRaw = weekRow?.[DOCKER_COLUMNS[k].weekAgo] ?? null;
      docker.push({ key: k, sizeBytes: v.size, reclaimableBytes: v.reclaimable, weekAgoBytes: weekAgoRaw === null ? null : Number(weekAgoRaw) });
    }
    const wsWeekRaw = weekRow?.workspacesBytes ?? null;
    const workspaces = wsBytes === null ? null : { sizeBytes: wsBytes, weekAgoBytes: wsWeekRaw === null ? null : Number(wsWeekRaw) };
    const backupsWeekRaw = weekRow?.parts?.allBackups ?? null;
    const backupsWeekAgo = typeof backupsWeekRaw === "number" && Number.isFinite(backupsWeekRaw) ? backupsWeekRaw : null;
    const breakdown = d
      ? diskBreakdown({
          usedBytes: d.totalBytes - d.freeBytes,
          docker,
          folders,
          elsewhereBytes,
          reservedBytes: d.reservedBytes,
          backupsBytes: backups,
          allBackupsBytes: bkReport ? bkReport.totalBytes : null,
          backupsCeilingBytes: backupsLimit(bkReport),
          databaseBytes: bytes,
          weekAgoParts: weekRow?.parts ?? null,
          ...(opencode ? { opencode } : {}),
        })
      : null;
    return { df, wsBytes, reports, folders, elsewhereBytes, foldersReadAt, docker, workspaces, breakdown, backups, bkReport, backupsWeekAgo };
  }

  /** Keeps today's reading (first one of the day wins) and returns the readings from `days` days ago and the day before. */
  async function recordAndRead(bytes: number | null, d: ReturnType<typeof disk>, tables: { name: string; bytes: number }[] = []) {
    const at = now();
    const day = dayKey(at);
    // BOS-2919: Docker's disk use and Boss Man's workspaces, when they are known. Their columns stay null when not
    // reported, which reads as "not measured" and is never compared. `dbBytes` is notNull, so a row is only written
    // when the database size reads.
    const weekBefore = await weekRowFor(at);
    const inputs = await diskInputs(d, bytes, weekBefore);
    const { df, wsBytes, folders, backups, bkReport } = inputs;
    const dockerValues: Partial<typeof serverSizeReadings.$inferInsert> = {};
    if (df?.images) Object.assign(dockerValues, { dockerImagesBytes: df.images.size, dockerImagesReclaimableBytes: df.images.reclaimable });
    if (df?.buildCache) Object.assign(dockerValues, { dockerBuildCacheBytes: df.buildCache.size, dockerBuildCacheReclaimableBytes: df.buildCache.reclaimable });
    if (df?.volumes) Object.assign(dockerValues, { dockerVolumesBytes: df.volumes.size, dockerVolumesReclaimableBytes: df.volumes.reclaimable });
    if (df?.containers) Object.assign(dockerValues, { dockerContainersBytes: df.containers.size, dockerContainersReclaimableBytes: df.containers.reclaimable });
    const extraValues: Partial<typeof serverSizeReadings.$inferInsert> = { ...dockerValues };
    if (wsBytes !== null) extraValues.workspacesBytes = wsBytes;
    // BOS-3455: the runner's folders on this disk and the daily backups, kept per day under their keys for the 7-day change.
    const parts: Record<string, number> = Object.fromEntries(folders.map((f) => [f.key, f.bytes]));
    if (backups !== null) parts.backups = backups;
    if (bkReport !== null) parts.allBackups = bkReport.totalBytes;
    const hasParts = Object.keys(parts).length > 0;
    if (bytes !== null) {
      // BOS-2919: the day's first reading wins the disk and database figures, but Docker and workspace figures can
      // arrive later that day (just after a restart, before the host has reported). Insert first, then fill only the
      // columns still null on today's row from data that has now arrived, so a week later there is a week-old row to
      // compare against and the biggest-7-day-grower can be named. `isNull` means a value is never overwritten.
      await db
        .insert(serverSizeReadings)
        .values({ day, dbBytes: bytes, diskUsedBytes: d ? d.totalBytes - d.freeBytes : null, diskTotalBytes: d ? d.totalBytes : null, ...extraValues, recordedAt: at })
        .onConflictDoNothing();
      // Fill only the columns still null on today's row (never overwrite a value from an earlier reading that day).
      if (Object.keys(extraValues).length) {
        const fill: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(extraValues)) {
          const col = serverSizeReadings[k as keyof typeof serverSizeReadings] as unknown as AnyColumn;
          fill[k] = sql`coalesce(${col}, ${v})`;
        }
        await db.update(serverSizeReadings).set(fill).where(eq(serverSizeReadings.day, day));
      }
      // Same rule for the parts: the first reading of the day wins per key; later readings only fill keys not yet recorded.
      if (hasParts) {
        await db
          .update(serverSizeReadings)
          .set({ parts: sql`(${JSON.stringify(parts)}::jsonb || coalesce(${serverSizeReadings.parts}, '{}'::jsonb))` })
          .where(eq(serverSizeReadings.day, day));
      }
      // BOS-3476: the same for the biggest tables, so a week later the card can say which table grew.
      if (tables.length) await db.update(serverSizeReadings).set({ tables: Object.fromEntries(tables.map((t) => [t.name, t.bytes])) }).where(and(eq(serverSizeReadings.day, day), isNull(serverSizeReadings.tables)));
    }
    const since = dayKey(new Date(at.getTime() - 13 * DAY_MS));
    const rows = await db.select().from(serverSizeReadings).where(gte(serverSizeReadings.day, since)).orderBy(desc(serverSizeReadings.day));
    // BOS-3548: what the folders are against their ceilings now, for the ledger's fault (a failure here must not break the card).
    await trackFolders(db, folders, rows.map((r) => ({ day: r.day, parts: r.parts })), at).catch(() => undefined);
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
    // BOS-4721: the breakdown, Docker categories and workspaces come from the shared stored-report inputs above.
    return {
      dayAgo: near(1),
      weekAgo: near(7),
      history,
      diskHistory,
      diskWeekAgoUsed,
      docker: inputs.docker,
      workspaces: inputs.workspaces,
      breakdown: inputs.breakdown,
      bkReport,
      backupsWeekAgo: inputs.backupsWeekAgo,
      weekAgoTables: weekRow?.tables ?? null,
    };
  }

  /**
   * BOS-4721: the disk card's last stored figures, read-only (no daily reading is written and nothing is measured beyond the same
   * stored reports the card reads). Every line of the card is returned with its name, size, ceiling when it has one and what is
   * inside it, plus used and total and when the stored report was read. `reported: false` says so when no report is stored yet.
   */
  async function diskCard(): Promise<DiskCardView> {
    const at = now();
    const d = disk();
    const bytes = await dbBytes();
    const weekRow = await weekRowFor(at);
    const inputs = await diskInputs(d, bytes, weekRow);
    const stored = inputs.reports.length > 0 || inputs.df !== null || inputs.bkReport !== null || inputs.backups !== null;
    if (!stored) return { reported: false, note: "No Server health disk report has been stored yet: the card's figures appear once the runner or the host has reported." };
    if (!d || !inputs.breakdown) return { reported: false, note: "The Server health disk card could not be read: the server's disk figure was unavailable." };
    const b = inputs.breakdown;
    const line = (p: Breakdown["parts"][number], kind: "part" | "apart"): DiskCardLine => ({
      key: p.key,
      kind,
      name: p.label,
      bytes: p.value,
      gb: cardGb(p.value),
      ...(p.ceiling !== undefined ? { ceilingBytes: p.ceiling } : {}),
      ...(typeof p.ceiling === "number" ? { ceilingGb: cardGb(p.ceiling) } : {}),
      ...(p.inside?.length ? { inside: p.inside.map((i) => ({ name: i.name, bytes: i.bytes, gb: cardGb(i.bytes) })) } : {}),
      ...(p.weekAgo !== undefined ? { weekAgoBytes: p.weekAgo } : {}),
      ...(p.insideKey ? { insideKey: p.insideKey } : {}),
      note: p.note ?? null,
    });
    const lines: DiskCardLine[] = [...b.parts.map((p) => line(p, "part")), ...b.apart.map((p) => line(p, "apart"))];
    if (b.overlap > 0) lines.push({ key: "overlap", kind: "leftover", name: "Overlap", bytes: b.overlap, gb: cardGb(b.overlap), note: OVERLAP_NOTE });
    else if (b.remainder > 0) lines.push({ key: "notItemised", kind: "leftover", name: b.remainderLabel, bytes: b.remainder, gb: cardGb(b.remainder), note: null });
    const readAtMs = inputs.foldersReadAt ? Date.parse(inputs.foldersReadAt) : NaN;
    const readAtKnown = Number.isFinite(readAtMs);
    return {
      reported: true,
      readAt: readAtKnown ? new Date(readAtMs).toISOString() : null,
      ageSeconds: readAtKnown ? Math.max(0, Math.round((at.getTime() - readAtMs) / 1000)) : null,
      note: readAtKnown
        ? "The Server health disk card's last stored figures from the same reports the card reads; no folder is measured again here. readAt is when the oldest runner folder report counted on this disk was read; the used and total figures are read from the server's disk now."
        : "The Server health disk card's last stored figures from the same reports the card reads; no folder is measured again here. When the folder sizes were read is unknown: no runner folder report is stored, or a report was saved before its read time was kept, or did not carry one. readAt and ageSeconds are null for that reason; the used and total figures are read from the server's disk now.",
      usedBytes: b.total,
      usedGb: cardGb(b.total),
      totalBytes: d.totalBytes,
      totalGb: cardGb(d.totalBytes),
      freeBytes: d.freeBytes,
      freeGb: cardGb(d.freeBytes),
      sumBytes: b.sum,
      remainderBytes: b.remainder,
      overlapBytes: b.overlap,
      lines,
    };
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

  /** BOS-2919 criterion 3: the biggest 7-day grower among Docker's categories AND Boss Man's workspaces, with its
   * reclaimable bytes where it has them, or null when none grew. The example the ticket wants: "Rebuild leftovers
   * +40 GB this week, 38 GB in all can be freed"; when the workspaces grew most: "ticket workspaces +9 GB this week". */
  function biggestGrower(docker: DockerCategory[], workspaces: DataHealth["workspaces"], breakdown: DiskBreakdown | null = null): string | null {
    let best: { name: string; grew: number; reclaimable: number } | null = null;
    // BOS-3455: the runner's other folders and the daily backups (the workspaces folder is covered by the ticket workspaces figure below).
    for (const r of breakdown?.parts ?? []) {
      if (r.weekAgo === null || r.weekAgo === undefined || r.key === "workspaces") continue;
      if (["images", "buildCache", "volumes", "containers"].includes(r.key)) continue; // Docker's own parts are compared above, with their reclaimable figure
      const grew = r.value - r.weekAgo;
      if (grew > 0 && (!best || grew > best.grew)) best = { name: r.label, grew, reclaimable: -1 };
    }
    for (const c of docker) {
      if (c.weekAgoBytes === null) continue;
      const grew = c.sizeBytes - c.weekAgoBytes;
      if (grew <= 0) continue;
      if (!best || grew > best.grew) best = { name: DOCKER_NAMES[c.key], grew, reclaimable: c.reclaimableBytes };
    }
    if (workspaces && workspaces.weekAgoBytes !== null) {
      const grew = workspaces.sizeBytes - workspaces.weekAgoBytes;
      // Workspaces have no reclaimable figure (the clean-up pass frees old ones by its own rule), so they carry none.
      if (grew > 0 && (!best || grew > best.grew)) best = { name: "ticket workspaces", grew, reclaimable: -1 };
    }
    if (!best) return null;
    return best.reclaimable < 0 ? `${best.name} +${gb(best.grew)} this week` : `${best.name} +${gb(best.grew)} this week; ${gb(best.reclaimable)} in all can be freed`;
  }

  function warningsFor(
    d: ReturnType<typeof disk>,
    bytes: number | null,
    weekAgo: number | null,
    diskWeekAgoUsed: number | null = null,
    docker: DockerCategory[] = [],
    workspaces: DataHealth["workspaces"] = null,
    breakdown: DiskBreakdown | null = null,
    bk: BackupsReport | null = null,
    backupsWeekAgo: number | null = null,
  ): string[] {
    return healthChecks(d, bytes, weekAgo, diskWeekAgoUsed, docker, workspaces, breakdown, bk, backupsWeekAgo).flatMap((c) => (c.text ? [c.text] : []));
  }

  /** One entry per thing that could be measured: its warning, or null when it is fine. Unmeasured kinds are left out. */
  function healthChecks(
    d: ReturnType<typeof disk>,
    bytes: number | null,
    weekAgo: number | null,
    diskWeekAgoUsed: number | null,
    docker: DockerCategory[],
    workspaces: DataHealth["workspaces"],
    breakdown: DiskBreakdown | null,
    bk: BackupsReport | null,
    backupsWeekAgo: number | null,
  ): Array<{ kind: "disk-filling" | "disk-low" | "database-growth" | "backups"; text: string | null }> {
    // A kind between its limit and clearly back under it is left out, so a reading hovering there isn't counted as fixed.
    const clear = 0.9;
    const out: ReturnType<typeof healthChecks> = [];
    const trend = diskTrend(d, diskWeekAgoUsed);
    if (d && trend) {
      const fast = (at: number) => trend.growthOfDisk7d > HEALTH_LIMITS.diskGrowthWarn * at;
      const soon = (at: number) => trend.daysToFull !== null && trend.daysToFull < HEALTH_LIMITS.diskDaysToFull / at;
      if (fast(1) || soon(1)) {
        const rate = `${gb(trend.perDayBytes)} a day`;
        const grower = biggestGrower(docker, workspaces, breakdown);
        const text =
          `The server's disk is filling up: ${gb(diskWeekAgoUsed as number)} to ${gb(d.totalBytes - d.freeBytes)} used in 7 days (${rate}, ${(trend.growthOfDisk7d * 100).toFixed(0)}% of the disk)` +
          (grower ? `, most of the growth in ${grower}` : "") +
          (trend.daysToFull !== null ? `, full in about ${Math.floor(trend.daysToFull)} days at that rate.` : ".");
        out.push({ kind: "disk-filling", text });
      } else if (!fast(clear) && !soon(clear)) out.push({ kind: "disk-filling", text: null });
    }
    if (d) {
      const level = Math.max(d.totalBytes * HEALTH_LIMITS.warnPercent, HEALTH_LIMITS.warnBytes);
      if (d.freeBytes < level) out.push({ kind: "disk-low", text: `The server's data disk is running low: ${gb(d.freeBytes)} free of ${gb(d.totalBytes)} (${d.freePercent.toFixed(0)}%).` });
      // A margin above the level, so free space hovering on it isn't counted as fixed.
      else if (d.freeBytes >= level * 1.1) out.push({ kind: "disk-low", text: null });
    }
    if (bytes !== null && weekAgo !== null && weekAgo > 0) {
      const rise = bytes / weekAgo - 1;
      if (rise > HEALTH_LIMITS.growthWarn) out.push({ kind: "database-growth", text: `The database grew ${Math.round(rise * 100)}% in 7 days, from ${gb(weekAgo)} to ${gb(bytes)}.` });
      else if (rise <= HEALTH_LIMITS.growthWarn * clear) out.push({ kind: "database-growth", text: null });
    }
    // BOS-4053: alert when all database backup folders together pass the size limit in use or grow over 20% in 7 days, naming the
    // three folder sizes. Growth counts only over half the limit (half the default when it is off): a new install fills its
    // first two weeks of copies, and a small total that doubles is not a disk problem.
    if (bk !== null) {
      const limit = backupsLimit(bk);
      const before = backupsWeekAgo ?? 0;
      const rise = before > 0 ? bk.totalBytes / before - 1 : 0;
      const overAt = (at: number) => limit !== null && bk.totalBytes > limit * at;
      const grewAt = (at: number) => bk.totalBytes > ((limit ?? HEALTH_LIMITS.backupsMaxBytes) / 2) * at && rise > HEALTH_LIMITS.backupsGrowthWarn * at;
      const over = overAt(1);
      const grew = grewAt(1);
      if (over || grew) {
        const folders = `update backups ${gb(bk.bossman.bytes)} (${bk.bossman.files}), rebuild backups ${gb(bk.rebuild.bytes)} (${bk.rebuild.files}), daily backups ${gb(bk.daily.bytes)} (${bk.daily.files})`;
        const pct = Math.round(rise * 100);
        const text = !grew
          ? `Database backups use ${gb(bk.totalBytes)}, over the ${gb(limit as number)} limit (${folders}).`
          : over
            ? `Database backups use ${gb(bk.totalBytes)}, over the ${gb(limit as number)} limit and up ${pct}% in 7 days from ${gb(before)} (${folders}).`
            : `Database backups grew ${pct}% in 7 days, from ${gb(before)} to ${gb(bk.totalBytes)} (${folders}).`;
        out.push({ kind: "backups", text });
      } else if (!overAt(clear) && !grewAt(clear)) out.push({ kind: "backups", text: null });
    }
    return out;
  }

  return {
    /** The page's figures, read now. */
    async read(): Promise<DataHealth> {
      const d = disk();
      const bytes = await dbBytes();
      const tables = await biggestTables();
      const { dayAgo, weekAgo, history, diskHistory, diskWeekAgoUsed, docker, workspaces, breakdown, bkReport, backupsWeekAgo, weekAgoTables } = await recordAndRead(bytes, d, tables);
      const trend = diskTrend(d, diskWeekAgoUsed);
      const isImageInstall = deps.imageInstall?.() ?? false;
      let memory: MemoryByPart | null = null;
      let memoryStaleSince: string | null = null;
      if (deps.containersStatus) {
        const st = await deps.containersStatus().catch(() => null);
        if (st?.stale && st.readAt) {
          memoryStaleSince = st.readAt;
        } else if (st) {
          memory = memoryByPart(st.readings, isImageInstall, st.readAt);
        }
      } else if (deps.containers) {
        memory = memoryByPart(await deps.containers().catch(() => null), isImageInstall);
      }
      return {
        diskHistory,
        diskTrend: trend ? { perDayBytes: Math.round(trend.perDayBytes), growthPercent7d: Math.round(trend.growthOfDisk7d * 1000) / 10, daysToFull: trend.daysToFull === null ? null : Math.floor(trend.daysToFull) } : null,
        disk: d,
        database: { bytes, dayAgoBytes: dayAgo, weekAgoBytes: weekAgo, growthPercent7d: bytes !== null && weekAgo ? Math.round((bytes / weekAgo - 1) * 100) : null },
        history,
        docker,
        workspaces,
        breakdown,
        biggestTables: tables.slice(0, 5).map((t) => ({ ...t, weekAgoBytes: typeof weekAgoTables?.[t.name] === "number" ? Number(weekAgoTables[t.name]) : null })),
        memory,
        memoryMissing: memory ? null : isImageInstall ? "image-install" : "host-report",
        memoryStaleSince,
        scratch: await overCeilingScratch(),
        backups: bkReport ? { ...bkReport, weekAgoBytes: backupsWeekAgo, ceilingBytes: backupsLimit(bkReport) } : null,
        limits: { ...limitCounts(now().getTime()), since: "last 24 hours (since the server started if less)" },
        githubWrites: await readGithubWriteHealth(db, { limiter: deps.githubWrites, atMs: now().getTime() }).catch(() =>
          deps.githubWrites
            ? deps.githubWrites.stats24h(now().getTime())
            : { windowHours: 24 as const, since: "last 24 hours" as const, defaultCap: DEFAULT_GITHUB_WRITES_PER_HOUR, total: 0, queued: 0, nextSlotAt: null, byToken: [] },
        ),
        slowQueries: await slowQueries(),
        githubRateLimits: await githubRateLimits().catch(() => []),
        warnings: warningsFor(d, bytes, weekAgo, diskWeekAgoUsed, docker, workspaces, breakdown, bkReport, backupsWeekAgo),
        // BOS-3623: what the owner came to see on this page: how long each screen takes over the last day.
        screenSpeed: deps.screenSpeed ? deps.screenSpeed() : null,
      };
    },

    /** BOS-4721: the disk card's last stored figures, read-only, from the same reports the card reads (no new measuring, no second sum). */
    diskCard,

    /** Hourly: record the reading and raise one notice per company and kind of warning. Returns the number raised. */
    async checkWarnings(): Promise<number> {
      const d = disk();
      const bytes = await dbBytes();
      const { weekAgo, diskWeekAgoUsed, docker, workspaces, breakdown, bkReport, backupsWeekAgo } = await recordAndRead(bytes, d, await biggestTables());
      const checks = healthChecks(d, bytes, weekAgo, diskWeekAgoUsed, docker, workspaces, breakdown, bkReport, backupsWeekAgo);
      let raised = 0;
      for (const c of await db.select({ id: companies.id }).from(companies)) {
        for (const check of checks) {
          const key = `serverhealth:${c.id}:${check.kind}`;
          if (!check.text) {
            await closeClearedCard(db, key, "the latest reading is back to normal", { now });
            continue;
          }
          await releaseAnsweredKey(db, key, REPEAT_AFTER_MS, now());
          const rows = await db
            .insert(decisions)
            .values({
              companyId: c.id,
              kind: "question",
              tier: "owner",
              question: `${check.text} See Settings → Updates → Server health. Free space on the server's disk (old Docker images, logs, backups) or move the data folder to a bigger disk; nothing is stopped by this warning.`,
              options: ["Got it"],
              recommendedOption: "Got it",
              dedupeKey: key,
              context: { type: "question" },
            })
            .onConflictDoNothing()
            .returning({ id: decisions.id });
          raised += rows.length;
        }
      }
      return raised;
    },
  };
}
