// BOS-4241: one hourly write limiter for the server's four GitHub CI writes (bossman-ci branch push,
// branch delete, Actions re-run, Actions cancel), per token. Over the cap, writes wait in a FIFO queue
// for the next open slot in the rolling 1-hour window rather than failing or dropping. Seeded at boot
// from `github_call_counts` (BOS-4245) so restarts do not reset the hourly budget, and the Server health
// panel reads the last 24 hours per kind and token from `github_call_counts`.
// BOS-4318: adds a per-repository git push rate limit of at most 4 pushes in any 60 seconds (below
// GitHub's recommended 6 pushes/minute per repository), counting test-branch pushes, branch deletes
// and pushes to main across both tokens (GIT_CI_TOKEN and GIT_TOKEN). Over the cap, pushes wait in
// FIFO order and are then sent, logging when a push waited and for how long.
import type { MergeResult, RunnerCommand } from "@boss-man/shared";
import { and, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { githubCallCounts, projects } from "../db/schema.js";
import { hourBucket } from "./github-calls.js";
import { GithubWaitCancelled, normalizeGithubRepoKey } from "./github-rate-limit.js";

/** Default hourly write cap per token (well below GitHub's 500/hour secondary content-generating limit). */
export const DEFAULT_GITHUB_WRITES_PER_HOUR = 40;
/** Hard upper bound for the per-project setting, matching GitHub's documented 500/hour secondary limit. */
export const MAX_GITHUB_WRITES_PER_HOUR = 500;
/** BOS-4318: max git pushes per 60 seconds to one GitHub repository across all tokens (GitHub recommends <= 6/min). */
export const DEFAULT_GITHUB_PUSHES_PER_MINUTE = 4;
/** BOS-4318: rolling window for the per-repository git push cap. */
export const PUSH_RATE_WINDOW_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const GITHUB_WRITE_KINDS = ["push", "branch_delete", "rerun", "cancel"] as const;
export type GithubWriteKind = (typeof GITHUB_WRITE_KINDS)[number];

export const GITHUB_TOKEN_NAMES = ["GIT_CI_TOKEN", "GIT_TOKEN"] as const;
export type GithubTokenName = (typeof GITHUB_TOKEN_NAMES)[number];

/** BOS-4598: a write dropped while it still waited for its turn, so nothing was sent to GitHub. */
export class GithubWriteCancelled extends GithubWaitCancelled {
  constructor() {
    super("Cancelled while waiting for GitHub write budget.");
  }
}

export type GithubWriteWait = {
  /** Epoch ms when the next slot for this queued write opens. */
  nextSlotAt: number;
  /** 1-based position in the token's wait queue. */
  position: number;
};

/** Optional metadata passed to GitHub write helpers so each write is attributed to the right token and project cap. */
export type GithubWriteMeta = {
  tokenName?: GithubTokenName;
  companyId?: string;
  projectId?: string;
  /** Overrides the project/default cap for this call (mainly for tests). */
  cap?: number;
  /** Called with `{ nextSlotAt, position }` while waiting for budget, and `null` once a slot opens (or aborted). */
  onWait?: (wait: GithubWriteWait | null) => void;
  /** Cancels a write while it is still queued (before a slot is consumed). */
  signal?: AbortSignal;
};

export type GithubWriteTokenStats = {
  token: GithubTokenName;
  total: number;
  lastHour: number;
  cap: number;
  queued: number;
  nextSlotAt: string | null;
  counts: Record<GithubWriteKind, number>;
};

export type GithubWriteHealth = {
  windowHours: 24;
  since: "last 24 hours";
  defaultCap: number;
  total: number;
  queued: number;
  nextSlotAt: string | null;
  byToken: GithubWriteTokenStats[];
};

/** One hourly bucket read from `github_call_counts` to seed the limiter's rolling 1-hour window at boot. */
export type GithubWriteSeedRow = {
  companyId: string;
  token: GithubTokenName;
  hourMs: number;
  count: number;
};

/** HH:MM in UTC, matching the rest of the merge gate's timestamps. */
export function formatBudgetClock(ms: number): string {
  return new Date(ms).toISOString().slice(11, 16);
}

/** BOS-4241: the one wording when a merge gate write waits for the hourly GitHub write budget. */
export function ciBudgetWaitWords(nextSlotAtMs: number): string {
  return `waiting for GitHub budget, next slot at ${formatBudgetClock(nextSlotAtMs)} UTC`;
}

type QueueItem = {
  kind: GithubWriteKind;
  token: GithubTokenName;
  companyId?: string;
  projectId?: string;
  /** BOS-4318: GitHub "owner/repo" for per-repository per-minute push pacing (push & branch_delete). */
  repo?: string;
  cap?: number;
  onWait?: (wait: GithubWriteWait | null) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  waited: boolean;
  nextSlotAt: number | null;
  lastPosition: number | null;
  fn: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
};

type Bucket = {
  token: GithubTokenName;
  used: number[];
  /** Hourly slots reserved for pushes currently waiting in the per-repository 60-second push queue. */
  reserved: number;
  queue: QueueItem[];
  draining: boolean;
  timer: unknown | null;
  lastCap: number;
  companyId?: string;
};

type PushKind = "push" | "branch_delete";

type PushQueueItem = {
  kind: PushKind;
  token: GithubTokenName;
  repo: string;
  queuedAt: number;
  waited: boolean;
  signal?: AbortSignal;
  onAbort?: () => void;
  onRelease?: (outcome: "run" | "abort", at: number) => void;
  fn: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
};

type PushBucket = {
  key: string;
  repo: string;
  used: number[];
  /** BOS-4469: pushes released by the limiter whose `fn()` has not yet settled; counted toward pushCap until completion stamps `used`. */
  inFlight: number;
  queue: PushQueueItem[];
  timer: unknown | null;
};

type HistoryRow = {
  at: number;
  kind: GithubWriteKind;
  token: GithubTokenName;
  companyId?: string;
};

export type GithubWriteLimiterOptions = {
  windowMs?: number;
  historyMs?: number;
  defaultCap?: number;
  /** BOS-4318: max git pushes per `pushWindowMs` to one GitHub repository across all tokens (default 4). */
  pushesPerMinute?: number;
  /** BOS-4318: rolling window in ms for the per-repository push cap (default 60_000). */
  pushWindowMs?: number;
  /** BOS-4318: logger called when a push waits for the per-repository per-minute limit and for how long. */
  log?: (message: string) => void;
  /** Reads the project's configured hourly cap; null/undefined falls back to defaultCap. */
  capForProject?: (projectId: string) => Promise<number | null | undefined>;
  /**
   * BOS-4424: the strictest (lowest) hourly cap any of the company's projects sets; null/undefined when none sets one.
   * A company's projects share its GitHub token, so its queue is held to this cap whichever project's write is first.
   */
  capForCompany?: (companyId: string) => Promise<number | null | undefined>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

function isGitPushKind(kind: GithubWriteKind): kind is PushKind {
  return kind === "push" || kind === "branch_delete";
}

function formatWaitDuration(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  return clamped >= 1_000 ? `${(clamped / 1_000).toFixed(1)}s` : `${clamped}ms`;
}

function emptyCounts(): Record<GithubWriteKind, number> {
  return { push: 0, branch_delete: 0, rerun: 0, cancel: 0 };
}

/** Reads `projects.github_writes_per_hour` for the limiter; safe if the row does not exist. */
export function projectCapReader(db: Db): (projectId: string) => Promise<number | null> {
  return async (projectId: string) => {
    const [row] = await db.select({ cap: projects.githubWritesPerHour }).from(projects).where(eq(projects.id, projectId));
    return typeof row?.cap === "number" && row.cap > 0 ? row.cap : null;
  };
}

/**
 * BOS-4424: the lowest `projects.github_writes_per_hour` set on any live (not archived) project of the company; null when
 * no project sets one. A project that leaves it unset has no say, so it does not pull another project's higher cap down.
 */
export function companyCapReader(db: Db): (companyId: string) => Promise<number | null> {
  return async (companyId: string) => {
    const [row] = await db
      .select({ cap: sql<number | null>`min(${projects.githubWritesPerHour})::int` })
      .from(projects)
      .where(and(eq(projects.companyId, companyId), isNull(projects.archivedAt), gte(projects.githubWritesPerHour, 1)));
    return typeof row?.cap === "number" && row.cap > 0 ? row.cap : null;
  };
}

function isGithubTokenName(v: string): v is GithubTokenName {
  return (GITHUB_TOKEN_NAMES as readonly string[]).includes(v);
}

function isGithubWriteKind(v: string): v is GithubWriteKind {
  return (GITHUB_WRITE_KINDS as readonly string[]).includes(v);
}

/**
 * BOS-4241: reads hourly write counts (push, branch_delete, rerun, cancel) for GIT_CI_TOKEN and GIT_TOKEN
 * from `github_call_counts` (BOS-4245) covering the rolling 1-hour window, so a server restart keeps the budget.
 */
export async function readRecentGithubWriteCounts(db: Db, atMs = Date.now(), windowMs = HOUR_MS): Promise<GithubWriteSeedRow[]> {
  const fromHour = hourBucket(new Date(atMs - windowMs));
  const toHour = hourBucket(new Date(atMs));
  const rows = await db
    .select({
      companyId: githubCallCounts.companyId,
      tokenName: githubCallCounts.tokenName,
      hour: githubCallCounts.hour,
      count: sql<number>`coalesce(sum(${githubCallCounts.count}), 0)::int`,
    })
    .from(githubCallCounts)
    .where(
      and(
        gte(githubCallCounts.hour, fromHour),
        lte(githubCallCounts.hour, toHour),
        inArray(githubCallCounts.tokenName, [...GITHUB_TOKEN_NAMES]),
        inArray(githubCallCounts.kind, [...GITHUB_WRITE_KINDS]),
      ),
    )
    .groupBy(githubCallCounts.companyId, githubCallCounts.tokenName, githubCallCounts.hour);
  const out: GithubWriteSeedRow[] = [];
  for (const r of rows) {
    if (!isGithubTokenName(r.tokenName)) continue;
    const count = Number(r.count);
    if (!Number.isFinite(count) || count <= 0) continue;
    out.push({ companyId: r.companyId, token: r.tokenName, hourMs: r.hour.getTime(), count });
  }
  return out;
}

/**
 * BOS-4241: reads the last 24 hours' GitHub write counts per kind and token from `github_call_counts` (survives
 * restarts) and merges live queue, cap and rolling-hour state from the in-process write limiter when provided.
 */
export async function readGithubWriteHealth(
  db: Db,
  opts: { limiter?: Pick<GithubWriteLimiter, "stats24h"> & Partial<Pick<GithubWriteLimiter, "refreshCaps" | "capForCompany">>; atMs?: number; defaultCap?: number } = {},
): Promise<GithubWriteHealth> {
  const atMs = opts.atMs ?? Date.now();
  await opts.limiter?.refreshCaps?.().catch(() => undefined);
  const toHour = hourBucket(new Date(atMs));
  const fromHour = new Date(toHour.getTime() - 23 * HOUR_MS);
  const rows = await db
    .select({
      tokenName: githubCallCounts.tokenName,
      kind: githubCallCounts.kind,
      total: sql<number>`coalesce(sum(${githubCallCounts.count}), 0)::int`,
      currentHour: sql<number>`coalesce(sum(case when ${githubCallCounts.hour} = ${toHour} then ${githubCallCounts.count} else 0 end), 0)::int`,
      companyId: githubCallCounts.companyId,
    })
    .from(githubCallCounts)
    .where(
      and(
        gte(githubCallCounts.hour, fromHour),
        lte(githubCallCounts.hour, toHour),
        inArray(githubCallCounts.tokenName, [...GITHUB_TOKEN_NAMES]),
        inArray(githubCallCounts.kind, [...GITHUB_WRITE_KINDS]),
      ),
    )
    .groupBy(githubCallCounts.tokenName, githubCallCounts.kind, githubCallCounts.companyId);

  // not state: local per-call aggregation of `github_call_counts` rows.
  const dbByToken = new Map<GithubTokenName, { counts: Record<GithubWriteKind, number>; currentHour: number; companies: string[] }>();
  for (const r of rows) {
    if (!isGithubTokenName(r.tokenName) || !isGithubWriteKind(r.kind)) continue;
    let entry = dbByToken.get(r.tokenName);
    if (!entry) {
      entry = { counts: emptyCounts(), currentHour: 0, companies: [] };
      dbByToken.set(r.tokenName, entry);
    }
    if (!entry.companies.includes(r.companyId)) entry.companies.push(r.companyId);
    entry.counts[r.kind] += Math.max(0, Number(r.total) || 0);
    entry.currentHour += Math.max(0, Number(r.currentHour) || 0);
  }

  const live = opts.limiter?.stats24h(atMs);
  const liveByToken = new Map<GithubTokenName, GithubWriteTokenStats>((live?.byToken ?? []).map((r) => [r.token, r]));
  const defaultCap = live?.defaultCap ?? opts.defaultCap ?? DEFAULT_GITHUB_WRITES_PER_HOUR;

  const byToken: GithubWriteTokenStats[] = [];
  for (const token of GITHUB_TOKEN_NAMES) {
    const dbEntry = dbByToken.get(token);
    const liveEntry = liveByToken.get(token);
    if (!dbEntry && !liveEntry) continue;
    const counts = emptyCounts();
    for (const kind of GITHUB_WRITE_KINDS) {
      counts[kind] = Math.max(dbEntry?.counts[kind] ?? 0, liveEntry?.counts[kind] ?? 0);
    }
    const total = counts.push + counts.branch_delete + counts.rerun + counts.cancel;
    const lastHour = live ? (liveEntry?.lastHour ?? 0) : (dbEntry?.currentHour ?? 0);
    const queued = liveEntry?.queued ?? 0;
    if (total === 0 && lastHour === 0 && queued === 0) continue;
    // BOS-4424: after a restart the limiter holds only the last hour, so a company that wrote earlier is asked for its cap.
    const caps = await Promise.all((dbEntry?.companies ?? []).map((c) => opts.limiter?.capForCompany?.(c)));
    const known = [liveEntry?.cap, ...caps].filter((c): c is number => typeof c === "number");
    byToken.push({
      token,
      total,
      lastHour,
      cap: known.length ? Math.min(...known) : defaultCap,
      queued,
      nextSlotAt: liveEntry?.nextSlotAt ?? null,
      counts,
    });
  }

  const total = byToken.reduce((s, r) => s + r.total, 0);
  const queued = byToken.reduce((s, r) => s + r.queued, 0);
  let earliest: number | null = null;
  for (const r of byToken) {
    if (!r.nextSlotAt) continue;
    const ms = Date.parse(r.nextSlotAt);
    if (earliest === null || ms < earliest) earliest = ms;
  }
  return {
    windowHours: 24,
    since: "last 24 hours",
    defaultCap,
    total,
    queued,
    nextSlotAt: earliest === null ? null : new Date(earliest).toISOString(),
    byToken,
  };
}

export function githubWriteLimiter(opts: GithubWriteLimiterOptions = {}) {
  const windowMs = opts.windowMs ?? HOUR_MS;
  const historyMs = opts.historyMs ?? DAY_MS;
  const defaultCap = Math.max(1, Math.floor(opts.defaultCap ?? DEFAULT_GITHUB_WRITES_PER_HOUR));
  const pushCap = Math.max(1, Math.floor(opts.pushesPerMinute ?? DEFAULT_GITHUB_PUSHES_PER_MINUTE));
  const pushWindowMs = Math.max(1, Math.floor(opts.pushWindowMs ?? PUSH_RATE_WINDOW_MS));
  const log = opts.log ?? (() => {});
  const now = opts.now ?? Date.now;
  const setTimer =
    opts.setTimer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimer = opts.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

  // shortcut: single-process wait queue (upgrade to a shared DB queue for active-active servers); lost on restart,
  // harmless because rolling 1-hour usage is seeded at boot from `github_call_counts` (and 24-hour Health reads DB) and callers re-enqueue on restart.
  const buckets = new Map<string, Bucket>();
  // shortcut: single-process per-repository 60-second git push window (BOS-4318); lost on restart, harmless because a restart takes longer than a burst and callers re-enqueue on restart.
  const pushBuckets = new Map<string, PushBucket>();
  const history: HistoryRow[] = [];
  let closed = false;

  const bucketKey = (token: GithubTokenName, companyId?: string) => (companyId ? `${companyId}:${token}` : token);

  const getBucket = (token: GithubTokenName, companyId?: string): Bucket => {
    const key = bucketKey(token, companyId);
    let b = buckets.get(key);
    if (!b) {
      b = { token, used: [], reserved: 0, queue: [], draining: false, timer: null, lastCap: defaultCap, ...(companyId ? { companyId } : {}) };
      buckets.set(key, b);
    }
    return b;
  };

  const getPushBucket = (key: string, repo: string): PushBucket => {
    let pb = pushBuckets.get(key);
    if (!pb) {
      pb = { key, repo, used: [], inFlight: 0, queue: [], timer: null };
      pushBuckets.set(key, pb);
    }
    return pb;
  };

  const pruneHistory = (t: number) => {
    const cutoff = t - historyMs;
    while (history.length && history[0]!.at <= cutoff) history.shift();
  };

  const pruneUsed = (b: Bucket, t: number) => {
    const cutoff = t - windowMs;
    while (b.used.length && b.used[0]! <= cutoff) b.used.shift();
  };

  const prunePushUsed = (pb: PushBucket, t: number) => {
    const cutoff = t - pushWindowMs;
    while (pb.used.length && pb.used[0]! <= cutoff) pb.used.shift();
  };

  const validCap = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.floor(v) : null);

  /** BOS-4424: the strictest configured cap of the company's projects, else the project's own, else the default. */
  const resolveBucketCap = async (companyId?: string, projectId?: string): Promise<number> => {
    const caps: number[] = [];
    if (companyId && opts.capForCompany) {
      const c = validCap(await opts.capForCompany(companyId).catch(() => null));
      if (c !== null) caps.push(c);
    }
    if (projectId && opts.capForProject) {
      const p = validCap(await opts.capForProject(projectId).catch(() => null));
      if (p !== null) caps.push(p);
    }
    return caps.length ? Math.min(...caps) : defaultCap;
  };

  const resolveCap = async (item: QueueItem): Promise<number> => {
    const explicit = validCap(item.cap);
    if (explicit !== null) return explicit;
    return resolveBucketCap(item.companyId, item.projectId);
  };

  const computeWindowSlotTimes = (used: number[], cap: number, winMs: number, count: number, reserved = 0): number[] => {
    const t = now();
    const virtual = [...used];
    for (let r = 0; r < reserved; r++) virtual.push(t);
    const times: number[] = [];
    let cursor = t;
    for (let i = 0; i < count; i++) {
      let slotAt: number;
      if (virtual.length >= cap) {
        const expireIdx = virtual.length - cap;
        slotAt = Math.max(cursor, virtual[expireIdx]! + winMs);
        while (virtual.length && virtual[0]! <= slotAt - winMs) virtual.shift();
      } else {
        slotAt = cursor;
      }
      cursor = slotAt;
      virtual.push(slotAt);
      times.push(slotAt);
    }
    return times;
  };

  const scheduleWake = (b: Bucket, targetAt: number) => {
    if (b.timer !== null) {
      clearTimer(b.timer);
      b.timer = null;
    }
    const delay = Math.max(1, targetAt - now());
    b.timer = setTimer(() => {
      b.timer = null;
      void drain(b);
    }, delay);
  };

  const schedulePushWake = (pb: PushBucket, targetAt: number) => {
    if (pb.timer !== null) {
      clearTimer(pb.timer);
      pb.timer = null;
    }
    const delay = Math.max(1, targetAt - now());
    pb.timer = setTimer(() => {
      pb.timer = null;
      drainPush(pb);
    }, delay);
  };

  const notifyQueue = (b: Bucket, cap: number) => {
    if (!b.queue.length) return;
    const times = computeWindowSlotTimes(b.used, cap, windowMs, b.queue.length, b.reserved);
    for (let i = 0; i < b.queue.length; i++) {
      const item = b.queue[i]!;
      const nextSlotAt = times[i]!;
      const position = i + 1;
      const changed = !item.waited || item.nextSlotAt !== nextSlotAt || item.lastPosition !== position;
      item.waited = true;
      item.nextSlotAt = nextSlotAt;
      item.lastPosition = position;
      if (changed) item.onWait?.({ nextSlotAt, position });
    }
    scheduleWake(b, times[0]!);
  };

  function finishPush(pb: PushBucket): void {
    pb.inFlight = Math.max(0, pb.inFlight - 1);
    const doneAt = now();
    pb.used.push(doneAt);
    prunePushUsed(pb, doneAt);
    if (!closed && pb.queue.length > 0) drainPush(pb);
  }

  function drainPush(pb: PushBucket): void {
    while (pb.queue.length > 0) {
      const t = now();
      prunePushUsed(pb, t);
      if (pb.used.length + pb.inFlight < pushCap) {
        const head = pb.queue.shift()!;
        if (head.signal && head.onAbort) head.signal.removeEventListener("abort", head.onAbort);
        pb.inFlight++;
        if (head.waited) {
          const waitedMs = Math.max(0, t - head.queuedAt);
          log(
            `github push limit: ${head.kind} to ${head.repo} (${head.token}) waited ${formatWaitDuration(waitedMs)} (${waitedMs} ms) for the ${pushCap}/min per-repository limit before sending`,
          );
        }
        head.onRelease?.("run", t);
        Promise.resolve()
          .then(() => head.fn())
          .then(
            (val) => {
              finishPush(pb);
              head.resolve(val);
            },
            (err) => {
              finishPush(pb);
              head.reject(err);
            },
          );
        continue;
      }
      const times = computeWindowSlotTimes(pb.used, pushCap, pushWindowMs, pb.queue.length, pb.inFlight);
      for (let i = 0; i < pb.queue.length; i++) {
        const item = pb.queue[i]!;
        if (!item.waited) {
          item.waited = true;
          const estWaitMs = Math.max(0, times[i]! - t);
          log(
            `github push limit: delaying ${item.kind} to ${item.repo} (${item.token}) for ${formatWaitDuration(estWaitMs)} (${estWaitMs} ms) to stay within ${pushCap} pushes/min (position ${i + 1})`,
          );
        }
      }
      schedulePushWake(pb, times[0]!);
      break;
    }
    if (!pb.queue.length && pb.timer !== null) {
      clearTimer(pb.timer);
      pb.timer = null;
    }
  }

  function enqueuePush<T>(input: {
    key: string;
    repo: string;
    kind: PushKind;
    token: GithubTokenName;
    signal?: AbortSignal;
    onRelease?: (outcome: "run" | "abort", at: number) => void;
    fn: () => Promise<T>;
  }): Promise<T> {
    if (input.signal?.aborted) {
      input.onRelease?.("abort", now());
      return Promise.reject(new GithubWaitCancelled("Cancelled while waiting for GitHub push rate limit."));
    }
    const pb = getPushBucket(input.key, input.repo);
    return new Promise<T>((resolve, reject) => {
      const item: PushQueueItem = {
        kind: input.kind,
        token: input.token,
        repo: input.repo,
        queuedAt: now(),
        waited: false,
        signal: input.signal,
        onRelease: input.onRelease,
        fn: input.fn as () => Promise<unknown>,
        resolve: resolve as (v: unknown) => void,
        reject,
      };
      if (input.signal) {
        const onAbort = () => {
          const idx = pb.queue.indexOf(item);
          if (idx === -1) return;
          pb.queue.splice(idx, 1);
          const t = now();
          if (item.waited) {
            const waitedMs = Math.max(0, t - item.queuedAt);
            log(
              `github push limit: ${item.kind} to ${item.repo} (${item.token}) waited ${formatWaitDuration(waitedMs)} (${waitedMs} ms) for the ${pushCap}/min per-repository limit before being cancelled`,
            );
          }
          item.onRelease?.("abort", t);
          if (pb.queue.length) drainPush(pb);
          else if (pb.timer !== null) {
            clearTimer(pb.timer);
            pb.timer = null;
          }
          reject(new GithubWaitCancelled("Cancelled while waiting for GitHub push rate limit."));
        };
        item.onAbort = onAbort;
        input.signal.addEventListener("abort", onAbort, { once: true });
      }
      pb.queue.push(item);
      drainPush(pb);
    });
  }

  async function drain(b: Bucket): Promise<void> {
    if (b.draining) return;
    b.draining = true;
    try {
      while (b.queue.length > 0) {
        const head = b.queue[0]!;
        const cap = await resolveCap(head);
        b.lastCap = cap;
        // Re-check head in case it was aborted while resolving the project cap.
        if (b.queue[0] !== head) continue;
        const t = now();
        pruneUsed(b, t);
        if (b.used.length + b.reserved < cap) {
          b.queue.shift();
          if (head.signal && head.onAbort) head.signal.removeEventListener("abort", head.onAbort);
          head.nextSlotAt = null;
          if (head.waited) head.onWait?.(null);
          const repoKey = isGitPushKind(head.kind) ? normalizeGithubRepoKey(head.repo) : null;
          if (repoKey && isGitPushKind(head.kind)) {
            b.reserved++;
            enqueuePush({
              key: repoKey,
              repo: head.repo!.trim(),
              kind: head.kind,
              token: head.token,
              signal: head.signal,
              onRelease: (outcome, at) => {
                b.reserved = Math.max(0, b.reserved - 1);
                if (outcome === "run") {
                  b.used.push(at);
                  history.push({ at, kind: head.kind, token: head.token, ...(head.companyId ? { companyId: head.companyId } : {}) });
                  pruneHistory(at);
                } else if (b.queue.length > 0) {
                  void drain(b);
                }
              },
              fn: head.fn,
            }).then(head.resolve, head.reject);
          } else {
            b.used.push(t);
            history.push({ at: t, kind: head.kind, token: head.token, ...(head.companyId ? { companyId: head.companyId } : {}) });
            pruneHistory(t);
            Promise.resolve()
              .then(() => head.fn())
              .then(head.resolve, head.reject);
          }
          continue;
        }
        notifyQueue(b, cap);
        break;
      }
      if (!b.queue.length && b.timer !== null) {
        clearTimer(b.timer);
        b.timer = null;
      }
    } finally {
      b.draining = false;
    }
  }

  /**
   * BOS-4241: seeds each company+token bucket's rolling 1-hour window from hourly counts
   * (e.g. `github_call_counts` at boot) so a server restart does not reset the budget to 0.
   */
  const seed = (rows: GithubWriteSeedRow[], at = now()) => {
    const cutoff = at - windowMs;
    const currHourStart = hourBucket(new Date(at)).getTime();
    const touched = new Set<Bucket>();
    for (const row of rows) {
      const rawCount = Math.floor(row.count);
      if (!Number.isFinite(rawCount) || rawCount <= 0) continue;
      // Cap per-hour seeded slots at MAX_GITHUB_WRITES_PER_HOUR so a huge DB count cannot blow up memory;
      // every valid project cap is <= MAX_GITHUB_WRITES_PER_HOUR (500).
      const n = Math.min(rawCount, MAX_GITHUB_WRITES_PER_HOUR);
      const b = getBucket(row.token, row.companyId);
      touched.add(b);
      if (row.hourMs >= currHourStart) {
        // Current UTC hour: every write happened in [currHourStart, at], so all n belong to the rolling window.
        // Spread them across [currHourStart, at] so slots reopen smoothly rather than bursting at the next :00.
        const span = Math.max(0, at - currHourStart);
        for (let i = 0; i < n; i++) {
          const ts = span === 0 ? at : currHourStart + Math.round(((i + 1) * span) / (n + 1));
          if (ts > cutoff) b.used.push(ts);
        }
      } else {
        // Previous UTC hour: spread across (hourMs, hourMs + HOUR_MS) and keep only the tail inside (cutoff, at].
        for (let i = 0; i < n; i++) {
          const ts = row.hourMs + Math.round(((i + 1) * HOUR_MS) / (n + 1));
          if (ts > cutoff && ts <= at) b.used.push(ts);
        }
      }
    }
    for (const b of touched) {
      b.used.sort((a, z) => a - z);
      pruneUsed(b, at);
    }
  };

  return {
    /** Seeds the rolling 1-hour window from hourly count rows (used at boot and in tests). */
    seed,

    /** Loads the last rolling hour from `github_call_counts` into the limiter's per-token buckets. */
    async seedFromDb(db: Db, at = now()): Promise<number> {
      const rows = await readRecentGithubWriteCounts(db, at, windowMs);
      seed(rows, at);
      return rows.reduce((s, r) => s + r.count, 0);
    },

    /**
     * Runs `fn` once a slot is available in the token's rolling 1-hour budget (and, for push/branch_delete
     * with a GitHub `repo`, also in the repository's rolling 60-second 4-push cap across all tokens).
     * Over either cap, waits in FIFO order and runs in the next open slot (never dropped or failed).
     */
    run<T>(input: { kind: GithubWriteKind; token: GithubTokenName; companyId?: string; projectId?: string; repo?: string; cap?: number; onWait?: (wait: GithubWriteWait | null) => void; signal?: AbortSignal }, fn: () => Promise<T>): Promise<T> {
      if (input.signal?.aborted) {
        return Promise.reject(new GithubWriteCancelled());
      }
      const b = getBucket(input.token, input.companyId);
      return new Promise<T>((resolve, reject) => {
        const item: QueueItem = {
          kind: input.kind,
          token: input.token,
          companyId: input.companyId,
          projectId: input.projectId,
          repo: input.repo,
          cap: input.cap,
          onWait: input.onWait,
          signal: input.signal,
          waited: false,
          nextSlotAt: null,
          lastPosition: null,
          fn: fn as () => Promise<unknown>,
          resolve: resolve as (v: unknown) => void,
          reject,
        };
        if (input.signal) {
          const onAbort = () => {
            const idx = b.queue.indexOf(item);
            if (idx === -1) return;
            b.queue.splice(idx, 1);
            item.nextSlotAt = null;
            item.lastPosition = null;
            if (item.waited) item.onWait?.(null);
            if (b.queue.length) void drain(b);
            else if (b.timer !== null) {
              clearTimer(b.timer);
              b.timer = null;
            }
            reject(new GithubWriteCancelled());
          };
          item.onAbort = onAbort;
          input.signal.addEventListener("abort", onAbort, { once: true });
        }
        b.queue.push(item);
        void drain(b);
      });
    },

    /** BOS-4424: the hourly cap a company's writes are held to (its strictest project's, else the default). */
    capForCompany: (companyId: string): Promise<number> => resolveBucketCap(companyId),

    /**
     * BOS-4424: re-reads every bucket's cap from the projects' current settings (the strictest one for its company), so the
     * Health card shows a cap changed in Settings at once, and writes waiting under a lower cap are let through.
     */
    async refreshCaps(): Promise<void> {
      if (!opts.capForCompany) return;
      await Promise.all(
        [...buckets.values()].map(async (b) => {
          if (!b.companyId) return;
          b.lastCap = await resolveBucketCap(b.companyId);
          if (b.queue.length) await drain(b);
        }),
      );
    },

    /**
     * BOS-4318: runs a git push to a GitHub repository (such as a push to main, a PR branch push,
     * a renumbered-branch push or a deploy tag push) through the per-repository 4-pushes-per-minute cap
     * shared across all tokens. Over the cap, waits in FIFO order and logs how long it waited.
     */
    runPush<T>(input: { repo: string; token?: GithubTokenName; kind?: PushKind; signal?: AbortSignal }, fn: () => Promise<T>): Promise<T> {
      const key = normalizeGithubRepoKey(input.repo);
      if (!key) return fn();
      return enqueuePush({
        key,
        repo: input.repo.trim(),
        kind: input.kind ?? "push",
        token: input.token ?? "GIT_TOKEN",
        signal: input.signal,
        fn,
      });
    },

    /** Last 24 hours' write counts per kind and token, plus any writes waiting for budget right now. */
    stats24h(at = now()): GithubWriteHealth {
      pruneHistory(at);
      const tokenMap = new Map<GithubTokenName, { counts: Record<GithubWriteKind, number>; total: number; lastHour: number; cap: number; capSet?: boolean; queued: number; nextSlotAt: number | null }>();
      const ensure = (token: GithubTokenName) => {
        let entry = tokenMap.get(token);
        if (!entry) {
          entry = { counts: emptyCounts(), total: 0, lastHour: 0, cap: defaultCap, queued: 0, nextSlotAt: null };
          tokenMap.set(token, entry);
        }
        return entry;
      };
      for (const row of history) {
        const entry = ensure(row.token);
        entry.counts[row.kind]++;
        entry.total++;
      }
      for (const b of buckets.values()) {
        pruneUsed(b, at);
        if (b.used.length > 0 || b.reserved > 0 || b.queue.length > 0 || tokenMap.has(b.token)) {
          const entry = ensure(b.token);
          entry.lastHour += b.used.length + b.reserved;
          // BOS-4424: companies share a token name here; the card shows the strictest cap any of them is held to.
          entry.cap = entry.capSet ? Math.min(entry.cap, b.lastCap) : b.lastCap;
          entry.capSet = true;
          entry.queued += b.queue.length;
          const headSlot = b.queue[0]?.nextSlotAt ?? null;
          if (headSlot !== null && (entry.nextSlotAt === null || headSlot < entry.nextSlotAt)) {
            entry.nextSlotAt = headSlot;
          }
        }
      }
      const byToken: GithubWriteTokenStats[] = GITHUB_TOKEN_NAMES.flatMap((token) => {
        const e = tokenMap.get(token);
        if (!e) return [];
        return [
          {
            token,
            total: e.total,
            lastHour: e.lastHour,
            cap: e.cap,
            queued: e.queued,
            nextSlotAt: e.nextSlotAt === null ? null : new Date(e.nextSlotAt).toISOString(),
            counts: e.counts,
          },
        ];
      });
      const total = byToken.reduce((s, r) => s + r.total, 0);
      const queued = byToken.reduce((s, r) => s + r.queued, 0);
      let earliest: number | null = null;
      for (const r of byToken) {
        if (!r.nextSlotAt) continue;
        const ms = Date.parse(r.nextSlotAt);
        if (earliest === null || ms < earliest) earliest = ms;
      }
      return {
        windowHours: 24,
        since: "last 24 hours",
        defaultCap,
        total,
        queued,
        nextSlotAt: earliest === null ? null : new Date(earliest).toISOString(),
        byToken,
      };
    },

    /** Clears all pending timers (on server shutdown or test teardown). */
    close() {
      closed = true;
      for (const b of buckets.values()) {
        if (b.timer !== null) {
          clearTimer(b.timer);
          b.timer = null;
        }
      }
      for (const pb of pushBuckets.values()) {
        if (pb.timer !== null) {
          clearTimer(pb.timer);
          pb.timer = null;
        }
      }
    },
  };
}

export type GithubWriteLimiter = ReturnType<typeof githubWriteLimiter>;

export type CiMergeRequest = Extract<RunnerCommand, { type: "workspace.merge" }>;

/**
 * BOS-4241 / BOS-4318: the one place in the server that builds a runner `workspace.merge` publish request
 * (push of a `bossman-ci/<ticket>` branch), so every push goes through both the hourly limiter and the
 * per-repository 4-pushes-per-minute cap.
 */
export function publishCiBranch(
  limiter: GithubWriteLimiter | undefined,
  meta: { token: GithubTokenName; companyId?: string; projectId?: string; repo?: string; onWait?: (wait: GithubWriteWait | null) => void; signal?: AbortSignal },
  send: (build: (requestId: string) => CiMergeRequest) => Promise<MergeResult>,
  args: { projectId: string; ticketId: string; target: string; commit: string; scanList?: string; mainWorkflows?: boolean },
): Promise<MergeResult> {
  const exec = () =>
    send((requestId) => ({
      type: "workspace.merge",
      requestId,
      projectId: args.projectId,
      ticketId: args.ticketId,
      target: args.target,
      message: "publish for CI",
      phase: "publish",
      commit: args.commit,
      ...(args.scanList ? { scanList: args.scanList } : {}),
      ...(args.mainWorkflows ? { mainWorkflows: true } : {}),
    }));
  if (!limiter) return exec();
  return limiter.run({ kind: "push", token: meta.token, companyId: meta.companyId, projectId: meta.projectId ?? args.projectId, repo: meta.repo, onWait: meta.onWait, signal: meta.signal }, exec);
}

/**
 * BOS-4241 / BOS-4318: the one place in the server that builds a runner `workspace.merge` unpublish request
 * (delete of a `bossman-ci/<ticket>` branch), so every runner branch delete goes through both the hourly
 * limiter and the per-repository 4-pushes-per-minute cap.
 */
export function unpublishCiBranch(
  limiter: GithubWriteLimiter | undefined,
  meta: { token: GithubTokenName; companyId?: string; projectId?: string; repo?: string; onWait?: (wait: GithubWriteWait | null) => void; signal?: AbortSignal },
  send: (build: (requestId: string) => CiMergeRequest) => Promise<MergeResult>,
  args: { projectId: string; ticketId: string; target: string },
): Promise<MergeResult> {
  const exec = () =>
    send((requestId) => ({
      type: "workspace.merge",
      requestId,
      projectId: args.projectId,
      ticketId: args.ticketId,
      target: args.target,
      message: "unpublish",
      phase: "unpublish",
    }));
  if (!limiter) return exec();
  return limiter.run({ kind: "branch_delete", token: meta.token, companyId: meta.companyId, projectId: meta.projectId ?? args.projectId, repo: meta.repo, onWait: meta.onWait, signal: meta.signal }, exec);
}
