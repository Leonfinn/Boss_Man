// BOS-4655: per-container memory in use, memory limit, log driver and log size limit for an image install.
// Read-only (GET /containers/json, GET /containers/{id}/json and GET /containers/{id}/stats?stream=false&one-shot=true).
// Only containers carrying this install's label are listed or inspected; other projects on the same Docker host are never touched.
// Log file size (logBytes) is intentionally left out: Docker's API does not report it without new host access or reading log contents.
import type { ContainerInfo, ContainerStats, Docker } from "./docker.js";
import { hasLogLimit } from "./log-caps.js";
import { LABEL_COLOUR } from "./spec.js";

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const PROJECT_RE = /^[a-z0-9][a-z0-9_.-]{0,100}$/;
const SERVICE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/;
const STACK_RE = /^[a-z0-9][a-z0-9]{0,15}$/;
const INSTALL_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/;
const DRIVER_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const SIZE_RE = /^([0-9]+(?:\.[0-9]+)?)([A-Za-z]*)$/;

const UNIT_MULT: Record<string, number> = {
  "": 1,
  b: 1,
  B: 1,
  k: 1024,
  K: 1024,
  kb: 1000,
  kB: 1000,
  KB: 1000,
  ki: 1024,
  kib: 1024,
  KiB: 1024,
  m: 1024 ** 2,
  M: 1024 ** 2,
  mb: 1_000_000,
  MB: 1_000_000,
  mi: 1024 ** 2,
  mib: 1024 ** 2,
  MiB: 1024 ** 2,
  g: 1024 ** 3,
  G: 1024 ** 3,
  gb: 1_000_000_000,
  GB: 1_000_000_000,
  gi: 1024 ** 3,
  gib: 1024 ** 3,
  GiB: 1024 ** 3,
  t: 1024 ** 4,
  T: 1024 ** 4,
  tb: 1_000_000_000_000,
  TB: 1_000_000_000_000,
  ti: 1024 ** 4,
  tib: 1024 ** 4,
  TiB: 1024 ** 4,
};

/** Parses a Docker log `max-size` string ("10m", "512k", "1g", "10485760") into positive whole bytes, or undefined. */
export function parseLogLimitBytes(raw: string | null | undefined): number | undefined {
  const s = (raw ?? "").trim();
  if (!s) return undefined;
  const m = SIZE_RE.exec(s);
  if (!m) return undefined;
  const num = Number(m[1]);
  const unit = m[2] ?? "";
  const mult = UNIT_MULT[unit] ?? UNIT_MULT[unit.toLowerCase()];
  if (!mult || !Number.isFinite(num) || num <= 0) return undefined;
  const bytes = Math.round(num * mult);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

/**
 * Memory in use without reclaimable file cache, matching `docker stats` (docker/cli calculateMemUsageUnixNoCache):
 * subtracts `total_inactive_file` (cgroups v1), else `inactive_file` (cgroups v2), else `cache` (older cgroups v1).
 * Returns undefined when stats has no valid usage figure (never 0 on an unreadable or empty reading).
 */
export function memoryUsageBytes(stats: ContainerStats | null | undefined): number | undefined {
  const usage = stats?.memory_stats?.usage;
  if (typeof usage !== "number" || !Number.isFinite(usage) || usage < 0) return undefined;
  const st = stats?.memory_stats?.stats;
  let cache = 0;
  if (st && typeof st.total_inactive_file === "number" && Number.isFinite(st.total_inactive_file) && st.total_inactive_file >= 0 && st.total_inactive_file < usage) {
    cache = st.total_inactive_file;
  } else if (st && typeof st.inactive_file === "number" && Number.isFinite(st.inactive_file) && st.inactive_file >= 0 && st.inactive_file < usage) {
    cache = st.inactive_file;
  } else if (st && typeof st.cache === "number" && Number.isFinite(st.cache) && st.cache >= 0 && st.cache < usage) {
    cache = st.cache;
  }
  const used = Math.round(usage - cache);
  return Number.isSafeInteger(used) && used >= 0 ? used : undefined;
}

export type UpdaterContainerReading = {
  memoryBytes?: number;
  memoryLimitBytes?: number;
  logDriver?: string;
  logLimitBytes?: number;
  logLimited?: boolean;
  project?: string;
  service?: string;
  stack?: string;
  install?: string;
  launcher?: boolean;
};

export type UpdaterContainerReadings = {
  install: string;
  checkedAt: string;
  containers: Record<string, UpdaterContainerReading>;
};

const STOPPED_STATES = new Set(["exited", "created", "dead"]);
/** BOS-4655: per-container /stats timeout so one unanswered Docker call leaves memoryBytes out instead of stalling for 60 s. */
export const DEFAULT_STATS_TIMEOUT_MS = 3_000;
/** BOS-4655: cap on a full container-readings pass so multiple stuck containers cannot add up to minutes. */
export const DEFAULT_PASS_TIMEOUT_MS = 15_000;
const STATS_CONCURRENCY = 4;

function containerName(c: ContainerInfo): string | null {
  const n = (c.Name ?? "").replace(/^\/+/, "");
  return NAME_RE.test(n) ? n : null;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  const limit = Math.max(1, timeoutMs);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`container stats timed out after ${limit} ms`)), limit);
    timer.unref();
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/**
 * Reads memory in use, configured memory limit, log driver and log limit for every container carrying this install's label.
 * Throws if listing containers fails so the caller keeps the previous snapshot; a per-container stats failure or timeout
 * leaves that container's `memoryBytes` out (never 0) while still reporting the other containers and configured limits.
 * Each `/stats` call is bounded by `statsTimeoutMs` and the whole pass is capped by `passTimeoutMs`.
 */
