// BOS-3455: where the data disk's used space goes, as parts that add up. The Server health card used to list only what
// Docker and the database report, so on a host that keeps the runner's folders outside Docker volumes (253 GB used, about
// 50 GB listed) most of the disk was shown nowhere. This adds every part Boss Man can measure and one closing line, "Other",
// that is the used figure minus the parts counted, so the list always reconciles with the figure above it.
import type { DockerCategory } from "./data-health.js";

export type FolderKey = "workspaces" | "runnerData" | "claude" | "opencode";
export type RunnerFolders = { totalBytes: number | null; folders: { key: FolderKey; bytes: number; inDockerVolume: boolean }[] };

export type BreakdownRow = {
  key: string;
  label: string;
  bytes: number;
  /** The same part 7 days ago, when a week-old reading has it. */
  weekAgoBytes: number | null;
  /** False for a part shown for information that another row already holds (it is not added to the listed total). */
  counted: boolean;
  /** One plain line on what the part is, or why it is not added. */
  note: string | null;
};
export type DiskBreakdown = {
  usedBytes: number;
  rows: BreakdownRow[];
  /** The sum of the counted rows. */
  listedBytes: number;
  /** Used minus listed, never below 0: what Boss Man does not measure (the host's own files, other apps on the disk, update backups). */
  otherBytes: number;
  /** True when the listed parts came to more than the used figure (readings taken at different times): "Other" is then 0, not negative. */
  listedOverUsed: boolean;
};

const DOCKER_LABEL: Record<DockerCategory["key"], string> = { images: "Docker images", buildCache: "Rebuild leftovers", volumes: "Docker volumes", containers: "Docker containers" };
const FOLDER_LABEL: Record<FolderKey, { label: string; note: string }> = {
  workspaces: { label: "Runner workspaces", note: "ticket checkouts, shared repositories, kept scratch folders and the package cache" },
  runnerData: { label: "Runner working data", note: "each agent's home folder and the OpenCode clean-up backups" },
  claude: { label: "Claude run history", note: "transcripts of Claude runs" },
  opencode: { label: "OpenCode run history", note: "OpenCode's session database" },
};
const FOLDER_ORDER: FolderKey[] = ["workspaces", "runnerData", "opencode", "claude"];
/** A runner counts for this disk when the disk it reports is within this share of the server's data disk's size. */
const SAME_DISK_TOLERANCE = 0.02;

/**
 * The runner folders that are on this server's data disk, added up per folder. A runner on another machine reports another disk
 * size and is left out; two runners on this one add together (each company has its own folders).
 */
export function foldersOnThisDisk(runnerReports: RunnerFolders[], dataDiskTotal: number): { key: FolderKey; bytes: number; inDockerVolume: boolean }[] {
  const sum = new Map<FolderKey, { bytes: number; inDockerVolume: boolean }>();
  for (const r of runnerReports) {
    if (r.totalBytes === null || !(dataDiskTotal > 0) || Math.abs(r.totalBytes - dataDiskTotal) / dataDiskTotal > SAME_DISK_TOLERANCE) continue;
    for (const f of r.folders) {
      const cur = sum.get(f.key);
      // A key is a Docker volume only when every runner's copy is: one host folder among them is outside Docker's figures.
      sum.set(f.key, { bytes: (cur?.bytes ?? 0) + f.bytes, inDockerVolume: (cur?.inDockerVolume ?? true) && f.inDockerVolume });
    }
  }
  return FOLDER_ORDER.flatMap((key) => (sum.has(key) ? [{ key, ...sum.get(key)! }] : []));
}

export function diskBreakdown(input: {
  usedBytes: number;
  docker: DockerCategory[];
  folders: { key: FolderKey; bytes: number; inDockerVolume: boolean }[];
  /** The daily database backups' total size, from the backup service's last status row (null: none recorded). */
  backupsBytes: number | null;
  databaseBytes: number | null;
  /** Each non-Docker part's size 7 days ago, by row key (null: no week-old reading). */
  weekAgoParts: Record<string, number> | null;
}): DiskBreakdown {
  const rows: BreakdownRow[] = [];
  for (const c of input.docker) {
    rows.push({
      key: c.key,
      label: DOCKER_LABEL[c.key],
      bytes: c.sizeBytes,
      weekAgoBytes: c.weekAgoBytes,
      counted: true,
      note: c.key === "buildCache" ? "pieces Docker keeps to speed up building a server update; safe to clear" : null,
    });
  }
  for (const f of input.folders) {
    const meta = FOLDER_LABEL[f.key];
    rows.push({
      key: f.key,
      label: meta.label,
      bytes: f.bytes,
      weekAgoBytes: input.weekAgoParts?.[f.key] ?? null,
      counted: !f.inDockerVolume,
      note: f.inDockerVolume ? `${meta.note}; this host keeps it in a Docker volume, so it is inside Docker volumes above` : meta.note,
    });
  }
  if (input.backupsBytes !== null) {
    rows.push({ key: "backups", label: "Daily database backups", bytes: input.backupsBytes, weekAgoBytes: input.weekAgoParts?.backups ?? null, counted: true, note: "the newest daily copies of the database the backup service keeps" });
  }
  if (input.databaseBytes !== null) {
    rows.push({
      key: "database",
      label: "Database",
      bytes: input.databaseBytes,
      weekAgoBytes: null,
      counted: false,
      note: "not added again: the standard install keeps it in a Docker volume, so it is inside Docker volumes above",
    });
  }
  const listedBytes = rows.reduce((a, r) => a + (r.counted ? r.bytes : 0), 0);
  return { usedBytes: input.usedBytes, rows, listedBytes, otherBytes: Math.max(0, input.usedBytes - listedBytes), listedOverUsed: listedBytes > input.usedBytes };
}
