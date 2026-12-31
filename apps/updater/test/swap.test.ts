// Design tests 5 to 9 (941b): the swap's order, the colour spec, a failure at each step leaving the live colour untouched, the soak's
// switch-back, and a restart at each saved state. All against FakeDaemon, a stateful fake of the Docker API, with a virtual clock.
import { afterEach, describe, expect, test } from "vitest";
import { ALLOWED_CALLS } from "../src/docker.js";
import { currentVersion, recover, runMove } from "../src/move.js";
import { colourNetworks, colourSpec, LAYOUT, migrateSpec, type SwapReady } from "../src/spec.js";
import { stateStore, type State } from "../src/state.js";
import { FakeDaemon, HELPER_CFG, LABEL, NEW_COMMIT, OLD_COMMIT, signalOf, swapConfig } from "./fake-daemon.js";
import { closeAll, D_SERVER, ins, rel, setup } from "./swap-helpers.js";

afterEach(closeAll);

/** The calls that change something, without the reads, so an order can be compared. */
const writes = (d: FakeDaemon) => d.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${decodeURIComponent(c.path)}`);

describe("test 5: the swap's order, and nothing outside the allow-list", () => {
  test("a move from blue to green makes exactly these changes, in this order", async () => {
    const s = await setup();
    await runMove(s.deps, ins());
    expect(s.state.get().stage).toBe("done");
    expect(s.state.get().error).toBeNull();
    const w = writes(s.daemon);
    const from = w.findIndex((x) => x.endsWith("/exec"));
    expect(w.slice(from).map((x) => x.replace(/\/exec\/[0-9a-f]{64}/, "/exec/ID").replace(/\/containers\/id\d+0+/, "/containers/MIGRATE"))).toEqual([
      "POST /containers/test-db/exec",
      "POST /exec/ID/start",
      "POST /containers/create?name=test-updater-migrate",
      "POST /containers/MIGRATE/start",
      "DELETE /containers/MIGRATE?force=1&v=1",
      "POST /containers/create?name=server-green",
      "POST /networks/test_launcher/connect",
      "POST /networks/test_updater/connect",
      "POST /networks/test_front/connect",
      "POST /containers/server-green/start",
      "POST /containers/server-blue/exec",
      "POST /exec/ID/start",
      "POST /containers/server-green/exec",
      "POST /exec/ID/start",
      "POST /networks/test_front/disconnect",
      "POST /networks/test_front/connect",
      "POST /networks/test_front/disconnect",
      "POST /networks/test_front/connect",
      "POST /containers/server-blue/stop?t=60",
      // BOS-2925: the last write, after the old colour stopped.
      'POST /images/prune?filters={"dangling":["true"],"until":["72h"]}',
    ]);
    // Before the backup: only the pulls and the pack installer, nothing on a colour.
    expect(w.slice(0, from).some((x) => x.includes("server-") || x.includes("/networks/") || x.includes("kill"))).toBe(false);
    expect(w.slice(0, from).filter((x) => x.startsWith("POST /images/create"))).toHaveLength(5);
    expect(w.slice(0, from).filter((x) => /^POST \/images\/.+\/tag\?repo=.*boss-man-[a-z]+&tag=current$/.test(x))).toHaveLength(5);
  });

  test("every call that reached Docker is on the allow-list", async () => {
    const s = await setup();
    await runMove(s.deps, ins());
    for (const c of s.daemon.calls) expect(ALLOWED_CALLS.some((a) => a.method === c.method && a.pattern.test(c.path)), `${c.method} ${c.path}`).toBe(true);
  });

  test("the result: green leads and holds the alias, blue is stopped as the standby, the install runs 0.2.0", async () => {
    const s = await setup();
    await runMove(s.deps, ins());
    const d = s.daemon;
    expect(d.holder("server-live")?.name).toBe("server-green");
    expect(d.find("server-green")).toMatchObject({ running: true, role: "leader" });
    expect(d.find("server-blue")).toMatchObject({ running: false });
    expect(d.find("server-blue")!.networks["test_front"]).toEqual(["server-blue-front"]);
    expect(await currentVersion(s.deps)).toBe("0.2.0");
    expect(s.state.get().report?.text).toMatch(/Updated to 0\.2\.0/);
    expect(s.state.get().report?.text).toContain("The 15-minute watch is over");
    expect(s.state.get().report?.text).not.toMatch(/ready to go back to/i);
    expect(s.state.get().backup).toMatch(/^bossman-\d{8}-\d{6}\.sql\.gz$/);
  });

  test("the backup command keeps three files and is fixed text, run as root in the database container", async () => {
    const s = await setup();
    await runMove(s.deps, ins());
    const c = s.daemon.calls.find((x) => x.path === "/containers/test-db/exec")!.body as { User: string; Cmd: string[] };
    expect(c.User).toBe("0");
    expect(c.Cmd.slice(0, 2)).toEqual(["bash", "-c"]);
    expect(c.Cmd[2]).toMatch(/set -eo pipefail/);
    expect(c.Cmd[2]).toMatch(/tail -n \+4/);
    expect(c.Cmd[2]).toMatch(/gzip -t/);
  });

  test("the next move removes the colour before the standby, with its image, so there are never three", async () => {
    const s = await setup();
    await runMove(s.deps, ins());
    expect(s.daemon.names().sort()).toEqual(["server-blue", "server-green"]);
    // A second release, to blue again: the stopped standby (blue) is removed and made anew.
    const second = await setup({ version: "0.3.0" });
    second.daemon.containers = s.daemon.containers;
    await runMove(second.deps, { version: "0.3.0", serverDigest: D_SERVER });
    expect(second.state.get().stage).toBe("done");
    expect(second.daemon.names().sort()).toEqual(["server-blue", "server-green"]);
    expect(second.daemon.find("server-blue")!.labels["com.bossman.release"]).toBe("0.3.0");
    expect(second.daemon.calls.some((c) => c.method === "DELETE" && c.path.startsWith("/images/"))).toBe(true);
  });
});

describe("BOS-2925: old untagged images are pruned after a finished swap", () => {
  const pruneCalls = (d: FakeDaemon) => d.calls.filter((c) => c.path.startsWith("/images/prune"));

  test("removes an old unused image, keeps the images the live and standby colours use, and the swap is done", async () => {
    const s = await setup();
    const liveImage = s.daemon.find("server-blue")!.image;
    s.daemon.danglingImages.add("old-unused");
    s.daemon.danglingImages.add(liveImage); // the standby (old) colour still uses this one: Docker keeps it
    await runMove(s.deps, ins());
    expect(s.state.get().stage).toBe("done");
    expect(pruneCalls(s.daemon)).toHaveLength(1);
    expect(s.daemon.pruned).toEqual(["old-unused"]);
    expect(s.daemon.danglingImages.has(liveImage)).toBe(true);
    // The prune never names an image and never asks for tagged ones too.
    expect(decodeURIComponent(pruneCalls(s.daemon)[0]!.path)).not.toContain('"dangling":["false"]');
  });

  test("a failing prune is ignored: the swap still ends done", async () => {
    const s = await setup();
    s.daemon.pruneStatus = 500;
    await runMove(s.deps, ins());
    expect(pruneCalls(s.daemon)).toHaveLength(1);
    expect(s.state.get().stage).toBe("done");
    expect(s.state.get().error).toBeNull();
    expect(s.state.get().currentVersion).toBe("0.2.0");
  });

  test("the new release's five images are tagged before anything else changes, so a release built long ago keeps them", async () => {
    const s = await setup({ cfg: HELPER_CFG });
    s.daemon.addLauncher("0.0.9");
    await runMove(s.deps, ins());
    expect(s.state.get().stage).toBe("done");
    const pulled = [...s.daemon.images].filter((i) => i.includes("/boss-man-") && i.includes("@sha256:"));
    // Every pulled image was untagged and "old" at pull time (the fake's worst case); the tag took it out of the prune's reach.
    expect(s.daemon.tagged.sort()).toEqual(pulled.filter((i) => s.daemon.tagged.includes(i)).sort());
    expect(s.daemon.tagged).toHaveLength(5);
    expect(s.daemon.pruned).toEqual([]);
    for (const i of s.daemon.tagged) expect(s.daemon.images.has(i), i).toBe(true);
    // The launcher and the updater could be made from them afterwards.
    expect(s.daemon.find("launcher")!.running).toBe(true);
  });

  test("the prune is the very last write, after the helpers moved and the updater was handled", async () => {
    const s = await setup({ cfg: HELPER_CFG });
    s.daemon.addLauncher("0.0.9");
    await runMove(s.deps, ins());
    const w = writes(s.daemon);
    const prune = w.findIndex((x) => x.startsWith("POST /images/prune"));
    expect(prune).toBe(w.length - 1);
    expect(prune).toBeGreaterThan(w.findIndex((x) => x.includes("create?name=launcher-next")));
  });

  test("a runner image no container uses right now is kept: it is tagged, not just unused", async () => {
    const s = await setup({ cfg: HELPER_CFG });
    s.daemon.addLauncher("0.0.9");
    await runMove(s.deps, ins());
    const runner = [...s.daemon.images].find((i) => i.includes("/boss-man-runner@"))!;
    expect([...s.daemon.containers.values()].some((c) => c.image === runner)).toBe(false);
    s.daemon.danglingImages.add("older-untagged");
    await s.docker.pruneImages(72);
    expect(s.daemon.images.has(runner)).toBe(true);
    expect(s.daemon.pruned).toEqual(["older-untagged"]);
  });

  test("when marking an image to keep fails, the move stops before anything live changes and prunes nothing", async () => {
    const s = await setup();
    s.daemon.tagStatus = 500;
    await runMove(s.deps, ins());
    expect(s.state.get().stage).not.toBe("done");
    expect(s.daemon.calls.some((c) => c.path.startsWith("/images/prune") || c.path.includes("/exec") || c.path.includes("create?name=server-"))).toBe(false);
    expect(s.daemon.find("server-blue")).toMatchObject({ running: true });
  });

  test("a move that ends before the swap finished prunes nothing", async () => {
    const s = await setup();
    s.daemon.newBootsHealthy = false;
    await runMove(s.deps, ins());
    expect(s.state.get().stage).not.toBe("done");
    expect(pruneCalls(s.daemon)).toHaveLength(0);
  });
});

describe("test 6: the colour spec", () => {
  const cfg = swapConfig() as SwapReady;
  const image = `ghcr.io/leonfinn/boss-man-server@${D_SERVER}`;
  const both = () => ({
    blue: colourSpec(cfg, { colour: "blue", image, version: "0.2.0", digest: D_SERVER, role: "standby" }),
    green: colourSpec(cfg, { colour: "green", image, version: "0.2.0", digest: D_SERVER, role: "standby" }),
    networks: { blue: colourNetworks(cfg, "blue", false), green: colourNetworks(cfg, "green", false), liveGreen: colourNetworks(cfg, "green", true) },
    migrate: migrateSpec(cfg, image, "0.2.0"),
  });

  test("both colours match the golden file", async () => {
    await expect(JSON.stringify(both(), null, 2) + "\n").toMatchFileSnapshot("./fixtures/colour-spec.golden.json");
  });

  test("the whole override list, and nothing copied from an inspect result or from compose", () => {
    const { blue, green } = both();
    for (const [name, spec] of [["blue", blue], ["green", green]] as const) {
      expect(Object.keys(spec).sort()).toEqual(["Env", "HostConfig", "Hostname", "Image", "Labels", "StopTimeout"]);
      // Left to the image: nothing here may set them.
      for (const k of ["Cmd", "Entrypoint", "WorkingDir", "User", "Healthcheck", "ExposedPorts", "NetworkingConfig"]) expect(spec).not.toHaveProperty(k);
      expect(spec.Hostname).toBe(`server-${name}`);
      expect(spec.Env).toContain(`BOSSMAN_COLOUR=${name}`);
      expect(spec.Env).toContain("BOSSMAN_ROLE=standby");
      expect(Object.keys(spec.Labels).sort()).toEqual(["boss-man.install", "com.bossman.colour", "com.bossman.digest", "com.bossman.managed", "com.bossman.release"]);
      expect(Object.keys(spec.Labels).some((k) => k.startsWith("com.docker.compose"))).toBe(false);
    }
    // The only values that differ between the colours are the override list's.
    const strip = (s: typeof blue) => JSON.stringify({ ...s, Hostname: "", Env: s.Env.filter((e) => !e.startsWith("BOSSMAN_COLOUR=")), Labels: { ...s.Labels, "com.bossman.colour": "" } });
    expect(strip(blue)).toBe(strip(green as unknown as typeof blue));
  });

  // BOS-2713: the server's link to the updater: its key folder read-only, its private network, and where to call it.
  test("the colour can reach the updater: key folder read-only, the updater's network, its address and key file", () => {
    const { blue } = both();
    expect(blue.HostConfig.Mounts).toContainEqual({ Type: "volume", Source: "test_updater-key", Target: "/run/updater", ReadOnly: true });
    // Only the key folder: never the updater's state folder.
    expect(blue.HostConfig.Mounts.some((m) => m.Source === "test_updater-state")).toBe(false);
    expect(blue.Env).toContain("BOSSMAN_UPDATER_URL=http://updater:3106");
    expect(blue.Env).toContain("BOSSMAN_UPDATER_KEY_FILE=/run/updater/key");
    expect(both().networks.blue.map((n) => n.network)).toContain("test_updater");
    // An install that defines no key folder gives the colour no link, and no network to it.
    const bare = { ...cfg, swap: { ...cfg.swap, selfMounts: cfg.swap.selfMounts.filter((m) => m.target !== "/run/updater") } } as SwapReady;
    const spec = colourSpec(bare, { colour: "blue", image, version: "0.2.0", digest: D_SERVER, role: "standby" });
    expect(spec.Env.some((e) => e.startsWith("BOSSMAN_UPDATER_"))).toBe(false);
    expect(colourNetworks(bare, "blue", false).map((n) => n.network)).not.toContain("test_updater");
  });

  // BOS-4103: the compose file hands the updater 3 GiB (UPDATER_SERVER_MEMORY). Each colour gets that as its limit and as its
  // memory-plus-swap figure, so it can't swap on top; with no limit (0) Docker's default swap is left alone.
  test("a server colour with a memory limit gets the same figure for swap; with none, no swap setting", () => {
    const limited = { ...cfg, swap: { ...cfg.swap, serverMemory: 3 * 1024 ** 3 } } as SwapReady;
    const spec = colourSpec(limited, { colour: "blue", image, version: "0.2.0", digest: D_SERVER, role: "standby" });
    expect(spec.HostConfig.Memory).toBe(3 * 1024 ** 3);
    expect(spec.HostConfig.MemorySwap).toBe(3 * 1024 ** 3);
    const none = colourSpec({ ...cfg, swap: { ...cfg.swap, serverMemory: 0 } } as SwapReady, { colour: "blue", image, version: "0.2.0", digest: D_SERVER, role: "standby" });
    expect(none.HostConfig.Memory).toBe(0);
    expect(none.HostConfig).not.toHaveProperty("MemorySwap");
  });

  test("the new colour is created with only its own alias; `server-live` is added at the flip", () => {
    const n = both().networks;
    expect(n.green.find((x) => x.network === "test_front")!.aliases).toEqual(["server-green-front"]);
    expect(n.liveGreen.find((x) => x.network === "test_front")!.aliases).toEqual(["server-green-front", "server-live"]);
    expect(both().green.HostConfig).not.toHaveProperty("Binds");
  });
});

describe("test 7: a failure at each step leaves the live colour untouched, and the owner is told", () => {
  const liveUntouched = (s: Awaited<ReturnType<typeof setup>>) => {
    const blue = s.daemon.find("server-blue")!;
    expect(blue).toMatchObject({ running: true, role: "leader" });
    expect(s.daemon.holder("server-live")?.name).toBe("server-blue");
    expect(s.daemon.calls.some((c) => c.path.startsWith("/containers/server-blue/stop"))).toBe(false);
    expect(s.daemon.calls.some((c) => c.method === "DELETE" && c.path.startsWith("/containers/server-blue"))).toBe(false);
  };
  const told = (s: Awaited<ReturnType<typeof setup>>, code: string, re: RegExp) => {
    expect(s.state.get().stage).toBe("failed");
    expect(s.state.get().error?.code).toBe(code);
    expect(s.state.get().report).toMatchObject({ level: "problem", acknowledged: false });
    expect(s.state.get().report?.text).toMatch(re);
  };

  test("the backup fails: nothing after it runs", async () => {
    const s = await setup();
    s.daemon.execExit = 1;
    await runMove(s.deps, ins());
    told(s, "backup_failed", /Check the disk has free space, then try again/);
    liveUntouched(s);
    expect(s.daemon.names()).toEqual(["server-blue"]);
    expect(s.daemon.calls.some((c) => c.path.includes("migrate"))).toBe(false);
  });

  test("the migration fails: no colour is created", async () => {
    const s = await setup();
    s.daemon.migrateExit = 1;
    await runMove(s.deps, ins());
    told(s, "migrate_failed", /database update failed/);
    liveUntouched(s);
    expect(s.daemon.names()).toEqual(["server-blue"]);
  });

  test("the new colour never becomes healthy: it is removed, nothing is flipped or signalled", async () => {
    const s = await setup();
    s.daemon.newBootsHealthy = false;
    await runMove(s.deps, ins());
    told(s, "colour_unhealthy", /did not become healthy/);
    liveUntouched(s);
    expect(s.daemon.names()).toEqual(["server-blue"]);
    expect(s.daemon.signals).toEqual([]);
  });

  test("the live colour will not step down: it leads again and the new colour is removed", async () => {
    const s = await setup();
    s.daemon.failCall = (c) => (signalOf(c) === "server-blue SIGUSR1" ? { status: 500, body: Buffer.from('{"message":"boom"}') } : undefined);
    await runMove(s.deps, ins());
    told(s, "handover_failed", /old version carries on/);
    liveUntouched(s);
    expect(s.daemon.names()).toEqual(["server-blue"]);
  });

  test("the new colour never takes over: the old one is promoted again", async () => {
    const s = await setup();
    s.daemon.failCall = (c) => (signalOf(c) === "server-green SIGUSR2" ? { status: 500, body: Buffer.from('{"message":"boom"}') } : undefined);
    await runMove(s.deps, ins());
    told(s, "handover_failed", /could not be told to start serving/);
    liveUntouched(s);
    expect(s.daemon.signals).toContain("server-blue SIGUSR2");
  });

  test("going back also fails after the switch: the message names the command and the container, and the guide by title", async () => {
    const s = await setup();
    // The new colour answers as leader once, so the flip goes ahead; then the live alias never answers again and the old
    // colour (server-blue) can't be promoted, so switchBack() returns false.
    const green = s.daemon.find("server-green");
    void green;
    let flipped = false;
    const probe = s.daemon.probe;
    s.deps.probe = async (host) => {
      if (host === "server-live" && s.daemon.holder("server-live")?.name === "server-green") flipped = true;
      if (flipped && host === "server-live") return null;
      return probe(host);
    };
    s.daemon.failCall = (c) => (signalOf(c) === "server-blue SIGUSR2" ? { status: 500, body: Buffer.from('{"message":"boom"}') } : undefined);
    await runMove(s.deps, ins());
    const st = s.state.get();
    expect(st.stage).toBe("rolled-back");
    const text = st.report?.text ?? "";
    expect(text).toMatch(/docker start server-blue/);
    expect(text).toMatch(/29 — Tune and troubleshoot/);
    expect(text).toMatch(/Settings → Updates/);
    expect(text).not.toMatch(/update notes|by hand|standby|step down/);
  });

  test("the pack is not ready: nothing on a colour or the network is touched (test 4's order)", async () => {
    const s = await setup({ release: rel({ packHash: "f".repeat(24) }) });
    await runMove(s.deps, ins());
    expect(s.state.get().stage).toBe("failed");
    liveUntouched(s);
    expect(s.daemon.calls.some((c) => c.path.includes("/networks/") || c.path.includes("/exec"))).toBe(false);
  });

  test("the running version is unhealthy before the move: it is not started", async () => {
    const s = await setup();
    s.daemon.find("server-blue")!.healthy = false;
    await runMove(s.deps, ins());
    told(s, "live_unhealthy", /isn't answering normally/);
    expect(s.daemon.calls.some((c) => c.path.includes("exec"))).toBe(false);
  });

  test("a release that needs a newer layout is refused in plain words and nothing is changed", async () => {
    const s = await setup({ release: rel({ installLayout: LAYOUT + 1 }), cfg: {} });
    await runMove(s.deps, ins());
    told(s, "layout_newer", /install-file change/);
    liveUntouched(s);
    expect(s.daemon.calls.some((c) => c.path.includes("exec"))).toBe(false);
  });
});

describe("test 8: a failing soak switches back by itself", () => {
  test("the live colour fails for 60 s: the alias goes back and the old colour leads", async () => {
    const s = await setup();
    // After the flip the new colour starts failing at 5 minutes into the soak.
    let flippedAt = -1;
    const probe = s.daemon.probe;
    s.deps.probe = async (host) => {
      if (flippedAt < 0 && s.daemon.holder("server-live")?.name === "server-green" && host === "server-live") flippedAt = s.daemon.time;
      if (flippedAt >= 0 && s.daemon.time - flippedAt > 300_000 && host === "server-live" && s.daemon.holder("server-live")?.name === "server-green") return null;
      return probe(host);
    };
    await runMove(s.deps, ins());
    expect(s.state.get().stage).toBe("rolled-back");
    expect(s.state.get().report).toMatchObject({ level: "problem" });
    expect(s.state.get().report?.text).toMatch(/went back to the previous version by itself/);
    expect(s.daemon.holder("server-live")?.name).toBe("server-blue");
    expect(s.daemon.find("server-blue")).toMatchObject({ running: true, role: "leader" });
    expect(s.daemon.find("server-green")).toMatchObject({ running: false });
    // It waited out 60 s, not the first failed check.
    expect(s.daemon.time - flippedAt).toBeGreaterThanOrEqual(360_000);
  });

  test("one failed check that recovers inside 60 s does not switch back", async () => {
    const s = await setup();
    let n = 0;
    const probe = s.daemon.probe;
    s.deps.probe = async (host) => (host === "server-live" && s.daemon.holder("server-live")?.name === "server-green" && ++n === 40 ? null : probe(host));
    await runMove(s.deps, ins());
    expect(s.state.get().stage).toBe("done");
    expect(s.daemon.holder("server-live")?.name).toBe("server-green");
  });

  test("the soak lasts 900 s before the old colour is stopped", async () => {
    const s = await setup();
    await runMove(s.deps, ins());
    expect(s.daemon.time).toBeGreaterThanOrEqual(900_000);
    const stopAt = s.daemon.calls.findIndex((c) => c.path.startsWith("/containers/server-blue/stop"));
    expect(stopAt).toBeGreaterThan(0);
  });
});

describe("test 9: a restart in the middle of a move resumes or cleans up", () => {
  const put = (s: Awaited<ReturnType<typeof setup>>, change: Partial<State>) => {
    s.state.update({ version: "0.2.0", serverDigest: D_SERVER, live: "blue", idle: "green", commit: NEW_COMMIT, ...change });
  };
  /** A new colour that exists, running, as it would after "starting-colour". */
  const withGreen = (s: Awaited<ReturnType<typeof setup>>, role: "standby" | "leader" = "standby", front = ["server-green-front"]) => {
    const g = s.daemon.addLive("green", "0.2.0", { live: false, digestChar: "7" });
    g.commit = NEW_COMMIT;
    g.role = role;
    g.networks["test_front"] = front;
    return g;
  };

  test.each(["backing-up", "migrating"] as const)("%s: the stopped standby is kept (it is the rollback target), only the migrate one-shot is removed, the move is failed", async (stage) => {
    const s = await setup();
    const g = s.daemon.addLive("green", "0.1.9", { live: false, digestChar: "6" });
    g.running = false;
    s.daemon.addPlain("test-updater-migrate");
    put(s, { stage });
    await recover(s.deps);
    expect(s.daemon.names().sort()).toEqual(["server-blue", "server-green"]);
    expect(s.daemon.find("server-green")).toMatchObject({ running: false });
    expect(s.daemon.find("server-blue")).toMatchObject({ running: true });
    expect(s.state.get()).toMatchObject({ stage: "failed", error: { code: "interrupted" } });
  });

  test.each(["starting-colour", "handing-over"] as const)("%s: the new colour and the migrate one-shot are removed, the live colour leads, the move is failed", async (stage) => {
    const s = await setup();
    withGreen(s);
    s.daemon.addPlain("test-updater-migrate");
    s.daemon.find("server-blue")!.role = "standby"; // died after the demote
    put(s, { stage });
    await recover(s.deps);
    expect(s.daemon.names().sort()).toEqual(["server-blue"]);
    expect(s.daemon.find("server-blue")).toMatchObject({ running: true });
    expect(s.daemon.signals).toContain("server-blue SIGUSR2");
    expect(s.state.get()).toMatchObject({ stage: "failed", error: { code: "interrupted" } });
    expect(s.state.get().report?.text).toMatch(/keeps serving/);
  });

  test("flipping, new colour answers as the leader: the flip is finished and the soak carried on to done", async () => {
    const s = await setup();
    const g = withGreen(s, "leader", ["server-green-front", "server-live"]);
    s.daemon.find("server-blue")!.role = "standby";
    put(s, { stage: "flipping" });
    const resumed = await recover(s.deps);
    await resumed;
    expect(s.state.get().stage).toBe("done");
    expect(s.daemon.holder("server-live")?.name).toBe("server-green");
    expect(g.running).toBe(true);
    expect(s.daemon.find("server-blue")).toMatchObject({ running: false });
  });

  test("flipping, new colour not answering: switched back, rolled-back", async () => {
    const s = await setup();
    const g = withGreen(s, "standby", ["server-green-front"]);
    g.healthy = false;
    s.daemon.find("server-blue")!.role = "standby";
    put(s, { stage: "flipping" });
    await recover(s.deps);
    expect(s.state.get().stage).toBe("rolled-back");
    expect(s.daemon.holder("server-live")?.name).toBe("server-blue");
    expect(s.daemon.find("server-blue")).toMatchObject({ running: true, role: "leader" });
  });

  test("soaking: resumed from the saved deadline, the old colour is stopped at its end", async () => {
    const s = await setup();
    withGreen(s, "leader", ["server-green-front", "server-live"]);
    s.daemon.find("server-blue")!.networks["test_front"] = ["server-blue-front"];
    s.daemon.find("server-blue")!.role = "standby";
    s.daemon.time = 1_000_000;
    put(s, { stage: "soaking", soakUntil: new Date(1_000_000 + 120_000).toISOString() });
    await (await recover(s.deps));
    expect(s.state.get().stage).toBe("done");
    // test-lines-ok: fake daemon clock (no wall time); it checks the soak ends at its saved deadline, not a full 900 s soak
    expect(s.daemon.time).toBeLessThan(1_000_000 + 400_000);
    expect(s.daemon.find("server-blue")).toMatchObject({ running: false });
  });

  /** A machine restart during the trial: the older copy came back first and took charge, the served one is waiting (BOS-4810). */
  const rebootedInTrial = async () => {
    const s = await setup();
    const g = withGreen(s, "standby", ["server-green-front", "server-live"]);
    const blue = s.daemon.find("server-blue")!;
    blue.networks["test_front"] = ["server-blue-front"];
    blue.role = "leader";
    s.daemon.time = 1_000_000;
    put(s, { stage: "soaking", soakUntil: new Date(1_000_000 + 120_000).toISOString() });
    return { s, blue, g };
  };
  const inCharge = (s: Awaited<ReturnType<typeof setup>>) => ["server-blue", "server-green"].filter((n) => s.daemon.find(n)!.running && s.daemon.find(n)!.role === "leader");

  test("soaking, after a machine restart with the old copy in charge: the served copy takes charge and the trial carries on", async () => {
    const { s } = await rebootedInTrial();
    await (await recover(s.deps));
    expect(s.state.get().stage).toBe("done");
    expect(s.daemon.signals.slice(0, 2)).toEqual(["server-blue SIGUSR1", "server-green SIGUSR2"]); // stand down first
    expect(inCharge(s)).toEqual(["server-green"]);
  });

  test("soaking, after a machine restart where the served copy boots slowly: it is waited for and the trial carries on", async () => {
    const { s } = await rebootedInTrial();
    const answersFrom = s.daemon.time + (s.deps.cfg.swap!.handoverSeconds + 10) * 1000;
    const { probe } = s.deps;
    s.deps.probe = async (host) => (host === "server-green-front" && s.daemon.time < answersFrom ? null : probe(host));
    await (await recover(s.deps));
    expect(s.state.get().stage).toBe("done");
    expect(inCharge(s)).toEqual(["server-green"]);
  });

  test("soaking, after a machine restart that leaves the new version unable to answer: gone back, one copy in charge, and the owner is told", async () => {
    const { s, g } = await rebootedInTrial();
    g.healthy = false;
    await (await recover(s.deps));
    expect(s.state.get()).toMatchObject({ stage: "rolled-back", report: { level: "problem" } });
    expect(s.state.get().report?.text).toMatch(/previous version/);
    expect(inCharge(s)).toEqual(["server-blue"]);
    expect(s.daemon.holder("server-live")?.name).toBe("server-blue");
  });

  test("soaking, after a machine restart where the served copy already leads: carries on with zero signals", async () => {
    const s = await setup();
    withGreen(s, "leader", ["server-green-front", "server-live"]);
    s.daemon.find("server-blue")!.networks["test_front"] = ["server-blue-front"];
    s.daemon.find("server-blue")!.role = "standby";
    s.daemon.time = 1_000_000;
    put(s, { stage: "soaking", soakUntil: new Date(1_000_000 + 120_000).toISOString() });
    await (await recover(s.deps));
    expect(s.state.get().stage).toBe("done");
    expect(s.daemon.signals).toEqual([]);
    expect(inCharge(s)).toEqual(["server-green"]);
  });

  test("soaking, after a machine restart past the trial deadline with an unhealthy new copy: rolls back, never demotes the healthy old copy", async () => {
    const { s, g } = await rebootedInTrial();
    put(s, { stage: "soaking", soakUntil: new Date(s.daemon.time - 60_000).toISOString() });
    g.healthy = false;
    await (await recover(s.deps));
    expect(s.state.get()).toMatchObject({ stage: "rolled-back", report: { level: "problem" } });
    expect(s.state.get().report?.text).toMatch(/previous version/);
    expect(inCharge(s)).toEqual(["server-blue"]);
    expect(s.daemon.holder("server-live")?.name).toBe("server-blue");
    expect(s.daemon.find("server-green")!.running).toBe(false);
    expect(s.daemon.signals).not.toContain("server-blue SIGUSR1");
  });

  test("soaking, after a machine restart past the trial deadline with the new copy not answering: rolls back to blue", async () => {
    const { s } = await rebootedInTrial();
    put(s, { stage: "soaking", soakUntil: new Date(s.daemon.time - 60_000).toISOString() });
    const { probe } = s.deps;
    s.deps.probe = async (host) => (host === "server-green-front" ? null : probe(host));
    await (await recover(s.deps));
    expect(s.state.get()).toMatchObject({ stage: "rolled-back", report: { level: "problem" } });
    expect(s.state.get().report?.text).toMatch(/previous version/);
    expect(inCharge(s)).toEqual(["server-blue"]);
    expect(s.daemon.holder("server-live")?.name).toBe("server-blue");
    expect(s.daemon.find("server-green")!.running).toBe(false);
    expect(s.daemon.signals).not.toContain("server-blue SIGUSR1");
  });

  test("soaking, after a machine restart past the trial deadline with the new copy stopped: starts it and finishes if healthy, rolls back if it stays down", async () => {
    // Healthy once started
    const ok = await rebootedInTrial();
    put(ok.s, { stage: "soaking", soakUntil: new Date(ok.s.daemon.time - 60_000).toISOString() });
    ok.g.running = false;
    await (await recover(ok.s.deps));
    expect(ok.s.state.get().stage).toBe("done");
    expect(inCharge(ok.s)).toEqual(["server-green"]);
    expect(ok.s.daemon.find("server-blue")!.running).toBe(false);

    // Fails to answer even after start -> rolls back to blue
    const bad = await rebootedInTrial();
    put(bad.s, { stage: "soaking", soakUntil: new Date(bad.s.daemon.time - 60_000).toISOString() });
    bad.g.running = false;
    bad.g.healthy = false;
    await (await recover(bad.s.deps));
    expect(bad.s.state.get()).toMatchObject({ stage: "rolled-back", report: { level: "problem" } });
    expect(inCharge(bad.s)).toEqual(["server-blue"]);
    expect(bad.s.daemon.holder("server-live")?.name).toBe("server-blue");
    expect(bad.s.daemon.find("server-green")!.running).toBe(false);
  });

  test("soaking, after a machine restart past the deadline where the new copy boots slowly then turns unhealthy: full judgement window still catches it and rolls back", async () => {
    const { s, g } = await rebootedInTrial();
    put(s, { stage: "soaking", soakUntil: new Date(s.daemon.time - 60_000).toISOString() });
    const answersFrom = s.daemon.time + 90_000;
    const { probe } = s.deps;
    s.deps.probe = async (host) => {
      if (host === "server-green-front" && s.daemon.time < answersFrom) return null;
      if (host === "server-live" && s.daemon.time >= answersFrom) return { ok: false, role: g.role, commit: g.commit };
      return probe(host);
    };
    await (await recover(s.deps));
    expect(s.state.get()).toMatchObject({ stage: "rolled-back", report: { level: "problem" } });
    expect(inCharge(s)).toEqual(["server-blue"]);
    expect(s.daemon.holder("server-live")?.name).toBe("server-blue");
    expect(s.daemon.find("server-green")!.running).toBe(false);
  });

  test("soaking, restarted during an automatic switch-back (between flip and finish, or before flip): finishes going back, never re-promotes the rejected copy", async () => {
    // Restarted between flipAlias back to blue + stopping green and state.finish("rolled-back")
    const afterFlip = await setup();
    const g1 = withGreen(afterFlip, "standby", ["server-green-front"]);
    g1.running = false;
    const blue1 = afterFlip.daemon.find("server-blue")!;
    blue1.networks["test_front"] = ["server-blue-front", "server-live"];
    blue1.role = "leader";
    afterFlip.daemon.time = 1_000_000;
    put(afterFlip, { stage: "soaking", switchingBack: true, soakUntil: new Date(1_000_000 + 100_000).toISOString() });
    await (await recover(afterFlip.deps));
    expect(afterFlip.state.get()).toMatchObject({ stage: "rolled-back", switchingBack: false, report: { level: "problem" } });
    expect(afterFlip.state.get().report?.text).toMatch(/previous version/);
    expect(inCharge(afterFlip)).toEqual(["server-blue"]);
    expect(afterFlip.daemon.holder("server-live")?.name).toBe("server-blue");
    expect(g1.running).toBe(false);
    expect(afterFlip.daemon.signals).not.toContain("server-blue SIGUSR1");
    expect(afterFlip.daemon.signals).not.toContain("server-green SIGUSR2");

    // Restarted right after switchBack persisted switchingBack: true, before flipAlias moved server-live back to blue
    const beforeFlip = await setup();
    const g2 = withGreen(beforeFlip, "standby", ["server-green-front", "server-live"]);
    const blue2 = beforeFlip.daemon.find("server-blue")!;
    blue2.networks["test_front"] = ["server-blue-front"];
    blue2.role = "leader";
    beforeFlip.daemon.time = 1_000_000;
    put(beforeFlip, { stage: "soaking", switchingBack: true, soakUntil: new Date(1_000_000 + 600_000).toISOString() });
    await (await recover(beforeFlip.deps));
    expect(beforeFlip.state.get()).toMatchObject({ stage: "rolled-back", switchingBack: false, report: { level: "problem" } });
    expect(inCharge(beforeFlip)).toEqual(["server-blue"]);
    expect(beforeFlip.daemon.holder("server-live")?.name).toBe("server-blue");
    expect(g2.running).toBe(false);
    expect(beforeFlip.daemon.signals).not.toContain("server-blue SIGUSR1");
    expect(beforeFlip.daemon.signals).not.toContain("server-green SIGUSR2");
  });

  test("stopping-old: the old colour is stopped and the move is done", async () => {
    const s = await setup();
    withGreen(s, "leader", ["server-green-front", "server-live"]);
    s.daemon.find("server-blue")!.networks["test_front"] = ["server-blue-front"];
    put(s, { stage: "stopping-old" });
    await recover(s.deps);
    expect(s.state.get().stage).toBe("done");
    expect(s.daemon.find("server-blue")).toMatchObject({ running: false });
    expect(s.state.get().report?.text).toContain("The 15-minute watch is over");
    expect(s.state.get().report?.text).not.toMatch(/ready to go back to/i);
  });

  test("stopping-old, when the new copy no longer answers: rolls back instead of stopping the old copy and leaving both down", async () => {
    const s = await setup();
    withGreen(s, "standby", ["server-green-front", "server-live"]);
    s.daemon.find("server-blue")!.networks["test_front"] = ["server-blue-front"];
    s.daemon.find("server-blue")!.role = "standby";
    const { probe } = s.deps;
    s.deps.probe = async (host) => (host === "server-green-front" ? null : probe(host));
    put(s, { stage: "stopping-old" });
    await recover(s.deps);
    expect(s.state.get()).toMatchObject({ stage: "rolled-back", report: { level: "problem" } });
    expect(inCharge(s)).toEqual(["server-blue"]);
    expect(s.daemon.holder("server-live")?.name).toBe("server-blue");
    expect(s.daemon.find("server-green")!.running).toBe(false);
  });

  test("the stopped standby is never started by a restart, and the live colour is never removed", async () => {
    const s = await setup();
    s.daemon.find("server-blue")!.networks["test_front"] = ["server-blue-front"];
    s.daemon.find("server-blue")!.running = false;
    s.daemon.find("server-blue")!.role = "standby";
    const g = withGreen(s, "leader", ["server-green-front", "server-live"]);
    void g;
    s.state.update({ stage: "idle" });
    await recover(s.deps);
    expect(s.daemon.calls.some((c) => c.method !== "GET")).toBe(false);
  });

  test("an interrupted pre-swap stage, as in 941a, still removes the pack installer", async () => {
    const s = await setup();
    s.daemon.addPlain("test-updater-pack");
    s.state.update({ stage: "installing-pack" });
    await recover(s.deps);
    expect(s.daemon.names()).toEqual(["server-blue"]);
    expect(s.state.get().error?.code).toBe("interrupted");
  });

  test("the state file survives: reloaded from disk it gives the same stage", async () => {
    const s = await setup();
    put(s, { stage: "soaking", soakUntil: "2030-01-01T00:00:00.000Z" });
    const again = stateStore(s.cfg.stateDir);
    expect(again.load()).toMatchObject({ stage: "soaking", live: "blue", idle: "green", commit: NEW_COMMIT });
    void LABEL;
    void OLD_COMMIT;
  });
});
