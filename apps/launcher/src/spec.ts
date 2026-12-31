// The one container the launcher knows how to make (R55). Nothing here comes from a request:
// the slug picks the company's folder and the container's name, and everything else is fixed
// or set by the launcher's own environment when it starts.
import { createHash } from "node:crypto";
import path from "node:path";

export const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * BOS-4089: a per-company record's own entry for `slug`, or undefined. A plain `rec[slug]` reads Object.prototype for a company
 * slugged "constructor" (the one Object.prototype name SLUG allows) and would size it from a built-in function.
 */
export function ownEntry<T>(rec: Record<string, T> | undefined, slug: string): T | undefined {
  return rec && Object.hasOwn(rec, slug) ? rec[slug] : undefined;
}
export const LABEL = "boss-man.launcher";
export const COMPANY_LABEL = "boss-man.company";
/** The network guard (BOS-324): a sidecar in each runner's network namespace that blocks private networks. */
export const NETGUARD_IMAGE = "boss-man-netguard:current";
export const NETGUARD_LABEL = "boss-man.netguard";
/** The folders a runner keeps between restarts, and where the runner sees them. */
export const MOUNTS = [
  ["workspaces", "/home/node/workspaces"],
  ["runner-data", "/home/node/runner-data"],
  ["claude", "/home/node/.claude"],
  ["opencode", "/home/node/.local/share/opencode"],
] as const;
/**
 * The Claude pack's named volume, mounted read-only into every runner (DR-050, BOS-972). The installer
 * (claude-pack.ts) fills it before the runner starts; a runner on an empty/not-ready pack reports Claude
 * absent. Named, not a company folder, so all runners of a stack share one install and none may write it.
 */
export const CLAUDE_PACK_TARGET = "/opt/bossman-claude";
export const claudePackVolume = (stack?: string) => `${stack ? `boss-man-${stack}` : "boss-man"}-claude-pack`;
/**
 * BOS-2804: an image install tells the launcher which volume holds its pack (BOSSMAN_CLAUDE_PACK_VOLUME, the one the updater fills
 * and compose owns), so there is one pack volume, not a second `boss-man-claude-pack` the updater never reads. Unset = the names above.
 */
export const claudePackVolumeOf = (cfg: { stack?: string; packVolume?: string }) => cfg.packVolume ?? claudePackVolume(cfg.stack);
const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
export function parsePackVolume(v: string | undefined): string | undefined {
  const s = (v ?? "").trim();
  if (!s) return undefined;
  if (!VOLUME_NAME.test(s)) throw new Error(`BOSSMAN_CLAUDE_PACK_VOLUME is not a volume name: ${v}`);
  return s;
}
export const TOKEN_TARGET = "/run/secrets/runner_token";
/** Docker's default weight is 1024; runners get half, so the server and database win on a busy host. */
export const DEFAULT_CPU_SHARES = 512;
/** Container logs are capped (BOS-2161), like the compose files' x-logging: Docker's default keeps every line forever. */
export const LOG_CONFIG = { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } };

export type LauncherConfig = {
  /** BOSSMAN_DATA: the host folder, mounted at the same path in the launcher, so binds name real host paths. */
  dataRoot: string;
  /** BOSSMAN_STACK: names a second stack on this host (BOS-69). Unset = today's names, labels and images. */
  stack?: string;
  /** BOSSMAN_CLAUDE_PACK_VOLUME (BOS-2804): the pack volume an image install owns. Unset = the stack's own name. */
  packVolume?: string;
  /** BOSSMAN_INSTALL_LABEL (BOS-2803): "key=value" stamped on runners, guards, the pack installer and the pack volume. Unset = no label. */
  installLabel?: string;
  /** BOS-4103: the compose project this launcher itself runs in (read from its own container at start); its server and database are covered by the host reserve. Unset = unknown. */
  composeProject?: string;
  /** The compose network the server is on, e.g. boss-man_default. Never host. */
  network: string;
  /** Where runners dial the server. */
  serverUrl: string;
  memoryBytes: number;
  /** BOSSMAN_RUNNER_PIDS: process/thread ceiling per runner. */
  pidsLimit: number;
  /** BOSSMAN_RUNNER_CPU_SHARES: CPU weight against the default 1024 of the server and database (default 512). Only matters when the host is busy. */
  cpuShares?: number;
  /** BOSSMAN_RUNNER_CPUS: optional hard cap in CPUs (e.g. 4 or 1.5), shared by everything in the runner. Unset = no cap. */
  cpus?: number;
  /** The threads runners are confined to (CpusetCpus, e.g. "0-9"), worked out at start by cpu-layout.ts. Unset = all threads. */
  cpuset?: string;
  /** What the CPU reserve decided, for the status call (cpu-layout.ts planReserve). */
  cpuPlan?: import("./cpu-layout.js").CpuPlan;
  /** BOSSMAN_NETGUARD: "auto" (default) guards every runner, and lets a host that can't run the guard go without; "enforce" refuses runners there; "off" never guards. */
  guardMode?: GuardMode;
  /** BOSSMAN_NETGUARD_ALLOW: extra host:port entries every runner may reach on the private networks. */
  guardAllow?: string[];
  /** BOSSMAN_CHECK_SLOTS: full checks (merge gate and hand runs) a runner may run at once, 1 to 16. Unset = 1; the runner needs RUNNER_PER_SLOT_BYTES (5 GB, the shared CHECK_PEAK_MB) of its memory limit per extra slot. */
  checkSlots?: number;
  /** BOS-993: the "Checks at once" the owner set in Settings, pushed by the server (PUT /checks). Unset = nothing pushed yet, so `checkSlots` and `memoryBytes` (from .env) apply as before. */
  requestedSlots?: number;
  /** BOS-993: BOSSMAN_CHECK_SLOTS as an upper bound, only when .env sets it. */
  envSlotsCap?: number;
  /** BOS-993: BOSSMAN_RUNNER_MEMORY as an upper bound, only when .env sets it. */
  envMemoryCap?: number;
  /** BOS-993: the host's total memory in bytes (from /proc/meminfo), when known. */
  hostMemoryBytes?: number;
  /** BOS-1498: the most agents one company's runner can carry at once, pushed by the server with the slots. Unset = not sent yet, so the old 13 GB base applies. */
  requestedAgents?: number;
  /** BOS-1498: the memory runners already had when this launcher first heard the agents number, kept while neither setting is lowered. */
  kept?: KeptMemory;
  /**
   * BOS-4032: what each company's runner carries, pushed by the server with the slots: the agents that company can really run at
   * once and whether its checks run on its runner. Unset = an older server: every runner is sized from `requestedAgents`.
   */
  companies?: Record<string, CompanyNeed>;
  /** BOS-4032: BOSSMAN_HOST_RESERVE, the memory kept back for the server, database, Docker and the host itself. Unset = hostReserveBytes's default. */
  hostReserveBytes?: number;
  /** BOS-4032: BOSSMAN_AGENT_MEMORY, the most one agent's programs may use before the runner stops it. Unset = agentCeilingBytes's default; 0 = measure only. */
  agentMemoryBytes?: number;
  /** BOSSMAN_OPENCODE_SESSION_DAYS: the runner deletes OpenCode sessions untouched this many days (BOS-616, BOS-4049). Unset = the runner's default (3); 0 = age-based clean-up off. */
  opencodeSessionDays?: number;
  /** BOSSMAN_OPENCODE_MAX_DB_GB: per-database size cap in GB for each OpenCode session database (BOS-4049). Unset = the runner's default (10); 0 = size cap off. */
  opencodeMaxDbGb?: number;
  /** BOSSMAN_OPENCODE_TOTAL_MAX_GB: combined size limit in GB across all OpenCode session databases on a runner (BOS-4776). Unset = the runner's default (35); 0 = total limit off. */
  opencodeTotalMaxGb?: number;
  /** BOSSMAN_AGENT_HISTORY_DAYS (BOS-3475): the runner deletes Claude transcripts untouched this many days, in agents' homes and its own Claude folder. Unset = the runner's default (14); 0 = never. */
  agentHistoryDays?: number;
  /** BOSSMAN_CHECK_CPU_LANES: "on" gives each queued check on the company runner its own CPUs (BOS-3871). Unset or off = as before. */
  cpuLanes?: "on";
  /** PNPM_STORE_DIR: the shared pnpm store inside the runner, a folder under the workspaces volume (default: its .pnpm-store). */
  pnpmStoreDir?: string;
  /** BOSSMAN_PACKAGE_IMPORT_METHOD: how pnpm puts package files into each ticket's copy on the runner (BOS-3938). Unset = the runner's default (hardlink); auto = pnpm chooses. */
  packageImportMethod?: PackageImportMethod;
  /** How long to wait for a new guard to load its rules (default 20 s). */
  guardReadyMs?: number;
  /** BOSSMAN_RUNNER_IMAGE (BOS-974): the runner image to start, e.g. ghcr.io/<owner>/boss-man-runner@sha256:... Unset = boss-man-runner:current, built on this host. */
  runnerImage?: string;
  /** BOSSMAN_NETGUARD_IMAGE (BOS-974): the same for the network guard. Unset = boss-man-netguard:current. */
  netguardImage?: string;
  /** BOS-1227: the release the updater last finished moving to (release-current.ts); read at every runner and guard start. */
  release?: () => { runner?: string; netguard?: string };
  /**
   * BOS-974: where `dataRoot` is on the Docker host, when the data folder is a named volume mounted into this container
   * (the image install). Binds given to runners must name host paths, so they use this; this container's own file work uses `dataRoot`.
   * Unset = `dataRoot` is the host path too (the build install).
   */
  hostDataRoot?: string;
  /** DR-007: how long a paused runner waits for its guard before it's reported frozen (default 2 min). For tests. */
  guardFreezeAfterMs?: number;
  /** The clock, for tests. */
  now?: () => number;
};

