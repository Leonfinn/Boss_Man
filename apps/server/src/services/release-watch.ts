// New-release watch for an install from the published images (BOS-2663). The updater installs a release it is told to; nothing
// else looked for one. This asks the install's own GitHub release list (the repo the updater was set up with, handed to the server
// as BOSSMAN_RELEASE_REPO), at least once a day, and tells the owner once per new version: a feed note, and the phone only when the
// owner turned that on. A source install has none of the three env values, so it is never offered an image release.
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { safeLoop } from "../background.js";
import type { Db } from "../db/client.js";
import { settings } from "../db/schema.js";
import { HOST_WARNING_REASON } from "./alert-kinds.js";
import { trueNasProject } from "./daily-backup.js";
import type { ImageContainerEntry, ImageContainersReport } from "./host-facts.js";
import type { NotifyInput } from "./notifications.js";
import { serverCompany } from "./server-company.js";
import { isStraightToOwner, raiseStraightCard } from "./work-kind-settings.js";

const KEY = "release-watch";
const WATCH_CONFIG_KEY = "updater-watch-config";
const UPDATER_WATCH_INCIDENT_SEEN_KEY = "updater_watch_incident_seen";
const UPDATER_LOG_CAP_NOTICE_SEEN_KEY = "updater_log_cap_notice_seen";
export const COMPOSE_LOG_CAP_COMMAND = "docker compose --env-file images.env -f docker-compose.images.yml up -d db backup proxy";
const VALID_COMPOSE_LOG_CAP_SERVICES = new Set(["db", "backup", "proxy", "setup"]);
export const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DAY_MS = 24 * 3_600_000;
/** After a failed check, try again this soon, and say nothing. */
const RETRY_MS = 3_600_000;
const FETCH_TIMEOUT_MS = 15_000;
const SUMMARY_CHARS = 280;
/** BOS-4655: container readings older than this (updater down, rolled back, or Docker reads failing) are never shown as current. */
export const CONTAINER_READINGS_MAX_AGE_MS = 15 * 60_000;

/** Compares two release numbers; a pre-release is older than its release (0.1.0-beta.1 < 0.1.0). Same rule as the updater's. */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core = "", ...rest] = v.split("-");
    return { nums: core.split(".").map(Number), pre: rest.length ? rest.join("-").split(".") : null };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) if ((x.nums[i] ?? 0) !== (y.nums[i] ?? 0)) return (x.nums[i] ?? 0) < (y.nums[i] ?? 0) ? -1 : 1;
  if (x.pre === null && y.pre === null) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^[0-9]+$/.test(p);
    const qn = /^[0-9]+$/.test(q);
    if (pn && qn) {
      if (Number(p) !== Number(q)) return Number(p) < Number(q) ? -1 : 1;
    } else if (pn !== qn) return pn ? -1 : 1;
    else if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

export type FoundRelease = { version: string; url: string; summary: string; publishedAt: string | null; prerelease: boolean };

type Stored = {
  /** The owner's switch: tell me about new releases. On unless turned off. */
  enabled: boolean;
  /** The owner's second switch: also push it to the phone (needs ntfy set up). Off unless turned on. */
  ntfy: boolean;
  checkedAt: string | null;
  /** The last check could not reach GitHub (or got no usable answer). Cleared by the next good one. */
  couldntCheck: boolean;
  latest: FoundRelease | null;
  /** The newest version the owner was told about, so a version is announced once. */
  notified: string | null;
  /** BOS-2935: the runner add-ons the owner ticked on an image install (null = never chosen). Any id means "the runner with the add-ons". */
  runnerAddons: string[] | null;
};
const EMPTY: Stored = { enabled: true, ntfy: false, checkedAt: null, couldntCheck: false, latest: null, notified: null, runnerAddons: null };

/** BOS-4040: secret-free incident summary reported by the updater's watchman (same shape as BOS-4025's outbox/watch.json). */
export type UpdaterWatchIncident = {
  id: string;
  startedAt: string;
  recoveredAt: string | null;
  cause: string;
  action: string;
  outcome: string;
  paged: boolean;
  alertUndelivered: boolean;
  evidenceFile: string | null;
};

export type WatchSettingSource = "settings" | "env" | "none";

export type WatchSettingSources = {
  heartbeat: { active: WatchSettingSource; envSet: boolean; envHost?: string };
  ntfyAlert: { active: WatchSettingSource; envSet: boolean; envHost?: string; envTopic?: string; envHasToken?: boolean };
  webhook: { active: WatchSettingSource; envSet: boolean; envHost?: string };
};

/** BOS-4609: browser-safe saved outside watch addresses (never contains any token or tokenSecretId). */
export type WatchConfigView = {
  heartbeatUrl: string | null;
  ntfyAlert: { url: string; topic: string | null; hasToken: boolean } | null;
  webhookUrl: string | null;
};

/** BOS-4609: owner patch for PUT /api/release-watch/watch-config (omitted top-level field keeps existing; null removes). */
export type WatchConfigPatch = {
  heartbeatUrl?: string | null;
  ntfyAlert?: { url: string; topic?: string | null; token?: string | null } | null;
  webhookUrl?: string | null;
};

type StoredWatchConfig = {
  heartbeatUrl: string | null;
  ntfyAlert: { url: string; topic: string | null; tokenSecretId: string | null } | null;
  webhookUrl: string | null;
};
const EMPTY_WATCH_CONFIG: StoredWatchConfig = { heartbeatUrl: null, ntfyAlert: null, webhookUrl: null };

/** BOS-4040: secret-free watchman status from updater GET /status. */
export type UpdaterWatchStatus = {
  version: 1;
  enabled: boolean;
  checkedAt: string | null;
  state: "healthy" | "degraded" | "down" | "paused";
  consecutiveFails: number;
  alertChannel: "ntfy_local" | "ntfy_url" | "webhook" | "none";
  /** BOS-4180: true only after a real 2xx delivery on the active route. */
  alertDeliveryProved?: boolean;
  heartbeatConfigured: boolean;
  /** BOS-4609: where each active outside watch setting comes from (secret-free). */
  sources?: WatchSettingSources;
  downSince: string | null;
  pausedUntil: string | null;
  lastIncident: UpdaterWatchIncident | null;
  /** BOS-4180: secret-free warnings for invalid optional watch env settings. */
  configWarnings?: string[];
};

/** BOS-4126: read-only compose container log-cap snapshot from updater GET /status. */
export type ComposeLogCaps = {
  uncapped: string[];
  ceilingMb: number;
  checkedAt: string;
};

