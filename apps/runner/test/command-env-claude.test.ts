// BOS-4439, Claude: a command the program runs sees no tool-server login, and the tool server still gets its header (in the private
// config file, which is gone once the session is open). Names only. A real Claude is pinned by the pack installer's canary.
import { describe, expect, it } from "vitest";
import { expectToolLoginHidden, runStandIn } from "./command-env-helper.js";

describe("Claude commands see no login", () => {
  it("finds the tool login nowhere a command can read", async () => {
    const r = await runStandIn("claude");
    expectToolLoginHidden(r);
    // The config file that held the header is already gone while the command runs.
    expect(r.dump.configFileDuringRun).toBe(false);
    expect(r.dump.params.mcpServers).toEqual([]);
  });

  it("does the same for a tool server added later, with any secret name and two servers on one secret", async () => {
    const r = await runStandIn("claude", { toolSecret: "ANY_new_Server_login_9", servers: ["crawl", "second"] });
    expectToolLoginHidden(r);
    expect(Object.keys(r.dump.claudeConfig!.mcpServers)).toEqual(["bossman", "crawl", "second"]);
  });
});