/** A Docker image reference: a name, with a tag or a sha256 digest. Anything else would be a way to start some other image. */
const IMAGE_REF = /^[a-z0-9][a-z0-9._/:-]{0,200}(@sha256:[0-9a-f]{64})?$/;
export function parseImageRef(name: string, v: string | undefined): string | undefined {
  const s = (v ?? "").trim();
  if (!s) return undefined;
  if (!IMAGE_REF.test(s)) throw new Error(`${name} should be an image name with a tag or @sha256: digest, not ${v}`);
  return s;
}

export type GuardMode = "auto" | "enforce" | "off";
/** The exit code netguard.sh uses when the host can't load nftables rules. */
export const NETGUARD_UNAVAILABLE_EXIT = 3;
const ALLOW_ENTRY = /^[A-Za-z0-9.-]{1,253}:\d{1,5}$/;

export function parseGuardMode(v: string | undefined): GuardMode {
  const m = (v ?? "auto").trim().toLowerCase();
  if (m !== "auto" && m !== "enforce" && m !== "off") throw new Error(`BOSSMAN_NETGUARD should be auto, enforce or off, not ${v}`);
  return m;
}

/** host:port entries, space or comma separated; anything else is an error, because it would silently not open the port. */
export function parseAllow(v: string | string[] | undefined, setting?: string): string[] {
  const list = Array.isArray(v) ? v : (v ?? "").split(/[\s,]+/).filter(Boolean);
  for (const e of list)
    if (!ALLOW_ENTRY.test(e) || Number(e.slice(e.lastIndexOf(":") + 1)) > 65535)
      throw new Error(
        setting
          ? `${setting} has an entry that isn't written as host:port: ${e} (for example example.com:443). The launcher didn't start; fix that line in your settings file.`
          : `An allowed address isn't written as host:port: ${e} (for example example.com:443).`,
      );
  return [...new Set(list)];
}

/**
 * The host:ports the owner trusted for private addresses (BOS-708): each is checked as an allow entry.
 * The guard keeps their private addresses, and drops any other entry's.
 */
export function parseTrusted(v: string[] | undefined): Set<string> {
  const list = parseAllow(v ?? []);
  return new Set(list);
}

/** BOSSMAN_STACK (BOS-69): a short name for a second Boss Man on the same Docker host, e.g. "staging". Empty = the one and only stack. */
export const STACK_LABEL = "boss-man.stack";
const STACK = /^[a-z0-9][a-z0-9]{0,15}$/;
export function parseStack(v: string | undefined): string | undefined {
  const s = (v ?? "").trim();
  if (!s) return undefined;
  if (!STACK.test(s)) throw new Error(`BOSSMAN_STACK should be 1 to 16 lowercase letters or digits, like staging, not ${v}`);
  // "runner" and "netguard" would make names that clash with the default stack's (boss-man-runner-runner-x).
  if (s === "runner" || s === "netguard") throw new Error(`BOSSMAN_STACK can't be ${s}; pick another name, like staging`);
  return s;
}
/** The prefix of everything this launcher makes: "boss-man" for the one stack, "boss-man-<stack>" for another, so two never share a name. */
const prefix = (stack?: string) => (stack ? `boss-man-${stack}` : "boss-man");
export const containerName = (slug: string, stack?: string) => `${prefix(stack)}-runner-${slug}`;
export const netguardName = (slug: string, stack?: string) => `${prefix(stack)}-netguard-${slug}`;
export const runnerImage = (stack?: string) => `${prefix(stack)}-runner:current`;
/** The image the runner ran before the last update (scripts/update-runner.sh keeps it): what a failed swap goes back to (BOS-382). */
export const previousRunnerImage = (stack?: string) => `${prefix(stack)}-runner:previous`;
export const guardImage = (stack?: string) => `${prefix(stack)}-netguard:current`;
/** What the launcher asks Docker to list: a named stack lists only its own containers; the default lists as before. */
export const listLabel = (stack?: string) => (stack ? `${STACK_LABEL}=${stack}` : `${LABEL}=1`);
const stackLabels = (stack?: string): Record<string, string> => (stack ? { [STACK_LABEL]: stack } : {});
/**
 * BOS-2803: the image install's label (BOSSMAN_INSTALL_LABEL, "com.bossman.install=<project>", given by the compose file through the
 * updater). Put on every runner, network guard and the pack volume, so one label filter finds everything an install owns. Unset = none.
 */