/** What the updater says it is doing (its GET /status, trimmed to what the owner reads). */
export type UpdaterProgress = {
  stage: string;
  version: string | null;
  error: { code: string; message: string } | null;
  report: { level: "info" | "problem"; text: string; acknowledged: boolean } | null;
  /** BOS-4040: updater watchman status; null or absent on older updaters. */
  watch?: UpdaterWatchStatus | null;
  /** BOS-4126: compose-owned container log-cap check; null or absent on older updaters. */
  composeLogCaps?: ComposeLogCaps | null;
  /** BOS-4655: per-container memory and log-limit readings; null or absent on older updaters. */
  containers?: ImageContainersReport | null;
};

export type WatchNtfyRoute = { url: string; topic: string; token: string | null };

/**
 * BOS-4212: Reads the saved ntfy route for updater sync without ever silently downgrading a saved
 * tokenSecretId to token: null when the secret store fails to reveal it.
 */
export function buildNtfyRouteReader(deps: {
  getSettings: () => Promise<{ ntfy: { url: string; topic: string; tokenSecretId: string | null } | null }>;
  revealSecret: (id: string) => Promise<string | null>;
}): () => Promise<WatchNtfyRoute | null> {
  return async () => {
    const ntfy = (await deps.getSettings()).ntfy;
    if (!ntfy) return null;
    if (!ntfy.tokenSecretId) return { url: ntfy.url, topic: ntfy.topic, token: null };
    const token = await deps.revealSecret(ntfy.tokenSecretId);
    if (typeof token !== "string" || token.trim().length === 0) {
      throw new Error("ntfy token secret could not be revealed");
    }
    return { url: ntfy.url, topic: ntfy.topic, token };
  };
}

/** BOS-2713: whether this server can ask the updater to install, and what the updater is doing. */
export type InstallView = { linked: boolean; updater: UpdaterProgress | null };

export type ReleaseWatchView =
  | { active: false }
  | {
      active: true;
      current: string;
      channel: "beta" | "stable";
      enabled: boolean;
      ntfy: boolean;
      checkedAt: string | null;
      couldntCheck: boolean;
      available: FoundRelease | null;
      install: InstallView;
      /** BOS-4609: true when this image install runs as a TrueNAS Apps-screen install (no images.env). */
      trueNasApp: boolean;
      /** BOS-4609: outside heartbeat and alert addresses saved in Settings (token is never returned). */
      watchConfig: WatchConfigView;
    };

/** A refusal with a plain sentence for the owner, and the HTTP status the route sends. */
export class InstallError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export type ReleaseWatchDeps = {
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  now?: () => Date;
  notify: (n: NotifyInput) => Promise<unknown>;
  /** Whether the owner has a phone push set up (ntfy), so the second switch only turns on when it can work. */
  hasNtfy: () => Promise<boolean>;
  /** Only the server in charge checks (two colours run during an update). */
  isLeader?: () => boolean;
  log?: (msg: string) => void;
  /** Reads the updater's key file. Tests stand in for it. */
  readKey?: (file: string) => string;
  /** BOS-4040: reads the saved ntfy publish route (url, topic, revealed token) to sync to the updater's watchman. */
  readNtfyRoute?: () => Promise<WatchNtfyRoute | null>;
  /** BOS-4040: wakes the CEO once when the updater watchman records an outage incident. */
  wakeCeo?: (note: string, reason: string, ownerCard?: () => Promise<boolean>) => Promise<unknown>;
  /** BOS-4655: called when the background updater poll reads fresh per-container readings. */
  onContainers?: (readings: ImageContainersReport) => Promise<unknown>;
  /** BOS-4609: encrypted storage for the outside ntfy alert token (never stored in plain text, returned or logged). */
  watchTokenSecret?: {
    save: (existingId: string | null, token: string) => Promise<string>;
    reveal: (id: string) => Promise<string | null>;
    remove: (id: string) => Promise<unknown>;
  };
};

