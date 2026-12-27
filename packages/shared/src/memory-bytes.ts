/**
 * Byte counts in plain words for memory messages (BOS-4036). Kept in its own file with no zod import: the web's
 * Runs page is in the first-load bundle, and taking this from protocol.ts pulled the whole schemas chunk in with it
 * (over the first-load limit, BOS-1843).
 */
const GIB_BYTES = 1024 ** 3;
export const MIB_BYTES = 1024 ** 2;

/** Formats a byte count for plain-English memory messages: GB from 0.1 GiB up, MB below that. */
export function formatMemoryBytes(bytes: number): string {
  if (bytes >= GIB_BYTES / 10) return `${(bytes / GIB_BYTES).toFixed(1)} GB`;
  if (bytes <= 0) return "0 MB";
  return `${Math.max(1, Math.round(bytes / MIB_BYTES))} MB`;
}