export const installLabels = (cfg: { installLabel?: string }): Record<string, string> => {
  const [k, ...rest] = (cfg.installLabel ?? "").split("=");
  return k && rest.length ? { [k]: rest.join("=") } : {};
};
export function parseInstallLabel(v: string | undefined): string | undefined {
  const s = (v ?? "").trim();
  if (!s) return undefined;
  if (!/^[a-z0-9][a-z0-9.-]{0,100}=[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(s)) throw new Error(`BOSSMAN_INSTALL_LABEL should be key=value, like com.bossman.install=boss-man, not ${v}`);
  return s;
}
/**
 * BOS-2904: the name part for an image install. The default project (boss-man) keeps today's names, so its running runners are not
 * renamed; any other project puts its name in every runner and guard name (boss-man-<project>-runner-<company>), so two installs on one
 * Docker host never share a name. An explicit BOSSMAN_STACK wins. Letters, digits and hyphens only (a compose project may also hold "_").
 */
export function stackFromInstall(installLabel: string | undefined): string | undefined {
  const project = (installLabel ?? "").split("=").slice(1).join("=").toLowerCase();
  if (!project || project === "boss-man") return undefined;
  // A project that already fits the stack rules is used as it is. Any other (hyphens, "_", too long, "runner", "netguard") becomes
  // its letters and digits plus 6 hex of a hash of the whole project, so "a_b" and "a-b" never share a name.
  const fits = STACK.test(project) && project !== "runner" && project !== "netguard";
  const stack = fits ? project : `${project.replace(/[^a-z0-9]/g, "").slice(0, 9)}${createHash("sha1").update(project).digest("hex").slice(0, 6)}`;
  return parseStack(stack);
}
/**
 * BOS-2904: true when this launcher's name part came from the install label (not an explicit BOSSMAN_STACK). Only then can runners
 * from before this change (named boss-man-runner-<company>, no stack label) belong to this install.
 */
export const legacyActive = (cfg: { stack?: string; installLabel?: string }): boolean => !!cfg.stack && stackFromInstall(cfg.installLabel) === cfg.stack;
/**
 * BOS-2904: a container under the old name is ours to replace only if it is a Boss Man runner (or guard) of this company, has no
 * stack label, and carries this very install's label. One with another install's label is never touched. One with no label (made
 * before BOS-2803) is ours only when it mounts this install's own company folder (BOS-3015).
 */
export function legacyOwn(
  labels: Record<string, string> | null | undefined,
  kind: "runner" | "netguard",
  slug: string,
  cfg: { installLabel?: string; dataRoot?: string; hostDataRoot?: string },
  mounts?: { Source?: string }[] | null,
): boolean {
  const [k, ...rest] = (cfg.installLabel ?? "").split("=");
  if (!k || !rest.length || !labels) return false;
  if (labels[kind === "runner" ? LABEL : NETGUARD_LABEL] !== "1" || labels[COMPANY_LABEL] !== slug || labels[STACK_LABEL] !== undefined) return false;
  if (labels[k] !== undefined) return labels[k] === rest.join("=");
  // BOS-3015: made before install labels existed (BOS-2803), so no label either way. It is ours only if it mounts this install's own
  // company folder on the host: two installs have different data folders, so a runner of another install never mounts this one's.
  if (!cfg.dataRoot) return false;
  const dir = hostCompanyDir({ dataRoot: cfg.dataRoot, hostDataRoot: cfg.hostDataRoot } as LauncherConfig, slug);
  return (mounts ?? []).some((m) => m.Source === dir || m.Source?.startsWith(dir + path.sep));
}
/** True when a container carries an install label naming a different install than this launcher's. */
export function otherInstall(labels: Record<string, string> | null | undefined, cfg: { installLabel?: string }): boolean {
  const [k, ...rest] = (cfg.installLabel ?? "").split("=");
  if (!k || !rest.length) return false;
  const v = labels?.[k];
  return v !== undefined && v !== rest.join("=");
}
export const companyDir = (cfg: LauncherConfig, slug: string) => path.join(cfg.dataRoot, "companies", slug);
/** The same folder as the Docker host sees it: what goes into a runner's Binds (BOS-974). */
const hostCompanyDir = (cfg: LauncherConfig, slug: string) => path.join(cfg.hostDataRoot ?? cfg.dataRoot, "companies", slug);
// BOS-1227: the `release-current` file (release-current.ts) wins over the environment image when it holds a safe digest of the same repository.
export const runnerImageOf = (cfg: LauncherConfig) => cfg.release?.().runner ?? cfg.runnerImage ?? runnerImage(cfg.stack);
export const guardImageOf = (cfg: LauncherConfig) => cfg.release?.().netguard ?? cfg.netguardImage ?? guardImage(cfg.stack);
/** Where the launcher keeps a company's tool-server allow list; only the guard (read-only) mounts it, never the runner. */
export const netguardDir = (cfg: LauncherConfig, slug: string) => path.join(companyDir(cfg, slug), "netguard");
export const tokenFile = (cfg: LauncherConfig, slug: string) => path.join(companyDir(cfg, slug), "runner.token");

const GIB = 1024 ** 3;
/**
 * The old base, from before BOS-1498: 13 GB for every agent the company runs, plus 3 GB a check slot (1 slot = 16 GB).
 * It came from Boss Man building itself with many agents, so it now applies only while the launcher has not been told the
 * agents number (an older server, or the minute before the first push), so no runner shrinks on an upgrade alone.
 * BOS-4106: 11 GB since a check slot is 5 GB, so one slot is still the same 16 GB and an upgrade alone recreates nothing.
 */
export const RUNNER_BASE_BYTES = 11 * GIB;
/**
 * What one full check is planned at. BOS-4106: a full check of Boss Man's own code peaks at 4 to 4.7 GB (BOS-2215, BOS-4095),
 * so BOS-993's 3 GB left no room for it beside the agents; 5 GB is that peak rounded up, the check worker's figure too.
 * BOS-4104: a copy of CHECK_PEAK_MB (packages/shared/src/check-memory.ts), Boss Man's one figure for a check, because this
 * image builds only its own code (R55); test/check-figure.test.ts fails when the two differ.
 */
export const RUNNER_PER_SLOT_BYTES = 5 * GIB;
/**
 * BOS-1498: a runner is sized from what it carries. 2 GB for the runner itself, git and ripgrep and one owner chat (chats are
 * outside the run limits), plus 1 GB per agent at once, plus RUNNER_PER_SLOT_BYTES per check. Both figures are estimates: BOS-212
 * (research/infrastructure/hardware-sizing-and-docker-packaging-for-boss-man-unfinished-research) measured an idle runner at
 * 0.1 GiB and put an agent at 0.5 to 1 GB (more while it drives a browser) without measuring it yet; we take the top of that.
 * Update both here when BOS-212 measures them.
 */
export const RUNNER_AGENT_BASE_BYTES = 2 * GIB;
export const RUNNER_PER_AGENT_BYTES = 1 * GIB;
/** The most agents the server can send: 16 in a company plus 16 background (settings-limits.ts), with room to spare. */
export const MAX_AGENTS = 64;
/** BOS-1498: what runners had when the agents number first arrived, and the settings then. See planChecks. */
export type KeptMemory = { bytes: number; slots: number; agents: number };
/** The least a runner is given, even on a small host (the old default). */
export const RUNNER_MIN_BYTES = 4 * GIB;
/**
 * BOS-4032: memory kept back on the host for the server, database, proxy, Docker and the host's own system, which have no limit.
 * HOST_RESERVE_SHARE of the host, but at least HOST_RESERVE_MIN_BYTES; on a small machine (under 10 GB) that minimum shrinks to
 * HOST_RESERVE_SMALL_SHARE of it, so a 5 GB machine still gives its one runner 3 GB. BOSSMAN_HOST_RESERVE replaces it.
 * It was a flat 2 GB per runner (BOS-993), which on 8 Dec 2026 left the server and database to swap once three runners together
 * were promised 75 GB of a 39 GB machine. On that 39 GB machine it is now 5.9 GB.
 */
export const HOST_RESERVE_MIN_BYTES = 4 * GIB;
export const HOST_RESERVE_SHARE = 0.15;
export const HOST_RESERVE_SMALL_SHARE = 0.4;
/** The least the shared budget gives one runner when the machine is too small for all of them. */
export const RUNNER_FLOOR_BYTES = 1 * GIB;
/**
 * BOS-4032 (reviews): the least a runner with at least one agent is planned at, so an agent can start in it. A new OpenCode
 * agent's first start peaks at 3.2-4.1 GB (BOS-4037), and the runner's per-agent ceiling (apps/runner/src/run-mem-guard.ts,
 * 5 GB) must sit below the runner's own limit with room for the runner process, or the container's OOM comes first. 5 GB + 1 GB.
 * Shared out first when the machine is short; a runner is only given less when even this doesn't fit for every company.
 */
export const RUNNER_AGENT_MIN_BYTES = 6 * GIB;
/**
 * BOS-4032 (infra review): a scaled share is rounded down to this step, so a small container starting or stopping elsewhere on the
 * host (a 64 MB guard, a backup job) leaves every runner's planned size where it was, and the server doesn't recreate runners for it.
 */
export const SIZE_STEP_BYTES = 256 * 1024 ** 2;
/** Each company's network guard container (netguardSpec). Counted per runner in the budget, not read from Docker, so a guard being remade doesn't move the plan. */
export const NETGUARD_MEMORY_BYTES = 64 * 1024 ** 2;
/**
 * BOS-4106: what every other Boss Man runner on the host (this launcher's, or another stack's such as staging) is counted at when
 * one runner's ceiling is worked out: an idle runner uses about 0.1 GB (BOS-212; 87-106 MB each in the owner's docker stats on
 * 10 Dec 2026), so 1 GB leaves room for an owner chat. Counting them at their full limits instead held the one busy runner to
 * 6.25 GB beside four idle ones on a 39 GB machine (51 programs stopped in 19 minutes).
 */
export const PEER_IDLE_BYTES = 1 * GIB;
export function hostReserveBytes(cfg: Pick<LauncherConfig, "hostMemoryBytes" | "hostReserveBytes">): number {
  if (cfg.hostReserveBytes !== undefined) return cfg.hostReserveBytes;
  const host = cfg.hostMemoryBytes ?? 0;
  const min = Math.min(HOST_RESERVE_MIN_BYTES, Math.round(host * HOST_RESERVE_SMALL_SHARE));
  return Math.max(min, Math.round(host * HOST_RESERVE_SHARE));
}

/** BOS-4032: what one company's runner carries (see LauncherConfig.companies). */
export type CompanyNeed = { agents: number; checks: boolean };
/**
 * BOS-4032: a running container on the host that isn't one of this launcher's runners, with its memory limit (0 = none).
 * `runner` (BOS-4106): it is another stack's Boss Man runner, counted at PEER_IDLE_BYTES, not its limit.
 */
export type HostContainer = {
  name: string;
  memoryBytes: number;
  runner?: boolean;
  reserved?: boolean;
  /** BOS-4103: what a reserved container uses now (its cgroup memory without reclaimable file cache, as `docker stats` shows it); read only for GET /checks. */
  usedBytes?: number;
};

/**
 * BOS-4103: the compose services that are this install's own server (single, or either blue/green colour) and database. The host
 * reserve (HOST_RESERVE_SHARE) is kept for them, so the limit compose gives them is not taken off the runners' room a second time.
 */
export const RESERVED_SERVICES: ReadonlySet<string> = new Set(["db", "server", "server-blue", "server-green"]);
/** The Docker labels compose and the updater put on the containers this install's server and database run in. */
export const COMPOSE_PROJECT_LABEL = "com.docker.compose.project";
export const COMPOSE_SERVICE_LABEL = "com.docker.compose.service";
export const COLOUR_LABEL = "com.bossman.colour";
/**
 * BOS-4103: true for this install's own server and database. A source install: in this launcher's compose project and one of
 * RESERVED_SERVICES. An image install: the updater makes the launcher, so it has no compose project; this install's label then
 * marks both the server colours (which carry a colour label) and the compose-made database (compose service `db`). Another stack's
 * server and database (staging) have another project and label, so they are still counted as other containers. A launcher that
 * knows neither leaves nothing out: the limits are then counted, which can only make runners smaller, never larger.
 */
export function ownServerOrDb(labels: Record<string, string> | null | undefined, cfg: { composeProject?: string; installLabel?: string }): boolean {
  if (!labels) return false;
  const service = labels[COMPOSE_SERVICE_LABEL] ?? "";
  if (cfg.composeProject && labels[COMPOSE_PROJECT_LABEL] === cfg.composeProject && RESERVED_SERVICES.has(service)) return true;
  const [k, ...rest] = (cfg.installLabel ?? "").split("=");
  const thisInstall = !!k && rest.length > 0 && labels[k] === rest.join("=");
  return thisInstall && (labels[COLOUR_LABEL] !== undefined || RESERVED_SERVICES.has(service));
}
/** BOS-4032: one company's runner size from the shared budget. `neededBytes` (BOS-4106): what its settings need, when it got less. */
export type RunnerSize = { memoryBytes: number; slots: number; why: string; neededBytes?: number };
/** BOS-4032: how the host's memory is shared out (GET /checks `budget`). */
export type MemoryBudget = {
  hostBytes: number;
  /** Kept back for the server, database, Docker and the host (hostReserveBytes). */
  reserveBytes: number;
  /** The limits of every other running container (other stacks' runners, tools), summed. */
  otherLimitedBytes: number;
  /** This launcher's own network guards, one per runner (NETGUARD_MEMORY_BYTES each; 0 with BOSSMAN_NETGUARD=off). */
  guardBytes: number;
  others: HostContainer[];
  /** Running containers with no memory limit: covered by the reserve, named for the owner. */
  unlimited: string[];
  /**
   * BOS-4103: this install's own server and database with the limit compose gives them (0 = none). Not counted in `others`: the
   * reserve is kept for them, so a limit on them leaves every runner's size where it was.
   */
  reserved: HostContainer[];
  /**
   * BOS-4106: what this launcher's runners share: host − reserve − guards − other containers' limits, with another stack's runners
   * counted at PEER_IDLE_BYTES. One runner may grow to this less PEER_IDLE_BYTES for each of this launcher's other runners.
   */
  budgetBytes: number;
  /** BOS-4106: what each other Boss Man runner is counted at while one runner is busy (PEER_IDLE_BYTES). */
  peerIdleBytes: number;
  /** BOS-5070: how many Boss Man runners this launcher plans for (slugs), so the server knows when there is only one. */
  runnerCount?: number;
  /** BOS-4106: companies whose runner got less than the least it should have (6 GB with an agent), even with every other runner idle. */
  short: string[];
  /** BOS-5070: true when a short company can run 2 or more agents at once, so lowering Agents at once can help it. */
  shortCanLowerAgents?: boolean;
  /** BOS-4429: BOSSMAN_RUNNER_MEMORY in the host's .env (bytes), or null when it is not set. Absent from an older launcher. */
  envMemoryCap?: number | null;
  /** What the runners need together, before any scaling. */
  needBytes: number;
  /** What the runners are given together. */
  runnersBytes: number;
  /** What the running runners were made with together (their containers' limits now); set by the launcher's checks(). */
  actualRunnersBytes?: number;
  /** True when the runners got less than they need, to fit. */
  scaled: boolean;
  /**
   * BOS-4106: true when a runner can't be given the least it should have (`short`), a runner's limit is more than one runner may
   * have beside idle others, or the machine can't hold every runner idle beside the other containers' limits.
   */
  over: boolean;
};

export type ChecksPlan = {
  /** What the owner set in Settings (null before the server has sent it). */
  requested: number | null;
  /** The slots a runner made now gets. */
  slots: number;
  memoryBytes: number;
  /** Why `slots` is lower than `requested`; null when it isn't. */
  reason: string | null;
  /** BOS-1498: the agents number the server sent (null before it has). */
  agents: number | null;
  /** BOS-1498: one plain line for the owner: what a runner made now is given and why. */
  why: string;
  /** BOS-2802: the most memory a runner can be given here (the machine's limit or the .env size); null when nothing limits it. The server turns it into "this machine can run N agents". */
  ceilingBytes: number | null;
};

const gb = (b: number) => `${Math.round((b / GIB) * 10) / 10} GB`;
const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
/** BOS-5070: a list of things the owner could do: "add memory", "lower Agents at once or add memory", "a, b, or c". */
function either(steps: string[]): string {
  if (steps.length <= 1) return steps[0] ?? "";
  return steps.length === 2 ? `${steps[0]} or ${steps[1]}` : `${steps.slice(0, -1).join(", ")}, or ${steps[steps.length - 1]}`;
}

/**
 * The runner's check slots and memory (BOS-993, BOS-1498). The settings drive both and the host's memory limits what fits.
 * BOSSMAN_CHECK_SLOTS is an upper bound; BOSSMAN_RUNNER_MEMORY is an upper bound on the old path and the size itself once the
 * agents number is known. With no setting pushed yet the .env values apply as before.
 *
 * Memory = 2 GB + 1 GB per agent at once + 5 GB per check (BOS-4106). Until the server sends the agents number, the old base stands in.
 * `kept` (recorded by the launcher when the agents number first arrives and runners already exist) keeps those runners' memory
 * while neither setting is below what it was then: an upgrade alone never shrinks a runner, raising a setting only adds, and
 * only an owner who lowers one of the two settings moves to the smaller formula.
 */
export function planChecks(cfg: LauncherConfig, opts: { checks?: boolean } = {}): ChecksPlan {
  const HOST_RESERVE = hostReserveBytes(cfg);
  // BOS-4032: a company whose checks don't run on its runner (no code project) needs no check memory. BOS-4348: a check worker
  // does not clear it; the server sends checks: true for every code company, since its runner takes checks beside any worker.
  const slotBytes = opts.checks === false ? 0 : RUNNER_PER_SLOT_BYTES;
  if (cfg.requestedSlots === undefined) {
    const why = `${gb(cfg.memoryBytes)}: ${cfg.envMemoryCap !== undefined ? "set by BOSSMAN_RUNNER_MEMORY in the host's .env" : "the starting size, until Boss Man sends your settings"}.`;
    return { requested: null, slots: cfg.checkSlots ?? 1, memoryBytes: cfg.memoryBytes, reason: null, agents: null, why, ceilingBytes: null };
  }
  const want = cfg.requestedSlots;
  const agents = cfg.requestedAgents;
  const sized = agents !== undefined;
  const base = sized ? RUNNER_AGENT_BASE_BYTES + RUNNER_PER_AGENT_BYTES * agents : RUNNER_BASE_BYTES;
  // Before the agents number (the old path, unchanged): never below 4 GB, and .env is only an upper bound.
  // With it (BOS-1498, the CEO's rules): a size the owner wrote in .env is used as it is, and on a small machine the host's limit
  // wins over the 4 GB floor, so the runner never takes the memory the server needs; the line then says it is under 4 GB.
  // The 1 GB floor only stops a nonsense limit on a host under 3 GB.
  const hostCeiling = cfg.hostMemoryBytes ? Math.max(cfg.hostMemoryBytes - HOST_RESERVE, sized ? GIB : RUNNER_MIN_BYTES) : Infinity;
  const envWins = sized && cfg.envMemoryCap !== undefined;
  const ceiling = envWins ? cfg.envMemoryCap! : sized ? hostCeiling : Math.max(Math.min(cfg.envMemoryCap ?? Infinity, hostCeiling), RUNNER_MIN_BYTES);
  const fits = Number.isFinite(ceiling) && slotBytes ? Math.max(1, Math.floor((ceiling - base) / slotBytes)) : Infinity;
  const slots = Math.min(want, cfg.envSlotsCap ?? Infinity, fits);
  const formulaNeed = base + slotBytes * slots;
  // BOS-4032 (reviews): a runner with an agent is never planned under the size an agent can start in.
  const lifted = sized && agents >= 1 && formulaNeed < RUNNER_AGENT_MIN_BYTES;
  const need = lifted ? RUNNER_AGENT_MIN_BYTES : formulaNeed;
  const kept = sized && cfg.kept && want >= cfg.kept.slots && agents >= cfg.kept.agents ? cfg.kept.bytes : 0;
  const target = Math.max(need, kept);
  const memoryBytes = envWins ? cfg.envMemoryCap! : Math.min(target, ceiling);
  const what = sized ? `${n(agents, "agent", "agents")} at once ${slotBytes ? `and ${n(slots, "check", "checks")}` : "(no checks on this runner)"}` : `the earlier fixed size for ${n(slots, "check", "checks")} at once (${gb(RUNNER_BASE_BYTES)} plus ${gb(RUNNER_PER_SLOT_BYTES)} a check)`;
  const machine = cfg.hostMemoryBytes ? `this ${gb(cfg.hostMemoryBytes)} machine` : "this machine";
  let why: string;
  if (envWins) why = `${gb(memoryBytes)}: set by BOSSMAN_RUNNER_MEMORY in the host's .env (${what} would need ${gb(target)}).`;
  else if (memoryBytes < target)
    why =
      cfg.envMemoryCap !== undefined && cfg.envMemoryCap <= hostCeiling
        ? `${gb(memoryBytes)}: ${what} would need ${gb(target)}, but BOSSMAN_RUNNER_MEMORY in the host's .env caps it.`
        : `${gb(memoryBytes)}: ${what} would need ${gb(target)}; ${machine} keeps ${gb(HOST_RESERVE)} for the server and database.` +
          (memoryBytes < RUNNER_MIN_BYTES
            ? ` That is under the ${gb(RUNNER_MIN_BYTES)} a runner should have, so expect slow or failed runs: ${either([
                ...(sized && agents > 1 ? ["lower Agents at once"] : []),
                ...(sized && slotBytes && slots > 1 ? ["lower Checks at once"] : []),
                "use a bigger machine",
              ])}.`
            : "");
  else if (kept > need) {
    const lower = [...(sized && agents > 1 ? ["Lower Agents at once"] : []), ...(sized && slotBytes && slots > 1 ? ["Checks at once"] : [])];
    why = `${gb(memoryBytes)}: kept from before (${what} need ${gb(need)}).` + (lower.length ? ` ${either(lower)} to use the smaller size.` : "");
  }
  else if (!sized) why = `${gb(memoryBytes)}: ${what}, until Boss Man sends your Agents at once.`;
  else
    why =
      `${gb(memoryBytes)}: ${what}${cfg.hostMemoryBytes ? `, on a ${gb(cfg.hostMemoryBytes)} machine` : ""}.` +
      (lifted && memoryBytes === need ? ` That would be ${gb(formulaNeed)}; ${gb(RUNNER_AGENT_MIN_BYTES)} is the least a runner with an agent gets, so a new agent has room to start.` : "");
  let reason: string | null = null;
  if (slots < want) {
    if (cfg.envSlotsCap !== undefined && slots === cfg.envSlotsCap) reason = `The host's .env caps it at ${slots} (BOSSMAN_CHECK_SLOTS).`;
    else if (cfg.envMemoryCap !== undefined && slots === fits && (envWins || cfg.envMemoryCap <= hostCeiling)) reason = `The host's .env caps runner memory at ${gb(cfg.envMemoryCap)} (BOSSMAN_RUNNER_MEMORY), which fits ${slots}.`;
    else reason = `Not enough free memory for ${want}: this host has ${cfg.hostMemoryBytes ? gb(cfg.hostMemoryBytes) : "too little"}, which fits ${slots}.`;
  }
  return { requested: want, slots, memoryBytes, reason, agents: agents ?? null, why, ceilingBytes: sized && Number.isFinite(ceiling) ? ceiling : null };
}

/** BOS-4032: one company's plan on its own: its own agents number and whether its checks run here, else the instance-wide ones. */
export function planCompany(cfg: LauncherConfig, slug: string): ChecksPlan {
  const c = ownEntry(cfg.companies, slug);
  return c ? planChecks({ ...cfg, requestedAgents: c.agents }, { checks: c.checks }) : planChecks(cfg);
}

/** BOS-4106: what a runner is counted at while another runner is the busy one: its idle use, never more than its own limit. */
const idle = (bytes: number) => Math.min(bytes, PEER_IDLE_BYTES);
/** BOS-4106: the most one runner may have beside idle peers: the shared room less every other runner of this launcher at idle. */
function capOf(room: number, others: number[]): number {
  return room - others.reduce((t, b) => t + idle(b), 0);
}
/** Names and limits of the biggest other containers, for the owner: "penpot 4.6 GB, tool 1.8 GB". */
function biggest(list: HostContainer[], k = 3): string {
  const top = [...list].sort((a, b) => b.memoryBytes - a.memoryBytes || a.name.localeCompare(b.name)).slice(0, k);
  return top.map((o) => `${o.name} ${gb(o.memoryBytes)}`).join(", ") + (list.length > k ? " and others" : "");
}

/**
 * BOS-4032, reworked by BOS-4106 (decision record DR-092 in the wiki, Engineering/Decisions): every runner of this
 * launcher sized against the whole host. A runner's memory limit is a ceiling, not a booking: each runner gets what its own company
 * needs (planCompany), capped so that this one runner can reach its limit while every other Boss Man runner on the host (this
 * launcher's and another stack's) sits idle at PEER_IDLE_BYTES and every other container uses its whole limit, all within
 * host − reserve. So one busy runner beside idle ones fits on the machine; two busy at once can go past it, into the reserve.
 *
 * Before (BOS-4032) every other runner was counted at its full limit and the runners' limits had to add up to the budget: on
 * 10 Dec 2026 that held the one busy runner of a 39 GB machine to 6.25 GB beside four idle runners using 0.1 GB each.
 * Before that (8 Dec) each runner was capped at "host minus 2 GB" on its own, with no count of the others at all.
 *
 * `budgetBytes` = host − reserve − this launcher's guards − the limits of other containers that aren't runners (with another
 * stack's runners at PEER_IDLE_BYTES). A runner's cap is that less PEER_IDLE_BYTES for each of this launcher's other runners; a
 * capped size is rounded down to SIZE_STEP_BYTES, so a small container coming or going doesn't move it. Check slots shrink to
 * what fits. A size from BOSSMAN_RUNNER_MEMORY is used as it is, but counted, so `over` says when it is more than the cap.
 * With the host's memory unknown, or before the server has sent Agents at once, each runner keeps its own plan and `budget` is null.
 */
export function planMemory(cfg: LauncherConfig, slugs: string[], others: HostContainer[]): { budget: MemoryBudget | null; sizes: Record<string, RunnerSize> } {
  const plans = new Map(slugs.map((s) => [s, planCompany(cfg, s)] as const));
  const sizes: Record<string, RunnerSize> = {};
  for (const [s, p] of plans) sizes[s] = { memoryBytes: p.memoryBytes, slots: p.slots, why: p.why };
  const host = cfg.hostMemoryBytes;
  if (!host || cfg.requestedSlots === undefined || cfg.requestedAgents === undefined) return { budget: null, sizes };
  const reserveBytes = hostReserveBytes(cfg);
  // BOS-4103: this install's server and database are what the reserve is kept for: listed, never taken off the runners' room.
  const reserved = others.filter((o) => o.reserved);
  const counted = others.filter((o) => !o.reserved);
  const limited = counted.filter((o) => o.memoryBytes > 0);
  const otherLimitedBytes = limited.reduce((t, o) => t + o.memoryBytes, 0);
  const unlimited = counted.filter((o) => o.memoryBytes <= 0).map((o) => o.name).sort();
  const fixed = limited.filter((o) => !o.runner);
  const fixedBytes = fixed.reduce((t, o) => t + o.memoryBytes, 0);
  const peerBytes = limited.filter((o) => o.runner).reduce((t, o) => t + idle(o.memoryBytes), 0);
  const guardBytes = cfg.guardMode === "off" ? 0 : slugs.length * NETGUARD_MEMORY_BYTES;
  const room = host - reserveBytes - guardBytes - fixedBytes - peerBytes;
  const budgetBytes = Math.max(0, room);
  // BOS-4106 (infra review): each company's real need, before planChecks caps it at host − reserve. With the capped figure a
  // one-company 8 GB host never counted as short (its need, already cut to the cap, "fitted"), and a 16 GB host reported 12 GB
  // as what 12 agents and a check need. Where the need fits under host − reserve the two plans are the same.
  const needs = new Map(slugs.map((s) => [s, planCompany({ ...cfg, hostMemoryBytes: undefined }, s)] as const));
  const needBytes = [...needs.values()].reduce((t, p) => t + p.memoryBytes, 0);
  const caps = new Map<string, number>();
  const short: string[] = [];
  let shortCanLowerAgents = false;
  for (const s of slugs) {
    const cap = capOf(room, [...plans].filter(([t]) => t !== s).map(([, q]) => q.memoryBytes));
    caps.set(s, cap);
    const p = needs.get(s)!;
    if (cfg.envMemoryCap !== undefined || p.memoryBytes <= cap) continue;
    const c = ownEntry(cfg.companies, s);
    const agents = c?.agents ?? cfg.requestedAgents;
    const base = RUNNER_AGENT_BASE_BYTES + RUNNER_PER_AGENT_BYTES * agents;
    const memoryBytes = Math.max(RUNNER_FLOOR_BYTES, Math.floor(cap / SIZE_STEP_BYTES) * SIZE_STEP_BYTES);
    const least = agents >= 1 ? RUNNER_AGENT_MIN_BYTES : Math.min(p.memoryBytes, RUNNER_MIN_BYTES);
    const slots = c?.checks === false ? p.slots : Math.max(1, Math.min(p.slots, Math.floor((memoryBytes - base) / RUNNER_PER_SLOT_BYTES)));
    if (memoryBytes < least) {
      short.push(s);
      if (agents >= 2) shortCanLowerAgents = true;
    }
    const hasChecks = c?.checks !== false;
    const what = `${n(agents, "agent", "agents")} at once${hasChecks ? ` and ${n(p.slots, "check", "checks")}` : ""}`;
    const otherRunners = Math.max(0, slugs.length - 1) + limited.filter((o) => o.runner).length;
    const held =
      `${gb(reserveBytes)} is kept for the server and database` +
      (fixed.length ? `, other containers are allowed ${gb(fixedBytes)} (${biggest(fixed)})` : "") +
      (otherRunners > 0 ? `, and each other Boss Man runner is counted at ${gb(PEER_IDLE_BYTES)} while idle` : "") +
      ".";
    const why =
      `${gb(memoryBytes)}: less than the ${gb(p.memoryBytes)} this company's ${what} ${agents === 1 && !hasChecks ? "needs" : "need"}, because that is the most one runner can have on this ${gb(host)} machine. ${held}` +
      (memoryBytes < least
        ? ` That is under the ${gb(least)} a runner should have${agents >= 1 ? " so a new agent has room to start" : ""}: ${either([
            ...(fixed.length ? [`give ${biggest(fixed, 2)} a smaller memory limit`] : []),
            ...(agents > 1 ? ["lower Agents at once"] : []),
            ...(slugs.length > 1 ? ["move a company to another machine"] : []),
            "add memory",
          ])}.`
        : ` To give it all it needs: ${either([
            ...(agents > 1 ? ["lower Agents at once"] : []),
            ...(fixed.length ? [`give ${biggest(fixed, 2)} a smaller memory limit`] : []),
            "add memory",
          ])}.`);
    sizes[s] = { memoryBytes, slots, why, neededBytes: p.memoryBytes };
  }
  const runnersBytes = Object.values(sizes).reduce((t, z) => t + z.memoryBytes, 0);
  const scaled = [...needs].some(([s, p]) => sizes[s]!.memoryBytes < p.memoryBytes);
  // A size over its cap (BOSSMAN_RUNNER_MEMORY, or the 1 GB floor on a tiny host) or a runner short of its least is over.
  const over = short.length > 0 || slugs.some((s) => sizes[s]!.memoryBytes > caps.get(s)!);
  return { budget: { hostBytes: host, reserveBytes, otherLimitedBytes, guardBytes, others: limited, unlimited, reserved, budgetBytes, peerIdleBytes: PEER_IDLE_BYTES, runnerCount: slugs.length, short, shortCanLowerAgents, envMemoryCap: cfg.envMemoryCap ?? null, needBytes, runnersBytes, scaled, over }, sizes };
}

/**
 * BOS-4032 (infra review): `over` from the limits the running runners were really made with, too. A drain that was cancelled or
 * hasn't reached a runner yet leaves it at its old, larger limit; the plan alone would then say the machine fits when it doesn't.
 * BOS-4106: a running runner is over when its limit is more than one runner may have beside every other runner idle.
 */
export function withActual(budget: MemoryBudget, sizes: Record<string, RunnerSize>, actual: Record<string, number>): MemoryBudget {
  const slugs = [...new Set([...Object.keys(sizes), ...Object.keys(actual)])];
  // BOS-4089: own-property reads, so a "constructor" slug listed on one side only isn't read as Object.prototype's function (NaN).
  const limit = (s: string) => Math.max(ownEntry(sizes, s)?.memoryBytes ?? 0, ownEntry(actual, s) ?? 0);
  const stale = Object.entries(actual).some(([s, b]) => b > capOf(budget.budgetBytes, slugs.filter((t) => t !== s).map(limit)));
  const actualRunnersBytes = Object.values(actual).reduce((t, b) => t + b, 0);
  return { ...budget, actualRunnersBytes, over: budget.over || stale };
}

const HOST_ID = /^[0-9a-f]{32}$/;

/** The Docker create request for a company's runner. Snapshot-tested: change it on purpose only. `size` (BOS-4032) is its share of the host; unset = its own plan. */
export function containerSpec(cfg: LauncherConfig, slug: string, image?: string, host?: { dockerVersion: string; osType: string; hostId?: string | null } | null, size?: RunnerSize) {
  if (!SLUG.test(slug)) throw new Error("bad slug");
  const plan = size ?? planCompany(cfg, slug);
  if (cfg.network === "host" || cfg.network === "none" || cfg.network.startsWith("container:")) throw new Error("bad network");
  const dir = hostCompanyDir(cfg, slug);
  const hostId = host?.hostId && HOST_ID.test(host.hostId) ? host.hostId : null;
  return {
    Image: image ?? runnerImageOf(cfg),
    User: "1000:1000",
    Env: [
      `BOSSMAN_URL=${cfg.serverUrl}`,
      `BOSSMAN_RUNNER_TOKEN_FILE=${TOKEN_TARGET}`,
      // The Claude pack (DR-050): the runner reads it read-only and points CLAUDE_CODE_EXECUTABLE at it.
      `BOSSMAN_CLAUDE_PACK=${CLAUDE_PACK_TARGET}`,
      ...(plan.slots > 1 ? [`BOSSMAN_CHECK_SLOTS=${plan.slots}`] : []),
      ...(cfg.opencodeSessionDays !== undefined ? [`BOSSMAN_OPENCODE_SESSION_DAYS=${cfg.opencodeSessionDays}`] : []),
      ...(cfg.opencodeMaxDbGb !== undefined ? [`BOSSMAN_OPENCODE_MAX_DB_GB=${cfg.opencodeMaxDbGb}`] : []),
      ...(cfg.opencodeTotalMaxGb !== undefined ? [`BOSSMAN_OPENCODE_TOTAL_MAX_GB=${cfg.opencodeTotalMaxGb}`] : []),
      ...(cfg.agentHistoryDays !== undefined ? [`BOSSMAN_AGENT_HISTORY_DAYS=${cfg.agentHistoryDays}`] : []),
      ...(cfg.cpuLanes === "on" ? ["BOSSMAN_CHECK_CPU_LANES=on"] : []),
      ...(cfg.pnpmStoreDir ? [`PNPM_STORE_DIR=${cfg.pnpmStoreDir}`] : []),
      // BOS-3938: the runner keeps a method already set (storeEnv in apps/runner/src/store.ts), so this is the hard links' off switch.
      ...(cfg.packageImportMethod ? [`npm_config_package_import_method=${cfg.packageImportMethod}`] : []),
      // BOS-4032: the owner's per-agent ceiling; unset, the runner works it out from its own memory limit (run-mem-guard.ts).
      ...(cfg.agentMemoryBytes !== undefined ? [`BOSSMAN_AGENT_MEMORY=${cfg.agentMemoryBytes}`] : []),
      // The runner has no Docker socket; it reports these with its kernel as the platform fingerprint (DR-049 point 1, BOS-5083).
      ...(host ? [`BOSSMAN_HOST_DOCKER=${host.dockerVersion}`, `BOSSMAN_HOST_OS=${host.osType}`, ...(hostId ? [`BOSSMAN_HOST_ID=${hostId}`] : [])] : []),
    ],
    Labels: { [LABEL]: "1", [COMPANY_LABEL]: slug, ...stackLabels(cfg.stack), ...installLabels(cfg) },
    HostConfig: {
      Binds: [...MOUNTS.map(([sub, target]) => `${path.join(dir, sub)}:${target}`), `${path.join(dir, "runner.token")}:${TOKEN_TARGET}:ro`, `${claudePackVolumeOf(cfg)}:${CLAUDE_PACK_TARGET}:ro`],
      NetworkMode: cfg.network,
      CapDrop: ["ALL"],
      CapAdd: [],
      SecurityOpt: ["no-new-privileges:true"],
      Privileged: false,
      Devices: [],
      PidMode: "",
      IpcMode: "private",
      UTSMode: "",
      PidsLimit: cfg.pidsLimit,
      // An init as PID 1 reaps the zombies agents' tools leave, which would otherwise fill the pid limit.
      Init: true,
      Memory: plan.memoryBytes,
      // No swap on top of the limit, and the first to be killed if the host itself runs out (BOS-395).
      MemorySwap: plan.memoryBytes,
      OomScoreAdj: 500,
      LogConfig: LOG_CONFIG,
      // Priority, not a cap (BOS-412): when the host is busy the server and database win; when idle, runners use every core.
      CpuShares: cfg.cpuShares ?? DEFAULT_CPU_SHARES,
      // A core kept back for the server, database and proxy (BOS-586): runners never run on the reserved threads.
      ...(cfg.cpuset ? { CpusetCpus: cfg.cpuset } : {}),
      ...(cfg.cpus ? { NanoCpus: Math.round(cfg.cpus * 1e9) } : {}),
      RestartPolicy: { Name: "unless-stopped" },
    },
  };
}

/** "4g", "512m" or bytes, as in compose's mem_limit. */
export function parseMemory(v: string | undefined, fallback = 4 * 1024 ** 3, name = "BOSSMAN_RUNNER_MEMORY"): number {
  if (!v) return fallback;
  const m = /^(\d+)([kmg]?)b?$/i.exec(v.trim());
  if (!m) throw new Error(`${name} should look like 4g or 512m, not ${v}`);
  const unit = { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2]!.toLowerCase() as "" | "k" | "m" | "g"];
  return Number(m[1]) * unit;
}

