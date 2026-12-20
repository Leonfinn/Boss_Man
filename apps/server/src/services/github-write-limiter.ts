// BOS-4241: one hourly write limiter for the server's four GitHub CI writes (bossman-ci branch push,
// branch delete, Actions re-run, Actions cancel), per token. Over the cap, writes wait in a FIFO queue
// for the next open slot in the rolling 1-hour window rather than failing or dropping. Seeded at boot
// from `github_call_counts` (BOS-4245) so restarts do not reset the hourly budget, and the Server health
// panel reads the last 24 hours per kind and token from `github_call_counts`.
import type { MergeResult, RunnerCommand } from "@boss-man/shared";
import { and, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { githubCallCounts, projects } from "../db/schema.js";
import { hourBucket } from "./github-calls.js";

/** Default hourly write cap per token (well below GitHub's 500/hour secondary content-generating limit). */
export const DEFAULT_GITHUB_WRITES_PER_HOUR = 40;
/** Hard upper bound for the per-project setting, matching GitHub's documented 500/hour secondary limit. */
export const MAX_GITHUB_WRITES_PER_HOUR = 500;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const GITHUB_WRITE_KINDS = ["push", "branch_delete", "rerun", "cancel"] as const;
export type GithubWriteKind = (typeof GITHUB_WRITE_KINDS)[number];

export const GITHUB_TOKEN_NAMES = ["GIT_CI_TOKEN", "GIT_TOKEN"] as const;
export type GithubTokenName = (typeof GITHUB_TOKEN_NAMES)[number];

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
  queue: QueueItem[];
  draining: boolean;
  timer: unknown | null;
  lastCap: number;
  companyId?: string;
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
  opts: { limiter?: Pick<GithubWriteLimiter, "stats24h"> & Partial<Pick<GithubWriteLimiter, "refreshCaps">>; atMs?: number; defaultCap?: number } = {},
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
    .groupBy(githubCallCounts.tokenName, githubCallCounts.kind);

  // not state: local per-call aggregation of `github_call_counts` rows.
  const dbByToken = new Map<GithubTokenName, { counts: Record<GithubWriteKind, number>; currentHour: number }>();
  for (const r of rows) {
    if (!isGithubTokenName(r.tokenName) || !isGithubWriteKind(r.kind)) continue;
    let entry = dbByToken.get(r.tokenName);
    if (!entry) {
      entry = { counts: emptyCounts(), currentHour: 0 };
      dbByToken.set(r.tokenName, entry);
    }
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
    byToken.push({
      token,
      total,
      lastHour,
      cap: liveEntry?.cap ?? defaultCap,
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
  const history: HistoryRow[] = [];

  const bucketKey = (token: GithubTokenName, companyId?: string) => (companyId ? `${companyId}:${token}` : token);

  const getBucket = (token: GithubTokenName, companyId?: string): Bucket => {
    const key = bucketKey(token, companyId);
    let b = buckets.get(key);
    if (!b) {
      b = { token, used: [], queue: [], draining: false, timer: null, lastCap: defaultCap, ...(companyId ? { companyId } : {}) };
      buckets.set(key, b);
    }
    return b;
  };

  const pruneHistory = (t: number) => {
    const cutoff = t - historyMs;
    while (history.length && history[0]!.at <= cutoff) history.shift();
  };

  const pruneUsed = (b: Bucket, t: number) => {
    const cutoff = t - windowMs;
    while (b.used.length && b.used[0]! <= cutoff) b.used.shift();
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

  const computeSlotTimes = (used: number[], cap: number, count: number): number[] => {
    const virtual = [...used];
    const times: number[] = [];
    for (let i = 0; i < count; i++) {
      let slotAt: number;
      if (virtual.length >= cap) {
        const expireIdx = virtual.length - cap;
        slotAt = virtual[expireIdx]! + windowMs;
        while (virtual.length && virtual[0]! <= slotAt - windowMs) virtual.shift();
      } else {
        slotAt = now();
      }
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

  const notifyQueue = (b: Bucket, cap: number) => {
    if (!b.queue.length) return;
    const times = computeSlotTimes(b.used, cap, b.queue.length);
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
        if (b.used.length < cap) {
          b.queue.shift();
          if (head.signal && head.onAbort) head.signal.removeEventListener("abort", head.onAbort);
          b.used.push(t);
          history.push({ at: t, kind: head.kind, token: head.token, ...(head.companyId ? { companyId: head.companyId } : {}) });
          pruneHistory(t);
          head.nextSlotAt = null;
          if (head.waited) head.onWait?.(null);
          Promise.resolve()
            .then(() => head.fn())
            .then(head.resolve, head.reject);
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
     * Runs `fn` once a slot is available in the token's rolling 1-hour budget.
     * Over the cap, waits in FIFO order and runs in the next open slot (never dropped or failed).
     */
    run<T>(input: { kind: GithubWriteKind; token: GithubTokenName; companyId?: string; projectId?: string; cap?: number; onWait?: (wait: GithubWriteWait | null) => void; signal?: AbortSignal }, fn: () => Promise<T>): Promise<T> {
      if (input.signal?.aborted) {
        return Promise.reject(new Error("Cancelled while waiting for GitHub write budget."));
      }
      const b = getBucket(input.token, input.companyId);
      return new Promise<T>((resolve, reject) => {
        const item: QueueItem = {
          kind: input.kind,
          token: input.token,
          companyId: input.companyId,
          projectId: input.projectId,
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
            reject(new Error("Cancelled while waiting for GitHub write budget."));
          };
          item.onAbort = onAbort;
          input.signal.addEventListener("abort", onAbort, { once: true });
        }
        b.queue.push(item);
        void drain(b);
      });
    },

    /**
     * BOS-4424: re-reads every bucket's cap from the projects' current settings (the strictest one for its company), so the
     * Health card shows a cap changed in Settings at once instead of the one the last write was held to.
     */
    async refreshCaps(): Promise<void> {
      if (!opts.capForCompany) return;
      await Promise.all(
        [...buckets.values()].map(async (b) => {
          if (!b.companyId) return;
          b.lastCap = await resolveBucketCap(b.companyId);
        }),
      );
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
        if (b.used.length > 0 || b.queue.length > 0 || tokenMap.has(b.token)) {
          const entry = ensure(b.token);
          entry.lastHour += b.used.length;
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
      for (const b of buckets.values()) {
        if (b.timer !== null) {
          clearTimer(b.timer);
          b.timer = null;
        }
      }
    },
  };
}

export type GithubWriteLimiter = ReturnType<typeof githubWriteLimiter>;

export type CiMergeRequest = Extract<RunnerCommand, { type: "workspace.merge" }>;

/**
 * BOS-4241: the one place in the server that builds a runner `workspace.merge` publish request
 * (push of a `bossman-ci/<ticket>` branch), so every push goes through the hourly limiter.
 */
export function publishCiBranch(
  limiter: GithubWriteLimiter | undefined,
  meta: { token: GithubTokenName; companyId?: string; projectId?: string; onWait?: (wait: GithubWriteWait | null) => void; signal?: AbortSignal },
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
  return limiter.run({ kind: "push", token: meta.token, companyId: meta.companyId, projectId: meta.projectId ?? args.projectId, onWait: meta.onWait, signal: meta.signal }, exec);
}

/**
 * BOS-4241: the one place in the server that builds a runner `workspace.merge` unpublish request
 * (delete of a `bossman-ci/<ticket>` branch), so every runner branch delete goes through the hourly limiter.
 */
export function unpublishCiBranch(
  limiter: GithubWriteLimiter | undefined,
  meta: { token: GithubTokenName; companyId?: string; projectId?: string; onWait?: (wait: GithubWriteWait | null) => void; signal?: AbortSignal },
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
  return limiter.run({ kind: "branch_delete", token: meta.token, companyId: meta.companyId, projectId: meta.projectId ?? args.projectId, onWait: meta.onWait, signal: meta.signal }, exec);
}
