// BOS-3416: every owner GET is timed and bounded. From the 3 Dec cock-up: GET /api/projects/:id/cost-repair hung
// for 5+ minutes, nothing said the route was slow, and only per-statement DB limits applied, so the request as a
// whole could run on for ever. This is the class fix, on the owner route group as a whole:
// - a GET (or its HEAD twin) that takes over SLOW_MS logs one line with the route pattern (never the URL, so no ids)
//   and is counted for server_status;
// - each owner GET gets Fastify's own handlerTimeout (LIMIT_MS) unless the route sets its own: past it Fastify aborts
//   request.signal and answers 503, which the app's error handler words through `timeoutReply`.
// The limit is cooperative: the handler's work goes on after the 503 (Fastify can't stop a promise), but the tab
// gets an answer and the slow line says the route hit the limit.
import type { FastifyInstance, FastifyRequest, FastifyReply, RouteOptions } from "fastify";

export const OWNER_GET_SLOW_MS = 5_000;
export const OWNER_GET_LIMIT_MS = 60_000;
/** How many recent slow requests server_status lists. Routes are a fixed set of patterns, so the per-route map stays small. */
const RECENT_MAX = 10;

export type SlowOwnerOutcome = "answered" | "time limit" | "client left";
export type SlowOwnerRequest = { at: string; route: string; ms: number; outcome: SlowOwnerOutcome; status: number };

/** BOS-3623: one route pattern's speeds over the last DAY_MS, every owner GET counted (not only the slow ones). */
export type OwnerRouteSpeed = {
  route: string;
  /** True number of requests in the whole-hour buckets kept in the last 24 hours (not capped by the sample size). */
  count: number;
  /** Median and 95th percentile of the fixed-size sample kept across those hourly buckets, each sample weighted by its hour's count / sample size so a busy hour counts in proportion. */
  medianMs: number;
  p95Ms: number;
  /** True slowest single request in the kept hours, whether or not it fell in the sample. */
  maxMs: number;
};
export type OwnerRoutesLastDay = {
  /** 24 hours. */
  windowMs: number;
  /** This process started at, or the oldest whole hour kept (24 hours back, if nothing is kept), whichever is later. */
  since: string;
  /** Route patterns refused because the fixed set was already full, and still not tracked. */
  droppedPatterns: number;
  /** Per route pattern, slowest first (by the slowest single request). Route patterns only, never ids or URLs. */
  routes: OwnerRouteSpeed[];
};

export type SlowOwnerRoutesSummary = {
  slowMs: number;
  limitMs: number;
  /** Since this process started. */
  since: string;
  slow: number;
  timedOut: number;
  /** Per route pattern: how many slow requests and the longest, longest first. */
  routes: { route: string; count: number; maxMs: number }[];
  recent: SlowOwnerRequest[];
  /** BOS-3623: every owner GET per route pattern over the last day, for a page speed audit and the server health page. */
  lastDay: OwnerRoutesLastDay;
};

export type OwnerRouteTimingOptions = {
  slowMs?: number;
  limitMs?: number;
  log: (line: string) => void;
  /** Milliseconds, monotonic. Tests pass a fake clock. */
  now?: () => number;
  /** Wall clock for the `at` field and the last-day window. */
  wallNow?: () => Date;
};

/** BOS-3623: how long a sample is kept. */
export const OWNER_ROUTE_DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** BOS-3623: whole hourly buckets kept per route pattern. Whole buckets age out, so the figures cover 23-24 hours of a rolling day. */
const BUCKETS_PER_DAY = Math.ceil(OWNER_ROUTE_DAY_MS / HOUR_MS);
/** BOS-3623: reservoir samples kept per hourly bucket (24 × 32 = at most 768 values per pattern), uniform over that hour. */
const SAMPLES_PER_BUCKET = 32;
/** BOS-3623: the most route patterns kept. A server has a fixed set of owner GET routes (about 120), so this is a ceiling, not a target. */
const ROUTE_MAX = 300;

type DayBucket = { hour: number; count: number; maxMs: number; samples: number[]; seen: number };
type RouteDay = { buckets: DayBucket[] };

const isGet = (method: RouteOptions["method"]) => (Array.isArray(method) ? method : [method]).some((m) => m === "GET" || m === "HEAD");

