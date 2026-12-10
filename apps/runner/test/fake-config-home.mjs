#!/usr/bin/env node
// BOS-4044: stands in for `opencode acp` in a model probe. Reports the config folder it was started with and whether that
// folder could be written to at that moment, then exits, so the probe's error message carries the answer to the test.
import { statSync } from "node:fs";
import path from "node:path";
process.stdin.once("data", () => {
  const xdg = process.env.XDG_CONFIG_HOME ?? "";
  let writable = "no-folder";
  try {
    writable = String((statSync(path.join(xdg, "opencode")).mode & 0o222) !== 0);
  } catch {
    // no config folder
  }
  process.stderr.write(`xdg=${xdg} writable=${writable}\n`);
  process.exit(1);
});
