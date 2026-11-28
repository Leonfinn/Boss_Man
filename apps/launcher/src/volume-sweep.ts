// Removes Boss Man's own unused anonymous Docker volumes (BOS-2926), so a leak of them can't fill the disk unseen.
// Ownership is proved, never guessed: a volume goes only if it is
//   1. unused (Docker's "dangling" list: no container, running or stopped, mounts it),
//   2. anonymous (its name is Docker's 64-character hex id, so a named volume such as the database or the Claude pack never matches), and
//   3. labelled as this stack's: the compose project this launcher runs in, or this stack's `boss-man.stack` label.
// Another app's volumes carry neither label and are left alone. Docker refuses to remove one a container uses.
// This is a safety net, not the fix. The real fix is `v=1` on container removal and the tmpfs mounts on the pack installer.
// Docker does not copy a container's labels onto the anonymous volumes an image's VOLUME lines create, so volumes made
// before that fix usually carry no label and this sweep will not match them; clearing those is a separate ticket.
import type { dockerClient } from "./docker.js";

type Docker = Pick<ReturnType<typeof dockerClient>, "unusedVolumes" | "removeVolume">;

export const ANONYMOUS_VOLUME = /^[0-9a-f]{64}$/;
export const COMPOSE_PROJECT_LABEL = "com.docker.compose.project";
export const STACK_VOLUME_LABEL = "boss-man.stack";

export type VolumeOwner = { composeProject?: string; stack?: string };

export async function sweepOwnVolumes(docker: Docker, owner: VolumeOwner): Promise<string[]> {
  if (!owner.composeProject && !owner.stack) return []; // nothing proves ownership: remove nothing
  const removed: string[] = [];
  for (const v of await docker.unusedVolumes()) {
    if (!ANONYMOUS_VOLUME.test(v.Name)) continue;
    const l = v.Labels ?? {};
    const ours = (!!owner.composeProject && l[COMPOSE_PROJECT_LABEL] === owner.composeProject) || (!!owner.stack && l[STACK_VOLUME_LABEL] === owner.stack);
    if (ours && (await docker.removeVolume(v.Name))) removed.push(v.Name);
  }
  return removed;
}
