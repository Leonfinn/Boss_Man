// BOS-4805: what really went wrong under a failed download or signature check. Node and the signature library wrap the first error
// several times ("fetch failed", "error refreshing TUF metadata"), so the messages above it blamed GitHub or the signers' mirror
// for a missing way out or a disk this container could not write to.

/** The machine or this container has no way out: the name cannot be looked up, or no route leads there. */
const NO_ROUTE = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "EADDRNOTAVAIL"]);
/** This container could not write (or make) a file. */
const LOCAL_DISK = new Set(["EROFS", "ENOSPC", "EACCES", "EPERM", "EDQUOT", "EIO", "ENOENT", "ENOTDIR", "EMFILE", "ENFILE"]);
const TIMEOUT = new Set(["ETIMEDOUT", "TIMEOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

export type CauseKind = "no-route" | "local-disk" | "timeout" | "other";

export function kindOf(code: string): CauseKind {
  if (NO_ROUTE.has(code)) return "no-route";
  if (LOCAL_DISK.has(code)) return "local-disk";
  if (TIMEOUT.has(code)) return "timeout";
  return "other";
}

const CODE = /^[A-Z][A-Z0-9_]{2,60}$/;
/** Some wrappers keep only the text of the first error: "... Error: ENOSPC: no space left on device, write". */
const CODE_IN_TEXT = /\b(E[A-Z0-9]{3,20}): /;
const MAX_DEPTH = 8;

/** The code of the error at the bottom of the chain, or null when nothing in it has one. */
export function causeCode(e: unknown, depth = 0): string | null {
  if (!e || typeof e !== "object" || depth > MAX_DEPTH) return null;
  const x = e as { code?: unknown; cause?: unknown; errors?: unknown; name?: unknown; message?: unknown };
  // Node tries every address of a host at once. A machine without IPv6 always has "no route" for that half, so it only counts when
  // every address says so.
  if (Array.isArray(x.errors)) {
    const codes = x.errors.map((one) => causeCode(one, depth + 1)).filter((c): c is string => !!c);
    const telling = codes.find((c) => kindOf(c) !== "no-route") ?? codes[0];
    if (telling) return telling;
  }
  const deeper = causeCode(x.cause, depth + 1);
  if (deeper) return deeper;
  if (x.name === "TimeoutError") return "TIMEOUT";
  const inText = typeof x.message === "string" ? CODE_IN_TEXT.exec(x.message)?.[1] : undefined;
  if (inText) return inText;
  return typeof x.code === "string" && CODE.test(x.code) ? x.code : null;
}

/** One log line with the code and the host only: an address may carry a token, and an error's text may carry an address. */
export function logCause(what: string, e: unknown, host?: string): void {
  console.error(`[updater] ${what}${host ? ` (${host})` : ""}: ${causeCode(e) ?? "no error code"}`);
}
