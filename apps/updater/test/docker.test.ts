// Design test 12 (part): the Docker client's allow-list. The list below is the whole of what the updater may ask Docker.
// Adding a call to src/docker.ts without adding it here fails the first test: a new reach is a decision, not an accident.
import http from "node:http";
import path from "node:path";
import { describe, expect, test } from "vitest";
import type { UpdaterError } from "../src/config.js";
import { ALLOWED_CALLS, assertSafeCreate, assertSafeServerCreate, demux, dockerClient, socketTransport, type ServerKind } from "../src/docker.js";
import { packInstallerSpec } from "../src/pack.js";
import { colourSpec, migrateSpec, updaterComposeLabels, updaterSpec, UPDATER_TMPFS, type SwapReady } from "../src/spec.js";
import { swapConfig, tmpDir } from "./fake-daemon.js";
import { fakeTransport, framed, sha, testConfig } from "./helpers.js";

const cfg = testConfig();
const opts = { installLabel: cfg.installLabel, volume: cfg.packVolume, network: cfg.network };
const ours = { Id: "abc", Config: { Labels: { "boss-man.install": "test" } }, State: { Running: false, ExitCode: 0 } };
const theirs = { Id: "zzz", Config: { Labels: { "com.docker.compose.project": "other" } }, State: { Running: true } };
const refuse = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as UpdaterError;
  }
  throw new Error("expected a refusal");
};

test("the allow-list is exactly these calls (941a)", () => {
  expect(ALLOWED_CALLS.map((a) => `${a.method} ${a.what}`)).toEqual([
    "GET the daemon's architecture",
    "GET inspect a container (labels, exit code)",
    "GET the end of a one-shot container's output",
    "POST create the one-shot pack installer (body built here, checked by assertSafeCreate)",
    "POST start the pack installer",
    "DELETE remove the pack installer (force also stops it at the timeout)",
    "POST pull an image by digest",
    "GET read back a pulled image's digest",
    "DELETE delete an image whose digest did not match",
    "POST remove old untagged images no container uses, after a finished swap (BOS-2925)",
    "POST tag a pulled release image `:current` so the prune keeps it (BOS-2925)",
    "GET list this install's containers by label (colours, standby)",
    "POST stop a container of this install (the old colour becomes the standby)",
    "POST name the new updater after the hand-over",
    "POST set the old updater's restart policy to no at the hand-over",
    "POST attach a colour to a network with its aliases (flip: new colour first)",
    "POST detach a colour from a network (flip)",
    "POST create a fixed command: pg_dump in the database container, or demote/promote inside a server colour",
    "POST run that command",
    "GET read that command's exit code",
    "GET read one container's memory usage once (BOS-4655)",
  ]);
});

describe("calls outside the list never reach the socket", () => {
  const { calls, transport } = fakeTransport(() => ({ json: ours }));
  const docker = dockerClient(transport, opts);
  test("every kind of reach the swap or an attacker would want is refused by the guard itself", async () => {
    // The guard function is not exposed: only these named methods exist, each of which goes through it.
    expect(Object.keys(docker).sort()).toEqual(["arch", "connect", "create", "createServer", "disconnect", "exec", "imageInfo", "inspectOurs", "listByLabel", "listOurs", "logs", "pruneImages", "pull", "remove", "removeImage", "rename", "setRestartNever", "setRestartUnlessStopped", "signal", "start", "stats", "stop", "tagImage", "wait"]);
    for (const [m, p] of [
      ["POST", "/containers/abc/kill"],
      ["POST", "/containers/abc/kill?signal=SIGKILL"],
      // BOS-4814: Docker counts any kill call as a manual stop and no longer restarts the container.
      ["POST", "/containers/abc/kill?signal=SIGUSR1"],
      ["POST", "/containers/abc/kill?signal=SIGUSR2"],
      ["POST", "/build"],
      ["GET", "/containers/json"],
      ["GET", "/containers/json?all=1"],
      ["DELETE", "/networks/x"],
      ["POST", "/networks/create"],
      ["DELETE", "/volumes/x"],
      ["POST", "/volumes/create"],
      ["GET", "/containers/abc/archive"],
      ["PUT", "/containers/abc/archive"],
      ["POST", "/containers/abc/rename"],
      ["POST", "/containers/abc/exec/start"],
      ["POST", "/exec/abc/start"],
      ["POST", "/images/load"],
      ["POST", "/commit"],
      ["POST", "/containers/abc/restart"],
      ["POST", "/containers/abc/pause"],
      ["GET", "/containers/abc/stats"],
      ["GET", "/containers/abc/stats?stream=true"],
      ["GET", "/containers/abc/stats?stream=false"],
    ] as const) {
      const ok = ALLOWED_CALLS.some((a) => a.method === m && a.pattern.test(p));
      expect(ok, `${m} ${p}`).toBe(false);
    }
    expect(calls).toEqual([]);
  });
});

