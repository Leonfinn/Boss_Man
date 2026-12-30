// One move: verify the signed release, pull every image by digest, install the Claude pack, and (when the install defines the swap's
// names, 941b) back up, migrate, bring up the idle colour, hand over, flip, soak, and stop the old colour as the standby; the updater
// replaces itself last (section 8). Without the swap settings a move stops at `ready-to-swap`, as 941a did. Every image reference
// comes from the verified release.json, never the request.
import { UpdaterError, type Config } from "./config.js";
import type { Docker } from "./docker.js";
import { moveHelpers } from "./helpers.js";
import { installPack, type PackOptions } from "./pack.js";
import { imageRef, pullByDigest, tagCurrentImages, type PullOptions } from "./pull.js";
import { getVerifiedRelease, type ReleaseDeps } from "./release.js";
import { ADDONS_IMAGE, compareVersions, REQUIRED_IMAGE_NAMES, type Instruction } from "./schema.js";
import { healSelfNetwork, NEXT_SUFFIX, selfUpdate, type HandoverGate } from "./selfupdate.js";
import { checkLayout, LAYOUT, LIVE_ALIAS, otherColour } from "./spec.js";
import type { StateStore } from "./state.js";
import { type Colours, colourRef, colourRefOf, digestOf, ensureLeader, findColours, flipAlias, isSwap, liveColour, PLAIN_MESSAGES, pruneAfterSwap, releaseOf, removeNewColour, soakAndFinish, switchBack, updatedMessage, runSwap, type Clock, type Probe, type SwapDeps } from "./swap.js";
import type { UpdaterContainerReadings } from "./container-readings.js";
import type { ComposeLogCaps } from "./log-caps.js";
import type { Watchman } from "./watch.js";

export type MoveDeps = {
  cfg: Config;
  docker: Docker;
  state: StateStore;
  release?: ReleaseDeps;
  pull?: Partial<PullOptions>;
  pack?: Partial<PackOptions>;
  /** Tests: a virtual clock, a fake /api/ready, and what the updater does when the new updater has taken over. */
  clock?: Clock;
  probe?: Probe;
  gate?: HandoverGate;
  /** Tests: whether the launcher reports a run starting (GET /busy). */
  launcherBusy?: () => Promise<boolean>;
  /** BOS-4040: always-on liveness watchman (present on swap-enabled installs). */
  watch?: Watchman;
  /** BOS-4126: read-only cached compose log-cap inspection snapshot for GET /status. */
  logCaps?: () => ComposeLogCaps | null;
  /** BOS-4126: refreshes the cached compose log-cap snapshot after moves. */
  refreshLogCaps?: () => Promise<void>;
  /** BOS-4655: read-only cached per-container memory and log-limit snapshot for GET /status. */
  containerReadings?: () => UpdaterContainerReadings | null;
  /** BOS-4655: refreshes the cached per-container readings snapshot after moves. */
  refreshContainerReadings?: () => Promise<void>;
};

/** The release the install runs now: the live colour's label once a swap has run, else what was last recorded, else the setting. */
export async function currentVersion(deps: MoveDeps): Promise<string> {
  const { cfg, docker, state } = deps;
  if (isSwap(deps)) {
    const cols = await findColours(docker).catch((): Colours => ({}));
    const live = liveColour(cols, cfg.swap!.frontNetwork);
    const label = live ? releaseOf(cols[live]) : null;
    if (label) return label;
  }
  return state.get().currentVersion ?? cfg.currentVersion;
}