/** Fastify's handlerTimeout error (FST_ERR_HANDLER_TIMEOUT), from the error handler or request.signal.reason. */
export function isHandlerTimeout(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "FST_ERR_HANDLER_TIMEOUT";
}

/** The 503 body for a request stopped by its time limit: plain words, shown by the web app as the error. */
export function timeoutReply(limitMs = OWNER_GET_LIMIT_MS) {
  return {
    error: "timed_out",
    message: `This took longer than ${limitMs / 1000} seconds, so Boss Man stopped waiting and logged it as slow. Try again in a minute; if it keeps happening, tell your CEO.`,
  };
}

export function ownerRouteTiming(opts: OwnerRouteTimingOptions) {
  const slowMs = opts.slowMs ?? OWNER_GET_SLOW_MS;
  const limitMs = opts.limitMs ?? OWNER_GET_LIMIT_MS;
  const now = opts.now ?? (() => performance.now());
  const wallNow = opts.wallNow ?? (() => new Date());
  const since = wallNow().toISOString();
  let slow = 0;
  let timedOut = 0;
  // lost on restart, harmless because these are "since start" counts for server_status (the `since` field says so) and every slow request is also in the log; bounded by the number of owner GET route patterns.
  const routes = new Map<string, { count: number; maxMs: number }>();
  const recent: SlowOwnerRequest[] = [];
  // BOS-3623: every owner GET's time, per route pattern, over the last day. Each pattern keeps up to 24 hourly buckets, each
  // with a true count/max and a fixed reservoir of 32 samples, so memory stays bounded (ROUTE_MAX patterns × 24 × 32 numbers)
  // and it is lost on restart, harmless because `since` says so. Whole buckets age out, so a busy route still keeps the day's
  // count and slowest load instead of only its last few hundred requests. A pattern first seen with ROUTE_MAX already live is
  // not timed for this table ("other" is not invented) and is counted in droppedPatterns.
  const samples = new Map<string, RouteDay>();
  const droppedRoutes = new Set<string>(); // lost on restart with lastDay, harmless because `since` says so

  function record(route: string, ms: number, outcome: SlowOwnerOutcome, status: number) {
    slow++;
    if (outcome === "time limit") timedOut++;
    const r = routes.get(route) ?? { count: 0, maxMs: 0 };
    r.count++;
    r.maxMs = Math.max(r.maxMs, ms);
    routes.set(route, r);
    recent.unshift({ at: wallNow().toISOString(), route, ms, outcome, status });
    recent.length = Math.min(recent.length, RECENT_MAX);
    const secs = (ms / 1000).toFixed(1);
    const end = outcome === "time limit" ? `hit the ${limitMs / 1000} s limit, answered ${status}` : outcome === "client left" ? "the client left before the answer" : `answered ${status}`;
    opts.log(`slow owner request: ${route} took ${secs} s (${end})`);
  }

  /** BOS-3623: keep one request's time for the route's last-day figures. Every GET/HEAD counts, fast ones too. */
  function sample(route: string, ms: number) {
    const nowMs = wallNow().getTime();
    const hour = Math.floor(nowMs / HOUR_MS);
    // Whole hours leave the window once their start is 24 hours or more before the current hour's start.
    const oldestKept = hour - BUCKETS_PER_DAY;
    let day = samples.get(route);
    if (!day) {
      if (samples.size >= ROUTE_MAX) {
        // Free slots held only by patterns whose every bucket has aged out.
        for (const [r, d] of samples) {
          if (!d.buckets.some((b) => b.hour > oldestKept)) samples.delete(r);
        }
      }
      if (samples.size >= ROUTE_MAX) {
        droppedRoutes.add(route);
        return;
      }
      day = { buckets: [] };
      samples.set(route, day);
      droppedRoutes.delete(route);
    }
    if (day.buckets.length && day.buckets[0]!.hour <= oldestKept) {
      day.buckets = day.buckets.filter((b) => b.hour > oldestKept);
    }
    let bucket = day.buckets.find((b) => b.hour === hour);
    if (!bucket) {
      bucket = { hour, count: 0, maxMs: 0, samples: [], seen: 0 };
      day.buckets.push(bucket);
      day.buckets.sort((a, b) => a.hour - b.hour);
      if (day.buckets.length > BUCKETS_PER_DAY) day.buckets = day.buckets.slice(-BUCKETS_PER_DAY);
    }
    bucket.count++;
    bucket.maxMs = Math.max(bucket.maxMs, ms);
    bucket.seen++;
    if (bucket.samples.length < SAMPLES_PER_BUCKET) bucket.samples.push(ms);
    else {
      // Reservoir sampling: every load in the hour has the same chance of being kept.
      const j = Math.floor(Math.random() * bucket.seen);
      if (j < SAMPLES_PER_BUCKET) bucket.samples[j] = ms;
    }
  }

  function lastDay(): OwnerRoutesLastDay {
    const nowMs = wallNow().getTime();
    const hour = Math.floor(nowMs / HOUR_MS);
    const cutoff = nowMs - OWNER_ROUTE_DAY_MS;
    const oldestKept = hour - BUCKETS_PER_DAY;
    const rows: OwnerRouteSpeed[] = [];
    let earliestBucketStart: number | null = null;
    for (const [route, day] of samples) {
      day.buckets = day.buckets.filter((b) => b.hour > oldestKept);
      if (!day.buckets.length) {
        samples.delete(route);
        continue;
      }
      let count = 0;
      let maxMs = 0;
      const weighted: { ms: number; weight: number }[] = [];
      for (const b of day.buckets) {
        count += b.count;
        if (b.maxMs > maxMs) maxMs = b.maxMs;
        // Each sample stands for the loads of its hour: a quiet hour's 32 samples weigh 1 each, while a busy hour's
        // 32 samples share its whole count, so quiet slow hours cannot outweigh one busy fast hour.
        if (b.samples.length) {
          const weight = b.count / b.samples.length;
          for (const v of b.samples) weighted.push({ ms: v, weight });
        }
        const start = b.hour * HOUR_MS;
        if (earliestBucketStart === null || start < earliestBucketStart) earliestBucketStart = start;
      }
      weighted.sort((a, b) => a.ms - b.ms);
      const at = (q: number) => {
        const target = q * count;
        let running = 0;
        for (const w of weighted) {
          running += w.weight;
          if (running + 1e-9 >= target) return w.ms;
        }
        return weighted[weighted.length - 1]!.ms;
      };
      rows.push({ route, count, medianMs: at(0.5), p95Ms: at(0.95), maxMs });
    }
    rows.sort((a, b) => b.maxMs - a.maxMs || b.p95Ms - a.p95Ms);
    const sinceMs = earliestBucketStart === null ? Math.max(Date.parse(since), cutoff) : Math.max(Date.parse(since), earliestBucketStart);
    return { windowMs: OWNER_ROUTE_DAY_MS, since: new Date(sinceMs).toISOString(), droppedPatterns: droppedRoutes.size, routes: rows };
  }

  /** Call on the owner route group before any route is added: hooks apply to routes declared after them. */
  function register(scope: FastifyInstance) {
    // A route that names its own handlerTimeout keeps it (a long export, say); every other owner GET gets the limit.
    scope.addHook("onRoute", (route) => {
      if (isGet(route.method) && route.handlerTimeout === undefined) route.handlerTimeout = limitMs;
    });
    scope.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
      if (req.method !== "GET" && req.method !== "HEAD") return;
      const start = now();
      // Our own "finish" flag: light-my-request's response (inject) never sets writableFinished, real ones do.
      let answered = false;
      reply.raw.once("finish", () => (answered = true));
      // "close", not onResponse: onResponse only runs on a finished response, so a tab closed mid-wait would go unseen.
      reply.raw.once("close", () => {
        const ms = Math.round(now() - start);
        // The pattern, never req.url: the URL carries ids and query values.
        const route = `${req.method} ${req.routeOptions.url ?? "unmatched"}`;
        sample(route, ms);
        if (ms < slowMs) return;
        const outcome: SlowOwnerOutcome = isHandlerTimeout(req.signal.reason) ? "time limit" : answered ? "answered" : "client left";
        record(route, ms, outcome, reply.raw.statusCode);
      });
    });
  }

  function summary(): SlowOwnerRoutesSummary {
    return {
      slowMs,
      limitMs,
      since,
      slow,
      timedOut,
      routes: [...routes].map(([route, r]) => ({ route, ...r })).sort((a, b) => b.maxMs - a.maxMs),
      recent: [...recent],
      lastDay: lastDay(),
    };
  }

  return { register, summary, limitMs };
}