describe("the label check", () => {
  test("a container without this install's label is refused for start, remove, logs, stats and wait; nothing is sent after the inspect", async () => {
    const { calls, transport } = fakeTransport(() => ({ json: theirs }));
    const docker = dockerClient(transport, opts);
    for (const fn of [() => docker.start("zzz"), () => docker.remove("zzz"), () => docker.logs("zzz"), () => docker.stats("zzz"), () => docker.wait("zzz", 1, 1)]) {
      expect((await refuse(fn())).code).toBe("docker_refused");
    }
    expect(calls.every((c) => c.method === "GET" && c.path === "/containers/zzz/json")).toBe(true);
  });

  test("a container of this install is started and removed", async () => {
    const { calls, transport } = fakeTransport((c) => (c.method === "GET" ? { json: ours } : { status: 204 }));
    const docker = dockerClient(transport, opts);
    await docker.start("abc");
    await docker.remove("abc");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /containers/abc/json", "POST /containers/abc/start", "GET /containers/abc/json", "DELETE /containers/abc?force=1&v=1"]);
  });

  test("removing what is not there is fine", async () => {
    const { transport } = fakeTransport(() => undefined);
    await dockerClient(transport, opts).remove("gone");
  });
});

describe("what a create may ask for", () => {
  const good = () => packInstallerSpec(cfg, `ghcr.io/leonfinn/boss-man-runner@${sha("a")}`);
  const key = { volume: cfg.packVolume, network: cfg.network, labelKey: "boss-man.install", labelValue: "test" };

  test("the pack installer's own spec passes", () => assertSafeCreate(good(), key));

  test.each<[string, (s: ReturnType<typeof good>) => unknown]>([
    ["a tag instead of a digest", (s) => ({ ...s, Image: "ghcr.io/x/y:latest" })],
    ["no install label", (s) => ({ ...s, Labels: {} })],
    ["running as root", (s) => ({ ...s, User: "0:0" })],
    ["privileged", (s) => ({ ...s, HostConfig: { ...s.HostConfig, Privileged: true } })],
    ["a host folder", (s) => ({ ...s, HostConfig: { ...s.HostConfig, Binds: ["/:/host"] } })],
    ["the Docker socket mounted", (s) => ({ ...s, HostConfig: { ...s.HostConfig, Mounts: [{ Type: "bind", Source: "/var/run/docker.sock", Target: "/s" }] } })],
    ["another volume", (s) => ({ ...s, HostConfig: { ...s.HostConfig, Mounts: [{ Type: "volume", Source: "company-data", Target: "/d" }] } })],
    ["two mounts", (s) => ({ ...s, HostConfig: { ...s.HostConfig, Mounts: [...s.HostConfig.Mounts, ...s.HostConfig.Mounts] } })],
    ["host network", (s) => ({ ...s, HostConfig: { ...s.HostConfig, NetworkMode: "host" } })],
    ["host pid space", (s) => ({ ...s, HostConfig: { ...s.HostConfig, PidMode: "host" } })],
    ["an added capability", (s) => ({ ...s, HostConfig: { ...s.HostConfig, CapAdd: ["SYS_ADMIN"] } })],
    ["capabilities kept", (s) => ({ ...s, HostConfig: { ...s.HostConfig, CapDrop: [] } })],
    ["a device", (s) => ({ ...s, HostConfig: { ...s.HostConfig, Devices: [{ PathOnHost: "/dev/sda" }] } })],
  ])("refuses %s", (_n, mutate) => {
    expect(() => assertSafeCreate(mutate(good()), key)).toThrowError(/refused an unsafe step/);
  });

  test("create sends nothing when the spec is unsafe", async () => {
    const { calls, transport } = fakeTransport(() => ({ json: { Id: "n" }, status: 201 }));
    const docker = dockerClient(transport, opts);
    await refuse(docker.create("x", { ...good(), User: "0:0" }));
    expect(calls).toEqual([]);
    await expect(docker.create("x", good())).resolves.toBe("n");
    expect(calls).toHaveLength(1);
  });

  test("the installer container carries the label, no capability and no secret", () => {
    const s = good();
    expect(s.Labels["boss-man.install"]).toBe("test");
    expect(JSON.stringify(s)).not.toMatch(/key|token|password|secret/i);
  });
});

