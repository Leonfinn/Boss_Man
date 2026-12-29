import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { getEventListeners } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dockerClient } from "../src/docker.js";

let cleanup: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanup) c();
  cleanup = [];
});

/** A Docker socket whose DELETE answers 409 "already in progress" until `goneAfter` inspects. */
function fakeSocket(opts: { deleteStatus: number; deleteMessage?: string; goneAfter?: number }) {
  const dir = mkdtempSync(path.join(tmpdir(), "bm-dock-"));
  const sock = path.join(dir, "d.sock");
  const seen: string[] = [];
  let inspects = 0;
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const send = (st: number, b?: unknown) => {
      res.statusCode = st;
      res.end(b === undefined ? "" : JSON.stringify(b));
    };
    if (req.method === "POST") return send(204);
    if (req.method === "DELETE") return send(opts.deleteStatus, opts.deleteMessage ? { message: opts.deleteMessage } : undefined);
    inspects++;
    return opts.goneAfter !== undefined && inspects > opts.goneAfter ? send(404, { message: "no such container" }) : send(200, { Id: "x" });
  });
  server.listen(sock);
  cleanup.push(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { sock, seen };
}

describe("docker remove", () => {
  it("waits out a concurrent removal ('already in progress') and carries on", async () => {
    const f = fakeSocket({ deleteStatus: 409, deleteMessage: "removal of container ab23 is already in progress", goneAfter: 2 });
    await dockerClient(f.sock, { pollMs: 5, maxMs: 5000 }).remove("ab23");
    expect(f.seen.filter((l) => l.startsWith("GET")).length).toBe(3);
  });

  it("removes the container's anonymous volumes with it (v=1) so the image's VOLUME lines don't leak", async () => {
    const f = fakeSocket({ deleteStatus: 204 });
    await dockerClient(f.sock).remove("ab23");
    expect(f.seen.filter((l) => l.startsWith("DELETE"))).toEqual(["DELETE /containers/ab23?force=1&v=1"]);
  });

  it("gives a plain message if the other removal never finishes", async () => {
    const f = fakeSocket({ deleteStatus: 409, deleteMessage: "removal of container ab23 is already in progress" });
    await expect(dockerClient(f.sock, { pollMs: 5, maxMs: 40 }).remove("ab23")).rejects.toThrow(/still removing the old container/);
  });

  it("still fails on other errors", async () => {
    const f = fakeSocket({ deleteStatus: 500, deleteMessage: "boom" });
    await expect(dockerClient(f.sock).remove("ab23")).rejects.toThrow("Removing the runner failed: boom");
  });
});

describe("docker removeVolume", () => {
  it("removes without force; a volume in use (409) is left and reported false", async () => {
    const ok = fakeSocket({ deleteStatus: 204 });
    expect(await dockerClient(ok.sock).removeVolume("v1")).toBe(true);
    expect(ok.seen).toEqual(["DELETE /volumes/v1"]);
    const busy = fakeSocket({ deleteStatus: 409, deleteMessage: "volume is in use" });
    expect(await dockerClient(busy.sock).removeVolume("v1")).toBe(false);
  });
});

describe("docker hostInfo memory limits (BOS-5070)", () => {
  const serveInfo = (info: unknown) => {
    const dir = mkdtempSync(path.join(tmpdir(), "bm-dock-info-"));
    const sock = path.join(dir, "d.sock");
    const server = http.createServer((req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(info));
    });
    server.listen(sock);
    cleanup.push(() => {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    });
    return sock;
  };
  it("reads MemoryLimit from /info, or a no-memory-limit warning when the field is absent", async () => {
    expect(await dockerClient(serveInfo({ ServerVersion: "27.0.1", OSType: "linux", MemoryLimit: false })).hostInfo()).toEqual({ dockerVersion: "27.0.1", osType: "linux", memoryLimit: false });
    expect(await dockerClient(serveInfo({ ServerVersion: "27.0.1", OSType: "linux", Warnings: ["WARNING: No memory limit support"] })).hostInfo()).toEqual({ dockerVersion: "27.0.1", osType: "linux", memoryLimit: false });
    expect(await dockerClient(serveInfo({ ServerVersion: "27.0.1", OSType: "linux", Warnings: ["WARNING: No swap limit support"] })).hostInfo()).toEqual({ dockerVersion: "27.0.1", osType: "linux" });
  });
});

/** A Docker socket that answers every call with one status and message, and records the calls and bodies. */
function fixedSocket(status: number, message?: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "bm-dock-net-"));
  const sock = path.join(dir, "d.sock");
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      seen.push(`${req.method} ${req.url} ${body}`);
      res.statusCode = status;
      res.end(message ? JSON.stringify({ message }) : "");
    });
  });
  server.listen(sock);
  cleanup.push(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { sock, seen };
}

