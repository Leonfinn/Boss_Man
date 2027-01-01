// The updater's only door (design section 2): POST /move, GET /status, POST /ack on the private updater network.
// The key is checked before anything else, and before the body is read. The body is capped at 1 KB and must be exactly
// {"version","serverDigest"}. A move runs in the background; /status shows where it is.
import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { UpdaterError } from "./config.js";
import { runMove, type MoveDeps } from "./move.js";
import { parseInstruction } from "./schema.js";
import { RUNNING_STAGES } from "./state.js";
import { parseAlertRoute, parseWatchConfig } from "./watch.js";

export const MAX_BODY_BYTES = 1024;
/** BOS-4609: PUT /watch/config carries up to three URLs plus topic and token (each <= 500 chars). */
export const MAX_WATCH_CONFIG_BYTES = 4096;

const digest = (s: string) => createHash("sha256").update(s).digest();

/** Constant-time comparison of the presented key with the real one (both hashed to equal length first). */
export function keyMatches(presented: string | undefined, key: string): boolean {
  if (!presented) return false;
  return timingSafeEqual(digest(presented), digest(key));
}

export type UpdaterServer = { server: http.Server; /** Resolves when the move running now (if any) has finished. */ idle(): Promise<void> };

/** `initial`: work a restart found to resume (a soak in progress), so `idle()` waits for it too. `exit` is process.exit; tests pass their own. */
export function createServer(deps: MoveDeps, key: string, initial: Promise<void> = Promise.resolve(), exit: (code: number) => void = (c) => process.exit(c)): UpdaterServer {
  let running: Promise<void> = initial;
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), connection: "close" });
    // The connection closes once the answer is out, so an unread body is never read later.
    res.end(text, () => res.req.socket?.destroy());
  };
  const publicState = () => {
    const { stage, version, startedAt, updatedAt, error, report } = deps.state.get();
    const composeLogCaps = deps.logCaps?.() ?? null;
    const containers = deps.containerReadings?.() ?? null;
    return {
      stage,
      version,
      startedAt,
      updatedAt,
      currentVersion: deps.state.get().currentVersion ?? deps.cfg.currentVersion,
      error,
      report,
      ...(deps.watch ? { watch: deps.watch.status() } : {}),
      ...(composeLogCaps ? { composeLogCaps } : {}),
      ...(containers ? { containers } : {}),
    };
  };

  async function readBody(req: http.IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Buffer> {
    const tooBig = maxBytes === MAX_BODY_BYTES ? "The request is larger than 1 KB." : "The request is too large.";
    const declared = Number(req.headers["content-length"] ?? "0");
    if (declared > maxBytes) throw new UpdaterError("bad_request", tooBig);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const c of req) {
      total += (c as Buffer).length;
      if (total > maxBytes) throw new UpdaterError("bad_request", tooBig);
      chunks.push(c as Buffer);
    }
    return Buffer.concat(chunks);
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const auth = req.headers["authorization"];
      const presented = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : undefined;
      if (!keyMatches(presented, key)) {
        // Refused before the body is read; send() closes the connection.
        return send(res, 401, { error: "unauthorized" });
      }
      const url = new URL(req.url ?? "/", "http://updater");
      const route = `${url.pathname}`;
      if (route !== "/move" && route !== "/status" && route !== "/ack" && route !== "/handover" && route !== "/watch/alert-route" && route !== "/watch/config") return send(res, 404, { error: "not_found" });
      const want = route === "/status" ? "GET" : route === "/watch/alert-route" || route === "/watch/config" ? "PUT" : "POST";
      if (req.method !== want) return send(res, 405, { error: "method_not_allowed" });
      if (url.search) return send(res, 400, { error: "bad_request", message: "No query string is accepted." });
      if (route === "/status") return send(res, 200, publicState());
      try {
        const body = await readBody(req, route === "/watch/config" ? MAX_WATCH_CONFIG_BYTES : MAX_BODY_BYTES);
        if (route === "/ack") {
          if (body.length > 0) throw new UpdaterError("bad_request", "An acknowledgement has no body.");
          deps.state.acknowledge();
          return send(res, 200, publicState());
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(body.toString("utf8"));
        } catch {
          throw new UpdaterError("bad_request", "The request is not JSON.");
        }
        if (route === "/watch/alert-route") {
          if (!deps.watch) return send(res, 404, { error: "not_found" });
          const alertRoute = parseAlertRoute(parsed);
          deps.watch.setAlertRoute(alertRoute);
          return send(res, 200, { ok: true, alertChannel: deps.watch.status().alertChannel });
        }
        if (route === "/watch/config") {
          if (!deps.watch) return send(res, 404, { error: "not_found" });
          const watchCfg = parseWatchConfig(parsed);
          deps.watch.setWatchConfig(watchCfg);
          return send(res, 200, { ok: true, watch: deps.watch.status() });
        }
        if (route === "/handover") {
          // Only the updater this one created, naming the digest this one is waiting for, is accepted (design section 8).
          const e = deps.gate?.expecting;
          const dg = parsed && typeof parsed === "object" ? (parsed as { digest?: unknown }).digest : undefined;
          if (!e || dg !== e.digest) return send(res, 409, { error: "not_expected" });
          deps.gate!.expecting = null;
          let replied = false;
          const sendOk = () =>
            new Promise<void>((resolve) => {
              replied = true;
              const text = JSON.stringify({ handedOver: true });
              const sock = res.req.socket;
              let settled = false;
              const finish = () => {
                if (settled) return;
                settled = true;
                clearTimeout(fallback);
                sock?.destroy();
                resolve();
              };
              // Wait for the client to finish reading 200 and close its end (or 250 ms fallback) before disconnecting selfNetwork.
              const fallback = setTimeout(finish, 250);
              if (sock && !sock.destroyed) sock.once("end", finish);
              res.shouldKeepAlive = true;
              res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
              res.end(text);
            });
          try {
            await e.run(sendOk);
          } catch {
            if (!replied) return send(res, 500, { error: "handover_failed" });
          }
          if (!replied) send(res, 200, { handedOver: true });
          // The answer is out and the new updater holds its alias: this updater's job is done. Its restart policy is "no", so Docker leaves it stopped.
          setTimeout(() => exit(0), 200);
          return;
        }
        const ins = parseInstruction(parsed);
        if (RUNNING_STAGES.includes(deps.state.get().stage)) return send(res, 409, { error: "busy", message: "Another update is already running.", state: publicState() });
        deps.state.begin(ins.version, ins.serverDigest);
        running = runMove(deps, ins);
        return send(res, 202, { accepted: true, state: publicState() });
      } catch (e) {
        if (e instanceof UpdaterError && e.code === "bad_request") return send(res, 400, { error: "bad_request", message: e.message });
        if (e instanceof UpdaterError && e.code === "busy") return send(res, 409, { error: "busy", message: e.message, state: publicState() });
        return send(res, 500, { error: "internal" });
      }
    })();
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  return { server, idle: () => running };
}
