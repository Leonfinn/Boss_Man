// BOS-4417 (DR-095 ticket 11, Jane's C1): permanent runner-side lock and run-start reset for the
// files that hold an agent's permissions, hooks, git config or shell start-up rules.
//
// Why this lives in the runner (not only in permission cards):
//   - A script file run by its path is not read by permission rules, so cards alone cannot stop an
//     agent from planting allow rules or hooks into its own home or checkout.
//   - Landlock is allow-only and grants $HOME and <cwd> read-write, so it cannot carve out deny
//     subpaths beneath them.
//   - Agents run as the same `node` UID as the runner, so mid-run enforcement relies on root-owned
//     managed policy files (/etc/claude-code/managed-settings.json, /etc/codex/requirements.toml)
//     and immutable process-launch overrides (managedSettings, CODEX_CONFIG, OPENCODE_CONFIG_CONTENT,
//     GIT_CONFIG_*, stripped shell env), backed by a symlink-safe run-start reset of every Protected
//     file on both fenced and unfenced runners.
import { createHash, randomUUID } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { addGitConfig } from "./fence.js";
import { runFencedCleanup, type PrepareHomeResult, type ResetCwdResult } from "./fenced-cleanup.js";
import { damagedCopy, GitConfigGuard } from "./git-config-guard.js";

/** Root-owned managed policy file installed by apps/runner/Dockerfile for Claude Code. */
export const CLAUDE_MANAGED_SETTINGS_PATH = "/etc/claude-code/managed-settings.json";
/** Root-owned managed policy file installed by apps/runner/Dockerfile for Codex. */
export const CODEX_REQUIREMENTS_PATH = "/etc/codex/requirements.toml";

/**
 * Programmatic managed policy passed to Claude Code via `_meta.claudeCode.options.managedSettings`
 * and mirrored in `apps/runner/managed-policy/claude-managed-settings.json` (kept in sync by a test).
 * Neutralises user/project/local settings and hooks both at session start and on mid-run hot-reload.
 */
export const CLAUDE_MANAGED_SETTINGS = {
  allowManagedPermissionRulesOnly: true,
  allowManagedHooksOnly: true,
  disableAllHooks: true,
  // A helper file (`agents/<name>.md`) may ask for this mode, in which Claude Code itself decides what needs no card.
  disableAutoMode: "disable" as const,
  permissions: {
    disableBypassPermissionsMode: "disable" as const,
  },
} as const;

/**
 * Runtime Codex overrides merged into `CODEX_CONFIG` in `launchEnv()` so Codex cannot skip approvals,
 * use `danger-full-access`, enable `hooks.json`, or launch login shells (`bash -lc`) even before the
 * root-owned `/etc/codex/requirements.toml` image layer is rebuilt.
 */
export const CODEX_LOCKED_CONFIG = {
  approval_policy: "on-request",
  sandbox_mode: "workspace-write",
  allow_login_shell: false,
  features: {
    codex_hooks: false,
    // BOS-4629: a skill in the project can't have Codex add a tool server.
    skill_mcp_dependency_install: false,
  },
} as const;

/** Shell and harness env vars stripped from every agent's launch environment so they cannot redirect startup/config. */
export const STRIPPED_LAUNCH_ENV_KEYS = ["BASH_ENV", "ENV", "ZDOTDIR", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR"] as const;

/** Git config overrides injected into every agent's launch env to neutralise mid-run hook/fsmonitor/credential-helper writes. */
export const GIT_HARDENING_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["credential.helper", ""],
  ["commit.gpgSign", "false"],
];

/** Shell start-up dotfiles removed from an agent's $HOME at the start of every run. */
export const SHELL_STARTUP_FILES = [
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".bash_logout",
  ".profile",
  ".zshenv",
  ".zshrc",
  ".zprofile",
  ".zlogin",
  ".zlogout",
  ".shinit",
  ".kshrc",
] as const;

/** Entries OpenCode's own plugin-install workaround (BOS-4044) keeps inside `<XDG_CONFIG_HOME>/opencode`. */
const OPENCODE_KEEP_ENTRIES = new Set(["node_modules", "bun.lock", "bun.lockb", "package.json"]);

/** Merges Codex's locked permission/hook/login-shell settings on top of any base config and chosen model. */
export function mergeCodexConfig(existing: Record<string, unknown>, model: string | null | undefined): Record<string, unknown> {
  const existingFeatures =
    existing.features && typeof existing.features === "object" && !Array.isArray(existing.features)
      ? (existing.features as Record<string, unknown>)
      : {};
  return {
    ...existing,
    ...(model ? { model } : {}),
    approval_policy: CODEX_LOCKED_CONFIG.approval_policy,
    sandbox_mode: CODEX_LOCKED_CONFIG.sandbox_mode,
    allow_login_shell: CODEX_LOCKED_CONFIG.allow_login_shell,
    features: { ...existingFeatures, ...CODEX_LOCKED_CONFIG.features },
  };
}

/** Strips shell/config hijack vars and applies git mid-run hardening overrides to an agent's launch env in place. */
export function applyProtectedLaunchEnv(env: NodeJS.ProcessEnv): void {
  for (const key of STRIPPED_LAUNCH_ENV_KEYS) delete env[key];
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  for (const [key, value] of GIT_HARDENING_CONFIG) addGitConfig(env, key, value);
}

/** Checks that a file is a regular file (never a symlink) and, when requested, root-owned and not writable by node. */
function checkPolicyFileMode(
  filePath: string,
  opts: { requireRootOwner?: boolean; checkNotWritable?: boolean },
): { ok: boolean; error?: string } {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return { ok: false, error: `${filePath} is missing` };
  if (!st.isFile()) return { ok: false, error: `${filePath} is not a regular file` };
  if (opts.requireRootOwner !== false && st.uid !== 0) {
    return { ok: false, error: `${filePath} is owned by uid ${st.uid}, not root (0)` };
  }
  if ((st.mode & 0o022) !== 0) {
    return { ok: false, error: `${filePath} has group/world write bits (${(st.mode & 0o777).toString(8)})` };
  }
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  if (opts.checkNotWritable !== false && !isRoot) {
    try {
      accessSync(filePath, constants.W_OK);
      return { ok: false, error: `${filePath} is writable by the runner user` };
    } catch {
      // Expected: EACCES confirms the node user cannot modify the policy file.
    }
  }
  return { ok: true };
}