/** BOS-4032: an optional size from .env (BOSSMAN_HOST_RESERVE, BOSSMAN_AGENT_MEMORY): unset or empty = undefined, "0" = 0. */
export function parseOptionalMemory(v: string | undefined, name: string): number | undefined {
  if (!v || !v.trim()) return undefined;
  return parseMemory(v, 0, name);
}

/** A positive whole number of processes and threads, as in compose's pids_limit. */
export function parsePids(v: string | undefined, fallback = 4096): number {
  if (!v) return fallback;
  if (!/^\d+$/.test(v.trim()) || Number(v) < 64) throw new Error(`BOSSMAN_RUNNER_PIDS should be a whole number of at least 64, not ${v}`);
  return Number(v);
}

/** How many full checks may run at once: a whole number from 1 to 16 (unset = 1). */
export function parseCheckSlots(v: string | undefined): number {
  if (!v || v.trim() === "") return 1;
  if (!/^\d{1,2}$/.test(v.trim()) || Number(v) < 1 || Number(v) > 16) throw new Error(`BOSSMAN_CHECK_SLOTS should be a whole number from 1 to 16, not ${v}`);
  return Number(v);
}

/** Days an OpenCode session is kept on a runner: a whole number from 0 (age-based clean-up off) to 3650; unset = the runner's default (3). */
export function parseOpencodeSessionDays(v: string | undefined): number | undefined {
  return parseKeepDays("BOSSMAN_OPENCODE_SESSION_DAYS", v);
}

