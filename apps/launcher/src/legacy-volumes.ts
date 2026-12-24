// One-off clear of the old unlabelled orphan volumes (BOS-2936). The hourly sweep (volume-sweep.ts) only removes volumes carrying
// this stack's label, and the volumes the Claude pack installer leaked before BOS-2926 carry none, so it cannot prove they are ours.
// This module proves it another way, and keeps anything it cannot prove. A volume is cleared only if ALL of these hold:
//   1. unused: Docker's "dangling" list (no container, running or stopped, mounts it);
//   2. anonymous and bare: a 64-hex name and no label at all (a labelled volume belongs to the sweep or to another app);
//   3. its contents equal what the runner image itself holds at one of the image's four VOLUME paths. Docker fills an anonymous volume from
//      the image folder it covers, so a volume that came from this image looks exactly like that folder. A throwaway container from the
//      runner image reads it read-only, with no network and no capability, and answers by exit code (0 match, 10 no match);
//   4. it was made together with three others: one installer run makes exactly four volumes within a few seconds, one per VOLUME path.
// The command is a dry run unless given the plan id the owner approved: `--approve <id>` recomputes the plan and refuses if its id differs,
// so nothing the owner has not seen can go. Docker still refuses a volume that is in use, and nothing is forced.
import { createHash } from "node:crypto";
import type { dockerClient } from "./docker.js";
import { LOG_CONFIG } from "./spec.js";
import { ANONYMOUS_VOLUME } from "./volume-sweep.js";

type Docker = Pick<ReturnType<typeof dockerClient>, "unusedVolumes" | "volumeSizes" | "removeVolume" | "create" | "start" | "wait" | "remove">;

/** The runner image's VOLUME lines (apps/runner/Dockerfile). */
export const IMAGE_VOLUME_PATHS = ["/home/node/workspaces", "/home/node/runner-data", "/home/node/.claude", "/home/node/.local/share/opencode"];
/** One installer run makes its four volumes within this window. */
export const GROUP_WINDOW_MS = 5_000;
export const GROUP_SIZE = IMAGE_VOLUME_PATHS.length;
/** The label Docker itself puts on every anonymous volume (Docker 23 and later). */
export const DOCKER_ANONYMOUS_LABEL = "com.docker.volume.anonymous";
export const PROBE_MATCH = 0;
export const PROBE_NO_MATCH = 10;

/** The probe script: compares the volume's sorted entry list (mounted at /probe) with the image's own list at each VOLUME path. */
export const PROBE_SCRIPT = `ls -A /probe >/dev/null 2>&1 || exit 11; v=$(ls -A /probe | sort | tr '\\n' '/'); for p in ${IMAGE_VOLUME_PATHS.map((p) => `'${p}'`).join(" ")}; do i=$(ls -A "$p" 2>/dev/null | sort | tr '\\n' '/'); if [ "$v" = "$i" ]; then exit ${PROBE_MATCH}; fi; done; exit ${PROBE_NO_MATCH}`;

export const probeSpec = (image: string, volume: string) => ({
  Image: image,
  User: "1000:1000",
  Entrypoint: ["sh", "-c", PROBE_SCRIPT],
  Cmd: [],
  Labels: { "boss-man.volume-probe": "1" },
  HostConfig: {
    // Read-only mount of the one volume under test; no network, no capability, no new privileges.
    Mounts: [{ Type: "volume", Source: volume, Target: "/probe", ReadOnly: true }],
    NetworkMode: "none",
    CapDrop: ["ALL"],
    CapAdd: [],
    SecurityOpt: ["no-new-privileges:true"],
    Privileged: false,
    Devices: [],
    Memory: 256 * 1024 ** 2,
    PidsLimit: 64,
    LogConfig: LOG_CONFIG,
    RestartPolicy: { Name: "no" },
  },
});

export type Proven = { name: string; createdAt: string; bytes: number | null; proof: string };
export type Kept = { name: string; reason: string };
export type LegacyPlan = { id: string; proven: Proven[]; kept: Kept[]; totalBytes: number };

/** Same names in, same id out: the owner approves the id, and the delete step refuses any other list. */
export const planId = (names: string[]): string => createHash("sha256").update([...names].sort().join("\n")).digest("hex").slice(0, 16);