/** Parses simple key = value lines inside a TOML file (split by [section] headers), ignoring comments. */
function parseSimpleToml(raw: string): Record<string, Record<string, string>> {
  const sections: Record<string, Record<string, string>> = { "": {} };
  let current = "";
  for (const line of raw.split(/\r?\n/)) {
    const clean = line.replace(/#.*$/, "").trim();
    if (!clean) continue;
    const sec = /^\[([^\]]+)\]$/.exec(clean);
    if (sec) {
      current = sec[1]!.trim();
      sections[current] ??= {};
      continue;
    }
    const eq = clean.indexOf("=");
    if (eq > 0) {
      const k = clean.slice(0, eq).trim();
      const v = clean.slice(eq + 1).trim();
      sections[current]![k] = v;
    }
  }
  return sections;
}

function parseTomlStringArray(raw: string | undefined): string[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.every((x) => typeof x === "string") ? parsed : null;
  } catch {
    return null;
  }
}

export type ManagedPolicyCheckResult = {
  ok: boolean;
  checks: {
    claudeFileLocked: boolean;
    claudePolicyValid: boolean;
    codexFileLocked: boolean;
    codexPolicyValid: boolean;
  };
  errors: string[];
};

/**
 * Verifies the image's root-owned managed policy files for Claude Code and Codex.
 * Called by `canary-main.ts` before a rebuilt runner image is promoted, and unit-tested in `canary.test.ts`.
 */
export function verifyManagedPolicies(opts: {
  claudePath?: string;
  codexPath?: string;
  requireRootOwner?: boolean;
  checkNotWritable?: boolean;
} = {}): ManagedPolicyCheckResult {
  const claudePath = opts.claudePath ?? CLAUDE_MANAGED_SETTINGS_PATH;
  const codexPath = opts.codexPath ?? CODEX_REQUIREMENTS_PATH;
  const errors: string[] = [];

  const claudeMode = checkPolicyFileMode(claudePath, opts);
  if (!claudeMode.ok) errors.push(claudeMode.error!);

  let claudePolicyValid = false;
  if (claudeMode.ok) {
    try {
      const parsed = JSON.parse(readFileSync(claudePath, "utf8")) as Record<string, unknown>;
      const perms = parsed.permissions as Record<string, unknown> | undefined;
      const missing: string[] = [];
      if (parsed.allowManagedPermissionRulesOnly !== true) missing.push("allowManagedPermissionRulesOnly=true");
      if (parsed.allowManagedHooksOnly !== true) missing.push("allowManagedHooksOnly=true");
      if (parsed.disableAllHooks !== true) missing.push("disableAllHooks=true");
      if (parsed.disableAutoMode !== "disable") missing.push('disableAutoMode="disable"');
      if (perms?.disableBypassPermissionsMode !== "disable") missing.push('permissions.disableBypassPermissionsMode="disable"');
      if (missing.length) errors.push(`${claudePath} missing required locks: ${missing.join(", ")}`);
      else claudePolicyValid = true;
    } catch (err) {
      errors.push(`${claudePath} is not valid JSON: ${String((err as Error)?.message ?? err)}`);
    }
  }

  const codexMode = checkPolicyFileMode(codexPath, opts);
  if (!codexMode.ok) errors.push(codexMode.error!);

  let codexPolicyValid = false;
  if (codexMode.ok) {
    try {
      const toml = parseSimpleToml(readFileSync(codexPath, "utf8"));
      const root = toml[""] ?? {};
      const features = toml["feature_requirements"] ?? {};
      const approvals = parseTomlStringArray(root.allowed_approval_policies);
      const reviewers = parseTomlStringArray(root.allowed_approvals_reviewers);
      const sandboxes = parseTomlStringArray(root.allowed_sandbox_modes);
      const missing: string[] = [];
      if (!approvals || approvals.includes("never") || !approvals.includes("on-request")) {
        missing.push('allowed_approval_policies without "never"');
      }
      if (!reviewers || reviewers.includes("guardian_subagent") || !reviewers.includes("user")) {
        missing.push('allowed_approvals_reviewers=["user"]');
      }
      if (!sandboxes || sandboxes.includes("danger-full-access") || !sandboxes.includes("workspace-write")) {
        missing.push('allowed_sandbox_modes without "danger-full-access"');
      }
      if (root.allow_login_shell !== "false") missing.push("allow_login_shell=false");
      if (features.codex_hooks !== "false") missing.push("[feature_requirements] codex_hooks=false");
      if (missing.length) errors.push(`${codexPath} missing required locks: ${missing.join(", ")}`);
      else codexPolicyValid = true;
    } catch (err) {
      errors.push(`${codexPath} couldn't be read: ${String((err as Error)?.message ?? err)}`);
    }
  }

  const checks = {
    claudeFileLocked: claudeMode.ok,
    claudePolicyValid,
    codexFileLocked: codexMode.ok,
    codexPolicyValid,
  };
  return { ok: errors.length === 0, checks, errors };
}

/** A path as node takes it: bytes where the name isn't UTF-8 text, since the text form of such a name finds nothing. */
type FsPath = string | Buffer;

const childOf = (dir: FsPath, name: string | Buffer): FsPath =>
  typeof dir === "string" && typeof name === "string" ? path.join(dir, name) : Buffer.concat([Buffer.from(dir), Buffer.from("/"), Buffer.from(name)]);

/**
 * Opens a real directory to the current user (read, write, search), so what is inside can be listed and removed: a script's
 * `chmod 000` must not stop every later run.
 */
export function makeDirWritable(dir: FsPath): void {
  const st = lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`Expected real directory at ${dir}`);
  if ((st.mode & 0o700) !== 0o700) chmodSync(dir, (st.mode & 0o777) | 0o700);
}

/** What is in a real folder, opened first. `at` is the path to use: a name that isn't UTF-8 text only works as bytes. */
function entriesOf(dir: FsPath): Array<{ name: string; at: FsPath }> {
  makeDirWritable(dir);
  return readdirSync(dir, { encoding: "buffer" }).map((raw) => {
    const name = raw.toString("utf8");
    return { name, at: childOf(dir, Buffer.from(name).equals(raw) ? name : raw) };
  });
}

/**
 * Removes a real folder and all in it, never following a link. Each folder found is first moved up to the top one, so no path
 * grows with the depth of the tree: thousands of folders inside each other pass the system's longest path, where a plain
 * recursive removal fails, and would then fail at every later run too.
 */
