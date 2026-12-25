// Always-on liveness watchman for ready-made images installs (BOS-4040).
// Copies BOS-4025's rules, limits, evidence redaction and alert wording from scripts/host-deployer.sh into the updater,
// using only the existing allow-listed Docker calls (no new container, no new Docker socket mount, zero new ALLOWED_CALLS).
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { UpdaterError, type Config, type SwapConfig } from "./config.js";
import type { ContainerInfo, Docker } from "./docker.js";
import { findLaunchers } from "./helpers.js";
import { frontAlias, LIVE_ALIAS, otherColour, type Colour } from "./spec.js";
import { RUNNING_STAGES, type StateStore } from "./state.js";
import { bareName, findColours, httpProbe, realClock, type Clock, type Colours, type Probe } from "./swap.js";

/** Hard ceiling per evidence file (256 KiB per file, 512 KiB across current + rotated prev), matching BOS-4025. */
export const MAX_EVIDENCE_BYTES = 256 * 1024;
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

/** Secret-free watchman status included in GET /status (matches BOS-4025's outbox/watch.json shape). */
export type WatchStatus = {
  version: 1;
  enabled: boolean;
  checkedAt: string | null;
  state: WatchStateName;
  consecutiveFails: number;
  alertChannel: WatchAlertChannel;
  heartbeatConfigured: boolean;
  downSince: string | null;
  pausedUntil: string | null;
  lastIncident: WatchIncident | null;
  /** Present only while this copy is held on purpose, in plain words. */
  heldOnPurpose?: string;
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
  held: false,
});

