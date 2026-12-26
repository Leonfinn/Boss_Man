// BOS-4624: the server takes an `agent_message` for the runner's own line by its wording alone, so only the exact lines may match.
import { describe, expect, it } from "vitest";
import { diskHoldNotice, isRunnerNotice, TOOLS_RETRY_NOTICE, TOOLS_UNREACHABLE_NOTICE } from "../src/runner-notices.js";

// Written out in full, not built from the constants: these are the lines installed runners send, whatever the source says today.
const NOW = (middle: string) =>
  `The runner's disk is almost full (${middle} MB left), so new work waits. Free up space on the host (Settings → Server and runner shows what uses it). Work starts again by itself.`;
const BETA_1_TO_4 = (middle: string) => `Runner disk almost full: ${middle} MB free; free space and it restarts on its own.`;

describe("isRunnerNotice", () => {
  it.each([
    ["tools retry", "Boss Man tools didn't load, retrying."],
    ["tools unreachable", "Boss Man tools could not be reached after a retry; this turn may run without them."],
    ["disk, beta.5 and later", NOW("412")],
    ["disk, nothing left", NOW("0")],
    ["disk, beta.1 to beta.4", BETA_1_TO_4("412")],
  ])("recognises a line an installed runner writes: %s", (_, line) => {
    expect(isRunnerNotice(line)).toBe(true);
  });

  it("recognises what this version writes", () => {
    expect([TOOLS_RETRY_NOTICE, TOOLS_UNREACHABLE_NOTICE, diskHoldNotice(412), diskHoldNotice(0)].map(isRunnerNotice)).toEqual([true, true, true, true]);
    expect(diskHoldNotice(412)).toBe(NOW("412"));
  });

  it.each([
    ["other text", "I checked, and there is 412"],
    ["a number, then words", "412 MB left), which I have now cleared. The old line said (412"],
    ["two lines joined, with a reply between", `412 MB left), so new work waits.\n\nI freed some space.\n\n(300`],
    ["nothing", ""],
    ["a space", " 412"],
    ["a new line", "412\n"],
    ["a sign", "-412"],
    ["a fraction", "41.2"],
    ["not a number", "NaN"],
  ])("a reply with something else where the number goes is not a notice: %s", (_, middle) => {
    expect([NOW(middle), BETA_1_TO_4(middle)].map(isRunnerNotice)).toEqual([false, false]);
  });

  it("a reply that quotes a notice among its own words is not a notice", () => {
    expect([`I saw this: ${NOW("412")}`, `${NOW("412")} I freed some space.`, "The runner's disk is almost full."].map(isRunnerNotice)).toEqual([false, false, false]);
  });
});
