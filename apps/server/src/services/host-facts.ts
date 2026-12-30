// Host facts (BOS-427, extends DR-008 Q2): what each host says about itself, read from the record the host
// deployer writes on every tick (outbox/host.json). Today that is the owner's login account there and the
// ownership (owner, group, mode) of the folders it knows, read with `stat` and never their contents. Each
// folder also names its role (BOS-541: install, deployer, backups, data, secrets), so R6 treats backups as
// private by what the host says they are, not by what their name looks like.
//
// The server never runs anything on the host. A missing or half-written file (an older deployer, or a host
// that hasn't ticked yet) reads as "no facts", and the card lint then only checks that a block names a host
// and an account, never that a guess about permissions is right.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { settings } from "../db/schema.js";
import type { HostFacts, Ownership } from "./steps.js";
import { FOLDER_ROLES } from "./steps.js";
import type { BackupsReport, DockerDf } from "./data-health.js";

/** One folder's ownership as the host recorded it. Read with `stat` only: owner and group are names, mode is octal.
 * `roles` says what the host uses the folder for (BOS-541); folded to a single `role` below, which is what R6
 * reads. An older deployer that writes no role still gets a record, just one R6 treats by name as before. */
const OwnershipRow = z.object({
  path: z.string().regex(/^\//),
  owner: z.string().min(1),
  group: z.string().min(1),
  mode: z.string().regex(/^[0-7]{3,4}$/),
  role: z.enum(FOLDER_ROLES).optional(),
  roles: z.array(z.enum(FOLDER_ROLES)).optional(),
});

/** The record the host deployer writes: its own name, the owner's login there, and what it knows about its folders. */
const HostRecord = z.object({
  version: z.literal(1),
  name: z.string().min(1).max(64),
  writtenAt: z.string(),
  /** The account the owner logs in as, when the deployer can tell; absent if it can't. Never "root". */
  login: z.string().min(1).max(64).optional(),
  ownership: z.array(OwnershipRow).default([]),
  // BOS-419 (DR-008, DR-023, DR-024): more allowlisted facts. Every section is optional (an older deployer writes
  // none), and each is parsed loosely: a section in the wrong shape reads as absent, never as "no record at all".
  // BOS-986: `probeWhy` is one short, already-redacted line from the host saying which part of the read failed.
  repo: z.object({ origin: z.string(), originHost: z.string().default(""), embeddedCredentials: z.boolean().default(false), probe: z.string(), probedAt: z.string().default(""), probeWhy: z.string().default("") }).optional().catch(undefined),
  paths: z.object({ install: z.string(), src: z.string(), deployer: z.string() }).optional().catch(undefined),
  /** BOS-990: sha256 of the script the deployer runs from, and of the copy in the checkout (the live version). Empty = unreadable. */
  deployer: z.object({ scriptSha: z.string().regex(/^[0-9a-f]{64}$/).or(z.literal("")).default(""), repoSha: z.string().regex(/^[0-9a-f]{64}$/).or(z.literal("")).default("") }).optional().catch(undefined),
  /** BOS-4512: the commit the running launcher image was built from (its image label), so a by-hand update's launcher step closes on evidence. Empty = no launcher running, or an image without the label. */
  launcher: z.object({ imageCommit: z.string().regex(/^[0-9a-f]{40}$/).or(z.literal("")).default("") }).optional().catch(undefined),
  compose: z.object({
    files: z.array(z.string()).default([]), bluegreen: z.boolean().default(false), liveColour: z.string().default(""),
    /** BOS-4108: this install's own Compose project and stack, so another project's containers are never counted as its server or database. */
    project: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,100}$/).optional().catch(undefined),
    stack: z.string().regex(/^[a-z0-9][a-z0-9]{0,15}$/).optional().catch(undefined),
  }).optional().catch(undefined),
  /** DR-052: the .env file the stack is started with, as the deployer knows it (never worked out on the server from
   * the src folder: that is right on one host and not on every host). Absent from an older deployer. */
  env: z.object({ file: z.string().regex(/^\/[A-Za-z0-9_./-]{1,300}$/) }).optional().catch(undefined),
  network: z.object({ addresses: z.array(z.string()).default([]), ports: z.record(z.string(), z.string()).default({}) }).optional().catch(undefined),
  /** The ntfy add-on's own https address (NTFY_BASE_URL), the one the phone app subscribes at. Absent: not reported. */
  ntfy: z.object({
    baseUrl: z.string().regex(/^https:\/\/[A-Za-z0-9.-]{1,253}(:\d{1,5})?(\/[A-Za-z0-9._~/-]{0,100})?$/).optional().catch(undefined),
    /** The ntfy container's name on the host, for `docker exec`. */
    container: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/).optional().catch(undefined),
    /** false: ntfy runs but shares no Docker network with a running server container, so the name "ntfy" can't resolve
     * for pushes (under blue/green: start ntfy with deploy/ntfy-bluegreen.yml). Absent: not checked. */
    serverReach: z.boolean().optional().catch(undefined),
  }).optional().catch(undefined),
  /** BOS-1004: whether the host can seal a phone-login password (it needs openssl). Absent: an older deployer, treated as unknown. */
  phoneLogin: z.object({ openssl: z.boolean() }).optional().catch(undefined),
  memory: z.object({ totalKb: z.number().int().nonnegative(), availableKb: z.number().int().nonnegative() }).optional().catch(undefined),
  // BOS-4108: per container, its memory in use, its memory limit, its log file's size and its log size limit (bytes).
  // A container Docker could not read has no memoryBytes (never 0: a failed read is left out); a container with no
  // limit has no limit field; a driver with no log file has no log fields. Folded into facts named
  // `container.<name>.memoryBytes`, `.memoryLimitBytes`, `.logBytes`, `.logLimitBytes` below.
  containers: z
    .record(
      z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),
      z.object({
        memoryBytes: z.number().int().nonnegative().optional(),
        memoryLimitBytes: z.number().int().nonnegative().optional(),
        logBytes: z.number().int().nonnegative().optional(),
        logLimitBytes: z.number().int().nonnegative().optional(),
        /** BOS-4108: labels that say which project/stack/install the container belongs to. */
        project: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,100}$/).optional().catch(undefined),
        service: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/).optional().catch(undefined),
        stack: z.string().regex(/^[a-z0-9][a-z0-9]{0,15}$/).optional().catch(undefined),
        install: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/).optional().catch(undefined),
        launcher: z.boolean().optional().catch(undefined),
      }),
    )
    .optional()
    .catch(undefined),
  addons: z.record(z.string(), z.string()).optional().catch(undefined),
  // BOS-986: a record of numbers and short strings, or (container_status.stopped) a short list of {name,status,exit,since}.
  // A value in another shape reads as absent rather than breaking the whole report.
  checks: z
    .record(
      z.string(),
      z.record(
        z.string(),
        z.union([
          z.union([z.number(), z.string()]),
          z
            .array(z.object({ name: z.string().max(200), status: z.string().max(40), exit: z.union([z.number(), z.string()]).transform(String), since: z.string().max(120) }))
            .max(200),
        ]),
      ),
    )
    .optional()
    .catch(undefined),
  /** BOS-770: each BOSSMAN_NETGUARD_ALLOW line in .env, in file order, as its host:port entries (Compose uses only the last). */
  netguardEnv: z.object({ envFound: z.boolean().default(true), lines: z.array(z.array(z.string().regex(/^[A-Za-z0-9.-]{1,253}:\d{1,5}$/)).max(100)).max(16) }).optional().catch(undefined),
  /** BOS-2919: Docker's disk use from `docker system df`, once a day. Each category has its size and reclaimable bytes;
   * `probeWhy` says why it is missing. A record in another shape reads as absent, never as no record at all. */
  docker: z
    .object({
      images: z.object({ size: z.number().int().nonnegative(), reclaimable: z.number().int().nonnegative() }).optional().catch(undefined),
      buildCache: z.object({ size: z.number().int().nonnegative(), reclaimable: z.number().int().nonnegative() }).optional().catch(undefined),
      volumes: z.object({ size: z.number().int().nonnegative(), reclaimable: z.number().int().nonnegative() }).optional().catch(undefined),
      containers: z.object({ size: z.number().int().nonnegative(), reclaimable: z.number().int().nonnegative() }).optional().catch(undefined),
      probeWhy: z.string().default("").optional(),
    })
    .optional()
    .catch(undefined),
  /** BOS-4053: database backup folder sizes in bytes and file counts (update, rebuild and daily dumps), and the size limit
   * the clean-up works to (0: off). A limit in another shape reads as absent, never as no sizes at all. */
  backups: z
    .object({
      totalBytes: z.number().int().nonnegative(),
      limitBytes: z.number().int().nonnegative().optional().catch(undefined),
      bossman: z.object({ bytes: z.number().int().nonnegative(), files: z.number().int().nonnegative() }),
      rebuild: z.object({ bytes: z.number().int().nonnegative(), files: z.number().int().nonnegative() }),
      daily: z.object({ bytes: z.number().int().nonnegative(), files: z.number().int().nonnegative() }),
    })
    .optional()
    .catch(undefined),
});
export type HostRecord = z.infer<typeof HostRecord>;