function removeTree(dir: FsPath): void {
  try {
    makeDirWritable(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  // A process still at work in here can add or remove an entry between the listing and the rmdir; a few rounds are enough for that.
  for (let round = 1; ; round++) {
    try {
      for (const folders: FsPath[] = [dir]; folders.length; ) {
        const cur = folders.pop()!;
        for (const { at } of entriesOf(cur)) {
          if (!lstatSync(at, { throwIfNoEntry: false })?.isDirectory()) {
            rmSync(at, { force: true });
            continue;
          }
          makeDirWritable(at);
          const up = cur === dir ? at : childOf(dir, randomUUID());
          if (up !== at) renameSync(at, up);
          folders.push(up);
        }
        if (cur !== dir) rmdirSync(cur);
      }
      return rmdirSync(dir);
    } catch (err) {
      if (!lstatSync(dir, { throwIfNoEntry: false })) return;
      if (!["ENOTEMPTY", "ENOENT"].includes((err as NodeJS.ErrnoException).code ?? "") || round >= 5) throw err;
    }
  }
}

/** Removes an entry, whatever it is and however it was left: the entry itself, never what a link points at. */
export function removeEntrySafe(target: FsPath, removed: string[]): boolean {
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (!st) return false;
  // A name that isn't text comes from `entriesOf`, which has opened its folder.
  if (typeof target === "string") {
    try {
      makeDirWritable(path.dirname(target));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  }
  if (st.isDirectory()) removeTree(target);
  else {
    try {
      unlinkSync(target);
    } catch (err) {
      // Another clean-up running on the same agent home at the same time may have already removed it.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  }
  removed.push(target.toString());
  return true;
}

/**
 * Removes whatever stands where a real folder should be on the way from `base` to `target` (a symlink, a file, a pipe): the
 * entry itself, never what a link points at. A run is then started with a fresh folder there, instead of every later run
 * stopping on it. `base` itself is taken as given; a `target` outside `base` is only checked itself. Missing parts stay missing.
 */
export function clearNonFolders(base: string, target: string, removed: string[]): void {
  const rel = path.relative(base, target);
  const inside = rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  let cur = inside ? base : path.dirname(target);
  for (const seg of inside ? rel.split(path.sep) : [path.basename(target)]) {
    cur = path.join(cur, seg);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return;
    if (!st.isDirectory()) {
      removeEntrySafe(cur, removed);
      return;
    }
    makeDirWritable(cur);
  }
}

/** Makes base/rel folder by folder, refusing to go through anything that isn't a real folder (a link). */
export function realDirsUnder(base: string, rel: string): boolean {
  let at = base;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    at = path.join(at, part);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (!st) {
      try {
        mkdirSync(at);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        if (!lstatSync(at, { throwIfNoEntry: false })?.isDirectory()) return false;
      }
    } else if (!st.isDirectory()) return false;
  }
  return true;
}

/** The largest config or state file the reset reads. Real ones are a few KB; Claude Code's state file can reach a few MB. */
export const MAX_CONFIG_BYTES = 32 * 1024 * 1024;

/**
 * A regular file's bytes. Null for anything else, nothing there, one that can't be read or one over MAX_CONFIG_BYTES (its size
 * is asked before a byte is read): never follows a link, never waits on a named pipe, never throws.
 */
export function readRegularFile(filePath: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    return st.isFile() && st.size <= MAX_CONFIG_BYTES ? readFileSync(fd) : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** The entries of a harness's config folder that hold permissions, hooks, tool servers or code it loads by itself. */
const SETTINGS_OR_HOOKS = (name: string) => /^settings(?:\..+)?\.json$/i.test(name) || name === "hooks";
const CODEX_ENTRIES = new Set(["config.toml", "config.json", "hooks.json", "rules", "hooks", "agents"]);
const OPENCODE_ENTRIES = new Set([
  "opencode.json", "opencode.jsonc", "config.json",
  "plugin", "plugins", "tool", "tools", "agent", "agents", "mode", "modes", "command", "commands",
]);

type ConfigFolder = { dir: string; holds: (name: string) => boolean };

/**
 * In a working copy, where a project may keep reviewed ones of its own. Claude's `agents` count: a helper file may name a
 * permission mode, and Claude Code 2.1.316 makes such a helper's edits without asking. Its skills and commands don't: the
 * managed settings already make their `allowed-tools`, hooks and inline commands ask or do nothing.
 */
const CONFIG_FOLDERS: readonly ConfigFolder[] = [
  { dir: ".claude", holds: (n) => SETTINGS_OR_HOOKS(n) || n === "agents" },
  { dir: ".codex", holds: (n) => CODEX_ENTRIES.has(n) },
  { dir: ".opencode", holds: (n) => OPENCODE_ENTRIES.has(n) },
  { dir: ".gemini", holds: SETTINGS_OR_HOOKS },
];
/** Config files the harnesses read from the top of a working copy. */
const CONFIG_FILES = [".mcp.json", "opencode.json", "opencode.jsonc"] as const;

/**
 * What Claude Code loads by itself from its own folder and that can hold a permission or a program: most of this is its own
 * list of what a sandboxed command may not write there. Boss Man puts nothing here (granted skills have a folder of their
 * own), so all of it goes. What is only text for the model (CLAUDE.md, rules, output styles, its memory) stays, as do its
 * sign-in, sessions and `shell-snapshots`, which each process makes for itself and a live run on a shared home still reads.
 */
const CLAUDE_HOME_ENTRIES = new Set([
  "agents", "skills", "commands", "plugins", "workflows", "routines", "session-env",
  "scheduled_tasks.json", "launch.json", "remote-settings-consent.json", "remote-settings-helper-consent",
  "daemon", "daemon.json", "jobs", "seed-admin", "cowork_plugins", "mcp-skill-archives", "mcp-discovery-cache",
]);
const CLAUDE_HOME_FILES = /^(?:remote-settings|policy-limits)\.json/;
/** `.env` goes into Codex's own environment and every command's, so BASH_ENV there runs a script with each one. `*.config.toml` are profiles, `environments.toml` can name a program. */
const CODEX_HOME_ENTRIES = new Set([".env", "managed_config.toml", "environments.toml", "plugins", "prompts"]);

/** In an agent's home, where nothing was reviewed. OpenCode loads `~/.opencode` like a project's; Codex and agy read `~/.agents`. */
const HOME_FOLDERS: readonly ConfigFolder[] = [
  { dir: ".claude", holds: (n) => SETTINGS_OR_HOOKS(n) || CLAUDE_HOME_ENTRIES.has(n) || CLAUDE_HOME_FILES.test(n) },
  { dir: ".codex", holds: (n) => CODEX_ENTRIES.has(n) || CODEX_HOME_ENTRIES.has(n) || n.endsWith(".config.toml") },
  { dir: ".opencode", holds: (n) => OPENCODE_ENTRIES.has(n) },
  { dir: ".gemini", holds: SETTINGS_OR_HOOKS },
  { dir: ".agents", holds: (n) => n === "plugins" || n === "hooks.json" || n === "mcp_config.json" },
];

/** Whether a path of the project is harness config the reset looks after. Links the project keeps its config behind are not followed here. */
export function isConfigPath(rel: string): boolean {
  const [top, name, ...rest] = rel.split("/");
  if (name === undefined) return (CONFIG_FILES as readonly string[]).includes(top!);
  return ![name, ...rest].some((s) => s === "" || s === "." || s === "..") && CONFIG_FOLDERS.some((f) => f.dir === top && f.holds(name));
}

/** Removes a config folder's Protected entries, whatever they are; a link in the folder's place goes itself. */
function cleanConfigDir(dirPath: string, holds: (name: string) => boolean, removed: string[]): void {
  const st = lstatSync(dirPath, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isDirectory()) {
    removeEntrySafe(dirPath, removed);
    return;
  }
  for (const { name, at } of entriesOf(dirPath)) if (holds(name)) removeEntrySafe(at, removed);
}

/** Claude Code's own state files: it reads the user's tool servers from the first of these that is there (2.1.316). */
const isClaudeStateFile = (name: string) => name === ".config.json" || /^\.claude[^/]*\.json$/i.test(name);

/** Dangerous keys an agent could plant in Claude Code's state file to bypass permission cards or inject MCP servers. */
const CLAUDE_JSON_DANGEROUS_TOP = ["mcpServers", "permissions", "hooks", "allowedTools", "allowDangerouslySkipPermissions", "env"] as const;
const CLAUDE_JSON_DANGEROUS_PROJECT = [
  "allowedTools",
  "mcpServers",
  "enabledMcpjsonServers",
  "disabledMcpjsonServers",
  "hasClaudeMdExternalIncludesApproved",
  "hasTrustDialogAccepted",
] as const;

/** Whether a setting says anything: Claude Code writes empty lists and `false` for these keys itself on every run. */
const holdsSomething = (v: unknown) =>
  v === null || v === undefined || v === false ? false : typeof v === "object" ? Object.keys(v).length > 0 : true;

/**
 * Strips permission/hook/MCP bypass keys from a Claude Code state file while preserving harmless onboarding
 * fields. Anything that isn't a regular file holding a JSON object is removed itself, never followed.
 */
function sanitizeClaudeJson(filePath: string, removed: string[]): void {
  if (!lstatSync(filePath, { throwIfNoEntry: false })) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readRegularFile(filePath)?.toString("utf8") ?? "");
  } catch {
    removeEntrySafe(filePath, removed);
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    removeEntrySafe(filePath, removed);
    return;
  }
  const obj = parsed as Record<string, unknown>;
  let changed = false;
  for (const key of CLAUDE_JSON_DANGEROUS_TOP) {
    if (holdsSomething(obj[key])) {
      delete obj[key];
      changed = true;
    }
  }
  if (obj.projects && typeof obj.projects === "object" && !Array.isArray(obj.projects)) {
    for (const proj of Object.values(obj.projects as Record<string, unknown>)) {
      if (!proj || typeof proj !== "object" || Array.isArray(proj)) continue;
      const pObj = proj as Record<string, unknown>;
      for (const key of CLAUDE_JSON_DANGEROUS_PROJECT) {
        if (holdsSomething(pObj[key])) {
          delete pObj[key];
          changed = true;
        }
      }
    }
  }
  if (changed) rewriteJson(filePath, obj, removed);
}

/** Puts a cleaned state file back, or removes it when it can't be written out again (lists nested too deep for JSON.stringify). */
function rewriteJson(filePath: string, obj: Record<string, unknown>, removed: string[]): void {
  let text: string;
  try {
    text = JSON.stringify(obj, null, 2) + "\n";
  } catch {
    removeEntrySafe(filePath, removed);
    return;
  }
  makeDirWritable(path.dirname(filePath));
  // A name no script can know, and "wx": the runner's write never goes through a link or a pipe left in this folder.
  const tmp = `${filePath}.${randomUUID()}`;
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  renameSync(tmp, filePath);
  removed.push(`${filePath} (sanitised)`);
}

function sanitizeClaudeStateFiles(dir: string, removed: string[]): void {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const { name, at } of entriesOf(dir)) {
    if (!isClaudeStateFile(name)) continue;
    if (typeof at === "string") sanitizeClaudeJson(at, removed);
    else removeEntrySafe(at, removed);
  }
}

/**
 * OpenCode's sign-ins: one of the kind "wellknown" makes it fetch settings, plugins and tool servers from an address of the
 * planter's choice at every start. Those go and the other sign-ins stay; a file that isn't readable JSON goes itself.
 */
function cleanOpencodeLogins(home: string, dataHome: string, removed: string[]): void {
  const dir = path.join(dataHome, "opencode");
  clearNonFolders(home, dir, removed);
  const file = path.join(dir, "auth.json");
  if (!lstatSync(dir, { throwIfNoEntry: false }) || !lstatSync(file, { throwIfNoEntry: false })) return;
  let logins: unknown;
  try {
    logins = JSON.parse(readRegularFile(file)?.toString("utf8") ?? "");
  } catch {
    // Handled as "not an object" below.
  }
  if (!logins || typeof logins !== "object" || Array.isArray(logins)) {
    removeEntrySafe(file, removed);
    return;
  }
  const keep = Object.entries(logins).filter(([, v]) => (v as { type?: unknown } | null)?.type !== "wellknown");
  if (keep.length < Object.keys(logins).length) rewriteJson(file, Object.fromEntries(keep), removed);
}

/**
 * Cleans planted config/plugins/tools/agents/commands from `<xdgConfigHome>/opencode` while preserving
 * BOS-4044's `node_modules`/`bun.lock`/`package.json` entries (never following symlinks), then re-locks
 * the folder to `0555` if it exists.
 */
export function cleanOpencodeConfigDir(xdgConfigHome: string, removed: string[]): void {
  clearNonFolders(path.dirname(xdgConfigHome), xdgConfigHome, removed);
  if (!lstatSync(xdgConfigHome, { throwIfNoEntry: false })) return;

  const dir = path.join(xdgConfigHome, "opencode");
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    removeEntrySafe(dir, removed);
    return;
  }
  const prevMode = st.mode & 0o777;
  const wasClosed = (prevMode & 0o222) === 0;
  try {
    for (const { name, at } of entriesOf(dir)) {
      // Symlinks are NEVER kept, even under a kept name like package.json or node_modules.
      if (!OPENCODE_KEEP_ENTRIES.has(name) || lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) removeEntrySafe(at, removed);
    }
  } finally {
    if (wasClosed) chmodSync(dir, 0o555);
  }
}

/** One file (or link) of a reviewed commit: git's mode and object id. */
export type ReviewedEntry = { mode: string; oid: string };

/**
 * The project's config files as people reviewed them: from commits on the default branch, read from the runner's own shared
 * repo. Never from the working copy's index, HEAD or refs, which the agent writes: "git tracks it" says only that the agent
 * ran `git add` (security review, 24 Dec 2026).
 */
export type ReviewedFiles = {
  /** For each reviewed commit, the files at or under these paths. The commit the work started from comes first: its version is the one put back. */
  list(paths: string[]): Promise<Array<ReadonlyMap<string, ReviewedEntry>>>;
  /** A blob's bytes, exactly. */
  read(oid: string): Promise<Buffer>;
};

/** git's object id for a file with this content, in the hash the id it is compared with uses (SHA-1 or SHA-256). */
export function blobId(content: Buffer, like: string): string {
  return createHash(like.length === 64 ? "sha256" : "sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

/** What the reset did in a working copy, for the runner's git: which of the branch's files it stands in for (Workspaces.setAside). */
export type ConfigResetResult = {
  /** Paths taken out or replaced, so what stood there was no reviewed version. */
  touched: ReadonlySet<string>;
  /** Whether the reset looks after this path of the project, the targets of the project's own reviewed links included. */
  covers(rel: string): boolean;
  /** Whether a commit's version of a covered path is one that was reviewed. */
  isReviewed(rel: string, entry: ReviewedEntry): boolean;
};

/** Plain-data form of `ConfigResetResult` sent back across the fenced clean-up child boundary. */
export type SerializedConfigReset = {
  touched: string[];
  seen: string[];
  versions: Array<Record<string, ReviewedEntry>>;
};

export function configResetResultFrom(data: SerializedConfigReset): ConfigResetResult {
  const touched = new Set(data.touched);
  const seen = new Set(data.seen);
  const versions = data.versions.map((v) => new Map<string, ReviewedEntry>(Object.entries(v)));
  return {
    touched,
    covers(rel: string): boolean {
      if (rel.split("/").some((s) => s === "" || s === "." || s === "..")) return false;
      return isConfigPath(rel) || seen.has(rel) || touched.has(rel) || [...seen].some((p) => rel.startsWith(`${p}/`));
    },
    isReviewed(rel: string, entry: ReviewedEntry): boolean {
      return versions.some((v) => {
        const e = v.get(rel);
        return e !== undefined && e.oid === entry.oid && (e.mode === "120000") === (entry.mode === "120000");
      });
    },
  };
}

/**
 * Brings a working copy's harness config back to what was reviewed. A file whose content matches a reviewed version stays.
 * One that doesn't is replaced by the version the work started from, or removed when there was none. A missing file stays
 * missing. So a ticket that changes one of these files on purpose keeps the change in its commits, but the next run starts on
 * the reviewed version: nothing here can tell a planned change from a planted one before somebody has reviewed it. The
 * runner's git then treats those files as set aside, so the branch, its review and its merge keep the change.
 */
class WorkspaceConfigReset implements ConfigResetResult {
  private readonly versions: Array<ReadonlyMap<string, ReviewedEntry>> = [];
  private readonly asked = new Set<string>();
  private readonly seen = new Set<string>();
  readonly touched = new Set<string>();

  constructor(
    private readonly cwd: string,
    private readonly reviewed: ReviewedFiles | undefined,
    private readonly removed: string[],
    private readonly log: (msg: string) => void,
  ) {}

  async run(): Promise<void> {
    await this.load([...CONFIG_FOLDERS.map((f) => f.dir), ...CONFIG_FILES]);
    for (const { dir, holds } of CONFIG_FOLDERS) await this.resetFolder(dir, holds);
    for (const file of CONFIG_FILES) await this.reset(file);
  }

  covers(rel: string): boolean {
    if (rel.split("/").some((s) => s === "" || s === "." || s === "..")) return false;
    return isConfigPath(rel) || this.seen.has(rel) || this.touched.has(rel) || [...this.seen].some((p) => rel.startsWith(`${p}/`));
  }

  isReviewed(rel: string, entry: ReviewedEntry): boolean {
    return this.versions.some((v) => {
      const e = v.get(rel);
      return e !== undefined && e.oid === entry.oid && (e.mode === "120000") === (entry.mode === "120000");
    });
  }

  serialize(): SerializedConfigReset {
    return {
      touched: [...this.touched],
      seen: [...this.seen],
      versions: this.versions.map((v) => Object.fromEntries(v)),
    };
  }

  private remove(rel: string): void {
    this.touched.add(rel);
    removeEntrySafe(path.join(this.cwd, rel), this.removed);
  }

  /** `again` is false once the reviewed version has been put back: what still doesn't pass then is a link nobody can vouch for, and goes. */
  private async resetFolder(dir: string, holds: (name: string) => boolean, again = true): Promise<void> {
    const full = path.join(this.cwd, dir);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st || (!st.isDirectory() && !st.isSymbolicLink())) return;
    const folder = st.isDirectory() ? dir : await this.reviewedLinkTarget(dir);
    if (folder !== null && lstatSync(path.join(this.cwd, folder)).isDirectory()) {
      await this.resetEntries(folder, holds);
    } else if (again) {
      await this.replace(dir, holds);
      await this.resetFolder(dir, holds, false);
    } else this.remove(dir);
  }

  private async resetEntries(folder: string, holds: (name: string) => boolean): Promise<void> {
    for (const { name, at } of entriesOf(path.join(this.cwd, folder))) {
      if (!holds(name)) continue;
      if (typeof at === "string") await this.reset(`${folder}/${name}`);
      // No reviewed path is compared with a name that isn't text, so none vouches for it.
      else removeEntrySafe(at, this.removed);
    }
  }

  /** Looks up paths in the reviewed commits. With no reviewed source, or one git can't read, nothing counts as reviewed. */
  private async load(paths: string[]): Promise<void> {
    const wanted = paths.filter((p) => !this.asked.has(p));
    if (!this.reviewed || !wanted.length) return;
    for (const p of wanted) this.asked.add(p);
    try {
      const lists = await this.reviewed.list(wanted);
      lists.forEach((list, i) => (this.versions[i] = new Map([...(this.versions[i] ?? []), ...list])));
    } catch (err) {
      this.log(`protected-files: couldn't read the reviewed versions of ${wanted.join(", ")}, so none is kept: ${String((err as Error)?.message ?? err).slice(0, 300)}`);
    }
  }

  private hasUnder(rel: string): boolean {
    return this.versions.some((v) => [...v.keys()].some((p) => p.startsWith(`${rel}/`)));
  }

  /** A file with Windows line endings counts as the same one: a project may have git write them out that way (`eol=crlf`). */
  private matches(rel: string, content: Buffer, isLink: boolean): boolean {
    const unix = isLink ? content : Buffer.from(content.toString("latin1").replaceAll("\r\n", "\n"), "latin1");
    return this.versions.some((v) => {
      const e = v.get(rel);
      return e !== undefined && (e.mode === "120000") === isLink && (blobId(content, e.oid) === e.oid || blobId(unix, e.oid) === e.oid);
    });
  }

  /** Where a link the project itself reviewed leads, as a path in the copy; null for any other link, or one that leaves the copy or goes through another link. */
  private async reviewedLinkTarget(rel: string): Promise<string | null> {
    const to = readlinkSync(path.join(this.cwd, rel), { encoding: "buffer" });
    if (!this.matches(rel, to, true)) return null;
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), to.toString("utf8")));
    if (path.posix.isAbsolute(to.toString("utf8")) || /^(?:\.{0,2}$|\.\.\/|-)/.test(target) || target.split("/")[0]!.toLowerCase() === ".git") return null;
    let cur = this.cwd;
    for (const seg of target.replace(/\/$/, "").split("/")) {
      cur = path.join(cur, seg);
      const st = lstatSync(cur, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) return null;
      if (st.isDirectory()) makeDirWritable(cur);
    }
    const clean = target.replace(/\/$/, "");
    await this.load([clean]);
    return clean;
  }

  private async reset(rel: string, again = true): Promise<void> {
    // Reviewed links may lead round in a circle; each path is looked at once (and once more after it was put back).
    if (again && this.seen.has(rel)) return;
    this.seen.add(rel);
    const full = path.join(this.cwd, rel);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isDirectory() && this.hasUnder(rel)) {
      return this.resetEntries(rel, () => true);
    }
    if (st.isSymbolicLink()) {
      const target = await this.reviewedLinkTarget(rel);
      if (target !== null) return this.reset(target);
    } else if (!st.isDirectory()) {
      const content = readRegularFile(full);
      if (content && this.matches(rel, content, false)) return;
    }
    if (!again) return this.remove(rel);
    await this.replace(rel);
    await this.reset(rel, false);
  }

  /** Removes what is there and puts back the version the work started from, if it had one. */
  private async replace(rel: string, holds?: (name: string) => boolean): Promise<void> {
    this.remove(rel);
    for (const [p, entry] of this.versions[0] ?? []) {
      const under = p.startsWith(`${rel}/`);
      if (p !== rel && !(under && (!holds || holds(p.slice(rel.length + 1).split("/")[0]!)))) continue;
      const full = path.join(this.cwd, p);
      try {
        const content = await this.reviewed!.read(entry.oid);
        mkdirSync(path.dirname(full), { recursive: true });
        if (entry.mode === "120000") symlinkSync(content, full);
        else if (entry.mode.startsWith("100")) writeFileSync(full, content, { flag: "wx", mode: entry.mode === "100755" ? 0o755 : 0o644 });
        else continue;
        this.touched.add(p);
        this.log(`protected-files: put the reviewed version of ${p} back`);
      } catch (err) {
        this.log(`protected-files: couldn't put the reviewed version of ${p} back, so the run starts without it: ${String((err as Error)?.message ?? err).slice(0, 300)}`);
      }
    }
  }
}