/** BOS-3475: BOSSMAN_AGENT_HISTORY_DAYS, how long the runner keeps Claude transcripts, in the agents' homes and its own Claude folder. Unset = the runner's default (14); 0 = never delete. */
export function parseAgentHistoryDays(v: string | undefined): number | undefined {
  return parseKeepDays("BOSSMAN_AGENT_HISTORY_DAYS", v);
}

function parseKeepDays(name: string, v: string | undefined): number | undefined {
  if (!v || v.trim() === "") return undefined;
  if (!/^\d{1,4}$/.test(v.trim()) || Number(v) > 3650) throw new Error(`${name} should be a whole number of days from 0 to 3650, not ${v}`);
  return Number(v);
}

/** Per-database size cap in GB for OpenCode session databases: a whole number from 0 (size cap off) to 1024; unset = the runner's default (10). */
export function parseOpencodeMaxDbGb(v: string | undefined): number | undefined {
  if (!v || v.trim() === "") return undefined;
  if (!/^\d{1,4}$/.test(v.trim()) || Number(v) > 1024) throw new Error(`BOSSMAN_OPENCODE_MAX_DB_GB should be a whole number of GB from 0 to 1024, not ${v}`);
  return Number(v);
}

/** BOS-4776: combined limit in GB for all OpenCode session databases on one runner: a whole number from 0 (limit off) to 1024; unset = the runner's default (35). */
export function parseOpencodeTotalMaxGb(v: string | undefined): number | undefined {
  if (!v || v.trim() === "") return undefined;
  if (!/^\d{1,4}$/.test(v.trim()) || Number(v) > 1024) throw new Error(`BOSSMAN_OPENCODE_TOTAL_MAX_GB should be a whole number of GB from 0 to 1024, not ${v}`);
  return Number(v);
}

