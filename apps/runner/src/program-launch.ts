// BOS-4449 (DR-098 section 9.1): every agent program starts from a file no command can read. The kernel marks a process
// "not dumpable" when its program file is unreadable to its user, and then no other process of that user (an agent's
// command) can open its /proc/<pid>/environ or memory, where the model login sits. In the runner image (WITH_HARNESS=1):
// - OpenCode's program and Codex's native programs are root-owned and mode 0111, under /usr/local/lib/bossman, where every
//   folder up to / is root's, so no command can change, rename or replace them (Jane, finding A);
// - the two Node adapters (claude-agent-acp, codex-acp) start through a root-owned execute-only copy of Node, so the adapter
//   process, which holds the login in its environment too, is not dumpable either. They start with --disable-sigusr1: Node
//   otherwise opens its debugger on localhost when any process of the same user sends it SIGUSR1, and the debugger reads the
//   adapter's environment and runs code in it whatever /proc refuses (Jane, round 1). codex-acp starts Codex's native program
//   directly (CODEX_PATH), not through Codex's own Node launcher (codex.js), which it would start with process.execPath and
//   no flags, so a second, signal-open Node holding the login never runs;
// - Claude Code's program in the pack is made 0111 by the pack installer (claude-pack.ts); the runner mounts the pack read-only.
// The runner never sets a mode at start: it only starts the programs from these fixed paths, never by a bare name on PATH.
import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import path from "node:path";

/** The root-owned folder the image puts the hardened programs in. */
export const HARDENED_ROOT = "/usr/local/lib/bossman";
/** The private, execute-only Node that starts the Node adapters (124.7 MB per architecture). */
export const PRIVATE_NODE = path.join(HARDENED_ROOT, "node-private", "node");
/** The private, execute-only POSIX shell that runs OpenCode's command-env wrapper (BOS-5032). */
export const PRIVATE_SH = path.join(HARDENED_ROOT, "sh-private", "sh");
/** OpenCode's command-env wrapper on a hardened image: same script, started through PRIVATE_SH so /proc/<pid>/environ stays refused until exec. */
export const HARDENED_STRIP_ENV_SHELL = path.join(HARDENED_ROOT, "strip-env-shell.sh");
/** OpenCode's own program: npm's install of opencode-ai under the hardened prefix (its postinstall links the platform binary here). */
export const OPENCODE_PROGRAM = path.join(HARDENED_ROOT, "opencode", "lib", "node_modules", "opencode-ai", "bin", "opencode.exe");
/** Codex's native program for this architecture: a root-owned link the image makes to the 0111 file in the runner's install. */
export const CODEX_PROGRAM = path.join(HARDENED_ROOT, "codex");
/** Set by the image when it was built with WITH_HARNESS=1 and so holds the hardened programs. */
export const HARDENED_ENV = "BOSSMAN_HARDENED_PROGRAMS";
/** Node's switch that keeps SIGUSR1 from opening its debugger (Node 22.14 and later; the image's Node is newer). */
export const NO_SIGNAL_DEBUGGER = "--disable-sigusr1";
/**
 * BOS-4628: flags Node starts every runner entry point with (`node --disable-sigusr1 --import tsx <entry>`).
 * One Node process (no tsx CLI wrapper, which is a second Node without the switch), and no NODE_OPTIONS
 * (which check jobs and a project's older Node would inherit).
 */
export const RUNNER_NODE_FLAGS = [NO_SIGNAL_DEBUGGER, "--import", "tsx"] as const;
/** Line logged to stderr when a runner entry point receives and ignores SIGUSR1 (BOS-4628). */
export const SIGUSR1_IGNORED_LINE = "[runner] debugger signal ignored";

/** How a hardened runner starts the agent programs. Null: a dev checkout or a test, which starts them as before. */
export type ProgramLaunch = { privateNode: string; opencode: string; codex?: string; stripEnvShell?: string };

