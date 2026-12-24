// BOS-4212: Mutual exclusion coordinator between settle/auto-install and watchman recovery.
// Guarantees settle (firstStart, reconcile, converge, installPinned, relinkServer) and watch.tick()
// never overlap on server containers, without risking deadlocks.
import type { Watchman } from "./watch.js";

export type CoordinatorWatch = Pick<Watchman, "tick" | "waitIdle" | "isRecovering">;

export type UpdaterCoordinatorOptions = {
  /** Runs one settle pass. Called only after any in-flight watch tick/recovery has become idle. */
  runSettle: (atStart: boolean, markInitialReady: () => void) => Promise<void>;
  /** Optional watchman handle (present on swap-enabled installs). */
  watch?: CoordinatorWatch;
  /** Whether initial firstStart is already satisfied (true when swap is disabled). */
  initialReady?: boolean;
};

export function createUpdaterCoordinator(opts: UpdaterCoordinatorOptions) {
  let settling = false;
  let firstStartDone = opts.initialReady ?? false;

  const isBusy = () => settling;
  const isInitialReady = () => firstStartDone;
  const markInitialReady = () => {
    firstStartDone = true;
  };

  async function settle(atStart: boolean): Promise<void> {
    // A tick that fires while the previous settle still waits is skipped.
    if (settling) return;
    // Mark settling BEFORE awaiting watch.waitIdle(), so no new watch tick starts a recovery meanwhile. A recovery already under way
    // runs to its end first: this routine pass comes every 5 minutes, and cutting one short would leave the server down for longer.
    settling = true;
    try {
      await opts.watch?.waitIdle();
      await opts.runSettle(atStart, markInitialReady);
    } finally {
      if (atStart) firstStartDone = true;
      settling = false;
    }
    if (atStart && opts.watch) {
      await opts.watch.tick();
    }
  }

  async function watchTick(): Promise<void> {
    if (!opts.watch) return;
    await opts.watch.tick();
  }

  return {
    isBusy,
    isInitialReady,
    settle,
    watchTick,
  };
}
