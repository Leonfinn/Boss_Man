// BOS-4449 (DR-098 section 9.1): every agent program starts from a file no command can read. The kernel marks a process
// "not dumpable" when its program file is unreadable to its user, and then no other process of that user (an agent's
// command) can open its /proc/<pid>/environ or memory, where the model login sits. In the runner image (WITH_HARNESS=1):
// - OpenCode's program and Codex's native programs are root-owned and mode 0111, under /usr/local/lib/bossman, where every
//   folder up to / is root's, so no command can change, rename or replace them (Jane, finding A);
// - the two Node adapters (claude-agent-acp, codex-acp) start through a root-owned execute-only copy of Node, so the adapter
//   process, which holds the login in its environment too, is not dumpable either (Codex's own launcher, codex.js, is started
//   by codex-acp with process.execPath, so it runs under the same private Node);
// - Claude Code's program in the pack is made 0111 by the pack installer (claude-pack.ts); the runner mounts the pack read-only.
// The runner never sets a mode at start: it only starts the programs from these fixed paths, never by a bare name on PATH.
import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import path from "node:path";

/** The root-owned folder the image puts the hardened programs in. */
export const HARDENED_ROOT = "/usr/local/lib/bossman";
/** The private, execute-only Node that starts the Node adapters (124.7 MB per architecture). */
export const PRIVATE_NODE = path.join(HARDENED_ROOT, "node-private", "node");
/** OpenCode's own program: npm's install of opencode-ai under the hardened prefix (its postinstall links the platform binary here). */
export const OPENCODE_PROGRAM = path.join(HARDENED_ROOT, "opencode", "lib", "node_modules", "opencode-ai", "bin", "opencode.exe");
/** Set by the image when it was built with WITH_HARNESS=1 and so holds the hardened programs. */
export const HARDENED_ENV = "BOSSMAN_HARDENED_PROGRAMS";

/** How a hardened runner starts the agent programs. Null: a dev checkout or a test, which starts them as before. */
export type ProgramLaunch = { privateNode: string; opencode: string };

/** The hardened launch when the image says it has one (BOSSMAN_HARDENED_PROGRAMS=1), else null. */
export function programLaunchFromEnv(env: NodeJS.ProcessEnv = process.env): ProgramLaunch | null {
  return env[HARDENED_ENV] === "1" ? { privateNode: PRIVATE_NODE, opencode: OPENCODE_PROGRAM } : null;
}

/** The plain message a run ends with when the image's hardened programs are missing (BOS-4449). */
export const HARDENED_MISSING =
  "This run didn't start because this runner is missing the protected copy of an agent program, so the program's login could be read by the agent's own commands. Press Build and update runners in Settings → Server and runner → Updates.";

/**
 * The command that starts an agent kind's adapter (BOS-4449). Without a hardened launch it is the adapter itself, as before.
 * With one: OpenCode is its own adapter and starts from its fixed program path; Claude's and Codex's adapters are Node scripts
 * and start as `<private node> <script>`, the script's real path (no link left for anyone to swap). A missing private Node or
 * program throws HARDENED_MISSING: never a fallback to the readable system Node or a name found on PATH.
 */
export function adapterCommand(agentKind: string, adapterBin: string, args: string[], launch: ProgramLaunch | null): { bin: string; args: string[] } {
  if (!launch || agentKind === "antigravity") return { bin: adapterBin, args };
  const runnable = (file: string) => {
    try {
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (agentKind === "opencode") {
    if (!runnable(launch.opencode)) throw new Error(`${HARDENED_MISSING} Details: no OpenCode program at ${launch.opencode}.`);
    return { bin: launch.opencode, args };
  }
  if (!runnable(launch.privateNode)) throw new Error(`${HARDENED_MISSING} Details: no private Node at ${launch.privateNode}.`);
  if (!existsSync(adapterBin)) throw new Error(`${HARDENED_MISSING} Details: no ${agentKind} adapter at ${adapterBin}.`);
  return { bin: launch.privateNode, args: [realpathSync(adapterBin), ...args] };
}
