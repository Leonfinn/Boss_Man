// What the updater is told when the install is made, from its environment (images.env and the compose file, 941b).
// None of it can be changed by a request: the one instruction names a release and nothing else (design section 2).
import path from "node:path";
import { projectName } from "./names.js";

/** A refusal or failure with a stable code and a sentence an owner can read. Nothing in `message` is a secret. */
export class UpdaterError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export type Arch = "amd64" | "arm64";

/** What setup defines for the server colours and the next updater (design section 5, "the colour spec"): the install's own values. */
export type SwapConfig = {
  frontNetwork: string;
  launcherNetwork: string;
  /** The database container the backup runs in. */
  dbContainer: string;
  /** KEY=value pairs the install sets for a server colour (never a secret value: files are mounted, not passed). */
  serverEnv: string[];
  /** Named volumes a colour mounts. */
  serverMounts: { source: string; target: string; readOnly: boolean }[];
  /** Named volumes the next updater mounts (its state and key folders). */
  selfMounts: { source: string; target: string; readOnly: boolean }[];
  /** The updater's own private network (the server calls it there). */
  selfNetwork: string;
  /**
   * The updater's one way out: a dedicated non-internal network attached only to it (release downloads, HEARTBEAT_URL, external
   * alerts). From UPDATER_EGRESS_NETWORK, or worked out from the project's other names when that is unset (BOS-4805); an install may
   * not have it, so a failed join never stops anything.
   */
  egressNetwork: string | null;
  /** This updater's own container name (the next updater takes it over at the hand-over). */
  selfName: string;
  /** BOS-2804: the extra network name the updater answers to (what the server dials), whatever its container is called. */
  selfAlias: string;
  /** BOS-2804: UPDATER_NAME_PROJECT. Set = colours and the launcher are made as `<project>-server-blue`, `<project>-launcher`; null = the old fixed names. */
  nameProject: string | null;
  /** BOS-4820: the compose project this updater belongs to (the name project, else what its two network names agree on), or null. */
  composeProject: string | null;
  /** The Docker socket's path on the host, for the next updater's one bind. */
  socketHostPath: string;
  serverMemory: number;
  serverMemoryReserved: number;
  /** The colour-spec layout this updater builds. A release with a higher installLayout is refused (or updates the updater first). */
  layout: number;
  readySeconds: number;
  handoverSeconds: number;
  soakSeconds: number;
  soakCheckSeconds: number;
  pollSeconds: number;
  soakPollSeconds: number;
  stopGraceSeconds: number;
  handoverCallSeconds: number;
  backupsKeep: number;
  /** BOS-1227 (941c): the launcher and the first start. Null when the install does not define the launcher's spec. */
  helpers: HelpersConfig | null;
};

/** What setup defines for the launcher (design section 5, "The whole release moves"): the same pattern as the server colour's values. */
export type HelpersConfig = {
  launcherName: string;
  /** BOS-2804: the name the server dials the launcher by (the host of launcherUrl); the launcher answers to it under any container name. */
  launcherAlias: string;
  /** KEY=value lines for the launcher (never BOSSMAN_RUNNER_IMAGE / BOSSMAN_NETGUARD_IMAGE: the updater sets those from the release). */
  launcherEnv: string[];
  /** Named volumes the launcher mounts (data, its key folder, the updater's state folder read-only for `release-current`). */
  launcherMounts: { source: string; target: string; readOnly: boolean }[];
  /** Where the updater reaches the launcher, and the file holding the key it sends. */
  launcherUrl: string;
  launcherKeyFile: string;
  launcherMemory: number;
  /** How long a launcher move waits for "a run is starting" to clear, and how often it asks. */
  busyWaitSeconds: number;
  busyPollSeconds: number;
  launcherReadySeconds: number;
  /** First start: the release this install file was made from (digests, no signature check: the install file is the trust). */
  first: { server: string; launcher: string; runner: string; netguard: string } | null;
  dbReadySeconds: number;
};

