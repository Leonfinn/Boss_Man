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
import { execFile } from "node:child_process";
import { accessSync, chmodSync, constants, lstatSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { addGitConfig } from "./fence.js";
import { GitConfigGuard } from "./git-config-guard.js";

const execFileAsync = promisify(execFile);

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
    features: { ...existingFeatures, codex_hooks: false },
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

/** Ensures a real directory is writable by the current user so planted read-only entries inside can be removed. */
function makeDirWritable(dir: string): void {
  const st = lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`Expected real directory at ${dir}`);
  if ((st.mode & 0o700) !== 0o700) chmodSync(dir, (st.mode & 0o777) | 0o700);
}

/** Recursively makes real directories writable without ever following symlinks, then removes the tree safely. */
function removeEntrySafe(target: string, removed: string[]): boolean {
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (!st) return false;
  makeDirWritable(path.dirname(target));
  if (st.isSymbolicLink() || !st.isDirectory()) {
    unlinkSync(target);
    removed.push(target);
    return true;
  }
  const makeWritableTree = (dir: string) => {
    makeDirWritable(dir);
    for (const name of readdirSync(dir)) {
      const child = path.join(dir, name);
      const cst = lstatSync(child);
      if (cst.isDirectory()) makeWritableTree(child);
    }
  };
  makeWritableTree(target);
  rmSync(target, { recursive: true, force: false });
  removed.push(target);
  return true;
}

/**
 * Resolves a nested directory beneath `base` segment-by-segment using `lstatSync`.
 * Never follows a symlink: returns `{ status: "symlink", at }` if any segment is a symlink.
 */
function inspectRealDir(
  base: string,
  relSegments: string[],
): { status: "missing" } | { status: "symlink"; at: string } | { status: "not-dir"; at: string } | { status: "ok"; dir: string } {
  let cur = base;
  for (const seg of relSegments) {
    cur = path.join(cur, seg);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return { status: "missing" };
    if (st.isSymbolicLink()) return { status: "symlink", at: cur };
    if (!st.isDirectory()) return { status: "not-dir", at: cur };
  }
  return { status: "ok", dir: cur };
}

/** Cleans `settings*.json` and `hooks` inside a `.claude` or `.gemini` config folder, never following symlinks. */
function cleanSettingsAndHooksDir(dirPath: string, removed: string[]): void {
  const st = lstatSync(dirPath, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink()) {
    removeEntrySafe(dirPath, removed);
    return;
  }
  if (!st.isDirectory()) return;
  for (const name of readdirSync(dirPath)) {
    if (/^settings(?:\..+)?\.json$/i.test(name) || name === "hooks") {
      removeEntrySafe(path.join(dirPath, name), removed);
    }
  }
}

/** Dangerous keys an agent could plant in `~/.claude.json` to bypass permission cards or inject MCP servers. */
const CLAUDE_JSON_DANGEROUS_TOP = ["mcpServers", "permissions", "hooks", "allowedTools", "allowDangerouslySkipPermissions"] as const;
const CLAUDE_JSON_DANGEROUS_PROJECT = [
  "allowedTools",
  "mcpServers",
  "enabledMcpjsonServers",
  "disabledMcpjsonServers",
  "hasClaudeMdExternalIncludesApproved",
  "hasTrustDialogAccepted",
] as const;

/**
 * Strips permission/hook/MCP bypass keys from `~/.claude.json` while preserving harmless onboarding
 * fields. If `~/.claude.json` is a symlink or invalid JSON, unlinks it safely without following symlinks.
 */
