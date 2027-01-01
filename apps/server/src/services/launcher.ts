// Company runners through the launcher (R55): the server issues the runner token and asks the
// launcher to start the container with it, so nobody copies tokens into files. The launcher
// is optional (BOSSMAN_LAUNCHER=1); without it the owner registers runners by hand as before.
import { lookup as dnsLookup } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { inV4Ranges, inV6Ranges, NON_PUBLIC_V4, NON_PUBLIC_V6 } from "@boss-man/shared";
import { and, eq, isNotNull, isNull, like } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { companies, companyNetworkExtras, mcpServers, projects, runners, settings } from "../db/schema.js";
import { DELETE_MARK } from "./company-delete.js";
import { DROPPED_PRIVATE, DROPPED_TIED_TO_SERVER, type AutomaticEntry, type ExtraEntry } from "./netguard-allow.js";
import { markStopped } from "./runner-connections.js";
import { expectRestart } from "./runner-restarts.js";
import type { runnersService } from "./runners.js";

export type LauncherOptions = { url: string; keyFile: string };
/** `current`: running the image `boss-man-runner:current` points at now (absent from a launcher older than the server). */
export type LaunchedRunner = { slug: string; state: string; status: string; image: string; current?: boolean; guard?: "on" | "off" | "unavailable" | "down" | "retrying" | "frozen"; guardReason?: string; guardSince?: string; /** BOS-3777: the Claude Code install failed the last time this runner was made, in a few plain words; absent when it worked or from an older launcher. BOS-5077 adds its kind and automatic retry state. */ packFault?: { reason: string; since: string; kind?: string; attempt?: number; nextTryAt?: string; gaveUp?: boolean }; /** BOS-5077: an install (automatic retry or Try again) is running beside the runner now (absent from an older launcher). */ packInstalling?: boolean; /** BOS-5077 (review): the launcher's last install on this stack succeeded, so a ready pack is on the shared volume (absent from an older launcher). */ packInstalled?: boolean };
/** BOS-5077: the launcher's answer to "Try again" for the Claude Code install (runs the installer beside the runner, never recreates it). */
export type PackRetryResult = { ok: true; installing?: true; /** BOS-5077 (review): this runner image needs a restart to use the newly installed pack. */ restartNeeded?: true } | { ok: false; reason: string; kind?: string; attempt?: number; nextTryAt?: string; gaveUp?: boolean };

export class LauncherError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The request was aborted by the 90 s call timeout (the launcher may still be working on it). */
    readonly timedOut = false,
  ) {
    super(message);
  }
}

/** What the launcher says about the check slots and memory a runner gets (BOS-993). */
export type LauncherChecks = {
  requested: number | null;
  slots: number;
  memoryBytes: number;
  reason: string | null;
  /** plannedBytes, plannedSlots and why (BOS-4032): what this runner would be made with now, its share of the host. */
  runners: { slug: string; slots: number; memoryBytes: number; plannedBytes?: number; plannedSlots?: number; why?: string; neededBytes?: number }[];
  /** BOS-4032: how the host's memory is shared between runners; null before the launcher knows the host or the settings. Absent from an older launcher. */
  budget?: LauncherBudget | null;
  /** BOS-4032: the per-company list the launcher was last sent. */
  companies?: Record<string, { agents: number; checks: boolean }>;
  /** BOS-1498: the agents number the launcher sizes runners from (null before it has been sent one). Absent from a launcher too old to take it. */
  agents?: number | null;
  /** BOS-1498: the launcher's one line on what a runner made now is given and why. Absent from an older launcher. */
  why?: string;
  /** BOS-2802: the most memory a runner can be given here; null when nothing limits it. Absent from an older launcher. */
  ceilingBytes?: number | null;
  /** BOS-5070: whether Docker on this host can apply memory limits (false on a kernel with them turned off); null when unknown or from an older launcher. */
  memoryLimitSupported?: boolean | null;
};

/** BOS-4032: the launcher's GET /checks `budget` (apps/launcher/src/spec.ts MemoryBudget). */
export type LauncherBudget = {
  hostBytes: number;
  reserveBytes: number;
  otherLimitedBytes: number;
  /** This launcher's own network guards (absent from a launcher before the infra review's fix). */
  guardBytes?: number;
  /** What the running runners were really made with, together. */
  actualRunnersBytes?: number;
  /** `runner` (BOS-4106): another stack's Boss Man runner, counted at peerIdleBytes, not its limit. */
  others: { name: string; memoryBytes: number; runner?: boolean }[];
  unlimited: string[];
  /**
   * BOS-4103: this install's own server and database with their limits (0 = none). The host reserve is kept for them, so they are
   * in neither `others` nor `unlimited` and take nothing off the runners' room. Absent from an older launcher.
   */
  reserved?: { name: string; memoryBytes: number; usedBytes?: number }[];
  budgetBytes: number;
  /**
   * BOS-4106: what each other Boss Man runner is counted at while one is busy; its presence means a runner's limit is a ceiling
   * (one busy runner beside idle others fits), not a share that adds up to the budget. Absent from an older launcher.
   */
  peerIdleBytes?: number;
  /** BOS-5070: how many this launcher's runners it plans for. Absent from an older launcher. */
  runnerCount?: number;
  /** BOS-4106: companies whose runner got less than the least it should have (6 GB with an agent). Absent from an older launcher. */
  short?: string[];
  /** BOS-5070: true when a short company can run 2 or more agents at once, so lowering Agents at once can help. Absent from an older launcher. */
  shortCanLowerAgents?: boolean;
  /** BOS-4429: BOSSMAN_RUNNER_MEMORY in the host's .env (bytes), null when not set; absent from an older launcher that doesn't report it. */
  envMemoryCap?: number | null;
  needBytes: number;
  runnersBytes: number;
  scaled: boolean;
  over: boolean;
};

const SLUG_KEY = "runner-slug:";
/** The settings key prefix that holds each company's runner slug (BOS-4032 reads it to size runners per company). */
export const RUNNER_SLUG_KEY = SLUG_KEY;

