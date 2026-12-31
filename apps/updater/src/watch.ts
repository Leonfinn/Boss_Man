// Always-on liveness watchman for ready-made images installs (BOS-4040).
// Copies BOS-4025's rules, limits, evidence redaction and alert wording from scripts/host-deployer.sh into the updater,
// using only the existing allow-listed Docker calls (no new container, no new Docker socket mount, zero new ALLOWED_CALLS).
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { UpdaterError, type Config, type SwapConfig } from "./config.js";
import type { ContainerInfo, Docker } from "./docker.js";
import { findLaunchers } from "./helpers.js";
import { redactEvidence } from "./redact.js";
import { frontAlias, LIVE_ALIAS, otherColour, type Colour } from "./spec.js";
import { RUNNING_STAGES, type StateStore } from "./state.js";
import { bareName, findColours, httpProbe, realClock, type Clock, type Colours, type Probe } from "./swap.js";

/** Hard ceiling per evidence file (256 KiB per file, 512 KiB across current + rotated prev), matching BOS-4025. */
export const MAX_EVIDENCE_BYTES = 256 * 1024;
/** BOS-4180: maximum bounded retry attempts for a failed "Boss Man is back up" notice on subsequent healthy ticks. */
export const MAX_RECOVERY_NOTICE_ATTEMPTS = 10;
/** BOS-4180: minimum interval between repeated no-channel alert failure log lines during an outage (30 minutes). */
export const NO_CHANNEL_LOG_THROTTLE_MS = 30 * 60_000;
/**
 * The longest the watchman lets a hung server take to stop. Docker answers a stop only once it is over, and the updater gives any Docker
 * call 60 seconds: with the full 60-second grace the call would time out first, and leave the server stopped and not started again.
 */
export const WATCH_STOP_GRACE_MAX_SECONDS = 45;
const EVIDENCE_LOG_LINES = 40;
const EVIDENCE_LINE_CHARS = 300;
const DAY_MS = 24 * 3_600_000;

export type WatchAlertChannel = "ntfy_local" | "ntfy_url" | "webhook" | "none";
export type WatchStateName = "healthy" | "degraded" | "down" | "paused";

