// BOS-3455: how big the folders this runner keeps on the host's disk are, and which of them Docker already counts.
// The runner's workspaces, its run history (Claude and OpenCode) and its own working data are host folders mounted into
// the container. `docker system df` only counts Docker's own volumes, so on a host that mounts them as plain folders
// (the usual install) their size is on the disk but in none of Docker's figures: the Server health card's "used" figure
// was far bigger than its listed parts for that reason. This reports each one whole, so the card can list them and show
// what is left over as "Other".
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type { FolderCeilingKey } from "@boss-man/shared";
import { diskUsage } from "./workspace.js";

/** The folders this runner reports: one list with the server's ceilings (packages/shared/src/folder-ceilings.ts), so a new folder needs an entry there (BOS-3548). */
export type FolderKey = FolderCeilingKey;
export type FolderReport = { key: FolderKey; bytes: number; inDockerVolume: boolean; /** BOS-3603: the folder in this list that holds this one, so its bytes are inside that one's figure. */ insideKey?: FolderKey };

function realOrResolved(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/**
 * BOS-3603: for each folder, the other listed folder that holds it on this host's disk (the nearest one, when several do), judged by
 * path alone. The agents' homes live under the runner's working data, so when HOME or XDG_DATA_HOME point there OpenCode's history is
 * measured twice: once on its own and once inside the working data's figure. The server needs to know, so the card can say "of which".
 * A folder that is not inside another is left out of the answer. Two entries on the same path: the earlier in the list holds the later.
 * Links are followed when the folder exists (a home reached through a link is still the same disk space); one that does not exist is judged by its written path.
 */
export function nestedFolders(paths: { key: FolderKey; dir: string }[], real: (dir: string) => string = realOrResolved): Map<FolderKey, FolderKey> {
  const norm = (d: string) => path.resolve(real(d));
  const inside = new Map<FolderKey, FolderKey>();
  paths.forEach((p, i) => {
    const mine = norm(p.dir);
    let best: { key: FolderKey; len: number } | null = null;
    paths.forEach((o, j) => {
      if (i === j || o.key === p.key) return;
      const theirs = norm(o.dir);
      const same = theirs === mine;
      const under = same ? j < i : mine.startsWith(theirs.endsWith(path.sep) ? theirs : theirs + path.sep);
      if (under && (!best || theirs.length > best.len)) best = { key: o.key, len: theirs.length };
    });
    if (best) inside.set(p.key, (best as { key: FolderKey }).key);
  });
  return inside;
}

/** Walking the folders is slow on a big disk (hundreds of thousands of files), and they change slowly: measure again only after this long. */
export const FOLDER_REFRESH_MS = 6 * 3_600_000;

/** The folders to measure, from the same settings the runner itself uses. Only ones that are named are returned. */
export function folderPaths(env: NodeJS.ProcessEnv, workspacesRoot: string, dataDir: string): { key: FolderKey; dir: string }[] {
  const home = env.HOME ?? "/home/node";
  return [
    { key: "workspaces", dir: workspacesRoot },
    { key: "runnerData", dir: dataDir },
    { key: "claude", dir: path.join(home, ".claude") },
    { key: "opencode", dir: path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "opencode") },
  ];
}

/** A Docker volume's folder on the host ends in `volumes/<name>/_data`, wherever the host keeps Docker's data. */
const DOCKER_VOLUME_ROOT = /\/volumes\/[^/]+\/_data(\/|$)/;

/**
 * Whether `dir` is mounted from a Docker volume, from the text of /proc/self/mountinfo. The mount that holds `dir`
 * (the longest mount point that is `dir` or above it) names its source folder on the host in its fourth field. False
 * when no mount line matches (the folder is then part of the container's own layer, or the host is not Linux).
 */
export function inDockerVolume(dir: string, mountinfo: string): boolean {
  let best: { point: string; root: string } | null = null;
  for (const line of mountinfo.split("\n")) {
    const f = line.split(" ");
    const root = f[3];
    const point = f[4];
    if (!root || !point) continue;
    const under = point === "/" || dir === point || dir.startsWith(point.endsWith("/") ? point : `${point}/`);
    if (under && (!best || point.length > best.point.length)) best = { point, root };
  }
  return best !== null && DOCKER_VOLUME_ROOT.test(best.root);
}

/** The cache and the walk, injectable so a test needs no real folders. */
export function folderMeter(deps: { paths: { key: FolderKey; dir: string }[]; usage?: (dir: string) => Promise<number>; mountinfo?: () => string; now?: () => number; realpath?: (dir: string) => string }) {
  const usage = deps.usage ?? diskUsage;
  const mountinfo = deps.mountinfo ?? (() => readFileSync("/proc/self/mountinfo", "utf8"));
  const now = deps.now ?? Date.now;
  let last: { at: number; folders: FolderReport[] } | null = null;
  let running: Promise<FolderReport[]> | null = null;
  return {
    /** The last measurement, taking a new one when it is old. A folder that can't be read is left out, never reported as 0. Never throws. */
    async read(): Promise<FolderReport[]> {
      if (last && now() - last.at < FOLDER_REFRESH_MS) return last.folders;
      running ??= (async () => {
        let info = "";
        try {
          info = mountinfo();
        } catch {
          // No /proc: every folder is then taken as a host folder, which is the safe side for the "Other" line (it can only be too small).
        }
        const folders: FolderReport[] = [];
        const nested = nestedFolders(deps.paths, deps.realpath);
        for (const p of deps.paths) {
          try {
            const holder = nested.get(p.key);
            folders.push({ key: p.key, bytes: await usage(p.dir), inDockerVolume: inDockerVolume(p.dir, info), ...(holder ? { insideKey: holder } : {}) });
          } catch {
            // left out
          }
        }
        last = { at: now(), folders };
        return folders;
      })().finally(() => {
        running = null;
      });
      return running;
    },
    /** What the last measurement found, without waiting: starts a new measurement in the background when it is old or none was made.
     * The hourly report uses this, so a slow walk never holds the report back; the first report after a start has none yet. */
    peek(): FolderReport[] | undefined {
      if (!last || now() - last.at >= FOLDER_REFRESH_MS) void this.read();
      return last?.folders;
    },
  };
}
