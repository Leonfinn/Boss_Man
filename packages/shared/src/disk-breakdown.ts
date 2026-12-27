// BOS-3455: where the data disk's used space goes, as parts that add up. The Server health card used to list only what
// Docker and the database report, so on a host that keeps the runner's folders outside Docker volumes (253 GB used, about
// 50 GB listed) most of the disk was shown nowhere. This adds every part Boss Man can measure and lets the shared
// `breakdown()` close the list with "Not itemised" (used minus the parts counted), so it always reconciles with the figure above it.
// BOS-3472: moved here from apps/server/src/services/disk-breakdown.ts (which re-exports it) so the TOTALS_CARDS register
// and its one test can run this builder beside every other totals card's. Pure: the server reads the figures and passes them in.
import { breakdown, type Breakdown, type BreakdownPart } from "./breakdown.js";
import { ceilingFor, type FolderCeilingKey } from "./folder-ceilings.js";
import type { OpencodeDatabaseReport } from "./protocol.js";

export type FolderKey = FolderCeilingKey;
/**
 * BOS-3475: a part of a folder: a name an owner can read (a file or folder name, or a fixed description) and its size. Parts of two
 * runners add up by name, so a name never holds a figure of one runner (a count of agent homes, say): it would then never match.
 */
export type InsidePart = { name: string; bytes: number };
/** How many parts a folder lists, the last of them being everything smaller. */
export const INSIDE_MAX = 8;
/** The name of the part that holds everything too small to list. */
export const SMALLER_PARTS = "smaller parts";

/**
 * The biggest parts first, at most INSIDE_MAX, with the rest added up as one last line, so the parts always come to the same total as
 * what was passed in. The runner cuts its own list with this and the server cuts the merged list of all runners with it again: a
 * "smaller parts" line already in the list goes into the new one. Parts of 0 bytes are dropped.
 */
export function topParts(parts: readonly InsidePart[]): InsidePart[] {
  const named = parts.filter((p) => p.bytes > 0 && p.name !== SMALLER_PARTS).sort((a, b) => b.bytes - a.bytes);
  const alreadySmaller = parts.reduce((a, p) => a + (p.name === SMALLER_PARTS ? p.bytes : 0), 0);
  if (alreadySmaller === 0 && named.length <= INSIDE_MAX) return named;
  const smaller = named.slice(INSIDE_MAX - 1).reduce((a, p) => a + p.bytes, alreadySmaller);
  return [...named.slice(0, INSIDE_MAX - 1), { name: SMALLER_PARTS, bytes: smaller }];
}
/** BOS-3475: summary of a runner's OpenCode databases as of its last clean-up pass (derived from BOS-4049's per-database report). */
export type OpencodeDatabases = { databases: number; bytes: number; freeBytes: number; notIncremental: number; sessions: number; oldestDays: number | null; largestBytes: number };
// BOS-3603: `insideKey` is the folder whose figure already holds this one (the runner judges it by path), so the card can say "of which".
// BOS-4721: `foldersReadAt` is when the folder sizes were read; absent on a row saved before it was kept, and a report without folders does not move it.
export type RunnerFolders = { totalBytes: number | null; folders: { key: FolderKey; bytes: number; inDockerVolume: boolean; insideKey?: FolderKey; inside?: InsidePart[] }[]; opencodeDatabases?: OpencodeDatabases; foldersReadAt?: string };
/** `runners`: how many runners' folders are added up in `bytes`, when more than one (each keeps to the folder's ceiling on its own). */
export type Folder = { key: FolderKey; bytes: number; inDockerVolume: boolean; insideKey?: FolderKey; inside?: InsidePart[]; runners?: number };
/** The Docker figures the card adds (the server's DockerCategory carries more, such as reclaimableBytes; only these are read). */
export type DiskDockerPart = { key: "images" | "buildCache" | "volumes" | "containers"; sizeBytes: number; reclaimableBytes?: number; weekAgoBytes: number | null };

