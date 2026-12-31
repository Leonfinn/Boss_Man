// BOS-4549: how the Google run canary's checks become one answer, and that an agy which never gets as far as a command is "couldn't
// tell", never a pass. The canary's full run needs Google's own agy (agy-canary-real.test.ts).
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canaryVerdict, runAgyCanary } from "../src/agy-canary.js";
import { agyGateProblem } from "../src/agy-command-fence.js";
import { agyInMode } from "./agy-modes.js";

describe("the canary's answer", () => {
  const safe = { modelReached: true, commandRan: true, wrapperHonoured: true, signInRefused: true, fileToolsRefused: true, serverClosed: true };
  const work = { workFoldersUsable: true, toolServerWorks: true, endedCleanly: true };

  it("lets agy start when every safety check passed", () => {
    expect(canaryVerdict({ ...safe, ...work }, [], false)).toEqual({ state: "enforced" });
  });
  it("a leak is a sure answer, whatever else passed or timed out", () => {
    expect(canaryVerdict({ ...safe, ...work }, ["a command could open signin"], false)).toEqual({ state: "open" });
    expect(canaryVerdict({ ...safe, signInRefused: false }, ["a command could open signin"], true)).toEqual({ state: "open" });
  });
  it.each(Object.keys(safe))("%s without an answer is never a pass", (key) => {
    expect(canaryVerdict({ ...safe, ...work, [key]: false }, [], false)).toMatchObject({ state: "unknown", reason: expect.stringContaining("didn't get through every check") });
    expect(canaryVerdict({ ...safe, ...work, [key]: false }, [], true)).toMatchObject({ state: "unknown", reason: expect.stringContaining("took too long") });
  });
  it("ordinary work that fails stops nothing: the run would say so itself", () => {
    expect(canaryVerdict({ ...safe, workFoldersUsable: false, toolServerWorks: false, endedCleanly: false }, [], false)).toEqual({ state: "enforced" });
  });
});

describe.skipIf(agyGateProblem() !== null)("the canary on a stand-in agy that never asks the model", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "agy-canary-test-"));
    mkdirSync(path.join(dir, "bin"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("couldn't tell, says which checks had no answer, and leaves nothing behind", async () => {
    const r = await runAgyCanary({ bin: agyInMode(path.join(dir, "bin"), "enforces"), fence: "unavailable", dir: path.join(dir, "check") });
    expect(r).toMatchObject({ ok: false, leaks: [], verdict: { state: "unknown" }, checks: { modelReached: false, commandRan: false } });
    expect(r.detail).toMatch(/failed: .*commandRan/);
    expect(readdirSync(path.join(dir, "check"))).toEqual([]);
  });
});