export async function runMove(deps: MoveDeps, ins: Instruction): Promise<void> {
  const { cfg, docker, state } = deps;
  try {
    // BOS-4212: state.begin() has already moved the stage into RUNNING_STAGES, so a recovery under way stops at its next isMoving()
    // check (never between stopping and starting the server); wait for it to end before touching containers.
    await deps.watch?.waitIdle();
    const current = await currentVersion(deps);
    const cmp = compareVersions(ins.version, current);
    let restore = false;
    if (cmp === 0) throw new UpdaterError("already_current", `This install already runs ${ins.version}.`);
    if (cmp < 0) {
      // Downgrade defence: the only older release accepted is the one the standby colour is labelled with (section 7).
      if (isSwap(deps)) {
        const cols = await findColours(docker);
        const live = liveColour(cols, cfg.swap!.frontNetwork);
        const standby = live ? cols[otherColour(live)] : undefined;
        restore = !!standby && !standby.State.Running && releaseOf(standby) === ins.version && digestOf(standby) === ins.serverDigest;
      }
      if (!restore) throw new UpdaterError("downgrade", `${ins.version} is older than the release this install runs (${current}), so the move was refused.`);
    }
    const release = await getVerifiedRelease(cfg, ins.version, deps.release);
    const server = release.images["boss-man-server"];
    if (!server || server.digest !== ins.serverDigest) throw new UpdaterError("not_published", PLAIN_MESSAGES.releaseChanged);
    if (release.missing.length > 0) throw new UpdaterError("incomplete_release", PLAIN_MESSAGES.incompleteRelease);
    if (!restore) {
      state.update({ stage: "pulling" });
      for (const name of REQUIRED_IMAGE_NAMES) {
        const img = release.images[name]!;
        await pullByDigest(docker, cfg.registry, name, img.digest, { arch: cfg.arch, ...deps.pull });
      }
      // BOS-2925: tag this release's images so a later prune (which never takes tagged images) cannot remove them.
      await tagCurrentImages(docker, cfg.registry, REQUIRED_IMAGE_NAMES.map((name) => ({ name, digest: release.images[name]!.digest })));
      // BOS-2935: the add-ons runner is optional and never blocks the update. Flag on and the image pulls: the launcher gets it.
      // Flag on and the release lacks it or the pull fails: the plain runner is used and the report says so. Flag off: plain.
      let runnerImage: "plain" | "addons" = "plain";
      let addonsNote: string | null = null;
      if (ins.runnerAddons) {
        const addons = release.images[ADDONS_IMAGE];
        if (!addons) addonsNote = PLAIN_MESSAGES.plainRunnersNoAddons;
        else {
          try {
            await pullByDigest(docker, cfg.registry, ADDONS_IMAGE, addons.digest, { arch: cfg.arch, ...deps.pull });
            await tagCurrentImages(docker, cfg.registry, [{ name: ADDONS_IMAGE, digest: addons.digest }]);
            runnerImage = "addons";
          } catch {
            addonsNote = "Runner add-ons are on, but the runner image with them could not be prepared, so the runners use the plain image without the browser tools. Install again later to retry.";
          }
        }
      }
      state.update({ runnerImage, addonsNote });
    }
    if (isSwap(deps) && release.installLayout !== null && release.installLayout > LAYOUT) {
      // A newer layout than this updater builds: update the updater first, which carries the move on (section 8), else refuse.
      if ((await selfUpdate(deps, release, { version: ins.version, serverDigest: ins.serverDigest, ...(ins.runnerAddons !== undefined ? { runnerAddons: ins.runnerAddons } : {}) })) === "handed-over") return;
      if (state.get().stage !== "failed") checkLayout(release.installLayout);
      return;
    }
    if (isSwap(deps)) checkLayout(release.installLayout);
    if (!restore) {
      state.update({ stage: "installing-pack" });
      const runner = release.images[state.get().runnerImage === "addons" ? ADDONS_IMAGE : "boss-man-runner"]!;
      await installPack(docker, cfg, imageRef(cfg.registry, runner.name, runner.digest), release.packHash, { timeoutMs: cfg.packTimeoutMs, ...deps.pack });
    }
    if (!isSwap(deps)) {
      state.update({ stage: "ready-to-swap", report: { level: "info", text: PLAIN_MESSAGES.readyToSwitch(ins.version), at: new Date().toISOString(), acknowledged: false } });
      return;
    }
    state.update({ restore });
    await runSwap(deps, release, ins, restore);
    // BOS-1227: the whole release moves once the server is done and soaked. A rolled-back or restore move never writes release-current.
    if (state.get().stage === "done" && !restore) {
      const moved = await moveHelpers(deps, release);
      if (moved === "pending") state.update({ report: { level: "problem", text: `Updated to ${ins.version}. ${state.get().helpers.note ?? ""}`.trim(), at: new Date().toISOString(), acknowledged: false } });
      // BOS-2935: the plain warning when add-ons were asked for and not delivered, in the same report the owner already reads.
      const note = state.get().addonsNote;
      const rep = state.get().report;
      if (note && rep && !rep.text.includes(note)) state.update({ report: { ...rep, level: "problem", text: `${rep.text} ${note}`.trim(), acknowledged: false } });
      await selfUpdate(deps, release, null);
      // BOS-2925: last of all, and only when the whole move is done (a move that stopped earlier prunes nothing).
      if (state.get().stage === "done") await pruneAfterSwap(deps);
    }
  } catch (e) {
    const err = e instanceof UpdaterError ? e : new UpdaterError("move_failed", "The update stopped because of an unexpected problem. The version that was serving keeps serving.");
    state.fail(err);
  } finally {
    await deps.refreshLogCaps?.().catch(() => undefined);
    void deps.refreshContainerReadings?.().catch(() => undefined);
  }
}