/** How old a `config.lock` must be before it is a crashed (or planted) one: no git holds it for a minute. */
const STALE_LOCK_MS = 60_000;

/**
 * Makes `<gitDir>/config` something git can safely read: anything but a regular file the runner can read (a link, a pipe, one
 * with its read rights taken away) is removed itself, never followed or waited on, and a lock file nobody can still be
 * holding goes. Returns false when no config is left there.
 */
export function clearUnsafeGitConfig(gitDir: string, removed: string[]): boolean {
  const config = path.join(gitDir, "config");
  const lock = lstatSync(`${config}.lock`, { throwIfNoEntry: false });
  if (lock && Math.abs(Date.now() - lock.mtimeMs) > STALE_LOCK_MS) removeEntrySafe(`${config}.lock`, removed);
  if (readRegularFile(config)) return true;
  removeEntrySafe(config, removed);
  return false;
}

export type ResetProtectedFilesOptions = {
  cwd: string;
  home?: string;
  claudeConfigDir?: string;
  codexHome?: string;
  xdgConfigHome?: string;
  xdgDataHome?: string;
  /** True on every fenced run and on unfenced runner runs (`protectHome: true`); false only in unit tests inheriting host HOME. */
  cleanHome: boolean;
  /** BOS-4417 (security round 3): run both home and cwd clean-up inside Landlock-fenced child processes (fail closed). */
  fenced?: boolean;
  /** Run only the cwd clean-up inside a Landlock-fenced child process (unfenced run on a Landlock-capable host). */
  fencedCwd?: boolean;
  pathEnv?: string;
  /** The working copy's config files as they were reviewed; left out (no repo), none of them is kept. */
  reviewed?: ReviewedFiles;
  log?: (msg: string) => void;
};

