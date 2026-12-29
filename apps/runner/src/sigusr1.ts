// BOS-4628: defence-in-depth SIGUSR1 listener imported first by every runner entry point (main,
// claude-pack-main, canary-main, fence-probe-main), ahead of the check-worker branch in main.ts.
// On Node 22.24+, --disable-sigusr1 keeps SIGUSR1 blocked at the OS level so it neither opens a
// debugger nor terminates Node. Registering a no-op listener also ensures a future Node version
// that leaves SIGUSR1 unblocked at SIG_DFL (or a local dev run without --disable-sigusr1) will not
// terminate the runner (and every live run) or open a debugger on SIGUSR1. Logs to stderr if ever
// invoked so JSON-stdout entry points (canary-main, fence-probe-main) stay valid JSON.
import { RUNNER_NODE_FLAGS, SIGUSR1_IGNORED_LINE } from "./program-launch.js";

export { RUNNER_NODE_FLAGS, SIGUSR1_IGNORED_LINE };

let installed = false;

/** Installs the no-op SIGUSR1 listener once for this process. */
export function ignoreSigusr1(log: (line: string) => void = (line) => console.error(line)): void {
  if (installed) return;
  installed = true;
  process.on("SIGUSR1", () => log(SIGUSR1_IGNORED_LINE));
}

ignoreSigusr1();