/** A company name as a launcher slug: lower case, dashes, at most 40 characters. */
export function slugify(name: string): string {
  const s = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 34)
    .replace(/-+$/, "");
  return s || "company";
}

/** host:port of a tool server's URL, or null if it has none the network guard could allow (an IPv6 literal, a bad URL). */
export function toolServerAddress(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.hostname.startsWith("[")) return null;
    return `${u.hostname}:${u.port || (u.protocol === "https:" ? "443" : "80")}`;
  } catch {
    return null;
  }
}

/**
 * Boss Man's own services on the compose network (docker-compose.yml: db, server, launcher, netguard, and the
 * runner-* containers). A tool server aimed at one opens a direct path from the runner to it, whatever the port.
 * The deployer is a file inbox, not a network service, so it has no entry. Matched on the host name alone.
 */
const STACK_SERVICE_HOSTS = /^(db|server|server-blue|server-green|proxy|migrate|ntfy|tailscale|launcher|netguard|postgres|runner(-[a-z0-9-]+)?)$/;
export function isStackService(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
    return STACK_SERVICE_HOSTS.test(host);
  } catch {
    return false;
  }
}

/**
 * The stack's own ranges, from the shared table (BOS-886) but deliberately narrower: the stack's containers live on
 * loopback, private, link-local and CGNAT addresses. Multicast, 192.0.0.0/24 and 198.18.0.0/15 are refused by the
 * permission check and the skill fetcher, but "private" here widens trust, so adding a row would widen it too (BOS-886
 * pins today's answers in launcher.test.ts). 240.0.0.0/4 was never counted here either.
 */
const STACK_V4 = NON_PUBLIC_V4.filter(([network]) => !["192.0.0.0", "198.18.0.0", "224.0.0.0", "240.0.0.0"].includes(network));
/**
 * Unique-local and link-local (fe80::/10, which covers fe80 to febf): what a stack or home LAN address looks like.
 * Not multicast (ff00::/8), which trust never covered, and not site-local (fec0::/10): deprecated, and trust never
 * covered it either (BOS-886 pin).
 */
const STACK_V6 = NON_PUBLIC_V6.filter(([network]) => !["ff00", "fec0"].includes(network));

/** True for loopback, private, link-local, CGNAT and unspecified addresses (IPv4, IPv6, and IPv4-mapped IPv6): where the stack's containers live. */
export function isStackAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return inV4Ranges(ip, STACK_V4);
  if (v === 6) {
    const l = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(l);
    if (mapped) return isStackAddress(mapped[1]!);
    return l === "::" || l === "::1" || inV6Ranges(l, STACK_V6) || /^::ffff:/.test(l);
  }
  return false;
}

export type HostLookup = (host: string) => Promise<string[]>;
const systemLookup: HostLookup = async (host) => (await dnsLookup(host, { all: true })).map((r) => r.address);

/** A name meant for the LAN or the compose network: no dot (a container name), or a .local/.internal/.lan/.home/.docker/.localhost name. */
const STACK_LIKE_NAME = (host: string) => !host.includes(".") || /\.(local|internal|localhost|lan|home|docker)$/.test(host);

/** The URL's host name, lower-cased and without a trailing dot, or null if it isn't one the guard handles (a bad URL, an IPv6 literal). */
function guardHost(url: string): string | null {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
    return host.startsWith("[") ? null : host;
  } catch {
    // An ssh scp-style git remote (git@host:path) isn't a URL; read its host the same way rawGitHostAddress does, so a
    // project's ssh git address is checked and trusted like any other (BOS-708).
    const scp = /^[\w.-]+@([A-Za-z0-9.-]+):(?!\/\/)/.exec(url);
    return scp ? scp[1]!.toLowerCase().replace(/\.$/, "") : null;
  }
}

/**
 * Whether a tool server's URL could reach Boss Man's own services (best effort; the preview's host:port is the owner's real control).
 * Flags: the known service names, any name with no dot (a compose or container name such as boss-man-db-1, localhost),
 * .local/.internal/.localhost names, IP literals in private/loopback/link-local ranges (a LAN host is flagged too: the owner ticks to allow it),
 * and any name that resolves to such an address. A lookup that fails or takes over 3 s counts as flagged (fail closed).
 * The netguard re-resolves every 15 s, so a name can point somewhere else after the import.
 */
export async function reachesStack(url: string, lookup: HostLookup = systemLookup): Promise<boolean> {
  if (isStackService(url)) return true;
  const host = guardHost(url);
  if (host === null) return true;
  if (isIP(host)) return isStackAddress(host);
  if (STACK_LIKE_NAME(host)) return true;
  try {
    const addrs = await Promise.race([lookup(host), new Promise<string[]>((_, rej) => setTimeout(() => rej(new Error("timeout")), 3000).unref())]);
    return addrs.length === 0 || addrs.some(isStackAddress);
  } catch {
    return true;
  }
}

/**
 * Whether the owner meant a tool server to reach a private address, so the guard keeps private addresses for it (BOS-708).
 * Unlike the preview's reachesStack (fail closed so it flags generously), this decides trust so it fails closed the other way:
 * true only for a private IP literal (can't be re-pointed), a stack or LAN-style name (the owner typed a LAN host), or a name
 * that actually resolved with every address private. A lookup that errors, times out or comes back empty is not trusted, so a
 * public name can't be trusted by making its DNS fail at add time and then re-pointed at the stack.
 */
export async function allowsPrivate(url: string, lookup: HostLookup = systemLookup): Promise<boolean> {
  const host = guardHost(url);
  if (host === null) return false;
  if (isIP(host)) return isStackAddress(host);
  if (STACK_LIKE_NAME(host)) return true;
  try {
    const addrs = await Promise.race([lookup(host), new Promise<string[]>((_, rej) => setTimeout(() => rej(new Error("timeout")), 3000).unref())]);
    return addrs.length > 0 && addrs.every(isStackAddress);
  } catch {
    return false;
  }
}

