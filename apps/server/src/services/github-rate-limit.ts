// BOS-4319: when GitHub answers a call with a rate-limit refusal (429, or 403 with x-ratelimit-remaining: 0,
// retry-after, or rate-limit text — recognised via BOS-4245's classifyGithubHttpResult), hold every further call
// to that repository (with any token) until the time GitHub names in its answer, alert the CEO at the first such
// answer, persist active waits in `settings` so the Health page shows them (even across restarts / blue-green swaps),
// and let waiting calls proceed once the time has passed instead of dropping them.
import { and, eq, sql } from "drizzle-orm";
import { redactForModel } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, decisions, settings } from "../db/schema.js";
import type { AlertInput } from "./alert-ladder.js";
import { safeTokenName } from "./github-calls.js";

/** Fallback wait when GitHub sends a rate-limit refusal with no retry-after or future x-ratelimit-reset (GitHub docs: at least 1 minute). */
export const DEFAULT_RATE_LIMIT_WAIT_MS = 60_000;
/** Upper bound on a parsed wait so a malformed header or extreme clock skew cannot wedge calls indefinitely. */
export const MAX_RATE_LIMIT_WAIT_MS = 2 * 60 * 60_000;
/** Settings row key holding active per-repository rate-limit waits for the Health page and restart survival. */
export const GITHUB_RATE_LIMITS_SETTING_KEY = "github_rate_limits";

export type GithubRateLimitEntry = {
  /** Normalised lowercase "owner/repo". */
  key: string;
  /** Display "owner/repo" (never contains a token value). */
  repo: string;
  /** ISO UTC timestamp GitHub named (or fallback). */
  until: string;
  /** When this wait was recorded (ISO UTC). */
  recordedAt: string;
  /** Secret env name only (e.g. GIT_TOKEN, GIT_CI_TOKEN, GITHUB_WATCH_TOKEN, anonymous). */
  tokenName: string;
  /** HTTP status (429, 403, or 0 for a git push refusal). */
  status: number;
  /** Redacted, shortened message from GitHub. */
  said: string;
};

export type GithubRateLimitRecordInput = {
  repo: string;
  companyId?: string | null;
  projectId?: string | null;
  tokenName?: string | null;
  until: Date;
  status?: number;
  said?: string;
};

export type GithubRateLimitGate = {
  active(repo: string): Promise<GithubRateLimitEntry | null>;
  wait(repo: string, opts?: { signal?: AbortSignal }): Promise<number>;
  record(input: GithubRateLimitRecordInput): Promise<GithubRateLimitEntry | null>;
  listActive(): Promise<GithubRateLimitEntry[]>;
  close(): void;
};

