// BOS-4439, OpenCode: a command the program runs sees no tool-server login and no model login, while the program keeps its model login
// and the tool server still gets its header. Names only. (A real OpenCode is pinned by the image canary, which runs the same probe.)
import { describe, expect, it } from "vitest";
import { expectToolLoginHidden, runStandIn } from "./command-env-helper.js";

describe("OpenCode commands see no login", () => {
  it("finds the tool login nowhere a command can read, and the model logins not in the command", async () => {
    const r = await runStandIn("opencode");
    expectToolLoginHidden(r);
    // The model logins stay with the program (it calls its model with them) and are gone from its commands.
    expect(r.probe!.own.model).toEqual([]);
    const program = r.probe!.chain.find((c) => c.program)!;
    expect([...(program.model ?? [])].sort()).toEqual([...r.modelNames].sort());
    for (const c of r.probe!.chain.filter((c) => !c.program && c.readable)) expect(c.model, `model login names at depth ${c.depth}`).toEqual([]);
  });

  it("does the same for a tool server added later, with any secret name and two servers on one secret", async () => {
    const r = await runStandIn("opencode", { toolSecret: "ANY_new_Server_login_9", servers: ["crawl", "second"] });
    expectToolLoginHidden(r);
    expect(r.dump.params.mcpServers.map((s) => s.name)).toEqual(["bossman", "crawl", "second"]);
  });

  it("keeps a tool server's login that is also OpenCode's own model login in the program, and still hides it from commands", async () => {
    const r = await runStandIn("opencode", { toolSecret: "OPENROUTER_API_KEY" });
    expect(r.error).toBeNull();
    expect(r.probe!.own.model).toEqual([]);
    expect(r.probe!.own.toolValue).toBe(false);
    expect(r.probe!.chain.find((c) => c.program)!.model).toContain("OPENROUTER_API_KEY");
  });
});
