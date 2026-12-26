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
import { accessSync, chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { addGitConfig } from "./fence.js";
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
export function removeEntrySafe(target: string, removed: string[]): boolean {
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
  }
}

/** A regular file's bytes. Null for anything else or nothing there: never follows a link, never waits on a named pipe. */
function readRegularFile(filePath: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    return fstatSync(fd).isFile() ? readFileSync(fd) : null;
  } finally {
    closeSync(fd);
  }
}

/** The entries of a harness's config folder that hold permissions, hooks, tool servers or code it loads by itself. */
const SETTINGS_OR_HOOKS = (name: string) => /^settings(?:\..+)?\.json$/i.test(name) || name === "hooks";
const CODEX_ENTRIES = new Set(["config.toml", "config.json", "hooks.json", "rules", "hooks"]);
const OPENCODE_ENTRIES = new Set([
  "opencode.json", "opencode.jsonc", "config.json",
  "plugin", "plugins", "tool", "tools", "agent", "agents", "mode", "modes", "command", "commands",
]);

/** The same folders in an agent's home (`~/.opencode` included: OpenCode loads it like a project's) and in a working copy. */
const CONFIG_FOLDERS: ReadonlyArray<{ dir: string; holds: (name: string) => boolean }> = [
  { dir: ".claude", holds: SETTINGS_OR_HOOKS },
  { dir: ".codex", holds: (n) => CODEX_ENTRIES.has(n) },
  { dir: ".opencode", holds: (n) => OPENCODE_ENTRIES.has(n) },
  { dir: ".gemini", holds: SETTINGS_OR_HOOKS },
];
/** Config files the harnesses read from the top of a working copy. */
const CONFIG_FILES = [".mcp.json", "opencode.json", "opencode.jsonc"] as const;

/** Removes a config folder's Protected entries, whatever they are; a link in the folder's place goes itself. */
function cleanConfigDir(dirPath: string, holds: (name: string) => boolean, removed: string[]): void {
  const st = lstatSync(dirPath, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isDirectory()) {
    removeEntrySafe(dirPath, removed);
    return;
  }
  for (const name of readdirSync(dirPath)) if (holds(name)) removeEntrySafe(path.join(dirPath, name), removed);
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
  if (changed) {
    makeDirWritable(path.dirname(filePath));
    // A name no script can know, and "wx": the runner's write never goes through a link or a pipe left in this folder.
    const tmp = `${filePath}.${randomUUID()}`;
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, filePath);
    removed.push(`${filePath} (sanitised)`);
  }
}

function sanitizeClaudeStateFiles(dir: string, removed: string[]): void {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const name of readdirSync(dir)) if (isClaudeStateFile(name)) sanitizeClaudeJson(path.join(dir, name), removed);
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

/**
 * Brings a working copy's harness config back to what was reviewed. A file whose content matches a reviewed version stays.
 * One that doesn't is replaced by the version the work started from, or removed when there was none. A missing file stays
 * missing. So a ticket that changes one of these files on purpose keeps the change in its commits, but the next run starts on
 * the reviewed version: nothing here can tell a planned change from a planted one before somebody has reviewed it.
 */
class WorkspaceConfigReset {
  private readonly versions: Array<ReadonlyMap<string, ReviewedEntry>> = [];
  private readonly asked = new Set<string>();
  private readonly seen = new Set<string>();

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

  /** `again` is false once the reviewed version has been put back: what still doesn't pass then is a link nobody can vouch for, and goes. */
  private async resetFolder(dir: string, holds: (name: string) => boolean, again = true): Promise<void> {
    const full = path.join(this.cwd, dir);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st || (!st.isDirectory() && !st.isSymbolicLink())) return;
    const folder = st.isDirectory() ? dir : await this.reviewedLinkTarget(dir);
    if (folder !== null && lstatSync(path.join(this.cwd, folder)).isDirectory()) {
      for (const name of readdirSync(path.join(this.cwd, folder))) if (holds(name)) await this.reset(`${folder}/${name}`);
    } else if (again) {
      await this.replace(dir, holds);
      await this.resetFolder(dir, holds, false);
    } else removeEntrySafe(full, this.removed);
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