export type GithubRateLimitDeps = {
  db?: Db;
  alert?: (input: AlertInput) => Promise<unknown>;
  homeCompany?: () => Promise<string | null>;
  now?: () => Date;
  /** Injectable sleeper for deterministic tests; defaults to a cancellable setTimeout. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  log?: (msg: string) => void;
};

const cleanSaid = (message: string | undefined): string =>
  redactForModel(message ?? "").replace(/\s+/g, " ").trim().slice(0, 200);

const utc = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** BOS-4423: a write's own cancel signal ended its wait, so nothing was sent to GitHub. */
export class GithubWaitCancelled extends Error {}

/** Normalises "Owner/Repo" to "owner/repo", or null when it is not a valid two-segment repository name. */
export function normalizeGithubRepoKey(repo: string | null | undefined): string | null {
  const trimmed = (repo ?? "").trim().replace(/^\/+|\/+$/g, "");
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  return `${parts[0]!.toLowerCase()}/${parts[1]!.toLowerCase()}`;
}

/** Extracts "owner/repo" from a GitHub URL (api.github.com/repos/owner/repo, github.com/owner/repo, or raw.githubusercontent.com/owner/repo), or null. */
export function githubRepoFromUrl(url: string): string | null {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (host === "api.github.com") {
      const m = /^\/repos\/([^/]+)\/([^/]+)(?:\/|$)/.exec(u.pathname);
      return m ? `${decodeURIComponent(m[1]!)}/${decodeURIComponent(m[2]!)}` : null;
    }
    if (host === "raw.githubusercontent.com") {
      const m = /^\/([^/]+)\/([^/]+)(?:\/|$)/.exec(u.pathname);
      return m ? `${decodeURIComponent(m[1]!)}/${decodeURIComponent(m[2]!)}` : null;
    }
    if (host === "github.com") {
      const m = /^\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/|$)/.exec(u.pathname);
      return m ? `${decodeURIComponent(m[1]!)}/${decodeURIComponent(m[2]!)}` : null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Parses the time GitHub names in a rate-limit refusal response:
 * 1. `retry-after` (integer/float seconds, or RFC 7231 HTTP-date)
 * 2. `x-ratelimit-reset` (Unix epoch seconds)
 * 3. Fallback: `now + DEFAULT_RATE_LIMIT_WAIT_MS` (60 seconds, per GitHub REST API docs).
 * Clamped to at most `MAX_RATE_LIMIT_WAIT_MS` ahead of `now`.
 */
export function parseGithubRateLimitUntil(headers: Pick<Headers, "get"> | null | undefined, now: Date = new Date()): Date {
  const nowMs = now.getTime();
  const maxMs = nowMs + MAX_RATE_LIMIT_WAIT_MS;
  const clamp = (ms: number) => new Date(Math.min(ms, maxMs));

  const rawRetryAfter = headers?.get("retry-after")?.trim() ?? "";
  if (rawRetryAfter) {
    if (/^\d+(?:\.\d+)?$/.test(rawRetryAfter)) {
      const secs = Number(rawRetryAfter);
      if (Number.isFinite(secs) && secs > 0) {
        return clamp(nowMs + Math.ceil(secs * 1000));
      }
    } else {
      const parsed = Date.parse(rawRetryAfter);
      if (Number.isFinite(parsed) && parsed > nowMs) {
        return clamp(parsed);
      }
    }
  }

  const rawReset = headers?.get("x-ratelimit-reset")?.trim() ?? "";
  if (rawReset && /^\d+$/.test(rawReset)) {
    const resetMs = Number(rawReset) * 1000;
    if (Number.isFinite(resetMs) && resetMs > nowMs) {
      return clamp(resetMs);
    }
  }

  return new Date(nowMs + DEFAULT_RATE_LIMIT_WAIT_MS);
}

/** Parses a wait duration from a git push/delete stderr rate-limit message, else DEFAULT_RATE_LIMIT_WAIT_MS. */
export function parseGitPushRateLimitUntil(message: string, now: Date = new Date()): Date {
  const nowMs = now.getTime();
  const secMatch = /\b(?:retry|try again|wait)\s+(?:after|in)\s+(\d+)\s*s(?:ec(?:ond)?s?)?\b/i.exec(message);
  if (secMatch) {
    const secs = Number(secMatch[1]);
    if (Number.isFinite(secs) && secs > 0) {
      return new Date(Math.min(nowMs + secs * 1000, nowMs + MAX_RATE_LIMIT_WAIT_MS));
    }
  }
  const minMatch = /\b(?:retry|try again|wait)\s+(?:after|in)\s+(\d+)\s*m(?:in(?:ute)?s?)?\b/i.exec(message);
  if (minMatch) {
    const mins = Number(minMatch[1]);
    if (Number.isFinite(mins) && mins > 0) {
      return new Date(Math.min(nowMs + mins * 60_000, nowMs + MAX_RATE_LIMIT_WAIT_MS));
    }
  }
  return new Date(nowMs + DEFAULT_RATE_LIMIT_WAIT_MS);
}

function parseEntries(raw: unknown, nowMs: number): GithubRateLimitEntry[] {
  if (!raw || typeof raw !== "object") return [];
  const list = Array.isArray(raw) ? raw : Object.values(raw as Record<string, unknown>);
  const out: GithubRateLimitEntry[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const e = item as Partial<GithubRateLimitEntry>;
    const key = normalizeGithubRepoKey(e.key ?? e.repo);
    if (!key || typeof e.until !== "string") continue;
    const untilMs = Date.parse(e.until);
    if (!Number.isFinite(untilMs) || untilMs <= nowMs) continue;
    out.push({
      key,
      repo: typeof e.repo === "string" && e.repo.trim() ? e.repo.trim() : key,
      until: new Date(untilMs).toISOString(),
      recordedAt: typeof e.recordedAt === "string" ? e.recordedAt : new Date(nowMs).toISOString(),
      tokenName: safeTokenName(e.tokenName),
      status: typeof e.status === "number" ? e.status : 429,
      said: typeof e.said === "string" ? cleanSaid(e.said) : "",
    });
  }
  return out.sort((a, b) => Date.parse(a.until) - Date.parse(b.until) || a.repo.localeCompare(b.repo));
}

/** Reads active GitHub rate-limit waits from `settings` (for the Health page and restart hydration). */
export async function readActiveGithubRateLimits(db: Db, now: Date = new Date()): Promise<GithubRateLimitEntry[]> {
  try {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, GITHUB_RATE_LIMITS_SETTING_KEY));
    return parseEntries(row?.value, now.getTime());
  } catch {
    return [];
  }
}

