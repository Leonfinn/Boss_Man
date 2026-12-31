// BOS-4808: a standby server closes idle keep-alive sockets on step-down and sends Connection: close
// on every reply so pooled HTTP connections cannot stick to the old copy across a blue/green swap.
// A leading server keeps reusing keep-alive connections as normal. Also checks that the portal serves
// /boot.js while still refusing the owner app's main bundle.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import type { Leader } from "../src/leader.js";
import { buildPortalApp } from "../src/portal.js";
import { feedbackService } from "../src/services/feedback.js";

function controllableLeader(initial = true): Leader & { stepDown(): void; stepUp(): void } {
  let leading = initial;
  const demoted: Array<() => void | Promise<void>> = [];
  const promoted: Array<() => void | Promise<void>> = [];
  return {
    role: () => (leading ? "leader" : "standby"),
    isLeader: () => leading,
    standbyReason: () => null,
    onPromote: (cb) => void promoted.push(cb),
    onDemote: (cb) => void demoted.push(cb),
    start: async () => {},
    stop: async () => {},
    demote: async () => {
      if (!leading) return;
      leading = false;
      for (const cb of demoted) await cb();
    },
    promote: async () => {
      if (leading) return;
      leading = true;
      for (const cb of promoted) await cb();
    },
    stepDown() {
      if (!leading) return;
      leading = false;
      for (const cb of demoted) void cb();
    },
    stepUp() {
      leading = true;
    },
  };
}