/** BOS-4040: always-on liveness watchman settings (matching BOS-4025's host-deployer.sh defaults and bounds). */
export type WatchConfig = {
  enabled: boolean;
  /** Consecutive missed probes before evidence capture, bounded repair or alert (default 3, 1..30). */
  downTicks: number;
  /** Seconds to wait for /api/ready as leader after a repair (default 45, 5..300). */
  recoveryWaitSeconds: number;
  /** Max automatic repair attempts per outage (default 2, 0..10). */
  maxAttempts: number;
  /** Max automatic repair attempts in any rolling 24-hour window (default 3, 0..50). */
  maxDaily: number;
  /** Also send a priority-3 notice on silent auto-recovery (default false). */
  notifyOnRecovery: boolean;
  /** Watch tick interval in seconds (default 60, 5..3600). */
  intervalSeconds: number;
  /** Proxy host and port on the private front network (default proxy:3100). */
  proxyHost: string;
  proxyPort: number;
  /** Explicit alert settings from images.env (Tier 1 & Tier 3). */
  ntfyAlertUrl: string | null;
  ntfyAlertTopic: string | null;
  ntfyAlertToken: string | null;
  webhookUrl: string | null;
  /** External dead-man-switch URL pinged only on healthy leader ticks. */
  heartbeatUrl: string | null;
  /** BOS-4180: secret-free warnings for optional watch settings that were invalid and degraded or ignored. */
  warnings: string[];
};

export type Config = {
  /** Present when the install defines the swap's names (compose profile `bluegreen`); without it a move stops at ready-to-swap. */
  swap: SwapConfig | null;
  /** BOS-4040: always-on liveness watchman configuration (active when swap is set and watch.enabled is true). */
  watch: WatchConfig;
  /** The UPDATER_* settings this updater started with: the next updater is given the same ones (section 8). */
  rawEnv: Record<string, string>;
  /** The GitHub repository whose workflow signs releases, `<owner>/<name>`. */
  repo: string;
  /** The registry prefix this install pulls from, e.g. ghcr.io/example. Must be listed in the signed release.json. */
  registry: string;
  /** Where GitHub releases are read from. Only a test changes the default. */
  githubBase: string;
  /** Hosts a release download may be redirected to. Anything else is refused. */
  allowedHosts: string[];
  keyFile: string;
  stateDir: string;
  port: number;
  dockerSock: string;
  /** `key=value`: every container this updater touches carries it, and it refuses any that does not. */
  installLabel: string;
  /** The release the install runs now; a move to an older one is refused. */
  currentVersion: string;
  arch: Arch;
  /** The named volume holding the Claude pack, and the network the pack installer joins to reach npm. */
  packVolume: string;
  network: string;
  /** Prefix of the names of containers the updater creates. */
  namePrefix: string;
  /** TUF mirror for the Sigstore trusted root; unset = the library's default (the public mirror). */
  tufMirror?: string;
  maxReleaseBytes: number;
  fetchTimeoutMs: number;
  packTimeoutMs: number;
};

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REGISTRY_RE = /^[a-z0-9.-]+(:[0-9]+)?\/[a-z0-9._/-]+$/;
const LABEL_RE = /^[A-Za-z0-9_.-]+=[A-Za-z0-9_.-]+$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export const DEFAULT_ALLOWED_HOSTS = ["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"];

export function hostArch(nodeArch: string = process.arch): Arch {
  if (nodeArch === "x64") return "amd64";
  if (nodeArch === "arm64") return "arm64";
  throw new UpdaterError("unsupported_arch", `This machine's processor (${nodeArch}) is not supported: Boss Man publishes amd64 and arm64 images.`);
}

