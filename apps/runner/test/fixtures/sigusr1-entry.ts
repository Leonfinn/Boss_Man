// Fixture entry point for apps/runner/test/sigusr1-start.test.ts (BOS-4628):
// imports sigusr1.ts first (just like main.ts, claude-pack-main.ts and canary-main.ts),
// announces "ready", then answers "ping" lines on stdin with "pong" until told "quit" or killed.
import "../../src/sigusr1.js";
import { createInterface } from "node:readline";

const keepAlive = setInterval(() => {}, 60_000);
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (trimmed === "ping") process.stdout.write("pong\n");
  else if (trimmed === "quit") {
    clearInterval(keepAlive);
    process.exit(0);
  }
});
process.stdout.write("ready\n");