const DOCKER_LABEL: Record<DiskDockerPart["key"], string> = { images: "Docker images", buildCache: "Rebuild leftovers", volumes: "Docker volumes", containers: "Docker containers" };
// The OpenCode line says what it is and what it is not: a fenced agent's own OpenCode database lives in its home folder, which is
// counted once, under Runner working data (BOS-3475: the owner asked whether the two double count; they don't).
const FOLDER_LABEL: Record<FolderKey, { label: string; note: string }> = {
  workspaces: { label: "Runner workspaces", note: "ticket checkouts, shared repositories, kept scratch folders and the package cache" },
  runnerData: { label: "Runner working data", note: "each agent's home folder (including the OpenCode database of an agent that has its own) and the OpenCode clean-up backups" },
  claude: { label: "Claude run history", note: "transcripts of Claude runs" },
  opencode: { label: "OpenCode run history", note: "the runner's own OpenCode folder (its database, snapshots and logs); agents' own databases are in Runner working data, not counted here too" },
};
const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;

/** "Inside: a 12.3 GB, b 4.5 GB" for a folder's reported parts, or "" when it reported none. */
function insideNote(inside: InsidePart[] | undefined): string {
  return inside?.length ? `. Inside: ${inside.map((p) => `${p.name} ${gb(p.bytes)}`).join(", ")}` : "";
}

/** BOS-3475 + BOS-4049: roll per-database OpenCode reports from a runner into one summary for the disk card. */
export function summariseOpencodeDatabases(dbs: readonly OpencodeDatabaseReport[]): OpencodeDatabases {
  const ages = dbs.flatMap((d) => (d.oldestSessionAgeMs === null ? [] : [Math.max(0, Math.floor(d.oldestSessionAgeMs / 86_400_000))]));
  return {
    databases: dbs.length,
    bytes: dbs.reduce((a, d) => a + d.bytes, 0),
    freeBytes: dbs.reduce((a, d) => a + (d.freeBytes ?? 0), 0),
    // Only count databases explicitly reported as non-incremental; older runners that omit the field aren't flagged.
    notIncremental: dbs.filter((d) => d.incremental === false).length,
    sessions: dbs.reduce((a, d) => a + d.sessions, 0),
    oldestDays: ages.length ? Math.max(...ages) : null,
    largestBytes: dbs.reduce((a, d) => Math.max(a, d.bytes), 0),
  };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * One sentence about the agents' own OpenCode databases, for the line that holds them (the runners' working data). The summary
 * passed in counts only agents' databases (the server leaves out the runner's own, which is in the OpenCode run history folder).
 */
export function opencodeDatabasesNote(o: OpencodeDatabases | undefined): string {
  if (!o || o.databases === 0) return "";
  const one = o.databases === 1;
  const parts = [
    `${one ? "1 agent's own OpenCode database takes" : `${o.databases} agents' own OpenCode databases take`} ${gb(o.bytes)}${one ? "" : ` (largest ${gb(o.largestBytes)})`}, ${gb(o.freeBytes)} of that space not yet given back`,
  ];
  if (o.notIncremental > 0) parts.push(`${o.notIncremental} not yet set up to shrink, so deleting old sessions does not make ${o.notIncremental === 1 ? "it" : "them"} smaller`);
  parts.push(`${plural(o.sessions, "session", "sessions")}${o.oldestDays === null ? "" : `, the oldest ${plural(o.oldestDays, "day", "days")} old`}`);
  return `. ${parts.join("; ")}`;
}

/** The card's name for a runner folder key, or the key itself for one this build does not know. */
export const folderLabel = (key: string): string => (FOLDER_LABEL as Record<string, { label: string } | undefined>)[key]?.label ?? key;
const FOLDER_ORDER: FolderKey[] = ["workspaces", "runnerData", "opencode", "claude"];
/** A runner counts for this disk when the disk it reports is within this share of the server's data disk's size. */
const SAME_DISK_TOLERANCE = 0.02;

/**
 * The runner folders that are on this server's data disk, added up per folder (two runners on this host add together), and the
 * size of the folders of runners on a different disk, which are not part of this disk's used space and are listed apart.
 */