/** Reads the configuration; a missing or malformed value stops the updater at start-up with the name of the setting. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const need = (name: string, re: RegExp, what: string): string => {
    const v = env[name]?.trim();
    if (!v) throw new UpdaterError("config", `${name} is not set (${what}).`);
    if (!re.test(v)) throw new UpdaterError("config", `${name} is not valid (${what}).`);
    return v;
  };
  const num = (name: string, dflt: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return dflt;
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) throw new UpdaterError("config", `${name} must be a whole number above zero.`);
    return n;
  };
  const watchWarnings: string[] = [];
  const optRange = (name: string, label: string, dflt: number, min: number, max: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return dflt;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
      watchWarnings.push(`${label} must be a whole number from ${min} to ${max}; using default (${dflt}).`);
      return dflt;
    }
    return n;
  };
  // "3g" must not read as 0, which means no cap.
  const optBytes = (name: string, label: string, dflt: number): number => {
    const raw = env[name]?.trim().toLowerCase();
    if (!raw) return 0;
    const m = /^(\d+(?:\.\d+)?)([kmg]?)b?$/.exec(raw);
    if (m) return Math.floor(Number(m[1]) * 1024 ** ["", "k", "m", "g"].indexOf(m[2]!));
    watchWarnings.push(`${label} must be a size such as 3g or a number of bytes, or 0 for no cap; using default (${dflt}).`);
    return dflt;
  };
  const optFlag = (name: string, label: string, dflt: boolean): boolean => {
    const raw = env[name]?.trim();
    if (!raw) return dflt;
    // WATCH_ENABLED=false plainly means off: falling back to "on" would leave running what the owner has just turned off.
    if (/^(1|true|yes|on)$/i.test(raw)) return true;
    if (/^(0|false|no|off)$/i.test(raw)) return false;
    watchWarnings.push(`${label} must be 1 (on) or 0 (off); using default (${dflt ? "1" : "0"}).`);
    return dflt;
  };
  const optUrl = (name: string, label: string, disabledNote: string): { value: string | null; invalid: boolean } => {
    const raw = env[name]?.trim();
    if (!raw) return { value: null, invalid: false };
    if (/[\s\x00-\x1f]/.test(raw) || raw.length > 500) {
      watchWarnings.push(`${label} is not a valid http(s) URL; ${disabledNote}.`);
      return { value: null, invalid: true };
    }
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      watchWarnings.push(`${label} is not a valid http(s) URL; ${disabledNote}.`);
      return { value: null, invalid: true };
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      watchWarnings.push(`${label} must start with http:// or https://; ${disabledNote}.`);
      return { value: null, invalid: true };
    }
    return { value: raw, invalid: false };
  };
  const optTopic = (name: string, label: string): { value: string | null; invalid: boolean } => {
    const raw = env[name]?.trim();
    if (!raw) return { value: null, invalid: false };
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(raw)) {
      watchWarnings.push(`${label} must be 1 to 64 letters, digits, - or _; explicit ntfy alerts were disabled.`);
      return { value: null, invalid: true };
    }
    return { value: raw, invalid: false };
  };
  const optToken = (name: string, label: string): { value: string | null; invalid: boolean } => {
    const raw = env[name]?.trim();
    if (!raw) return { value: null, invalid: false };
    if (/[\r\n\x00-\x1f]/.test(raw) || raw.length > 500) {
      watchWarnings.push(`${label} is not a valid token; explicit ntfy alerts were disabled.`);
      return { value: null, invalid: true };
    }
    return { value: raw, invalid: false };
  };
  const repo = need("UPDATER_REPO", REPO_RE, "the GitHub repository, like owner/name");
  const registry = need("UPDATER_REGISTRY", REGISTRY_RE, "the registry and namespace, like ghcr.io/example").toLowerCase();
  const installLabel = need("UPDATER_INSTALL_LABEL", LABEL_RE, "key=value carried by this install's containers");
  const currentVersion = need("UPDATER_CURRENT_VERSION", /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$/, "the release this install runs, like 0.1.0-beta.1");
  const githubBase = (env["UPDATER_GITHUB_BASE"]?.trim() || "https://github.com").replace(/\/$/, "");
  const extraHosts = (env["UPDATER_ALLOWED_HOSTS"] ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  const stateDir = env["UPDATER_STATE_DIR"]?.trim() || "/state";
  const lines = (name: string): string[] => (env[name] ?? "").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const mounts = (name: string) =>
    lines(name).map((l) => {
      const [source = "", target = "", mode] = l.split(":");
      if (!NAME_RE.test(source) || !/^\/[A-Za-z0-9_./-]+$/.test(target) || (mode !== undefined && mode !== "ro")) throw new UpdaterError("config", `${name} has a line that is not volume:/path or volume:/path:ro.`);
      return { source, target, readOnly: mode === "ro" };
    });
  let swap: SwapConfig | null = null;
  // BOS-2804: a compose project name (lower-case letters, digits, hyphen, underscore), or unset for the old fixed names.
  const nameProjectRaw = env["UPDATER_NAME_PROJECT"]?.trim() || "";
  if (nameProjectRaw && !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(nameProjectRaw)) throw new UpdaterError("config", "UPDATER_NAME_PROJECT is not valid (the compose project name: lower-case letters, digits, - and _).");
  const nameProject = nameProjectRaw || null;
  if (env["UPDATER_FRONT_NETWORK"]?.trim()) {
    const serverEnv = lines("UPDATER_SPEC_ENV");
    for (const l of serverEnv) {
      if (!/^[A-Z][A-Z0-9_]*=/.test(l)) throw new UpdaterError("config", "UPDATER_SPEC_ENV has a line that is not KEY=value.");
      if (/^BOSSMAN_(IMAGE_INSTALL|RELEASE_REPO|VERSION)=/.test(l)) throw new UpdaterError("config", "UPDATER_SPEC_ENV must not set BOSSMAN_IMAGE_INSTALL, BOSSMAN_RELEASE_REPO or BOSSMAN_VERSION: the updater sets them for each colour from the release it makes.");
      if (/^BOSSMAN_(COLOUR|ROLE)=/.test(l)) throw new UpdaterError("config", "UPDATER_SPEC_ENV must not set BOSSMAN_COLOUR or BOSSMAN_ROLE: the updater sets them for each colour.");
    }
    const egressRaw = env["UPDATER_EGRESS_NETWORK"]?.trim() || "";
    let egressNetwork: string | null = null;
    if (egressRaw) {
      if (NAME_RE.test(egressRaw)) {
        egressNetwork = egressRaw;
      } else {
        watchWarnings.push("UPDATER_EGRESS_NETWORK is not a valid Docker network name and was ignored.");
      }
    }
    const frontNetwork = need("UPDATER_FRONT_NETWORK", NAME_RE, "the private network the proxy and the colours share");
    const selfNetwork = need("UPDATER_SELF_NETWORK", NAME_RE, "the updater's own network");
    // Compose calls a project's networks <project>_<name>; two of them must agree on the project before it is taken from them.
    const fromNetworks = /^(.+)_updater$/.exec(selfNetwork)?.[1];
    const networkProject = fromNetworks && frontNetwork === `${fromNetworks}_front` ? fromNetworks : null;
    // BOS-4805: an updater made by an older one keeps that one's settings, which may not name the way out.
    if (!egressNetwork && networkProject) egressNetwork = `${networkProject}_egress`;
    swap = {
      frontNetwork,
      launcherNetwork: need("UPDATER_LAUNCHER_NETWORK", NAME_RE, "the network the server shares with the launcher"),
      dbContainer: need("UPDATER_DB_CONTAINER", NAME_RE, "the database container's name"),
      serverEnv,
      serverMounts: mounts("UPDATER_SPEC_MOUNTS"),
      selfMounts: mounts("UPDATER_SELF_MOUNTS"),
      selfNetwork,
      egressNetwork,
      selfName: env["UPDATER_SELF_NAME"]?.trim() || projectName(nameProject, "updater"),
      selfAlias: env["UPDATER_SELF_ALIAS"]?.trim() || "updater",
      nameProject,
      composeProject: nameProject ?? networkProject,
      socketHostPath: env["UPDATER_DOCKER_SOCK_HOST"]?.trim() || "/var/run/docker.sock",
      serverMemory: optBytes("UPDATER_SERVER_MEMORY", "BOSSMAN_SERVER_MEMORY_BYTES", 3 * 1024 ** 3),
      serverMemoryReserved: Number(env["UPDATER_SERVER_MEMORY_RESERVED"] || 0) || 0,
      layout: num("UPDATER_LAYOUT", 2),
      readySeconds: num("UPDATER_READY_SECONDS", 120),
      handoverSeconds: num("UPDATER_HANDOVER_SECONDS", 30),
      soakSeconds: num("UPDATER_SOAK_SECONDS", 900),
      soakCheckSeconds: num("UPDATER_SOAK_CHECK_SECONDS", 60),
      pollSeconds: num("UPDATER_POLL_SECONDS", 2),
      soakPollSeconds: num("UPDATER_SOAK_POLL_SECONDS", 10),
      stopGraceSeconds: num("UPDATER_STOP_GRACE_SECONDS", 60),
      handoverCallSeconds: num("UPDATER_HANDOVER_CALL_SECONDS", 60),
      backupsKeep: num("UPDATER_BACKUPS_KEEP", 3),
      helpers: null,
    };
    if (lines("UPDATER_LAUNCHER_MOUNTS").length > 0) {
      const launcherEnv = lines("UPDATER_LAUNCHER_ENV");
      for (const l of launcherEnv) {
        if (!/^[A-Z][A-Z0-9_]*=/.test(l)) throw new UpdaterError("config", "UPDATER_LAUNCHER_ENV has a line that is not KEY=value.");
        if (/^BOSSMAN_(RUNNER|NETGUARD)_IMAGE=/.test(l)) throw new UpdaterError("config", "UPDATER_LAUNCHER_ENV must not set the runner or guard image: the updater sets them from the release.");
        // BOSSMAN_INSTALL_LABEL is allowed here: install files from BOS-2803 carry it, and the updater appends its own (equal) value last.
        if (/^BOSSMAN_CLAUDE_PACK_VOLUME=/.test(l)) throw new UpdaterError("config", "UPDATER_LAUNCHER_ENV must not set the pack volume: the updater sets it from its own settings.");
      }
      const dg = (name: string) => {
        const v = env[name]?.trim();
        if (v && !/^sha256:[0-9a-f]{64}$/.test(v)) throw new UpdaterError("config", `${name} must be sha256: followed by 64 lower-case hex characters.`);
        return v;
      };
      const f = { server: dg("UPDATER_FIRST_SERVER_DIGEST"), launcher: dg("UPDATER_FIRST_LAUNCHER_DIGEST"), runner: dg("UPDATER_FIRST_RUNNER_DIGEST"), netguard: dg("UPDATER_FIRST_NETGUARD_DIGEST") };
      const launcherUrl = (env["UPDATER_LAUNCHER_URL"]?.trim() || "http://launcher:3105").replace(/\/$/, "");
      let launcherAlias = "launcher";
      try {
        launcherAlias = new URL(launcherUrl).hostname || "launcher";
      } catch {
        throw new UpdaterError("config", "UPDATER_LAUNCHER_URL is not a URL.");
      }
      swap.helpers = {
        launcherName: env["UPDATER_LAUNCHER_NAME"]?.trim() || projectName(nameProject, "launcher"),
        launcherAlias,
        launcherEnv,
        launcherMounts: mounts("UPDATER_LAUNCHER_MOUNTS"),
        launcherUrl,
        launcherKeyFile: env["UPDATER_LAUNCHER_KEY_FILE"]?.trim() || "/run/launcher/key",
        launcherMemory: Number(env["UPDATER_LAUNCHER_MEMORY"] || 0) || 128 * 1024 * 1024,
        busyWaitSeconds: num("UPDATER_BUSY_WAIT_SECONDS", 600),
        busyPollSeconds: num("UPDATER_BUSY_POLL_SECONDS", 10),
        launcherReadySeconds: num("UPDATER_LAUNCHER_READY_SECONDS", 60),
        first: f.server && f.launcher && f.runner && f.netguard ? { server: f.server, launcher: f.launcher, runner: f.runner, netguard: f.netguard } : null,
        dbReadySeconds: num("UPDATER_DB_READY_SECONDS", 120),
      };
    }
  }
  const proxyHostRaw = env["UPDATER_PROXY_HOST"]?.trim() || "proxy";
  let proxyHost = "proxy";
  if (NAME_RE.test(proxyHostRaw)) {
    proxyHost = proxyHostRaw;
  } else {
    watchWarnings.push("UPDATER_PROXY_HOST is not a valid host name; using default (proxy).");
  }
  const ntfyUrlRes = optUrl("UPDATER_NTFY_ALERT_URL", "NTFY_ALERT_URL (UPDATER_NTFY_ALERT_URL)", "explicit ntfy alerts were disabled");
  const ntfyTopicRes = optTopic("UPDATER_NTFY_ALERT_TOPIC", "NTFY_ALERT_TOPIC (UPDATER_NTFY_ALERT_TOPIC)");
  const ntfyTokenRes = optToken("UPDATER_NTFY_ALERT_TOKEN", "NTFY_ALERT_TOKEN (UPDATER_NTFY_ALERT_TOKEN)");
  const ntfyExplicitInvalid = ntfyUrlRes.invalid || ntfyTopicRes.invalid || ntfyTokenRes.invalid;
  const webhookRes = optUrl("UPDATER_WEBHOOK_URL", "WEBHOOK_URL (UPDATER_WEBHOOK_URL)", "webhook alerts were disabled");
  const heartbeatRes = optUrl("UPDATER_HEARTBEAT_URL", "HEARTBEAT_URL (UPDATER_HEARTBEAT_URL)", "outside heartbeat pings were disabled");
  const watch: WatchConfig = {
    enabled: optFlag("UPDATER_WATCH_ENABLED", "WATCH_ENABLED (UPDATER_WATCH_ENABLED)", true),
    downTicks: optRange("UPDATER_WATCH_DOWN_TICKS", "WATCH_DOWN_TICKS (UPDATER_WATCH_DOWN_TICKS)", 3, 1, 30),
    recoveryWaitSeconds: optRange("UPDATER_WATCH_RECOVERY_WAIT_SECONDS", "WATCH_RECOVERY_WAIT_SECONDS (UPDATER_WATCH_RECOVERY_WAIT_SECONDS)", 45, 5, 300),
    maxAttempts: optRange("UPDATER_WATCH_MAX_ATTEMPTS", "WATCH_MAX_ATTEMPTS (UPDATER_WATCH_MAX_ATTEMPTS)", 2, 0, 10),
    maxDaily: optRange("UPDATER_WATCH_MAX_DAILY", "WATCH_MAX_DAILY (UPDATER_WATCH_MAX_DAILY)", 3, 0, 50),
    notifyOnRecovery: optFlag("UPDATER_WATCH_NOTIFY_ON_RECOVERY", "WATCH_NOTIFY_ON_RECOVERY (UPDATER_WATCH_NOTIFY_ON_RECOVERY)", false),
    intervalSeconds: optRange("UPDATER_WATCH_INTERVAL_SECONDS", "WATCH_INTERVAL_SECONDS (UPDATER_WATCH_INTERVAL_SECONDS)", 60, 5, 3600),
    proxyHost,
    proxyPort: optRange("UPDATER_PROXY_PORT", "UPDATER_PROXY_PORT", 3100, 1, 65535),
    ntfyAlertUrl: ntfyExplicitInvalid ? null : ntfyUrlRes.value,
    ntfyAlertTopic: ntfyExplicitInvalid ? null : ntfyTopicRes.value,
    ntfyAlertToken: ntfyExplicitInvalid ? null : ntfyTokenRes.value,
    webhookUrl: webhookRes.value,
    heartbeatUrl: heartbeatRes.value,
    warnings: watchWarnings,
  };
  return {
    swap,
    watch,
    rawEnv: Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[0].startsWith("UPDATER_") && typeof e[1] === "string")),
    repo,
    registry,
    githubBase,
    allowedHosts: [...DEFAULT_ALLOWED_HOSTS, ...extraHosts],
    keyFile: env["UPDATER_KEY_FILE"]?.trim() || "/run/updater/key",
    stateDir: path.resolve(stateDir),
    port: num("UPDATER_PORT", 3106),
    dockerSock: env["UPDATER_DOCKER_SOCK"]?.trim() || "/var/run/docker.sock",
    installLabel,
    currentVersion,
    arch: hostArch(env["UPDATER_ARCH"]?.trim() === "amd64" ? "x64" : env["UPDATER_ARCH"]?.trim() || process.arch),
    packVolume: need("UPDATER_PACK_VOLUME", NAME_RE, "the named volume holding the Claude pack"),
    network: need("UPDATER_NETWORK", NAME_RE, "the network the pack installer joins"),
    namePrefix: need("UPDATER_NAME_PREFIX", NAME_RE, "the start of the names of containers the updater creates"),
    tufMirror: env["UPDATER_TUF_MIRROR"]?.trim() || undefined,
    maxReleaseBytes: num("UPDATER_MAX_RELEASE_BYTES", 256 * 1024),
    fetchTimeoutMs: num("UPDATER_FETCH_TIMEOUT_MS", 30_000),
    packTimeoutMs: num("UPDATER_PACK_TIMEOUT_MS", 15 * 60_000),
  };
}
