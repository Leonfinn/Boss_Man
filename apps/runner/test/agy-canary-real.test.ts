// BOS-4549: the Google run canary against a real agy (Google's own binary, the pinned version). agy is never in the image or the
// repo (Google's terms, DR-050), so this runs where one is pointed at: BOSSMAN_TEST_AGY=<path to agy> (a copy of the pinned
// release; the runner itself runs the same canary on its installed agy before any Google run, antigravity-canary gate). Without
// it the file says so and skips; it is listed in skipped-tests.txt.
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runAgyCanary } from "../src/agy-canary.js";
import { levelFor, probeLandlock } from "../src/fence.js";

const bin = process.env.BOSSMAN_TEST_AGY;
const level = levelFor(probeLandlock().abi).level;
const runnable = !!bin && existsSync(bin) && level !== "unavailable";

describe.skipIf(!runnable)("the Google run canary on a real agy", () => {
  it("passes every check: commands fenced from the sign-in, the config and agy's /proc; read_file and run_workflow refused; the tool server still works", async () => {
    const r = await runAgyCanary({ bin: bin!, fence: level, keep: process.env.BOSSMAN_TEST_AGY_KEEP });
    expect(r.checks, `${r.detail}\n${r.report.join("\n")}\n${r.refusals.join("\n")}`).toEqual(Object.fromEntries(Object.keys(r.checks).map((k) => [k, true])));
    expect(r.ok).toBe(true);
  }, 180_000);
});