export async function planLegacyVolumes(docker: Docker, image: string, probeName = (v: string) => `boss-man-volprobe-${v.slice(0, 12)}`): Promise<LegacyPlan> {
  const kept: Kept[] = [];
  const candidates: { name: string; createdAt: string; ms: number }[] = [];
  for (const v of await docker.unusedVolumes()) {
    if (!ANONYMOUS_VOLUME.test(v.Name)) continue; // named volumes are never listed, not even as kept: they are not in question
    // Docker 23+ stamps every anonymous volume with its own marker label; that one is not an owner's label. Any other label keeps it.
    if (v.Labels && Object.keys(v.Labels).some((k) => k !== DOCKER_ANONYMOUS_LABEL)) {
      kept.push({ name: v.Name, reason: "has a label (the hourly sweep or another app owns it)" });
      continue;
    }
    const ms = Date.parse(v.CreatedAt ?? "");
    if (!Number.isFinite(ms)) {
      kept.push({ name: v.Name, reason: "no creation time to group it by" });
      continue;
    }
    candidates.push({ name: v.Name, createdAt: v.CreatedAt as string, ms });
  }
  const matched: typeof candidates = [];
  for (const c of candidates) {
    if ((await probe(docker, image, c.name, probeName(c.name))) === PROBE_MATCH) matched.push(c);
    else kept.push({ name: c.name, reason: "contents do not match any folder the runner image declares as a volume" });
  }
  matched.sort((a, b) => a.ms - b.ms);
  const groups: (typeof matched)[] = [];
  for (const m of matched) {
    const last = groups.at(-1);
    if (last && m.ms - (last.at(-1)?.ms ?? 0) <= GROUP_WINDOW_MS) last.push(m);
    else groups.push([m]);
  }
  const sizes = groups.some((g) => g.length === GROUP_SIZE) ? await docker.volumeSizes().catch(() => ({}) as Record<string, number>) : {};
  const proven: Proven[] = [];
  for (const g of groups) {
    if (g.length !== GROUP_SIZE) {
      for (const m of g) kept.push({ name: m.name, reason: `matches the image, but was made in a group of ${g.length}, not one installer run's ${GROUP_SIZE}` });
      continue;
    }
    for (const m of g) proven.push({ name: m.name, createdAt: m.createdAt, bytes: sizes[m.name] ?? null, proof: `unused, no label, contents equal an image volume folder, made with 3 others within ${GROUP_WINDOW_MS / 1000}s` });
  }
  proven.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name));
  return { id: planId(proven.map((p) => p.name)), proven, kept, totalBytes: proven.reduce((n, p) => n + (p.bytes ?? 0), 0) };
}

/** Runs the throwaway reader on one volume and returns its exit code; any failure counts as "no match" so the volume is kept. */
async function probe(docker: Docker, image: string, volume: string, name: string): Promise<number | null> {
  let id: string | null = null;
  try {
    id = await docker.create(name, probeSpec(image, volume));
    await docker.start(id);
    const { stopped, exitCode } = await docker.wait(id, 60_000);
    return stopped ? exitCode : null;
  } catch {
    return null;
  } finally {
    if (id) await docker.remove(id).catch(() => undefined);
  }
}

export type ClearResult = { dryRun: boolean; plan: LegacyPlan; removed: string[]; refused?: string };

/** Dry run when `approvedId` is missing. With one, removes the plan's volumes only if today's plan has that same id. */
export async function clearLegacyVolumes(docker: Docker, image: string, approvedId?: string): Promise<ClearResult> {
  const plan = await planLegacyVolumes(docker, image);
  if (!approvedId) return { dryRun: true, plan, removed: [] };
  if (approvedId !== plan.id) return { dryRun: false, plan, removed: [], refused: `The approved plan ${approvedId} is not today's plan ${plan.id}: nothing removed. Run the dry run again and ask for approval of the new list.` };
  const removed: string[] = [];
  for (const p of plan.proven) if (await docker.removeVolume(p.name)) removed.push(p.name);
  return { dryRun: false, plan, removed };
}

const mb = (n: number) => `${(n / 1024 ** 2).toFixed(1)} MB`;
/** The text the command prints: counts and sizes first, then every volume with its proof, then what was kept and why. */
export function renderResult(r: ClearResult): string {
  const l = [`Plan ${r.plan.id}: ${r.plan.proven.length} volumes proven Boss Man's (${mb(r.plan.totalBytes)}), ${r.plan.kept.length} kept.`];
  if (r.dryRun) l.push("Dry run: nothing was removed.");
  else if (r.refused) l.push(r.refused);
  else l.push(`Removed ${r.removed.length} of ${r.plan.proven.length}; ${r.plan.proven.length - r.removed.length} were in use or already gone.`);
  for (const p of r.plan.proven) l.push(`CLEAR ${p.name} ${p.createdAt} ${p.bytes === null ? "size unknown" : mb(p.bytes)}: ${p.proof}`);
  for (const k of r.plan.kept) l.push(`KEEP  ${k.name}: ${k.reason}`);
  return l.join("\n");
}