/** BOS-4108: which part of this install a container belongs to. */
export type ContainerPart = "server" | "database" | "runner" | "other";
/** BOS-4108: one container's memory and log readings from the host's report, as the Server health panel and the agents'
 * host facts use them. A null is a figure the host did not report (memory not read, no limit set, or no log file).
 * BOS-4655: `logLimited` is set on image installs from Docker's log driver/config, so containers without a log limit are
 * named even though `logBytes` is not measured there. */
export type HostContainerReading = { name: string; memoryBytes: number | null; memoryLimitBytes: number | null; logBytes: number | null; logLimitBytes: number | null; logLimited?: boolean; part: ContainerPart };

/** BOS-4655: one container's reading as reported by the image-install updater (no logBytes: Docker API does not report log size). */
export type ImageContainerEntry = {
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

/** BOS-4655: the image-install updater's per-container readings snapshot. */
export type ImageContainersReport = {
  install: string;
  checkedAt: string;
  containers: Record<string, ImageContainerEntry>;
};

/** BOS-4655: container readings together with when they were read and whether they are past HOST_REPORT_STALE_MS. */
export type HostContainersStatus = {
  readings: HostContainerReading[];
  readAt: string | null;
  stale: boolean;
};

/** BOS-4108: the part a container belongs to, using only labels that name this install's own project, install or
 * stack; anything from another project (Penpot, staging, an unrelated app) is "other". */
export function containerPart(
  name: string,
  c: { project?: string; service?: string; stack?: string; install?: string; launcher?: boolean },
  ownProject: string,
  ownStack: string,
): ContainerPart {
  const proj = c.project?.toLowerCase();
  const install = c.install?.toLowerCase();
  const own = c.launcher === true
    ? install
      ? install === ownProject
      : c.stack
        ? c.stack === ownStack
        : true
    : proj
      ? proj === ownProject
      : install
        ? install === ownProject
        : false;
  if (!own) return "other";
  if (c.launcher === true) return "runner";
  const svc = c.service ?? "";
  if (svc === "db" || svc.startsWith("postgres")) return "database";
  if (svc === "server" || svc === "server-blue" || svc === "server-green") return "server";
  if (ownProject) {
    if (name === `${ownProject}-server` || name === `${ownProject}-server-blue` || name === `${ownProject}-server-green`) return "server";
    if (name === `${ownProject}-db` || name === `${ownProject}-db-1`) return "database";
  }
  if (/^server(-(blue|green))?$/.test(name)) return "server";
  if (/^db(-1)?$/.test(name)) return "database";
  if (/^runner-/.test(svc)) return "runner";
  return "other";
}

/** One fact on the settings record: its value, where it came from, and a conflict when the host and the owner disagree. */
export type HostFact = {
  value: string;
  /** "host" = the deployer reported it; "owner" = the owner confirmed it because the host can't detect it. */
  source: "host" | "owner";
  /** When the host last reported it, or when the owner confirmed it. */
  at: string;
  /** Set when the owner confirmed a value and the host later reported a different one; the host's value wins. */
  conflict?: { confirmed: string; reported: string };
};
export type HostFactsRecord = { facts: Record<string, HostFact>; hostName: string | null; reportedAt: string | null };

export const HOST_FACTS_KEY = "host_facts";
/** Facts only the owner can give (the host can't see them). Anything else the host reports can't be overridden. */
export const OWNER_FACTS = ["network.publicAddress", "repo.deployKeyAdded"] as const;
/** A report older than this is not used to merge add-on states (the deployer ticks every minute). */
export const HOST_REPORT_FRESH_MS = 30 * 60_000;
/** BOS-2890 review, item 5: the "This host" panel says the report has gone quiet once it is older than this. It is far
 * under HOST_REPORT_FRESH_MS (the deployer ticks every minute) so the owner hears it while the facts are still used,
 * and long enough that a deploy (which holds the deployer's lock, so its ticks stop until it ends) never trips it. */
export const HOST_REPORT_STALE_MS = 15 * 60_000;

const csv = (a: string[]) => a.join(",");
/** One stopped container as the host reported it (BOS-986): its name, the state it is in, its exit code and since. */
export type StoppedContainer = { name: string; status: string; exit: string; since: string };
/** The containers reported as not running, each named: what the panel needs to say which ones and why. */
export const STOPPED_CONTAINERS_KEY = "check.container_status.stopped.names";
/** A folder or file name that is safe to put in a command the owner pastes as it is: no spaces, quotes or `$`. */
const PLAIN_PATH = /^[A-Za-z0-9_./-]{1,300}$/;
/**
 * DR-052: the docker compose prefix for this host (`{{host.compose.cmd}}`), so a step says
 * `{{host.compose.cmd}} restart <service>` and never builds paths by hand. It is what the host deployer itself
 * runs: `docker compose` from the checkout (paths.src), which is where Compose reads the project's .env, with the
 * reported compose files (COMPOSE_FILE) named with -f, since the owner's shell may not have COMPOSE_FILE set.
 * Built only from facts the host reported; missing or unsafe (a space, a quote) means no fact, never a guess.
 */
export function composeCommand(r: Pick<HostRecord, "paths" | "compose">): string | null {
  const src = r.paths?.src;
  if (!src || !src.startsWith("/") || !PLAIN_PATH.test(src)) return null;
  const files = r.compose?.files ?? [];
  if (files.some((f) => !PLAIN_PATH.test(f))) return null;
  return [`cd ${src} && docker compose`, ...files.map((f) => `-f ${f}`)].join(" ");
}

/** The host's record flattened into dotted keys with string values. Only allowlisted fields exist in the record,
 * so only allowlisted keys come out; a value is never longer than a short string. */
export function flattenHostRecord(r: HostRecord): Record<string, string> {
  const o: Record<string, string> = {};
  if (r.repo) {
    o["repo.origin"] = r.repo.origin; o["repo.originHost"] = r.repo.originHost; o["repo.probe"] = r.repo.probe;
    o["repo.embeddedCredentials"] = String(r.repo.embeddedCredentials);
    // BOS-986: why the read of the code host failed, so the panel can say it rather than a bare "failed".
    o["repo.probeWhy"] = r.repo.probeWhy;
  }
  if (r.paths) { o["paths.install"] = r.paths.install; o["paths.src"] = r.paths.src; o["paths.deployer"] = r.paths.deployer; }
  if (r.deployer) { if (r.deployer.scriptSha) o["deployer.scriptSha"] = r.deployer.scriptSha; if (r.deployer.repoSha) o["deployer.repoSha"] = r.deployer.repoSha; }
  if (r.launcher?.imageCommit) o["launcher.imageCommit"] = r.launcher.imageCommit;
  if (r.compose) { o["compose.files"] = csv(r.compose.files); o["compose.bluegreen"] = String(r.compose.bluegreen); o["compose.liveColour"] = r.compose.liveColour; }
  if (r.env) o["env.file"] = r.env.file;
  const cmd = composeCommand(r);
  if (cmd) o["compose.cmd"] = cmd;
  if (r.network) {
    o["network.addresses"] = csv(r.network.addresses);
    for (const [k, v] of Object.entries(r.network.ports)) o[`network.port.${k}`] = v;
  }
  if (r.ntfy?.baseUrl) o["ntfy.baseUrl"] = r.ntfy.baseUrl;
  if (r.ntfy?.container) o["ntfy.container"] = r.ntfy.container;
  if (r.phoneLogin) o["phoneLogin.openssl"] = String(r.phoneLogin.openssl);
  if (r.ntfy?.serverReach !== undefined) o["ntfy.serverReach"] = String(r.ntfy.serverReach);
  if (r.memory) { o["memory.totalKb"] = String(r.memory.totalKb); o["memory.availableKb"] = String(r.memory.availableKb); }
  // BOS-4108: each container's memory in use, memory limit, log size and log limit, so an agent can say what holds the
  // memory and which log can grow without limit. Names are the host's own container names (including `-`, allowed for
  // this fact prefix below).
  if (r.containers) {
    for (const [name, c] of Object.entries(r.containers)) {
      const base = `container.${name}`;
      if (c.memoryBytes !== undefined) o[`${base}.memoryBytes`] = String(c.memoryBytes);
      if (c.memoryLimitBytes !== undefined) o[`${base}.memoryLimitBytes`] = String(c.memoryLimitBytes);
      if (c.logBytes !== undefined) o[`${base}.logBytes`] = String(c.logBytes);
      if (c.logLimitBytes !== undefined) o[`${base}.logLimitBytes`] = String(c.logLimitBytes);
    }
  }
  // BOS-2919: Docker's disk use per category (size and reclaimable bytes). Empty when a category wasn't reported.
  if (r.docker) {
    for (const [cat, v] of Object.entries({ images: r.docker.images, buildCache: r.docker.buildCache, volumes: r.docker.volumes, containers: r.docker.containers })) {
      if (!v) continue;
      o[`docker.${cat}.size`] = String(v.size);
      o[`docker.${cat}.reclaimable`] = String(v.reclaimable);
    }
    // BOS-2919: why Docker's disk use is missing, the way repo.probeWhy works: empty when it was read.
    if (r.docker.probeWhy) o["docker.probeWhy"] = r.docker.probeWhy;
  }
  // BOS-4053: database backup folder sizes in bytes and counts (update, rebuild and daily dumps).
  if (r.backups) {
    o["backups.totalBytes"] = String(r.backups.totalBytes);
    if (r.backups.limitBytes !== undefined) o["backups.limitBytes"] = String(r.backups.limitBytes);
    o["backups.bossman.bytes"] = String(r.backups.bossman.bytes);
    o["backups.bossman.files"] = String(r.backups.bossman.files);
    o["backups.rebuild.bytes"] = String(r.backups.rebuild.bytes);
    o["backups.rebuild.files"] = String(r.backups.rebuild.files);
    o["backups.daily.bytes"] = String(r.backups.daily.bytes);
    o["backups.daily.files"] = String(r.backups.daily.files);
  }
  for (const [k, v] of Object.entries(r.addons ?? {})) o[`addon.${k}`] = v;
  for (const [check, fields] of Object.entries(r.checks ?? {}))
    for (const [k, v] of Object.entries(fields)) {
      // BOS-986: the named stopped containers are a short list, so it is flattened as a plain count and the names
      // are carried in their own key below, for the panel. Any other list (none today) reads as its count.
      if (Array.isArray(v)) {
        o[`check.${check}.${k}`] = String(v.length);
        if (check === "container_status" && k === "stopped" && v.length)
          // BOS-986: entries are joined with "; ", which can never appear inside a container name, so the panel can
          // split them back apart. Joining with ", " broke them, because each entry already contains ", " (exit code,
          // since when) and the panel split every one into fragments.
          o[STOPPED_CONTAINERS_KEY] = v.map((c) => `${c.name} (${c.status}${c.exit ? `, exit ${c.exit}` : ""}${c.since ? `, ${c.since}` : ""})`).join("; ");
        continue;
      }
      // BOS-2481: no unhealthy containers means no names, and an empty fact reads as "missing" on the panel.
      // BOS-2680: the same for the last health-probe reason.
      if (check === "container_status" && (k === "unhealthyNames" || k === "unhealthyWhere" || k === "unhealthyReason" || k === "stagingUnhealthyNames" || k === "stagingStoppedNames") && !String(v).trim()) continue;
      o[`check.${check}.${k}`] = String(v);
    }
  // BOS-4108: a `container.<name>.<field>` key carries the host's container name, and container names use `-`, so such a
  // key may hold one; every other fact keeps the strict name (a hyphenated port or add-on name is still dropped).
  for (const k of Object.keys(o)) if (!(/^container\.[A-Za-z0-9_.-]{1,120}$/.test(k) || /^[A-Za-z0-9_.]{1,80}$/.test(k)) || o[k]!.length > 500) delete o[k];
  return o;
}


/** BOS-4655: flattens the image-install updater's container readings into `container.<name>.*` host facts.
 * Never writes `logBytes` (Docker's API does not report log file size) and omits any unread figure (never 0). */
export function flattenImageContainers(r: ImageContainersReport): Record<string, string> {
  const o: Record<string, string> = {};
  for (const [name, c] of Object.entries(r.containers)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name)) continue;
    const base = `container.${name}`;
    if (typeof c.memoryBytes === "number" && Number.isSafeInteger(c.memoryBytes) && c.memoryBytes >= 0) o[`${base}.memoryBytes`] = String(c.memoryBytes);
    if (typeof c.memoryLimitBytes === "number" && Number.isSafeInteger(c.memoryLimitBytes) && c.memoryLimitBytes > 0) o[`${base}.memoryLimitBytes`] = String(c.memoryLimitBytes);
    if (typeof c.logLimitBytes === "number" && Number.isSafeInteger(c.logLimitBytes) && c.logLimitBytes > 0) o[`${base}.logLimitBytes`] = String(c.logLimitBytes);
  }
  for (const k of Object.keys(o)) if (!/^container\.[A-Za-z0-9_.-]{1,120}$/.test(k) || o[k]!.length > 500) delete o[k];
  return o;
}