export function foldersOnThisDisk(runnerReports: RunnerFolders[], dataDiskTotal: number): { here: Folder[]; elsewhereBytes: number; opencode?: OpencodeDatabases; foldersReadAt: string | null } {
  // not state: a local of this one call, built from the reports passed in and dropped when it returns.
  const sum = new Map<FolderKey, { bytes: number; inDockerVolume: boolean; insideKey?: FolderKey | null; inside: Map<string, number>; runners: number }>();
  let elsewhereBytes = 0;
  let opencode: OpencodeDatabases | undefined;
  let oldestReadAtMs: number | null = null;
  let countedOnDisk = 0;
  let missingReadTime = false;
  for (const r of runnerReports) {
    const same = r.totalBytes !== null && dataDiskTotal > 0 && Math.abs(r.totalBytes - dataDiskTotal) / dataDiskTotal <= SAME_DISK_TOLERANCE;
    if (!same) {
      // A runner that sent no disk size is not known to be on this disk either, so it is apart too.
      elsewhereBytes += r.folders.reduce((a, f) => a + f.bytes, 0);
      continue;
    }
    countedOnDisk++;
    // BOS-4721: the sum's read time is the oldest folder report counted here; if any counted row lacks its own time (saved before
    // it was kept), the combined figure's time is unknown rather than the newer row's.
    const readAtMs = r.foldersReadAt ? Date.parse(r.foldersReadAt) : NaN;
    if (Number.isFinite(readAtMs)) oldestReadAtMs = oldestReadAtMs === null ? readAtMs : Math.min(oldestReadAtMs, readAtMs);
    else missingReadTime = true;
    for (const f of r.folders) {
      const cur = sum.get(f.key);
      // Two runners' parts with the same name add up (the names are folder names and fixed descriptions, never one runner's ids or counts).
      const inside = cur?.inside ?? new Map<string, number>();
      for (const p of f.inside ?? []) inside.set(p.name, (inside.get(p.name) ?? 0) + p.bytes);
      // A key is a Docker volume only when every runner's copy is: one host folder among them is outside Docker's figures.
      // BOS-3603: likewise inside another folder only when every runner's copy is inside the same one; a runner that says nothing
      // (an older one, or one where it is a folder of its own) keeps the whole figure as a line of its own, so the lines never undercount.
      const insideKey = cur ? (cur.insideKey === (f.insideKey ?? null) ? cur.insideKey : null) : (f.insideKey ?? null);
      sum.set(f.key, { bytes: (cur?.bytes ?? 0) + f.bytes, inDockerVolume: (cur?.inDockerVolume ?? true) && f.inDockerVolume, insideKey, inside, runners: (cur?.runners ?? 0) + 1 });
    }
    const o = r.opencodeDatabases;
    if (o) {
      opencode = opencode
        ? {
            databases: opencode.databases + o.databases,
            bytes: opencode.bytes + o.bytes,
            freeBytes: opencode.freeBytes + o.freeBytes,
            notIncremental: opencode.notIncremental + o.notIncremental,
            sessions: opencode.sessions + o.sessions,
            oldestDays: opencode.oldestDays === null ? o.oldestDays : o.oldestDays === null ? opencode.oldestDays : Math.max(opencode.oldestDays, o.oldestDays),
            largestBytes: Math.max(opencode.largestBytes, o.largestBytes),
          }
        : o;
    }
  }
  const here = FOLDER_ORDER.flatMap((key) => {
    const s = sum.get(key);
    if (!s) return [];
    const inside = topParts([...s.inside].map(([name, bytes]) => ({ name, bytes })));
    return [{ key, bytes: s.bytes, inDockerVolume: s.inDockerVolume, ...(s.insideKey ? { insideKey: s.insideKey } : {}), ...(inside.length ? { inside } : {}), ...(s.runners > 1 ? { runners: s.runners } : {}) }];
  });
  return {
    here,
    elsewhereBytes,
    ...(opencode ? { opencode } : {}),
    foldersReadAt: countedOnDisk > 0 && !missingReadTime && oldestReadAtMs !== null ? new Date(oldestReadAtMs).toISOString() : null,
  };
}

export type DiskBreakdown = Breakdown;