describe("docker network hold calls (BOS-576)", () => {
  it("connects, disconnects and signals with the right calls", async () => {
    const ok = fixedSocket(200);
    const d = dockerClient(ok.sock);
    await d.disconnect("boss-man_default", "ab23");
    await d.connect("boss-man_default", "ab23");
    expect(ok.seen).toEqual(['POST /networks/boss-man_default/disconnect {"Container":"ab23","Force":false}', 'POST /networks/boss-man_default/connect {"Container":"ab23"}']);
    const killed = fixedSocket(204);
    await dockerClient(killed.sock).signal("g1", "USR1");
    expect(killed.seen).toEqual(["POST /containers/g1/kill?signal=USR1 "]);
  });

  it("treats 'already on it' and 'not on it' as done, and fails on anything else", async () => {
    await dockerClient(fixedSocket(403, "endpoint with name boss-man-runner-a already exists in network boss-man_default").sock).connect("boss-man_default", "a");
    await dockerClient(fixedSocket(500, "container a is not connected to network boss-man_default").sock).disconnect("boss-man_default", "a");
    await expect(dockerClient(fixedSocket(404, "network boss-man_default not found").sock).connect("boss-man_default", "a")).rejects.toThrow("Connecting the runner to its network failed: network boss-man_default not found");
    await expect(dockerClient(fixedSocket(500, "boom").sock).disconnect("boss-man_default", "a")).rejects.toThrow("Taking the runner off its network failed: boom");
    await expect(dockerClient(fixedSocket(409, "container g1 is not running").sock).signal("g1", "USR1")).rejects.toThrow("Signalling");
  });
});

/** Waits for the other side to be ready (not a fixed sleep: GitHub's runners are slower), failing after a deadline. */
async function until(ready: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the fake Docker socket");
    await new Promise((r) => setTimeout(r, 2));
  }
}

/** A Docker socket whose /events answers the given lines, then holds the stream open until told to end it. */
function fakeEvents(lines: string[], status = 200) {
  const dir = mkdtempSync(path.join(tmpdir(), "bm-dock-ev-"));
  const sock = path.join(dir, "d.sock");
  const seen: string[] = [];
  let end: (() => void) | undefined;
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.statusCode = status;
    if (status !== 200) return res.end("no");
    for (const l of lines) res.write(`${l}\n`);
    end = () => res.end();
  });
  server.listen(sock);
  cleanup.push(() => {
    end?.();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { sock, seen, end: () => end?.() };
}

describe("docker events (BOS-335)", () => {
  it("asks for just the given filters, with a Unix-second since", async () => {
    const f = fakeEvents([]);
    const abort = new AbortController();
    const done = dockerClient(f.sock).events({ type: "container", action: ["start", "restart", "die"], label: "boss-man.launcher=1" }, 1_700_000_000, () => undefined, () => undefined, abort.signal);
    await until(() => f.seen.length > 0);
    const filters = decodeURIComponent(f.seen[0]!);
    expect(filters).toContain("since=1700000000");
    expect(filters).toContain('"type":["container"]');
    expect(filters).toContain('"event":["start","restart","die"]');
    expect(filters).toContain('"label":["boss-man.launcher=1"]');
    abort.abort();
    await done;
  });

  it("reads newline-delimited events and skips a broken line", async () => {
    const f = fakeEvents(['{"Type":"container","Action":"restart"}', "not json", '{"Type":"container","Action":"start"}']);
    const abort = new AbortController();
    const got: string[] = [];
    const done = dockerClient(f.sock).events({ type: "container" }, 0, (e) => got.push(e.Action ?? "?"), () => undefined, abort.signal);
    await until(() => got.length >= 2);
    expect(got).toEqual(["restart", "start"]);
    abort.abort();
    await done;
  });

  it("takes its abort listener off when the stream ends, so reconnects don't pile them up", async () => {
    const f = fakeEvents([]);
    const abort = new AbortController();
    const docker = dockerClient(f.sock);
    // Twelve reconnects on the one signal: if the listener stayed, Node would warn past ten.
    for (let i = 0; i < 12; i++) {
      const open = docker.events({ type: "container" }, 0, () => undefined, () => undefined, abort.signal);
      // Wait for the request to reach the fake socket, not a fixed 5 ms: on a busy machine it can arrive later, and
      // f.end() before then ends nothing, so the stream stayed open until the test timed out.
      while (f.seen.length <= i) await new Promise((r) => setTimeout(r, 2));
      f.end();
      await open;
    }
    expect(getEventListeners(abort.signal, "abort").length).toBe(0);
  });

  it("reports a non-200 answer to onError and resolves", async () => {
    const f = fakeEvents([], 500);
    const abort = new AbortController();
    const errors: string[] = [];
    await dockerClient(f.sock).events({ type: "container" }, 0, () => undefined, (e) => errors.push(e.message), abort.signal);
    expect(errors.join(" ")).toContain("HTTP 500");
  });
});

/** A Docker socket whose container reports running for `runningFor` polls, then stops with `exitCode`. */
function waitingSocket(opts: { runningFor: number; exitCode: number; onPoll?: () => void }) {
  const dir = mkdtempSync(path.join(tmpdir(), "bm-dock-wait-"));
  const sock = path.join(dir, "d.sock");
  const seen: string[] = [];
  let polls = 0;
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const send = (st: number, b?: unknown) => {
      res.statusCode = st;
      res.end(b === undefined ? "" : JSON.stringify(b));
    };
    // A `POST /wait` would block here (the bug): fail the test's expectation by answering it.
    if (req.method === "POST") return send(200, { StatusCode: opts.exitCode });
    polls++;
    opts.onPoll?.();
    const running = polls <= opts.runningFor;
    return send(200, { Id: "c1", State: { Running: running, ExitCode: running ? 0 : opts.exitCode } });
  });
  server.listen(sock);
  cleanup.push(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { sock, seen, polls: () => polls };
}