test("log framing is removed", () => {
  expect(demux(Buffer.concat([framed("one\n"), framed("two\n")]))).toBe("one\ntwo\n");
  expect(demux(Buffer.from("plain text"))).toBe("plain text");
});

test("a pull whose stream reports an error fails even though HTTP said 200", async () => {
  const { transport } = fakeTransport(() => ({ body: Buffer.from('{"status":"Pulling"}\n{"error":"toomanyrequests: rate limit"}\n') }));
  await expect(dockerClient(transport, opts).pull("ghcr.io/x/y@" + sha("a"))).rejects.toThrow(/rate limit/);
});

describe("what a server colour, the migrate one-shot or the next updater may ask for (941b)", () => {
  const sw = swapConfig() as SwapReady;
  const image = `ghcr.io/leonfinn/boss-man-server@${sha("7")}`;
  const allow = (kind: ServerKind) => ({ labelKey: "boss-man.install", labelValue: "test", networks: [sw.network, sw.swap.frontNetwork, sw.swap.launcherNetwork, sw.swap.selfNetwork], volumes: [...sw.swap.serverMounts, ...sw.swap.selfMounts].map((m) => m.source), kind, socketBind: "/var/run/docker.sock:/var/run/docker.sock", composeProject: sw.swap.composeProject });
  const colour = () => colourSpec(sw, { colour: "green", image, version: "0.2.0", digest: sha("7"), role: "standby" });

  test("the three specs pass their own kind's check", () => {
    assertSafeServerCreate(colour(), allow("colour"));
    assertSafeServerCreate(migrateSpec(sw, image, "0.2.0"), allow("migrate"));
    assertSafeServerCreate(updaterSpec(sw, image, "0.2.0", sha("7")), allow("updater"));
  });

  test.each<[string, (s: ReturnType<typeof colour>) => unknown]>([
    ["a tag instead of a digest", (s) => ({ ...s, Image: "ghcr.io/x/y:latest" })],
    ["no install label", (s) => ({ ...s, Labels: {} })],
    ["a user set", (s) => ({ ...s, User: "0:0" })],
    ["privileged", (s) => ({ ...s, HostConfig: { ...s.HostConfig, Privileged: true } })],
    ["a host folder", (s) => ({ ...s, HostConfig: { ...s.HostConfig, Binds: ["/:/host"] } })],
    ["the Docker socket in a colour", (s) => ({ ...s, HostConfig: { ...s.HostConfig, Binds: ["/var/run/docker.sock:/var/run/docker.sock"] } })],
    ["a volume the install does not list", (s) => ({ ...s, HostConfig: { ...s.HostConfig, Mounts: [{ Type: "volume", Source: "company-data", Target: "/d" }] } })],
    ["a bind mount through Mounts", (s) => ({ ...s, HostConfig: { ...s.HostConfig, Mounts: [{ Type: "bind", Source: "/etc", Target: "/e" }] } })],
    ["host network", (s) => ({ ...s, HostConfig: { ...s.HostConfig, NetworkMode: "host" } })],
    ["host pid space", (s) => ({ ...s, HostConfig: { ...s.HostConfig, PidMode: "host" } })],
    ["host ipc", (s) => ({ ...s, HostConfig: { ...s.HostConfig, IpcMode: "host" } })],
    ["an added capability", (s) => ({ ...s, HostConfig: { ...s.HostConfig, CapAdd: ["SYS_ADMIN"] } })],
    ["capabilities kept", (s) => ({ ...s, HostConfig: { ...s.HostConfig, CapDrop: [] } })],
    ["a device", (s) => ({ ...s, HostConfig: { ...s.HostConfig, Devices: [{ PathOnHost: "/dev/sda" }] } })],
    ["no restart policy", (s) => ({ ...s, HostConfig: { ...s.HostConfig, RestartPolicy: undefined } })],
    ["a temporary folder, even the updater's own", (s) => ({ ...s, HostConfig: { ...s.HostConfig, Tmpfs: { ...UPDATER_TMPFS } } })],
  ])("a colour refuses %s", (_n, mutate) => {
    expect(() => assertSafeServerCreate(mutate(colour()), allow("colour"))).toThrowError(/refused an unsafe step/);
  });

  test("the next updater may bind only the socket, and nothing else, and must have it", () => {
    const u = updaterSpec(sw, image, "0.2.0", sha("7"));
    expect(() => assertSafeServerCreate({ ...u, HostConfig: { ...u.HostConfig, Binds: ["/:/host"] } }, allow("updater"))).toThrowError(/refused an unsafe step/);
    expect(() => assertSafeServerCreate({ ...u, HostConfig: { ...u.HostConfig, Binds: [...u.HostConfig.Binds, "/etc:/e"] } }, allow("updater"))).toThrowError(/refused an unsafe step/);
    expect(() => assertSafeServerCreate({ ...u, HostConfig: { ...u.HostConfig, CapAdd: ["SETUID", "SETGID", "NET_ADMIN"] } }, allow("updater"))).toThrowError(/refused an unsafe step/);
    expect(() => assertSafeServerCreate({ ...u, User: "1000:1000" }, allow("updater"))).toThrowError(/refused an unsafe step/);
  });

  test("BOS-4820: only the next updater may carry Compose labels, and only its own project's, all of them", () => {
    const own = updaterComposeLabels("test");
    const updater = updaterSpec(sw, image, "0.2.0", sha("7"));
    expect(updater.Labels).toMatchObject(own);
    const withLabels = (s: { Labels: Record<string, string> }, labels: Record<string, string>) => ({ ...s, Labels: { ...s.Labels, ...labels } });
    const partial = { ...updater, Labels: { "boss-man.install": "test", "com.docker.compose.project": "test" } };
    expect(() => assertSafeServerCreate(withLabels(colour(), own), allow("colour"))).toThrowError(/refused an unsafe step/);
    expect(() => assertSafeServerCreate(withLabels(migrateSpec(sw, image, "0.2.0"), own), allow("migrate"))).toThrowError(/refused an unsafe step/);
    expect(() => assertSafeServerCreate(withLabels(updater, updaterComposeLabels("other")), allow("updater"))).toThrowError(/refused an unsafe step/);
    expect(() => assertSafeServerCreate(withLabels(updater, { "com.docker.compose.service": "db" }), allow("updater"))).toThrowError(/refused an unsafe step/);
    expect(() => assertSafeServerCreate(withLabels(updater, { "com.docker.compose.depends_on": "db" }), allow("updater"))).toThrowError(/refused an unsafe step/);
    expect(() => assertSafeServerCreate(partial, allow("updater"))).toThrowError(/refused an unsafe step/);
    expect(() => assertSafeServerCreate(updater, { ...allow("updater"), composeProject: null })).toThrowError(/refused an unsafe step/);
  });

  test("BOS-4805: the next updater keeps its read-only disk and has one temporary folder of 16 MB", () => {
    const h = updaterSpec(sw, image, "0.2.0", sha("7")).HostConfig;
    expect(h.ReadonlyRootfs).toBe(true);
    expect(h.Tmpfs).toEqual({ "/tmp": "size=16m,mode=1777" });
  });

  test.each<[string, Record<string, unknown>]>([
    ["a disk it can write to", { ReadonlyRootfs: false }],
    ["a disk nobody said is read-only", { ReadonlyRootfs: undefined }],
    ["a temporary folder with no size limit", { Tmpfs: { "/tmp": "" } }],
    ["a bigger temporary folder", { Tmpfs: { "/tmp": "size=1g,mode=1777" } }],
    ["a temporary folder somewhere else", { Tmpfs: { "/etc": UPDATER_TMPFS["/tmp"] } }],
    ["a second temporary folder", { Tmpfs: { ...UPDATER_TMPFS, "/etc": UPDATER_TMPFS["/tmp"] } }],
    ["no temporary folder where the field is there", { Tmpfs: null }],
  ])("BOS-4805: the next updater refuses %s", (_n, over) => {
    const u = updaterSpec(sw, image, "0.2.0", sha("7"));
    expect(() => assertSafeServerCreate({ ...u, HostConfig: { ...u.HostConfig, ...over } }, allow("updater"))).toThrowError(/refused an unsafe step/);
  });

  test("a network that is not the install's is refused before anything is sent", async () => {
    const { calls, transport } = fakeTransport(() => ({ json: ours }));
    const docker = dockerClient(transport, { ...opts, networks: [cfg.network, "test_front"] });
    const e = await refuse(docker.connect("bridge", "abc", []));
    expect(e.code).toBe("docker_refused");
    expect(e.message).toBe("Boss Man refused an unsafe step and changed nothing. Tell support.");
    expect((await refuse(docker.disconnect("host", "abc"))).code).toBe("docker_refused");
    expect(calls).toEqual([]);
  });

  test("the colour's label check applies to stop, signal, rename and exec too", async () => {
    const { calls, transport } = fakeTransport(() => ({ json: theirs }));
    const docker = dockerClient(transport, opts);
    for (const fn of [() => docker.stop("zzz", 5), () => docker.signal("zzz", "SIGUSR1"), () => docker.rename("zzz", "n"), () => docker.exec("zzz", ["true"], "0"), () => docker.setRestartNever("zzz"), () => docker.setRestartUnlessStopped("zzz")]) {
      expect((await refuse(fn())).code).toBe("docker_refused");
    }
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });
});

