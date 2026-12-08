// Pulls an image by digest from this install's registry, with retries, and reads the digest back (design section 3).
// Nothing here chooses WHICH image: the references come from the verified release.json.
import { UpdaterError, type Arch } from "./config.js";
import { DockerError, type Docker } from "./docker.js";
import { DIGEST_RE } from "./schema.js";

export type PullOptions = { retries?: number; delaysMs?: number[]; sleep?: (ms: number) => Promise<void>; arch: Arch };

/** 5 tries, growing delays (registries rate-limit). The delays are injected so tests never wait. */
export const DEFAULT_DELAYS_MS = [2_000, 5_000, 15_000, 30_000];

export const imageRef = (registry: string, name: string, digest: string) => `${registry}/${name}@${digest}`;

/** The technical detail goes to the updater's log (the container's output); the owner reads only the plain sentence. */
const logDetail = (m: string) => console.error(`[updater] ${m}`);

const DAMAGED_RELEASE = "The release's information file is damaged, so nothing was changed.";
const PULL_FAILED = "Boss Man couldn't download part of the new version. Nothing was changed. Check this machine can reach the internet, then try again.";
const DIGEST_MISMATCH = "What was downloaded didn't match the signed release, so it was deleted and the update stopped. Nothing was changed. Try again; if it happens twice, tell support.";
const WRONG_ARCH = "The new version isn't built for this machine's processor, so it was deleted and the update stopped. Nothing was changed. Tell support.";

/** BOS-2925: the tag every pulled release image gets. A tagged image is never taken by the prune, whatever its build date. */
export const CURRENT_TAG = "current";

/** Tags each pulled image `<registry>/<name>:current`. The tag moves to the next release's image when it is pulled. */
export async function tagCurrentImages(docker: Docker, registry: string, images: { name: string; digest: string }[]): Promise<void> {
  for (const { name, digest } of images) {
    try {
      await docker.tagImage(imageRef(registry, name, digest), `${registry}/${name}`, CURRENT_TAG);
    } catch (e) {
      logDetail(`could not mark the downloaded ${name} image to keep: ${e instanceof Error ? e.message.slice(0, 200) : "unknown error"}`);
      throw new UpdaterError("tag_failed", PULL_FAILED);
    }
  }
}

export async function pullByDigest(docker: Docker, registry: string, name: string, digest: string, opts: PullOptions): Promise<void> {
  if (!DIGEST_RE.test(digest)) throw new UpdaterError("bad_release", DAMAGED_RELEASE);
  const ref = imageRef(registry, name, digest);
  const tries = opts.retries ?? 5;
  const delays = opts.delaysMs ?? DEFAULT_DELAYS_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let last: unknown;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      await docker.pull(ref);
      last = undefined;
      break;
    } catch (e) {
      last = e;
      // A refusal from the allow-list or a missing image will not get better by waiting.
      if (e instanceof UpdaterError || (e instanceof DockerError && /not found|manifest unknown|unauthorized|denied/i.test(e.message))) break;
      if (attempt < tries) await sleep(delays[Math.min(attempt - 1, delays.length - 1)] ?? 0);
    }
  }
  if (last) {
    logDetail(`could not download ${name} from the registry: ${last instanceof Error ? last.message : "unknown error"}`);
    throw new UpdaterError("pull_failed", PULL_FAILED);
  }
  // Read the digest back: pulling by digest is self-checking, and this proves the daemon holds exactly that content.
  const info = await docker.imageInfo(ref);
  const holds = info?.RepoDigests?.some((d) => d === ref) ?? false;
  if (!info || !holds) {
    if (info) await docker.removeImage(info.Id).catch(() => undefined);
    logDetail(`after downloading ${name}, the registry's copy did not have the digest the signed release names (expected ${digest}, got ${info?.RepoDigests?.join(", ") ?? "none"})`);
    throw new UpdaterError("digest_mismatch", DIGEST_MISMATCH);
  }
  if (info.Architecture && info.Architecture !== opts.arch) {
    await docker.removeImage(info.Id).catch(() => undefined);
    logDetail(`after downloading ${name}, the image was built for ${info.Architecture}, not this machine (${opts.arch})`);
    throw new UpdaterError("digest_mismatch", WRONG_ARCH);
  }
}