/** The first plain sentence or two of a release's notes, with Markdown marks and links removed. */
export function summarize(body: unknown): string {
  if (typeof body !== "string") return "";
  const text = body
    .replace(/\r/g, "")
    .replace(/```[\s\S]*?```/g, " ")
    .split("\n")
    .filter((l) => l.trim() && !/^\s*#{1,6}\s*$/.test(l))
    .map((l) => l.replace(/^\s*(#{1,6}|[-*+>])\s*/, "").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`]/g, "").trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length <= SUMMARY_CHARS ? text : `${text.slice(0, SUMMARY_CHARS - 1).trimEnd()}…`;
}

export function releaseWatchService(db: Db, deps: ReleaseWatchDeps) {
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const doFetch = deps.fetch ?? fetch;
  const repo = env.BOSSMAN_RELEASE_REPO?.trim() ?? "";
  const current = env.BOSSMAN_VERSION?.trim() ?? "";
  // The API address is a setting, not a constant, so another host (or a test) can stand in; the default is GitHub's.
  const apiBase = (env.BOSSMAN_RELEASE_API?.trim() || "https://api.github.com").replace(/\/$/, "");
  const active = env.BOSSMAN_IMAGE_INSTALL === "1" && REPO_RE.test(repo) && VERSION_RE.test(current);
  // A beta install (its own version has a pre-release part) sees pre-releases; a stable one sees stable releases only.
  const channel: "beta" | "stable" = current.includes("-") ? "beta" : "stable";
  // BOS-2713: the updater's private address and the file holding its key, set by the updater for each colour it makes. A colour made
  // before this change has neither, and the Updates line says to install that one by hand.
  const updaterUrl = (env.BOSSMAN_UPDATER_URL?.trim() ?? "").replace(/\/$/, "");
  const updaterKeyFile = env.BOSSMAN_UPDATER_KEY_FILE?.trim() ?? "";
  const linked = active && /^http:\/\/[A-Za-z0-9._-]+(:[0-9]+)?$/.test(updaterUrl) && updaterKeyFile !== "";
  const trueNasApp = active && trueNasProject(env) !== null;
  // Where a release's signed files are downloaded from (the same host the updater uses); another host stands in for it in tests.
  const downloadBase = (env.BOSSMAN_RELEASE_DOWNLOAD?.trim() || "https://github.com").replace(/\/$/, "");
  const readKey = deps.readKey ?? ((f: string) => readFileSync(f, "utf8"));
  let lastContainers: ImageContainersReport | null = null;
  let lastContainersCheckedAt: string | null = null;

  function isFreshContainers(rep: ImageContainersReport | null): boolean {
    if (!rep) return false;
    const at = Date.parse(rep.checkedAt);
    return Number.isFinite(at) && now().getTime() - at <= CONTAINER_READINGS_MAX_AGE_MS;
  }

  /** One call to the updater. Throws InstallError with a plain sentence when it cannot be reached or refuses. */
  async function callUpdater(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    let key: string;
    try {
      key = readKey(updaterKeyFile).trim();
    } catch {
      throw new InstallError("This server cannot read the updater's key, so it cannot ask it to install. Install the release by hand (see the guide \"Install a release by hand (older image installs)\" in the Boss Man guides).", 409);
    }
    let res: Response;
    try {
      res = await doFetch(`${updaterUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      throw new InstallError("The updater did not answer. It may be restarting; try again in a minute.", 502);
    }
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, json };
  }

  function parseWatchStatus(raw: unknown): UpdaterWatchStatus | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const w = raw as Record<string, unknown>;
    if (w.version !== 1) return null;
    const st = w.state;
    if (st !== "healthy" && st !== "degraded" && st !== "down" && st !== "paused") return null;
    const chan = w.alertChannel;
    if (chan !== "ntfy_local" && chan !== "ntfy_url" && chan !== "webhook" && chan !== "none") return null;
    if (typeof w.consecutiveFails !== "number" || !Number.isInteger(w.consecutiveFails) || w.consecutiveFails < 0) return null;
    if (typeof w.heartbeatConfigured !== "boolean") return null;
    let lastIncident: UpdaterWatchIncident | null = null;
    if (w.lastIncident && typeof w.lastIncident === "object" && !Array.isArray(w.lastIncident)) {
      const i = w.lastIncident as Record<string, unknown>;
      if (
        typeof i.id === "string" &&
        i.id.length > 0 &&
        typeof i.startedAt === "string" &&
        typeof i.cause === "string" &&
        typeof i.action === "string" &&
        typeof i.outcome === "string" &&
        typeof i.paged === "boolean"
      ) {
        lastIncident = {
          id: i.id,
          startedAt: i.startedAt,
          recoveredAt: typeof i.recoveredAt === "string" ? i.recoveredAt : null,
          cause: i.cause,
          action: i.action,
          outcome: i.outcome,
          paged: i.paged,
          alertUndelivered: i.alertUndelivered === true,
          evidenceFile: typeof i.evidenceFile === "string" ? i.evidenceFile : null,
        };
      }
    }
    const parseSource = (s: unknown): WatchSettingSource | null => (s === "settings" || s === "env" || s === "none" ? s : null);
    const parseHost = (h: unknown): string | undefined => (typeof h === "string" && /^[A-Za-z0-9._:-]{1,255}$/.test(h) ? h : undefined);
    let sources: WatchSettingSources | undefined;
    if (w.sources && typeof w.sources === "object" && !Array.isArray(w.sources)) {
      const sr = w.sources as Record<string, unknown>;
      const hb = sr.heartbeat && typeof sr.heartbeat === "object" && !Array.isArray(sr.heartbeat) ? (sr.heartbeat as Record<string, unknown>) : null;
      const na = sr.ntfyAlert && typeof sr.ntfyAlert === "object" && !Array.isArray(sr.ntfyAlert) ? (sr.ntfyAlert as Record<string, unknown>) : null;
      const wh = sr.webhook && typeof sr.webhook === "object" && !Array.isArray(sr.webhook) ? (sr.webhook as Record<string, unknown>) : null;
      const hbActive = hb ? parseSource(hb.active) : null;
      const naActive = na ? parseSource(na.active) : null;
      const whActive = wh ? parseSource(wh.active) : null;
      if (hbActive && naActive && whActive) {
        const hbHost = parseHost(hb?.envHost);
        const naHost = parseHost(na?.envHost);
        const naTopic = typeof na?.envTopic === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(na.envTopic) ? na.envTopic : undefined;
        const whHost = parseHost(wh?.envHost);
        sources = {
          heartbeat: { active: hbActive, envSet: hb?.envSet === true, ...(hbHost ? { envHost: hbHost } : {}) },
          ntfyAlert: {
            active: naActive,
            envSet: na?.envSet === true,
            ...(naHost ? { envHost: naHost } : {}),
            ...(naTopic ? { envTopic: naTopic } : {}),
            ...(na?.envHasToken === true ? { envHasToken: true } : {}),
          },
          webhook: { active: whActive, envSet: wh?.envSet === true, ...(whHost ? { envHost: whHost } : {}) },
        };
      }
    }
    const configWarnings = Array.isArray(w.configWarnings)
      ? w.configWarnings
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .slice(0, 20)
          .map((x) => x.trim().slice(0, 300))
      : [];
    return {
      version: 1,
      enabled: w.enabled !== false,
      checkedAt: typeof w.checkedAt === "string" ? w.checkedAt : null,
      state: st,
      consecutiveFails: w.consecutiveFails,
      alertChannel: chan,
      ...(typeof w.alertDeliveryProved === "boolean" ? { alertDeliveryProved: w.alertDeliveryProved } : {}),
      heartbeatConfigured: w.heartbeatConfigured,
      ...(sources ? { sources } : {}),
      downSince: typeof w.downSince === "string" ? w.downSince : null,
      pausedUntil: typeof w.pausedUntil === "string" ? w.pausedUntil : null,
      lastIncident,
      ...(configWarnings.length > 0 ? { configWarnings } : {}),
    };
  }

  function parseComposeLogCaps(raw: unknown): ComposeLogCaps | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    if (!Array.isArray(r.uncapped)) return null;
    const uncapped = r.uncapped.filter((s): s is string => typeof s === "string" && VALID_COMPOSE_LOG_CAP_SERVICES.has(s));
    const ceilingMb = typeof r.ceilingMb === "number" && Number.isInteger(r.ceilingMb) && r.ceilingMb > 0 ? r.ceilingMb : 30;
    const checkedAt = typeof r.checkedAt === "string" ? r.checkedAt : "";
    return { uncapped, ceilingMb, checkedAt };
  }

  function parseUpdaterContainers(raw: unknown): ImageContainersReport | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    if (!r.containers || typeof r.containers !== "object" || Array.isArray(r.containers)) return null;
    const checkedAt = typeof r.checkedAt === "string" && r.checkedAt.trim() ? r.checkedAt.trim().slice(0, 64) : "";
    if (!checkedAt) return null;
    const install = typeof r.install === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(r.install) ? r.install : "";
    const containers: Record<string, ImageContainerEntry> = {};
    for (const [name, val] of Object.entries(r.containers as Record<string, unknown>)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name)) continue;
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const v = val as Record<string, unknown>;
      const entry: ImageContainerEntry = {};
      if (typeof v.memoryBytes === "number" && Number.isSafeInteger(v.memoryBytes) && v.memoryBytes >= 0) entry.memoryBytes = v.memoryBytes;
      if (typeof v.memoryLimitBytes === "number" && Number.isSafeInteger(v.memoryLimitBytes) && v.memoryLimitBytes > 0) entry.memoryLimitBytes = v.memoryLimitBytes;
      if (typeof v.logDriver === "string" && /^[a-z0-9][a-z0-9_.-]{0,63}$/.test(v.logDriver)) entry.logDriver = v.logDriver;
      if (typeof v.logLimitBytes === "number" && Number.isSafeInteger(v.logLimitBytes) && v.logLimitBytes > 0) entry.logLimitBytes = v.logLimitBytes;
      if (typeof v.logLimited === "boolean") entry.logLimited = v.logLimited;
      if (typeof v.project === "string" && /^[a-z0-9][a-z0-9_.-]{0,100}$/.test(v.project)) entry.project = v.project;
      if (typeof v.service === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(v.service)) entry.service = v.service;
      if (typeof v.stack === "string" && /^[a-z0-9][a-z0-9]{0,15}$/.test(v.stack)) entry.stack = v.stack;
      if (typeof v.install === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(v.install)) entry.install = v.install;
      if (v.launcher === true) entry.launcher = true;
      containers[name] = entry;
    }
    return { install, checkedAt, containers };
  }

  function progressOf(j: Record<string, unknown>): UpdaterProgress {
    const rep = j.report as { level?: unknown; text?: unknown; acknowledged?: unknown } | null | undefined;
    const err = j.error as { code?: unknown; message?: unknown } | null | undefined;
    const watch = parseWatchStatus(j.watch);
    const composeLogCaps = parseComposeLogCaps(j.composeLogCaps);
    const containers = parseUpdaterContainers(j.containers);
    if (containers) {
      lastContainers = containers;
      lastContainersCheckedAt = containers.checkedAt;
    }
    return {
      stage: typeof j.stage === "string" ? j.stage : "idle",
      version: typeof j.version === "string" ? j.version : null,
      error: err && typeof err.message === "string" ? { code: String(err.code ?? ""), message: err.message } : null,
      report: rep && typeof rep.text === "string" ? { level: rep.level === "problem" ? "problem" : "info", text: rep.text, acknowledged: rep.acknowledged === true } : null,
      ...(watch ? { watch } : {}),
      ...(composeLogCaps ? { composeLogCaps } : {}),
      ...(containers ? { containers } : {}),
    };
  }

  /** What the updater is doing now, or null when it can't be asked (quietly: a swap takes it away for a moment). */
  async function updaterProgress(): Promise<UpdaterProgress | null> {
    if (!linked) return null;
    try {
      const r = await callUpdater("GET", "/status");
      return r.status === 200 ? progressOf(r.json) : null;
    } catch {
      return null;
    }
  }

  /** BOS-4655: per-container memory and log-limit readings from the updater, keeping the last reading across a brief updater
   * restart, but returning null once checkedAt is older than CONTAINER_READINGS_MAX_AGE_MS so old figures are never shown as current. */
  async function containerReadings(): Promise<ImageContainersReport | null> {
    if (!linked) return null;
    const up = await updaterProgress();
    const rep = up?.containers ?? lastContainers;
    if (rep) lastContainersCheckedAt = rep.checkedAt;
    return isFreshContainers(rep) ? rep : null;
  }

  /** BOS-4655: ISO timestamp of the last container reading seen from the updater (even when now stale), for "not read since <time>". */
  function lastContainerReadingsAt(): string | null {
    return lastContainersCheckedAt;
  }

  /** BOS-4040: secret-free watchman status from the updater, or null when unlinked/unavailable/older updater. */
  async function watchStatus(): Promise<UpdaterWatchStatus | null> {
    return (await updaterProgress())?.watch ?? null;
  }

  /**
   * BOS-4040: syncs the owner's saved Settings → Notifications ntfy publish route to the updater over the private updater
   * network so the updater can push urgent alerts even while the server is down. Quietly no-ops on older updaters (404/405).
   */
  async function syncAlertRoute(route?: WatchNtfyRoute | null): Promise<boolean> {
    if (!linked) return false;
    let target: WatchNtfyRoute | null | undefined = route;
    if (target === undefined) {
      if (!deps.readNtfyRoute) return false;
      try {
        target = await deps.readNtfyRoute();
      } catch (err) {
        // BOS-4212: Never substitute null on a transient settings/secret read failure, which would wipe the saved route.
        deps.log?.(`watch alert route sync: could not read saved ntfy route (${(err as Error)?.message ?? String(err)}); keeping existing updater route`);
        return false;
      }
    }
    try {
      const r = await callUpdater("PUT", "/watch/alert-route", { ntfy: target });
      if (r.status === 200) return true;
      if (r.status === 404 || r.status === 405) return false;
      deps.log?.(`watch alert route sync: updater answered ${r.status}`);
      return false;
    } catch {
      return false;
    }
  }

  function validateWatchUrl(raw: string, label: string, stripTrailingSlash = false): string {
    const trimmed = raw.trim();
    const clean = stripTrailingSlash ? trimmed.replace(/\/+$/, "") : trimmed;
    if (!clean || clean.length > 500 || /[\s\x00-\x1f]/.test(clean)) {
      throw new InstallError(`${label} must be a valid http:// or https:// address.`, 400);
    }
    let parsed: URL;
    try {
      parsed = new URL(clean);
    } catch {
      throw new InstallError(`${label} must be a valid http:// or https:// address.`, 400);
    }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
      throw new InstallError(`${label} must start with http:// or https:// and must not contain a username or password.`, 400);
    }
    return clean;
  }

  function validateWatchTopic(raw: string): string {
    const trimmed = raw.trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(trimmed)) {
      throw new InstallError("The ntfy alert topic must be 1 to 64 letters, digits, hyphens or underscores.", 400);
    }
    return trimmed;
  }

  function validateWatchToken(raw: string): string {
    const trimmed = raw.trim();
    if (trimmed.length > 500 || /[\r\n\x00-\x1f]/.test(trimmed)) {
      throw new InstallError("The ntfy alert token must be one line of up to 500 characters.", 400);
    }
    return trimmed;
  }

  async function loadWatchConfigRow(): Promise<{ exists: boolean; cfg: StoredWatchConfig }> {
    const [row] = await db.select().from(settings).where(eq(settings.key, WATCH_CONFIG_KEY));
    if (!row || !row.value || typeof row.value !== "object") return { exists: false, cfg: EMPTY_WATCH_CONFIG };
    const v = row.value as Partial<StoredWatchConfig>;
    const rawNtfy = v.ntfyAlert && typeof v.ntfyAlert === "object" ? v.ntfyAlert : null;
    const ntfyAlert =
      rawNtfy && typeof rawNtfy.url === "string"
        ? {
            url: rawNtfy.url,
            topic: typeof rawNtfy.topic === "string" ? rawNtfy.topic : null,
            tokenSecretId: typeof rawNtfy.tokenSecretId === "string" ? rawNtfy.tokenSecretId : null,
          }
        : null;
    return {
      exists: true,
      cfg: {
        heartbeatUrl: typeof v.heartbeatUrl === "string" ? v.heartbeatUrl : null,
        ntfyAlert,
        webhookUrl: typeof v.webhookUrl === "string" ? v.webhookUrl : null,
      },
    };
  }

  function toWatchConfigView(cfg: StoredWatchConfig): WatchConfigView {
    return {
      heartbeatUrl: cfg.heartbeatUrl,
      ntfyAlert: cfg.ntfyAlert ? { url: cfg.ntfyAlert.url, topic: cfg.ntfyAlert.topic, hasToken: !!cfg.ntfyAlert.tokenSecretId } : null,
      webhookUrl: cfg.webhookUrl,
    };
  }

  /**
   * BOS-4609: pushes the saved in-app outside heartbeat and alert addresses to the updater over the private updater network.
   * Never downgrades a saved ntfy alert token to null on a transient secret-store read failure.
   */
  async function syncWatchConfig(opts: { cfg?: StoredWatchConfig; tokenOverride?: string | null; force?: boolean } = {}): Promise<{ ok: boolean; status?: number }> {
    if (!linked) return { ok: false };
    let cfg = opts.cfg;
    if (!cfg) {
      const row = await loadWatchConfigRow();
      if (!row.exists && !opts.force) return { ok: false };
      cfg = row.cfg;
    }
    let token: string | null = null;
    if (cfg.ntfyAlert) {
      if (opts.tokenOverride !== undefined) {
        token = opts.tokenOverride;
      } else if (cfg.ntfyAlert.tokenSecretId) {
        if (!deps.watchTokenSecret) return { ok: false };
        try {
          const revealed = await deps.watchTokenSecret.reveal(cfg.ntfyAlert.tokenSecretId);
          if (typeof revealed !== "string" || revealed.trim().length === 0) {
            deps.log?.("watch config sync: saved ntfy alert token could not be revealed; keeping existing updater config");
            return { ok: false };
          }
          token = revealed;
        } catch (err) {
          deps.log?.(`watch config sync: could not read saved ntfy alert token (${(err as Error)?.message ?? String(err)}); keeping existing updater config`);
          return { ok: false };
        }
      }
    }
    const payload = {
      heartbeatUrl: cfg.heartbeatUrl,
      ntfyAlert: cfg.ntfyAlert ? { url: cfg.ntfyAlert.url, topic: cfg.ntfyAlert.topic, token } : null,
      webhookUrl: cfg.webhookUrl,
    };
    try {
      const r = await callUpdater("PUT", "/watch/config", payload);
      if (r.status === 200) return { ok: true, status: 200 };
      if (r.status === 404 || r.status === 405) return { ok: false, status: r.status };
      deps.log?.(`watch config sync: updater answered ${r.status}`);
      return { ok: false, status: r.status };
    } catch {
      return { ok: false };
    }
  }

  /**
   * BOS-4609: saves or removes the owner's outside heartbeat and alert addresses, stores any ntfy alert token in the
   * encrypted secrets store (never returned or logged), and syncs immediately to the updater.
   */
  async function setWatchConfig(patch: WatchConfigPatch): Promise<{ view: ReleaseWatchView; synced: boolean; syncNote: string | null }> {
    if (!active) throw new InstallError("This install does not use the built-in updater.", 409);
    const { cfg: cur } = await loadWatchConfigRow();

    let nextHeartbeat = cur.heartbeatUrl;
    if (patch.heartbeatUrl !== undefined) {
      const trimmed = patch.heartbeatUrl?.trim() ?? "";
      nextHeartbeat = trimmed ? validateWatchUrl(trimmed, "Outside heartbeat address", false) : null;
    }

    let nextWebhook = cur.webhookUrl;
    if (patch.webhookUrl !== undefined) {
      const trimmed = patch.webhookUrl?.trim() ?? "";
      nextWebhook = trimmed ? validateWatchUrl(trimmed, "Outside webhook address", false) : null;
    }

    let nextNtfy = cur.ntfyAlert;
    let secretToRemove: string | null = null;
    let newPlainToken: string | null | undefined = undefined;
    let newSecretPending: string | null = null;

    if (patch.ntfyAlert !== undefined) {
      if (patch.ntfyAlert === null) {
        if (cur.ntfyAlert?.tokenSecretId) secretToRemove = cur.ntfyAlert.tokenSecretId;
        nextNtfy = null;
        newPlainToken = null;
      } else {
        const cleanUrl = validateWatchUrl(patch.ntfyAlert.url, "Outside ntfy alert address", true);
        const rawTopic = patch.ntfyAlert.topic?.trim() ?? "";
        const cleanTopic = rawTopic ? validateWatchTopic(rawTopic) : null;
        let tokenSecretId = cur.ntfyAlert?.tokenSecretId ?? null;
        if (patch.ntfyAlert.token === null) {
          if (tokenSecretId) secretToRemove = tokenSecretId;
          tokenSecretId = null;
          newPlainToken = null;
        } else if (typeof patch.ntfyAlert.token === "string") {
          const cleanToken = validateWatchToken(patch.ntfyAlert.token);
          if (cleanToken) {
            if (!deps.watchTokenSecret) throw new InstallError("Secret storage is not available for the ntfy alert token.", 500);
            newSecretPending = cleanToken;
            newPlainToken = cleanToken;
          }
        }
        nextNtfy = { url: cleanUrl, topic: cleanTopic, tokenSecretId };
      }
    }

    // If keeping an existing saved token while syncing, verify we can read it before mutating so we never strip a token silently.
    if (nextNtfy?.tokenSecretId && newPlainToken === undefined) {
      if (!deps.watchTokenSecret) throw new InstallError("Secret storage is not available for the ntfy alert token.", 500);
      const revealed = await deps.watchTokenSecret.reveal(nextNtfy.tokenSecretId).catch(() => null);
      if (typeof revealed !== "string" || revealed.trim().length === 0) {
        throw new InstallError("Nothing was saved, because Boss Man could not read the ntfy alert token it has stored. Type the token again, or tick Remove saved token, then press Save addresses.", 409);
      }
      newPlainToken = revealed;
    }

    if (nextNtfy && newSecretPending !== null) {
      nextNtfy = { ...nextNtfy, tokenSecretId: await deps.watchTokenSecret!.save(nextNtfy.tokenSecretId, newSecretPending) };
    }

    const next: StoredWatchConfig = {
      heartbeatUrl: nextHeartbeat,
      ntfyAlert: nextNtfy,
      webhookUrl: nextWebhook,
    };
    await db
      .insert(settings)
      .values({ key: WATCH_CONFIG_KEY, value: next })
      .onConflictDoUpdate({ target: settings.key, set: { value: next } });

    if (secretToRemove && deps.watchTokenSecret) {
      await deps.watchTokenSecret.remove(secretToRemove).catch(() => undefined);
    }

    const synced = await syncWatchConfig({ cfg: next, tokenOverride: newPlainToken, force: true });
    let syncNote: string | null = null;
    if (!synced.ok) {
      if (!linked) {
        syncNote = "Your change is saved. This server is not linked to the updater yet; Boss Man passes the change on once it is.";
      } else if (synced.status === 404 || synced.status === 405) {
        syncNote = "Your change is saved, but the updater is still on an older release and can't use it yet. Boss Man passes it on by itself once the updater is updated, which is the last step of an update.";
      } else {
        syncNote = "Your change is saved, but the updater has not taken it yet. Boss Man tries again every 5 minutes.";
      }
    }
    return { view: await status(), synced: synced.ok, syncNote };
  }

  /**
   * BOS-4126: when the updater reports compose-owned containers with no log limit (an older install), send the owner one alert naming
   * them and the exact command, and forget it once they all have a limit. Told again only when a container joins the list: a shorter
   * list, or one that shrinks and comes back while the command is still owed, is the same news.
   */
  async function syncLogCapNotice(given?: ComposeLogCaps | null): Promise<boolean> {
    if (!linked) return false;
    const caps = given !== undefined ? given : ((await updaterProgress())?.composeLogCaps ?? null);
    if (!caps) return false;
    const [seenRow] = await db.select().from(settings).where(eq(settings.key, UPDATER_LOG_CAP_NOTICE_SEEN_KEY));
    if (caps.uncapped.length === 0) {
      if (seenRow) {
        await db.delete(settings).where(eq(settings.key, UPDATER_LOG_CAP_NOTICE_SEEN_KEY));
      }
      return false;
    }
    const told = ((seenRow?.value as { services?: string } | undefined)?.services ?? "").split(",").filter(Boolean);
    if (caps.uncapped.every((svc) => told.includes(svc))) return false;
    const signature = [...new Set([...told, ...caps.uncapped])].sort().join(",");
    const serviceList = caps.uncapped.join(", ");
    const body = trueNasApp
      ? `No log limit is set for: ${serviceList}. Docker keeps these logs until the disk fills. Settings → Server and runner → Updates shows the steps to add a limit on TrueNAS. The notice there clears by itself about 5 minutes after the limit is in place.`
      : `These containers have no log limit (${serviceList}), so Docker keeps their logs until the disk fills. To give each one a ${caps.ceilingMb} MB limit, download the newer docker-compose.images.yml from https://github.com/${repo}/releases into your install folder and run once: ${COMPOSE_LOG_CAP_COMMAND}. It restarts the database, so Boss Man is offline while that happens, usually under a minute: pick a quiet moment. Your database volume and backups are untouched. The notice in Settings → Server and runner → Updates clears by itself about 5 minutes later.`;
    await deps.notify({
      companyId: null,
      agentId: null,
      level: "flag",
      title: "Container log limit missing on older install",
      body,
      link: "#/settings/updates",
    });
    await db
      .insert(settings)
      .values({ key: UPDATER_LOG_CAP_NOTICE_SEEN_KEY, value: { services: signature, at: now().toISOString() } })
      .onConflictDoUpdate({ target: settings.key, set: { value: { services: signature, at: now().toISOString() } } });
    return true;
  }

  /**
   * BOS-4040: once Boss Man is answering again after an updater watchman incident, raise one quiet browser-only owner flag
   * (no phone push, since the updater already handles out-of-band phone alerts) and wake the CEO once, deduplicated by id.
   */
  async function syncWatchIncident(given?: UpdaterWatchStatus | null): Promise<boolean> {
    if (!linked) return false;
    const w = given !== undefined ? given : await watchStatus();
    const inc = w?.lastIncident;
    if (!inc?.id || inc.outcome === "ongoing") return false;
    const [seenRow] = await db.select().from(settings).where(eq(settings.key, UPDATER_WATCH_INCIDENT_SEEN_KEY));
    const seen = seenRow?.value as { id?: string } | undefined;
    if (seen?.id === inc.id) return false;
    const when = inc.recoveredAt ? `from ${inc.startedAt} to ${inc.recoveredAt}` : `starting at ${inc.startedAt}`;
    const alertFailed = inc.alertUndelivered === true || inc.outcome === "alert_failed";
    const co = await serverCompany(db);
    const straight = co ? await isStraightToOwner(db, co, "update_alerts") : false;
    let title: string;
    let bodyBase: string;
    if (inc.outcome === "recovered") {
      title = "Boss Man recovered from an outage";
      bodyBase = `Boss Man stopped answering (${inc.cause}) and the updater restarted it automatically (${inc.action}). Outage window: ${when}.${inc.evidenceFile ? " Diagnostics were saved before recovery." : ""}`;
    } else if (inc.outcome === "recovered_externally") {
      title = "Boss Man is back up after an outage";
      bodyBase = `Boss Man stopped answering (${inc.cause}; ${inc.action === "none" ? "no automatic restart ran" : `tried ${inc.action}`}). Outage window: ${when}.${alertFailed ? " The outside alert could not be delivered while down." : ""}${inc.evidenceFile ? " Diagnostics were saved before recovery." : ""}`;
    } else {
      title = alertFailed ? "Boss Man outage recorded (outside alert failed)" : "Boss Man outage recorded by updater";
      bodyBase = `Boss Man stopped answering (${inc.cause}; ${inc.action === "none" ? "no automatic restart ran" : `tried ${inc.action}`}). Outage window: ${when}.${alertFailed ? " The outside alert could not be delivered on any configured channel." : ""}${inc.evidenceFile ? " Diagnostics were saved before recovery." : ""}`;
    }
    const cardQuestion = `${title}. ${bodyBase} No agent checked this first because “Update and host alerts” is set to “Straight to me”.`;
    const cardId = straight && co ? await raiseStraightCard(db, { companyId: co, dedupeKey: `updater-watch-incident:${inc.id}`, question: cardQuestion }) : null;
    await deps.notify({
      companyId: cardId ? co : null,
      agentId: null,
      level: "flag",
      noPush: true,
      title,
      body: straight ? bodyBase : `${bodyBase} A report has been sent to the CEO.`,
      link: "#/settings/updates",
      ...(cardId ? { decisionId: cardId } : {}),
    });
    const pagedText = inc.paged ? "yes" : alertFailed ? "no (alert delivery failed)" : "no";
    await deps
      .wakeCeo?.(
        `The updater watchman recorded a Boss Man incident (${inc.id}) ${when}. Cause: ${inc.cause}. Action: ${inc.action}. Outcome: ${inc.outcome}. Owner phone paged: ${pagedText}.${inc.evidenceFile ? ` Pre-recovery evidence: ${inc.evidenceFile}.` : ""} Check server_status and investigate the root cause.`,
        HOST_WARNING_REASON,
        async () => {
          if (cardId) return true;
          if (!co) return false;
          return !!(await raiseStraightCard(db, { companyId: co, dedupeKey: `updater-watch-incident:${inc.id}`, question: cardQuestion }));
        },
      )
      .catch((err: Error) => deps.log?.(`release-watch: waking the CEO about the watch incident failed: ${err.message}`));
    await db
      .insert(settings)
      .values({ key: UPDATER_WATCH_INCIDENT_SEEN_KEY, value: { id: inc.id } })
      .onConflictDoUpdate({ target: settings.key, set: { value: { id: inc.id } } });
    return true;
  }

  async function load(): Promise<Stored> {
    const [row] = await db.select().from(settings).where(eq(settings.key, KEY));
    return { ...EMPTY, ...((row?.value as Partial<Stored> | undefined) ?? {}) };
  }
  async function save(next: Stored) {
    await db.insert(settings).values({ key: KEY, value: next }).onConflictDoUpdate({ target: settings.key, set: { value: next } });
  }

  /** The newest release newer than this install, with a signed release.json, on this install's channel. Null: none. Throws: no usable answer. */
  async function fetchNewest(): Promise<FoundRelease | null> {
    const res = await doFetch(`${apiBase}/repos/${repo}/releases?per_page=30`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "boss-man-release-watch" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (res.status !== 200) throw new Error(`GitHub answered ${res.status}`);
    const list = (await res.json()) as unknown;
    if (!Array.isArray(list)) throw new Error("GitHub's answer was not a list of releases");
    let best: FoundRelease | null = null;
    for (const r of list as Array<Record<string, unknown>>) {
      if (!r || r.draft === true) continue;
      const tag = typeof r.tag_name === "string" ? r.tag_name : "";
      const version = tag.startsWith("v") ? tag.slice(1) : tag;
      if (!VERSION_RE.test(version)) continue;
      const prerelease = r.prerelease === true || version.includes("-");
      if (prerelease && channel === "stable") continue;
      const assets = Array.isArray(r.assets) ? (r.assets as Array<{ name?: unknown }>) : [];
      if (!assets.some((a) => a?.name === "release.json")) continue; // the updater installs only a signed release.json
      if (compareVersions(version, current) <= 0) continue;
      if (best && compareVersions(version, best.version) <= 0) continue;
      const url = typeof r.html_url === "string" && r.html_url.startsWith("https://") ? r.html_url : `https://github.com/${repo}/releases/tag/${tag}`;
      best = { version, url, summary: summarize(r.body), publishedAt: typeof r.published_at === "string" ? r.published_at : null, prerelease };
    }
    return best;
  }

  /** One check. Safe to call at any time; it never throws and never tells the owner about a failure. */
  async function check(opts: { force?: boolean } = {}): Promise<ReleaseWatchView> {
    if (!active) return { active: false };
    let s = await load();
    if (s.enabled || opts.force) {
      let found: FoundRelease | null = null;
      let ok = true;
      try {
        found = await fetchNewest();
      } catch (err) {
        ok = false;
        deps.log?.(`release check: could not reach the release list (${(err as Error).message.slice(0, 120)}); will retry`);
      }
      s = { ...s, checkedAt: now().toISOString(), couldntCheck: !ok, ...(ok ? { latest: found } : {}) };
      if (ok && found && s.enabled && s.notified !== found.version) {
        const body = `${found.summary ? `${found.summary}\n\n` : ""}Open Settings → Server and runner → Updates to see it. Release notes: ${found.url}`;
        const phone = s.ntfy && (await deps.hasNtfy().catch(() => false));
        // The note is marked as told only once it was saved, so a failure here is tried again at the next check.
        await deps.notify({ companyId: null, agentId: null, level: "note", title: `Boss Man ${found.version} is available`, body, link: "#/settings/updates", ...(phone ? { phoneOptIn: "You asked for new releases on your phone" } : { noPush: true }) });
        s = { ...s, notified: found.version };
      }
      await save(s);
    }
    return view(s);
  }

  async function view(s: Stored): Promise<ReleaseWatchView> {
    if (!active) return { active: false };
    // A stored "latest" the install has since caught up with (an update ran) is not offered.
    const available = s.latest && compareVersions(s.latest.version, current) > 0 ? s.latest : null;
    const [updater, watchCfgRow] = await Promise.all([updaterProgress(), loadWatchConfigRow()]);
    return {
      active: true,
      current,
      channel,
      enabled: s.enabled,
      ntfy: s.ntfy,
      checkedAt: s.checkedAt,
      couldntCheck: s.couldntCheck,
      available,
      install: { linked, updater },
      trueNasApp,
      watchConfig: toWatchConfigView(watchCfgRow.cfg),
    };
  }

  /** What the Updates panel shows. Reads the stored result (and asks the updater how it is doing); it never calls GitHub. */
  async function status(): Promise<ReleaseWatchView> {
    return active ? view(await load()) : { active: false };
  }

  /** The digest of the server image in a release's release.json. The updater checks the signature and this digest again itself. */
  async function serverDigestOf(version: string): Promise<string> {
    let text: string;
    try {
      const res = await doFetch(`${downloadBase}/${repo}/releases/download/v${version}/release.json`, { headers: { "user-agent": "boss-man-release-watch" }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (res.status !== 200) throw new Error(String(res.status));
      text = await res.text();
      if (text.length > 256 * 1024) throw new Error("too large");
    } catch {
      throw new InstallError("Couldn't download the release's file from GitHub just now. Nothing was changed; try again in a few minutes.", 502);
    }
    try {
      const images = (JSON.parse(text) as { images?: Array<{ name?: unknown; digest?: unknown }> }).images;
      const d = images?.find((i) => i?.name === "boss-man-server")?.digest;
      if (typeof d === "string" && /^sha256:[0-9a-f]{64}$/.test(d)) return d;
    } catch {
      /* falls through to the refusal below */
    }
    throw new InstallError("This release's file does not name a server image, so it was not installed.", 502);
  }

  /** BOS-2713: the Install button. Tells the updater to move to the release on offer; the updater checks the signature and does the work. */
  async function install(version: unknown): Promise<ReleaseWatchView> {
    if (!active) throw new InstallError("This install does not take releases from the published images.", 409);
    if (!linked) throw new InstallError("This server was made before the Install button existed, so it cannot reach the updater. Install this release by hand (see the guide \"Install a release by hand (older image installs)\" in the Boss Man guides); the server made by that update will have the button.", 409);
    const s = await load();
    const rel = s.latest && compareVersions(s.latest.version, current) > 0 ? s.latest : null;
    if (!rel || rel.version !== version) throw new InstallError("That release is not the one on offer any more. Reload the page.", 409);
    const serverDigest = await serverDigestOf(rel.version);
    // BOS-2935: the add-ons choice is read here, at each install, so it is always the owner's latest and survives restarts.
    const addons = (s.runnerAddons ?? []).length > 0;
    // Sent only when on: an updater from before this field refuses a request with a third key, and "off" is what it does anyway. If
    // such an updater refuses the "on" request, the install goes ahead without it (the updater updates itself at the end of this
    // install, so the next one carries the choice).
    let r = await callUpdater("POST", "/move", addons ? { version: rel.version, serverDigest, runnerAddons: true } : { version: rel.version, serverDigest });
    if (addons && r.status === 400) {
      deps.log?.("release install: the updater does not know runner add-ons yet, installing without them this time");
      r = await callUpdater("POST", "/move", { version: rel.version, serverDigest });
    }
    if (r.status === 409) throw new InstallError("An update is already running. Its progress is shown here.", 409);
    if (r.status !== 202) throw new InstallError(typeof r.json.message === "string" ? r.json.message : "The updater refused the request. Nothing was changed.", 502);
    deps.log?.(`release install: asked the updater to move to ${rel.version}`);
    return view(s);
  }

  /** Clears the updater's finished report (it stays until someone says they've read it). */
  async function acknowledge(): Promise<ReleaseWatchView> {
    if (!active) return { active: false };
    if (!linked) throw new InstallError("This server cannot reach the updater.", 409);
    const r = await callUpdater("POST", "/ack");
    if (r.status !== 200) throw new InstallError("The updater did not take that. Try again.", 502);
    return view(await load());
  }

  /** The owner's two switches. */
  async function setOptions(patch: { enabled?: boolean; ntfy?: boolean }): Promise<ReleaseWatchView> {
    if (!active) return { active: false };
    const s = { ...(await load()), ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}), ...(patch.ntfy !== undefined ? { ntfy: patch.ntfy } : {}) };
    await save(s);
    return view(s);
  }

  /** BOS-2935: what the add-ons tick boxes show on an image install (the same shape as the source install's, plus `imageInstall`). */
  async function runnerAddonsChoice() {
    return { enabled: true as const, imageInstall: true as const, saved: (await load()).runnerAddons, built: null as string[] | null };
  }

  /** Saves the owner's ticked add-ons. They reach the runner at the next installed release (the updater is told with each install). */
  async function setRunnerAddons(ids: string[]) {
    await save({ ...(await load()), runnerAddons: [...new Set(ids)].sort() });
    return { saved: (await load()).runnerAddons ?? [] };
  }

  /** Whether a check is due: never checked, a day since the last good one, or an hour since a failed one. */
  async function due(): Promise<boolean> {
    const s = await load();
    if (!s.enabled || !s.checkedAt) return s.enabled;
    return now().getTime() - Date.parse(s.checkedAt) >= (s.couldntCheck ? RETRY_MS : DAY_MS);
  }

  /** Starts the timers: a first look a few minutes after start, then an hourly look at whether a check is due. Returns the stop. */
  function start(opts: { firstMs?: number; everyMs?: number; watchSyncFirstMs?: number; watchSyncEveryMs?: number } = {}): () => void {
    if (!active) return () => undefined;
    const tick = () => {
      if (deps.isLeader && !deps.isLeader()) return;
      void due().then((d) => (d ? check() : undefined)).catch((e) => deps.log?.(`release check failed: ${(e as Error).message}`));
    };
    const watchLoop = linked
      ? safeLoop({
          name: "updater watch sync",
          everyMs: opts.watchSyncEveryMs ?? 5 * 60_000,
          run: async () => {
            if (deps.isLeader && !deps.isLeader()) return;
            await syncAlertRoute();
            await syncWatchConfig();
            const up = await updaterProgress();
            await syncWatchIncident(up?.watch ?? null);
            await syncLogCapNotice(up?.composeLogCaps ?? null);
            if (up?.containers && isFreshContainers(up.containers)) await deps.onContainers?.(up.containers).catch(() => undefined);
          },
          onError: (err, name, wait) => deps.log?.(`${name} failed: ${(err as Error)?.message ?? String(err)} (next try in ${Math.round(wait / 1000)} s)`),
        })
      : null;
    const first = setTimeout(tick, opts.firstMs ?? 3 * 60_000);
    const every = setInterval(tick, opts.everyMs ?? 3_600_000);
    const watchFirst = watchLoop ? setTimeout(() => void watchLoop.run(), opts.watchSyncFirstMs ?? 10_000) : null;
    first.unref();
    every.unref();
    watchFirst?.unref();
    return () => {
      clearTimeout(first);
      clearInterval(every);
      if (watchFirst) clearTimeout(watchFirst);
      watchLoop?.stop();
    };
  }

  return { active, channel, check, status, setOptions, start, due, install, acknowledge, runnerAddonsChoice, setRunnerAddons, watchStatus, containerReadings, lastContainerReadingsAt, syncAlertRoute, syncWatchConfig, setWatchConfig, syncWatchIncident, syncLogCapNotice };
}