/** The values pnpm accepts for package-import-method. */
export const PACKAGE_IMPORT_METHODS = ["auto", "hardlink", "copy", "clone", "clone-or-copy"] as const;
export type PackageImportMethod = (typeof PACKAGE_IMPORT_METHODS)[number];

/** BOSSMAN_PACKAGE_IMPORT_METHOD: one of pnpm's own methods; unset or empty = the runner's default (hardlink). Anything else is refused, so a typo is not read as "off". */
export function parsePackageImportMethod(v: string | undefined): PackageImportMethod | undefined {
  const s = (v ?? "").trim().toLowerCase();
  if (s === "") return undefined;
  const method = PACKAGE_IMPORT_METHODS.find((m) => m === s);
  if (!method) throw new Error(`BOSSMAN_PACKAGE_IMPORT_METHOD should be one of ${PACKAGE_IMPORT_METHODS.join(", ")}, not ${v}`);
  return method;
}

/** BOSSMAN_CHECK_CPU_LANES for the company runner: "on" turns lanes on; unset, empty or "off" leaves them off. Anything else is refused, so a typo is not read as off. */
export function parseCpuLanes(v: string | undefined): "on" | undefined {
  const s = (v ?? "").trim().toLowerCase();
  if (s === "" || s === "off") return undefined;
  if (s === "on") return "on";
  throw new Error(`BOSSMAN_CHECK_CPU_LANES should be on or off, not ${v}`);
}