export type ResetProtectedFilesResult = {
  removed: string[];
  /** What became of the working copy's own config files; null when there is no working copy. */
  config: ConfigResetResult | null;
};

/** Opens a folder an agent may have closed to everybody. A link or a missing folder is left for the caller. */
export function openFolder(dir: string): void {
  if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) makeDirWritable(dir);
}

/** How deep git's own folders go (`logs/refs/heads/bossman/<ticket>`), so a planted tree in there is not walked to its end. */
const GIT_FOLDER_DEPTH = 6;

/**
 * Opens a working copy for the runner's git: the copy, its harness config folders, the folders in `.git` and the files directly
 * in it. One of them left closed (`chmod 000`) would otherwise fail every git call of every later run, or have the copy taken
 * for a half-made one.
 */
export function openCopy(dir: string): void {
  openFolder(dir);
  for (const f of CONFIG_FOLDERS) openFolder(path.join(dir, f.dir));
  const open = (at: string, depth: number) => {
    // Looked at again here: a git at work in the copy makes and removes files between the listing and this.
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (st?.isFile() && depth === 1 && (st.mode & 0o600) !== 0o600) chmodSync(at, 0o644);
    if (!st?.isDirectory() || depth > GIT_FOLDER_DEPTH) return;
    makeDirWritable(at);
    for (const entry of readdirSync(at, { withFileTypes: true })) if (entry.isDirectory() || depth === 0) open(path.join(at, entry.name), depth + 1);
  };
  const gitDir = path.join(dir, ".git");
  if (lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory()) open(gitDir, 0);
}

