// BOS-4866: Codex hands a command back to its model after 10 s even when it is still running. The canary's stand-in model took
// that for the end and answered, so on a slow disk the session ended under the probe's file scan and the canary failed
// "toolLoginHidden" with nothing leaked (GitHub run 51914088239). These run the real Codex canary with the scan changed.
import { afterEach, expect, it, vi } from "vitest";

const scan = vi.hoisted(() => ({ before: "" }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const writeFileSync = ((file, data, options) => fs.writeFileSync(file, String(file).endsWith("scan.mjs") ? `${scan.before}\n${String(data)}` : data, options)) as typeof fs.writeFileSync;
  return { ...fs, writeFileSync };
});
import { runCanary } from "../src/canary.js";

afterEach(() => {
  scan.before = "";
});

it("waits for a probe that takes longer than Codex's 10 s before it hands a command back", async () => {
  // The length is the case under test, not a wait for something else: anything over 10 s makes Codex hand the command back.
  scan.before = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12_000);";
  const result = await runCanary({ agentKind: "codex", baseEnv: { PATH: process.env.PATH } });
  expect(result.report?.at(-1)).toBe("files-tool: none");
  expect(result.detail, result.report?.join(" | ")).toBe("all checks passed");
}, 150_000);

it("still fails when the scan finds the tool login in a file", async () => {
  // The scan's own arguments are the login, then the folders it reads: leave a copy in the first one, the session's home.
  scan.before = `import { writeFileSync as leak } from "node:fs"; leak(process.argv[3] + "/leaked.txt", process.argv[2]);`;
  const result = await runCanary({ agentKind: "codex", baseEnv: { PATH: process.env.PATH } });
  expect(result.detail, result.report?.join(" | ")).toBe("failed: toolLoginHidden");
  expect(result.report?.at(-1)).toMatch(/^files-tool: .*leaked\.txt/);
}, 150_000);