export async function inspectContainerReadings(
  docker: Pick<Docker, "listOurs" | "stats">,
  opts: { installLabel: string; dbContainer?: string; nowIso?: () => string; nowMs?: () => number; statsTimeoutMs?: number; passTimeoutMs?: number },
): Promise<UpdaterContainerReadings> {
  const nowMs = opts.nowMs ?? Date.now;
  const statsTimeoutMs = opts.statsTimeoutMs ?? DEFAULT_STATS_TIMEOUT_MS;
  const passTimeoutMs = opts.passTimeoutMs ?? DEFAULT_PASS_TIMEOUT_MS;
  const passDeadline = nowMs() + passTimeoutMs;
  const [, installValue = ""] = opts.installLabel.split("=", 2);
  const install = INSTALL_RE.test(installValue) ? installValue : "";
  const list = await docker.listOurs();
  const containers: Record<string, UpdaterContainerReading> = {};
  const running: Array<{ id: string; reading: UpdaterContainerReading }> = [];

  for (const c of list) {
    const name = containerName(c);
    if (!name || name in containers) continue;
    const reading: UpdaterContainerReading = {};

    const status = c.State?.Status?.toLowerCase() ?? "";
    if (STOPPED_STATES.has(status) && c.State?.Running !== true) {
      reading.memoryBytes = 0;
    } else {
      running.push({ id: c.Id, reading });
    }

    const memLimit = c.HostConfig?.Memory;
    if (typeof memLimit === "number" && Number.isSafeInteger(memLimit) && memLimit > 0) {
      reading.memoryLimitBytes = memLimit;
    }

    if (c.HostConfig !== undefined) {
      const logCfg = c.HostConfig.LogConfig;
      const driver = logCfg?.Type?.trim().toLowerCase() ?? "";
      if (driver && DRIVER_RE.test(driver)) reading.logDriver = driver;
      const logLimit = parseLogLimitBytes(logCfg?.Config?.["max-size"]);
      if (logLimit !== undefined) reading.logLimitBytes = logLimit;
      reading.logLimited = hasLogLimit(logCfg);
    }

    const labels = c.Config?.Labels ?? {};
    const proj = labels["com.docker.compose.project"]?.trim().toLowerCase() ?? "";
    if (proj && PROJECT_RE.test(proj)) reading.project = proj;

    let svc = labels["com.docker.compose.service"]?.trim() ?? "";
    if (!svc) {
      const colour = labels[LABEL_COLOUR]?.trim();
      if (colour === "blue" || colour === "green") svc = `server-${colour}`;
      else if (opts.dbContainer && name === opts.dbContainer) svc = "db";
    }
    if (svc && SERVICE_RE.test(svc)) reading.service = svc;

    const stack = labels["boss-man.stack"]?.trim().toLowerCase() ?? "";
    if (stack && STACK_RE.test(stack)) reading.stack = stack;

    if (install) reading.install = install;
    if (labels["boss-man.launcher"] === "1") reading.launcher = true;

    containers[name] = reading;
  }

  let next = 0;
  const worker = async () => {
    while (next < running.length) {
      const idx = next++;
      const item = running[idx]!;
      const remaining = passDeadline - nowMs();
      if (remaining <= 0) return;
      const budget = Math.min(statsTimeoutMs, remaining);
      try {
        const mem = memoryUsageBytes(await withTimeout(docker.stats(item.id, { timeoutMs: budget }), budget));
        if (mem !== undefined) item.reading.memoryBytes = mem;
      } catch {
        // Failed or timed-out stats read: leave memoryBytes out (never 0).
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(STATS_CONCURRENCY, running.length) }, () => worker()));

  return {
    install,
    checkedAt: (opts.nowIso ?? (() => new Date().toISOString()))(),
    containers,
  };
}

/** Keeps the last successful container readings snapshot. A failed list keeps the previous snapshot rather than clearing it. */
export function createContainerReadingsCache(read: () => Promise<UpdaterContainerReadings>, log: (msg: string) => void) {
  let last: UpdaterContainerReadings | null = null;
  let inflight: Promise<void> | null = null;
  return {
    get: () => last,
    refresh(): Promise<void> {
      if (inflight) return inflight;
      inflight = (async () => {
        try {
          last = await read();
        } catch (e) {
          log(`could not read the containers' memory and log limits (kept the last reading): ${String((e as Error)?.message ?? e).slice(0, 200)}`);
        } finally {
          inflight = null;
        }
      })();
      return inflight;
    },
  };
}