function httpRequest(
  port: number,
  urlPath: string,
  agent: http.Agent,
  method: "GET" | "POST" = "GET",
): Promise<{ status: number; connection: string | undefined; localPort: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: urlPath, method, agent }, (res) => {
      const localPort = req.socket?.localPort ?? -1;
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          connection: res.headers.connection,
          localPort,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

function trackSockets(server: http.Server) {
  const open = new Set<Socket>();
  const waiters: Array<() => void> = [];
  let total = 0;
  server.on("connection", (s) => {
    total++;
    open.add(s);
    s.once("close", () => {
      open.delete(s);
      if (open.size === 0) while (waiters.length) waiters.pop()!();
    });
  });
  return {
    get openCount() {
      return open.size;
    },
    get total() {
      return total;
    },
    waitUntilEmpty(timeoutMs = 5000): Promise<void> {
      if (open.size === 0) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`sockets stayed open after step-down (${open.size} left)`)), timeoutMs);
        waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("standby HTTP connection closing (BOS-4808)", () => {
  it("main app: reuses keep-alive connections while leading, closes idle pool on step-down, and never reuses sockets while standby", async () => {
    const leader = controllableLeader(true);
    const { db, close } = await openPglite();
    const { app } = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, leader });
    cleanups.push(async () => {
      await app.close();
      await close();
    });

    const sockets = trackSockets(app.server);

    await app.listen({ host: "127.0.0.1", port: 0 });
    const port = (app.server.address() as { port: number }).port;
    const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
    cleanups.push(async () => {
      agent.destroy();
    });

    // Leading: sequential requests reuse the exact same TCP socket with no Connection: close.
    const r1 = await httpRequest(port, "/api/health", agent);
    const r2 = await httpRequest(port, "/api/health", agent);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r1.connection).not.toBe("close");
    expect(r2.connection).not.toBe("close");
    expect(r2.localPort).toBe(r1.localPort);
    expect(sockets.total).toBe(1);

    // Open a pool of 3 concurrent keep-alive sockets while leading.
    const burst = await Promise.all([
      httpRequest(port, "/api/health", agent),
      httpRequest(port, "/api/ready", agent),
      httpRequest(port, "/api/health", agent),
    ]);
    expect(burst.every((r) => r.status === 200)).toBe(true);
    expect(sockets.openCount).toBeGreaterThanOrEqual(2);

    // Step down: every idle pooled socket is closed at once, before any new request arrives.
    await leader.demote();
    await sockets.waitUntilEmpty();
    expect(sockets.openCount).toBe(0);

    // While standby: every reply (reads and 503 refusals alike) sends Connection: close and is never reused.
    const beforeStandbyConns = sockets.total;
    const s1 = await httpRequest(port, "/api/health", agent);
    const s2 = await httpRequest(port, "/api/ready", agent);
    const s3 = await httpRequest(port, "/api/companies", agent, "POST");
    expect(s1.status).toBe(200);
    expect(s1.connection).toBe("close");
    expect(s2.status).toBe(200);
    expect(JSON.parse(s2.body).role).toBe("standby");
    expect(s2.connection).toBe("close");
    expect(s3.status).toBe(503);
    expect(s3.connection).toBe("close");
    expect(sockets.total - beforeStandbyConns).toBe(3);
  });

  it("portal app: closes idle pool on step-down, sends Connection: close while standby, serves /boot.js and still refuses /assets/main-*", async () => {
    const leader = controllableLeader(true);
    const { db, close } = await openPglite();
    const webDir = mkdtempSync(path.join(tmpdir(), "bm-portal-boot-"));
    mkdirSync(path.join(webDir, "assets"), { recursive: true });
    writeFileSync(path.join(webDir, "portal.html"), "<!doctype html><script src=\"/boot.js\"></script>");
    writeFileSync(path.join(webDir, "boot.js"), "/* boot recovery */");
    writeFileSync(path.join(webDir, "assets", "main-secret.js"), "/* owner app */");
    writeFileSync(path.join(webDir, "assets", "portal-ok.js"), "/* portal app */");

    const portal = await buildPortalApp({
      feedback: feedbackService(db),
      webDir,
      secureCookies: false,
      leader,
    });
    cleanups.push(async () => {
      await portal.close();
      await close();
      rmSync(webDir, { recursive: true, force: true });
    });

    // Static allow-list: /boot.js and portal assets are served; the owner app's main bundle stays 404.
    const bootRes = await portal.inject({ method: "GET", url: "/boot.js" });
    expect(bootRes.statusCode).toBe(200);
    expect(bootRes.headers["cache-control"]).toBe("no-cache");
    expect(bootRes.headers["content-security-policy"]).toContain("script-src 'self'");
    expect((await portal.inject({ method: "GET", url: "/assets/portal-ok.js" })).statusCode).toBe(200);
    expect((await portal.inject({ method: "GET", url: "/assets/main-secret.js" })).statusCode).toBe(404);

    const sockets = trackSockets(portal.server);

    await portal.listen({ host: "127.0.0.1", port: 0 });
    const port = (portal.server.address() as { port: number }).port;
    const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
    cleanups.push(async () => {
      agent.destroy();
    });

    // Leading: reuses keep-alive socket.
    const p1 = await httpRequest(port, "/portal.html", agent);
    const p2 = await httpRequest(port, "/boot.js", agent);
    expect(p1.status).toBe(200);
    expect(p2.status).toBe(200);
    expect(p1.connection).not.toBe("close");
    expect(p2.localPort).toBe(p1.localPort);
    expect(sockets.total).toBe(1);

    // Open a pool of concurrent keep-alive sockets while leading, then step down.
    await Promise.all([
      httpRequest(port, "/portal.html", agent),
      httpRequest(port, "/boot.js", agent),
      httpRequest(port, "/portal.html", agent),
    ]);
    expect(sockets.openCount).toBeGreaterThanOrEqual(2);

    await leader.demote();
    await sockets.waitUntilEmpty();
    expect(sockets.openCount).toBe(0);

    // While standby: every reply sends Connection: close and uses a fresh connection.
    const beforeStandbyConns = sockets.total;
    const sp1 = await httpRequest(port, "/portal.html", agent);
    const sp2 = await httpRequest(port, "/boot.js", agent);
    expect(sp1.status).toBe(200);
    expect(sp1.connection).toBe("close");
    expect(sp2.status).toBe(200);
    expect(sp2.connection).toBe("close");
    expect(sockets.total - beforeStandbyConns).toBe(2);
  });
});
