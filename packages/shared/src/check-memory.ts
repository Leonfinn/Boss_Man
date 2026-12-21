// BOS-2217: how much memory a check machine needs for the checks it is told to run at once. One place, so the
// runner's start-up warning, the server's worker list and the worker form all use the same figure and wording.

/**
 * What one full check is planned at, in MB: Boss Man's one figure for a check's memory (BOS-4104). Measured peaks of a full
 * check of Boss Man's own code: 3.8 to 4.7 GB on a real worker (BOS-2215), 4 to 4.7 GB in BOS-4095; 5 GB is the top of that
 * rounded up. The launcher's runner sizing (RUNNER_PER_SLOT_BYTES, a copy, since its image builds only its own code), the
 * server's capacity line, the check worker's compose file and warning, the runner's start-up warning, the Settings text and
 * the guides all take it from here; packages/shared/test/check-memory-figure.test.ts and apps/launcher/test/check-figure.test.ts
 * fail when one of them differs. Update it when a new measurement (BOS-4036 records each run's peak) says otherwise.
 * It is not the stop line for one runaway check (BOSSMAN_CHECK_MEMORY_MB, 6912 MB in check-all.sh), which sits above it.
 */
export const CHECK_PEAK_MB = 5120;
/** CHECK_PEAK_MB in GB, for text ("5 GB for each check"). */
export const CHECK_PEAK_GB = CHECK_PEAK_MB / 1024;
/** What the machine itself (the OS, Docker, the worker process) needs besides its checks. */
export const CHECK_HOST_OVERHEAD_MB = 2048;

/**
 * A plain-words warning when `slots` checks at once, each allowed `perCheckMb` (or the real peak when unset), need more
 * than the machine's memory; null when it fits or the machine has not reported its memory. The per-check figure is a
 * cap each check is held to, so the sum is the most the machine could be asked for.
 */
export function checkMemoryWarning(o: { slots: number; perCheckMb: number | null | undefined; machineMb: number | null | undefined }): string | null {
  if (!o.machineMb || o.machineMb <= 0 || !Number.isFinite(o.slots) || o.slots < 1) return null;
  const per = o.perCheckMb && o.perCheckMb > 0 ? o.perCheckMb : CHECK_PEAK_MB;
  const need = o.slots * per;
  if (need <= o.machineMb) return null;
  const gb = (mb: number) => `${Math.round((mb / 1024) * 10) / 10} GB`;
  const fits = Math.floor(o.machineMb / per);
  const lower = fits >= 1 ? `lower the checks at once to ${fits} or the memory per check` : "lower the memory per check";
  const advice = `raise mem_limit and memswap_limit in the worker's compose file and redeploy, or ${lower}`;
  return `${o.slots} check${o.slots === 1 ? "" : "s"} at once × ${gb(per)} each is ${gb(need)}, more than the ${gb(o.machineMb)} this machine has: ${advice}. Otherwise the machine can run out of memory before any check's own limit acts, and checks are stopped.`;
}
