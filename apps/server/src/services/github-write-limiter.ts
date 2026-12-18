// BOS-4241: one hourly write limiter for every GitHub write the server makes (bossman-ci branch push,
// branch delete, Actions re-run, Actions cancel), per token. Over the cap, writes wait in a FIFO queue
// for the next open slot in the rolling 1-hour window rather than failing or dropping. Keeps 24 hours
// of counts per kind and token for the Server health panel.
import type { MergeResult, RunnerCommand } from "@boss-man/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { projects } from "../db/schema.js";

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
  since: "last 24 hours (since the server started if less)";
  defaultCap: number;
  total: number;
  queued: number;
  nextSlotAt: string | null;
  byToken: GithubWriteTokenStats[];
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

  // shortcut: per-token rolling window and wait queue are in memory; lost on restart, harmless because a fresh process starts its own window and 24-hour health view says "since the server started if less".
  const buckets = new Map<string, Bucket>();
  const history: HistoryRow[] = [];

  const bucketKey = (token: GithubTokenName, companyId?: string) => (companyId ? `${companyId}:${token}` : token);

  const getBucket = (token: GithubTokenName, companyId?: string): Bucket => {
    const key = bucketKey(token, companyId);
    let b = buckets.get(key);
    if (!b) {
      b = { token, used: [], queue: [], draining: false, timer: null, lastCap: defaultCap };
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

  const resolveCap = async (item: QueueItem): Promise<number> => {
    if (typeof item.cap === "number" && Number.isFinite(item.cap) && item.cap >= 1) {
      return Math.floor(item.cap);
    }
    if (item.projectId && opts.capForProject) {
      const configured = await opts.capForProject(item.projectId).catch(() => null);
      if (typeof configured === "number" && Number.isFinite(configured) && configured >= 1) {
        return Math.floor(configured);
      }
    }
    return defaultCap;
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
    if (delay > 2_147_000_000) console.warn("DEBUG github write limiter long wait", { delay, now: now(), targetAt, kind: b.queue[0]?.kind, companyId: b.queue[0]?.companyId, projectId: b.queue[0]?.projectId, used: b.used.length, queued: b.queue.length });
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

  return {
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

    /** Last 24 hours' write counts per kind and token, plus any writes waiting for budget right now. */
    stats24h(at = now()): GithubWriteHealth {
      pruneHistory(at);
      const hourCutoff = at - windowMs;
      const tokenMap = new Map<GithubTokenName, { counts: Record<GithubWriteKind, number>; total: number; lastHour: number; cap: number; queued: number; nextSlotAt: number | null }>();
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
        if (row.at > hourCutoff) entry.lastHour++;
      }
      for (const b of buckets.values()) {
        pruneUsed(b, at);
        if (b.queue.length > 0 || tokenMap.has(b.token)) {
          const entry = ensure(b.token);
          entry.cap = b.lastCap;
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
        since: "last 24 hours (since the server started if less)",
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
