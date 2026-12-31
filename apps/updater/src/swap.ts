// The blue/green swap through the Docker API (design section 5, steps 2 to 8, and section 7). Everything here goes through the
// allow-listed client (docker.ts) and builds create bodies from the colour spec (spec.ts); no compose, no host file, no Caddy
// reload. The handover calls are the host deployer's (scripts/host-deployer.sh do_deploy_bluegreen): demote the live colour with
// SIGUSR1, wait for it to report "standby", promote the new one with SIGUSR2, wait for "leader" at the release's commit.
// The flip is the network alias `server-live` on the private front network (the proxy dials it), new colour connected first.
// State is saved after each step (state.ts), so a restart resumes or cleans up (recover in move.ts).
import http from "node:http";
import { UpdaterError, type Config, type SwapConfig } from "./config.js";
import type { ContainerInfo, Docker } from "./docker.js";
import type { MoveDeps } from "./move.js";
import { imageRef } from "./pull.js";
import type { Release } from "./schema.js";
import { colourName, colourNetworks, colourSpec, frontAlias, LABEL_COLOUR, LABEL_DIGEST, LABEL_RELEASE, LIVE_ALIAS, migrateSpec, otherColour, type Colour, type SwapReady } from "./spec.js";

export type Ready = { ok: boolean; role?: string; commit?: string; standbyReason?: string | null };
/** GET /api/ready of a name on the front network (a colour's own alias, or the live one). null = no answer. */
export type Probe = (host: string) => Promise<Ready | null>;
export type Clock = { now(): number; sleep(ms: number): Promise<void> };
export const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

export const httpProbe: Probe = (host) =>
  new Promise((resolve) => {
    const req = http.get({ host, port: 3100, path: "/api/ready", timeout: 5_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        try {
          const j = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { ok?: boolean; role?: string; commit?: string; standbyReason?: string | null };
          resolve({ ok: res.statusCode === 200 && j.ok === true, role: j.role, commit: j.commit, standbyReason: j.standbyReason });
        } catch {
          resolve(null);
        }
      });
      res.on("error", () => resolve(null));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });

export type SwapDeps = MoveDeps & { cfg: SwapReady };
export const isSwap = (d: MoveDeps): d is SwapDeps => d.cfg.swap !== null;

// ---------------------------------------------------------------------------------------------------------------- the messages
// BOS-3767: every sentence the owner reads on Settings → Updates about a switch back, the wrong release, or a move that was not
// started. Plain words only: no "standby", "leads", "step down" or "update notes", and each one ends with a step or "Nothing is
// needed from you". `container` is the server container the updater already holds (its real name), and the guide is named by title.
export const PLAIN_MESSAGES = {
  /** U1: the new version failed and the updater could not start the old one again. The owner has to start it by hand. */
  goingBackFailed: (container: string) =>
    `Boss Man may be down. On the host, run: docker start ${container}. Then open Settings → Updates. If it still does not answer, follow "29 — Tune and troubleshoot".`,
  /** U2: an older release that is not the one kept stopped for going back. */
  downgrade: (version: string) => `Version ${version} is older than the version running now, so nothing was changed. Nothing is needed from you.`,
  /** U3, four parts, joined by handoverFailed(): the new version did not take over in time. */
  notToldToStepDown: "The current version could not be told to hand over.",
  didNotStepDown: "The current version did not hand over.",
  notToldToTakeOver: "The new version could not be told to start serving.",
  didNotTakeOver: "The new version didn't start serving in time",
  /** U3: the whole of a failed handover, after one of the four parts above. */
  handoverFailed: (why: string) => `${why.replace(/[.。]+$/, "")}, so the old version carries on. Nothing was changed; try Install again later.`,
  /** U4: the release is missing a part. */
  incompleteRelease: "This release isn't complete yet (a part is missing), so nothing was changed. Try again later.",
  /** U5: the release changed between the page's look and the press. */
  releaseChanged: "The release changed since Boss Man last looked. Reload this page and press Install again.",
  /** U11: without the swap settings the move stops ready to switch to. */
  readyToSwitch: (version: string) => `Release ${version} is verified, downloaded and its Claude pack is installed, and Claude Code is ready. It is ready to switch to; nothing is needed from you.`,
  /** U13: the updater cannot tell what is serving, or it is not answering normally. */
  notAnswering: "Boss Man isn't answering normally, so nothing was changed. Wait a few minutes and press Install again.",
  /** U14: naming the backup failed, and the backup itself failed. */
  backupNotNamed: "Boss Man could not name the backup file, so nothing was changed. Try Install again later.",
  backupFailed: "The database backup failed, so nothing was changed. Check the disk has free space, then try again.",
  /** U16: runner add-ons are on but the release has no runner image with them. */
  plainRunnersNoAddons: "Runner add-ons are on, but this release has no runner image with them, so the runners use the plain version without the browser tools. They switch over by themselves at the first release that has one. Nothing is needed from you.",
} as const;

