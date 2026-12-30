#!/usr/bin/env node
// Records the OpenCode settings it was started with, then exits, so a test can see what a probe passes.
// Writes to FAKE_ENV_OUT when set (OPENCODE_CONFIG_CONTENT is longer than stderrTail's 600-char cap).
import { writeFileSync } from "node:fs";

process.stdin.once("data", () => {
  const value = process.env.OPENCODE_CONFIG_CONTENT ?? "";
  if (process.env.FAKE_ENV_OUT) writeFileSync(process.env.FAKE_ENV_OUT, value);
  else process.stderr.write(`config=${value}\n`);
  process.exit(1);
});
