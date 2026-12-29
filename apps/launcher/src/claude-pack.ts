// The Claude pack installer (DR-050, BOS-972): before a runner starts, the launcher runs the runner image
// once more as a one-shot container that installs Claude Code into the bossman-claude named volume and marks
// it ready. The runner then mounts that volume read-only. If the installer fails (no internet, npm down), the
// runner still starts and reports Claude absent: OpenCode and Codex keep working. Nothing here is a bypass:
// the installer holds no extra capability and mounts no company data, only the shared pack volume.
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type Docker } from "./docker.js";
import { CLAUDE_PACK_TARGET, LOG_CONFIG, claudePackVolume, claudePackVolumeOf, installLabels, runnerImageOf, type LauncherConfig } from "./spec.js";

/** Where the runner image copies the pinned package.json and lockfile (root-owned). */
export const PACK_SOURCE = "/opt/bossman-claude-pack";
/** Where the installer (and the runner, read-only) mounts the named volume. */
export const PACK_ROOT = CLAUDE_PACK_TARGET;

/**
 * The named volume holding the pack, stack-scoped so two stacks on a host don't share one (BOS-69).
 * Docker creates it on first mount, so there is no volume-create call to fail.
 */
export const packVolume = (stack?: string) => claudePackVolume(stack);
/** The one-shot installer container's name, stack- and company-scoped like the runner's. */
export const packContainerName = (slug: string, stack?: string) => `${stack ? `boss-man-${stack}` : "boss-man"}-claude-pack-${slug}`;

/** How long the installer may run before the launcher gives up on it (npm ci is slow on a fresh volume). */
export const PACK_INSTALL_TIMEOUT_MS = 15 * 60_000;

/**
 * The Docker create request for the one-shot installer. It runs the runner image's own installer command,
 * mounts the pack volume read-write (the only thing it writes) and the image's pinned source read-only from
 * the image itself. It joins the stack network so npm ci can reach the registry (honouring a proxy/extra CA
 * the network already provides), and holds no capability. Snapshot-tested: change it on purpose only.
 */
export function packInstallerSpec(cfg: LauncherConfig, slug: string, image: string = runnerImageOf(cfg)) {
  return {
    Image: image,
    User: "1000:1000",
    Cmd: ["node", "--disable-sigusr1", "--import", "tsx", "src/claude-pack-main.ts"],
    Env: [`BOSSMAN_CLAUDE_PACK=${PACK_ROOT}`, `BOSSMAN_CLAUDE_PACK_SOURCE=${PACK_SOURCE}`],
    Labels: { "boss-man.claude-pack": "1", "boss-man.company": slug, ...(cfg.stack ? { "boss-man.stack": cfg.stack } : {}), ...installLabels(cfg) },
    HostConfig: {
      // A named volume: Docker makes it on first mount. No host folder is exposed, so no company data is.
      Mounts: [{ Type: "volume", Source: claudePackVolumeOf(cfg), Target: PACK_ROOT }],
      NetworkMode: cfg.network,
      CapDrop: ["ALL"],
      CapAdd: [],
      SecurityOpt: ["no-new-privileges:true"],
      Privileged: false,
      Devices: [],
      PidMode: "",
      IpcMode: "private",
      Init: true,
      // Smaller than a runner: npm ci needs a couple of GB, not a runner's whole budget.
      Memory: Math.min(cfg.memoryBytes, 2 * 1024 ** 3),
      PidsLimit: 512,
      LogConfig: LOG_CONFIG,
      RestartPolicy: { Name: "no" },
    },
  };
}

/**
 * BOS-3777: a failed install is remembered in a small file in the company's folder (beside the runner's token, not in a
 * folder the runner mounts), so the launcher can tell the server on its runner list, and a launcher restart doesn't forget it.
 * It is removed when an install works and when the runner is removed.
 * BOS-5077: it also carries the kind of failure and where the automatic retry has got to.
 */
