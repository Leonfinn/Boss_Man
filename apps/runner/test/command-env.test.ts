// BOS-4439: the pure rules behind "a command sees no model or tool-server login". Names only.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { codexShellPolicy, CommandEnvError, commandStripNames, leaveToolLoginsOut, modelLoginNames, openCodeShellEnv, STRIP_ENV_SHELL, toolLoginNames } from "../src/command-env.js";

const server = (secretEnv: unknown) => ({ name: "s", url: "http://lan/s", transport: "http", headerName: "Authorization", headerValue: "Bearer {secret}", secretEnv });

describe("toolLoginNames", () => {
  it("lists every secret name a tool server takes its login from, once", () => {
    expect(toolLoginNames([server("A_TOKEN"), server("B_TOKEN"), server("A_TOKEN"), server(null)]).sort()).toEqual(["A_TOKEN", "B_TOKEN"]);
  });
  it("lists none when the run has no tool servers", () => {
    expect(toolLoginNames(undefined)).toEqual([]);
    expect(toolLoginNames([])).toEqual([]);
  });
  it("fails closed on a list or a name it can't read, never by passing the login on", () => {
    for (const bad of ["x", { a: 1 }, [server(7)], [server("has space")], [server("")], [server("a;b")], [null], [{ name: "s" }]]) {
      expect(() => toolLoginNames(bad), JSON.stringify(bad)).toThrow(CommandEnvError);
    }
  });
});

describe("leaveToolLoginsOut", () => {
  it("takes a tool server's login out of the environment and leaves every other granted variable", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/bin", CRAWL_TOKEN: "x", OWNER_KEY: "y" };
    const r = leaveToolLoginsOut(env, "claude", [server("CRAWL_TOKEN")]);
    expect(r).toEqual({ dropped: ["CRAWL_TOKEN"], kept: [] });
    expect(Object.keys(env).sort()).toEqual(["OWNER_KEY", "PATH"]);
  });
  it("keeps a name the harness needs as its own model login, and says so", () => {
    const env: NodeJS.ProcessEnv = { OPENAI_API_KEY: "x", OTHER: "y" };
    expect(leaveToolLoginsOut(env, "codex", [server("OPENAI_API_KEY"), server("OTHER")])).toEqual({ dropped: ["OTHER"], kept: ["OPENAI_API_KEY"] });
    expect(env.OPENAI_API_KEY).toBe("x");
    // The same name on a harness that doesn't use it as a model login is dropped.
    const env2: NodeJS.ProcessEnv = { OPENAI_API_KEY: "x" };
    expect(leaveToolLoginsOut(env2, "claude", [server("OPENAI_API_KEY")]).dropped).toEqual(["OPENAI_API_KEY"]);
  });
  it("ignores a tool server whose secret isn't in the environment", () => {
    expect(leaveToolLoginsOut({ PATH: "/bin" }, "claude", [server("NOT_GRANTED")])).toEqual({ dropped: [], kept: [] });
  });
});

describe("what commands are kept from", () => {
  it("Codex, OpenCode, and Claude (paid API keys only, never OAuth) list their kept-out model login names; Antigravity has none", () => {
    expect(commandStripNames("codex")).toEqual(["OPENAI_API_KEY", "CODEX_API_KEY", "CHATGPT_PLAN_ACCESS_TOKEN"]);
    expect(commandStripNames("opencode")).toEqual(expect.arrayContaining(["OPENROUTER_API_KEY", "OLLAMA_API_KEY", "SYNTHETIC_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENCODE_CONFIG_CONTENT"]));
    expect(commandStripNames("claude")).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_FOUNDRY_API_KEY"]);
    expect(commandStripNames("claude")).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(commandStripNames("antigravity")).toEqual([]);
  });
  it("lists every model-login name the server's model probe lists for each kind, so the two can't drift", () => {
    const text = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../server/src/services/model-probe.ts"), "utf8");
    const block = /KIND_CREDENTIALS[^=]*=\s*\{([\s\S]*?)\n\};/.exec(text)?.[1] ?? "";
    for (const kind of ["claude", "codex", "opencode"]) {
      const names = new RegExp(`${kind}: \\[([^\\]]*)\\]`).exec(block)?.[1]?.match(/"([A-Z0-9_]+)"/g)?.map((s) => s.slice(1, -1)) ?? [];
      expect(names.length, `${kind} names found in model-probe.ts`).toBeGreaterThan(0);
      expect(modelLoginNames(kind), kind).toEqual(expect.arrayContaining(names));
    }
  });
  it("Codex's policy excludes the names and keeps whatever else the config already excluded", () => {
    expect(codexShellPolicy(undefined)).toEqual({ exclude: ["OPENAI_API_KEY", "CODEX_API_KEY", "CHATGPT_PLAN_ACCESS_TOKEN"] });
    expect(codexShellPolicy({ inherit: "all", exclude: ["MY_SECRET", "OPENAI_API_KEY"] })).toEqual({ inherit: "all", exclude: ["MY_SECRET", "OPENAI_API_KEY", "CODEX_API_KEY", "CHATGPT_PLAN_ACCESS_TOKEN"] });
    for (const odd of [null, "x", 3, [1], { exclude: "x" }]) expect(codexShellPolicy(odd).exclude, JSON.stringify(odd)).toEqual(["OPENAI_API_KEY", "CODEX_API_KEY", "CHATGPT_PLAN_ACCESS_TOKEN"]);
  });
  it("OpenCode's commands go through the wrapper, which names the real shell and the names to strip", () => {
    const env = openCodeShellEnv("/bin/sh");
    expect(env.SHELL).toBe(STRIP_ENV_SHELL);
    expect(env.BOSSMAN_REAL_SHELL).toBe("/bin/sh");
    expect(env.BOSSMAN_STRIP_NAMES?.split(" ")).toEqual(commandStripNames("opencode"));
    // A $SHELL that is the wrapper itself, a relative path or a missing file is never chosen as the real shell.
    for (const bad of [STRIP_ENV_SHELL, "sh", "/nonexistent/shell", undefined, ""]) expect(openCodeShellEnv(bad).BOSSMAN_REAL_SHELL, String(bad)).not.toBe(STRIP_ENV_SHELL);
  });
});