/** The only writable volume a runner keeps between restarts, where the shared pnpm store must live. */
const WORKSPACES_MOUNT = MOUNTS.find(([sub]) => sub === "workspaces")![1];

/**
 * The shared pnpm store's path inside the runner (BOS-568). Empty means the workspaces volume's .pnpm-store,
 * which every host has. A set value must be a folder under the workspaces volume: the volume's root itself is
 * refused, because the fence would then grant agents the whole volume (other agents' copies, the merge gate's
 * results) and the merge gate's store (<dir>-gate) would land on the runner's root disk (BOS-633).
 */
export function parsePnpmStoreDir(v: string | undefined): string | undefined {
  const p = (v ?? "").trim();
  if (!p) return undefined;
  if (!p.startsWith("/") || p.includes("\0") || p.split("/").includes("..")) throw new Error(`PNPM_STORE_DIR should be an absolute path inside the runner, like ${WORKSPACES_MOUNT}/.pnpm-store, not ${v}`);
  const resolved = path.posix.normalize(p).replace(/\/+$/, "") || "/";
  if (resolved === WORKSPACES_MOUNT) throw new Error(`PNPM_STORE_DIR must be a folder under ${WORKSPACES_MOUNT}, not the volume's root itself (the fence would grant the whole volume), like ${WORKSPACES_MOUNT}/.pnpm-store`);
  if (!resolved.startsWith(`${WORKSPACES_MOUNT}/`)) throw new Error(`PNPM_STORE_DIR must be under ${WORKSPACES_MOUNT} (the runner's only writable volume), not ${v}`);
  return resolved;
}

