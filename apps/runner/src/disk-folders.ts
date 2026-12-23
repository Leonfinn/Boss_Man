// BOS-3455: how big the folders this runner keeps on the host's disk are, and which of them Docker already counts.
// The runner's workspaces, its run history (Claude and OpenCode) and its own working data are host folders mounted into
// the container. `docker system df` only counts Docker's own volumes, so on a host that mounts them as plain folders
// (the usual install) their size is on the disk but in none of Docker's figures: the Server health card's "used" figure
// was far bigger than its listed parts for that reason. This reports each one whole, so the card can list them and show
// what is left over as "Other".
//
// BOS-3475: each folder also reports what is inside it, as its biggest parts by name, so the card can say what the 75 GB or
// the 87 GB is made of. The measuring walk finds that on the way (each top-level entry is walked on its own), so it costs nothing extra.
import { readFileSync, realpathSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import type { FolderCeilingKey } from "@boss-man/shared";

/** The folders this runner reports: one list with the server's ceilings (packages/shared/src/folder-ceilings.ts), so a new folder needs an entry there (BOS-3548). */
export type FolderKey = FolderCeilingKey;
/** One part of a folder: a name an owner can read (a file or folder name, or a short description) and its size. */
export type InsidePart = { name: string; bytes: number };
export type FolderReport = { key: FolderKey; bytes: number; inDockerVolume: boolean; /** BOS-3603: the folder in this list that holds this one, so its bytes are inside that one's figure. */ insideKey?: FolderKey; inside?: InsidePart[] };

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

/** How many named parts a folder reports; the rest are added up as one "N smaller" part so the parts still add up to the folder. */
export const INSIDE_MAX = 8;
const NAME_MAX = 60;

/** A file or folder name made safe to show: only plain characters, cut short. */
const plainName = (n: string) => n.replace(/[^\w .@+()-]/g, "?").slice(0, NAME_MAX);

/** The biggest parts first, at most INSIDE_MAX, with the rest as one line; parts of 0 bytes are dropped. */
export function topParts(parts: InsidePart[]): InsidePart[] {
  const sorted = parts.filter((p) => p.bytes > 0).sort((a, b) => b.bytes - a.bytes);
  if (sorted.length <= INSIDE_MAX) return sorted;
  const rest = sorted.slice(INSIDE_MAX - 1);
  return [...sorted.slice(0, INSIDE_MAX - 1), { name: `${rest.length} smaller`, bytes: rest.reduce((a, p) => a + p.bytes, 0) }];
}

export type StatSize = (st: { blocks?: number; size: number; isDirectory(): boolean }) => number;

/** Allocated bytes on disk where the filesystem reports blocks, so sparse files aren't overcounted and compressed files match `df`. */
export const allocated: StatSize = (st) => (typeof st.blocks === "number" ? st.blocks * 512 : st.size);

/**
 * `diskUsage` with each hard-linked file counted once. pnpm fills every ticket checkout's node_modules with hard links to one
 * shared store, so a plain sum counts the same bytes once per checkout: on the 253 GB disk the card's parts came to 325 GB.
 * The links share one inode, so the first walk to reach it counts it and the rest count 0. The memory is one short key per
 * hard-linked file, per call of this function (so per measured folder), and it goes when that folder's measurement ends.
 */
export function uniqueDiskUsage(entryBytes: StatSize = allocated): (target: string) => Promise<number> {
  const seen = new Set<string>();
  const walk = async (p: string): Promise<number> => {
    const st = await lstat(p).catch(() => null);
    if (!st) return 0;
    let total = entryBytes(st);
    if (!st.isDirectory()) {
      if (st.nlink > 1) {
        const key = `${st.dev}:${st.ino}`;
        if (seen.has(key)) return 0;
        seen.add(key);
      }
      return total;
    }
    const names = await readdir(p).catch(() => [] as string[]);
    for (const n of names) total += await walk(path.join(p, n));
    return total;
  };
  return walk;
}

/**
 * The whole size of a folder and its biggest parts. Walks each top-level entry on its own (the figure of `diskUsage`, with each hard-linked file counted once: allocated
 * blocks, links not followed). In the runner's working data the agents' homes are split in two, because that is the question
 * the owner has: how much of them is OpenCode's session databases (BOS-616 prunes those) and how much is everything else.
 */
export async function measureFolder(
  key: FolderKey,
  dir: string,
  usage?: (d: string) => Promise<number>,
  entryBytes: StatSize = allocated,
): Promise<{ bytes: number; inside: InsidePart[] }> {
  const walk = usage ?? uniqueDiskUsage(entryBytes);
  const st = await lstat(dir);
  let bytes = entryBytes(st);
  const parts: InsidePart[] = [];
  if (!st.isDirectory()) return { bytes, inside: [] };
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const n of names) {
    if (key === "runnerData" && n === "agents") {
      const split = await splitAgentHomes(path.join(dir, n), walk, entryBytes);
      if (split) {
        parts.push(...split.parts);
        bytes += split.bytes;
        continue;
      }
    }
    const size = await walk(path.join(dir, n));
    bytes += size;
    parts.push({ name: plainName(n), bytes: size });
  }
  return { bytes, inside: topParts(parts) };
}