const clockOf = (d: MoveDeps) => d.clock ?? realClock;
const probeOf = (d: MoveDeps) => d.probe ?? httpProbe;
const sw = (d: SwapDeps): SwapConfig => d.cfg.swap;
const fail = (code: string, text: string): never => {
  throw new UpdaterError(code, text);
};

// ---------------------------------------------------------------------------------------------------------------- finding colours

export type Colours = Partial<Record<Colour, ContainerInfo>>;

export async function findColours(docker: Docker): Promise<Colours> {
  const out: Colours = {};
  for (const c of await docker.listByLabel(LABEL_COLOUR)) {
    const col = c.Config.Labels?.[LABEL_COLOUR];
    if (col === "blue" || col === "green") out[col] = c;
  }
  return out;
}

export const bareName = (c: ContainerInfo) => (c.Name ?? "").replace(/^\//, "");

/**
 * BOS-2804: the name to use for a colour. An existing colour is found by its label and used under whatever name it has (the old
 * fixed `server-blue`, or `<project>-server-blue`), so an install converges to the new names by the replacements an update already
 * makes, with no rename of a running container. A colour that does not exist yet gets the name it will be made under.
 */
export function colourRef(cfg: Config & { swap: SwapConfig }, cols: Colours, colour: Colour): string {
  return (cols[colour] && bareName(cols[colour]!)) || colourName(colour, cfg.swap.nameProject);
}
export const colourRefOf = async (d: SwapDeps, colour: Colour) => colourRef(d.cfg, await findColours(d.docker), colour);

const holdsLiveAlias = (c: ContainerInfo, front: string) => c.State.Running === true && (c.NetworkSettings?.Networks?.[front]?.Aliases ?? []).includes(LIVE_ALIAS);

/** The live colour: the running one holding the alias the proxy dials. With no alias holder, a lone running colour is live. */
export function liveColour(cols: Colours, front: string): Colour | null {
  const holders = (["blue", "green"] as const).filter((c) => cols[c] && holdsLiveAlias(cols[c]!, front));
  if (holders.length === 1) return holders[0]!;
  const running = (["blue", "green"] as const).filter((c) => cols[c]?.State.Running);
  return holders.length === 0 && running.length === 1 ? running[0]! : null;
}

/** The release a colour was made for (its label), or null. */
export const releaseOf = (c: ContainerInfo | undefined) => c?.Config.Labels?.[LABEL_RELEASE] ?? null;
export const digestOf = (c: ContainerInfo | undefined) => c?.Config.Labels?.[LABEL_DIGEST] ?? null;

// ---------------------------------------------------------------------------------------------------------------- waiting

/** Polls until the colour (a front-network name) answers ready with this role (and commit, when given). */
export async function waitReady(d: SwapDeps, host: string, role: string, commit: string | null, seconds: number): Promise<boolean> {
  const clock = clockOf(d);
  const end = clock.now() + seconds * 1000;
  for (;;) {
    const r = await probeOf(d)(host);
    if (r && r.ok && r.role === role && (commit === null || r.commit === commit)) return true;
    if (clock.now() >= end) return false;
    await clock.sleep(sw(d).pollSeconds * 1000);
  }
}

// ---------------------------------------------------------------------------------------------------------------- flip

/** Moves the live alias from `from` to `to`, new colour first. Safe to run again after a restart halfway. */
export async function flipAlias(d: SwapDeps, to: Colour, from: Colour): Promise<void> {
  const front = sw(d).frontNetwork;
  const docker = d.docker;
  const toName = await colourRefOf(d, to);
  const fromName = await colourRefOf(d, from);
  await docker.disconnect(front, toName);
  await docker.connect(front, toName, [frontAlias(to), LIVE_ALIAS]);
  await docker.disconnect(front, fromName);
  await docker.connect(front, fromName, [frontAlias(from)]);
}

/**
 * Says who does what until it holds (BOS-4810): checks `served` first and returns at once when it already leads; otherwise waits
 * until `served` answers healthy (at `commit`, when given), then stands `other` down if it is not already standby and tells
 * `served` to take charge, resent until it answers as leader. Only a healthy answering copy is promoted, so a running leader is
 * never stood down for a copy that is down or unhealthy. It has the boot time to answer, then the ordinary hand-over time to take
 * charge, and every telling is followed by another look.
 */
export async function ensureLeader(d: SwapDeps, served: Colour, other: Colour, commit: string | null = null): Promise<boolean> {
  const clock = clockOf(d);
  const cols = await findColours(d.docker);
  let end = clock.now() + sw(d).readySeconds * 1000;
  let answered = false;
  for (;;) {
    const r = await probeOf(d)(frontAlias(served));
    if (r?.ok && r.role === "leader" && (commit === null || r.commit === commit)) return true;
    const ready = !!r && r.ok && (commit === null || r.commit === commit);
    if (ready && !answered) {
      answered = true;
      end = clock.now() + sw(d).handoverSeconds * 1000;
    }
    if (clock.now() >= end) return false;
    if (ready) {
      const o = await probeOf(d)(frontAlias(other));
      if (o && o.role !== "standby") await d.docker.signal(colourRef(d.cfg, cols, other), "SIGUSR1").catch(() => undefined);
      await d.docker.signal(colourRef(d.cfg, cols, served), "SIGUSR2").catch(() => undefined);
    }
    await clock.sleep(sw(d).pollSeconds * 1000);
  }
}

/** Removes the colour the move made (and the migrate one-shot). Never touches the live colour. */
export async function removeNewColour(d: SwapDeps, colour: Colour): Promise<void> {
  await d.docker.remove(await colourRefOf(d, colour)).catch(() => undefined);
  await d.docker.remove(`${d.cfg.namePrefix}-migrate`).catch(() => undefined);
}

/**
 * Switch back (design section 5 step 7 and the rollback table): the old colour leads again, the alias goes back to it, and the
 * new colour is stopped (kept, so its logs can be read; the next move removes it).
 */
export async function switchBack(d: SwapDeps, to: Colour, from: Colour): Promise<boolean> {
  const docker = d.docker;
  try {
    // Persist before touching any container (BOS-4810): a restart mid-rollback must finish going back, never promote `from`.
    if (!d.state.get().switchingBack) d.state.update({ switchingBack: true });
    const cols = await findColours(docker);
    const toName = colourRef(d.cfg, cols, to);
    const fromName = colourRef(d.cfg, cols, from);
    if (!cols[to]?.State.Running) await docker.start(toName);
    // A hung copy holds the lock without answering, and `ensureLeader` only tells one that answers.
    if (cols[from]?.State.Running) await docker.signal(fromName, "SIGUSR1").catch(() => undefined);
    if (!(await ensureLeader(d, to, from))) return false;
    const hasLive = (c: ContainerInfo | undefined) => (c?.NetworkSettings?.Networks?.[sw(d).frontNetwork]?.Aliases ?? []).includes(LIVE_ALIAS);
    if (!hasLive(cols[to]) || hasLive(cols[from])) await flipAlias(d, to, from);
    await docker.stop(fromName, sw(d).stopGraceSeconds).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------- the steps

export const BACKUP_RE = /^bossman-[0-9]{8}-[0-9]{6}\.sql\.gz$/;

const pad = (n: number) => String(n).padStart(2, "0");
const stamp = (ms: number) => {
  const t = new Date(ms);
  return `${t.getUTCFullYear()}${pad(t.getUTCMonth() + 1)}${pad(t.getUTCDate())}-${pad(t.getUTCHours())}${pad(t.getUTCMinutes())}${pad(t.getUTCSeconds())}`;
};

/** Step 2: pg_dump inside the database container into the `backups` volume (it is mounted there), keep the last N. Failure aborts. */
export async function backup(d: SwapDeps): Promise<string> {
  const file = `bossman-${stamp(clockOf(d).now())}.sql.gz`;
  if (!BACKUP_RE.test(file)) return fail("backup_failed", PLAIN_MESSAGES.backupNotNamed);
  const script = `set -eo pipefail; umask 077; mkdir -p /backups; cd /backups; pg_dump -U bossman bossman | gzip > ${file}.partial; test -s ${file}.partial; gzip -t ${file}.partial; mv ${file}.partial ${file}; ls -1t bossman-*.sql.gz | tail -n +${sw(d).backupsKeep + 1} | xargs -r rm -f --; echo saved ${file}`;
  let r: { exitCode: number; output: string };
  try {
    r = await d.docker.exec(sw(d).dbContainer, ["bash", "-c", script], "0");
  } catch (e) {
    if (e instanceof UpdaterError) throw e;
    return fail("backup_failed", "The database backup could not be run, so nothing was changed. The current version keeps serving.");
  }
  if (r.exitCode !== 0 || !r.output.includes(`saved ${file}`)) return fail("backup_failed", PLAIN_MESSAGES.backupFailed);
  return file;
}

/** Step 3: a one-shot container from the new server digest runs the migrations while the old colour still serves. */
export async function migrate(d: SwapDeps, image: string, version: string): Promise<void> {
  const name = `${d.cfg.namePrefix}-migrate`;
  await d.docker.remove(name);
  const id = await d.docker.createServer(name, migrateSpec(d.cfg, image, version), "migrate");
  try {
    await d.docker.start(id);
    const { stopped, exitCode } = await d.docker.wait(id, d.cfg.packTimeoutMs, 2_000, d.clock?.sleep, d.clock?.now);
    if (!stopped) return fail("migrate_failed", "The database update did not finish in time, so the update was stopped. The current version keeps serving.");
    if (exitCode !== 0) return fail("migrate_failed", "The database update failed (the database rolled it back), so the update was stopped. The current version keeps serving. A backup was made first.");
  } finally {
    await d.docker.remove(id).catch(() => undefined);
  }
}

/** Steps 4 and 5: create and start the idle colour, wait for the health gate, then the handover. Leaves the old colour leading on any failure. */
export async function bringUp(d: SwapDeps, live: Colour, idle: Colour, release: Pick<Release, "commit">, ins: { version: string; serverDigest: string }, restore: boolean): Promise<void> {
  const { docker, state } = d;
  const commit = release.commit;
  state.update({ stage: "starting-colour" });
  const cols = await findColours(docker);
  const cur = cols[idle];
  const liveName = colourRef(d.cfg, cols, live);
  // The idle colour as it exists now (any name); a colour made below is made under the install's own name (BOS-2804).
  let idleName = colourRef(d.cfg, cols, idle);
  if (restore) {
    if (!cur || cur.State.Running || releaseOf(cur) !== ins.version || digestOf(cur) !== ins.serverDigest) fail("downgrade", PLAIN_MESSAGES.downgrade(ins.version));
    await docker.start(idleName);
  } else {
    if (cur) {
      // The colour before the standby: removed now, with its image, so at most two colours ever exist. Every container carrying this
      // colour's label goes, whatever its name, so an old-named and a new-named one never sit side by side.
      for (const c of await docker.listByLabel(LABEL_COLOUR)) if (c.Config.Labels?.[LABEL_COLOUR] === idle) await docker.remove(bareName(c));
      if (cur.Image) await docker.removeImage(cur.Image).catch(() => undefined);
    }
    idleName = colourName(idle, d.cfg.swap.nameProject);
    const image = imageRef(d.cfg.registry, "boss-man-server", ins.serverDigest);
    await docker.createServer(idleName, colourSpec(d.cfg, { colour: idle, image, version: ins.version, digest: ins.serverDigest, role: "standby" }), "colour");
    for (const n of colourNetworks(d.cfg, idle, false)) await docker.connect(n.network, idleName, n.aliases);
    await docker.start(idleName);
  }
  if (!(await waitReady(d, frontAlias(idle), "standby", commit, sw(d).readySeconds))) {
    await removeOrStopNew(d, idle, restore);
    return fail("colour_unhealthy", `The new version did not become healthy within ${sw(d).readySeconds} seconds, so it was removed. The current version keeps serving; nothing was switched.`);
  }
  state.update({ stage: "handing-over" });
  let why = "";
  await docker.signal(liveName, "SIGUSR1").catch(() => (why = PLAIN_MESSAGES.notToldToStepDown));
  if (!why && !(await waitReady(d, frontAlias(live), "standby", null, sw(d).handoverSeconds))) why = PLAIN_MESSAGES.didNotStepDown;
  if (!why) await docker.signal(idleName, "SIGUSR2").catch(() => (why = PLAIN_MESSAGES.notToldToTakeOver));
  if (!why && !(await waitReady(d, frontAlias(idle), "leader", commit, sw(d).handoverSeconds))) why = PLAIN_MESSAGES.didNotTakeOver;
  if (why) {
    await ensureLeader(d, live, idle);
    await removeOrStopNew(d, idle, restore);
    return fail("handover_failed", PLAIN_MESSAGES.handoverFailed(why));
  }
}

async function removeOrStopNew(d: SwapDeps, idle: Colour, restore: boolean) {
  if (restore) await d.docker.stop(await colourRefOf(d, idle), sw(d).stopGraceSeconds).catch(() => undefined);
  else await removeNewColour(d, idle);
}

/**
 * BOS-4811: the words after the 15-minute watch ends. The updater only switches back by itself during that watch; once it is over
 * the old copy is kept stopped for the next update to replace, and there is no switch back in the app. Returning to it means
 * restoring a backup, which loses everything recorded since (see the website guide, "Go back to an earlier version").
 */
export const updatedMessage = (version: string, stopped = true) =>
  stopped
    ? `Updated to ${version}. The 15-minute watch is over, and there is no switch back in the app. The previous version is kept stopped until the next update removes it. Returning to it means restoring a backup, which loses everything recorded since: see "Go back to an earlier version" in "Updating and backups".`
    : `Updated to ${version}. The 15-minute watch is over, and there is no switch back in the app. The previous version could not be stopped; it no longer serves and the next update will remove it. Returning to it means restoring a backup, which loses everything recorded since: see "Go back to an earlier version" in "Updating and backups".`;

/** Step 6 to 8 after the alias moved: soak, switch back by itself on a sustained failure, then stop the old colour. */
export async function soakAndFinish(d: SwapDeps, live: Colour, idle: Colour, commit: string, version: string): Promise<"done" | "rolled-back"> {
  const { state } = d;
  const clock = clockOf(d);
  const until = Date.parse(state.get().soakUntil ?? "") || clock.now() + sw(d).soakSeconds * 1000;
  if (state.get().stage !== "soaking") state.update({ stage: "soaking", soakUntil: new Date(until).toISOString() });
  let failingSince: number | null = null;
  while (clock.now() < until) {
    await clock.sleep(sw(d).soakPollSeconds * 1000);
    const r = await probeOf(d)(LIVE_ALIAS);
    const good = !!r && r.ok && r.role === "leader" && r.commit === commit;
    if (good) failingSince = null;
    else {
      failingSince ??= clock.now();
      if (clock.now() - failingSince >= sw(d).soakCheckSeconds * 1000) {
        const back = await switchBack(d, live, idle);
        const liveName = await colourRefOf(d, live);
        state.finish("rolled-back", back ? `The new version (${version}) stopped answering after the switch, so the update went back to the previous version by itself. Nothing is needed from you; the new version is kept stopped so its log can be read.` : `The new version (${version}) stopped answering and going back to the previous version also failed. ${PLAIN_MESSAGES.goingBackFailed(liveName)}`, "problem", { soakUntil: null });
        return "rolled-back";
      }
    }
  }
  state.update({ stage: "stopping-old" });
  const stopped = await d.docker.stop(await colourRefOf(d, live), sw(d).stopGraceSeconds).then(() => true, () => false);
  state.finish("done", updatedMessage(version, stopped), "info", { currentVersion: version, soakUntil: null, live: idle, idle: live });
  return "done";
}

/** BOS-2925: untagged images younger than this stay (a pull or a rollback may still want them). */
export const IMAGE_KEEP_HOURS = 72;

/**
 * Called once at the very end of a move, after the helpers and the updater have moved too (the release's launcher, runner, netguard
 * and updater images are not used by any container before that). Even then the current release's images are tagged `:current`
 * when pulled (tagCurrentImages), so this prune, which never takes tagged images, cannot remove them. Docker keeps the live
 * colour's and the standby (rollback) colour's images, since containers still use them. A failure is only logged: the swap is
 * done and is never undone for this.
 */
export async function pruneAfterSwap(d: SwapDeps): Promise<void> {
  try {
    await d.docker.pruneImages(IMAGE_KEEP_HOURS);
  } catch (e) {
    console.error(`image prune after the update failed (ignored): ${e instanceof Error ? e.message.slice(0, 200) : "unknown"}`);
  }
}

/** Steps 2 to 8 for a normal move, or the standby-release move. The caller has verified the release and pulled the images. */
export async function runSwap(d: SwapDeps, release: Pick<Release, "commit">, ins: { version: string; serverDigest: string }, restore: boolean, sameRelease = false): Promise<void> {
  const { docker, state } = d;
  const cols = await findColours(docker);
  const live = liveColour(cols, sw(d).frontNetwork);
  if (!live) return fail("no_live_colour", PLAIN_MESSAGES.notAnswering);
  const idle = otherColour(live);
  const r = await probeOf(d)(LIVE_ALIAS);
  if (!r?.ok || r.role !== "leader") return fail("live_unhealthy", PLAIN_MESSAGES.notAnswering);
  state.update({ live, idle, commit: release.commit });
  // BOS-2717: re-making the live release with the updater link changes no data, so no backup and no migration.
  if (!restore && !sameRelease) {
    state.update({ stage: "backing-up" });
    state.update({ backup: await backup(d) });
    state.update({ stage: "migrating" });
    await migrate(d, imageRef(d.cfg.registry, "boss-man-server", ins.serverDigest), ins.version);
  }
  await bringUp(d, live, idle, release, ins, restore);
  state.update({ stage: "flipping" });
  try {
    await flipAlias(d, idle, live);
  } catch {
    await switchBack(d, live, idle);
    return fail("flip_failed", "The switch did not work, so the previous version leads again. Nothing is needed from you.");
  }
  if (!(await waitReady(d, LIVE_ALIAS, "leader", release.commit, sw(d).handoverSeconds))) {
    const back = await switchBack(d, live, idle);
    const liveName = await colourRefOf(d, live);
    state.finish("rolled-back", back ? "The new version did not answer after the switch, so the update went back to the previous version by itself. Nothing is needed from you." : `The new version did not answer after the switch and going back also failed. ${PLAIN_MESSAGES.goingBackFailed(liveName)}`, "problem");
    return;
  }
  await soakAndFinish(d, live, idle, release.commit, ins.version);
}
