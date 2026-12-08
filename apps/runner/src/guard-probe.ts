// The runner proves its own network guard (DR-049 point 2). On a Docker network the default gateway is
// always a private address, and the guard refuses private addresses at once ("No route to host",
// EHOSTUNREACH). So a TCP connect to the gateway that fails fast with EHOSTUNREACH means the guard is on;
// a connect that succeeds, times out or is refused (ECONNREFUSED) means nothing is stopping the runner.
import { readFileSync } from "node:fs";
import net from "node:net";
import type { GuardReport } from "@boss-man/shared";

/** Default gateway from the contents of /proc/net/route (little-endian hex), lowest metric first; null if none. */
export function defaultGateway(route: string): string | null {
  let best: { metric: number; ip: string } | null = null;
  for (const line of route.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 8 || f[1] !== "00000000" || f[7] !== "00000000") continue;
    const flags = parseInt(f[3]!, 16);
    if (!(flags & 1) || !(flags & 2)) continue; // up and a gateway route
    const g = parseInt(f[2]!, 16);
    if (!Number.isFinite(g) || g === 0) continue;
    const ip = [g & 255, (g >>> 8) & 255, (g >>> 16) & 255, (g >>> 24) & 255].join(".");
    const metric = parseInt(f[6]!, 10) || 0;
    if (!best || metric < best.metric) best = { metric, ip };
  }
  return best?.ip ?? null;
}

/** One connect attempt, resolved with what happened. Never rejects. */
export function tryConnect(host: string, port: number, timeoutMs: number): Promise<{ outcome: "connected" | "timeout" | "error"; errno: string | null; ms: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const sock = net.connect({ host, port });
    const done = (outcome: "connected" | "timeout" | "error", errno: string | null) => {
      sock.destroy();
      resolve({ outcome, errno, ms: Date.now() - started });
    };
    sock.setTimeout(timeoutMs, () => done("timeout", null));
    sock.once("connect", () => done("connected", null));
    sock.once("error", (err) => done("error", (err as NodeJS.ErrnoException).code ?? err.message));
  });
}

/** Classifies one connect: only an immediate EHOSTUNREACH is the guard's refusal. */
export function classify(r: { outcome: string; errno: string | null; ms: number }): GuardReport["state"] {
  // Under 1 s: an unguarded host whose gateway doesn't answer ARP also gives EHOSTUNREACH, but after about 3 s.
  return r.outcome === "error" && r.errno === "EHOSTUNREACH" && r.ms < 1000 ? "on" : "absent";
}

// What the owner reads for each outcome (Settings → Permissions, the Runner page, the "work is held" card, the
// Paused line). They are plain sentences: the raw error code stays in the report's `errno`, which the runner's
// container log prints, and never in a sentence the owner reads. probeGuardWhenReady matches NO_ROUTE_REASON by
// this constant, so a rewording here can't leave its wait loop looking for the old text.
export const NO_ROUTE_REASON = "The runner has no network route to your router yet; it keeps trying.";
export const noRouteAfterReason = (seconds: number) => `The runner still has no network route to your router after ${seconds} s; it keeps trying.`;
export const GUARD_REASONS = {
  blocked: "The test connection to your router was blocked, as it should be.",
  connected: "The test connection to your router went through, so it was not blocked and agents could reach your home network.",
  noAnswer: "The test connection to your router got no answer instead of being blocked, so the network guard is not proven to work and agents might reach your home network.",
  otherFailure: "The test connection to your router failed, but not the way the network guard blocks it, so the guard is not proven to work.",
  couldNotRun: "The test connection to your router could not run, so the network guard is not proven to work.",
} as const;

/** The plain sentence for one connect attempt's result. */
export function guardReason(state: GuardReport["state"], r: { outcome: string }): string {
  if (state === "on") return GUARD_REASONS.blocked;
  if (r.outcome === "connected") return GUARD_REASONS.connected;
  if (r.outcome === "timeout") return GUARD_REASONS.noAnswer;
  return GUARD_REASONS.otherFailure;
}

/**
 * The launcher starts the runner with no network (BOS-576) and connects it once the guard has loaded, so for a few
 * seconds after start there is no default route. That is not "absent": wait for the route (up to waitMs), then probe.
 * A network that never arrives still ends as absent, so this never reports "on" for a guard that doesn't come up.
 */
export async function probeGuardWhenReady(opts: { routeFile?: string; port?: number; timeoutMs?: number; waitMs?: number; pollMs?: number } = {}): Promise<GuardReport> {
  const waitMs = opts.waitMs ?? 60_000;
  const pollMs = opts.pollMs ?? 1000;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const report = await probeGuard(opts);
    if (report.reason !== NO_ROUTE_REASON) return report;
    if (Date.now() >= deadline) return { ...report, reason: noRouteAfterReason(Math.round(waitMs / 1000)) };
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

export async function probeGuard(opts: { routeFile?: string; port?: number; timeoutMs?: number } = {}): Promise<GuardReport> {
  let gateway: string | null = null;
  try {
    gateway = defaultGateway(readFileSync(opts.routeFile ?? "/proc/net/route", "utf8"));
  } catch {
    gateway = null;
  }
  if (!gateway) return { state: "absent", reason: NO_ROUTE_REASON, errno: null, ms: 0 };
  const r = await tryConnect(gateway, opts.port ?? 9, opts.timeoutMs ?? 3000);
  const state = classify(r);
  return { state, reason: guardReason(state, r), errno: r.errno, ms: r.ms };
}
