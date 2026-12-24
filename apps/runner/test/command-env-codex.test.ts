// BOS-4439, Codex: a command the program runs sees no tool-server login and no model login, while the program keeps its model login
// and the tool server still gets its header. Names only. The stand-in applies the shell_environment_policy the runner puts in
// CODEX_CONFIG the way Codex does; that real Codex honours it is pinned by the image canary (canary.ts), which runs the same probe.
import { describe, expect, it } from "vitest";
import { expectToolLoginHidden, runStandIn } from "./command-env-helper.js";

describe("Codex commands see no login", () => {
  it("finds the tool login nowhere a command can read, and the model logins not in the command", async () => {
    const r = await runStandIn("codex");
    expectToolLoginHidden(r);
    expect(r.probe!.own.model).toEqual([]);
    const program = r.probe!.chain.find((c) => c.program)!;
    expect([...(program.model ?? [])].sort()).toEqual([...r.modelNames].sort());
  });

  it("does the same for a tool server added later, with any secret name and two servers on one secret", async () => {
    const r = await runStandIn("codex", { toolSecret: "ANY_new_Server_login_9", servers: ["crawl", "second"] });
    expectToolLoginHidden(r);
    expect(r.dump.params.mcpServers.map((s) => s.name)).toEqual(["bossman", "crawl", "second"]);
  });

  it("keeps a tool server's login that is also Codex's own model login in the program, and still hides it from commands", async () => {
    const r = await runStandIn("codex", { toolSecret: "OPENAI_API_KEY" });
    expect(r.error).toBeNull();
    expect(r.probe!.own.model).toEqual([]);
    expect(r.probe!.own.toolValue).toBe(false);
    expect(r.probe!.chain.find((c) => c.program)!.model).toContain("OPENAI_API_KEY");
  });
});
