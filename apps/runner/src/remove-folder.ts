// BOS-4641: removes one folder an agent (or a branch's own code) could write in: a ticket's copy, a review copy, a check
// job's clone, a kept scratch. A process left behind can swap something inside for a link while the removal walks it, so
// the removal is held to that one folder by the Landlock fence. The fence and its `rm` are BOS-3475's (agent-history.ts):
// nothing here makes a second one. This adds only what taking away a whole folder needs:
//
// - The folder is first moved, in one step, to a name only the runner uses. Its place is free at once, so a new copy made
//   there while the old one is still going is never caught by the removal.
// - The fence covers what is inside the folder, not the folder that holds it, so the kernel refuses `rm` the last step:
//   taking the emptied folder off its parent. The runner does that itself with rmdir, which takes one empty folder, never
//   follows a link and never goes deeper. So success is "the folder is gone", not rm's exit code.
//
// On a host whose kernel can't fence, agents run as the runner's user with no fence at all, so the removal runs in the
// runner's own process, as it always did: it reaches nothing they couldn't already.
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, rmdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fencedRemover, inProcessRemover, type Remover } from "./agent-history.js";

export interface RemoveFolderOptions {
  /** Whether this host can fence (the runner's start-up test). False: removed in the runner's own process. */
  fenced: boolean;
  /** A folder on the same disk only the runner writes in: the folder waits here while it goes, and the hourly clean-up takes what a crash leaves. */
  asideRoot: string;
  /** For the tests: the removal that runs in the fence. */
  remove?: Remover;
}

/** The start-up log line that says which way this host's clean-up works, so a host that can't fence is never a silent case. */
export const cleanUpFenceLine = (fenced: boolean) =>
  fenced
    ? "workspace clean-up: on, each removal fenced to the folder it removes"
    : "workspace clean-up: on, but not fenced, because this machine's kernel can't fence programs; folders are still removed at the same times";

const there = (p: string) => lstatSync(p, { throwIfNoEntry: false });
const text = (err: unknown) => String((err as Error)?.message ?? err);

/**
 * Removes `target` and everything in it. Resolves with null when it is gone (or was never there), else with what went wrong.
 * Never rejects, and never falls back to an unfenced removal on a host that can fence.
 */
export async function removeFolder(target: string, opts: RemoveFolderOptions): Promise<string | null> {
  try {
    const st = there(target);
    if (!st) return null;
    if (!opts.fenced) return await inProcessRemover(path.dirname(target), [target]);
    // A link or a plain file: only that one entry goes, never what a link points at.
    if (!st.isDirectory()) {
      rmSync(target, { force: true });
      return null;
    }
    const dir = moveAside(target, opts.asideRoot);
    const error = await (opts.remove ?? fencedRemover())(dir, [dir]);
    try {
      rmdirSync(dir);
    } catch (err) {
      // Gone already: a clean-up pass and a release can meet on the same leftover.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return error ?? text(err);
    }
    return null;
  } catch (err) {
    return text(err);
  }
}

/** Where the folder is removed from: its new name under asideRoot, or where it stood when it is there already or can't be moved. */
function moveAside(target: string, asideRoot: string): string {
  if (path.dirname(path.resolve(target)) === path.resolve(asideRoot)) return target;
  const dir = path.join(asideRoot, `removing-${randomUUID()}`);
  try {
    mkdirSync(asideRoot, { recursive: true });
    renameSync(target, dir);
    return dir;
  } catch {
    return target; // another disk, or a folder its agent made read-only: the fence holds the removal to it where it stands
  }
}