describe("docker wait for the Claude pack installer (BOS-972)", () => {
  it("polls the container state (never POST /wait, whose 60 s socket timeout would kill a minutes-long npm ci)", async () => {
    const f = waitingSocket({ runningFor: 3, exitCode: 0 });
    const res = await dockerClient(f.sock, { pollMs: 1, maxMs: 5000 }).wait("c1", 5000);
    expect(res).toEqual({ stopped: true, exitCode: 0 });
    // Several looks, not one blocking call: it polled until the container stopped.
    expect(f.polls()).toBe(4);
    expect(f.seen.some((s) => s === "POST /containers/c1/wait?condition=not-running")).toBe(false);
  });

  it("returns the installer's non-zero exit code", async () => {
    const f = waitingSocket({ runningFor: 1, exitCode: 1 });
    expect((await dockerClient(f.sock, { pollMs: 1, maxMs: 5000 }).wait("c1", 5000)).exitCode).toBe(1);
  });

  it("gives up at the caller's own deadline and reports not-stopped", async () => {
    // A fake clock that moves 10 ms per poll of the socket (BOS-2449): with the wall clock, a slow GitHub machine
    // spent the whole 30 ms budget on the first poll and the poll count was 1. This way the count depends only on
    // wait()'s deadline sums: a 30 ms budget ends after exactly 3 polls (t = 10, 20, 30). It still catches wait()
    // giving up early (fewer polls), ignoring its deadline (the test never ends) or overshooting it (more polls).
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    cleanup.push(() => vi.restoreAllMocks());
    const f = waitingSocket({ runningFor: 1_000_000, exitCode: 0, onPoll: () => (now += 10) });
    const res = await dockerClient(f.sock, { pollMs: 2, maxMs: 5000 }).wait("c1", 30);
    expect(res).toEqual({ stopped: false, exitCode: null });
    expect(f.polls()).toBe(3);
  });
});

// BOS-4103: what the server and database use: the cgroup's memory less its reclaimable file cache.
describe("docker memoryUse", () => {
  function statsSocket(body: unknown, status = 200) {
    const dir = mkdtempSync(path.join(tmpdir(), "bm-dock-"));
    const sock = path.join(dir, "d.sock");
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.statusCode = status;
      res.end(JSON.stringify(body));
    });
    server.listen(sock);
    cleanup.push(() => {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    });
    return { sock, seen };
  }

  it("takes the file cache off the usage (cgroup v2 inactive_file) and asks for one reading, not a stream", async () => {
    const f = statsSocket({ memory_stats: { usage: 1_500_000_000, limit: 2_147_483_648, stats: { inactive_file: 500_000_000 } } });
    expect(await dockerClient(f.sock).memoryUse("boss-man-db-1")).toEqual({ usedBytes: 1_000_000_000, limitBytes: 2_147_483_648 });
    expect(f.seen).toEqual(["GET /containers/boss-man-db-1/stats?stream=false&one-shot=true"]);
  });

  it("takes off the active file cache too, on either cgroup version: a big table just read is not memory in use", async () => {
    const v2 = statsSocket({ memory_stats: { usage: 1900, limit: 2000, stats: { inactive_file: 100, active_file: 900 } } });
    expect(await dockerClient(v2.sock).memoryUse("a")).toEqual({ usedBytes: 900, limitBytes: 2000 });
    const v1 = statsSocket({ memory_stats: { usage: 1900, limit: 2000, stats: { total_inactive_file: 100, total_active_file: 900 } } });
    expect(await dockerClient(v1.sock).memoryUse("a")).toEqual({ usedBytes: 900, limitBytes: 2000 });
  });

  it("reads the cgroup v1 name for the cache, and counts none when neither is there", async () => {
    expect(await dockerClient(statsSocket({ memory_stats: { usage: 900, limit: 1000, stats: { total_inactive_file: 100 } } }).sock).memoryUse("a")).toEqual({ usedBytes: 800, limitBytes: 1000 });
    expect(await dockerClient(statsSocket({ memory_stats: { usage: 900, limit: 1000 } }).sock).memoryUse("a")).toEqual({ usedBytes: 900, limitBytes: 1000 });
  });

  it("gives null, not a guess, when Docker has no figure or the container is gone", async () => {
    expect(await dockerClient(statsSocket({ memory_stats: {} }).sock).memoryUse("a")).toBeNull();
    expect(await dockerClient(statsSocket({ message: "no such container" }, 404).sock).memoryUse("a")).toBeNull();
  });
});