/** The recorded hosts a card may name, for the lint (`lintOwnerSteps`). Falls back to an empty list. */
export function hostFactsService(deps: { dir?: string; log?: (msg: string) => void; db?: Db; now?: () => Date; imageContainers?: () => Promise<ImageContainersReport | null>; imageContainersLastAt?: () => string | null }) {
  const now = deps.now ?? (() => new Date());
  /** BOS-4655: serialises load -> merge -> save across sync() and confirm() so a slow external read never overwrites a concurrent confirmation. */
  let writeChain: Promise<unknown> = Promise.resolve();
  function withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = writeChain.then(fn, fn);
    writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
  function isFreshReading(iso: string): boolean {
    const at = Date.parse(iso);
    return Number.isFinite(at) && now().getTime() - at <= HOST_REPORT_STALE_MS;
  }
  /** Read the host's own record; null when there is none (an older deployer) or it is unreadable. */
  async function read(): Promise<HostRecord | null> {
    if (!deps.dir) return null;
    try {
      const raw = await readFile(path.join(deps.dir, "outbox", "host.json"), "utf8");
      return HostRecord.parse(JSON.parse(raw));
    } catch {
      return null; // missing, half-written or from a newer deployer: treated as "no facts"
    }
  }

  /** The facts the card lint uses, in the shape steps.ts expects. A folder with several roles keeps the one that
   * matters most to R6 (backups, data, secrets before install and deployer), so one field says what it is. */
  async function hosts(): Promise<HostFacts[]> {
    const r = await read();
    if (!r) return [];
    const ownership: Ownership[] = r.ownership.map(({ role, roles, ...o }) => {
      const all = [...(roles ?? []), ...(role ? [role] : [])].sort((a, b) => FOLDER_ROLES.indexOf(a) - FOLDER_ROLES.indexOf(b));
      return all.length ? { ...o, role: all[0]! } : o;
    });
    return [{ name: r.name, ...(r.login ? { login: r.login } : {}), ownership }];
  }

  async function load(): Promise<HostFactsRecord> {
    if (!deps.db) return { facts: {}, hostName: null, reportedAt: null };
    const [row] = await deps.db.select({ value: settings.value }).from(settings).where(eq(settings.key, HOST_FACTS_KEY));
    const v = row?.value as Partial<HostFactsRecord> | undefined;
    return { facts: v?.facts ?? {}, hostName: v?.hostName ?? null, reportedAt: v?.reportedAt ?? null };
  }
  async function save(rec: HostFactsRecord): Promise<void> {
    if (!deps.db) return;
    await deps.db.insert(settings).values({ key: HOST_FACTS_KEY, value: rec }).onConflictDoUpdate({ target: settings.key, set: { value: rec } });
  }

  type ExternalFacts = { kind: "host"; record: HostRecord } | { kind: "image"; report: ImageContainersReport } | null;

  /** Reads host.json or the image-install updater's container readings outside the write lock so slow I/O never blocks confirm(). */
  async function readExternal(): Promise<ExternalFacts> {
    const r = await read();
    if (r) return { kind: "host", record: r };
    if (!deps.imageContainers) return null;
    const img = await deps.imageContainers().catch(() => null);
    if (!img || !isFreshReading(img.checkedAt)) return null;
    return { kind: "image", report: img };
  }

  async function foldExternalLocked(ext: ExternalFacts): Promise<HostFactsRecord> {
    const prev = await load();
    if (!ext) return prev;
    const reported = ext.kind === "host" ? flattenHostRecord(ext.record) : flattenImageContainers(ext.report);
    const at = ext.kind === "host" ? ext.record.writtenAt : ext.report.checkedAt;
    // BOS-4655: keep hostName null on image installs so host-deployer checks (deployerScript, host.checks, host warnings) never fire.
    const hostName = ext.kind === "host" ? ext.record.name : null;
    const facts: Record<string, HostFact> = {};
    for (const [k, v] of Object.entries(reported)) {
      const old = prev.facts[k];
      const confirmed = old?.source === "owner" ? old.value : old?.conflict?.confirmed;
      facts[k] = confirmed !== undefined && confirmed !== v ? { value: v, source: "host", at, conflict: { confirmed, reported: v } } : { value: v, source: "host", at };
    }
    for (const [k, f] of Object.entries(prev.facts)) if (f.source === "owner" && !(k in reported)) facts[k] = f;
    const rec: HostFactsRecord = { facts, hostName, reportedAt: at };
    if (JSON.stringify(rec) !== JSON.stringify(prev)) await save(rec);
    return rec;
  }

  /** Fold the host's latest report into the settings record. Reported facts replace older ones; an owner-confirmed
   * fact stays until the host reports the same key, and a different value there is kept as a conflict (the host's
   * value wins). A fact the host stops reporting is dropped, so a card can't be filled from a stale one. */
  async function sync(): Promise<HostFactsRecord> {
    const ext = await readExternal();
    return withWriteLock(() => foldExternalLocked(ext));
  }

  /** The owner confirms a fact the host can't detect. Only keys on OWNER_FACTS, or keys the host doesn't report. */
  async function confirm(key: string, value: string): Promise<HostFactsRecord> {
    if (!/^[A-Za-z0-9_.]{1,80}$/.test(key)) throw new Error("That isn't a fact name.");
    value = value.trim();
    if (!value || value.length > 500) throw new Error("A fact needs a value of 1 to 500 characters.");
    const ext = await readExternal();
    return withWriteLock(async () => {
      const rec = await foldExternalLocked(ext);
      if (rec.facts[key]?.source === "host") throw new Error("The host reports that fact itself, so it can't be confirmed by hand.");
      const next: HostFactsRecord = { ...rec, facts: { ...rec.facts, [key]: { value, source: "owner", at: now().toISOString() } } };
      await save(next);
      return next;
    });
  }

  /** A fact's value for a card token, or null when it is missing. */
  async function value(key: string): Promise<string | null> {
    const rec = await sync();
    return rec.facts[key]?.value ?? null;
  }

  /** Every recorded fact's value, for filling `{{host.…}}` tokens. Undefined when the steps use no host token, so
   * a card without one never waits on the settings record. */
  async function valuesFor(...fields: Array<readonly string[] | string | undefined>): Promise<Record<string, string> | undefined> {
    // BOS-1660: every owner-visible field counts (the question, the options, triedFirst, the steps), not only the steps.
    if (!fields.some((f) => (typeof f === "string" ? [f] : f ?? []).some((s) => s.includes("{{")))) return undefined;
    const rec = await sync();
    return Object.fromEntries(Object.entries(rec.facts).map(([k, f]) => [k, f.value]));
  }

  /** The add-on states the host reported, if the report is fresh enough to trust. */
  async function reportedAddons(): Promise<Record<string, string>> {
    const r = await read();
    if (!r?.addons) return {};
    const age = now().getTime() - Date.parse(r.writtenAt);
    return Number.isFinite(age) && age <= HOST_REPORT_FRESH_MS ? r.addons : {};
  }

  /** The name the host deployer reports for the server itself (BOS-774), for the card lint: a card that names a
   * different host is refused. null when there is no report yet, so the lint can say so rather than guess. */
  async function serverHost(): Promise<string | null> {
    const r = await read();
    return r?.name ?? null;
  }

  /** The BOSSMAN_NETGUARD_ALLOW lines the host last reported from .env (BOS-770), with when; null when it reports none (an older deployer, or no deployer). */
  async function netguardEnv(): Promise<{ envFound: boolean; lines: string[][]; reportedAt: string } | null> {
    const r = await read();
    return r?.netguardEnv ? { ...r.netguardEnv, reportedAt: r.writtenAt } : null;
  }

  /** BOS-990: the deployer script's fingerprints from the host's last report. null = no report at all; an empty
   * `scriptSha` = the host reported but its deployer is too old to say what script it runs. */
  async function deployerScript(): Promise<{ scriptSha: string; repoSha: string; reportedAt: string } | null> {
    // BOS-1057: read the same record the "This host" facts come from (sync keeps the last report when host.json is
    // missing or unreadable right now), so the line shows whenever the facts do instead of vanishing as "none".
    // BOS-4655: an image install has no host deployer (hostName is null), so return null there.
    const rec = await sync();
    if (!rec.reportedAt || !rec.hostName) return null;
    return { scriptSha: rec.facts["deployer.scriptSha"]?.value ?? "", repoSha: rec.facts["deployer.repoSha"]?.value ?? "", reportedAt: rec.reportedAt };
  }

  /** BOS-4512: the commit the host's running launcher image was built from, or null when the host doesn't say (no report, no launcher running, or an image built without the label). */
  async function launcherImageCommit(): Promise<string | null> {
    const rec = await sync();
    if (!rec.reportedAt) return null;
    const v = rec.facts["launcher.imageCommit"]?.value;
    return v && /^[0-9a-f]{40}$/.test(v) ? v : null;
  }

  /** BOS-2890 review, item 5: is the "This host" report older than HOST_REPORT_STALE_MS? Read from the live file (not
   * the kept record, which outlives a report that stops coming), so a stuck report is noticed on the panel rather than
   * only when a card happens to want a fact. null when there is no report at all (the panel says that already) or it
   * can't be read. `ageMs` is how old it is; the panel words it. */
  async function reportAge(): Promise<{ ageMs: number; stale: boolean; reportedAt: string } | null> {
    const r = await read();
    if (!r?.writtenAt) return null;
    const at = Date.parse(r.writtenAt);
    if (!Number.isFinite(at)) return null;
    const ageMs = Math.max(0, now().getTime() - at);
    return { ageMs, stale: ageMs > HOST_REPORT_STALE_MS, reportedAt: r.writtenAt };
  }

  /** BOS-2919: Docker's disk use as the host last reported it (from `docker system df`), for the daily reading and the
   * disk-trend warning. null when the report has no docker section (an older reporter, or Docker absent). */
  async function dockerDf(): Promise<DockerDf | null> {
    const r = await read();
    if (!r?.docker) return null;
    const { images, buildCache, volumes, containers } = r.docker;
    const out: DockerDf = {};
    if (images) out.images = images;
    if (buildCache) out.buildCache = buildCache;
    if (volumes) out.volumes = volumes;
    if (containers) out.containers = containers;
    return Object.keys(out).length ? out : null;
  }

  function mapImageContainers(img: ImageContainersReport): HostContainerReading[] {
    const ownProject = img.install.toLowerCase();
    return Object.entries(img.containers).map(([name, c]) => ({
      name,
      memoryBytes: c.memoryBytes ?? null,
      memoryLimitBytes: c.memoryLimitBytes ?? null,
      logBytes: null,
      logLimitBytes: c.logLimitBytes ?? null,
      ...(c.logLimited !== undefined ? { logLimited: c.logLimited } : {}),
      part: containerPart(name, c, ownProject, ""),
    }));
  }

  /** BOS-4108 / BOS-4655: each container's memory in use, memory limit, log size (source installs only) and log limit,
   * from the host's newest report or, on an image install, from the updater's Docker API readings. */
  async function containers(): Promise<HostContainerReading[]> {
    const r = await read();
    if (r?.containers) {
      const ownProject = r.compose?.project?.toLowerCase() ?? "";
      const ownStack = r.compose?.stack ?? "";
      return Object.entries(r.containers).map(([name, c]) => ({
        name,
        memoryBytes: c.memoryBytes ?? null,
        memoryLimitBytes: c.memoryLimitBytes ?? null,
        logBytes: c.logBytes ?? null,
        logLimitBytes: c.logLimitBytes ?? null,
        part: containerPart(name, c, ownProject, ownStack),
      }));
    }
    if (!deps.imageContainers) return [];
    const img = await deps.imageContainers().catch(() => null);
    if (!img || !isFreshReading(img.checkedAt)) return [];
    return mapImageContainers(img);
  }

  /** BOS-4655: per-container readings together with when they were read and whether they are past HOST_REPORT_STALE_MS,
   * so Server health withholds old figures and shows "not read since <time>" instead. */
  async function containersStatus(): Promise<HostContainersStatus> {
    const r = await read();
    if (r?.containers) {
      if (!isFreshReading(r.writtenAt)) return { readings: [], readAt: r.writtenAt, stale: true };
      const ownProject = r.compose?.project?.toLowerCase() ?? "";
      const ownStack = r.compose?.stack ?? "";
      const readings = Object.entries(r.containers).map(([name, c]) => ({
        name,
        memoryBytes: c.memoryBytes ?? null,
        memoryLimitBytes: c.memoryLimitBytes ?? null,
        logBytes: c.logBytes ?? null,
        logLimitBytes: c.logLimitBytes ?? null,
        part: containerPart(name, c, ownProject, ownStack),
      }));
      return { readings, readAt: r.writtenAt, stale: false };
    }
    if (deps.imageContainers) {
      const img = await deps.imageContainers().catch(() => null);
      if (img) {
        if (!isFreshReading(img.checkedAt)) return { readings: [], readAt: img.checkedAt, stale: true };
        return { readings: mapImageContainers(img), readAt: img.checkedAt, stale: false };
      }
      let lastAt = deps.imageContainersLastAt?.() ?? null;
      if (!lastAt && deps.db) {
        const prev = await load();
        if (!prev.hostName && prev.reportedAt && Object.keys(prev.facts).some((k) => k.startsWith("container."))) lastAt = prev.reportedAt;
      }
      if (lastAt) return { readings: [], readAt: lastAt, stale: true };
    }
    return { readings: [], readAt: null, stale: false };
  }

  /** BOS-4053: database backup folder sizes as the host last reported them, for the disk breakdown and alert. */
  async function backupsReport(): Promise<BackupsReport | null> {
    const r = await read();
    return r?.backups ?? null;
  }

  return { read, hosts, serverHost, deployerScript, launcherImageCommit, reportAge, load, sync, confirm, value, valuesFor, reportedAddons, netguardEnv, dockerDf, containers, containersStatus, backupsReport };
}