export const PACK_FAULT_FILE = "claude-pack-fault.json";
export type PackFailureKind = "installer" | "timeout" | "network" | "memory" | "canary" | "version" | "error";
export type PackFault = { reason: string; since: string; kind?: PackFailureKind; attempt?: number; nextTryAt?: string; gaveUp?: boolean };

export function writePackFault(companyFolder: string, reasonOrFault: string | Omit<PackFault, "since">, now: Date = new Date()): void {
  const file = path.join(companyFolder, PACK_FAULT_FILE);
  const value: PackFault = { ...(typeof reasonOrFault === "string" ? { reason: reasonOrFault } : reasonOrFault), since: now.toISOString() };
  writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

export function clearPackFault(companyFolder: string): void {
  rmSync(path.join(companyFolder, PACK_FAULT_FILE), { force: true });
}

/** The remembered failure, or null for none (also for a file that can't be read or isn't ours: no line is better than a wrong one). */
export function readPackFault(companyFolder: string): PackFault | null {
  try {
    const v = JSON.parse(readFileSync(path.join(companyFolder, PACK_FAULT_FILE), "utf8")) as Partial<PackFault>;
    if (typeof v.reason !== "string" || !v.reason || typeof v.since !== "string") return null;
    const kinds: PackFailureKind[] = ["installer", "timeout", "network", "memory", "canary", "version", "error"];
    return {
      reason: v.reason.slice(0, 200),
      since: v.since,
      ...(typeof v.kind === "string" && kinds.includes(v.kind as PackFailureKind) ? { kind: v.kind as PackFailureKind } : {}),
      ...(typeof v.attempt === "number" && Number.isInteger(v.attempt) && v.attempt > 0 ? { attempt: v.attempt } : {}),
      ...(typeof v.nextTryAt === "string" && !Number.isNaN(Date.parse(v.nextTryAt)) ? { nextTryAt: v.nextTryAt } : {}),
      ...(v.gaveUp === true ? { gaveUp: true } : {}),
    };
  } catch {
    return null;
  }
}

/** BOS-5077: the gap before each automatic retry after a failed install; after the last, Boss Man stops trying by itself. */
export const PACK_RETRY_GAPS_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000] as const;
export const PACK_MAX_AUTO_RETRIES = PACK_RETRY_GAPS_MS.length;
/** The next retry time after `attempt` failures so far (1 means the first attempt just failed), or null once the limit is reached. */
export function packNextRetry(attempt: number, now: Date): Date | null {
  const gap = PACK_RETRY_GAPS_MS[attempt - 1];
  return gap === undefined ? null : new Date(now.getTime() + gap);
}

/**
 * Per-stack retry state, kept so a launcher restart resumes where it was. It and the installed marker live in `companies/`:
 * on a compose install that is the only part of the data folder the launcher can write. The leading dot can't be a company.
 */
export const PACK_RETRY_FILE = path.join("companies", ".claude-pack-retry.json");
export type PackRetryState = { attempt: number; nextTryAt: string; gaveUp?: boolean };

export function readPackRetryState(dataRoot: string): PackRetryState | null {
  try {
    const v = JSON.parse(readFileSync(path.join(dataRoot, PACK_RETRY_FILE), "utf8")) as Partial<PackRetryState>;
    return typeof v.attempt === "number" && Number.isInteger(v.attempt) && v.attempt > 0 && typeof v.nextTryAt === "string" && !Number.isNaN(Date.parse(v.nextTryAt))
      ? { attempt: v.attempt, nextTryAt: v.nextTryAt, ...(v.gaveUp === true ? { gaveUp: true } : {}) }
      : null;
  } catch {
    return null;
  }
}