describe("BOS-2925: the tag call is pinned to this release's image names and the tag `current`", () => {
  const allowed = (path: string) => ALLOWED_CALLS.some((a) => a.method === "POST" && a.pattern.test(path));
  const ref = encodeURIComponent(`ghcr.io/example/boss-man-runner@sha256:${"a".repeat(64)}`);
  const repo = (name: string) => encodeURIComponent(`ghcr.io/example/${name}`);
  test("one of the five names with tag=current is allowed", () => {
    for (const n of ["server", "launcher", "netguard", "runner", "updater"]) expect(allowed(`/images/${ref}/tag?repo=${repo(`boss-man-${n}`)}&tag=current`), n).toBe(true);
  });
  test("any other name, any other tag, or extra parameters are refused", () => {
    expect(allowed(`/images/${ref}/tag?repo=${repo("postgres")}&tag=current`)).toBe(false);
    expect(allowed(`/images/${ref}/tag?repo=${repo("boss-man-runner")}&tag=latest`)).toBe(false);
    expect(allowed(`/images/${ref}/tag?repo=${repo("boss-man-runner")}&tag=current&force=1`)).toBe(false);
    expect(allowed(`/images/${ref}/tag?repo=${repo("boss-man-other")}&tag=current`)).toBe(false);
  });
});

