// BOS-4549: the Google run canary against a real agy (Google's own binary, the pinned version). agy is never in the image or the
// repo (Google's terms, DR-050), so this runs where one is pointed at: BOSSMAN_TEST_AGY=<path to agy>. The runner itself runs the
// same canary on its installed agy before any Google run (main.ts, commandCheck). Listed in skipped-tests.txt.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { agyGateProblem } from "../src/agy-command-fence.js";
import { runAgyCanary } from "../src/agy-canary.js";
import { levelFor, probeLandlock } from "../src/fence.js";

const bin = process.env.BOSSMAN_TEST_AGY;
const level = levelFor(probeLandlock().abi).level;
const runnable = !!bin && existsSync(bin) && agyGateProblem() === null;
const dir = mkdtempSync(path.join(tmpdir(), "bm-agy-real-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(!runnable)("the Google run canary on a real agy", () => {
  it.each(level === "unavailable" ? (["unavailable"] as const) : ([level, "unavailable"] as const))(
    "passes every check with the fence %s",
    async (fence) => {
      const r = await runAgyCanary({ bin: bin!, fence, dir, keep: process.env.BOSSMAN_TEST_AGY_KEEP });
      expect(r.checks, `${r.detail}\n${r.report.join("\n")}\n${r.refusals.join("\n")}`).toEqual(Object.fromEntries(Object.keys(r.checks).map((k) => [k, true])));
      expect(r).toMatchObject({ ok: true, leaks: [], verdict: { state: "enforced" } });
    },
    300_000,
  );
});
