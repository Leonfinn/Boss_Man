// BOS-4126: Read-only inspection of compose-owned containers' Docker log limits (30 MB ceiling).
// Uses only existing read-only Docker calls (GET /containers/json and GET /containers/{id}/json)
// with zero changes to ALLOWED_CALLS and zero writes to any container, database volume or backup.
import type { Docker } from "./docker.js";

export const LOG_CAP_CEILING_MB = 30;
export const LOG_CAP_CEILING_BYTES = LOG_CAP_CEILING_MB * 1024 * 1024;
export const COMPOSE_LOG_CAP_SERVICES = ["db", "backup", "proxy", "setup"] as const;

export type ComposeLogCapService = (typeof COMPOSE_LOG_CAP_SERVICES)[number];

export type ComposeLogCaps = {
  /** Compose-owned services of this install whose current container lacks a <= 30 MB log cap. */
  uncapped: ComposeLogCapService[];
  /** Per-container log ceiling enforced by Boss Man (30 MB). */
  ceilingMb: number;
  /** ISO timestamp when this inspection ran. */
  checkedAt: string;
};

const SIZE_RE = /^([0-9]+(?:\.[0-9]+)?)(b|k|kb|kib|m|mb|mib|g|gb|gib)?$/i;
const UNIT_MULTIPLIERS: Record<string, number> = {
  "": 1,
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 * 1024,
  mb: 1024 * 1024,
  mib: 1024 * 1024,
  g: 1024 * 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  gib: 1024 * 1024 * 1024,
};

/** Parses a Docker log-opt max-size string (e.g. "10m", "512k", "10485760") into bytes, or null if invalid. */
export function parseDockerSizeBytes(raw: string): number | null {
  const m = SIZE_RE.exec(raw.trim());
  if (!m) return null;
  const num = Number(m[1]);
  const mult = UNIT_MULTIPLIERS[(m[2] ?? "").toLowerCase()];
  if (!Number.isFinite(num) || num <= 0 || !mult) return null;
  const bytes = Math.round(num * mult);
  return Number.isFinite(bytes) && bytes > 0 ? bytes : null;
}

/**
 * Returns true when Docker's HostConfig.LogConfig caps a container's logs at or below maxBytes (default 30 MiB).
 * Accepts `none` or `json-file`/`local` with a valid positive `max-size` and `max-size * max-file <= maxBytes`.
 */
export function hasLogCapAtMost(
  logConfig: { Type?: string; Config?: Record<string, string> | null } | null | undefined,
  maxBytes: number = LOG_CAP_CEILING_BYTES,
): boolean {
  if (!logConfig || typeof logConfig.Type !== "string") return false;
  const driver = logConfig.Type.trim().toLowerCase();
  if (driver === "none") return true;
  if (driver !== "json-file" && driver !== "local") return false;
  const cfg = logConfig.Config;
  if (!cfg || typeof cfg !== "object") return false;
  const maxSizeRaw = cfg["max-size"];
  if (typeof maxSizeRaw !== "string") return false;
  const sizeBytes = parseDockerSizeBytes(maxSizeRaw);
  if (sizeBytes === null) return false;
  const maxFileRaw = cfg["max-file"];
  let maxFiles = 1;
  if (maxFileRaw !== undefined) {
    if (typeof maxFileRaw !== "string" || !/^[1-9][0-9]*$/.test(maxFileRaw.trim())) return false;
    maxFiles = Number(maxFileRaw.trim());
  }
  return sizeBytes * maxFiles <= maxBytes;
}

/**
 * Inspects this install's compose-owned containers (`db`, `backup`, `proxy`, and `setup` if present) using only
 * read-only Docker calls (`listByLabel` + `inspectOurs`) and reports which ones lack the 30 MB log limit.
 */
export async function inspectComposeLogCaps(
  docker: Docker,
  dbContainer: string,
  nowIso: string = new Date().toISOString(),
): Promise<ComposeLogCaps> {
  const uncappedSet = new Set<ComposeLogCapService>();
  const seenServices = new Set<ComposeLogCapService>();
  const serviceSet = new Set<string>(COMPOSE_LOG_CAP_SERVICES);

  const labelled = await docker.listByLabel("com.docker.compose.service").catch(() => []);
  for (const c of labelled) {
    const svc = c.Config?.Labels?.["com.docker.compose.service"];
    if (!svc || !serviceSet.has(svc)) continue;
    const typedSvc = svc as ComposeLogCapService;
    seenServices.add(typedSvc);
    if (!hasLogCapAtMost(c.HostConfig?.LogConfig)) {
      uncappedSet.add(typedSvc);
    }
  }

  if (!seenServices.has("db")) {
    const dbInfo = await docker.inspectOurs(dbContainer).catch(() => null);
    if (dbInfo && !hasLogCapAtMost(dbInfo.HostConfig?.LogConfig)) {
      uncappedSet.add("db");
    }
  }

  const uncapped = COMPOSE_LOG_CAP_SERVICES.filter((svc) => uncappedSet.has(svc));
  return {
    uncapped,
    ceilingMb: LOG_CAP_CEILING_MB,
    checkedAt: nowIso,
  };
}