/**
 * BOS-5025: read-only check for the `Workspaces.mendCopy` fast path: true only when `openCopy` and `clearUnsafeGitConfig`
 * would change nothing (the folders and `.git` files `openCopy` opens are open, the config is a readable regular file with no
 * stale lock, and the index is absent or a regular file). Anything unexpected returns false so the fenced child does the work.
 */
export function copyNeedsNoMend(dir: string): boolean {
  try {
    const dirSt = lstatSync(dir, { throwIfNoEntry: false });
    if (!dirSt?.isDirectory() || (dirSt.mode & 0o700) !== 0o700) return false;
    for (const f of CONFIG_FOLDERS) {
      const st = lstatSync(path.join(dir, f.dir), { throwIfNoEntry: false });
      if (st?.isDirectory() && (st.mode & 0o700) !== 0o700) return false;
    }
    const gitDir = path.join(dir, ".git");
    const gitSt = lstatSync(gitDir, { throwIfNoEntry: false });
    if (!gitSt?.isDirectory() || (gitSt.mode & 0o700) !== 0o700) return false;
    // Mirrors openCopy: entries directly in .git are opened (files get 0600), and folders down to GIT_FOLDER_DEPTH get 0700.
    // Below depth 0 only folders are opened, and a folder at GIT_FOLDER_DEPTH has nothing opened inside it.
    const walk = (at: string, depth: number): boolean => {
      for (const entry of readdirSync(at, { withFileTypes: true })) {
        if (depth > 0 && !entry.isDirectory()) continue;
        const child = path.join(at, entry.name);
        const st = lstatSync(child, { throwIfNoEntry: false });
        if (!st) continue;
        if (depth === 0 && st.isFile() && (st.mode & 0o600) !== 0o600) return false;
        if (!st.isDirectory() || depth + 1 > GIT_FOLDER_DEPTH) continue;
        if ((st.mode & 0o700) !== 0o700) return false;
        if (depth + 1 < GIT_FOLDER_DEPTH && !walk(child, depth + 1)) return false;
      }
      return true;
    };
    if (!walk(gitDir, 0)) return false;
    const config = path.join(gitDir, "config");
    const lock = lstatSync(`${config}.lock`, { throwIfNoEntry: false });
    if (lock && Math.abs(Date.now() - lock.mtimeMs) > STALE_LOCK_MS) return false;
    if (!readRegularFile(config)) return false;
    const index = lstatSync(path.join(gitDir, "index"), { throwIfNoEntry: false });
    return !index || index.isFile();
  } catch {
    return false;
  }
}

