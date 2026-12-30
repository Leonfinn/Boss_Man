// How the updater gets updated (design section 8). Hand-over, not in place: the running updater creates `updater-next` from the new
// digest (restart policy unless-stopped), then waits up to 60 s for it to call POST /handover after its own checks. On the call the
// old updater sets its restart policy to "no", takes the name `<name>-old`, gives the new one its name and alias, records the result
// and exits. If the call never comes, the old updater removes `updater-next`, keeps running and records "updater update failed".
// Nothing live depends on the updater, so a failure costs a notice. The Docker daemon starts the new one, so it outlives the old.
import http from "node:http";
import { UpdaterError, type Config } from "./config.js";
import { DockerError, type ContainerInfo } from "./docker.js";
import type { MoveDeps } from "./move.js";
import { imageRef } from "./pull.js";
import type { Release } from "./schema.js";
import { RELABEL_FROM, updaterSpec, type SwapReady } from "./spec.js";
import { RUNNING_STAGES, type Report } from "./state.js";
import { isSwap, realClock, type SwapDeps } from "./swap.js";

export const NEXT_SUFFIX = "-next";
export const OLD_SUFFIX = "-old";

const NETWORK_ATTACH_ATTEMPTS = 3;
const NETWORK_ATTACH_RETRY_MS = 500;
const OLD_EXIT_WAIT_MS = 5_000;
const OLD_EXIT_POLL_MS = 250;

const SELF_NETWORK_PROBLEM_SNIPPET = "Its network name didn't attach straight away; it reconnects by itself within 5 minutes.";

export function selfNetworkProblemText(version: string): string {
  return `The updater updated to ${version}. ${SELF_NETWORK_PROBLEM_SNIPPET} No action is needed.`;
}

function isSelfNetworkProblem(report: Report | null): boolean {
  return report?.level === "problem" && report.text.includes(SELF_NETWORK_PROBLEM_SNIPPET);
}

function updaterVersion(d: Pick<MoveDeps, "cfg" | "state">): string {
  return d.cfg.rawEnv["UPDATER_IS_NEXT"] === "1" ? d.cfg.currentVersion : (d.state.get().currentVersion ?? d.cfg.currentVersion);
}

/**
 * Re-attaches `self` to `selfNetwork` with `[self, selfAlias]` (deduplicated), retrying transient daemon errors.
 * When `connected` is true, detaches first so Docker applies the full alias list on connect.
 */
async function attachSelfNetwork(d: Pick<SwapDeps, "cfg" | "docker" | "clock">, connected: boolean): Promise<void> {
  const sw = d.cfg.swap;
  const self = sw.selfName;
  // BOS-2804: the container's own name and the name the server dials (`updater`), which stay apart once the name follows the project.
  const wanted = [...new Set([self, sw.selfAlias])];
  const sleep = d.clock?.sleep ?? realClock.sleep;
  let needDisconnect = connected;
  for (let attempt = 1; attempt <= NETWORK_ATTACH_ATTEMPTS; attempt++) {
    try {
      if (needDisconnect) {
        await d.docker.disconnect(sw.selfNetwork, self);
        needDisconnect = false;
      }
      await d.docker.connect(sw.selfNetwork, self, wanted);
      return;
    } catch (e) {
      if (attempt === NETWORK_ATTACH_ATTEMPTS) throw e;
      await sleep(NETWORK_ATTACH_RETRY_MS);
    }
  }
}

/**
 * BOS-4285: ensures this updater is attached to `selfNetwork` with both `selfName` and `selfAlias`.
 * Covers a handover whose post-reply connect failed, a restart, or a hand-recreated container.
 */
