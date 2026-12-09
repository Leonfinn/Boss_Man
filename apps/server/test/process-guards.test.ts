// BOS-4031: a promise rejection nobody handles must be logged, not end the server. Runs a real child process,
// since the point is what Node does to the process; the control run without the guard shows Node's default
// (exit 1) so the test can't pass by accident.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const tsxBin = join(here, "../node_modules/.bin/tsx");
const child = join(here, "fixtures/rejection-guard-child.ts");
const runChild = (mode: "guard" | "none") => spawnSync(tsxBin, [child, mode], { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } });

describe("installRejectionGuard", () => {
  it("keeps the process running and logs the rejection", () => {
    const r = runChild("guard");
    expect(r.stdout).toContain("logged: Connection terminated due to connection timeout");
    expect(r.stdout).toContain("alive");
    expect(r.status).toBe(0);
  });

  it("control: without the guard Node ends the process on the same rejection", () => {
    const r = runChild("none");
    expect(r.stdout).not.toContain("alive");
    expect(r.status).toBe(1);
  });
});