describe("BOS-4655: socketTransport timeouts (idle default vs per-call total limit)", () => {
  test("a slow image pull that keeps sending progress past the default timeout finishes cleanly", async () => {
    const dir = tmpDir("socket-slow-pull");
    const sock = path.join(dir, "docker.sock");
    let chunksSent = 0;
    const srv = http.createServer((req, res) => {
      if (req.method === "POST" && req.url?.startsWith("/images/create?fromImage=")) {
        res.writeHead(200, { "content-type": "application/json" });
        const timer = setInterval(() => {
          chunksSent++;
          res.write(`${JSON.stringify({ status: "Downloading", chunk: chunksSent })}\n`);
          if (chunksSent >= 12) {
            clearInterval(timer);
            res.end();
          }
        }, 40);
        res.on("close", () => clearInterval(timer));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((r) => srv.listen(sock, r));
    try {
      // Default idle timeout is 200 ms, while the pull streams for ~480 ms (one progress line every 40 ms).
      const docker = dockerClient(socketTransport(sock, 200), opts);
      await docker.pull(`ghcr.io/example/boss-man-server@${sha("a")}`);
      expect(chunksSent).toBe(12);
    } finally {
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  test("a completely silent call still times out at the default idle limit", async () => {
    const dir = tmpDir("socket-idle");
    const sock = path.join(dir, "docker.sock");
    const srv = http.createServer((_req, _res) => {
      // Never responds.
    });
    await new Promise<void>((r) => srv.listen(sock, r));
    try {
      const transport = socketTransport(sock, 120);
      await expect(transport("GET", "/info", undefined)).rejects.toThrow(/Docker did not answer GET \/info/);
    } finally {
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  test("a trickling /stats call with a per-call timeoutMs still ends at its own total limit", async () => {
    const dir = tmpDir("socket-trickle-stats");
    const sock = path.join(dir, "docker.sock");
    let resolveClosed: () => void = () => undefined;
    const closed = new Promise<void>((r) => (resolveClosed = r));
    const srv = http.createServer((req, res) => {
      if (req.url === "/containers/abc/json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(ours));
        return;
      }
      if (req.url === "/containers/abc/stats?stream=false&one-shot=true") {
        res.writeHead(200, { "content-type": "application/json" });
        const timer = setInterval(() => {
          res.write(" ");
        }, 25);
        req.on("close", () => {
          clearInterval(timer);
          resolveClosed();
        });
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((r) => srv.listen(sock, r));
    try {
      const docker = dockerClient(socketTransport(sock, 60_000), opts);
      await expect(docker.stats("abc", { timeoutMs: 120 })).rejects.toThrow(/Docker did not answer GET \/containers\/abc\/stats/);
      await closed;
    } finally {
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
