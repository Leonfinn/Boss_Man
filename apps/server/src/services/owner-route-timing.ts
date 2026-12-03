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
};

export type OwnerRouteTimingOptions = {
  slowMs?: number;
  limitMs?: number;
  log: (line: string) => void;
  /** Milliseconds, monotonic. Tests pass a fake clock. */
  now?: () => number;
  /** Wall clock for the `at` field. */
  wallNow?: () => Date;
};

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
        if (ms < slowMs) return;
        const outcome: SlowOwnerOutcome = isHandlerTimeout(req.signal.reason) ? "time limit" : answered ? "answered" : "client left";
        // The pattern, never req.url: the URL carries ids and query values.
        record(`${req.method} ${req.routeOptions.url ?? "unmatched"}`, ms, outcome, reply.raw.statusCode);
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
    };
  }

  return { register, summary, limitMs };
}
