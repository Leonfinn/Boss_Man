// The process-wide safety net (BOS-4031). Node ends the process on a promise rejection nobody handles; on 8 Dec one
// database timeout in a background loop did exactly that and the server stayed down for 12 hours. Every known
// fire-and-forget path catches its own errors (background.ts safeLoop/createBackground, and the sweep listed on
// BOS-4031); this guard is for the one someone misses next: it logs the rejection at error level (so the error
// buffer counts it and a repeat raises the usual card) and keeps serving. A synchronous uncaught exception still
// ends the process, as Node's default: state may be half-written there, and restarting is the host's job (BOS-4025).

export type RejectionLog = (err: unknown) => void;

/** Installs the guard once; returns setLog so main.ts can switch from console to the app logger once it exists. */
export function installRejectionGuard(initial: RejectionLog = consoleLog) {
  let log = initial;
  const onRejection = (reason: unknown) => {
    try {
      log(reason);
    } catch {
      consoleLog(reason);
    }
  };
  process.on("unhandledRejection", onRejection);
  return {
    setLog: (next: RejectionLog) => void (log = next),
    uninstall: () => void process.off("unhandledRejection", onRejection),
  };
}

function consoleLog(err: unknown) {
  console.error(`boss-man: unhandled rejection (kept running): ${(err as Error)?.stack ?? String(err)}`);
}