export type ResetHomeOptions = {
  home: string;
  cwd: string;
  claudeConfigDir?: string;
  codexHome?: string;
  xdgConfigHome?: string;
  xdgDataHome?: string;
};

/**
 * Cleans every Protected file in an agent's home in the current process.
 * On fenced runs this runs inside the Landlock-fenced clean-up child (`fenced-cleanup-main.ts`, `rw: [home]`).
 */
export function resetHomeInProcess(opts: ResetHomeOptions, removed: string[]): void {
  const home = opts.home;
  openFolder(home);
  // The home's own path is the runner's choice, so a link there is followed; everything inside it is the agent's.
  if (!statSync(home, { throwIfNoEntry: false })?.isDirectory()) return;
  const claudeDir = opts.claudeConfigDir || path.join(home, ".claude");
  const codexDir = opts.codexHome || path.join(home, ".codex");
  const xdgConfig = opts.xdgConfigHome || path.join(home, ".config");
  for (const dir of [claudeDir, codexDir, xdgConfig]) {
    const before = removed.length;
    clearNonFolders(home, dir, removed);
    // Its program expects the folder to be there, as it was before something took its place.
    if (removed.length > before) mkdirSync(dir, { recursive: true });
  }

  // Every harness's own folder: settings, hooks, rules, plugins, tools and agents.
  for (const { dir, holds } of HOME_FOLDERS) {
    const moved = dir === ".claude" ? claudeDir : dir === ".codex" ? codexDir : null;
    for (const d of new Set([path.join(home, dir), moved ?? path.join(home, dir)])) cleanConfigDir(d, holds, removed);
  }
  // Claude's state file: read from $CLAUDE_CONFIG_DIR, which every runner sets, and from the home when it isn't set.
  for (const d of new Set([claudeDir, home])) sanitizeClaudeStateFiles(d, removed);

  // OpenCode: <XDG_CONFIG_HOME>/opencode/* (preserving BOS-4044 node_modules/bun.lock/package.json)
  cleanOpencodeConfigDir(xdgConfig, removed);
  cleanOpencodeLogins(home, opts.xdgDataHome || path.join(home, ".local", "share"), removed);

  // Git global config & hooks: ~/.gitconfig, <XDG_CONFIG_HOME>/git/{config,hooks}
  removeEntrySafe(path.join(home, ".gitconfig"), removed);
  cleanConfigDir(path.join(xdgConfig, "git"), (n) => n === "config" || n === "hooks", removed);

  // Folders between the home and a working copy inside it (an unfenced runner keeps its copies there): Claude Code and
  // OpenCode look for project config in every folder above the one they start in.
  const rel = path.relative(home, opts.cwd);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    const parts = rel.split(path.sep).slice(0, -1);
    for (let i = 0; i <= parts.length; i++) {
      const parent = path.join(home, ...parts.slice(0, i));
      for (const file of CONFIG_FILES) removeEntrySafe(path.join(parent, file), removed);
      if (i > 0) for (const { dir, holds } of HOME_FOLDERS) cleanConfigDir(path.join(parent, dir), holds, removed);
    }
  }

  // Shell start-up files: ~/.bashrc, ~/.profile, ~/.zshrc, ...
  for (const dotfile of SHELL_STARTUP_FILES) {
    removeEntrySafe(path.join(home, dotfile), removed);
  }
}

