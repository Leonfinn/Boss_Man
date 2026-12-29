// BOS-5010: deletes a folder that another process may still be writing into. Node's rmSync/rm with maxRetries
// retries only its last rmdir without reading the folder again, so a file written during the delete makes it
// throw ENOTEMPTY even after the writer has stopped. Each attempt here starts a fresh recursive delete.
// The async fs API is used so a removal in the runner never blocks its event loop.
import { rm } from "node:fs/promises";

export interface RetryRemoveFolderOptions {
  /** Give up after this many milliseconds (default 10 s). */
  timeoutMs?: number;
  /** Wait this long before starting the next fresh delete (default 100 ms). */
  delayMs?: number;
}

const RETRY_CODES = new Set(["ENOTEMPTY", "EBUSY", "EPERM", "EMFILE", "ENFILE", "EACCES"]);

/**
 * Removes `dir` and everything in it, starting a fresh recursive delete on each attempt until it is gone or the
 * deadline passes. Never rejects for a missing folder. Any other error, or the last error at the deadline, is thrown.
 */
export async function retryRemoveFolder(dir: string, opts: RetryRemoveFolderOptions = {}): Promise<void> {
  const deadline = Date.now() + (opts.timeoutMs ?? 10_000);
  const delayMs = opts.delayMs ?? 100;
  for (;;) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (!code || !RETRY_CODES.has(code) || Date.now() >= deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}