  private matches(rel: string, content: Buffer, isLink: boolean): boolean {
    return this.versions.some((v) => {
      const e = v.get(rel);
      return e !== undefined && (e.mode === "120000") === isLink && blobId(content, e.oid) === e.oid;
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
      for (const name of readdirSync(full)) await this.reset(`${rel}/${name}`);
      return;
    }
    if (st.isSymbolicLink()) {
      const target = await this.reviewedLinkTarget(rel);
      if (target !== null) return this.reset(target);
    } else if (!st.isDirectory()) {
      const content = readRegularFile(full);
      if (content && this.matches(rel, content, false)) return;
    }
    if (!again) return void removeEntrySafe(full, this.removed);
    await this.replace(rel);
    await this.reset(rel, false);
  }

  /** Removes what is there and puts back the version the work started from, if it had one. */
  private async replace(rel: string, holds?: (name: string) => boolean): Promise<void> {
    removeEntrySafe(path.join(this.cwd, rel), this.removed);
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
 * Makes `<gitDir>/config` something git can safely read: anything but a regular file is removed itself (never followed or
 * waited on), and a lock file nobody can still be holding goes. Returns false when no config is left there.
 */
export function clearUnsafeGitConfig(gitDir: string, removed: string[]): boolean {
  const config = path.join(gitDir, "config");
  const lock = lstatSync(`${config}.lock`, { throwIfNoEntry: false });
  if (lock && Math.abs(Date.now() - lock.mtimeMs) > STALE_LOCK_MS) removeEntrySafe(`${config}.lock`, removed);
  const st = lstatSync(config, { throwIfNoEntry: false });
  if (st?.isFile()) return true;
  if (st) removeEntrySafe(config, removed);
  return false;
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
  /** The working copy's config files as they were reviewed; left out (no repo), none of them is kept. */
  reviewed?: ReviewedFiles;
  log?: (msg: string) => void;
};

export type ResetProtectedFilesResult = {
  removed: string[];
};

/**
 * Symlink-safe run-start reset of every Protected file in the agent's home and working copy.
 * What stands in a home folder's or a git config's place is removed and the run carries on, so one broken file can't stop
 * every later run. It throws only when the copy itself can't be trusted (a `.git` that is a link: the owner deletes the copy)
 * or when something can't be removed.
 */
export async function resetProtectedFiles(opts: ResetProtectedFilesOptions): Promise<ResetProtectedFilesResult> {
  const removed: string[] = [];
  const log = opts.log ?? (() => {});

  // 1. Agent HOME Protected files (fenced agent home, or unfenced container home when cleanHome=true).
  if (opts.cleanHome && opts.home) {
    const home = opts.home;
    // The home's own path is the runner's choice, so a link there is followed; everything inside it is the agent's.
    if (statSync(home, { throwIfNoEntry: false })?.isDirectory()) {
      const claudeDir = opts.claudeConfigDir || path.join(home, ".claude");
      const codexDir = opts.codexHome || path.join(home, ".codex");
      const xdgConfig = opts.xdgConfigHome || path.join(home, ".config");
      for (const dir of [claudeDir, codexDir, xdgConfig]) {
        const before = removed.length;
        clearNonFolders(home, dir, removed);
        // Its program expects the folder to be there, as it was before something took its place.
        if (removed.length > before) mkdirSync(dir, { recursive: true });
      }

      // Every harness's own folder: settings, hooks, rules, plugins, tools and agents. ~/.opencode is loaded like a project's.
      for (const { dir, holds } of CONFIG_FOLDERS) {
        const moved = dir === ".claude" ? claudeDir : dir === ".codex" ? codexDir : null;
        for (const d of new Set([path.join(home, dir), moved ?? path.join(home, dir)])) cleanConfigDir(d, holds, removed);
      }
      // Claude's state file: read from $CLAUDE_CONFIG_DIR, which every runner sets, and from the home when it isn't set.
      for (const d of new Set([claudeDir, home])) sanitizeClaudeStateFiles(d, removed);

      // OpenCode: <XDG_CONFIG_HOME>/opencode/* (preserving BOS-4044 node_modules/bun.lock/package.json)
      cleanOpencodeConfigDir(xdgConfig, removed);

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
          if (i > 0) for (const { dir, holds } of CONFIG_FOLDERS) cleanConfigDir(path.join(parent, dir), holds, removed);
        }
      }

      // Shell start-up files: ~/.bashrc, ~/.profile, ~/.zshrc, ...
      for (const dotfile of SHELL_STARTUP_FILES) {
        removeEntrySafe(path.join(home, dotfile), removed);
      }
    }
  }

  // 2. Workspace <cwd> Protected files (always cleaned, fenced and unfenced).
  if (statSync(opts.cwd, { throwIfNoEntry: false })?.isDirectory()) {
    const dotGit = path.join(opts.cwd, ".git");
    const gitSt = lstatSync(dotGit, { throwIfNoEntry: false });

    if (gitSt) {
      if (gitSt.isSymbolicLink()) throw damagedCopy(`${dotGit} is a link, not a folder`);
      if (gitSt.isDirectory()) {
        // A ticket's copy was already put right with its remotes (Workspaces.mendCopy); this covers any other folder.
        const gitConfigPath = path.join(dotGit, "config");
        if (clearUnsafeGitConfig(dotGit, removed)) {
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
      }
    }

    // The harness config and hooks in the copy: only what was reviewed is kept.
    await new WorkspaceConfigReset(opts.cwd, opts.reviewed, removed, log).run();
  }

  if (removed.length) {
    log(`protected-files: cleaned ${removed.length} planted path(s) before run start: ${removed.join(", ")}`);
  }
  return { removed };
}
