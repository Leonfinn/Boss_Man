// BOS-4044 (measured in BOS-4037): OpenCode 1.19.x installs its plugin package inside the agent program
// itself on the first start of a config folder that has no `node_modules` (or whose lock file doesn't name
// the plugin). With no prompt at all, 7 of 7 such starts ballooned: 3.2 to 4.1 GB in 4, and 3 still climbing
// at 5, 5 and 8 GB when stopped. Every new agent has a fresh folder, so one first start could fill a runner.
// No setting switches the install off, but OpenCode skips it at once when the folder is not writable. With the
// folder made not writable the same start peaks at about 0.55 GB, and prompts and tool calls still work: the
// runner passes OpenCode's settings in OPENCODE_CONFIG_CONTENT, so nothing of ours writes there.
//
// This is a workaround for OpenCode's own behaviour, not a fix to it: re-check it whenever the OpenCode pin
// changes (scripts/opencode-soak/README.md, the fresh-start run).
//
// Three cases, one rule (leave the folder there and not writable, touch nothing inside it):
//  - a new agent: no folder yet. It is made, empty, then closed.
//  - a half-installed folder (a node_modules with no lock file, left by a start that was interrupted): closed
//    as it is. OpenCode never tries to finish it, so it never installs again.
//  - an already set-up folder: closed as it is.
import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { cleanOpencodeConfigDir, clearNonFolders } from "./protected-files.js";

export type OpencodeConfigHomeResult = {
  /** The folder OpenCode reads its global config from: `<XDG_CONFIG_HOME>/opencode`. */
  dir: string;
  /** What was there before: nothing, or a folder (OpenCode's own files in it are left alone). */
  before: "new" | "existing" | "replaced-link";
  /** False only when the runner runs as root, which ignores the mode bits: the folder is then still open to the install. */
  closed: boolean;
  /** Planted config taken out (BOS-4417), for the runner's log. */
  removed: string[];
};

/**
 * Makes `<xdgConfigHome>/opencode` exist as a real folder the agent program cannot write to.
 * `xdgConfigHome` is made when it is missing (a fresh or rebuilt runner has no `/home/node/.config`, and OpenCode would
 * then make `opencode` under it open); when it is there, the caller has already made it through real folders only.
 * The agent owns its home and could have left a link where the folder should be: chmod follows links, so a link
 * is removed (never what it points at) and the folder made new, so the runner never changes a mode elsewhere.
 */
export function prepareOpencodeConfigHome(xdgConfigHome: string, opts: { isRoot?: boolean } = {}): OpencodeConfigHomeResult {
  const removed: string[] = [];
  // BOS-4417: a link or file an agent left in the parent's place is removed itself, so it can't stop every later run.
  clearNonFolders(path.dirname(xdgConfigHome), xdgConfigHome, removed);
  mkdirSync(xdgConfigHome, { recursive: true });
  const dir = path.join(xdgConfigHome, "opencode");
  const st = lstatSync(dir, { throwIfNoEntry: false });
  let before: OpencodeConfigHomeResult["before"] = "existing";
  if (!st) before = "new";
  else if (!st.isDirectory()) {
    rmSync(dir, { force: true });
    before = "replaced-link";
  }
  if (before !== "existing") mkdirSync(dir, { mode: 0o755 });
  // BOS-4417: wipe any planted OpenCode config/plugins (preserving BOS-4044's node_modules/bun.lock/package.json) before re-closing.
  else cleanOpencodeConfigDir(xdgConfigHome, removed);
  // Read and enter, no write: OpenCode's own check for "can I write here" fails, so it skips the install.
  chmodSync(dir, 0o555);
  const isRoot = opts.isRoot ?? (typeof process.getuid === "function" && process.getuid() === 0);
  return { dir, before, closed: !isRoot, removed };
}

/** Undoes the close so a folder the runner owns (a probe's throwaway home) can be emptied and removed. Never throws. */
export function reopenOpencodeConfigHome(xdgConfigHome: string): void {
  try {
    chmodSync(path.join(xdgConfigHome, "opencode"), 0o755);
  } catch {
    // Nothing there to reopen.
  }
}