export function githubRateLimitService(deps: GithubRateLimitDeps = {}): GithubRateLimitGate {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});
  // shortcut: bounded by active rate-limited repos; persisted to settings and re-hydrated on startup (lost on restart, harmless because settings holds the active waits).
  const entries = new Map<string, GithubRateLimitEntry>();
  // shortcut: in-process dedupe for concurrent refusals before the DB alert row is visible (`${companyId}:${key}` -> until ISO); lost on restart, harmless because hasOpenAlert() checks decisions.
  const alertedUntil = new Map<string, string>();
  // shortcut: active setTimeout handles for this process's shutdown cleanup; lost on restart, harmless because a fresh process has no in-flight timers.
  const pendingTimers = new Set<{ timer: ReturnType<typeof setTimeout>; cancel: () => void }>();
  let hydrated = !deps.db;
  let closed = false;

  const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (closed) {
        reject(new Error("GitHub rate-limit wait cancelled: server closing"));
        return;
      }
      if (signal?.aborted) {
        reject(new GithubWaitCancelled("GitHub rate-limit wait aborted"));
        return;
      }
      const onAbort = () => {
        clearTimeout(entry.timer);
        pendingTimers.delete(entry);
        reject(new GithubWaitCancelled("GitHub rate-limit wait aborted"));
      };
      const entry = {
        timer: setTimeout(() => {
          pendingTimers.delete(entry);
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, Math.max(0, ms)),
        cancel: () => {
          clearTimeout(entry.timer);
          signal?.removeEventListener("abort", onAbort);
          reject(new Error("GitHub rate-limit wait cancelled: server closing"));
        },
      };
      entry.timer.unref?.();
      pendingTimers.add(entry);
      signal?.addEventListener("abort", onAbort, { once: true });
    });

  const sleep = deps.sleep ?? defaultSleep;

  async function ensureHydrated(): Promise<void> {
    if (hydrated || !deps.db) return;
    hydrated = true;
    const saved = await readActiveGithubRateLimits(deps.db, now());
    for (const e of saved) {
      const cur = entries.get(e.key);
      if (!cur || Date.parse(e.until) > Date.parse(cur.until)) {
        entries.set(e.key, e);
      }
    }
  }

  function pruneInMemory(nowMs: number): boolean {
    let changed = false;
    for (const [k, e] of entries) {
      if (Date.parse(e.until) <= nowMs) {
        entries.delete(k);
        changed = true;
      }
    }
    for (const [k, u] of alertedUntil) {
      if (Date.parse(u) <= nowMs) alertedUntil.delete(k);
    }
    return changed;
  }

  async function persist(): Promise<void> {
    if (!deps.db) return;
    try {
      const value = Object.fromEntries([...entries.entries()]);
      await deps.db
        .insert(settings)
        .values({ key: GITHUB_RATE_LIMITS_SETTING_KEY, value })
        .onConflictDoUpdate({ target: settings.key, set: { value } });
    } catch {
      // Persistence failure must never drop the in-memory wait.
    }
  }

  async function resolveCompanyId(given: string | null | undefined): Promise<string | null> {
    if (given) return given;
    const home = await deps.homeCompany?.().catch(() => null);
    if (home) return home;
    if (!deps.db) return null;
    try {
      const [first] = await deps.db.select({ id: companies.id }).from(companies).limit(1);
      return first?.id ?? null;
    } catch {
      return null;
    }
  }

  async function hasOpenAlert(companyId: string, repoKey: string): Promise<boolean> {
    if (!deps.db) return false;
    try {
      const [open] = await deps.db
        .select({ id: decisions.id })
        .from(decisions)
        .where(
          and(
            eq(decisions.companyId, companyId),
            eq(decisions.status, "open"),
            sql`${decisions.context}->'ladder'->>'kind' = 'github_rate_limited'`,
            sql`${decisions.context}->'githubRateLimit'->>'repo' = ${repoKey}`,
          ),
        )
        .limit(1);
      return !!open;
    } catch {
      return false;
    }
  }

  async function alertCeo(companyId: string, entry: GithubRateLimitEntry): Promise<void> {
    if (!deps.alert) return;
    const nowMs = now().getTime();
    const alertKey = `${companyId}:${entry.key}`;
    const prevUntil = alertedUntil.get(alertKey);
    if (prevUntil && Date.parse(prevUntil) > nowMs) return;
    if (await hasOpenAlert(companyId, entry.key)) {
      alertedUntil.set(alertKey, entry.until);
      return;
    }
    alertedUntil.set(alertKey, entry.until);
    const untilDate = new Date(entry.until);
    const statusLabel = entry.status ? `HTTP ${entry.status}` : "git push";
    const saidSuffix = entry.said ? `: "${entry.said}"` : "";
    try {
      const res = await deps.alert({
        companyId,
        kind: "github_rate_limited",
        from: "ceo",
        why: `GitHub answered a call to ${entry.repo} with a rate-limit refusal`,
        dedupeKey: `github-rate-limited:${companyId}:${entry.key}:${entry.recordedAt}`,
        context: { githubRateLimit: { repo: entry.key, until: entry.until, tokenName: entry.tokenName, status: entry.status } },
        question:
          `GitHub rate-limited a call to ${entry.repo} using ${entry.tokenName} (${statusLabel}${saidSuffix}). ` +
          `Boss Man is holding all further calls to ${entry.repo} with either token until ${utc(untilDate)}, and waiting calls will be sent once that time passes. ` +
          `Check Server health in Settings → Server and runner → Updates, and review recent call volume with merge_line_records (what: "github_calls").`,
      });
      if (!res) alertedUntil.delete(alertKey);
    } catch {
      alertedUntil.delete(alertKey);
    }
  }

  async function active(repo: string): Promise<GithubRateLimitEntry | null> {
    await ensureHydrated();
    const key = normalizeGithubRepoKey(repo);
    if (!key) return null;
    const nowMs = now().getTime();
    if (pruneInMemory(nowMs)) {
      await persist();
    }
    return entries.get(key) ?? null;
  }

  async function listActive(): Promise<GithubRateLimitEntry[]> {
    await ensureHydrated();
    const nowMs = now().getTime();
    if (pruneInMemory(nowMs)) {
      await persist();
    }
    return [...entries.values()].sort((a, b) => Date.parse(a.until) - Date.parse(b.until) || a.repo.localeCompare(b.repo));
  }

  async function record(input: GithubRateLimitRecordInput): Promise<GithubRateLimitEntry | null> {
    await ensureHydrated();
    const key = normalizeGithubRepoKey(input.repo);
    if (!key) return null;
    const at = now();
    const nowMs = at.getTime();
    pruneInMemory(nowMs);
    const targetMs = Math.min(Math.max(input.until.getTime(), nowMs + 1), nowMs + MAX_RATE_LIMIT_WAIT_MS);
    const existing = entries.get(key);
    const untilMs = existing ? Math.max(Date.parse(existing.until), targetMs) : targetMs;
    const entry: GithubRateLimitEntry = {
      key,
      repo: input.repo.trim(),
      until: new Date(untilMs).toISOString(),
      recordedAt: existing ? existing.recordedAt : at.toISOString(),
      tokenName: safeTokenName(input.tokenName),
      status: input.status ?? 429,
      said: cleanSaid(input.said),
    };
    entries.set(key, entry);
    await persist();
    log(`github rate limit: holding calls to ${entry.repo} (triggered by ${entry.tokenName}, status ${entry.status}) until ${entry.until}`);
    const companyId = await resolveCompanyId(input.companyId);
    if (companyId) {
      await alertCeo(companyId, entry);
    }
    return entry;
  }

  async function wait(repo: string, waitOpts?: { signal?: AbortSignal }): Promise<number> {
    const key = normalizeGithubRepoKey(repo);
    if (!key) return 0;
    let totalWaitedMs = 0;
    for (;;) {
      const current = await active(key);
      if (!current) return totalWaitedMs;
      const delayMs = Date.parse(current.until) - now().getTime();
      if (delayMs <= 0) {
        if (pruneInMemory(now().getTime())) await persist();
        return totalWaitedMs;
      }
      await sleep(delayMs, waitOpts?.signal);
      totalWaitedMs += delayMs;
    }
  }

  function close(): void {
    closed = true;
    for (const entry of [...pendingTimers]) {
      pendingTimers.delete(entry);
      entry.cancel();
    }
  }

  return { active, wait, record, listActive, close };
}