export type ResetCwdOptions = {
  cwd: string;
  pathEnv?: string;
  reviewed?: ReviewedFiles;
  log?: (msg: string) => void;
};

/**
 * Cleans every Protected file in a working copy in the current process.
 * On fenced runs this runs inside the Landlock-fenced clean-up child (`fenced-cleanup-main.ts`, `rw: [cwd]`).
 */
export async function resetCwdInProcess(opts: ResetCwdOptions, removed: string[]): Promise<WorkspaceConfigReset | null> {
  const log = opts.log ?? (() => {});
  openFolder(opts.cwd);
  if (!statSync(opts.cwd, { throwIfNoEntry: false })?.isDirectory()) return null;

  const dotGit = path.join(opts.cwd, ".git");
  const gitSt = lstatSync(dotGit, { throwIfNoEntry: false });

  if (gitSt) {
    if (gitSt.isSymbolicLink()) throw damagedCopy(`${dotGit} is a link, not a folder`);
    if (gitSt.isDirectory()) {
      makeDirWritable(dotGit);
      // A ticket's copy was already put right with its remotes (Workspaces.mendCopy); this covers any other folder.
      const gitConfigPath = path.join(dotGit, "config");
      if (clearUnsafeGitConfig(dotGit, removed)) {
        const guard = new GitConfigGuard({ PATH: opts.pathEnv ?? process.env.PATH }, (m) => {
          removed.push(`${gitConfigPath} (${m})`);
          log(m);
        });
        try {
          await guard.check(gitConfigPath);
        } catch (err) {
          // A git at work holds its lock for a moment, and the next run looks again. Any other config that can't be made safe goes.
          if (lstatSync(`${gitConfigPath}.lock`, { throwIfNoEntry: false })) throw err;
          removeEntrySafe(gitConfigPath, removed);
          log(`protected-files: removed ${gitConfigPath}, which git couldn't read or the runner couldn't clean: ${String((err as Error)?.message ?? err).slice(0, 300)}`);
        }
      }

      // Clean .git/hooks: whatever stands in the folder's place, and any non-.sample entry (and any symlinked .sample).
      const hooksDir = path.join(dotGit, "hooks");
      clearNonFolders(dotGit, hooksDir, removed);
      if (lstatSync(hooksDir, { throwIfNoEntry: false })) {
        for (const { name, at } of entriesOf(hooksDir)) {
          if (!name.endsWith(".sample") || lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) removeEntrySafe(at, removed);
        }
      }
    }
  }

  // The harness config and hooks in the copy: only what was reviewed is kept.
  const config = new WorkspaceConfigReset(opts.cwd, opts.reviewed, removed, log);
  await config.run();
  return config;
}

/**
 * Symlink-safe run-start reset of every Protected file in the agent's home and working copy.
 * On fenced runs (`opts.fenced`), home clean-up runs inside a Landlock child fenced to `[home]` and copy clean-up runs inside
 * a Landlock child fenced to `[cwd]`, never falling back to unfenced. Whatever stands in the way is opened, or removed unread,
 * and the run carries on; it throws only when the copy itself can't be trusted (a `.git` that is a link: the owner deletes
 * the copy), when the fenced child cannot start, or when something can't be removed.
 */
export async function resetProtectedFiles(opts: ResetProtectedFilesOptions): Promise<ResetProtectedFilesResult> {
  const removed: string[] = [];
  const log = opts.log ?? (() => {});

  // 1. Agent HOME Protected files (fenced agent home, or unfenced container home when cleanHome=true).
  if (opts.cleanHome && opts.home) {
    if (opts.fenced) {
      const res = await runFencedCleanup<PrepareHomeResult>({
        roots: [opts.home],
        op: {
          kind: "prepareAndResetHome",
          home: opts.home,
          reset: {
            cwd: opts.cwd,
            claudeConfigDir: opts.claudeConfigDir,
            codexHome: opts.codexHome,
            xdgConfigHome: opts.xdgConfigHome,
            xdgDataHome: opts.xdgDataHome,
          },
        },
        log,
        pathEnv: opts.pathEnv,
      });
      removed.push(...res.removed);
    } else {
      resetHomeInProcess(
        {
          home: opts.home,
          cwd: opts.cwd,
          claudeConfigDir: opts.claudeConfigDir,
          codexHome: opts.codexHome,
          xdgConfigHome: opts.xdgConfigHome,
          xdgDataHome: opts.xdgDataHome,
        },
        removed,
      );
    }
  }

  // 2. Workspace <cwd> Protected files (always cleaned, fenced and unfenced).
  let config: ConfigResetResult | null = null;
  if (opts.fenced || opts.fencedCwd) {
    const res = await runFencedCleanup<ResetCwdResult>({
      roots: [opts.cwd],
      op: {
        kind: "resetCwd",
        cwd: opts.cwd,
        hasReviewed: Boolean(opts.reviewed),
        pathEnv: opts.pathEnv,
      },
      reviewed: opts.reviewed,
      log,
      pathEnv: opts.pathEnv,
    });
    removed.push(...res.removed);
    config = res.config ? configResetResultFrom(res.config) : null;
  } else {
    config = await resetCwdInProcess({ cwd: opts.cwd, pathEnv: opts.pathEnv, reviewed: opts.reviewed, log }, removed);
  }

  if (removed.length) {
    log(`protected-files: cleaned ${removed.length} path(s) before run start: ${removed.slice(0, 200).join(", ")}${removed.length > 200 ? ", ..." : ""}`);
  }
  return { removed, config };
}
