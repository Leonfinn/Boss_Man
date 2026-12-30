// What a command an agent runs may read from its own environment (BOS-4439, DR-097 2.3, DR-098).
//
// A tool server's login (for example a page-fetching tool's token) and, on Codex and OpenCode, the model login used to sit in
// the agent program's start-up environment, which every command the program runs inherits, and which a command could also
// read from /proc/<pid>/environ of the program. Two rules close that, both by name and both with no list an owner edits:
//   1. a name that a tool server of this run names as its secret is left out of the program's start-up environment. The
//      program doesn't need it there: the runner builds the tool server's header from its own copy and hands it over in the
//      session set-up message (or, for Claude, a 0600 file dropped once the session has opened);
//   2. the model login names of Codex and OpenCode stay in the program's environment (it calls its model with them) but are
//      taken out of the environment of every command it starts (Codex: its own shell environment policy; OpenCode: the
//      shell wrapper in fence/strip-env-shell.sh);
//   3. Claude's four paid API-key logins (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, AWS_BEARER_TOKEN_BEDROCK,
//      ANTHROPIC_FOUNDRY_API_KEY) are kept out of Claude's start-up environment altogether (BOS-4627, claude-auth.ts), and
//      never reach its commands, hooks, snapshots, tool servers or git. For ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN, the
//      per-run relay token also stays out of commands and hooks; for Bedrock and Foundry, the per-run relay URL path secret
//      in settings.env is still inherited by commands and hooks (known limitation, BOS-5009). A Claude subscription token
//      (CLAUDE_CODE_OAUTH_TOKEN) stays in Claude's protected start-up environment because Claude itself keeps it out of
//      commands and hooks.
// Names only: nothing here ever sees or prints a value.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CHATGPT_PLAN_ENV_NAME, isDaemonOnlySecret } from "@boss-man/shared";

/** The run can't start safely: the tool-server list has a shape the strip can't be sure of. Never worded as "pass the login on". */
export class CommandEnvError extends Error {}

// The model login names each harness reads from its start-up environment. The server's KIND_CREDENTIALS (services/model-probe.ts)
// lists the same names for its probes; command-env.test.ts reads that file and fails when a name is missing here.
/** Paid Claude API-key logins kept out of Claude's start-up environment altogether (BOS-4627); never includes CLAUDE_CODE_OAUTH_TOKEN. */
export const CLAUDE_API_KEY_LOGINS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_FOUNDRY_API_KEY"] as const;
const CLAUDE_LOGINS = ["CLAUDE_CODE_OAUTH_TOKEN", ...CLAUDE_API_KEY_LOGINS];
const CODEX_LOGINS = ["OPENAI_API_KEY", "CODEX_API_KEY", CHATGPT_PLAN_ENV_NAME];
const OPENCODE_LOGINS = ["OPENROUTER_API_KEY", "OLLAMA_API_KEY", "SYNTHETIC_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENCODE_CONFIG_CONTENT"];

/** The names the harness itself needs in its start-up environment as its model login. A tool server may not take one of these out of it. */
export function modelLoginNames(agentKind: string): string[] {
  if (agentKind === "claude") return CLAUDE_LOGINS;
  if (agentKind === "codex") return CODEX_LOGINS;
  if (agentKind === "opencode") return OPENCODE_LOGINS;
  return [];
}

/**
 * The names to keep out of the commands the harness runs. Claude's four paid API-key logins are withheld from Claude's
 * start-up environment altogether (BOS-4627, claude-auth.ts) and never include CLAUDE_CODE_OAUTH_TOKEN (which Claude itself
 * keeps out of commands and hooks). agy has no command shell of its own that the runner can set.
 */
export function commandStripNames(agentKind: string): string[] {
  if (agentKind === "claude") return [...CLAUDE_API_KEY_LOGINS];
  return agentKind === "codex" || agentKind === "opencode" ? modelLoginNames(agentKind) : [];
}

/** The shell wrapper OpenCode's commands go through (see the header). Tracked, so ShellCheck and its shell test cover it. */
export const STRIP_ENV_SHELL = fileURLToPath(new URL("./fence/strip-env-shell.sh", import.meta.url));

/** The real shell the wrapper starts: the runner's own $SHELL when it is an absolute, existing path (and not the wrapper), else bash, else sh. */
export function realCommandShell(baseShell: string | undefined): string {
  const usable = (p: string | undefined): p is string => !!p && path.isAbsolute(p) && p !== STRIP_ENV_SHELL && existsSync(p);
  const found = [baseShell, "/bin/bash", "/usr/bin/bash", "/bin/sh"].find(usable);
  if (!found) throw new CommandEnvError("this machine has no shell Boss Man can start the agent's commands with");
  return found;
}

/** The environment that makes OpenCode start its commands through the wrapper, with the names the wrapper takes out. */
export function openCodeShellEnv(baseShell: string | undefined): NodeJS.ProcessEnv {
  return { SHELL: STRIP_ENV_SHELL, BOSSMAN_REAL_SHELL: realCommandShell(baseShell), BOSSMAN_STRIP_NAMES: commandStripNames("opencode").join(" ") };
}

/** Codex's own setting for the environment of the commands it runs: the model login names are excluded, whatever else the config already says. */
export function codexShellPolicy(existing: unknown): Record<string, unknown> {
  const policy = typeof existing === "object" && existing !== null && !Array.isArray(existing) ? (existing as Record<string, unknown>) : {};
  const had = Array.isArray(policy.exclude) ? (policy.exclude as unknown[]).filter((x): x is string => typeof x === "string") : [];
  return { ...policy, exclude: [...new Set([...had, ...commandStripNames("codex")])] };
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The secret names the run's tool servers take their login from, checked: a shape the strip can't be sure of stops the run. */
export function toolLoginNames(mcpServers: unknown): string[] {
  if (mcpServers === undefined || mcpServers === null) return [];
  if (!Array.isArray(mcpServers)) throw new CommandEnvError("the run's tool-server list isn't a list, so Boss Man can't tell which logins to keep from its commands");
  const names = new Set<string>();
  for (const m of mcpServers as unknown[]) {
    const secretEnv = typeof m === "object" && m !== null ? (m as { secretEnv?: unknown }).secretEnv : undefined;
    if (secretEnv === null) continue;
    if (typeof secretEnv !== "string" || !NAME.test(secretEnv)) throw new CommandEnvError("a tool server in this run's list has a login name Boss Man can't read, so it can't tell which logins to keep from the agent's commands");
    names.add(secretEnv);
  }
  return [...names];
}

/**
 * Takes the tool-server login names out of a launch environment, in place. The git login is already gone (isDaemonOnlySecret).
 * A name the harness needs as its own model login stays and is returned in `kept`, so the run still starts; the caller says so once.
 */
export function leaveToolLoginsOut(env: NodeJS.ProcessEnv, agentKind: string, mcpServers: unknown): { dropped: string[]; kept: string[] } {
  const own = new Set(modelLoginNames(agentKind));
  const dropped: string[] = [];
  const kept: string[] = [];
  for (const name of toolLoginNames(mcpServers)) {
    if (isDaemonOnlySecret(name)) continue;
    if (own.has(name)) kept.push(name);
    else if (name in env) {
      delete env[name];
      dropped.push(name);
    }
  }
  return { dropped, kept };
}