/** The hardened launch when the image says it has one (BOSSMAN_HARDENED_PROGRAMS=1), else null. */
export function programLaunchFromEnv(env: NodeJS.ProcessEnv = process.env): ProgramLaunch | null {
  return env[HARDENED_ENV] === "1"
    ? { privateNode: PRIVATE_NODE, opencode: OPENCODE_PROGRAM, codex: CODEX_PROGRAM, stripEnvShell: HARDENED_STRIP_ENV_SHELL }
    : null;
}

/**
 * The names the kernel gives the agent program's process (its /proc/<pid>/comm: the started file's name, cut to 15 bytes),
 * which the start-up check uses to tell the program from anything else the adapter has started (a fork that has not exec'd
 * yet, a tool server, git). Claude's adapter starts CLAUDE_CODE_EXECUTABLE (the pack's link `claude`, or claude.exe); Codex's
 * starts CODEX_PATH. OpenCode is its own adapter: none.
 */
export function programProcessNames(agentKind: string, env: NodeJS.ProcessEnv): string[] {
  const comm = (file: string) => path.basename(file).slice(0, 15);
  if (agentKind === "claude") return [...new Set(["claude", "claude.exe", ...(env.CLAUDE_CODE_EXECUTABLE ? [comm(env.CLAUDE_CODE_EXECUTABLE)] : [])])];
  if (agentKind === "codex") return [...new Set(["codex", ...(env.CODEX_PATH ? [comm(env.CODEX_PATH)] : [])])];
  return [];
}

/** The plain message a run ends with when the image's hardened programs are missing (BOS-4449). */
export const HARDENED_MISSING =
  "This run didn't start because this runner is missing the protected copy of an agent program, so the program's login could be read by the agent's own commands. Press Build and update runners in Settings → Server and runner → Updates.";

/**
 * The command that starts an agent kind's adapter (BOS-4449). Without a hardened launch it is the adapter itself, as before.
 * With one: OpenCode is its own adapter and starts from its fixed program path; Claude's and Codex's adapters are Node scripts
 * and start as `<private node> --disable-sigusr1 <script>`, the script's real path (no link left for anyone to swap). Codex's
 * adapter also gets `env.CODEX_PATH`, the real path of Codex's native program, so it starts that program directly. A missing
 * private Node or program throws HARDENED_MISSING: never a fallback to the readable system Node or a name found on PATH.
 * nodeOptions: what the Node that runs the adapter needs on either launch (the hook Codex's adapter starts behind, BOS-4629).
 */
export function adapterCommand(agentKind: string, adapterBin: string, args: string[], launch: ProgramLaunch | null, nodeOptions: string[] = []): { bin: string; args: string[]; env?: Record<string, string> } {
  if (!launch && nodeOptions.length) return { bin: process.execPath, args: [...nodeOptions, adapterBin, ...args] };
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
    if (launch.stripEnvShell && !runnable(launch.stripEnvShell)) {
      throw new Error(`${HARDENED_MISSING} Details: no protected OpenCode command wrapper at ${launch.stripEnvShell}.`);
    }
    return { bin: launch.opencode, args };
  }
  if (!runnable(launch.privateNode)) throw new Error(`${HARDENED_MISSING} Details: no private Node at ${launch.privateNode}.`);
  if (!existsSync(adapterBin)) throw new Error(`${HARDENED_MISSING} Details: no ${agentKind} adapter at ${adapterBin}.`);
  // The switch goes first: the canary reads it from the options before the first argument that isn't one.
  const command = { bin: launch.privateNode, args: [NO_SIGNAL_DEBUGGER, ...nodeOptions, realpathSync(adapterBin), ...args] };
  if (agentKind !== "codex") return command;
  const codex = launch.codex ?? CODEX_PROGRAM;
  if (!existsSync(codex) || !runnable(codex)) throw new Error(`${HARDENED_MISSING} Details: no Codex program at ${codex}.`);
  return { ...command, env: { CODEX_PATH: realpathSync(codex) } };
}