/**
 * Run once at start-up. A move found in a running stage means the updater was restarted in the middle of it (design test 9):
 *  - before anything live changed (verify to hand-over): what the move made is removed, the live colour leads, the move is failed;
 *  - flipping: finished forward if the new colour answers as the leader at the release's commit, else switched back;
 *  - soaking / stopping-old: carried on from the saved deadline, in the background (the returned promise);
 *  - updating-updater: the half-made `updater-next` is removed and the notice recorded.
 * The live colour is never removed, and the stopped standby is never started.
 */
export async function recover(deps: MoveDeps, opts: { skipSelfNetwork?: boolean } = {}): Promise<Promise<void> | null> {
  const { cfg, docker, state } = deps;
  const s = state.load();
  if (!opts.skipSelfNetwork) await healSelfNetwork(deps);
  const interrupted = () => state.fail(new UpdaterError("interrupted", "The updater was restarted in the middle of the update, so it stopped. The version that was serving keeps serving; the update can be started again."));
  if (s.stage === "verifying" || s.stage === "pulling" || s.stage === "installing-pack") {
    await docker.remove(`${cfg.namePrefix}-pack`).catch(() => undefined);
    state.fail(new UpdaterError("interrupted", "The updater was restarted in the middle of the update, so it stopped. Nothing was changed; the update can be started again."));
    return null;
  }
  if (!isSwap(deps) || !s.live || !s.idle) {
    if (s.stage !== "idle" && s.stage !== "done" && s.stage !== "failed" && s.stage !== "rolled-back" && s.stage !== "ready-to-swap") interrupted();
    return null;
  }
  const d: SwapDeps = deps;
  const live = s.live;
  const idle = s.idle;
  if (s.stage === "backing-up" || s.stage === "migrating" || s.stage === "starting-colour" || s.stage === "handing-over") {
    const cols = await findColours(docker);
    if (s.restore) {
      // It may already have been told to take charge, and it keeps that (BOS-4810): tell it otherwise before stopping it.
      await docker.signal(colourRef(d.cfg, cols, idle), "SIGUSR1").catch(() => undefined);
      await docker.stop(colourRef(d.cfg, cols, idle), d.cfg.swap.stopGraceSeconds).catch(() => undefined);
    } else if (s.stage === "backing-up" || s.stage === "migrating") {
      // The idle colour here is still the previous release's stopped standby (the rollback target): only the migrate one-shot is ours.
      await docker.remove(`${cfg.namePrefix}-migrate`).catch(() => undefined);
    } else if (cols[idle] && releaseOf(cols[idle]) === s.version) await removeNewColour(d, idle);
    else await docker.remove(`${cfg.namePrefix}-migrate`).catch(() => undefined);
    const liveInfo = cols[live];
    if (liveInfo) {
      if (!liveInfo.State.Running) await docker.start(colourRef(d.cfg, cols, live)).catch(() => undefined);
      if (!(await ensureLeader(d, live, idle))) {
        const liveName = colourRef(d.cfg, cols, live);
        state.fail(new UpdaterError("interrupted", `The updater was restarted in the middle of the update, so it stopped, and the previous version did not start serving again. ${PLAIN_MESSAGES.goingBackFailed(liveName)}`));
        return null;
      }
    }
    interrupted();
    return null;
  }
  const commit = s.commit;
  const finishRollback = async (textOk: string, textFail: string) => {
    const back = await switchBack(d, live, idle);
    const liveName = await colourRefOf(d, live);
    state.finish("rolled-back", back ? textOk : `${textFail} ${PLAIN_MESSAGES.goingBackFailed(liveName)}`, "problem", { soakUntil: null });
  };
  const soakRollback = () =>
    finishRollback(
      `The new version (${s.version ?? "the new version"}) stopped answering after the switch, so the update went back to the previous version by itself. Nothing is needed from you; the new version is kept stopped so its log can be read.`,
      `The new version (${s.version ?? "the new version"}) stopped answering and going back to the previous version also failed.`,
    );
  if (s.switchingBack && (s.stage === "flipping" || s.stage === "soaking" || s.stage === "stopping-old")) {
    await soakRollback();
    return null;
  }
  if (s.stage === "flipping") {
    const cols = await findColours(docker);
    const made = cols[idle];
    if (made && !made.State.Running) await docker.start(colourRef(d.cfg, cols, idle)).catch(() => undefined);
    const newOk = !!made && !!commit && (await ensureLeader(d, idle, live, commit));
    if (newOk) {
      await flipAlias(d, idle, live).catch(() => undefined);
      state.update({ stage: "soaking", soakUntil: new Date((d.clock?.now() ?? Date.now()) + d.cfg.swap.soakSeconds * 1000).toISOString() });
      return soakAndFinish(d, live, idle, commit!, s.version ?? "the new version").then(() => undefined);
    }
    await finishRollback(
      "The updater was restarted while switching, and the new version was not answering, so the previous version is serving again. Nothing is needed from you.",
      "The updater was restarted while switching and going back failed.",
    );
    return null;
  }
  if (s.stage === "soaking") {
    const cols = await findColours(docker);
    const front = d.cfg.swap.frontNetwork;
    const hasLive = (c: Colours[keyof Colours]) => (c?.NetworkSettings?.Networks?.[front]?.Aliases ?? []).includes(LIVE_ALIAS);
    // An older state without switchingBack interrupted after switchBack already moved the live name back: finish going back.
    if (hasLive(cols[live]) && !hasLive(cols[idle])) {
      await soakRollback();
      return null;
    }
    return (async () => {
      const made = cols[idle];
      if (made && !made.State.Running) await docker.start(colourRef(d.cfg, cols, idle)).catch(() => undefined);
      const ok = !!made && (await ensureLeader(d, idle, live, commit));
      if (!ok) {
        await soakRollback();
        return;
      }
      // The deadline may have passed while the machine was off: set the judgement window AFTER ensureLeader resolves so
      // soakAndFinish always gets at least soakCheckSeconds + 2 * soakPollSeconds before stopping the old copy.
      const judged = (d.clock?.now() ?? Date.now()) + (d.cfg.swap.soakCheckSeconds + 2 * d.cfg.swap.soakPollSeconds) * 1000;
      if ((Date.parse(state.get().soakUntil ?? "") || 0) < judged) state.update({ soakUntil: new Date(judged).toISOString() });
      await soakAndFinish(d, live, idle, commit ?? "", s.version ?? "the new version");
    })();
  }
  if (s.stage === "stopping-old") {
    const cols = await findColours(docker);
    const made = cols[idle];
    if (made && !made.State.Running) await docker.start(colourRef(d.cfg, cols, idle)).catch(() => undefined);
    const ok = !!made && (await ensureLeader(d, idle, live, commit));
    if (!ok) {
      await soakRollback();
      return null;
    }
    const stopped = await docker.stop(await colourRefOf(d, live), d.cfg.swap.stopGraceSeconds).then(() => true, () => false);
    state.finish("done", updatedMessage(s.version ?? "the new version", stopped), "info", { currentVersion: s.version, live: idle, idle: live, soakUntil: null });
    return null;
  }
  // The replacement that took over has already left this stage, so this is the updater that was waiting for one.
  if (s.stage === "updating-updater") {
    await docker.remove(`${d.cfg.swap.selfName}${NEXT_SUFFIX}`).catch(() => undefined);
    state.finish("done", "Updater update failed: the updater was restarted while the new one was being started, so the new one was removed and this updater keeps running. Nothing live is affected.", "problem", { nextUpdater: null });
  }
  return null;
}
