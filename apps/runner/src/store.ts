// The runner's own pnpm store (BOS-568). Before this, pnpm's own install (in the image) and the runner's
// installs used a store under the node user's HOME, which is the container's root disk. The image's share
// is about 1.3 GB of packages, so the runner's installs are pointed at the shared store instead.
//
// The merge gate had a store of its own (BOS-568 review), because its check ran unfenced as the runner's own user and
// fenced agents may write the shared store. Since BOS-4700 every check runs as a check job does and installs from the
// shared store, which agents can write to: the fence, where the runner has one, is what keeps a poisoned package file
// from the runner token. Nothing installs from the gate's store any more.
import path from "node:path";

/**
 * The environment that points an install at a shared store: the runner's own, an agent's and a check's. pnpm reads the
 * store's location from `npm_config_store_dir`, so every install reaches the one store (`<dir>/vN` per pnpm major)
 * rather than a new one in HOME on the root disk.
 *
 * It also asks for hard links (BOS-3938). Left to choose, pnpm clones on a filesystem that can (ZFS, btrfs, XFS): the
 * space is shared, but each copy is a new inode, so the disk report counts it in full. A method already set in `base`
 * is kept, which is how an operator switches this off.
 */
export function storeEnv(store: string, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return { npm_config_store_dir: store, npm_config_package_import_method: base.npm_config_package_import_method || "hardlink" };
}

/** The merge gate's own store: the same kind of store, in a folder the fence never grants (see `assertSeparateStore`). */
export const gateStoreDir = (shared: string) => `${shared}-gate`;

/**
 * Refuses a gate store the shared store contains (or that contains it): pnpm links files from the store, so a
 * folder reached through the fence's write grant would let an agent change what is in the gate's store.
 */
export function assertSeparateStore(shared: string, gate: string) {
  const s = path.resolve(shared);
  const g = path.resolve(gate);
  if (g === s || g.startsWith(s + path.sep) || s.startsWith(g + path.sep)) {
    throw new Error(`the merge gate's pnpm store (${gate}) must be outside the agents' shared store (${shared})`);
  }
}
