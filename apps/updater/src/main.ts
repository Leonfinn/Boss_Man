// The updater container's entry point: verifies a release, downloads it, installs the Claude pack and (with the install's swap
// settings) swaps the server colours through the Docker API, then updates itself last (design sections 5 and 8).
import { loadConfig, UpdaterError } from "./config.js";
import { dockerClient, socketTransport } from "./docker.js";
import { converge, firstStart, installPinned, reconcile, relinkServer } from "./firststart.js";
import { inspectComposeLogCaps, type ComposeLogCaps } from "./log-caps.js";
import { recover, runMove, type MoveDeps } from "./move.js";
import { createUpdaterCoordinator } from "./scheduler.js";
import { callHandover, healSelfNetwork, newGate, OLD_SUFFIX } from "./selfupdate.js";
import { createServer } from "./server.js";
import { dropToUnprivileged, readKey } from "./startup.js";
import { stateStore } from "./state.js";
import { createWatchman } from "./watch.js";

const log = (m: string) => console.log(`[updater] ${m}`);

async function main() {
  const cfg = loadConfig();
  for (const w of cfg.watch.warnings) log(`watch config warning: ${w}`);
  log(dropToUnprivileged(cfg.dockerSock));
  const key = readKey(cfg.keyFile);
  const sw = cfg.swap;
  const docker = dockerClient(socketTransport(cfg.dockerSock), {
    installLabel: cfg.installLabel,
    volume: cfg.packVolume,
    network: cfg.network,
    networks: sw ? [cfg.network, sw.frontNetwork, sw.launcherNetwork, sw.selfNetwork, ...(sw.egressNetwork ? [sw.egressNetwork] : [])] : [cfg.network],
    volumes: sw ? [...sw.serverMounts, ...sw.selfMounts].map((m) => m.source) : [],
    socketBind: sw ? `${sw.socketHostPath}:/var/run/docker.sock` : undefined,
    launcherVolumes: sw?.helpers ? sw.helpers.launcherMounts.map((m) => m.source) : [],
  });
  const state = stateStore(cfg.stateDir);
  const gate = newGate();
  let cachedLogCaps: ComposeLogCaps | null = null;
  const refreshLogCaps = async () => {
    if (!sw) return;
    cachedLogCaps = await inspectComposeLogCaps(docker, sw.dbContainer).catch(() => cachedLogCaps);
  };
  let coordinator: ReturnType<typeof createUpdaterCoordinator> | null = null;
  const watch = sw
    ? createWatchman({
        cfg: { ...cfg, swap: sw },
        docker,
        state,
        isBusy: () => coordinator?.isBusy() ?? false,
        initialReady: () => coordinator?.isInitialReady() ?? false,
        log,
      })
    : undefined;
  const deps: MoveDeps = { cfg, docker, state, gate, watch, logCaps: () => cachedLogCaps, refreshLogCaps };
  // This updater was started by the previous one (section 8): pass its own checks (the Docker socket answers, the state volume is
  // readable, the key was read above), then ask the old updater to hand over. If the old one never answers, stop.
  const s = state.load();
  const takingOver = !!(sw && cfg.rawEnv["UPDATER_IS_NEXT"] === "1" && s.stage === "updating-updater" && s.nextUpdater);
  if (takingOver) {
    await docker.arch();
    if (!(await callHandover({ ...cfg, swap: sw! }, key, s.nextUpdater!, (sw!.handoverCallSeconds - 10) * 1000))) throw new UpdaterError("handover_refused", "The old updater did not hand over, so this one stopped.");
    state.load();
    log("took over from the previous updater");
  } else if (sw) {
    await docker.remove(`${sw.selfName}${OLD_SUFFIX}`).catch(() => undefined);
  }
  const resumed = await recover(deps, { skipSelfNetwork: takingOver });
  const { server, idle } = createServer(deps, key, resumed ?? Promise.resolve());
  server.listen(cfg.port, "0.0.0.0", () => log(`listening on ${cfg.port}, running release ${state.get().currentVersion ?? cfg.currentVersion}`));
  const pending = state.get().pending;
  if (sw && cfg.rawEnv["UPDATER_IS_NEXT"] === "1" && pending && state.get().stage === "idle") {
    // A move that needed this newer updater: carry it on.
    state.begin(pending.version, pending.serverDigest);
    state.update({ pending: null });
    void runMove(deps, pending);
  }
  void idle;
  // BOS-1227: first start (the launcher and the first server colour, when compose did not make them), reconcile, and the retry of a
  // deferred helper move. Never stops the updater: a failure is a note in the status and a retry.
  const timers: NodeJS.Timeout[] = [];
  if (sw) {
    const relinkTried = { done: false };
    const pinnedTried = { done: false };
    coordinator = createUpdaterCoordinator({
      watch,
      initialReady: false,
      runSettle: async (atStart, markInitialReady) => {
        try {
          // Only at start: firstStart removes a half-made `launcher-next`, which at any other time could be a move's own.
          if (atStart) {
            for (const n of await firstStart(deps)) log(n);
            markInitialReady();
            if (takingOver) await healSelfNetwork(deps, { waitForOld: true });
          } else {
            await healSelfNetwork(deps);
          }
          for (const n of await reconcile(deps)) log(n);
          await converge(deps);
          // BOS-2896: a newer release pinned by the install file moves the server by itself.
          for (const n of await installPinned(deps, pinnedTried)) log(n);
          // BOS-2717: a server made before the Install button existed is given its link by itself.
          for (const n of await relinkServer(deps, relinkTried)) log(n);
          // BOS-4126: read-only log-cap inspection of compose-owned services (db, backup, proxy, setup).
          await refreshLogCaps();
        } catch (e) {
          log(`reconcile failed: ${String((e as Error)?.message ?? e)}`);
        }
      },
    });
    await refreshLogCaps();
    void coordinator.settle(true);
    const settleTimer = setInterval(() => void coordinator?.settle(false), 5 * 60_000);
    settleTimer.unref();
    timers.push(settleTimer);
    // BOS-4040: always-on liveness watchman (checks /api/ready every 60s, recovers once within limits, alerts phone).
    if (watch) {
      const watchTimer = setInterval(() => void coordinator?.watchTick(), cfg.watch.intervalSeconds * 1000);
      watchTimer.unref();
      timers.push(watchTimer);
    }
  }
  const stop = () => {
    for (const t of timers) clearInterval(t);
    server.close(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((e) => {
  console.error(`[updater] ${e instanceof UpdaterError ? e.message : `could not start: ${String((e as Error)?.message ?? e)}`}`);
  process.exit(1);
});