export async function ensureSelfNetwork(d: Pick<MoveDeps, "cfg" | "docker" | "clock">): Promise<"skipped" | "ok" | "reattached"> {
  const sw = d.cfg.swap;
  if (!sw) return "skipped";
  const self = sw.selfName;
  const wanted = [...new Set([self, sw.selfAlias])];
  const info = await d.docker.inspectOurs(self);
  if (!info) return "skipped";
  const net = info.NetworkSettings?.Networks?.[sw.selfNetwork];
  const aliases = net?.Aliases ?? [];
  if (net && wanted.every((a) => aliases.includes(a))) return "ok";
  await attachSelfNetwork({ cfg: { ...d.cfg, swap: sw }, docker: d.docker, clock: d.clock }, !!net);
  return "reattached";
}

/**
 * Waits briefly for `<self>-old` to finish its post-reply network attach and exit so the new updater does not race it.
 * Stops early once `<self>-old` is absent or stopped; never throws.
 */
async function waitForOldUpdaterExit(d: Pick<MoveDeps, "cfg" | "docker" | "clock">): Promise<void> {
  const sw = d.cfg.swap;
  if (!sw) return;
  const oldName = `${sw.selfName}${OLD_SUFFIX}`;
  const clock = d.clock ?? realClock;
  const deadline = clock.now() + OLD_EXIT_WAIT_MS;
  for (;;) {
    try {
      const info = await d.docker.inspectOurs(oldName);
      if (!info || info.State.Running === false) return;
    } catch {
      // Transient inspect error: keep waiting until the deadline before proceeding.
    }
    const left = deadline - clock.now();
    if (left <= 0) return;
    await clock.sleep(Math.min(OLD_EXIT_POLL_MS, left));
  }
}

/**
 * BOS-4285: verifies/heals this updater's `selfNetwork` membership and keeps the state report in sync.
 * Always called by the running (new) updater — never the old updater after handover — so `state.json` stays single-writer.
 * Replaces a self-network problem report with an acknowledged info line once healthy, and records a no-action-needed
 * problem report on failure (without overwriting an unrelated problem report).
 */
export async function healSelfNetwork(
  d: Pick<MoveDeps, "cfg" | "docker" | "state" | "clock">,
  opts: { waitForOld?: boolean } = {},
): Promise<"skipped" | "ok" | "reattached" | "failed"> {
  const sw = d.cfg.swap;
  if (!sw) return "skipped";
  if (opts.waitForOld) await waitForOldUpdaterExit(d);
  try {
    const result = await ensureSelfNetwork(d);
    if (result === "reattached") console.log(`[updater] re-attached ${sw.selfName} to ${sw.selfNetwork}`);
    if ((result === "reattached" || result === "ok") && isSelfNetworkProblem(d.state.get().report)) {
      d.state.update({
        report: {
          level: "info",
          text: `The updater itself was updated to ${updaterVersion(d)}.`,
          at: new Date().toISOString(),
          acknowledged: true,
        },
      });
    }
    return result;
  } catch (e) {
    console.error(`[updater] ensuring self-network failed: ${e instanceof Error ? e.message : String(e)}`);
    const existing = d.state.get().report;
    if (!existing || existing.level !== "problem" || isSelfNetworkProblem(existing)) {
      d.state.update({
        report: {
          level: "problem",
          text: selfNetworkProblemText(updaterVersion(d)),
          at: new Date().toISOString(),
          acknowledged: false,
        },
      });
    }
    return "failed";
  }
}

const egressProblem = (network: string, e: unknown): string =>
  e instanceof DockerError && e.status === 404
    ? `this install has no network called ${network}, so the updater may have no way to reach GitHub: follow "Updating" in the update guide`
    : `could not join ${network}, the updater's way out: ${e instanceof Error ? e.message : String(e)}`;

/** What was last said about the way out, so a missing network is one log line and not one every 5 minutes. */
export type EgressNote = { said: string | null };

/**
 * BOS-4805: joins this updater to its one way out when it is not on it. An updater made by an older one, or whose join failed at the
 * hand-over, starts on internal networks only and could never download a release again. Never throws and never stops anything: an
 * install file without the network simply has no such network to join.
 */