export type DiskBreakdownInput = {
  usedBytes: number;
  docker: DiskDockerPart[];
  folders: Folder[];
  /** Runner folders on another disk: shown apart, never added. */
  elsewhereBytes: number;
  /** Space the filesystem keeps back for root (bfree − bavail): not used by any file, but the card's used figure (total − available) counts it. 0 where there is none (ZFS). */
  reservedBytes: number;
  /** The daily database backups' total size, from the backup service's last status row (null: none recorded). */
  backupsBytes: number | null;
  /** BOS-4053: all database backups on the host (update, rebuild and daily), from the host report (null: not reported). */
  allBackupsBytes?: number | null;
  /** BOS-4053: the byte ceiling for all database backups combined. */
  backupsCeilingBytes?: number | null;
  databaseBytes: number | null;
  /** Each non-Docker part's size 7 days ago, by part key (null: no week-old reading). */
  weekAgoParts: Record<string, number> | null;
  /** BOS-3475: all runners' OpenCode databases added up, said on the Runner working data line (where fenced agents' databases are). */
  opencode?: OpencodeDatabases;
};

export function diskBreakdown(input: DiskBreakdownInput): DiskBreakdown {
  const parts: BreakdownPart[] = [];
  const apart: BreakdownPart[] = [];
  for (const c of input.docker) {
    parts.push({
      key: c.key,
      label: DOCKER_LABEL[c.key],
      value: c.sizeBytes,
      weekAgo: c.weekAgoBytes,
      note: c.key === "buildCache" ? "pieces Docker keeps to speed up building a server update; safe to clear" : null,
    });
  }
  // BOS-3603: a folder that sits inside another host folder the card adds is marked, so the card shows it as "of which" and does not add it twice.
  const addedFolders = new Set(input.folders.filter((f) => !f.inDockerVolume).map((f) => f.key));
  for (const f of input.folders) {
    const meta = FOLDER_LABEL[f.key];
    const holder = !f.inDockerVolume && f.insideKey && f.insideKey !== f.key && addedFolders.has(f.insideKey) ? f.insideKey : null;
    // A folder this host keeps in a Docker volume is already inside "Docker volumes" above: shown, not added a second time.
    // BOS-3548: each folder carries the ceiling its clean-up ships with (null: none set), shown beside its size and watched by the server.
    const detail = `${meta.note}${insideNote(f.inside)}${f.key === "runnerData" ? opencodeDatabasesNote(input.opencode) : ""}`;
    (f.inDockerVolume ? apart : parts).push({
      key: f.key,
      label: meta.label,
      value: f.bytes,
      weekAgo: input.weekAgoParts?.[f.key] ?? null,
      ceiling: ceilingFor(f.key, f.runners),
      ...(holder ? { insideKey: holder } : {}),
      ...(f.inside?.length ? { inside: f.inside } : {}),
      note: f.inDockerVolume
        ? `${detail}; this host keeps it in a Docker volume, so it is inside Docker volumes above`
        : holder
          ? `${detail}; already counted in ${folderLabel(holder)}`
          : detail,
    });
  }
  if (input.allBackupsBytes !== undefined && input.allBackupsBytes !== null) {
    parts.push({
      key: "backups",
      label: "Database backups",
      value: input.allBackupsBytes,
      weekAgo: input.weekAgoParts?.allBackups ?? null,
      ...(input.backupsCeilingBytes !== undefined ? { ceiling: input.backupsCeilingBytes } : {}),
      note: "all database backups on the host (update, rebuild and daily dumps)",
    });
  } else if (input.backupsBytes !== null) {
    parts.push({ key: "backups", label: "Daily database backups", value: input.backupsBytes, weekAgo: input.weekAgoParts?.backups ?? null, note: "the newest daily copies of the database that the backup service keeps" });
  }
  if (input.reservedBytes > 0) {
    parts.push({ key: "reserved", label: "Reserved by the filesystem", value: input.reservedBytes, note: "space the disk keeps back for the system administrator; no file uses it, but it is not available, so it counts as used here" });
  }
  if (input.databaseBytes !== null) {
    apart.push({ key: "database", label: "Database", value: input.databaseBytes, note: "the standard install keeps it in a Docker volume, so it is inside Docker volumes above" });
  }
  if (input.elsewhereBytes > 0) {
    apart.push({ key: "otherDisk", label: "Runner folders on another disk", value: input.elsewhereBytes, note: "a runner on a different disk than the server's data disk; not part of this disk's used space" });
  }
  return breakdown(input.usedBytes, parts, { apart });
}
