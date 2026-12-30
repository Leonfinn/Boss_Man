// The updater container's entry point: verifies a release, downloads it, installs the Claude pack and (with the install's swap
// settings) swaps the server colours through the Docker API, then updates itself last (design sections 5 and 8).
import { hostname } from "node:os";
import { loadConfig, UpdaterError } from "./config.js";
import { createContainerReadingsCache, inspectContainerReadings } from "./container-readings.js";
import { dockerClient, socketTransport } from "./docker.js";
import { converge, firstStart, installPinned, reconcile, relinkServer } from "./firststart.js";
import { createLogCapsCache, inspectComposeLogCaps } from "./log-caps.js";
import { recover, runMove, type MoveDeps } from "./move.js";
import { createUpdaterCoordinator } from "./scheduler.js";
import { callHandover, hasOwnName, healComposeLabels, healEgress, healSelfNetwork, newGate, OLD_SUFFIX, removeStoppedOldUpdater } from "./selfupdate.js";
import { createServer } from "./server.js";
import { dropToUnprivileged, ensureTempFolder, readKey } from "./startup.js";
import { stateStore } from "./state.js";
import { createWatchman } from "./watch.js";

const log = (m: string) => console.log(`[updater] ${m}`);

async function main() {
  const cfg = loadConfig();
  for (const w of cfg.watch.warnings) log(`watch config warning: ${w}`);
  log(dropToUnprivileged(cfg.dockerSock));
  const temp = ensureTempFolder(cfg.stateDir);
  if (temp) log(temp);
  const key = readKey(cfg.keyFile);
  const sw = cfg.swap;
  const docker = dockerClient(socketTransport(cfg.dockerSock), {
    installLabel: cfg.installLabel,
    volume: cfg.packVolume,
    network: cfg.network,
    networks: sw ? [cfg.network, sw.frontNetwork, sw.launcherNetwork, sw.selfNetwork, ...(sw.egressNetwork ? [sw.egressNetwork] : [])] : [cfg.network],
    volumes: sw ? [...sw.serverMounts, ...sw.selfMounts].map((m) => m.source) : [],
    socketBind: sw ? `${sw.socketHostPath}:/var/run/docker.sock` : undefined,
    composeProject: sw?.composeProject,
    launcherVolumes: sw?.helpers ? sw.helpers.launcherMounts.map((m) => m.source) : [],
  });
  const state = stateStore(cfg.stateDir);
  const gate = newGate();
  const logCaps = sw ? createLogCapsCache(() => inspectComposeLogCaps(docker, sw.dbContainer), log) : null;
  const containerReadings = createContainerReadingsCache(() => inspectContainerReadings(docker, { installLabel: cfg.installLabel, dbContainer: sw?.dbContainer }), log);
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
  const deps: MoveDeps = {
    cfg,
    docker,
    state,
    gate,
    watch,
    logCaps: () => logCaps?.get() ?? null,
    refreshLogCaps: async () => logCaps?.refresh(),
    containerReadings: () => containerReadings.get(),
    refreshContainerReadings: () => containerReadings.refresh(),
  };
  // This updater was started by the previous one (section 8): pass its own checks (the Docker socket answers, the state volume is
  // readable, the key was read above), then ask the old updater to hand over. If the old one never answers, stop.
  const s = state.load();
  const takingOver = !!(sw && cfg.rawEnv["UPDATER_IS_NEXT"] === "1" && s.stage === "updating-updater" && s.nextUpdater) && !(await hasOwnName(deps, hostname()));
  if (takingOver) {
    await docker.arch();
    if (!(await callHandover({ ...cfg, swap: sw! }, key, s.nextUpdater!, (sw!.handoverCallSeconds - 10) * 1000))) throw new UpdaterError("handover_refused", "The old updater did not hand over, so this one stopped.");
    state.load();
    log("took over from the previous updater");
    // At once, not after the first settle: until it is gone, `up -d` would remove this updater and keep the old one.
    await removeStoppedOldUpdater(deps, { waitForOld: true });
  } else if (sw) {
    await docker.remove(`${sw.selfName}${OLD_SUFFIX}`).catch(() => undefined);
  }
  // BOS-4805: before anything downloads a release (a move carried on below, the 5-minute checks). This container is only called
  // `selfName` once the hand-over above is done.
  const egressNote = { said: null };
  await healEgress(deps, egressNote);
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
  // BOS-4655: per-container memory and log limits for Server health and host facts (read-only, every 60 s).
  // Never awaited on startup, settle or move paths so a hung Docker /stats call cannot stall first start or outage recovery.
  void containerReadings.refresh();
  const readingsTimer = setInterval(() => void containerReadings.refresh(), 60_000);
  readingsTimer.unref();
  timers.push(readingsTimer);
  if (sw) {
    const relinkTried = { done: false };
    const pinnedTried = { done: false };
    const relabelTried = { done: false };
    coordinator = createUpdaterCoordinator({
      watch,
      initialReady: false,
      runSettle: async (atStart, markInitialReady) => {
        try {
          // Only at start: firstStart removes a half-made `launcher-next`, which at any other time could be a move's own.
          if (atStart) {
            for (const n of await firstStart(deps)) log(n);
            markInitialReady();
            if (takingOver) {
              await healSelfNetwork(deps, { waitForOld: true });
              await removeStoppedOldUpdater(deps);
            }
          } else {
            await healSelfNetwork(deps);
            await healEgress(deps, egressNote);
            await removeStoppedOldUpdater(deps);
          }
          for (const n of await reconcile(deps)) log(n);
          await converge(deps);
          // BOS-2896: a newer release pinned by the install file moves the server by itself.
          for (const n of await installPinned(deps, pinnedTried)) log(n);
          // BOS-2717: a server made before the Install button existed is given its link by itself.
          for (const n of await relinkServer(deps, relinkTried)) log(n);
          // Last: after a hand-over this process is about to exit.
          await healComposeLabels(deps, relabelTried);
        } catch (e) {
          log(`reconcile failed: ${String((e as Error)?.message ?? e)}`);
        } finally {
          // BOS-4126: read which compose containers have no log limit, also when a step above failed. Never throws.
          await logCaps?.refresh();
          void containerReadings.refresh();
        }
      },
    });
    await logCaps?.refresh();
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