export function writePackRetryState(dataRoot: string, state: PackRetryState): void {
  const file = path.join(dataRoot, PACK_RETRY_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

export function clearPackRetryState(dataRoot: string): void {
  rmSync(path.join(dataRoot, PACK_RETRY_FILE), { force: true });
}

/**
 * BOS-5077 (review): the last install on this stack succeeded, so the pack volume has a ready pack. Kept beside the retry
 * state so the server can tell an older runner (which doesn't notice a new pack while running) that it needs a restart.
 */
export const PACK_INSTALLED_FILE = path.join("companies", ".claude-pack-installed.json");
export function markPackInstalled(dataRoot: string, now: Date = new Date()): void {
  const file = path.join(dataRoot, PACK_INSTALLED_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify({ at: now.toISOString() }), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}
export function clearPackInstalled(dataRoot: string): void {
  rmSync(path.join(dataRoot, PACK_INSTALLED_FILE), { force: true });
}
export function readPackInstalled(dataRoot: string): boolean {
  try {
    const v = JSON.parse(readFileSync(path.join(dataRoot, PACK_INSTALLED_FILE), "utf8")) as { at?: unknown };
    return typeof v.at === "string" && !Number.isNaN(Date.parse(v.at));
  } catch {
    return false;
  }
}

/** BOS-5077: plain words for each kind of failed install; the owner can act on them. */
export function packFailureReason(kind: PackFailureKind): string {
  switch (kind) {
    case "installer":
      return "the installer couldn't start";
    case "timeout":
      return `the install didn't finish in ${Math.round(PACK_INSTALL_TIMEOUT_MS / 60_000)} minutes`;
    case "network":
      return "the installer couldn't download Claude Code (no internet, or the package registry couldn't be reached)";
    case "memory":
      return "the installer ran out of memory";
    case "canary":
      return "the install check failed";
    case "version":
      return "the installed Claude Code didn't match the expected version";
    default:
      return "the install stopped with an error";
  }
}

/**
 * BOS-5077: what the installer's log says went wrong. A new installer prints a machine-readable `PACK_FAULT {kind, ...}` line;
 * an older one only prints the raw error, so a few clear patterns still separate the common causes.
 */
export function classifyPackFailure(logs: string, exitCode: number | null): PackFailureKind {
  const kinds: PackFailureKind[] = ["installer", "timeout", "network", "memory", "canary", "version", "error"];
  for (const m of logs.matchAll(/PACK_FAULT (\{[^\n]*\})/g)) {
    try {
      const parsed = JSON.parse(m[1]!) as { kind?: unknown };
      if (typeof parsed.kind === "string" && kinds.includes(parsed.kind as PackFailureKind)) return parsed.kind as PackFailureKind;
    } catch {
      /* a damaged marker: fall through to the patterns */
    }
  }
  if (exitCode === 137 || /out of memory|ENOMEM|JavaScript heap out of memory|\bKilled\b/i.test(logs)) return "memory";
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTCACHED|getaddrinfo|fetch failed|socket hang up|network error/i.test(logs)) return "network";
  if (/canary:?\s*(?:failed|didn't pass)/i.test(logs)) return "canary";
  if (/is pinned|didn't match the expected version|claude --version/i.test(logs)) return "version";
  return "error";
}

/**
 * The install in flight per stack, so all companies on one host share ONE install of the shared pack
 * volume (BOS-972, Dougal/Freddy): two installer containers writing the same content-addressed folder
 * would wipe each other's half-done `npm ci` and can delete a finished pack a runner has mounted. The
 * second caller waits for the first and shares its result instead of starting another install.
 */
const installs = new Map<string, { image: string; run: Promise<PackResult> }>();

/**
 * BOS-3777: what an install came to. A failure carries a few plain words for the owner's Settings page (why Claude Code
 * isn't there), not Docker's words; the technical line stays in the launcher's log. BOS-5077 adds the kind of failure.
 */
export type PackResult = { ok: true } | { ok: false; reason: string; kind: PackFailureKind };

/** BOS-5077: whether an install is running for this stack now (the background retry does not start a second one). */
export function packInstallInFlight(stack?: string): boolean {
  return installs.has(stack ?? "");
}

/**
 * Runs the installer to make the pack ready, if it isn't already (the installer exits 0 at once for a ready
 * folder, so calling it on every create is cheap). Returns whether a ready pack is there afterwards: true on
 * exit 0, false on any failure, which the caller treats as "Claude absent", never as a reason to refuse the
 * runner. A failure is logged so the owner can see why Claude isn't available.
 *
 * Serialised per stack: one install at a time for the shared volume, however many companies start together.
 */
export async function ensurePack(docker: Docker, cfg: LauncherConfig, slug: string, log: (msg: string) => void = () => {}): Promise<boolean> {
  return (await ensurePackResult(docker, cfg, slug, log)).ok;
}

/**
 * The same install, with the plain reason when it failed (BOS-3777). `image` is the one the runner is about to start from: its
 * lockfile names the pack that runner needs. Companies on the same image share an install and its result; another image waits.
 */
export function ensurePackResult(docker: Docker, cfg: LauncherConfig, slug: string, log: (msg: string) => void = () => {}, image: string = runnerImageOf(cfg)): Promise<PackResult> {
  const key = cfg.stack ?? "";
  const busy = installs.get(key);
  if (busy?.image === image) return busy.run;
  const start = () => installPack(docker, cfg, slug, image, log);
  const run: Promise<PackResult> = (busy ? busy.run.then(start) : start()).finally(() => {
    if (installs.get(key)?.run === run) installs.delete(key);
  });
  installs.set(key, { image, run });
  return run;
}

async function installPack(docker: Docker, cfg: LauncherConfig, slug: string, image: string, log: (msg: string) => void): Promise<PackResult> {
  const name = packContainerName(slug, cfg.stack);
  // A leftover installer from a crash would clash on the name: remove it first (it holds nothing worth keeping).
  const old = await docker.inspect(name).catch(() => null);
  if (old) await docker.remove(old.Id).catch(() => undefined);
  // BOS-2803: make the pack volume with the install label (Docker would otherwise make it unlabelled on first mount). Making a
  // volume that exists is a no-op, so an older, unlabelled one stays as it is. Failing is not a reason to skip the install.
  if (Object.keys(installLabels(cfg)).length) await docker.createVolume(claudePackVolumeOf(cfg), installLabels(cfg)).catch((err) => log(`couldn't label the Claude pack volume: ${String((err as Error)?.message ?? err)}`));
  let id: string;
  try {
    id = await docker.create(name, packInstallerSpec(cfg, slug, image));
  } catch (err) {
    log(`the Claude pack installer couldn't start for ${slug}: ${String((err as Error)?.message ?? err)}`);
    return { ok: false, kind: "installer", reason: packFailureReason("installer") };
  }
  const fail = async (kind: PackFailureKind): Promise<PackResult> => ({ ok: false, kind, reason: packFailureReason(kind) });
  try {
    await docker.start(id);
    const { stopped, exitCode } = await docker.wait(id, PACK_INSTALL_TIMEOUT_MS);
    if (!stopped) {
      log(`the Claude pack installer for ${slug} didn't finish in ${Math.round(PACK_INSTALL_TIMEOUT_MS / 60_000)} minutes; Claude will be absent until it can.`);
      return await fail("timeout");
    }
    if (exitCode !== 0) {
      // BOS-5077: read the installer's own short reason before the container is removed, so the owner is told something
      // they can act on (no internet, out of memory, the install check failed) rather than just "stopped with an error".
      const logs = await docker.logs?.(id).catch(() => "") ?? "";
      const kind = classifyPackFailure(logs, exitCode);
      const tail = logs.trim().split("\n").slice(-6).join(" | ").slice(0, 600);
      log(`the Claude pack installer for ${slug} exited ${exitCode ?? "unknown"} (${kind})${tail ? `: ${tail}` : ""}; Claude will be absent until it can install (see \`docker logs ${name}\`).`);
      return await fail(kind);
    }
    return { ok: true };
  } catch (err) {
    log(`the Claude pack installer for ${slug} failed: ${String((err as Error)?.message ?? err)}`);
    return await fail("error");
  } finally {
    // The one-shot container's job is done; its exit code is already read. Removal never fails the runner.
    await docker.remove(id).catch(() => undefined);
  }
}
