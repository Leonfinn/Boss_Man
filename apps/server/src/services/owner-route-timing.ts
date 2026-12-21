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
  /** Requests kept in the last 24 hours (since the server started, if less): at most the 256-sample ring, so a busy route caps at 256. */
  count: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
};
export type OwnerRoutesLastDay = {
  /** 24 hours. */
  windowMs: number;
  /** This process started at, or 24 hours ago, whichever is later: nothing before that was counted. */
  since: string;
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
/** BOS-3623: samples kept per route pattern. The median and 95th percentile stay honest to within the sample size; 95th of 256 is the 13th slowest. */
const SAMPLES_PER_ROUTE = 256;
/** BOS-3623: the most route patterns kept. A server has a fixed set of owner GET routes (about 120), so this is a ceiling, not a target. */
const ROUTE_MAX = 300;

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
  // BOS-3623: every owner GET's time, per route pattern, over the last day. Ring of fixed-size arrays per pattern, so memory
  // stays bounded (ROUTE_MAX patterns × SAMPLES_PER_ROUTE numbers) and it is lost on restart, harmless because `since` says so.
  // A pattern seen for the first time after ROUTE_MAX already exist is not timed for this table ("other" is not invented).
  const samples = new Map<string, { at: number[]; ms: number[]; next: number; filled: number }>();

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
    let s = samples.get(route);
    if (!s) {
      if (samples.size >= ROUTE_MAX) return;
      s = { at: new Array(SAMPLES_PER_ROUTE).fill(0), ms: new Array(SAMPLES_PER_ROUTE).fill(0), next: 0, filled: 0 };
      samples.set(route, s);
    }
    s.at[s.next] = wallNow().getTime();
    s.ms[s.next] = ms;
    s.next = (s.next + 1) % SAMPLES_PER_ROUTE;
    s.filled = Math.min(s.filled + 1, SAMPLES_PER_ROUTE);
  }

  /** BOS-3623: this route's samples from the last day, oldest first as values. */
  function dayValues(s: { at: number[]; ms: number[]; next: number; filled: number }, cutoff: number): number[] {
    const out: number[] = [];
    // The ring's live entries are the `filled` slots before `next`.
    for (let i = 0; i < s.filled; i++) {
      const k = (s.next - 1 - i + SAMPLES_PER_ROUTE) % SAMPLES_PER_ROUTE;
      if (s.at[k]! >= cutoff) out.push(s.ms[k]!);
    }
    return out;
  }

  function lastDay(): OwnerRoutesLastDay {
    const cutoff = wallNow().getTime() - OWNER_ROUTE_DAY_MS;
    const rows: OwnerRouteSpeed[] = [];
    for (const [route, s] of samples) {
      const values = dayValues(s, cutoff);
      if (!values.length) continue;
      values.sort((a, b) => a - b);
      const at = (q: number) => values[Math.min(values.length - 1, Math.max(0, Math.ceil(q * values.length) - 1))]!;
      rows.push({ route, count: values.length, medianMs: at(0.5), p95Ms: at(0.95), maxMs: values[values.length - 1]! });
    }
    rows.sort((a, b) => b.maxMs - a.maxMs || b.p95Ms - a.p95Ms);
    return { windowMs: OWNER_ROUTE_DAY_MS, since: new Date(Math.max(Date.parse(since), cutoff)).toISOString(), routes: rows };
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