export async function healEgress(d: Pick<MoveDeps, "cfg" | "docker">, note: EgressNote): Promise<"skipped" | "ok" | "joined" | "failed"> {
  const sw = d.cfg.swap;
  if (!sw?.egressNetwork) return "skipped";
  try {
    const info = await d.docker.inspectOurs(sw.selfName);
    if (!info) return "skipped";
    const joined = !!info.NetworkSettings?.Networks?.[sw.egressNetwork];
    if (!joined) {
      await d.docker.connect(sw.egressNetwork, sw.selfName, []);
      console.log(`[updater] joined ${sw.egressNetwork}, the updater's way out`);
    }
    note.said = null;
    return joined ? "ok" : "joined";
  } catch (e) {
    const text = egressProblem(sw.egressNetwork, e);
    if (text !== note.said) console.error(`[updater] ${text}`);
    note.said = text;
    return "failed";
  }
}

/** The one place a /handover request is matched with what the old updater is waiting for. */
export type HandoverGate = { expecting: { digest: string; run: (beforeNetworkSwap?: () => Promise<void>) => Promise<void> } | null };
export const newGate = (): HandoverGate => ({ expecting: null });

const IMAGE_DIGEST = /@(sha256:[0-9a-f]{64})$/;
/** The digest this updater's own container was made from (compose names it by digest), or null when it cannot be told. */
export function digestOfInfo(info: ContainerInfo | null): string | null {
  return IMAGE_DIGEST.exec(info?.Config.Image ?? "")?.[1] ?? null;
}

export type Next = { version: string; digest: string };

/**
 * Replaces this updater with the one the release names. Returns "skipped" (same digest, or it cannot be told), "handed-over" (the
 * process should exit; the server route does it after the answer is sent) or "failed" (the old updater keeps running).
 * `pending` is a move the new updater must carry on with (layout-first update).
 */
export async function selfUpdate(d: SwapDeps, release: Release, pending: { version: string; serverDigest: string; runnerAddons?: boolean } | null): Promise<"skipped" | "handed-over" | "failed"> {
  const entry = release.images["boss-man-updater"];
  if (!entry || !d.gate) return "skipped";
  const mine = digestOfInfo(await d.docker.inspectOurs(d.cfg.swap.selfName).catch(() => null));
  if (!mine || mine === entry.digest) return "skipped";
  // With no move of its own waiting on it, it gives way to one that started during an await: handOver writes over the stage.
  if (!pending && RUNNING_STAGES.includes(d.state.get().stage)) return "skipped";
  return handOver(d, d.gate, { version: release.version, digest: entry.digest }, pending);
}

/** `relabelFrom` marks a same-image replacement made only for its labels: it leaves the stage, pending move and report alone. */
type Replacement = Next & { relabelFrom?: string };

