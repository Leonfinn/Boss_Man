// BOS-4126: tells the owner when a container their compose file made has no log limit (installs from before BOS-4100 have none).
// Reads only (GET /containers/json and GET /containers/{id}/json), with no change to ALLOWED_CALLS and no write to any container,
// database volume or backup.
import type { ContainerInfo, Docker } from "./docker.js";

/** What the command in the notice applies: 3 files of 10 MB, unless the owner chose other values in images.env. */
export const LOG_CAP_CEILING_MB = 30;
export const COMPOSE_LOG_CAP_SERVICES = ["db", "backup", "proxy", "setup"] as const;

export type ComposeLogCapService = (typeof COMPOSE_LOG_CAP_SERVICES)[number];

export type ComposeLogCaps = {
  /** Compose-owned services of this install whose container has no log limit. */
  uncapped: ComposeLogCapService[];
  /** The log limit per container the current compose file sets by default (30 MB). */
  ceilingMb: number;
  /** ISO timestamp when this inspection ran. */
  checkedAt: string;
};

/** Docker's own size words: "10m", "512k", "10485760". */
const SIZE_RE = /^([0-9]+(?:\.[0-9]+)?)(?:[kmg]i?b?|b)?$/i;

/**
 * True when Docker stops this container's log from growing for ever. Any limit will do: BOSSMAN_LOG_MAX_SIZE and BOSSMAN_LOG_MAX_FILE are
 * ours to raise, so 5 files of 50 MB is the owner's choice and not a fault. Only `json-file` (Docker's default) keeps every line unless told
 * otherwise: `local` has a limit of its own, `none` keeps nothing, and the other drivers send the log elsewhere.
 */
export function hasLogLimit(logConfig: { Type?: string; Config?: Record<string, string> | null } | null | undefined): boolean {
  const driver = logConfig?.Type?.trim().toLowerCase();
  if (driver && driver !== "json-file") return true;
  const maxSize = SIZE_RE.exec(logConfig?.Config?.["max-size"]?.trim() ?? "");
  return maxSize !== null && Number(maxSize[1]) > 0;
}

/**
 * Lists the compose-owned services without a log limit. Throws when Docker can't be read: "could not look" must never pass for "all fine",
 * or the notice would vanish and the owner be told again once Docker answers (see createLogCapsCache).
 */
export async function inspectComposeLogCaps(
  docker: Pick<Docker, "listByLabel" | "inspectOurs">,
  dbContainer: string,
  nowIso: string = new Date().toISOString(),
): Promise<ComposeLogCaps> {
  const found = new Map<string, ContainerInfo>();
  for (const c of await docker.listByLabel("com.docker.compose.service")) {
    const svc = c.Config?.Labels?.["com.docker.compose.service"];
    if (svc) found.set(svc, c);
  }
  if (!found.has("db")) {
    const db = await docker.inspectOurs(dbContainer);
    if (db) found.set("db", db);
  }
  const lacks = (svc: ComposeLogCapService) => found.has(svc) && !hasLogLimit(found.get(svc)!.HostConfig?.LogConfig);
  const uncapped = new Set<ComposeLogCapService>((["db", "proxy", "backup"] as const).filter(lacks));
  // Compose files from before the log limit gave `backup` no install label, so its container is not ours to inspect. It came from the same
  // file as db and proxy: when one of those has no limit, backup has none either, and the same command fixes all three.
  if (uncapped.size > 0 && !found.has("backup")) uncapped.add("backup");
  // `setup` runs once and stops, so its log does not grow, and the command does not re-create it: named beside the others, never alone,
  // or the notice could not be cleared.
  if (uncapped.size > 0 && lacks("setup")) uncapped.add("setup");
  return { uncapped: COMPOSE_LOG_CAP_SERVICES.filter((svc) => uncapped.has(svc)), ceilingMb: LOG_CAP_CEILING_MB, checkedAt: nowIso };
}

/** Keeps the last list read. A read that fails changes nothing: no answer from Docker is not an answer about the limits. */
export function createLogCapsCache(read: () => Promise<ComposeLogCaps>, log: (msg: string) => void) {
  let last: ComposeLogCaps | null = null;
  return {
    get: () => last,
    async refresh(): Promise<void> {
      try {
        last = await read();
      } catch (e) {
        log(`could not read the containers' log limits (kept the last reading): ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      }
    },
  };
}
