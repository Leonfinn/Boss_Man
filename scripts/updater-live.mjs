// BOS-4285: runs the updater's real swap (BOS-1226 tests 15-16), spec export (test 17) and self-update handover (BOS-1225
// criterion 7) against the real Docker daemon, from inside the running updater container so it uses the install's own settings,
// socket, networks, key and state volume. Fed to node on stdin by scripts/updater-live.sh (the image holds only /app/dist):
//   docker exec -i --user "1000:<gid>" -e LIVE_OP=... <updater> node --input-type=module - < scripts/updater-live.mjs
// Prints one JSON line on stdout; never prints keys, tokens or the full environment.
const dist = "file:///app/dist/";
const { loadConfig } = await import(`${dist}config.js`);
const { dockerClient, socketTransport } = await import(`${dist}docker.js`);
const { pullByDigest, tagCurrentImages } = await import(`${dist}pull.js`);
const { newGate, selfUpdate } = await import(`${dist}selfupdate.js`);
const { createServer } = await import(`${dist}server.js`);
const { colourNetworks, colourSpec, updaterSpec } = await import(`${dist}spec.js`);
const { readKey } = await import(`${dist}startup.js`);
const { stateStore } = await import(`${dist}state.js`);
const { colourRefOf, flipAlias, runSwap, waitReady } = await import(`${dist}swap.js`);
const { frontAlias } = await import(`${dist}spec.js`);

const need = (k) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set`);
  return v;
};

const op = need("LIVE_OP");
const cfg = loadConfig();
const sw = cfg.swap;
if (!sw) throw new Error("this updater has no swap settings (UPDATER_FRONT_NETWORK)");

const docker = dockerClient(socketTransport(cfg.dockerSock), {
  installLabel: cfg.installLabel,
  volume: cfg.packVolume,
  network: cfg.network,
  networks: [cfg.network, sw.frontNetwork, sw.launcherNetwork, sw.selfNetwork, ...(sw.egressNetwork ? [sw.egressNetwork] : [])],
  volumes: [...sw.serverMounts, ...sw.selfMounts].map((m) => m.source),
  socketBind: `${sw.socketHostPath}:/var/run/docker.sock`,
  composeProject: sw.composeProject,
  launcherVolumes: sw.helpers ? sw.helpers.launcherMounts.map((m) => m.source) : [],
});

if (op === "spec") {
  const version = need("SPEC_VERSION");
  const serverDigest = need("SPEC_SERVER_DIGEST");
  const updaterDigest = need("SPEC_UPDATER_DIGEST");
  const serverImg = `${cfg.registry}/boss-man-server@${serverDigest}`;
  const updaterImg = `${cfg.registry}/boss-man-updater@${updaterDigest}`;
  const blue = colourSpec(cfg, { colour: "blue", image: serverImg, version, digest: serverDigest, role: "auto" });
  const green = colourSpec(cfg, { colour: "green", image: serverImg, version, digest: serverDigest, role: "standby" });
  const updater = updaterSpec(cfg, updaterImg, version, updaterDigest);
  console.log(
    JSON.stringify({
      blue,
      blueNetworks: colourNetworks(cfg, "blue", true),
      green,
      greenNetworks: colourNetworks(cfg, "green", true),
      updater: { ...updater, Env: undefined },
      cfg: {
        selfName: sw.selfName,
        selfAlias: sw.selfAlias,
        selfNetwork: sw.selfNetwork,
        frontNetwork: sw.frontNetwork,
        launcherNetwork: sw.launcherNetwork,
        egressNetwork: sw.egressNetwork,
        network: cfg.network,
        registry: cfg.registry,
        arch: cfg.arch,
        serverMemoryReserved: sw.serverMemoryReserved,
      },
    }),
  );
  process.exit(0);
}

const state = stateStore(cfg.stateDir);
state.load();

if (op === "swap") {
  const version = need("SWAP_VERSION");
  const serverDigest = need("SWAP_SERVER_DIGEST");
  const commit = need("SWAP_COMMIT");
  await pullByDigest(docker, cfg.registry, "boss-man-server", serverDigest, { arch: cfg.arch, retries: 3, delaysMs: [1000, 2000] });
  await tagCurrentImages(docker, cfg.registry, [{ name: "boss-man-server", digest: serverDigest }]);
  state.begin(version, serverDigest);
  await runSwap({ cfg, docker, state }, { commit }, { version, serverDigest }, false);
  const finalState = state.get();
  console.log(JSON.stringify({ stage: finalState.stage, state: finalState, arch: cfg.arch }));
  process.exit(finalState.stage === "done" ? 0 : 1);
}

// BOS-4808: move leadership and the server-live alias between two already-created colours (optionally keeping
// the old colour running as standby so updater-live.sh can assert zero answers from it during a rollback watch).
if (op === "handover") {
  const to = need("TO_COLOUR");
  const from = need("FROM_COLOUR");
  const stopOld = process.env.STOP_OLD === "1";
  const deps = { cfg, docker, state };
  const toName = await colourRefOf(deps, to);
  const fromName = await colourRefOf(deps, from);
  await docker.start(toName).catch(() => undefined);
  if (!(await waitReady(deps, frontAlias(to), "standby", null, sw.readySeconds))) {
    // It may already be leading if a previous run left it up.
    if (!(await waitReady(deps, frontAlias(to), "leader", null, 5))) {
      throw new Error(`${toName} did not become ready`);
    }
  }
  await docker.signal(fromName, "SIGUSR1");
  if (!(await waitReady(deps, frontAlias(from), "standby", null, sw.handoverSeconds))) {
    throw new Error(`${fromName} did not step down to standby`);
  }
  await docker.signal(toName, "SIGUSR2");
  if (!(await waitReady(deps, frontAlias(to), "leader", null, sw.handoverSeconds))) {
    throw new Error(`${toName} did not become leader`);
  }
  await flipAlias(deps, to, from);
  if (stopOld) await docker.stop(fromName, sw.stopGraceSeconds);
  console.log(JSON.stringify({ ok: true, to, from, stopOld, arch: cfg.arch }));
  process.exit(0);
}

if (op === "selfupdate") {
  const version = need("SELF_VERSION");
  const updaterDigest = need("SELF_UPDATER_DIGEST");
  await pullByDigest(docker, cfg.registry, "boss-man-updater", updaterDigest, { arch: cfg.arch, retries: 3, delaysMs: [1000, 2000] });
  const key = readKey(cfg.keyFile);
  const gate = newGate();
  const deps = { cfg, docker, state, gate };
  let exitCode = null;
  let markExited;
  const exited = new Promise((r) => {
    markExited = r;
  });
  const srv = createServer(deps, key, Promise.resolve(), (code) => {
    exitCode = code;
    markExited();
  });
  await new Promise((resolve, reject) => {
    srv.server.once("error", reject);
    srv.server.listen(cfg.port, "0.0.0.0", () => resolve());
  });
  try {
    const release = {
      version,
      commit: "ci",
      registries: [cfg.registry],
      images: {
        "boss-man-updater": { name: "boss-man-updater", digest: updaterDigest, platformDigest: updaterDigest },
      },
      missing: [],
      packHash: null,
      installLayout: null,
    };
    const result = await selfUpdate(deps, release, null);
    if (result === "handed-over") {
      await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
    }
    console.log(JSON.stringify({ result, exitCode, state: state.get(), port: cfg.port, arch: cfg.arch }));
  } finally {
    await new Promise((r) => srv.server.close(() => r()));
  }
  process.exit(0);
}

throw new Error(`unknown LIVE_OP: ${op}`);