async function handOver(d: SwapDeps, gate: HandoverGate, next: Replacement, pending: Parameters<typeof selfUpdate>[2]): Promise<"handed-over" | "failed"> {
  const { cfg, docker, state } = d;
  const self = cfg.swap.selfName;
  const nextName = `${self}${NEXT_SUFFIX}`;
  const oldName = `${self}${OLD_SUFFIX}`;
  const relabel = next.relabelFrom !== undefined;
  const before = state.get().stage;
  const giveUp = (why: string): "failed" => {
    if (!relabel) return failed(d, pending, why);
    console.error(`[updater] could not remake itself with Compose's labels: ${why}`);
    state.update({ stage: before, nextUpdater: null });
    return "failed";
  };
  state.update({ stage: "updating-updater", nextUpdater: next.digest, ...(relabel ? {} : { pending }) });
  try {
    await docker.remove(nextName);
    await docker.createServer(nextName, updaterSpec(cfg, imageRef(cfg.registry, "boss-man-updater", next.digest), next.version, next.digest, next.relabelFrom), "updater");
    await docker.connect(cfg.swap.frontNetwork, nextName, []);
    // BOS-1227: the next updater asks the launcher whether a run is starting, so it needs the launcher's network (and key, a self mount).
    if (cfg.swap.helpers) await docker.connect(cfg.swap.launcherNetwork, nextName, []);
    // BOS-4040: connect the next updater to the dedicated egress network (best-effort so older installs without it still self-update).
    // BOS-4805: said in the log, and the next updater tries again itself when it starts and every 5 minutes (healEgress).
    if (cfg.swap.egressNetwork) await docker.connect(cfg.swap.egressNetwork, nextName, []).catch((e: unknown) => console.error(`[updater] ${egressProblem(cfg.swap.egressNetwork!, e)}`));
    await docker.start(nextName);
  } catch (e) {
    await docker.remove(nextName).catch(() => undefined);
    return giveUp(e instanceof UpdaterError ? e.message : "The new updater could not be started.");
  }
  const outcome = await new Promise<"called" | "timeout" | "error">((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      gate.expecting = null;
      resolve("timeout");
    }, cfg.swap.handoverCallSeconds * 1000);
    gate.expecting = {
      digest: next.digest,
      run: async (beforeNetworkSwap?: () => Promise<void>) => {
        done = true;
        clearTimeout(timer);
        // Any daemon error before the swap settles the wait as "error", so the move never hangs in updating-updater.
        let renamed = false;
        try {
          await docker.remove(oldName).catch(() => undefined);
          await docker.setRestartNever(self);
          await docker.rename(self, oldName);
          renamed = true;
          await docker.rename(nextName, self);
        } catch (e) {
          if (renamed) await docker.rename(oldName, self).catch(() => undefined);
          await docker.setRestartUnlessStopped(self).catch(() => undefined);
          resolve("error");
          throw e;
        }
        // BOS-4610: keep the end-of-release report (a launcher or add-ons note) instead of replacing it with this line.
        const prior = state.get().report;
        const selfUpdated = `The updater itself was updated to ${next.version}.`;
        const report =
          prior && !prior.acknowledged
            ? { level: prior.level, text: prior.text.includes(selfUpdated) ? prior.text : `${prior.text} ${selfUpdated}`, at: new Date().toISOString(), acknowledged: false }
            : { level: "info" as const, text: selfUpdated, at: new Date().toISOString(), acknowledged: false };
        state.update(relabel ? { stage: before, nextUpdater: null } : { stage: "idle", nextUpdater: null, pending, ...(pending ? {} : { report }) });
        // Send the 200 handover reply BEFORE touching selfNetwork (BOS-4285): POST /handover arrived over selfNetwork,
        // so disconnecting `self` before sending 200 severs the live TCP socket and leaves updater-next retrying until timeout.
        // After 200 goes out, the new updater is the sole writer of state.json: log only on failure here; the new updater
        // verifies and heals selfNetwork (and owns any problem report) once this process stops.
        await beforeNetworkSwap?.();
        try {
          await attachSelfNetwork(d, true);
        } catch (e) {
          console.error(`[updater] attaching network alias after handover failed after ${NETWORK_ATTACH_ATTEMPTS} attempts: ${e instanceof Error ? e.message : String(e)}`);
        }
        resolve("called");
      },
    };
  });
  if (outcome === "error") {
    await docker.remove(nextName).catch(() => undefined);
    return giveUp("The hand-over to the new updater failed, so it was removed and the current updater keeps running.");
  }
  if (outcome === "timeout") {
    await docker.remove(nextName).catch(() => undefined);
    return giveUp("The new updater did not report in within 60 seconds, so it was removed and the current updater keeps running.");
  }
  return "handed-over";
}

function failed(d: MoveDeps, pending: unknown, why: string): "failed" {
  const text = `Updater update failed: ${why} Nothing live is affected.`;
  if (pending) d.state.fail({ code: "updater_update_failed", message: `${text} The move that needed the newer updater was not started.` });
  else d.state.finish("done", text, "problem", { nextUpdater: null });
  return "failed";
}