/** BOS-4025 redaction patterns: strips bearer/basic headers, tokens, passwords, API keys, and URL credentials. */
export function redactEvidence(text: string): string {
  return text
    .replace(/(authorization[=: ]+)(bearer|basic)[ ]+[^ \r\n]+/gi, "$1[redacted]")
    .replace(/(bearer[ ]+)[^ \r\n]+/gi, "$1[redacted]")
    .replace(/((?:token|secret|password|passwd|api[_-]?key|authorization|bearer|credential)[A-Za-z0-9_-]*[=: ]+)[^ \r\n]+/gi, "$1[redacted]")
    .replace(/(?:tk_[a-z0-9]{29}|ghp_|github_pat_|sk-|xox[bp]-)[A-Za-z0-9_-]*/g, "[redacted]")
    .replace(/(https?:\/\/)[^/@ \r\n]+@/g, "$1[redacted]@");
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

export function createWatchman(deps: WatchDeps) {
  const { cfg, docker, state } = deps;
  const clock: Clock = deps.clock ?? realClock;
  const probe: Probe = deps.probe ?? httpProbe;
  const proxyProbe: ProxyProbe = deps.proxyProbe ?? (() => probeProxyHttp(cfg.watch.proxyHost, cfg.watch.proxyPort));
  const httpSend: HttpSend = deps.httpSend ?? defaultHttpSend;
  const log = deps.log ?? ((m: string) => console.log(`[updater] ${m}`));

  const stateFile = path.join(cfg.stateDir, "watch-state.json");
  const ntfyFile = path.join(cfg.stateDir, "watch-ntfy.json");
  const evidenceFile = path.join(cfg.stateDir, "watch-evidence.log");
  const evidencePrevFile = path.join(cfg.stateDir, "watch-evidence.prev.log");

  let ws: PersistedWatchState = emptyWatchState();
  let incidentSeq = 0;
  let ticking = false;

  function loadState() {
    try {
      if (!isRegularFile(stateFile)) return;
      const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as Partial<PersistedWatchState>;
      if (!parsed || typeof parsed !== "object") return;
      ws = {
        ...emptyWatchState(),
        ...parsed,
        consecutiveFails: typeof parsed.consecutiveFails === "number" && parsed.consecutiveFails >= 0 ? Math.trunc(parsed.consecutiveFails) : 0,
        activeAttempts: typeof parsed.activeAttempts === "number" && parsed.activeAttempts >= 0 ? Math.trunc(parsed.activeAttempts) : 0,
        restarts: Array.isArray(parsed.restarts) ? parsed.restarts.filter((x): x is number => typeof x === "number" && Number.isFinite(x)) : [],
        state: parsed.state === "healthy" || parsed.state === "degraded" || parsed.state === "down" || parsed.state === "paused" ? parsed.state : "degraded",
        held: parsed.held === true,
      };
    } catch {
      ws = emptyWatchState();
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
    if (!input.ntfy) {
      try {
        rmSync(ntfyFile, { force: true });
      } catch {
        /* ignore */
      }
      return;
    }
    const record: SyncedNtfyRoute = {
      url: input.ntfy.url,
      topic: input.ntfy.topic,
      token: input.ntfy.token,
      updatedAt: new Date(clock.now()).toISOString(),
    };
    writeAtomicPrivate(ntfyFile, JSON.stringify(record, null, 2));
  }

  function alertChannel(): WatchAlertChannel {
    if (cfg.watch.ntfyAlertUrl) return "ntfy_url";
    const synced = readSyncedNtfy();
    if (synced) {
      try {
        const host = new URL(synced.url).hostname.toLowerCase();
        return host === "ntfy" ? "ntfy_local" : "ntfy_url";
      } catch {
        return "ntfy_url";
      }
    }
    if (cfg.watch.webhookUrl) return "webhook";
    return "none";
  }

  function status(): WatchStatus {
    return {
      version: 1,
      enabled: cfg.watch.enabled,
      checkedAt: ws.checkedAt,
      state: cfg.watch.enabled ? ws.state : "paused",
      consecutiveFails: ws.consecutiveFails,
      alertChannel: alertChannel(),
      heartbeatConfigured: !!cfg.watch.heartbeatUrl,
      downSince: ws.downSince,
      pausedUntil: null,
      lastIncident: ws.lastIncident ? { ...ws.lastIncident } : null,
      ...(cfg.watch.enabled && ws.held ? { heldOnPurpose: HELD_ON_PURPOSE_WORDS } : {}),
    };
  }

  function isStandingAside(): boolean {
    if (deps.isBusy?.()) return true;
    if (RUNNING_STAGES.includes(state.get().stage)) return true;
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

  async function sendAlert(kind: "watch_down" | "watch_recovered", title: string, priority: "5" | "3", tags: string, body: string, nowIso: string): Promise<boolean> {
    let sent = false;
    // Tier 1: explicit NTFY_ALERT_URL from images.env
    if (cfg.watch.ntfyAlertUrl) {
      const targetUrl = cfg.watch.ntfyAlertTopic
        ? `${cfg.watch.ntfyAlertUrl.replace(/\/+$/, "")}/${cfg.watch.ntfyAlertTopic}`
        : cfg.watch.ntfyAlertUrl;
      if (await sendNtfy(targetUrl, cfg.watch.ntfyAlertToken, title, priority, tags, body)) {
        sent = true;
      } else {
        log("Watch alert via NTFY_ALERT_URL failed.");
      }
    } else {
      // Tier 2: synced Settings -> Notifications route
      const synced = readSyncedNtfy();
      if (synced) {
        const targetUrl = `${synced.url.replace(/\/+$/, "")}/${synced.topic}`;
        if (await sendNtfy(targetUrl, synced.token, title, priority, tags, body)) {
          sent = true;
        } else {
          log("Watch alert via synced ntfy route failed.");
        }
      }
    }
    // Tier 3: optional WEBHOOK_URL (in addition to ntfy or standalone)
    if (cfg.watch.webhookUrl) {
      const payload = JSON.stringify({ result: kind, message: `${title}: ${body}`, from_commit: "", to_commit: "", at: nowIso });
      const code = await httpSend({
        method: "POST",
        url: cfg.watch.webhookUrl,
        headers: { "Content-Type": "application/json" },
        body: payload,
        timeoutMs: 10_000,
      }).catch(() => 0);
      if (code >= 200 && code < 300) {
        sent = true;
      } else {
        log("Watch alert via WEBHOOK_URL failed.");
      }
    }
    return sent;
  }

  async function deliverDownAlert(title: string, body: string, nowIso: string) {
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
      log(`Watch: alert delivery failed across all configured channels (channel=${alertChannel()}); will retry on next tick.`);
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
          for (const line of rawLogs.split(/\r?\n/)) {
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

  async function waitProxyLeader(seconds: number): Promise<"leader" | "held" | "timeout"> {
    const end = clock.now() + seconds * 1000;
    const pollMs = Math.max(1, cfg.swap.pollSeconds) * 1000;
    for (;;) {
      const r = await proxyProbe();
      if (r.ok) return "leader";
      if (r.held) return "held";
      if (clock.now() >= end) return "timeout";
      await clock.sleep(Math.min(pollMs, Math.max(1, end - clock.now())));
    }
  }

  async function promoteIfStandby(colour: Colour, containerName: string, seconds: number): Promise<"leader" | "promoted" | "wrong_colour_leading" | "held" | "timeout"> {
    const end = clock.now() + seconds * 1000;
    const pollMs = Math.max(1, cfg.swap.pollSeconds) * 1000;
    const other = otherColour(colour);
    for (;;) {
      const r = await probe(frontAlias(colour));
      if (r?.ok && r.role === "leader") return "leader";
      if (isHeld(r)) return "held";
      if (r?.ok && r.role === "standby") {
        const otherR = await probe(frontAlias(other));
        if (otherR?.ok && otherR.role === "leader") return "wrong_colour_leading";
        log(`Watch: ${containerName} started in standby; sending SIGUSR2 to promote it.`);
        await docker.signal(containerName, "SIGUSR2");
        return "promoted";
      }
      if (clock.now() >= end) return "timeout";
      await clock.sleep(Math.min(pollMs, Math.max(1, end - clock.now())));
    }
  }

  type RecoveryResult = { standAside?: boolean; held?: boolean; cause: string; action: string; recovered: boolean; timedOut?: boolean };
  const HELD: RecoveryResult = { held: true, cause: "", action: "none", recovered: false };

  async function doRecovery(): Promise<RecoveryResult> {
    if (isStandingAside()) return { standAside: true, cause: "", action: "none", recovered: false };
    let cause = "";
    let action = "none";
    try {
      // 1. Check proxy container first
      const proxies = await docker.listByLabel("com.docker.compose.service=proxy").catch(() => []);
      const proxy = proxies[0];
      if (proxy && proxy.State.Running !== true) {
        const proxyName = bareName(proxy);
        cause = "proxy_stopped";
        action = "start_proxy";
        log(`Watch: ${proxyName} is not running; starting proxy.`);
        await docker.start(proxyName);
        await clock.sleep(Math.max(1, cfg.swap.pollSeconds) * 1000);
        const after = await proxyProbe();
        if (after.ok) return { cause, action, recovered: true };
        if (after.held) return HELD;
      }

      // 2. Resolve live server colour (even if exited)
      const cols = await findColours(docker);
      const live = resolveLiveColour(cols, cfg.swap.frontNetwork, state.get().live);
      if (!live) return { cause: "no_live_colour", action: "none", recovered: false };
      const other = otherColour(live);
      const liveContainer = cols[live]!;
      const liveName = bareName(liveContainer);

      if (liveContainer.State.Running !== true) {
        cause = "server_exited";
        action = "start_server";
        log(`Watch: ${liveName} is not running; starting ${liveName}.`);
        await docker.start(liveName);
        const promo = await promoteIfStandby(live, liveName, cfg.watch.recoveryWaitSeconds);
        if (promo === "held") return HELD;
        if (promo === "wrong_colour_leading") {
          log(`Watch: ${liveName} is standby while ${other} is leader; refusing to promote a second leader.`);
          return { cause: "wrong_colour_leading", action, recovered: false };
        }
      } else {
        const liveReady = await probe(frontAlias(live));
        if (isHeld(liveReady)) return HELD;
        if (liveReady?.ok && liveReady.role === "standby") {
          const otherReady = await probe(frontAlias(other));
          if (otherReady?.ok && otherReady.role === "leader") {
            log(`Watch: ${liveName} is standby while ${other} is leader; refusing to promote a second leader.`);
            return { cause: "wrong_colour_leading", action: "none", recovered: false };
          }
          cause = "stuck_in_standby";
          action = "promote_standby";
          log(`Watch: ${liveName} is running in standby; sending SIGUSR2 to promote it.`);
          await docker.signal(liveName, "SIGUSR2");
        } else {
          cause = "server_unresponsive";
          action = "restart_server";
          log(`Watch: ${liveName} is running but unresponsive; restarting ${liveName}.`);
          await docker.stop(liveName, cfg.swap.stopGraceSeconds);
          await docker.start(liveName);
          const promo = await promoteIfStandby(live, liveName, cfg.watch.recoveryWaitSeconds);
          if (promo === "held") return HELD;
          if (promo === "wrong_colour_leading") {
            log(`Watch: ${liveName} is standby while ${other} is leader; refusing to promote a second leader.`);
            return { cause: "wrong_colour_leading", action, recovered: false };
          }
        }
      }

      const waited = await waitProxyLeader(cfg.watch.recoveryWaitSeconds);
      if (waited === "held") return HELD;
      return { cause, action, recovered: waited === "leader" };
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      const timedOut = /did not answer|timeout|timed out/i.test(msg);
      log(`Watch: recovery error (${cause || "server_down"} via ${action}): ${msg.slice(0, 200)}`);
      return { cause: cause || "server_down", action, recovered: false, timedOut };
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
  }

  async function liveServerHeld(): Promise<boolean> {
    const cols = await findColours(docker).catch(() => null);
    const live = cols && resolveLiveColour(cols, cfg.swap.frontNetwork, state.get().live);
    return !!live && isHeld(await probe(frontAlias(live)));
  }

  /** Held on purpose: no alert, no "back up" notice and no heartbeat; an open outage is dropped unreported. */
  function holdOnPurpose(nowIso: string): WatchStatus {
    if (!ws.held) log(`Watch: ${HELD_ON_PURPOSE_WORDS}`);
    if (ws.activeId) ws.lastIncident = null;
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

  async function tick(): Promise<WatchStatus> {
    if (ticking) return status();
    ticking = true;
    try {
      const nowMs = clock.now();
      const nowIso = new Date(nowMs).toISOString();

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
          const sent = await sendAlert(
            "watch_recovered",
            "Boss Man is back up",
            "3",
            "white_check_mark",
            `Boss Man is answering again at ${nowIso} (was down since ${ws.downSince ?? "unknown"}).`,
            nowIso,
          );
          if (!sent) log("Watch: back-up notice could not be delivered.");
          if (ws.lastIncident) {
            ws.lastIncident.recoveredAt = nowIso;
            if (ws.lastIncident.outcome !== "recovered") ws.lastIncident.outcome = "recovered_externally";
          }
        } else if (ws.activeId && ws.lastIncident && !ws.lastIncident.recoveredAt) {
          ws.lastIncident.recoveredAt = nowIso;
          if (ws.lastIncident.outcome !== "recovered") ws.lastIncident.outcome = "recovered_externally";
        }
        resetOutage();
        ws.checkedAt = nowIso;
        ws.state = "healthy";
        saveState();
        if (cfg.watch.heartbeatUrl) {
          const code = await httpSend({ method: "GET", url: cfg.watch.heartbeatUrl, timeoutMs: 5_000 }).catch(() => 0);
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

      // 3. Threshold reached. Start/continue active incident record.
      if (!ws.activeId) {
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
        ws.lastIncident.action = "none";
        if (!ws.activePaged) {
          log(`Watch: database container (${cfg.swap.dbContainer}) is down or unhealthy (down since ${ws.downSince}); alerting without restarting server or db.`);
          await deliverDownAlert(
            "Boss Man is down (database unhealthy)",
            `Boss Man has not answered since ${ws.downSince} and the database container (${cfg.swap.dbContainer}) is stopped or unhealthy. No server or database restart was attempted. Check on the host: docker ps -a and docker logs --tail 50 ${cfg.swap.dbContainer}.`,
            nowIso,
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

      if (!ws.activeRecoveryDone && ws.activeAttempts < cfg.watch.maxAttempts && daily < cfg.watch.maxDaily) {
        const rec = await doRecovery();
        if (rec.held) return holdOnPurpose(new Date(clock.now()).toISOString());
        if (rec.standAside) {
          ws.checkedAt = nowIso;
          ws.state = "degraded";
          saveState();
          return status();
        }
        ws.lastIncident.cause = rec.cause || "server_down";
        ws.lastIncident.action = rec.action || "none";
        if (rec.action !== "none") {
          ws.activeAttempts += 1;
          ws.restarts.push(nowMs);
          daily = ws.restarts.length;
        }
        if (rec.recovered) {
          const recAt = new Date(clock.now()).toISOString();
          log(`Watch: recovered Boss Man (${ws.lastIncident.cause} via ${ws.lastIncident.action}, attempt ${ws.activeAttempts}/${cfg.watch.maxAttempts}).`);
          ws.lastIncident.outcome = "recovered";
          ws.lastIncident.recoveredAt = recAt;
          ws.lastIncident.alertUndelivered = false;
          if (ws.activePaged) {
            ws.lastIncident.paged = true;
            const sent = await sendAlert(
              "watch_recovered",
              "Boss Man is back up",
              "3",
              "white_check_mark",
              `Boss Man is answering again at ${recAt} (was down since ${ws.downSince}; recovered automatically via ${ws.lastIncident.action}).`,
              recAt,
            );
            if (!sent) log("Watch: back-up notice could not be delivered.");
          } else {
            ws.lastIncident.paged = false;
            if (cfg.watch.notifyOnRecovery) {
              const sent = await sendAlert(
                "watch_recovered",
                "Boss Man recovered automatically",
                "3",
                "white_check_mark",
                `Boss Man stopped answering at ${ws.downSince} (${ws.lastIncident.cause}) and recovered automatically via ${ws.lastIncident.action} at ${recAt}.`,
                recAt,
              );
              if (!sent) log("Watch: auto-recovery notice could not be delivered.");
            }
          }
          resetOutage();
          ws.checkedAt = recAt;
          ws.state = "healthy";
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
            );
          } else {
            ws.lastIncident.outcome = "alerted";
          }
        } else if (rec.action === "none") {
          if (!ws.activePaged) {
            log(`Watch: recovery refused (${ws.lastIncident.cause}, no container touched); sending alert.`);
            await deliverDownAlert(
              "Boss Man is down (recovery failed)",
              `Boss Man has been down since ${ws.downSince} (cause: ${ws.lastIncident.cause}; no container restart was attempted). Check on the host: docker ps -a and docker logs --tail 50.`,
              nowIso,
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
        log(`Watch: alerting without restarting (cause: ${ws.lastIncident.cause}, attempts ${ws.activeAttempts}/${cfg.watch.maxAttempts} outage, ${daily}/${cfg.watch.maxDaily} daily).`);
        await deliverDownAlert(
          title,
          `Boss Man has been down since ${ws.downSince} (cause: ${ws.lastIncident.cause}; ${probeRes.reason}; automatic restarts ${ws.activeAttempts}/${cfg.watch.maxAttempts} this outage, ${daily}/${cfg.watch.maxDaily} in 24h). Check on the host: docker ps -a and docker logs --tail 50.`,
          nowIso,
        );
      }
      ws.checkedAt = nowIso;
      ws.state = "down";
      saveState();
      return status();
    } finally {
      ticking = false;
    }
  }

  loadState();

  return { tick, status, setAlertRoute, loadState };
}

export type Watchman = ReturnType<typeof createWatchman>;