export type WatchIncident = {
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

/** Secret-free watchman status included in GET /status (matches BOS-4025's outbox/watch.json shape). */
export type WatchStatus = {
  version: 1;
  enabled: boolean;
  checkedAt: string | null;
  state: WatchStateName;
  consecutiveFails: number;
  alertChannel: WatchAlertChannel;
  /** BOS-4180: true only while the latest alert sent on `alertChannel` itself got a 2xx reply; a webhook's reply says nothing about ntfy. */
  alertDeliveryProved?: boolean;
  heartbeatConfigured: boolean;
  /** BOS-4609: where the active outside heartbeat, explicit ntfy alert and webhook come from (secret-free: hostnames only). */
  sources?: WatchSettingSources;
  downSince: string | null;
  pausedUntil: string | null;
  lastIncident: WatchIncident | null;
  /** BOS-4180: secret-free warnings for optional images.env watch settings that were invalid and degraded. */
  configWarnings?: string[];
  /** Present only while this copy is held on purpose, in plain words. */
  heldOnPurpose?: string;
};

export type PendingRecoveryNotice = {
  title: string;
  body: string;
  recoveredAt: string;
  attempts: number;
};

export type SyncedNtfyRoute = {
  url: string;
  topic: string;
  token: string | null;
  updatedAt: string;
};

export type AlertRouteInput = {
  ntfy: { url: string; topic: string; token: string | null } | null;
};

/** BOS-4609: explicit outside heartbeat and alert addresses saved in Settings and pushed via PUT /watch/config. */
export type WatchNtfyAlertInput = {
  url: string;
  topic: string | null;
  token: string | null;
};

export type WatchConfigInput = {
  heartbeatUrl: string | null;
  ntfyAlert: WatchNtfyAlertInput | null;
  webhookUrl: string | null;
};

export type PersistedWatchConfig = WatchConfigInput & {
  updatedAt: string;
};

export type ProxyProbeResult = { ok: true } | { ok: false; reason: string; held?: true };

export const HELD_ON_PURPOSE_WORDS =
  "This copy was moved away and is held on purpose: the watch does not restart it, send alerts or ping the heartbeat until the mark is cleared.";

/** A moved-away copy (BOS-4041): standby with a reason. Standby without one is still a failure. */
function isHeld(r: { ok?: unknown; role?: unknown; standbyReason?: unknown } | null): boolean {
  return r?.ok === true && r.role === "standby" && typeof r.standbyReason === "string" && r.standbyReason !== "";
}
export type ProxyProbe = () => Promise<ProxyProbeResult>;

export type HttpSendRequest = {
  method: "GET" | "POST";
  url: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
};
export type HttpSend = (req: HttpSendRequest) => Promise<number>;

export type WatchDeps = {
  cfg: Config & { swap: SwapConfig };
  docker: Docker;
  state: StateStore;
  clock?: Clock;
  /** Colour direct probe on the front network (server-<colour>-front:3100/api/ready). */
  probe?: Probe;
  /** Proxy probe on the front network (proxy:3100/api/ready). */
  proxyProbe?: ProxyProbe;
  /** Outbound HTTP sender for ntfy, webhook, and heartbeat pings. */
  httpSend?: HttpSend;
  /** True while settle/firstStart/relink/auto-install is actively running. */
  isBusy?: () => boolean;
  /** False during initial firstStart before the first server colour has been brought up. */
  initialReady?: () => boolean;
  log?: (msg: string) => void;
};

type PersistedWatchState = {
  consecutiveFails: number;
  downSince: string | null;
  activeId: string | null;
  activeAttempts: number;
  activePaged: boolean;
  activeEvidenceTaken: boolean;
  activeRecoveryDone: boolean;
  restarts: number[];
  lastIncident: WatchIncident | null;
  checkedAt: string | null;
  state: WatchStateName;
  pendingRecoveryNotice: PendingRecoveryNotice | null;
  alertDeliveryProved: boolean;
  alertChannelKey: string | null;
  /** When this outage's recovery last started the server. */
  lastStartAt: number | null;
  /** When the server container had started, as first seen in this outage. Never moved on, so a crash loop can't renew the boot grace. */
  bootSeenAt: number | null;
  waitingBoot: boolean;
  lastNoChannelLogAt: number | null;
  held: boolean;
};

const emptyWatchState = (): PersistedWatchState => ({
  consecutiveFails: 0,
  downSince: null,
  activeId: null,
  activeAttempts: 0,
  activePaged: false,
  activeEvidenceTaken: false,
  activeRecoveryDone: false,
  restarts: [],
  lastIncident: null,
  checkedAt: null,
  state: "degraded",
  pendingRecoveryNotice: null,
  alertDeliveryProved: false,
  alertChannelKey: null,
  lastStartAt: null,
  bootSeenAt: null,
  waitingBoot: false,
  lastNoChannelLogAt: null,
  held: false,
});

function parseHttpUrlStrict(raw: unknown, field: string, stripTrailingSlash = false): string {
  if (typeof raw !== "string") throw new UpdaterError("bad_request", `${field} must be a string.`);
  const trimmed = raw.trim();
  const cleanUrl = stripTrailingSlash ? trimmed.replace(/\/+$/, "") : trimmed;
  if (!cleanUrl || cleanUrl.length > 500 || /[\s\x00-\x1f]/.test(cleanUrl)) {
    throw new UpdaterError("bad_request", `${field} is not a valid http(s) URL.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    throw new UpdaterError("bad_request", `${field} is not a valid http(s) URL.`);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
    throw new UpdaterError("bad_request", `${field} must be an http(s) URL without embedded credentials.`);
  }
  return cleanUrl;
}

/** Validates PUT /watch/config payloads from the Boss Man server strictly (BOS-4609). Never echoes raw values. */
export function parseWatchConfig(body: unknown): WatchConfigInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new UpdaterError("bad_request", "The watch config must be a JSON object.");
  }
  const obj = body as Record<string, unknown>;
  const keys = Object.keys(obj);
  const allowed = ["heartbeatUrl", "ntfyAlert", "webhookUrl"];
  if (keys.length !== allowed.length || !allowed.every((k) => Object.prototype.hasOwnProperty.call(obj, k))) {
    throw new UpdaterError("bad_request", "The watch config must contain exactly heartbeatUrl, ntfyAlert and webhookUrl.");
  }
  const heartbeatUrl = obj.heartbeatUrl === null ? null : parseHttpUrlStrict(obj.heartbeatUrl, "heartbeatUrl", false);
  const webhookUrl = obj.webhookUrl === null ? null : parseHttpUrlStrict(obj.webhookUrl, "webhookUrl", false);
  let ntfyAlert: WatchNtfyAlertInput | null = null;
  if (obj.ntfyAlert !== null) {
    if (!obj.ntfyAlert || typeof obj.ntfyAlert !== "object" || Array.isArray(obj.ntfyAlert)) {
      throw new UpdaterError("bad_request", "ntfyAlert must be an object or null.");
    }
    const nk = Object.keys(obj.ntfyAlert);
    if (!nk.every((k) => k === "url" || k === "topic" || k === "token")) {
      throw new UpdaterError("bad_request", "ntfyAlert may contain only url, topic and token.");
    }
    const { url, topic, token } = obj.ntfyAlert as Record<string, unknown>;
    const cleanUrl = parseHttpUrlStrict(url, "ntfyAlert.url", true);
    let cleanTopic: string | null = null;
    if (topic !== undefined && topic !== null) {
      if (typeof topic !== "string") throw new UpdaterError("bad_request", "ntfyAlert.topic must be a string or null.");
      const t = topic.trim();
      if (t) {
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(t)) {
          throw new UpdaterError("bad_request", "ntfyAlert.topic must be 1 to 64 letters, digits, - or _.");
        }
        cleanTopic = t;
      }
    }
    let cleanToken: string | null = null;
    if (token !== undefined && token !== null) {
      if (typeof token !== "string") throw new UpdaterError("bad_request", "ntfyAlert.token must be a string or null.");
      const t = token.trim();
      if (t.length > 500 || /[\r\n\x00-\x1f]/.test(t)) throw new UpdaterError("bad_request", "ntfyAlert.token is not valid.");
      cleanToken = t || null;
    }
    ntfyAlert = { url: cleanUrl, topic: cleanTopic, token: cleanToken };
  }
  return { heartbeatUrl, ntfyAlert, webhookUrl };
}

function safeHost(url: string | null): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host || undefined;
  } catch {
    return undefined;
  }
}

/** Validates PUT /watch/alert-route payloads from the Boss Man server strictly. */
export function parseAlertRoute(body: unknown): AlertRouteInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new UpdaterError("bad_request", "The alert route must be a JSON object.");
  }
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "ntfy") {
    throw new UpdaterError("bad_request", "The alert route must contain only the ntfy field.");
  }
  const raw = (body as { ntfy: unknown }).ntfy;
  if (raw === null) return { ntfy: null };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new UpdaterError("bad_request", "ntfy must be an object or null.");
  }
  const nk = Object.keys(raw);
  if (!nk.every((k) => k === "url" || k === "topic" || k === "token")) {
    throw new UpdaterError("bad_request", "ntfy may contain only url, topic and token.");
  }
  const { url, topic, token } = raw as Record<string, unknown>;
  if (typeof url !== "string") throw new UpdaterError("bad_request", "ntfy.url must be a string.");
  const cleanUrl = url.trim().replace(/\/+$/, "");
  if (!cleanUrl || cleanUrl.length > 500 || /[\s\x00-\x1f]/.test(cleanUrl)) {
    throw new UpdaterError("bad_request", "ntfy.url is not a valid http(s) URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    throw new UpdaterError("bad_request", "ntfy.url is not a valid http(s) URL.");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
    throw new UpdaterError("bad_request", "ntfy.url must be an http(s) URL without embedded credentials.");
  }
  if (typeof topic !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(topic.trim())) {
    throw new UpdaterError("bad_request", "ntfy.topic must be 1 to 64 letters, digits, - or _.");
  }
  let cleanToken: string | null = null;
  if (token !== undefined && token !== null) {
    if (typeof token !== "string") throw new UpdaterError("bad_request", "ntfy.token must be a string or null.");
    const t = token.trim();
    if (t.length > 500 || /[\r\n\x00-\x1f]/.test(t)) throw new UpdaterError("bad_request", "ntfy.token is not valid.");
    cleanToken = t || null;
  }
  return { ntfy: { url: cleanUrl, topic: topic.trim(), token: cleanToken } };
}

/**
 * Resolves the live server colour even when its container is stopped/exited:
 * 1) A colour carrying LIVE_ALIAS on the front network (running or stopped)
 * 2) The state store's recorded `live` colour if that container exists
 * 3) The sole existing colour container
 * Returns null if ambiguous or missing.
 */
export function resolveLiveColour(cols: Colours, front: string, recordedLive: Colour | null): Colour | null {
  const aliasHolders = (["blue", "green"] as const).filter((c) => {
    const aliases = cols[c]?.NetworkSettings?.Networks?.[front]?.Aliases ?? [];
    return aliases.includes(LIVE_ALIAS);
  });
  if (aliasHolders.length === 1) return aliasHolders[0]!;
  if (recordedLive && cols[recordedLive]) return recordedLive;
  const existing = (["blue", "green"] as const).filter((c) => !!cols[c]);
  return existing.length === 1 ? existing[0]! : null;
}

/** Evaluates a /api/ready response body using BOS-4025's exact leader check. */
export function checkReadyResponse(statusCode: number, bodyText: string): ProxyProbeResult {
  if (statusCode === 200) {
    let parsed: { ok?: unknown; role?: unknown; standbyReason?: unknown } | null = null;
    try {
      parsed = JSON.parse(bodyText) as { ok?: unknown; role?: unknown; standbyReason?: unknown };
    } catch {
      return { ok: false, reason: "ready endpoint returned invalid JSON" };
    }
    const ok = parsed?.ok === true;
    const role = typeof parsed?.role === "string" ? parsed.role : "";
    if (ok && role === "leader") return { ok: true };
    if (isHeld(parsed)) return { ok: false, held: true, reason: "this copy was moved away and is held on purpose" };
    if (ok && role === "standby") return { ok: false, reason: "server answered in standby mode instead of leader" };
    return { ok: false, reason: `ready endpoint returned ok=${ok ? "true" : String(parsed?.ok ?? "empty")} role=${role || "unknown"}` };
  }
  if (statusCode >= 400 && statusCode <= 599) {
    return { ok: false, reason: `HTTP ${statusCode} from /api/ready` };
  }
  return { ok: false, reason: "no response from /api/ready" };
}

/** Probes http://<proxyHost>:<proxyPort>/api/ready on the private front network. */
export function probeProxyHttp(host: string, port: number, timeoutMs = 5_000): Promise<ProxyProbeResult> {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: "/api/ready", timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (c: Buffer) => {
        total += c.length;
        if (total <= 16_384) chunks.push(c);
      });
      res.on("end", () => {
        resolve(checkReadyResponse(res.statusCode ?? 0, Buffer.concat(chunks).toString("utf8")));
      });
      res.on("error", () => resolve({ ok: false, reason: "no response from /api/ready" }));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ ok: false, reason: "no response from /api/ready" }));
  });
}

/** Minimal outbound HTTP/HTTPS sender with strict timeout and zero logging of URLs or tokens. */
export function defaultHttpSend(reqOpts: HttpSendRequest): Promise<number> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(reqOpts.url);
    } catch {
      resolve(0);
      return;
    }
    const mod = parsed.protocol === "https:" ? https : parsed.protocol === "http:" ? http : null;
    if (!mod) {
      resolve(0);
      return;
    }
    const payload = reqOpts.body !== undefined ? Buffer.from(reqOpts.body, "utf8") : undefined;
    const headers: Record<string, string | number> = { ...(reqOpts.headers ?? {}) };
    if (payload !== undefined) headers["content-length"] = payload.length;
    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method: reqOpts.method,
        headers,
        timeout: reqOpts.timeoutMs,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
        res.on("error", () => resolve(0));
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(0));
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function writeAtomicPrivate(file: string, content: Buffer | string) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

function isRegularFile(file: string): boolean {
  try {
    return lstatSync(file).isFile();
  } catch {
    return false;
  }
}

function formatContainerSummary(c: ContainerInfo): string {
  const name = bareName(c) || c.Id.slice(0, 12);
  const status = c.State.Status ?? (c.State.Running ? "running" : "exited");
  const running = c.State.Running === true ? "true" : "false";
  const exit = typeof c.State.ExitCode === "number" ? String(c.State.ExitCode) : "unknown";
  const oom = c.State.OOMKilled === true ? "true" : "false";
  const restarts = typeof c.RestartCount === "number" ? String(c.RestartCount) : "0";
  const started = c.State.StartedAt ?? "unknown";
  const finished = c.State.FinishedAt ?? "unknown";
  const health = c.State.Health?.Status ?? "none";
  return `${name} status=${status} running=${running} exit=${exit} oom=${oom} restarts=${restarts} started=${started} finished=${finished} health=${health}`;
}

function parseDockerStartedAtMs(startedAt?: string): number | null {
  if (!startedAt) return null;
  const ms = Date.parse(startedAt);
  // Docker uses "0001-01-01T00:00:00Z" (negative timestamp) when a container has never started.
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function hashChannelKey(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

export function createWatchman(deps: WatchDeps) {
  const { cfg, docker, state } = deps;
  const clock: Clock = deps.clock ?? realClock;
  const probe: Probe = deps.probe ?? httpProbe;
  const proxyProbe: ProxyProbe = deps.proxyProbe ?? (() => probeProxyHttp(cfg.watch.proxyHost, cfg.watch.proxyPort));
  const httpSend: HttpSend = deps.httpSend ?? defaultHttpSend;
  const log = deps.log ?? ((m: string) => console.log(`[updater] ${m}`));

  const stateFile = path.join(cfg.stateDir, "watch-state.json");
  const ntfyFile = path.join(cfg.stateDir, "watch-ntfy.json");
  const watchConfigFile = path.join(cfg.stateDir, "watch-config.json");
  const evidenceFile = path.join(cfg.stateDir, "watch-evidence.log");
  const evidencePrevFile = path.join(cfg.stateDir, "watch-evidence.prev.log");

  let ws: PersistedWatchState = emptyWatchState();
  let incidentSeq = 0;
  let ticking = false;
  let recovering = false;
  let activeTickPromise: Promise<WatchStatus> | null = null;

  function readSavedWatchConfig(): PersistedWatchConfig | null {
    try {
      if (!isRegularFile(watchConfigFile)) return null;
      const parsed = JSON.parse(readFileSync(watchConfigFile, "utf8")) as Partial<PersistedWatchConfig>;
      if (!parsed || typeof parsed !== "object") return null;
      const checked = parseWatchConfig({
        heartbeatUrl: parsed.heartbeatUrl ?? null,
        ntfyAlert: parsed.ntfyAlert ?? null,
        webhookUrl: parsed.webhookUrl ?? null,
      });
      return { ...checked, updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "" };
    } catch {
      return null;
    }
  }

  function effectiveHeartbeat(): { url: string | null; source: WatchSettingSource } {
    const saved = readSavedWatchConfig();
    if (saved?.heartbeatUrl) return { url: saved.heartbeatUrl, source: "settings" };
    if (cfg.watch.heartbeatUrl) return { url: cfg.watch.heartbeatUrl, source: "env" };
    return { url: null, source: "none" };
  }

  function effectiveNtfyAlert(): { url: string; topic: string | null; token: string | null; source: WatchSettingSource } | null {
    const saved = readSavedWatchConfig();
    if (saved?.ntfyAlert) return { ...saved.ntfyAlert, source: "settings" };
    if (cfg.watch.ntfyAlertUrl) {
      return { url: cfg.watch.ntfyAlertUrl, topic: cfg.watch.ntfyAlertTopic, token: cfg.watch.ntfyAlertToken, source: "env" };
    }
    return null;
  }

  function effectiveWebhook(): { url: string | null; source: WatchSettingSource } {
    const saved = readSavedWatchConfig();
    if (saved?.webhookUrl) return { url: saved.webhookUrl, source: "settings" };
    if (cfg.watch.webhookUrl) return { url: cfg.watch.webhookUrl, source: "env" };
    return { url: null, source: "none" };
  }

  /** Names the one channel Settings shows (`alertChannel()`), and nothing else: proof of delivery belongs to that channel alone. */
  function currentChannelKey(): string {
    const explicitNtfy = effectiveNtfyAlert();
    if (explicitNtfy) {
      return hashChannelKey(`ntfy_${explicitNtfy.source}|${explicitNtfy.url}|${explicitNtfy.topic ?? ""}|${explicitNtfy.token ?? ""}`);
    }
    const synced = readSyncedNtfy();
    if (synced) return hashChannelKey(`ntfy_synced|${synced.url}|${synced.topic}|${synced.token ?? ""}`);
    const webhook = effectiveWebhook();
    if (webhook.url) return hashChannelKey(`webhook_${webhook.source}|${webhook.url}`);
    return "none";
  }

  /** Forgets the proof when the shown channel is a different one, and only then: the server sends its route again every 5 minutes. */
  function syncDeliveryProofForChannel() {
    const key = currentChannelKey();
    if (ws.alertChannelKey !== key) {
      ws.alertDeliveryProved = false;
      ws.alertChannelKey = key;
    }
  }

  function loadState() {
    try {
      if (!isRegularFile(stateFile)) {
        ws = emptyWatchState();
        syncDeliveryProofForChannel();
        return;
      }
      const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as Partial<PersistedWatchState>;
      if (!parsed || typeof parsed !== "object") {
        ws = emptyWatchState();
        syncDeliveryProofForChannel();
        return;
      }
      const pNotice = parsed.pendingRecoveryNotice;
      const validNotice: PendingRecoveryNotice | null =
        pNotice &&
        typeof pNotice === "object" &&
        typeof pNotice.title === "string" &&
        typeof pNotice.body === "string" &&
        typeof pNotice.recoveredAt === "string" &&
        typeof pNotice.attempts === "number" &&
        Number.isInteger(pNotice.attempts) &&
        pNotice.attempts >= 0
          ? { title: pNotice.title, body: pNotice.body, recoveredAt: pNotice.recoveredAt, attempts: pNotice.attempts }
          : null;
      ws = {
        ...emptyWatchState(),
        ...parsed,
        consecutiveFails: typeof parsed.consecutiveFails === "number" && parsed.consecutiveFails >= 0 ? Math.trunc(parsed.consecutiveFails) : 0,
        activeAttempts: typeof parsed.activeAttempts === "number" && parsed.activeAttempts >= 0 ? Math.trunc(parsed.activeAttempts) : 0,
        restarts: Array.isArray(parsed.restarts) ? parsed.restarts.filter((x): x is number => typeof x === "number" && Number.isFinite(x)) : [],
        state: parsed.state === "healthy" || parsed.state === "degraded" || parsed.state === "down" || parsed.state === "paused" ? parsed.state : "degraded",
        pendingRecoveryNotice: validNotice,
        alertDeliveryProved: parsed.alertDeliveryProved === true,
        alertChannelKey: typeof parsed.alertChannelKey === "string" ? parsed.alertChannelKey : null,
        lastStartAt: typeof parsed.lastStartAt === "number" && Number.isFinite(parsed.lastStartAt) ? parsed.lastStartAt : null,
        bootSeenAt: typeof parsed.bootSeenAt === "number" && Number.isFinite(parsed.bootSeenAt) ? parsed.bootSeenAt : null,
        waitingBoot: parsed.waitingBoot === true,
        lastNoChannelLogAt: typeof parsed.lastNoChannelLogAt === "number" && Number.isFinite(parsed.lastNoChannelLogAt) ? parsed.lastNoChannelLogAt : null,
        held: parsed.held === true,
      };
      syncDeliveryProofForChannel();
    } catch {
      ws = emptyWatchState();
      syncDeliveryProofForChannel();
    }
  }

  function saveState() {
    try {
      writeAtomicPrivate(stateFile, JSON.stringify(ws, null, 2));
    } catch (e) {
      log(`Watch: failed to save state: ${String((e as Error)?.message ?? e)}`);
    }
  }

  function readSyncedNtfy(): SyncedNtfyRoute | null {
    try {
      if (!isRegularFile(ntfyFile)) return null;
      const parsed = JSON.parse(readFileSync(ntfyFile, "utf8")) as Partial<SyncedNtfyRoute>;
      if (!parsed || typeof parsed.url !== "string" || typeof parsed.topic !== "string") return null;
      const checked = parseAlertRoute({ ntfy: { url: parsed.url, topic: parsed.topic, token: parsed.token ?? null } });
      if (!checked.ntfy) return null;
      return { ...checked.ntfy, updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "" };
    } catch {
      return null;
    }
  }

  function setAlertRoute(input: AlertRouteInput) {
    if (input.ntfy) {
      const record: SyncedNtfyRoute = {
        url: input.ntfy.url,
        topic: input.ntfy.topic,
        token: input.ntfy.token,
        updatedAt: new Date(clock.now()).toISOString(),
      };
      writeAtomicPrivate(ntfyFile, JSON.stringify(record, null, 2));
      ws.lastNoChannelLogAt = null;
    } else {
      try {
        rmSync(ntfyFile, { force: true });
      } catch {
        /* ignore */
      }
    }
    const before = ws.alertChannelKey;
    syncDeliveryProofForChannel();
    if (ws.alertChannelKey !== before) saveState();
  }

  function setWatchConfig(input: WatchConfigInput) {
    if (input.heartbeatUrl || input.ntfyAlert || input.webhookUrl) {
      const record: PersistedWatchConfig = {
        heartbeatUrl: input.heartbeatUrl,
        ntfyAlert: input.ntfyAlert,
        webhookUrl: input.webhookUrl,
        updatedAt: new Date(clock.now()).toISOString(),
      };
      writeAtomicPrivate(watchConfigFile, JSON.stringify(record, null, 2));
      if (input.ntfyAlert || input.webhookUrl) ws.lastNoChannelLogAt = null;
    } else {
      try {
        rmSync(watchConfigFile, { force: true });
      } catch {
        /* ignore */
      }
    }
    const before = ws.alertChannelKey;
    syncDeliveryProofForChannel();
    if (ws.alertChannelKey !== before) saveState();
  }

  function alertChannel(): WatchAlertChannel {
    if (effectiveNtfyAlert()) return "ntfy_url";
    const synced = readSyncedNtfy();
    if (synced) {
      try {
        const host = new URL(synced.url).hostname.toLowerCase();
        return host === "ntfy" ? "ntfy_local" : "ntfy_url";
      } catch {
        return "ntfy_url";
      }
    }
    if (effectiveWebhook().url) return "webhook";
    return "none";
  }

  function status(): WatchStatus {
    syncDeliveryProofForChannel();
    const hb = effectiveHeartbeat();
    const ntfy = effectiveNtfyAlert();
    const wh = effectiveWebhook();
    const hbEnvHost = safeHost(cfg.watch.heartbeatUrl);
    const ntfyEnvHost = safeHost(cfg.watch.ntfyAlertUrl);
    const whEnvHost = safeHost(cfg.watch.webhookUrl);
    return {
      version: 1,
      enabled: cfg.watch.enabled,
      checkedAt: ws.checkedAt,
      state: cfg.watch.enabled ? ws.state : "paused",
      consecutiveFails: ws.consecutiveFails,
      alertChannel: alertChannel(),
      alertDeliveryProved: ws.alertDeliveryProved,
      heartbeatConfigured: !!hb.url,
      sources: {
        heartbeat: { active: hb.source, envSet: !!cfg.watch.heartbeatUrl, ...(hbEnvHost ? { envHost: hbEnvHost } : {}) },
        ntfyAlert: {
          active: ntfy ? ntfy.source : "none",
          envSet: !!cfg.watch.ntfyAlertUrl,
          ...(ntfyEnvHost ? { envHost: ntfyEnvHost } : {}),
          ...(cfg.watch.ntfyAlertTopic ? { envTopic: cfg.watch.ntfyAlertTopic } : {}),
          ...(cfg.watch.ntfyAlertToken ? { envHasToken: true } : {}),
        },
        webhook: { active: wh.source, envSet: !!cfg.watch.webhookUrl, ...(whEnvHost ? { envHost: whEnvHost } : {}) },
      },
      downSince: ws.downSince,
      pausedUntil: null,
      lastIncident: ws.lastIncident ? { ...ws.lastIncident } : null,
      ...(cfg.watch.warnings.length > 0 ? { configWarnings: [...cfg.watch.warnings] } : {}),
      ...(cfg.watch.enabled && ws.held ? { heldOnPurpose: HELD_ON_PURPOSE_WORDS } : {}),
    };
  }

  /** A real move: an update, colour switch, soak or roll-back is under way or waiting to begin. */
  function isMoving(): boolean {
    return RUNNING_STAGES.includes(state.get().stage);
  }

  /**
   * Asked once at the start of a tick, before any recovery. A recovery already under way asks only `isMoving()`: the 5-minute settle
   * and `runMove` both wait for the running tick (`waitIdle`) before they touch a container, so a settle that has just turned busy is
   * itself waiting and is no reason to drop a recovery half-way. A real move is, because it replaces the server anyway.
   */
  function isStandingAside(): boolean {
    if (deps.isBusy?.()) return true;
    if (isMoving()) return true;
    if (deps.initialReady && !deps.initialReady()) return true;
    return false;
  }

  async function sendNtfy(url: string, token: string | null, title: string, priority: string, tags: string, body: string): Promise<boolean> {
    const headers: Record<string, string> = {
      Title: title,
      Priority: priority,
      Tags: tags,
    };
    if (token) headers["Authorization"] = `Bearer ${token}`;
    const code = await httpSend({ method: "POST", url, headers, body, timeoutMs: 10_000 }).catch(() => 0);
    return code >= 200 && code < 300;
  }

  /**
   * Sends on every configured channel. True when any of them answered 2xx: the owner has then been told, so neither the down alert nor
   * the back-up notice is sent again (a retry would repeat it on the channel that works). Proof is separate: it follows only the
   * channel Settings shows, so a working webhook never makes a refused ntfy route read "Connected".
   */
  async function sendAlert(kind: "watch_down" | "watch_recovered", title: string, priority: "5" | "3", tags: string, body: string, nowIso: string): Promise<boolean> {
    const shownKey = currentChannelKey();
    let ntfyOk: boolean | null = null;
    let webhookOk = false;
    // Tier 1: explicit ntfy alert (Settings override, else NTFY_ALERT_URL from images.env)
    const explicitNtfy = effectiveNtfyAlert();
    if (explicitNtfy) {
      const targetUrl = explicitNtfy.topic
        ? `${explicitNtfy.url.replace(/\/+$/, "")}/${explicitNtfy.topic}`
        : explicitNtfy.url;
      ntfyOk = await sendNtfy(targetUrl, explicitNtfy.token, title, priority, tags, body);
      if (!ntfyOk) log(explicitNtfy.source === "settings" ? "Watch alert via saved ntfy alert URL failed." : "Watch alert via NTFY_ALERT_URL failed.");
    } else {
      // Tier 2: synced Settings -> Notifications route
      const synced = readSyncedNtfy();
      if (synced) {
        const targetUrl = `${synced.url.replace(/\/+$/, "")}/${synced.topic}`;
        ntfyOk = await sendNtfy(targetUrl, synced.token, title, priority, tags, body);
        if (!ntfyOk) log("Watch alert via synced ntfy route failed.");
      }
    }
    // Tier 3: optional webhook (Settings override, else WEBHOOK_URL from images.env; in addition to ntfy or standalone)
    const webhook = effectiveWebhook();
    if (webhook.url) {
      const payload = JSON.stringify({ result: kind, message: `${title}: ${body}`, from_commit: "", to_commit: "", at: nowIso });
      const code = await httpSend({
        method: "POST",
        url: webhook.url,
        headers: { "Content-Type": "application/json" },
        body: payload,
        timeoutMs: 10_000,
      }).catch(() => 0);
      webhookOk = code >= 200 && code < 300;
      if (!webhookOk) log(webhook.source === "settings" ? "Watch alert via saved webhook URL failed." : "Watch alert via WEBHOOK_URL failed.");
    }
    // A route saved while this alert was on its way is a new channel: it starts unproved.
    syncDeliveryProofForChannel();
    if (shownKey !== "none" && ws.alertChannelKey === shownKey) ws.alertDeliveryProved = ntfyOk ?? webhookOk;
    return ntfyOk === true || webhookOk;
  }

  function logAlertFailure(msg: string, nowMs: number) {
    if (alertChannel() === "none") {
      if (ws.lastNoChannelLogAt === null || nowMs - ws.lastNoChannelLogAt >= NO_CHANNEL_LOG_THROTTLE_MS) {
        ws.lastNoChannelLogAt = nowMs;
        log(msg);
      }
      return;
    }
    ws.lastNoChannelLogAt = null;
    log(msg);
  }

  async function trySendRecoveryNotice(notice: PendingRecoveryNotice, nowIso: string, nowMs: number): Promise<boolean> {
    const sent = await sendAlert("watch_recovered", notice.title, "3", "white_check_mark", notice.body, nowIso);
    if (sent) {
      ws.pendingRecoveryNotice = null;
      return true;
    }
    const nextAttempts = notice.attempts + 1;
    if (nextAttempts < MAX_RECOVERY_NOTICE_ATTEMPTS) {
      ws.pendingRecoveryNotice = { ...notice, attempts: nextAttempts };
      logAlertFailure(
        `Watch: back-up notice could not be delivered (attempt ${nextAttempts}/${MAX_RECOVERY_NOTICE_ATTEMPTS}); will retry on next healthy tick.`,
        nowMs,
      );
    } else {
      ws.pendingRecoveryNotice = null;
      logAlertFailure(
        `Watch: back-up notice could not be delivered after ${MAX_RECOVERY_NOTICE_ATTEMPTS} attempts; giving up.`,
        nowMs,
      );
    }
    return false;
  }

  async function deliverDownAlert(title: string, body: string, nowIso: string, nowMs: number) {
    if (!ws.lastIncident) return;
    if (ws.activePaged) {
      ws.lastIncident.paged = true;
      ws.lastIncident.outcome = "alerted";
      ws.lastIncident.alertUndelivered = false;
      return;
    }
    const ok = await sendAlert("watch_down", title, "5", "rotating_light", body, nowIso);
    if (ok) {
      ws.activePaged = true;
      ws.lastIncident.paged = true;
      ws.lastIncident.outcome = "alerted";
      ws.lastIncident.alertUndelivered = false;
    } else {
      ws.activePaged = false;
      ws.lastIncident.paged = false;
      ws.lastIncident.outcome = "alert_failed";
      ws.lastIncident.alertUndelivered = true;
      logAlertFailure(
        `Watch: alert delivery failed across all configured channels (channel=${alertChannel()}); will retry on next tick.`,
        nowMs,
      );
    }
  }

  async function captureEvidence(reason: string, nowIso: string): Promise<string | null> {
    try {
      if (isRegularFile(evidenceFile)) {
        try {
          renameSync(evidenceFile, evidencePrevFile);
          chmodSync(evidencePrevFile, 0o600);
        } catch {
          /* ignore rotation error */
        }
      }
      const cols = await findColours(docker).catch((): Colours => ({}));
      const live = resolveLiveColour(cols, cfg.swap.frontNetwork, state.get().live);
      const liveContainer = live ? cols[live] : undefined;
      const liveName = liveContainer ? bareName(liveContainer) : null;
      const dbInfo = await docker.inspectOurs(cfg.swap.dbContainer).catch(() => null);
      const proxies = await docker.listByLabel("com.docker.compose.service=proxy").catch(() => []);
      const launchers = await findLaunchers(docker).catch(() => ({ current: undefined, next: undefined }));

      const inspectList: ContainerInfo[] = [];
      if (cols.blue) inspectList.push(cols.blue);
      if (cols.green) inspectList.push(cols.green);
      if (dbInfo) inspectList.push(dbInfo);
      if (proxies[0]) inspectList.push(proxies[0]);
      if (launchers.current) inspectList.push(launchers.current);

      const lines: string[] = [
        `=== Boss Man watch evidence at ${nowIso} ===`,
        `probe_reason: ${reason}`,
        `mode: images (live_colour=${live ?? "unknown"}, live_container=${liveName ?? "none"})`,
        "",
        "--- container inspect ---",
        ...inspectList.map(formatContainerSummary),
      ];

      if (liveName) {
        lines.push("", `--- last ${EVIDENCE_LOG_LINES} lines of ${liveName} logs ---`);
        try {
          const rawLogs = await docker.logs(liveName, EVIDENCE_LOG_LINES);
          // Hide first, cut after: cutting a line can take away the quote or @ that marks the end of a secret.
          for (const line of redactEvidence(rawLogs).split(/\r?\n/)) {
            lines.push(line.slice(0, EVIDENCE_LINE_CHARS));
          }
        } catch (e) {
          lines.push(`(failed to read logs: ${String((e as Error)?.message ?? e).slice(0, 200)})`);
        }
      }

      const redacted = redactEvidence(`${lines.join("\n")}\n`);
      const buf = Buffer.from(redacted, "utf8");
      const capped = buf.length > MAX_EVIDENCE_BYTES ? buf.subarray(0, MAX_EVIDENCE_BYTES) : buf;
      writeAtomicPrivate(evidenceFile, capped);
      return evidenceFile;
    } catch (e) {
      log(`Watch: failed to capture evidence: ${String((e as Error)?.message ?? e)}`);
      return null;
    }
  }

  const bootGraceMs = () => Math.max(cfg.watch.recoveryWaitSeconds, cfg.swap.readySeconds) * 1000;

  /**
   * BOS-4212: Unified recovery wait loop. Polls proxyProbe() and promotes liveName via SIGUSR2
   * whenever frontAlias(colour) answers as standby (after checking the other colour is not leader),
   * re-checking isMoving() on every poll and immediately before signalling. `alreadyPromoted`: the caller has sent the signal.
   */
  async function waitReadyAndPromote(
    colour: Colour,
    containerName: string,
    seconds: number,
    alreadyPromoted = false,
  ): Promise<"leader" | "wrong_colour_leading" | "stand_aside" | "held" | "timeout"> {
    const end = clock.now() + Math.max(1, seconds) * 1000;
    const pollMs = Math.max(1, cfg.swap.pollSeconds) * 1000;
    const other = otherColour(colour);
    let promoted = alreadyPromoted;
    for (;;) {
      if (isMoving()) return "stand_aside";
      const front = await proxyProbe();
      if (front.ok) return "leader";
      if (front.held) return "held";
      const r = await probe(frontAlias(colour));
      if (isHeld(r)) return "held";
      if (r?.ok && r.role === "standby") {
        const otherR = await probe(frontAlias(other));
        if (otherR?.ok && otherR.role === "leader") return "wrong_colour_leading";
        if (isMoving()) return "stand_aside";
        if (!promoted) {
          log(`Watch: ${containerName} is in standby; sending SIGUSR2 to promote it.`);
          await docker.signal(containerName, "SIGUSR2");
          promoted = true;
          if ((await proxyProbe()).ok) return "leader";
        }
      }
      if (clock.now() >= end) return "timeout";
      await clock.sleep(Math.min(pollMs, Math.max(1, end - clock.now())));
      if (isMoving()) return "stand_aside";
    }
  }

  type RecoveryResult = {
    standAside?: boolean;
    cause: string;
    action: string;
    /**
     * A container was started or stopped, or a server found waiting in standby was promoted: this pass counts as one attempt, however
     * it ended. Promoting a server at the end of a boot we only waited for does not count: it finishes that boot, nothing is
     * restarted, and the boot grace window bounds it.
     */
    touched: boolean;
    recovered: boolean;
    timedOut?: boolean;
    stillBooting?: boolean;
    bootGraceExpired?: boolean;
    held?: boolean;
  };

  async function isStillWithinBootGrace(colour: Colour, containerName: string, startedAtMs: number): Promise<boolean> {
    if (startedAtMs <= 0) return false;
    if (clock.now() - startedAtMs >= bootGraceMs()) return false;
    const info = await docker.inspectOurs(containerName).catch(() => null);
    if (info?.State.Running !== true) return false;
    const direct = await probe(frontAlias(colour));
    // Only connection refused / port not open yet (null) counts as still booting; an HTTP error reply (ok: false) does not.
    return direct === null;
  }

  async function doRecovery(onlyWaitBoot = false): Promise<RecoveryResult> {
    let cause = "";
    let action = "none";
    let touched = false;
    const result = (over: Partial<RecoveryResult> = {}): RecoveryResult => ({ cause, action, touched, recovered: false, ...over });
    // Once this pass has touched a container its own cause stands; until then the outage keeps the one it already had.
    const causeOr = (fallback: string) => (touched ? cause : ws.lastIncident?.cause || fallback);
    const refuseSecondLeader = (standby: string, leader: Colour) => {
      log(`Watch: ${standby} is standby while ${leader} is leader; refusing to promote a second leader.`);
      return result({ cause: "wrong_colour_leading" });
    };
    if (isMoving()) return result({ standAside: true });
    recovering = true;
    try {
      // 1. Check proxy container first (unless we are only waiting on a booting server)
      if (!onlyWaitBoot) {
        const proxies = await docker.listByLabel("com.docker.compose.service=proxy").catch(() => []);
        const proxy = proxies[0];
        if (proxy && proxy.State.Running !== true) {
          if (isMoving()) return result({ standAside: true });
          const proxyName = bareName(proxy);
          cause = "proxy_stopped";
          action = "start_proxy";
          log(`Watch: ${proxyName} is not running; starting proxy.`);
          touched = true;
          await docker.start(proxyName);
          await clock.sleep(Math.max(1, cfg.swap.pollSeconds) * 1000);
          if (isMoving()) return result({ standAside: true });
          const after = await proxyProbe();
          if (after.ok) return result({ recovered: true });
          if (after.held) return result({ held: true });
        }
      }

      // 2. Resolve live server colour (even if exited)
      const cols = await findColours(docker);
      const live = resolveLiveColour(cols, cfg.swap.frontNetwork, state.get().live);
      if (!live) return result({ cause: "no_live_colour" });
      const other = otherColour(live);
      const liveContainer = cols[live]!;
      const liveName = bareName(liveContainer);

      // Starts the server and waits for it to lead: the end of both "it had stopped" and "it was restarted".
      const startAndWait = async (): Promise<RecoveryResult> => {
        const startedAt = clock.now();
        ws.lastStartAt = startedAt;
        await docker.start(liveName);
        const waitRes = await waitReadyAndPromote(live, liveName, cfg.watch.recoveryWaitSeconds);
        if (waitRes === "stand_aside") return result({ standAside: true, stillBooting: true });
        if (waitRes === "wrong_colour_leading") return refuseSecondLeader(liveName, other);
        if (waitRes === "held") return result({ held: true });
        if (waitRes === "leader") return result({ recovered: true });
        return result({ stillBooting: await isStillWithinBootGrace(live, liveName, startedAt) });
      };

      if (liveContainer.State.Running !== true) {
        if (onlyWaitBoot) return result({ cause: causeOr("server_exited") });
        if (isMoving()) return result({ standAside: true });
        cause = "server_exited";
        action = "start_server";
        log(`Watch: ${liveName} is not running; starting ${liveName}.`);
        touched = true;
        return await startAndWait();
      }

      ws.bootSeenAt ??= parseDockerStartedAtMs(liveContainer.State.StartedAt);
      const liveReady = await probe(frontAlias(live));
      if (isHeld(liveReady)) return result({ held: true });
      if (liveReady?.ok && liveReady.role === "standby") {
        const otherReady = await probe(frontAlias(other));
        if (otherReady?.ok && otherReady.role === "leader") return refuseSecondLeader(liveName, other);
        if (isMoving()) return result({ standAside: true });
        cause = "stuck_in_standby";
        action = "promote_standby";
        log(`Watch: ${liveName} is running in standby; sending SIGUSR2 to promote it.`);
        touched = true;
        await docker.signal(liveName, "SIGUSR2");
        const waitRes = await waitReadyAndPromote(live, liveName, cfg.watch.recoveryWaitSeconds, true);
        if (waitRes === "stand_aside") return result({ standAside: true });
        if (waitRes === "wrong_colour_leading") return refuseSecondLeader(liveName, other);
        if (waitRes === "held") return result({ held: true });
        return result({ recovered: waitRes === "leader" });
      }

      // BOS-4212 #2: Slow-boot protection. If the server container is running, its port is not open yet (null),
      // and it started within the boot grace window, wait and promote instead of killing it mid-boot.
      // The window runs from this recovery's own start, or else from the start first seen in this outage. Never from Docker's newest
      // StartedAt: a server that crashes on start gets a new one every few seconds, and would look like a slow boot for ever.
      const startedAtMs = ws.lastStartAt ?? ws.bootSeenAt ?? 0;
      if (liveReady === null && startedAtMs > 0 && clock.now() - startedAtMs < bootGraceMs()) {
        const remainingSec = Math.max(
          1,
          Math.min(cfg.watch.recoveryWaitSeconds, Math.ceil((bootGraceMs() - (clock.now() - startedAtMs)) / 1000)),
        );
        log(`Watch: ${liveName} is still booting (${Math.round((clock.now() - startedAtMs) / 1000)}s elapsed); waiting before restarting.`);
        const waitRes = await waitReadyAndPromote(live, liveName, remainingSec);
        if (waitRes === "stand_aside") return result({ standAside: true });
        if (waitRes === "wrong_colour_leading") return refuseSecondLeader(liveName, other);
        if (waitRes === "held") return result({ held: true });
        if (waitRes === "leader") return result({ cause: causeOr("server_starting"), action: touched ? action : "wait_boot", recovered: true });
        if (await isStillWithinBootGrace(live, liveName, startedAtMs)) return result({ cause: causeOr("server_starting"), stillBooting: true });
        return result({ cause: causeOr("server_unresponsive"), bootGraceExpired: true });
      }

      if (onlyWaitBoot) return result({ cause: causeOr("server_unresponsive") });

      if (isMoving()) return result({ standAside: true });
      cause = "server_unresponsive";
      action = "restart_server";
      log(`Watch: ${liveName} is running but unresponsive; restarting ${liveName}.`);
      touched = true;
      await docker.stop(liveName, Math.min(cfg.swap.stopGraceSeconds, WATCH_STOP_GRACE_MAX_SECONDS));
      // No check between the stop and the start: a server this pass stopped is always started again. A move that has just begun waits
      // in runMove for this tick to end, so the two never handle the container at once.
      return await startAndWait();
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      const timedOut = /did not answer|timeout|timed out/i.test(msg);
      log(`Watch: recovery error (${cause || "server_down"} via ${action}): ${msg.slice(0, 200)}`);
      return result({ cause: cause || "server_down", timedOut });
    } finally {
      recovering = false;
    }
  }

  function resetOutage() {
    ws.consecutiveFails = 0;
    ws.downSince = null;
    ws.activeId = null;
    ws.activeAttempts = 0;
    ws.activePaged = false;
    ws.activeEvidenceTaken = false;
    ws.activeRecoveryDone = false;
    ws.lastStartAt = null;
    ws.bootSeenAt = null;
    ws.waitingBoot = false;
    ws.lastNoChannelLogAt = null;
  }

  async function liveServerHeld(): Promise<boolean> {
    const cols = await findColours(docker).catch(() => null);
    const live = cols && resolveLiveColour(cols, cfg.swap.frontNetwork, state.get().live);
    return !!live && isHeld(await probe(frontAlias(live)));
  }

  /** Held on purpose: no alert, no "back up" notice and no heartbeat; an open outage or an unsent notice is dropped. */
  function holdOnPurpose(nowIso: string): WatchStatus {
    if (!ws.held) log(`Watch: ${HELD_ON_PURPOSE_WORDS}`);
    if (ws.activeId) ws.lastIncident = null;
    ws.pendingRecoveryNotice = null;
    resetOutage();
    ws.held = true;
    ws.checkedAt = nowIso;
    ws.state = "healthy";
    saveState();
    return status();
  }

  function endHold() {
    if (!ws.held) return;
    ws.held = false;
    log("Watch: this copy is no longer held on purpose; watching normally again.");
  }

  async function runTick(): Promise<WatchStatus> {
    const nowMs = clock.now();
    const nowIso = new Date(nowMs).toISOString();
    syncDeliveryProofForChannel();

    if (!cfg.watch.enabled) {
      ws.checkedAt = nowIso;
      ws.state = "paused";
      saveState();
      return status();
    }

    // 1. Probe proxy /api/ready (must answer ok: true and role: "leader").
    const probeRes = await proxyProbe();
    if (probeRes.ok) {
      endHold();
      if (ws.activePaged) {
        log(`Watch: Boss Man is answering again (was down since ${ws.downSince ?? "unknown"}); sending recovery notice.`);
        const notice: PendingRecoveryNotice = {
          title: "Boss Man is back up",
          body: `Boss Man is answering again at ${nowIso} (was down since ${ws.downSince ?? "unknown"}).`,
          recoveredAt: nowIso,
          attempts: 0,
        };
        await trySendRecoveryNotice(notice, nowIso, nowMs);
        if (ws.lastIncident) {
          ws.lastIncident.recoveredAt = nowIso;
          if (ws.lastIncident.outcome !== "recovered") ws.lastIncident.outcome = "recovered_externally";
        }
      } else {
        if (ws.activeId && ws.lastIncident && !ws.lastIncident.recoveredAt) {
          ws.lastIncident.recoveredAt = nowIso;
          if (ws.lastIncident.outcome !== "recovered") ws.lastIncident.outcome = "recovered_externally";
        }
        if (ws.pendingRecoveryNotice) {
          await trySendRecoveryNotice(ws.pendingRecoveryNotice, nowIso, nowMs);
        }
      }
      resetOutage();
      ws.checkedAt = nowIso;
      ws.state = "healthy";
      saveState();
      const hb = effectiveHeartbeat();
      if (hb.url) {
        const code = await httpSend({ method: "GET", url: hb.url, timeoutMs: 5_000 }).catch(() => 0);
        if (code < 200 || code >= 300) log("Watch heartbeat ping failed.");
      }
      return status();
    }

    // Once held, a proxy that stops answering is no outage while the server itself still says it is held.
    if (probeRes.held || (ws.held && (await liveServerHeld()))) return holdOnPurpose(nowIso);
    endHold();

    // 2. Probe failed. Stand aside while the updater is booting, updating, switching colours or rolling back.
    if (isStandingAside()) {
      log(`Watch: /api/ready did not answer (${probeRes.reason}), standing aside while updater work is running.`);
      if (isMoving()) {
        // The move replaces the server container, so what is known about the old one's boot no longer holds.
        ws.lastStartAt = null;
        ws.bootSeenAt = null;
      }
      ws.checkedAt = nowIso;
      ws.state = "degraded";
      saveState();
      return status();
    }

    ws.consecutiveFails += 1;
    ws.downSince ??= nowIso;
    if (ws.consecutiveFails < cfg.watch.downTicks) {
      log(`Watch: /api/ready failed (${ws.consecutiveFails}/${cfg.watch.downTicks}): ${probeRes.reason}.`);
      ws.checkedAt = nowIso;
      ws.state = "degraded";
      saveState();
      return status();
    }

    // 3. Threshold reached. Start/continue active incident record (clear any stale pending back-up notice).
    if (!ws.activeId) {
      ws.pendingRecoveryNotice = null;
      ws.activeId = `watch-${Math.floor(nowMs / 1000)}-${process.pid}-${++incidentSeq}`;
      ws.lastIncident = {
        id: ws.activeId,
        startedAt: ws.downSince,
        recoveredAt: null,
        cause: "",
        action: "none",
        outcome: "ongoing",
        paged: false,
        alertUndelivered: false,
        evidenceFile: null,
      };
    } else if (!ws.lastIncident) {
      ws.lastIncident = {
        id: ws.activeId,
        startedAt: ws.downSince,
        recoveredAt: null,
        cause: "",
        action: "none",
        outcome: "ongoing",
        paged: ws.activePaged,
        alertUndelivered: false,
        evidenceFile: null,
      };
    }

    // 4. Capture pre-recovery evidence once per outage BEFORE touching any container.
    if (!ws.activeEvidenceTaken) {
      const ev = await captureEvidence(probeRes.reason, nowIso);
      ws.activeEvidenceTaken = true;
      ws.lastIncident.evidenceFile = ev;
    }

    // 5. Already paged and recovery finished: stay quiet (one alert per outage).
    if (ws.activePaged && ws.activeRecoveryDone) {
      ws.checkedAt = nowIso;
      ws.state = "down";
      saveState();
      return status();
    }

    // 6. Database health guard: alert without restarting server or database.
    const dbInfo = await docker.inspectOurs(cfg.swap.dbContainer).catch(() => null);
    const dbHealthy = dbInfo !== null && dbInfo.State.Running === true && dbInfo.State.Health?.Status !== "unhealthy";
    if (!dbHealthy) {
      ws.lastIncident.cause = "db_unhealthy";
      if (!ws.activePaged) {
        if (alertChannel() !== "none" || ws.lastNoChannelLogAt === null || nowMs - ws.lastNoChannelLogAt >= NO_CHANNEL_LOG_THROTTLE_MS) {
          log(`Watch: database container (${cfg.swap.dbContainer}) is down or unhealthy (down since ${ws.downSince}); alerting without restarting server or db.`);
        }
        await deliverDownAlert(
          "Boss Man is down (database unhealthy)",
          `Boss Man has not answered since ${ws.downSince} and the database container (${cfg.swap.dbContainer}) is stopped or unhealthy. ${ws.activeAttempts > 0 ? `The watch tried ${ws.lastIncident.action} earlier in this outage (${ws.activeAttempts}/${cfg.watch.maxAttempts} attempts); it did not touch the database.` : "No server or database restart was attempted."} Check on the host: docker ps -a and docker logs --tail 50 ${cfg.swap.dbContainer}.`,
          nowIso,
          nowMs,
        );
      }
      ws.checkedAt = nowIso;
      ws.state = "down";
      saveState();
      return status();
    }

    // 7. Prune rolling 24h restart history and check recovery budget.
    const cutoff = nowMs - DAY_MS;
    ws.restarts = ws.restarts.filter((ts) => ts >= cutoff);
    let daily = ws.restarts.length;
    const hasRestartBudget = ws.activeAttempts < cfg.watch.maxAttempts && daily < cfg.watch.maxDaily;

    if (!ws.activeRecoveryDone && (hasRestartBudget || ws.waitingBoot)) {
      const rec = await doRecovery(!hasRestartBudget && ws.waitingBoot);
      if (rec.held) return holdOnPurpose(new Date(clock.now()).toISOString());
      // The incident keeps the last thing really done: a later look that touches nothing does not take "restart_server" off the record.
      if (rec.touched || (rec.action !== "none" && ws.lastIncident.action === "none")) ws.lastIncident.action = rec.action;
      if (rec.touched) {
        ws.activeAttempts += 1;
        ws.restarts.push(nowMs);
        daily = ws.restarts.length;
      }
      if (rec.standAside) {
        if (rec.touched) ws.lastIncident.cause = rec.cause;
        if (rec.stillBooting) ws.waitingBoot = true;
        ws.checkedAt = nowIso;
        ws.state = "degraded";
        saveState();
        return status();
      }
      ws.lastIncident.cause = rec.cause || "server_down";
      if (rec.recovered) {
        const recAt = new Date(clock.now()).toISOString();
        const recMs = clock.now();
        log(`Watch: recovered Boss Man (${ws.lastIncident.cause} via ${ws.lastIncident.action}, attempt ${ws.activeAttempts}/${cfg.watch.maxAttempts}).`);
        ws.lastIncident.outcome = "recovered";
        ws.lastIncident.recoveredAt = recAt;
        ws.lastIncident.alertUndelivered = false;
        if (ws.activePaged) {
          ws.lastIncident.paged = true;
          await trySendRecoveryNotice(
            {
              title: "Boss Man is back up",
              body: `Boss Man is answering again at ${recAt} (was down since ${ws.downSince}; recovered automatically via ${ws.lastIncident.action}).`,
              recoveredAt: recAt,
              attempts: 0,
            },
            recAt,
            recMs,
          );
        } else {
          ws.lastIncident.paged = false;
          if (cfg.watch.notifyOnRecovery) {
            await trySendRecoveryNotice(
              {
                title: "Boss Man recovered automatically",
                body: `Boss Man stopped answering at ${ws.downSince} (${ws.lastIncident.cause}) and recovered automatically via ${ws.lastIncident.action} at ${recAt}.`,
                recoveredAt: recAt,
                attempts: 0,
              },
              recAt,
              recMs,
            );
          }
        }
        resetOutage();
        ws.checkedAt = recAt;
        ws.state = "healthy";
        saveState();
        return status();
      }

      if (rec.stillBooting) {
        ws.waitingBoot = true;
        if (!ws.activePaged) ws.lastIncident.outcome = "ongoing";
        log("Watch: server container is still booting within boot grace window; will check again on next tick.");
        ws.checkedAt = nowIso;
        ws.state = "degraded";
        saveState();
        return status();
      }
      ws.waitingBoot = false;

      if (rec.bootGraceExpired && ws.activeAttempts < cfg.watch.maxAttempts && daily < cfg.watch.maxDaily) {
        if (!ws.activePaged) ws.lastIncident.outcome = "ongoing";
        log("Watch: boot grace window elapsed without leader response; will retry recovery on next tick.");
        ws.checkedAt = nowIso;
        ws.state = "down";
        saveState();
        return status();
      }

      if (rec.timedOut || ws.activeAttempts >= cfg.watch.maxAttempts || daily >= cfg.watch.maxDaily) {
        ws.activeRecoveryDone = true;
        if (rec.timedOut) {
          ws.lastIncident.cause = `${ws.lastIncident.cause}_timeout`;
          if (!ws.activePaged) {
            log(`Watch: recovery command timed out (${ws.lastIncident.cause} via ${ws.lastIncident.action}); sending alert.`);
            await deliverDownAlert(
              "Boss Man is down (recovery timed out)",
              `Boss Man has been down since ${ws.downSince} (cause: ${ws.lastIncident.cause}; tried: ${ws.lastIncident.action}, timed out). Check on the host: docker ps -a and docker logs --tail 50.`,
              nowIso,
              nowMs,
            );
          } else {
            ws.lastIncident.outcome = "alerted";
          }
        } else if (!ws.activePaged) {
          log(`Watch: recovery failed (${ws.lastIncident.cause} via ${ws.lastIncident.action}, attempts ${ws.activeAttempts}/${cfg.watch.maxAttempts}, daily ${daily}/${cfg.watch.maxDaily}); sending alert.`);
          await deliverDownAlert(
            "Boss Man is down (recovery failed)",
            `Boss Man has been down since ${ws.downSince} (cause: ${ws.lastIncident.cause}; tried: ${ws.lastIncident.action}, ${ws.activeAttempts}/${cfg.watch.maxAttempts} attempts). Check on the host: docker ps -a and docker logs --tail 50.`,
            nowIso,
            nowMs,
          );
        } else {
          ws.lastIncident.outcome = "alerted";
        }
      } else if (!rec.touched) {
        if (!ws.activePaged) {
          if (alertChannel() !== "none" || ws.lastNoChannelLogAt === null || nowMs - ws.lastNoChannelLogAt >= NO_CHANNEL_LOG_THROTTLE_MS) {
            log(`Watch: recovery refused (${ws.lastIncident.cause}, no container touched); sending alert.`);
          }
          await deliverDownAlert(
            "Boss Man is down (recovery failed)",
            `Boss Man has been down since ${ws.downSince} (cause: ${ws.lastIncident.cause}; ${ws.activeAttempts > 0 ? `tried: ${ws.lastIncident.action}, ${ws.activeAttempts}/${cfg.watch.maxAttempts} attempts` : "no container restart was attempted"}). Check on the host: docker ps -a and docker logs --tail 50.`,
            nowIso,
            nowMs,
          );
        }
      } else {
        if (!ws.activePaged) ws.lastIncident.outcome = "ongoing";
        log(`Watch: recovery attempt ${ws.activeAttempts}/${cfg.watch.maxAttempts} did not restore leader yet; will retry next minute.`);
      }

      ws.checkedAt = nowIso;
      ws.state = "down";
      saveState();
      return status();
    }

    // 8. Recovery budget exhausted or retrying previously undelivered alert.
    ws.activeRecoveryDone = true;
    ws.lastIncident.cause ||= "server_down";
    ws.lastIncident.action ||= "none";
    if (!ws.activePaged) {
      let title = "Boss Man is down (restart cap reached)";
      if (ws.lastIncident.cause.endsWith("_timeout")) title = "Boss Man is down (recovery timed out)";
      else if (ws.lastIncident.cause === "wrong_colour_leading" || ws.lastIncident.cause === "no_live_colour") {
        title = "Boss Man is down (recovery failed)";
      }
      if (alertChannel() !== "none" || ws.lastNoChannelLogAt === null || nowMs - ws.lastNoChannelLogAt >= NO_CHANNEL_LOG_THROTTLE_MS) {
        log(`Watch: alerting without restarting (cause: ${ws.lastIncident.cause}, attempts ${ws.activeAttempts}/${cfg.watch.maxAttempts} outage, ${daily}/${cfg.watch.maxDaily} daily).`);
      }
      await deliverDownAlert(
        title,
        `Boss Man has been down since ${ws.downSince} (cause: ${ws.lastIncident.cause}; ${probeRes.reason}; automatic restarts ${ws.activeAttempts}/${cfg.watch.maxAttempts} this outage, ${daily}/${cfg.watch.maxDaily} in 24h). Check on the host: docker ps -a and docker logs --tail 50.`,
        nowIso,
        nowMs,
      );
    }
    ws.checkedAt = nowIso;
    ws.state = "down";
    saveState();
    return status();
  }

  async function tick(): Promise<WatchStatus> {
    if (ticking) return status();
    ticking = true;
    const p = runTick().finally(() => {
      ticking = false;
      if (activeTickPromise === p) activeTickPromise = null;
    });
    activeTickPromise = p;
    return p;
  }

  function isRecovering(): boolean {
    return recovering;
  }

  /**
   * Resolves once no tick is running; settle and runMove call it before they touch a container. No deadline of its own, on purpose:
   * going ahead beside a live recovery is the very overlap it prevents. It always ends, because every step of a tick has its own limit
   * (60 s for a Docker call, 5 to 10 s for a request, WATCH_RECOVERY_WAIT_SECONDS for the wait) and a real move cuts that wait short.
   */
  async function waitIdle(): Promise<void> {
    while (activeTickPromise) {
      const p = activeTickPromise;
      await p.catch(() => undefined);
    }
  }

  loadState();

  return { tick, status, setAlertRoute, setWatchConfig, loadState, isRecovering, waitIdle };
}

export type Watchman = ReturnType<typeof createWatchman>;