function sanitizeClaudeJson(filePath: string, removed: string[]): void {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink() || !st.isFile()) {
    removeEntrySafe(filePath, removed);
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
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
    if (key in obj) {
      delete obj[key];
      changed = true;
    }
  }
  if (obj.projects && typeof obj.projects === "object" && !Array.isArray(obj.projects)) {
    for (const proj of Object.values(obj.projects as Record<string, unknown>)) {
      if (!proj || typeof proj !== "object" || Array.isArray(proj)) continue;
      const pObj = proj as Record<string, unknown>;
      for (const key of CLAUDE_JSON_DANGEROUS_PROJECT) {
        if (key in pObj) {
          delete pObj[key];
          changed = true;
        }
      }
    }
  }
  if (changed) {
    makeDirWritable(path.dirname(filePath));
    const tmp = `${filePath}.bossman-clean-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, filePath);
    removed.push(`${filePath} (sanitised)`);
  }
}

/**
 * Cleans planted config/plugins/tools/agents/commands from `<xdgConfigHome>/opencode` while preserving
 * BOS-4044's `node_modules`/`bun.lock`/`package.json` entries (never following symlinks), then re-locks
 * the folder to `0555` if it exists.
 */
export function cleanOpencodeConfigDir(xdgConfigHome: string, removed: string[]): void {
  const xdgSt = lstatSync(xdgConfigHome, { throwIfNoEntry: false });
  if (!xdgSt) return;
  if (xdgSt.isSymbolicLink()) throw new Error(`Refusing to traverse symlinked XDG_CONFIG_HOME: ${xdgConfigHome}`);
  if (!xdgSt.isDirectory()) return;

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
    makeDirWritable(dir);
    for (const name of readdirSync(dir)) {
      const child = path.join(dir, name);
      const cst = lstatSync(child);
      // Symlinks are NEVER kept, even under a kept name like package.json or node_modules.
      if (cst.isSymbolicLink() || !OPENCODE_KEEP_ENTRIES.has(name)) {
        removeEntrySafe(child, removed);
      }
    }
  } finally {
    if (wasClosed) chmodSync(dir, 0o555);
  }
}

/** Returns the set of repo-relative POSIX paths tracked by git in `cwd` (empty set if `cwd` is not a git repo). */
async function trackedGitFiles(cwd: string, envPath: string | undefined): Promise<Set<string>> {
  const { stdout } = await execFileAsync("git", ["ls-files", "-z"], {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
    env: {
      PATH: envPath ?? process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: "/dev/null",
      GIT_CONFIG_KEY_1: "core.fsmonitor",
      GIT_CONFIG_VALUE_1: "false",
    } as NodeJS.ProcessEnv,
  });
  return new Set(stdout.split("\0").filter(Boolean));
}

function hasTrackedUnder(tracked: ReadonlySet<string>, relPrefix: string): boolean {
  const prefix = relPrefix.endsWith("/") ? relPrefix : `${relPrefix}/`;
  for (const p of tracked) if (p === relPrefix || p.startsWith(prefix)) return true;
  return false;
}

/**
 * Removes an untracked file, symlink, or directory tree at `cwd/relPath` without deleting any tracked git file
 * and without ever following symlinks.
 */
function removeUntrackedPath(cwd: string, relPath: string, tracked: ReadonlySet<string>, removed: string[]): void {
  const full = path.join(cwd, relPath);
  const st = lstatSync(full, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    if (!tracked.has(relPath)) removeEntrySafe(full, removed);
    return;
  }
  if (!hasTrackedUnder(tracked, relPath)) {
    removeEntrySafe(full, removed);
    return;
  }
  for (const name of readdirSync(full)) {
    removeUntrackedPath(cwd, `${relPath}/${name}`, tracked, removed);
  }
}

export type ResetProtectedFilesOptions = {
  cwd: string;
  home?: string;
  claudeConfigDir?: string;
  codexHome?: string;
  xdgConfigHome?: string;
  /** True on every fenced run and on unfenced runner runs (`protectHome: true`); false only in unit tests inheriting host HOME. */
  cleanHome: boolean;
  pathEnv?: string;
  log?: (msg: string) => void;
};

export type ResetProtectedFilesResult = {
  removed: string[];
};

/**
 * Symlink-safe run-start reset of every Protected file in the agent's home and working copy.
 * Fails closed (throws) if a container directory (`.git`, `XDG_CONFIG_HOME`) is a symlink or if
 * `.git/config` cannot be cleaned back to the allowlist.
 */
export async function resetProtectedFiles(opts: ResetProtectedFilesOptions): Promise<ResetProtectedFilesResult> {
  const removed: string[] = [];
  const log = opts.log ?? (() => {});

  // 1. Agent HOME Protected files (fenced agent home, or unfenced container home when cleanHome=true).
  if (opts.cleanHome && opts.home) {
    const home = opts.home;
    const homeSt = lstatSync(home, { throwIfNoEntry: false });
    if (homeSt?.isDirectory()) {
      const claudeDir = opts.claudeConfigDir || path.join(home, ".claude");
      const codexDir = opts.codexHome || path.join(home, ".codex");
      const xdgConfig = opts.xdgConfigHome || path.join(home, ".config");

      // Claude: ~/.claude/settings*.json, ~/.claude/hooks, ~/.claude.json
      cleanSettingsAndHooksDir(claudeDir, removed);
      sanitizeClaudeJson(path.join(home, ".claude.json"), removed);

      // Codex: ~/.codex/config.toml, config.json, hooks.json, rules/, hooks/
      const codexSt = lstatSync(codexDir, { throwIfNoEntry: false });
      if (codexSt?.isSymbolicLink()) {
        removeEntrySafe(codexDir, removed);
      } else if (codexSt?.isDirectory()) {
        for (const name of ["config.toml", "config.json", "hooks.json", "rules", "hooks"]) {
          removeEntrySafe(path.join(codexDir, name), removed);
        }
      }

      // OpenCode: <XDG_CONFIG_HOME>/opencode/* (preserving BOS-4044 node_modules/bun.lock/package.json)
      cleanOpencodeConfigDir(xdgConfig, removed);

      // Git global config & hooks: ~/.gitconfig, <XDG_CONFIG_HOME>/git/{config,hooks}
      removeEntrySafe(path.join(home, ".gitconfig"), removed);
      const xdgGit = inspectRealDir(xdgConfig, ["git"]);
      if (xdgGit.status === "symlink") {
        removeEntrySafe(xdgGit.at, removed);
      } else if (xdgGit.status === "ok") {
        removeEntrySafe(path.join(xdgGit.dir, "config"), removed);
        removeEntrySafe(path.join(xdgGit.dir, "hooks"), removed);
      }

      // Shell start-up files: ~/.bashrc, ~/.profile, ~/.zshrc, ...
      for (const dotfile of SHELL_STARTUP_FILES) {
        removeEntrySafe(path.join(home, dotfile), removed);
      }

      // Antigravity / Gemini: ~/.gemini/settings*.json, ~/.gemini/hooks
      cleanSettingsAndHooksDir(path.join(home, ".gemini"), removed);
    }
  }

  // 2. Workspace <cwd> Protected files (always cleaned, fenced and unfenced).
  const cwdSt = lstatSync(opts.cwd, { throwIfNoEntry: false });
  if (cwdSt?.isDirectory()) {
    const dotGit = path.join(opts.cwd, ".git");
    const gitSt = lstatSync(dotGit, { throwIfNoEntry: false });
    let tracked = new Set<string>();

    if (gitSt) {
      if (gitSt.isSymbolicLink()) {
        throw new Error(`Refusing to start run: ${dotGit} is a symlink`);
      }
      if (gitSt.isDirectory()) {
        // Check .git/config via GitConfigGuard (never follow a symlinked .git/config).
        const gitConfigPath = path.join(dotGit, "config");
        const cfgSt = lstatSync(gitConfigPath, { throwIfNoEntry: false });
        if (cfgSt?.isSymbolicLink()) {
          throw new Error(`Refusing to start run: ${gitConfigPath} is a symlink`);
        }
        if (cfgSt?.isFile()) {
          const guard = new GitConfigGuard({ PATH: opts.pathEnv ?? process.env.PATH }, (m) => {
            removed.push(`${gitConfigPath} (${m})`);
            log(m);
          });
          await guard.check(gitConfigPath);
        }

        // Clean .git/hooks: remove symlinked hooks dir or any non-.sample entry (and any symlinked .sample).
        const hooksDir = path.join(dotGit, "hooks");
        const hooksSt = lstatSync(hooksDir, { throwIfNoEntry: false });
        if (hooksSt?.isSymbolicLink()) {
          removeEntrySafe(hooksDir, removed);
        } else if (hooksSt?.isDirectory()) {
          for (const name of readdirSync(hooksDir)) {
            const entry = path.join(hooksDir, name);
            const est = lstatSync(entry);
            if (!name.endsWith(".sample") || est.isSymbolicLink()) {
              removeEntrySafe(entry, removed);
            }
          }
        }

        tracked = await trackedGitFiles(opts.cwd, opts.pathEnv);
      }
    }

    // Untracked workspace Claude config & hooks
    const wsClaude = path.join(opts.cwd, ".claude");
    const wsClaudeSt = lstatSync(wsClaude, { throwIfNoEntry: false });
    if (wsClaudeSt?.isSymbolicLink()) {
      if (!tracked.has(".claude")) removeEntrySafe(wsClaude, removed);
    } else if (wsClaudeSt?.isDirectory()) {
      for (const name of readdirSync(wsClaude)) {
        if (/^settings(?:\..+)?\.json$/i.test(name) || name === "hooks") {
          removeUntrackedPath(opts.cwd, `.claude/${name}`, tracked, removed);
        }
      }
    }
    removeUntrackedPath(opts.cwd, ".mcp.json", tracked, removed);

    // Untracked workspace Codex config, hooks & rules
    const wsCodex = path.join(opts.cwd, ".codex");
    const wsCodexSt = lstatSync(wsCodex, { throwIfNoEntry: false });
    if (wsCodexSt?.isSymbolicLink()) {
      if (!tracked.has(".codex")) removeEntrySafe(wsCodex, removed);
    } else if (wsCodexSt?.isDirectory()) {
      for (const name of ["config.toml", "config.json", "hooks.json", "rules", "hooks"]) {
        removeUntrackedPath(opts.cwd, `.codex/${name}`, tracked, removed);
      }
    }

    // Untracked workspace OpenCode config & plugins
    removeUntrackedPath(opts.cwd, "opencode.json", tracked, removed);
    removeUntrackedPath(opts.cwd, "opencode.jsonc", tracked, removed);
    const wsOpencode = path.join(opts.cwd, ".opencode");
    const wsOpencodeSt = lstatSync(wsOpencode, { throwIfNoEntry: false });
    if (wsOpencodeSt?.isSymbolicLink()) {
      if (!tracked.has(".opencode")) removeEntrySafe(wsOpencode, removed);
    } else if (wsOpencodeSt?.isDirectory()) {
      for (const name of ["opencode.json", "opencode.jsonc", "config.json", "plugin", "plugins", "tool", "tools", "agent", "agents", "command", "commands"]) {
        removeUntrackedPath(opts.cwd, `.opencode/${name}`, tracked, removed);
      }
    }

    // Untracked workspace Gemini/Antigravity config & hooks
    const wsGemini = path.join(opts.cwd, ".gemini");
    const wsGeminiSt = lstatSync(wsGemini, { throwIfNoEntry: false });
    if (wsGeminiSt?.isSymbolicLink()) {
      if (!tracked.has(".gemini")) removeEntrySafe(wsGemini, removed);
    } else if (wsGeminiSt?.isDirectory()) {
      for (const name of readdirSync(wsGemini)) {
        if (/^settings(?:\..+)?\.json$/i.test(name) || name === "hooks") {
          removeUntrackedPath(opts.cwd, `.gemini/${name}`, tracked, removed);
        }
      }
    }
  }

  if (removed.length) {
    log(`protected-files: cleaned ${removed.length} planted path(s) before run start: ${removed.join(", ")}`);
  }
  return { removed };
}