/** A CPU weight from 2 to 262144, as in compose's cpu_shares. */
export function parseCpuShares(v: string | undefined, fallback = DEFAULT_CPU_SHARES): number {
  if (!v || !v.trim()) return fallback;
  if (!/^\d+$/.test(v.trim()) || Number(v) < 2 || Number(v) > 262144) throw new Error(`BOSSMAN_RUNNER_CPU_SHARES should be a whole number from 2 to 262144, not ${v}`);
  return Number(v);
}

/** A hard CPU cap such as 4 or 1.5, as in compose's cpus. Empty or 0 means no cap. */
/** 0 or empty = no cap. Docker rejects less than 0.01 CPU, so that is refused up front. */
export function parseCpus(v: string | undefined): number | undefined {
  if (!v || !v.trim()) return undefined;
  const n = Number(v.trim());
  if (!/^\d+(\.\d+)?$/.test(v.trim()) || !Number.isFinite(n) || n > 1024 || (n !== 0 && n < 0.01)) throw new Error(`BOSSMAN_RUNNER_CPUS should be a number of CPUs such as 4 or 1.5, not ${v}`);
  return n === 0 ? undefined : n;
}

/** host:port of the server in a runner URL such as ws://server:3100/api/runner/connect. */
export function serverAddress(serverUrl: string): string {
  const u = new URL(serverUrl);
  return `${u.hostname}:${u.port || (u.protocol === "wss:" || u.protocol === "https:" ? "443" : "80")}`;
}

/**
 * The Docker create request for a runner's network guard. It shares the runner's network
 * namespace, so the rules it installs bind every process in the runner; the runner itself keeps
 * no capability. Snapshot-tested.
 */
export function netguardSpec(cfg: LauncherConfig, slug: string, runnerId: string) {
  if (!SLUG.test(slug)) throw new Error("bad slug");
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(runnerId)) throw new Error("bad runner id");
  return {
    Image: guardImageOf(cfg),
    Env: [`NETGUARD_ALLOW=${serverAddress(cfg.serverUrl)}`, ...(cfg.guardAllow?.length ? [`NETGUARD_EXTRA=${cfg.guardAllow.join(" ")}`] : [])],
    // Healthy once the table is loaded: the launcher waits for it before it counts the runner as guarded.
    Healthcheck: { Test: ["CMD", "nft", "list", "table", "inet", "bossman_netguard"], Interval: 1_000_000_000, Timeout: 3_000_000_000, Retries: 3 },
    Labels: { [NETGUARD_LABEL]: "1", [COMPANY_LABEL]: slug, ...stackLabels(cfg.stack), ...installLabels(cfg) },
    HostConfig: {
      Binds: [`${path.join(hostCompanyDir(cfg, slug), "netguard")}:/etc/netguard:ro`],
      NetworkMode: `container:${runnerId}`,
      CapDrop: ["ALL"],
      CapAdd: ["NET_ADMIN"],
      SecurityOpt: ["no-new-privileges:true"],
      Privileged: false,
      Devices: [],
      PidMode: "",
      IpcMode: "private",
      ReadonlyRootfs: true,
      PidsLimit: 32,
      Memory: NETGUARD_MEMORY_BYTES,
      // BOS-4100: a guard fault can repeat a line every 15 seconds; Docker's default log would grow with it.
      LogConfig: LOG_CONFIG,
      RestartPolicy: { Name: "no" },
    },
  };
}