/**
 * Where a name's addresses sit for the page (BOS-791): "stack" when it names Boss Man's own service or resolves to a
 * private address, "lookup-failed" when the name can't be looked up from here, "ok" for a public address. This is the
 * "resolves to a private address" half of the guard's rule (apps/netguard/netguard.sh `allow_rules`); the guide on
 * whether that is dropped is `allowsPrivate` (the owner trusted it). Only a name that really resolves private is dropped.
 */
export async function resolvesStack(url: string, lookup: HostLookup = systemLookup): Promise<"stack" | "lookup-failed" | "ok"> {
  if (isStackService(url)) return "stack";
  const host = guardHost(url);
  if (host === null) return "lookup-failed";
  if (isIP(host)) return isStackAddress(host) ? "stack" : "ok";
  if (STACK_LIKE_NAME(host)) return "stack";
  try {
    const addrs = await Promise.race([lookup(host), new Promise<string[]>((_, rej) => setTimeout(() => rej(new Error("timeout")), 3000).unref())]);
    return addrs.some(isStackAddress) ? "stack" : "ok";
  } catch {
    return "lookup-failed";
  }
}

/**
 * Whether a git remote is a LAN host by its address alone: a private IP literal or a LAN-style name (the rule reachesStack
 * uses), with no DNS. A git host is trusted for private addresses only then, because whoever runs a public name's DNS (an
 * expired domain, a small forge) could point it at the stack network later (BOS-777). An ssh git@host:path remote counts too.
 */
export function isLanHost(url: string): boolean {
  const host = guardHost(url);
  if (host === null) return false;
  return isIP(host) ? isStackAddress(host) : STACK_LIKE_NAME(host);
}

/** The launcher's own check for an allow entry (apps/launcher/src/spec.ts): one bad entry makes it refuse the whole list, so never send one it would refuse. */
const LAUNCHER_ALLOW_ENTRY = /^[A-Za-z0-9.-]{1,253}:\d{1,5}$/;
/** The host:port the guard would be told to allow for a tool server's URL, or null. */
export const sendableAddress = (url: string): string | null => sendable(toolServerAddress(url));

/**
 * One host:port the guard may open. `private` means the owner let it resolve to private addresses on purpose (an import tick,
 * a tool server they added on the LAN, or a LAN git host they set), so the guard keeps private addresses for it (BOS-708).
 */
export type AllowEntry = { addr: string; private: boolean };
type RawAllowEntry = { addr: string | null; private: boolean };
function sendable(addr: string | null): string | null {
  if (!addr || !LAUNCHER_ALLOW_ENTRY.test(addr)) return null;
  const [host, port] = [addr.slice(0, addr.lastIndexOf(":")), Number(addr.slice(addr.lastIndexOf(":") + 1))];
  return port >= 1 && port <= 65535 && !host.endsWith(".") ? addr : null;
}

/** host:port of a project's git remote (http 80, https 443, ssh 22 unless it names a port), or null for a local path or anything the guard or launcher can't allow. */
export function gitHostAddress(repoUrl: string): string | null {
  return sendable(rawGitHostAddress(repoUrl));
}

function rawGitHostAddress(repoUrl: string): string | null {
  const scp = /^[\w.-]+@([A-Za-z0-9.-]+):(?!\/\/)/.exec(repoUrl);
  if (scp) return `${scp[1]}:22`;
  try {
    const u = new URL(repoUrl);
    if (!["http:", "https:", "ssh:"].includes(u.protocol) || !u.hostname || u.hostname.startsWith("[")) return null;
    return `${u.hostname}:${u.port || (u.protocol === "https:" ? "443" : u.protocol === "ssh:" ? "22" : "80")}`;
  } catch {
    return null;
  }
}

/**
 * host:port the guard opens for a company's Penpot (BOS-1582): the PENPOT_URL the owner saved, http or https only, never
 * one of Boss Man's own services (a mistyped db or server address would open a path to it). Null when it can't be sent.
 */
export function penpotAddress(url: string): string | null {
  try {
    if (!["http:", "https:"].includes(new URL(url).protocol)) return null;
  } catch {
    return null;
  }
  return isStackService(url) ? null : sendable(toolServerAddress(url));
}