/**
 * BOS-4820: an updater made by an older release has no Compose labels, so `up -d` tries to make a second one. It replaces itself
 * once with the same image; RELABEL_FROM on the replacement stops a second go where the labels don't stick. Run it last: after
 * "handed-over" this process is about to exit.
 */
export async function healComposeLabels(d: MoveDeps, tried: { done: boolean }): Promise<"skipped" | "ok" | "handed-over" | "failed"> {
  if (!isSwap(d)) return "skipped";
  const { cfg, docker, state, gate } = d;
  if (tried.done || !gate || !cfg.swap.composeProject) return "skipped";
  const info = await docker.inspectOurs(cfg.swap.selfName).catch(() => null);
  if (!info) return "skipped";
  // Read after the await: an Install may have started while Docker answered.
  const stage = state.get().stage;
  if (stage !== "idle" && stage !== "done" && stage !== "failed" && stage !== "rolled-back") return "skipped";
  if (info.Config.Labels?.["com.docker.compose.config-hash"]) return "ok";
  const digest = digestOfInfo(info);
  if (!digest) return "skipped";
  tried.done = true;
  if (cfg.rawEnv[RELABEL_FROM]) {
    console.error("[updater] this updater still has no Compose labels after being remade once, so `docker compose up -d` may report its name as already in use");
    return "skipped";
  }
  console.log("[updater] remaking itself once with Compose's labels, so `docker compose up -d` keeps working");
  return handOver(d, gate, { version: updaterVersion(d), digest, relabelFrom: info.Id }, null);
}

/**
 * UPDATER_IS_NEXT stays on a container for life, so a restart while its own replacement waits looks like a take-over, and it would
 * ask itself to hand over before it listens, for ever. The hostname of an updater container is the start of its id.
 */
export async function hasOwnName(d: Pick<MoveDeps, "cfg" | "docker">, hostname: string): Promise<boolean> {
  if (!d.cfg.swap || !hostname) return false;
  const holder = await d.docker.inspectOurs(d.cfg.swap.selfName).catch(() => null);
  return !!holder && holder.Id.startsWith(hostname);
}

/**
 * Compose counts a stopped `<name>-old` as a second updater, and `up -d` then removes the new one and keeps the old, so it goes
 * once it has exited. Never stops a running one.
 */
export async function removeStoppedOldUpdater(d: Pick<MoveDeps, "cfg" | "docker" | "clock">, opts: { waitForOld?: boolean } = {}): Promise<"skipped" | "removed" | "failed"> {
  const sw = d.cfg.swap;
  if (!sw) return "skipped";
  if (opts.waitForOld) await waitForOldUpdaterExit(d);
  const oldName = `${sw.selfName}${OLD_SUFFIX}`;
  try {
    const info = await d.docker.inspectOurs(oldName);
    if (!info || info.State.Running !== false) return "skipped";
    await d.docker.remove(oldName);
    return "removed";
  } catch (e) {
    console.error(`[updater] could not remove ${oldName}: ${e instanceof Error ? e.message : String(e)}`);
    return "failed";
  }
}

/** The new updater's side: after its own checks, ask the old one to hand over. Retries until the deadline. */
export async function callHandover(cfg: Config & { swap: NonNullable<Config["swap"]> }, key: string, digest: string, deadlineMs: number, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)), request = postHandover): Promise<boolean> {
  const end = Date.now() + deadlineMs;
  for (;;) {
    if (await request(cfg.swap.selfName, cfg.port, key, digest)) return true;
    if (Date.now() >= end) return false;
    await sleep(2_000);
  }
}

export const postHandover = (host: string, port: number, key: string, digest: string): Promise<boolean> =>
  new Promise((resolve) => {
    const body = JSON.stringify({ digest });
    const req = http.request({ host, port, method: "POST", path: "/handover", timeout: 20_000, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "content-length": Buffer.byteLength(body), connection: "close" } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode === 200));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
    req.end(body);
  });

export type { SwapReady };
