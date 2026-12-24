// BOS-4616: one stand-in agy program per way its local server can behave (see FAKE_AGY_SERVER in fake-agy.mjs).
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const FAKE_AGY = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-agy.mjs");

export type AgyMode = "enforces" | "ignores" | "run-ignores" | "forbids" | "silent" | "one-port" | "no-port" | "refuses-all" | "leaks" | "tls";

/** Writes (or replaces) `<dir>/agy-stand-in.mjs`, a program that behaves as `mode`. */
export function agyInMode(dir: string, mode: AgyMode): string {
  const file = path.join(dir, "agy-stand-in.mjs");
  writeFileSync(
    file,
    `#!${process.execPath}\nprocess.env.FAKE_AGY_SERVER = ${JSON.stringify(mode)};\nprocess.env.FAKE_AGY_CERT = ${JSON.stringify(dir)};\nawait import(${JSON.stringify(pathToFileURL(FAKE_AGY).href)});\n`,
    { mode: 0o755 },
  );
  return file;
}
