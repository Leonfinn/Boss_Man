// BOS-3455: where the data disk's used space goes, as parts that add up. The Server health card used to list only what
// Docker and the database report, so on a host that keeps the runner's folders outside Docker volumes (253 GB used, about
// 50 GB listed) most of the disk was shown nowhere. This adds every part Boss Man can measure and lets the shared
// `breakdown()` close the list with "Not itemised" (used minus the parts counted), so it always reconciles with the figure above it.
// BOS-3472: moved here from apps/server/src/services/disk-breakdown.ts (which re-exports it) so the TOTALS_CARDS register
// and its one test can run this builder beside every other totals card's. Pure: the server reads the figures and passes them in.
import { breakdown, type Breakdown, type BreakdownPart } from "./breakdown.js";
import { ceilingFor, type FolderCeilingKey } from "./folder-ceilings.js";

export type FolderKey = FolderCeilingKey;
// BOS-3603: `insideKey` is the folder whose figure already holds this one (the runner judges it by path), so the card can say "of which".
export type RunnerFolders = { totalBytes: number | null; folders: { key: FolderKey; bytes: number; inDockerVolume: boolean; insideKey?: FolderKey }[] };
export type Folder = { key: FolderKey; bytes: number; inDockerVolume: boolean; insideKey?: FolderKey };
/** The Docker figures the card adds (the server's DockerCategory carries more, such as reclaimableBytes; only these are read). */
export type DiskDockerPart = { key: "images" | "buildCache" | "volumes" | "containers"; sizeBytes: number; reclaimableBytes?: number; weekAgoBytes: number | null };

const DOCKER_LABEL: Record<DiskDockerPart["key"], string> = { images: "Docker images", buildCache: "Rebuild leftovers", volumes: "Docker volumes", containers: "Docker containers" };
const FOLDER_LABEL: Record<FolderKey, { label: string; note: string }> = {
  workspaces: { label: "Runner workspaces", note: "ticket checkouts, shared repositories, kept scratch folders and the package cache" },
  runnerData: { label: "Runner working data", note: "each agent's home folder and the OpenCode clean-up backups" },
  claude: { label: "Claude run history", note: "transcripts of Claude runs" },
  opencode: { label: "OpenCode run history", note: "OpenCode's session database" },
};
/** The card's name for a runner folder key, or the key itself for one this build does not know. */
export const folderLabel = (key: string): string => (FOLDER_LABEL as Record<string, { label: string } | undefined>)[key]?.label ?? key;
const FOLDER_ORDER: FolderKey[] = ["workspaces", "runnerData", "opencode", "claude"];
/** A runner counts for this disk when the disk it reports is within this share of the server's data disk's size. */
const SAME_DISK_TOLERANCE = 0.02;

/**
 * The runner folders that are on this server's data disk, added up per folder (two runners on this host add together), and the
 * size of the folders of runners on a different disk, which are not part of this disk's used space and are listed apart.
 */
export function foldersOnThisDisk(runnerReports: RunnerFolders[], dataDiskTotal: number): { here: Folder[]; elsewhereBytes: number } {
  // not state: a local of this one call, built from the reports passed in and dropped when it returns.
  const sum = new Map<FolderKey, { bytes: number; inDockerVolume: boolean; insideKey?: FolderKey | null }>();
  let elsewhereBytes = 0;
  for (const r of runnerReports) {
    const same = r.totalBytes !== null && dataDiskTotal > 0 && Math.abs(r.totalBytes - dataDiskTotal) / dataDiskTotal <= SAME_DISK_TOLERANCE;
    if (!same) {
      // A runner that sent no disk size is not known to be on this disk either, so it is apart too.
      elsewhereBytes += r.folders.reduce((a, f) => a + f.bytes, 0);
      continue;
    }
    for (const f of r.folders) {
      const cur = sum.get(f.key);
      // A key is a Docker volume only when every runner's copy is: one host folder among them is outside Docker's figures.
      // BOS-3603: likewise inside another folder only when every runner's copy is inside the same one; a runner that says nothing
      // (an older one, or one where it is a folder of its own) keeps the whole figure as a line of its own, so the lines never undercount.
      const inside = cur ? (cur.insideKey === (f.insideKey ?? null) ? cur.insideKey : null) : (f.insideKey ?? null);
      sum.set(f.key, { bytes: (cur?.bytes ?? 0) + f.bytes, inDockerVolume: (cur?.inDockerVolume ?? true) && f.inDockerVolume, insideKey: inside });
    }
  }
  return {
    here: FOLDER_ORDER.flatMap((key) => {
      const s = sum.get(key);
      return s ? [{ key, bytes: s.bytes, inDockerVolume: s.inDockerVolume, ...(s.insideKey ? { insideKey: s.insideKey } : {}) }] : [];
    }),
    elsewhereBytes,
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
    (f.inDockerVolume ? apart : parts).push({
      key: f.key,
      label: meta.label,
      value: f.bytes,
      weekAgo: input.weekAgoParts?.[f.key] ?? null,
      ceiling: ceilingFor(f.key),
      ...(holder ? { insideKey: holder } : {}),
      note: f.inDockerVolume ? `${meta.note}; this host keeps it in a Docker volume, so it is inside Docker volumes above` : holder ? `${meta.note}; already counted in ${folderLabel(holder)}` : meta.note,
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