/** Where a path inside an agent's home is counted (relative to the home, "/"-joined). Anything not named here is "the rest". */
type HomeBucket = "opencode" | "claude" | "caches" | "rest";
const HOME_BUCKETS: Record<string, HomeBucket> = {
  ".local/share/opencode": "opencode", // OpenCode's session database (opencode-prune.ts)
  ".claude": "claude", // Claude's run transcripts (agent-history.ts) and settings
  ".npm": "caches", // npm's download cache
  ".cache": "caches", // pnpm, Claude's own and the browsers' caches
};
/** Folders on the way down to a named one: their own entry is "the rest", their children are looked at one by one. */
const HOME_WAYPOINTS = new Set([".local", ".local/share"]);

/**
 * Each agent's home is `agents/<id>`. BOS-3475 round 2: the homes are split four ways (OpenCode's databases, Claude's run history,
 * download caches, the rest), because the review found ~38 GiB of the homes was not OpenCode and nobody had said what it was. One
 * walk per home with one shared `seen` set, so a hard-linked file is counted once and in exactly one part, and the parts add up to
 * the folder. Links are never followed: a folder is only walked into when lstat says it is a real folder. Null when there are no homes.
 */
async function splitAgentHomes(agentsDir: string, usage: (d: string) => Promise<number>, entryBytes: StatSize): Promise<{ parts: InsidePart[]; bytes: number } | null> {
  const homes = await readdir(agentsDir).catch(() => [] as string[]);
  if (!homes.length) return null;
  const sums: Record<HomeBucket, number> = { opencode: 0, claude: 0, caches: 0, rest: entryBytes(await lstat(agentsDir)) };
  let databases = 0;
  const walkInto = async (abs: string, rel: string): Promise<void> => {
    const st = await lstat(abs).catch(() => null);
    if (!st) return;
    sums.rest += entryBytes(st);
    if (!st.isDirectory()) return;
    for (const n of await readdir(abs).catch(() => [] as string[])) {
      const childRel = rel ? `${rel}/${n}` : n;
      const childAbs = path.join(abs, n);
      const bucket = HOME_BUCKETS[childRel];
      if (bucket) {
        const size = await usage(childAbs);
        sums[bucket] += size;
        if (bucket === "opencode" && size > 0) databases++;
      } else if (HOME_WAYPOINTS.has(childRel)) await walkInto(childAbs, childRel);
      else sums.rest += await usage(childAbs);
    }
  };
  for (const h of homes) await walkInto(path.join(agentsDir, h), "");
  const n = homes.length;
  const homesWord = `${n} agent home${n === 1 ? "" : "s"}`;
  return {
    bytes: sums.opencode + sums.claude + sums.caches + sums.rest,
    parts: [
      { name: `OpenCode history inside ${databases} agent home${databases === 1 ? "" : "s"}`, bytes: sums.opencode },
      { name: `Claude run history inside ${homesWord}`, bytes: sums.claude },
      { name: `download caches inside ${homesWord}`, bytes: sums.caches },
      { name: `the rest of ${homesWord}`, bytes: sums.rest },
    ],
  };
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
export function folderMeter(deps: { paths: { key: FolderKey; dir: string }[]; usage?: (dir: string) => Promise<number>; measure?: (key: FolderKey, dir: string) => Promise<{ bytes: number; inside: InsidePart[] }>; mountinfo?: () => string; now?: () => number; realpath?: (dir: string) => string }) {
  // With only `usage` given (tests) a folder is one number; with neither, the real walk that also names the parts.
  const measure = deps.measure ?? (deps.usage ? async (_key: FolderKey, dir: string) => ({ bytes: await deps.usage!(dir), inside: [] as InsidePart[] }) : (key: FolderKey, dir: string) => measureFolder(key, dir));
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
            const m = await measure(p.key, p.dir);
            const holder = nested.get(p.key);
            folders.push({ key: p.key, bytes: m.bytes, inDockerVolume: inDockerVolume(p.dir, info), ...(holder ? { insideKey: holder } : {}), ...(m.inside.length ? { inside: m.inside } : {}) });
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