export function launcherService(
  db: Db,
  deps: {
    runners: ReturnType<typeof runnersService>;
    options?: LauncherOptions;
    fetch?: typeof fetch;
    lookup?: HostLookup;
    /** The company's PENPOT_URL grant value (BOS-1582), or null when it has none. Without it Penpot is not opened. */
    penpotUrl?: (companyId: string) => Promise<string | null>;
    /** BOS-3869: how often to ask a launcher whether a long purge is still running (tests shorten it). */
    purgePollMs?: number;
    /** BOS-3869: how long a purge may run before it is recorded as failed and retried later (tests shorten it). */
    purgeDeadlineMs?: number;
    /** BOS-5077: how long one launcher request may wait before it is treated as timed out (tests shorten it; default 90 s). */
    callTimeoutMs?: number;
  },
) {
  const http = deps.fetch ?? fetch;
  const lookup = deps.lookup ?? systemLookup;
  const opts = deps.options;
  const callTimeoutMs = deps.callTimeoutMs ?? 90_000;

  /**
   * One launcher request, reporting a timeout as a value instead of an error so a caller that knows the launcher may
   * still be working (a Claude Code install takes up to 15 minutes, BOS-5077) can carry on rather than call it a failure.
   */
  async function attempt<T>(method: string, path: string, body?: unknown): Promise<{ timedOut: false; value: T } | { timedOut: true; message: string }> {
    if (!opts) throw new LauncherError(409, "The launcher isn't turned on (BOSSMAN_LAUNCHER=1).");
    let key: string;
    try {
      key = (await readFile(opts.keyFile, "utf8")).trim();
    } catch {
      throw new LauncherError(503, "The launcher's key isn't there yet. Is the launcher running?");
    }
    let res: Response;
    try {
      res = await http(`${opts.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(callTimeoutMs),
      });
    } catch (err) {
      const name = (err as { name?: string })?.name;
      const message = `Couldn't reach the launcher: ${(err as Error).message}`;
      if (name === "TimeoutError" || name === "AbortError") return { timedOut: true, message };
      throw new LauncherError(503, message);
    }
    const json = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
    if (!res.ok) throw new LauncherError(res.status === 404 ? 404 : 502, json?.error ?? `The launcher answered ${res.status}.`);
    return { timedOut: false, value: json as T };
  }

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await attempt<T>(method, path, body);
    if (r.timedOut) throw new LauncherError(503, r.message, true);
    return r.value;
  }

  /** BOS-3869: a company with a delete marker is being deleted (or stopped halfway); its runner must not be started and its allow list must not be pushed. */
  async function deleteMarked(companyId: string): Promise<boolean> {
    const [m] = await db.select({ key: settings.key }).from(settings).where(eq(settings.key, `${DELETE_MARK}${companyId}`));
    return !!m;
  }

  /** The company's slug, chosen once (from its name, made unique) and kept if it's renamed. */
  async function slugFor(companyId: string): Promise<string> {
    const [kept] = await db.select().from(settings).where(eq(settings.key, `${SLUG_KEY}${companyId}`));
    if (kept) return kept.value as string;
    const [c] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, companyId));
    if (!c) throw new LauncherError(404, "No such company.");
    const taken = new Set((await db.select({ value: settings.value }).from(settings).where(like(settings.key, `${SLUG_KEY}%`))).map((r) => r.value as string));
    const base = slugify(c.name);
    let slug = base;
    for (let i = 2; taken.has(slug); i++) slug = `${base}-${i}`;
    await db.insert(settings).values({ key: `${SLUG_KEY}${companyId}`, value: slug }).onConflictDoNothing();
    const [now] = await db.select().from(settings).where(eq(settings.key, `${SLUG_KEY}${companyId}`));
    return now!.value as string;
  }

  /**
   * BOS-3869: removes everything the launcher keeps for a slug (runner, guard, token, the whole company folder). An older
   * launcher answers "Unknown call." (404) to purge: then only its runner and guard are removed (`DELETE /runners/<slug>`) and
   * `folderRemoved` is false, so the caller keeps the slug and tries again later. Any other failure throws.
   */
  async function purgeSlug(slug: string): Promise<{ folderRemoved: boolean; freedBytes: number }> {
    const oldLauncher = async () => {
      await call("DELETE", `/runners/${slug}`);
      return { folderRemoved: false, freedBytes: 0 };
    };
    const poll = async (): Promise<{ folderRemoved: boolean; freedBytes: number }> => {
      const deadline = Date.now() + (deps.purgeDeadlineMs ?? 10 * 60_000);
      const pollMs = deps.purgePollMs ?? 2_000;
      for (;;) {
        if (Date.now() >= deadline) throw new LauncherError(502, "Removing the company's folder on the server is taking too long, so Boss Man will try again later.");
        let s: { state?: string; freedBytes?: number; error?: string };
        try {
          s = await call<{ state?: string; freedBytes?: number; error?: string }>("GET", `/runners/${slug}/purge`);
        } catch (e) {
          if (e instanceof LauncherError && e.status === 404) return oldLauncher();
          throw e;
        }
        if (s.state === "done") return { folderRemoved: true, freedBytes: Number(s.freedBytes ?? 0) };
        if (s.state === "failed") throw new LauncherError(502, s.error ?? "The launcher failed to remove the company's folder.");
        if (s.state === "idle") {
          // The launcher lost the job (it restarted): start it again.
          try {
            const r = await call<{ freedBytes?: number }>("POST", `/runners/${slug}/purge`);
            return { folderRemoved: true, freedBytes: Number(r?.freedBytes ?? 0) };
          } catch (e) {
            if (e instanceof LauncherError && e.timedOut) continue;
            if (e instanceof LauncherError && e.status === 404) return oldLauncher();
            throw e;
          }
        }
        await new Promise((r) => setTimeout(r, Math.max(0, Math.min(pollMs, deadline - Date.now()))));
      }
    };
    try {
      const r = await call<{ freedBytes?: number }>("POST", `/runners/${slug}/purge`);
      return { folderRemoved: true, freedBytes: Number(r?.freedBytes ?? 0) };
    } catch (err) {
      // A large folder may still be removing after the 90 s request limit: ask the launcher how it is going instead of
      // calling it a failure. Any other failure (launcher down, its own error) is a real failure.
      if (err instanceof LauncherError && err.timedOut) return poll();
      if (!(err instanceof LauncherError) || err.status !== 404) throw err;
      return oldLauncher();
    }
  }

  /** The company's slug if it has one, else the one it would get; never saves one, so looking doesn't make a company launcher-run (BOS-497). */
  async function peekSlug(companyId: string): Promise<string> {
    const [kept] = await db.select().from(settings).where(eq(settings.key, `${SLUG_KEY}${companyId}`));
    if (kept) return kept.value as string;
    const [c] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, companyId));
    if (!c) throw new LauncherError(404, "No such company.");
    const taken = new Set((await db.select({ value: settings.value }).from(settings).where(like(settings.key, `${SLUG_KEY}%`))).map((r) => r.value as string));
    let slug = slugify(c.name);
    for (let i = 2; taken.has(slug); i++) slug = `${slugify(c.name)}-${i}`;
    return slug;
  }

  /**
   * The company's tool servers and git remotes as host:port, each saying whether the owner allowed it on a private address.
   * A tool server the owner marked (import tick or a LAN host they added) and a LAN git host they set are trusted for private;
   * anything else is not, so the guard drops a private address a name may resolve to later (BOS-708).
   */
  /** The company's PENPOT_URL, trimmed, or null. A failed read (a master-key problem) leaves Penpot out rather than failing the whole list. */
  async function penpotUrlFor(companyId: string): Promise<string | null> {
    if (!deps.penpotUrl) return null;
    try {
      return (await deps.penpotUrl(companyId))?.trim() || null;
    } catch {
      return null;
    }
  }

  // shortcut: per-process queue (lost on restart, harmless: the next start sends every list again). A second server process during an update overlap is not ordered with this one; its start sync settles the list.
  const allowChains = new Map<string, Promise<unknown>>();
  /**
   * Runs the jobs that read a company's allow list and send it one after another (BOS-3267). Without this, a slow send that read
   * the list before a later add could finish last and put the older list back on the runner. A failed job doesn't stop the next.
   */
  function inAllowOrder<T>(companyId: string, job: () => Promise<T>): Promise<T> {
    const run = (allowChains.get(companyId) ?? Promise.resolve()).then(job, job);
    const tail = run.catch(() => undefined);
    allowChains.set(companyId, tail);
    void tail.then(() => { if (allowChains.get(companyId) === tail) allowChains.delete(companyId); });
    return run;
  }

  /** Everything in the company's allow list except the owner's extra addresses: tool servers, git hosts and Penpot (BOS-3267 counts these against the launcher's limit of 100). */
  async function baseEntries(companyId: string): Promise<{ tools: RawAllowEntry[]; rest: RawAllowEntry[] }> {
    const rows = await db.select({ url: mcpServers.url, allowPrivate: mcpServers.allowPrivate }).from(mcpServers).where(eq(mcpServers.companyId, companyId));
    // The company's own git remotes: each project's host and port only, so its runner can clone and fetch from a LAN git server.
    // Only a project the owner (or a ticked import) let reach private addresses is trusted, so a git address that arrives in
    // a package can't open the stack network by resolving private (BOS-708).
    const repos = await db.select({ url: projects.repoUrl, allowPrivate: projects.allowPrivate }).from(projects).where(and(eq(projects.companyId, companyId), isNotNull(projects.repoUrl), isNull(projects.archivedAt)));
    // BOS-1582: the company's Penpot, from the PENPOT_URL the owner saved (only the owner can write secrets and grants). Its
    // private addresses are trusted only for a LAN address (private IP literal or LAN-style name), the git-host rule, so a
    // public name someone re-points at the stack network later is still dropped (BOS-708, BOS-777).
    const penpot = await penpotUrlFor(companyId);
    return {
      tools: rows.map((r) => ({ addr: sendable(toolServerAddress(r.url)), private: r.allowPrivate })),
      rest: [
        // A public git name is never trusted, even with the project's flag on (rows saved before BOS-777 have it on for any host).
        ...repos.map((r) => ({ addr: gitHostAddress(r.url!), private: r.allowPrivate && isLanHost(r.url!) })),
        ...(penpot ? [{ addr: penpotAddress(penpot), private: isLanHost(penpot) }] : []),
      ],
    };
  }

  async function allowFor(companyId: string): Promise<AllowEntry[]> {
    const base = await baseEntries(companyId);
    // BOS-3267: the owner's extra addresses for this company (Settings → Network guard). Checked when added; checked again
    // here so a row that is no longer sendable, or names one of Boss Man's own services, never reaches the guard.
    const extras = await db.select({ address: companyNetworkExtras.address, allowPrivate: companyNetworkExtras.allowPrivate }).from(companyNetworkExtras).where(eq(companyNetworkExtras.companyId, companyId));
    const entries = [
      ...base.tools,
      ...extras.map((x) => ({ addr: isStackService(`http://${x.address}/`) ? null : sendable(x.address), private: x.allowPrivate })),
      ...base.rest,
    ];
    // Same host:port twice: keep it trusted if either source trusts it.
    const byAddr = new Map<string, boolean>();
    for (const e of entries) if (e.addr) byAddr.set(e.addr, (byAddr.get(e.addr) ?? false) || e.private);
    return [...byAddr].map(([addr, priv]) => ({ addr, private: priv }));
  }

  /**
   * The launcher body for a company's allow list: `allow` is plain host:port (an older launcher reads only that), `private`
   * names the entries the owner trusted for private addresses, so the guard keeps their private addresses (BOS-708).
   */
  async function allowBody(companyId: string): Promise<{ allow: string[]; private: string[] }> {
    const entries = await allowFor(companyId);
    return { allow: entries.map((e) => e.addr), private: entries.filter((e) => e.private).map((e) => e.addr) };
  }

  return {
    enabled: !!opts,

    /** Agent-readable addresses, built from the same body sent to the launcher for this company. */
    async guardAddresses(companyId: string): Promise<{ allow: string[]; private: string[]; automatic: string[]; extras: string[] }> {
      const body = await allowBody(companyId);
      const sent = new Set(body.allow);
      const base = await baseEntries(companyId);
      const automatic = [...new Set([...base.tools, ...base.rest].flatMap((e) => e.addr && sent.has(e.addr) ? [e.addr] : []))];
      const rows = await db.select({ address: companyNetworkExtras.address }).from(companyNetworkExtras).where(eq(companyNetworkExtras.companyId, companyId));
      return { ...body, automatic, extras: [...new Set(rows.map((r) => r.address).filter((a) => sent.has(a)))] };
    },

    /** Whether runners keep a core back for the server, database and proxy, and which threads. Null when the launcher is off or can't be reached. */
    async cpuReserve(): Promise<unknown> {
      if (!opts) return null;
      try {
        return await call<unknown>("GET", "/cpu");
      } catch {
        return null;
      }
    },

    /** BOS-993: tells the launcher the owner's "Checks at once", so runners it makes from now on get that many slots and the memory to match. */
    // BOS-1498: with the agents number (Agents at once) too, which sizes the runner's memory. A launcher from before BOS-1498
    // refuses any body but { slots } (it answers 400, seen here as 502), so on a refusal the slots alone are sent again.
    async setChecks(slots: number, agents?: number, companies?: Record<string, { agents: number; checks: boolean }>): Promise<void> {
      if (agents === undefined) return void (await call("PUT", "/checks", { slots }));
      try {
        // BOS-4032: companies only to a launcher that reported a budget (the reconciler decides), so an older one never gets a 400.
        await call("PUT", "/checks", companies ? { slots, agents, companies } : { slots, agents });
      } catch (e) {
        if (!(e instanceof LauncherError) || e.status !== 502) throw e;
        await call("PUT", "/checks", { slots });
      }
    },

    /** BOS-993: the limit the launcher would give a runner now (and why it is below the setting), and what each running runner has. Null when the launcher is off, can't be reached, or is older. */
    async checks(): Promise<LauncherChecks | null> {
      if (!opts) return null;
      try {
        const r = await call<Partial<LauncherChecks>>("GET", "/checks");
        if (typeof r?.slots !== "number" || typeof r.memoryBytes !== "number" || !Array.isArray(r.runners)) return null;
        return {
          requested: typeof r.requested === "number" ? r.requested : null,
          slots: r.slots,
          memoryBytes: r.memoryBytes,
          reason: typeof r.reason === "string" ? r.reason : null,
          runners: r.runners,
          ...(typeof r.agents === "number" || r.agents === null ? { agents: r.agents } : {}),
          ...(typeof r.why === "string" ? { why: r.why } : {}),
          ...(typeof r.ceilingBytes === "number" || r.ceilingBytes === null ? { ceilingBytes: r.ceilingBytes } : {}),
          ...(typeof r.memoryLimitSupported === "boolean" || r.memoryLimitSupported === null ? { memoryLimitSupported: r.memoryLimitSupported } : {}),
          ...(r.budget === null || (r.budget && typeof r.budget === "object" && typeof r.budget.hostBytes === "number") ? { budget: r.budget } : {}),
          ...(r.companies && typeof r.companies === "object" ? { companies: r.companies } : {}),
        };
      } catch {
        return null;
      }
    },

    /** The guard mode and the BOSSMAN_NETGUARD_ALLOW entries the launcher started with (BOS-770). Null when the launcher is off, can't be reached, or is older. */
    async netguardConfig(): Promise<{ mode: string; allow: string[] } | null> {
      if (!opts) return null;
      try {
        const r = await call<{ mode?: unknown; allow?: unknown }>("GET", "/netguard");
        if (typeof r?.mode !== "string" || !Array.isArray(r.allow)) return null;
        return { mode: r.mode, allow: r.allow.filter((a): a is string => typeof a === "string" && LAUNCHER_ALLOW_ENTRY.test(a)) };
      } catch {
        return null;
      }
    },

    /**
     * What Boss Man already lets every company's runner reach, across all companies (BOS-770, BOS-791): each tool server
     * and each project's git host, as host:port with what it is and the company it is for. A tool server that the guard
     * now drops (BOS-708: a name that resolves to a private address, unless it is trusted) is listed as not allowed, with
     * the plain reason, so a missing tool server shows rather than silently leaving the list. The same allow data the guard
     * is sent (allowFor), never a second copy. Only host:port, names and reasons come out: never a URL or a token.
     * Calls allowFor once per company: fine for the handful of companies one server holds, and only on a Settings load.
     */
    async ownAllows(): Promise<{ toolServers: string[]; gitHosts: string[]; penpot: string[]; automatic: AutomaticEntry[]; extras: ExtraEntry[] }> {
      const mcp = await db.select({ url: mcpServers.url, name: mcpServers.name, companyId: mcpServers.companyId, company: companies.name }).from(mcpServers).innerJoin(companies, eq(companies.id, mcpServers.companyId));
      const repos = await db.select({ url: projects.repoUrl, name: projects.name, companyId: projects.companyId, company: companies.name }).from(projects).innerJoin(companies, eq(companies.id, projects.companyId)).where(and(isNotNull(projects.repoUrl), isNull(projects.archivedAt)));
      const pens = deps.penpotUrl
        ? (await Promise.all((await db.select({ companyId: companies.id, company: companies.name }).from(companies)).map(async (c) => ({ ...c, url: await penpotUrlFor(c.companyId) })))).filter((p): p is typeof p & { url: string } => !!p.url)
        : [];
      // Trust comes from allowFor itself, per company: the exact `private` flag the guard is sent for each host:port, after
      // allowFor's own merge (an address both a trusted and an untrusted row name is trusted). Never re-derived here.
      const extraRows = await db
        .select({ id: companyNetworkExtras.id, address: companyNetworkExtras.address, note: companyNetworkExtras.note, companyId: companyNetworkExtras.companyId, company: companies.name })
        .from(companyNetworkExtras)
        .innerJoin(companies, eq(companies.id, companyNetworkExtras.companyId))
        .orderBy(companies.name, companyNetworkExtras.address);
      const sent = new Map<string, Map<string, boolean>>();
      for (const id of new Set([...mcp, ...repos, ...pens, ...extraRows].map((r) => r.companyId))) sent.set(id, new Map((await allowFor(id)).map((e) => [e.addr, e.private])));
      const row = async (url: string, address: string | null, kind: AutomaticEntry["kind"], name: string, companyId: string, company: string): Promise<AutomaticEntry | null> => {
        const trust = address ? sent.get(companyId)?.get(address) : undefined;
        if (trust === undefined) return null; // not in the list the guard is sent
        // The guard also keeps a private IP literal whatever its flag (netguard.sh allow_rules): it can't be re-pointed.
        const host = guardHost(url);
        const trusted = trust || (!!host && isIP(host) !== 0 && isStackAddress(host));
        const notAllowed = !trusted && (await resolvesStack(url, lookup)) === "stack" ? (isStackService(url) ? DROPPED_TIED_TO_SERVER : DROPPED_PRIVATE) : null;
        return { address: address!, kind, name, company, trusted, notAllowed };
      };
      const automatic = (await Promise.all([
        ...mcp.map((r) => row(r.url, sendable(toolServerAddress(r.url)), "tool server", r.name, r.companyId, r.company)),
        ...repos.map((r) => row(r.url!, gitHostAddress(r.url!), "git host", r.name, r.companyId, r.company)),
        ...pens.map((p) => row(p.url, penpotAddress(p.url), "Penpot", "Penpot", p.companyId, p.company)),
      ])).filter((e): e is AutomaticEntry => !!e);
      // An .env line only "can go" when Boss Man really opens that address: one the guard drops still needs the line.
      const open = (kind: AutomaticEntry["kind"]) => [...new Set(automatic.filter((e) => e.kind === kind && !e.notAllowed).map((e) => e.address))];
      // BOS-3267: the owner's extra addresses, each with whether the guard keeps it. Never counted for the .env line: that line is
      // for every company, an extra only for one.
      const extras: ExtraEntry[] = await Promise.all(
        extraRows.map(async (x) => {
          const trusted = sent.get(x.companyId)?.get(x.address) ?? false;
          const host = x.address.slice(0, x.address.lastIndexOf(":"));
          const notAllowed = !trusted && (await resolvesStack(`http://${host}/`, lookup)) === "stack" ? (isStackService(`http://${host}/`) ? DROPPED_TIED_TO_SERVER : DROPPED_PRIVATE) : null;
          return { id: x.id, companyId: x.companyId, company: x.company, address: x.address, note: x.note, trusted, notAllowed };
        }),
      );
      // Only what the guard is actually sent: tool servers, project git hosts and each company's Penpot (BOS-1582). The
      // other add-ons (ntfy, Tailscale) are not opened by the guard, so they don't appear.
      return { toolServers: open("tool server"), gitHosts: open("git host"), penpot: open("Penpot"), automatic, extras };
    },

    /**
     * Tells the launcher the company's tool servers again (after one is added or removed). Best effort: a launcher that is down picks them up at the next start.
     * Says what happened (BOS-3267) so a form can tell the owner: "sent" (the launcher took the list; the guard reads it within about 15 seconds),
     * "later" (it couldn't be reached, or the company has no runner yet: the list goes out when it next starts) or "off" (no launcher here).
     */
    async syncAllow(companyId: string): Promise<"sent" | "later" | "off"> {
      if (!opts) return "off";
      // Read and send as one step, in order per company: the list a later call reads can't be overtaken by an earlier, slower send.
      return inAllowOrder(companyId, async () => {
        try {
          if (await deleteMarked(companyId)) return "later";
          await call("PUT", `/runners/${await slugFor(companyId)}/allow`, await allowBody(companyId));
          return "sent";
        } catch {
          /* the next runner start sends the list again */
          return "later";
        }
      });
    },

    /**
     * The host:port entries in the company's guard list that are not the owner's extras (tool servers, git hosts, Penpot). The launcher
     * refuses a list over 100 entries, so the extras form counts these plus the extras themselves against that limit.
     */
    async allowBase(companyId: string): Promise<string[]> {
      const base = await baseEntries(companyId);
      return [...new Set([...base.tools, ...base.rest].flatMap((e) => (e.addr ? [e.addr] : [])))];
    },

    /**
     * At server start (leader only): sends every launched company's runner its allow list once, so a runner that outlived a deploy gets the git hosts without a restart.
     * A launcher that is still coming up (503/502) is tried again; a company with no runner (404) is skipped. Best effort: never throws.
     * A slug whose company no longer exists has its runner and token removed instead (and the slug forgotten), so the launcher's
     * self-heal stops making a runner nobody can use again and again (BOS-497).
     */
    async syncAll(retryMs = 15_000, attempts = 4) {
      if (!opts) return;
      const rows = await db.select().from(settings).where(like(settings.key, `${SLUG_KEY}%`)).catch(() => []);
      const live = new Set((await db.select({ id: companies.id }).from(companies).catch(() => null))?.map((c) => c.id) ?? rows.map((r) => r.key.slice(SLUG_KEY.length)));
      const marked = new Set((await db.select({ key: settings.key }).from(settings).where(like(settings.key, `${DELETE_MARK}%`)).catch(() => [])).map((r) => r.key.slice(DELETE_MARK.length)));
      for (const row of rows) {
        const companyId = row.key.slice(SLUG_KEY.length);
        const gone = !live.has(companyId);
        // BOS-3869: a company being deleted (or stopped halfway) gets no allow-list push; otherwise a late PUT could make its
        // netguard folder again behind the purge. A gone company's slug is purged below, as before.
        if (!gone && marked.has(companyId)) continue;
        for (let i = 0; i < attempts; i++) {
          try {
            if (gone) {
              // BOS-3869: a gone company's folder goes too. An older launcher (no purge) only removes the runner, so the slug
              // is kept and the purge is tried again at the next start, once the launcher is updated.
              const r = await purgeSlug(row.value as string);
              if (r.folderRemoved) await db.delete(settings).where(eq(settings.key, row.key));
            } else await inAllowOrder(companyId, async () => call("PUT", `/runners/${row.value as string}/allow`, await allowBody(companyId)));
            break;
          } catch (err) {
            if (!(err instanceof LauncherError) || err.status === 404 || i === attempts - 1) break;
            await new Promise((r) => setTimeout(r, retryMs));
          }
        }
      }
    },

    /**
     * Starts the runner, or reconnects it: a new token, written by the launcher, and a fresh container.
     * BOS-5077: the launcher answers the first call only once a Claude Code install ends (up to 15 minutes), past the
     * call limit. That is still work in progress, not a failure: the allow list is sent anyway, and the launcher
     * finishes the runner beside the install.
     */
    async start(companyId: string) {
      if (await deleteMarked(companyId)) throw new LauncherError(409, "This company is being deleted, so its runner can't be started.");
      const slug = await slugFor(companyId);
      // The launcher must answer before the token changes, or a working runner would be cut off for nothing.
      await call("GET", "/runners");
      await expectRestart(db, companyId, "owner restart");
      const { token } = await deps.runners.register(companyId);
      let installing = false;
      await inAllowOrder(companyId, async () => {
        const body = await allowBody(companyId);
        // Keep the token body to { token, allow }: an older launcher refuses the unknown `private` key with a 400, and the
        // token was already rotated, which would cut the runner off until the launcher is rebuilt (BOS-708). The private list
        // goes in a second call that an older launcher accepts, so a refusal there does no harm.
        const put = await attempt("PUT", `/runners/${slug}`, { token, allow: body.allow });
        if (put.timedOut) {
          // BOS-5077: the launcher is still installing Claude Code (or making the runner); the token body already wrote
          // the token and allow list before it began. Send the private-list call too; if it waits on the install past the
          // limit, the launcher still applies it when the install ends, and the next sync sends it again.
          installing = true;
          await attempt("PUT", `/runners/${slug}/allow`, body).catch(() => undefined);
          return;
        }
        await call("PUT", `/runners/${slug}/allow`, body);
      });
      return { slug, ...(installing ? { installing: true as const } : {}) };
    },

    async restart(companyId: string) {
      if (await deleteMarked(companyId)) throw new LauncherError(409, "This company is being deleted, so its runner can't be restarted.");
      const slug = await slugFor(companyId);
      await expectRestart(db, companyId, "owner restart");
      await call("POST", `/runners/${slug}/restart`);
      return { slug };
    },

    /** BOS-5077: runs the Claude Code installer again now, beside the running runner (no recreate and no restart). */
    async retryPack(companyId: string): Promise<PackRetryResult> {
      if (await deleteMarked(companyId)) throw new LauncherError(409, "This company is being deleted, so its Claude Code install can't be retried.");
      const slug = await slugFor(companyId);
      const r = await attempt<PackRetryResult>("POST", `/runners/${slug}/pack/retry`);
      // BOS-5077: an install can run past the call limit (up to 15 minutes). It is still going, not a failure; the
      // launcher records the outcome and the runner list carries it to Settings and the start check.
      if (r.timedOut) return { ok: true, installing: true };
      return r.value;
    },

    /**
     * BOS-3869: for a company being deleted. "none": this install has no launcher, or the company never had a launcher-run
     * runner (no slug saved), so there is nothing on the host to remove. Otherwise see purgeSlug. Never saves a slug.
     */
    async purge(companyId: string): Promise<{ slug: string | null; folderRemoved: boolean; freedBytes: number; launcher: boolean }> {
      if (!opts) return { slug: null, folderRemoved: true, freedBytes: 0, launcher: false };
      const [kept] = await db.select().from(settings).where(eq(settings.key, `${SLUG_KEY}${companyId}`));
      if (!kept) return { slug: null, folderRemoved: true, freedBytes: 0, launcher: true };
      const slug = kept.value as string;
      return { slug, launcher: true, ...(await purgeSlug(slug)) };
    },

    /** Stops and removes the container; the company's workspaces and sessions stay on disk. */
    async stop(companyId: string) {
      const slug = await slugFor(companyId);
      const stoppingAt = new Date();
      await call("DELETE", `/runners/${slug}`);
      // BOS-2459: the connection that ends with this stop is not a drop in the connection history.
      const [stopped] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, companyId));
      if (stopped) await markStopped(db, stopped.id, stoppingAt);
      // A deliberate stop is not an outage: forget when it was last seen so the runner watch stays quiet.
      await db.update(runners).set({ lastSeenAt: null }).where(eq(runners.companyId, companyId));
      // Run by the launcher from now on, not by hand (runner-watch.ts HAND_RUN_KEY).
      await db.delete(settings).where(eq(settings.key, `runner-hand:${companyId}`));
      return { slug };
    },

    /** For the drain: every runner with its company (null if the server has no company for that slug). */
    async fleet() {
      const all = await call<LaunchedRunner[]>("GET", "/runners");
      const rows = await db.select().from(settings).where(like(settings.key, `${SLUG_KEY}%`));
      const company = new Map(rows.map((r) => [r.value as string, r.key.slice(SLUG_KEY.length)]));
      return all.map((r) => ({ slug: r.slug, companyId: company.get(r.slug) ?? null, current: r.current }));
    },

    /**
     * The company ids whose runner the launcher means to keep running (a container or a token file),
     * plus every company the launcher was never given (no slug: its runner, if any, was registered by
     * hand, so it counts, BOS-497). Null when that can't be known: no launcher (runners are registered
     * by hand), the launcher is down, or it is older than this server. Null means "treat every runner as wanted".
     */
    async wantedCompanies(): Promise<Set<string> | null> {
      if (!opts) return null;
      try {
        const slugs = new Set(await call<string[]>("GET", "/wanted"));
        const rows = await db.select().from(settings).where(like(settings.key, `${SLUG_KEY}%`));
        const launched = new Set(rows.map((r) => r.key.slice(SLUG_KEY.length)));
        const never = (await db.select({ id: companies.id }).from(companies)).map((c) => c.id).filter((id) => !launched.has(id));
        return new Set([...rows.filter((r) => slugs.has(r.value as string)).map((r) => r.key.slice(SLUG_KEY.length)), ...never]);
      } catch {
        return null;
      }
    },

    /** One company's runner again on the current image; the launcher keeps its token and data. // leader-only */
    async recreate(slug: string) {
      await call("POST", `/runners/${slug}/recreate`);
    },

    /** BOS-382: the swap failed, so the company's runner goes back on the image it ran before. // leader-only */
    async rollback(slug: string) {
      await call("POST", `/runners/${slug}/previous`);
    },

    async status(companyId: string): Promise<{ slug: string; container: LaunchedRunner | null; error?: string } | null> {
      if (!opts) return null;
      const slug = await peekSlug(companyId);
      try {
        const all = await call<LaunchedRunner[]>("GET", "/runners");
        return { slug, container: all.find((r) => r.slug === slug) ?? null };
      } catch (err) {
        return { slug, container: null, error: (err as Error).message };
      }
    },
  };
}
