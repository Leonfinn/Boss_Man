// BOS-332: the runner's own git must not run programs a shared repo's config names.
//
// Git has no switch to skip a repo's own config file, and many keys in it make git run a program
// (filter.<x>.clean/smudge/process, diff.external, diff.<x>.textconv/command, merge.<x>.driver,
// gpg.program, core.sshCommand, credential.helper, include.path to a file holding any of these...).
// Most of them are wildcard keys, so a per-key override in GIT_CONFIG_* can never cover them all.
// Instead the daemon keeps an allowlist: before each of its git calls it reads the config file that
// call will use and removes every key not on the list. A denylist would miss the next key git adds.
//
// Why remove, not refuse: refusing would stall every ticket in the project until a human edited the
// file; removing heals it, and protects the agents' own git (which shares the file) as well. Every
// removed key is logged by name (never by value), so a key wrongly removed shows at once and can be
// put back by hand after it's added here.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { removalRules } from "./agent-history.js";
import { fencedCommand } from "./fence.js";

const run = promisify(execFile);

function runGit(args: string[], env: Record<string, string | undefined>, fenceRoot?: string) {
  const fullEnv = { ...env, ...GUARD_ENV } as NodeJS.ProcessEnv;
  // BOS-5044: `--no-pager` skips `check_pager_config` / `read_early_config` (which ignores `--no-includes` and follows
  // `includeIf` on any discovered repo), and `cwd: "/"` stops `setup_git_directory_gently` from discovering an ambient
  // checkout such as `APP_ROOT/.git` when running inside the fenced clean-up child (where `APP_ROOT` is read-only and
  // an `actions/checkout@v7` `includeIf` pointing into `$RUNNER_TEMP` fails with Landlock EACCES).
  const gitArgs = ["--no-pager", ...args];
  if (!fenceRoot) return run("git", gitArgs, { cwd: "/", env: fullEnv, maxBuffer: 64 * 1024 * 1024 });
  const cmd = fencedCommand(removalRules(fenceRoot), "git", gitArgs);
  return run(cmd.bin, cmd.args, { cwd: "/", env: fullEnv, maxBuffer: 64 * 1024 * 1024 });
}

/**
 * A git refusal already worded for the owner (BOS-3771): a plain sentence first, the file and keys after "Details:".
 * A run that ends on one shows its message as it is; any other git failure is wrapped in a plain sentence first.
 */
export class PlainGitError extends Error {}

/** A ticket's copy the runner refuses as damaged (plain words for the Runs page, the path and the cause under Details). */
export const damagedCopy = (detail: string) =>
  new PlainGitError(
    `This ticket's working copy on the runner is damaged, so the runner won't use it. Delete the ticket's folder from the runner's workspaces and the next run makes a fresh one. Details: ${detail}`,
  );

/** Keys with no subsection, normalised (section and name lower case). */
const PLAIN = new Set([
  "core.repositoryformatversion",
  "core.bare",
  "core.filemode",
  "core.logallrefupdates",
  "core.ignorecase",
  "core.precomposeunicode",
  "core.symlinks",
  "extensions.objectformat",
  "user.name",
  "user.email",
  "gc.auto",
  "gc.pruneexpire",
  "gc.worktreepruneexpire",
  "gc.reflogexpire",
  "gc.reflogexpireunreachable",
]);

/** Allowed keys with a subsection: section.subsection.name, the subsection matched as given. */
const SUB: Array<{ section: string; subsection: (s: string) => boolean; names: Set<string> }> = [
  { section: "remote", subsection: (s) => s === "origin", names: new Set(["url", "fetch"]) },
  // A ticket's clone (BOS-323) reads other tickets' branches through a remote named shared.
  { section: "remote", subsection: (s) => s === "shared", names: new Set(["url", "fetch"]) },
  { section: "branch", subsection: () => true, names: new Set(["remote", "merge"]) },
  { section: "bossman", subsection: (s) => s.startsWith("ticket-"), names: new Set(["base"]) },
];

/**
 * Whether a key, as `git config --list` prints it (section and name lower case, subsection as written),
 * may stay. The subsection is everything between the first and the last dot, so it may itself hold dots.
 */
export function allowedKey(key: string): boolean {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  if (first <= 0 || last === key.length - 1) return false;
  const section = key.slice(0, first).toLowerCase();
  const name = key.slice(last + 1).toLowerCase();
  if (first === last) return PLAIN.has(`${section}.${name}`);
  const subsection = key.slice(first + 1, last);
  return SUB.some((s) => s.section === section && s.names.has(name) && s.subsection(subsection));
}

/** Only these reach the guard's own git: nothing from a global or system config, no prompts. */
const GUARD_ENV = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };

/**
 * The keys in a config file, read the way git reads it but without following include.path, so
 * reading it runs nothing. `--null` puts each entry as key, newline, value, NUL (no newline when
 * the key has no value), so a value with newlines can't fake a key.
 */
async function listKeys(file: string, env: Record<string, string | undefined>, fenceRoot?: string): Promise<string[]> {
  const { stdout } = await runGit(["config", "--file", file, "--no-includes", "--list", "--null"], env, fenceRoot);
  return stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.split("\n", 1)[0]!);
}

/** git's message when another process holds `<file>.lock` (the guard's git runs with no locale, so in English). */
const LOCKED = /could not lock config file/i;

/**
 * Sections the guard never removes whole (BOS-797): without core.bare, core.repositoryformatversion and
 * extensions.objectformat a shared bare repo (sha256 most of all) can't be read; without the remotes nothing fetches.
 * `section` is the key minus its name: the section name matches in any case, a subsection exactly, as git does.
 */
export function keptSection(section: string): boolean {
  const dot = section.indexOf(".");
  const name = (dot < 0 ? section : section.slice(0, dot)).toLowerCase();
  if (dot < 0) return name === "core" || name === "extensions";
  const sub = section.slice(dot + 1);
  return name === "remote" && (sub === "origin" || sub === "shared");
}

export type GuardLog = (message: string) => void;

/**
 * Keeps one config file to the allowlist. A file whose content matches the last one seen clean is
 * skipped (one read and a hash). Calls for the same file run one at a time in this process; across
 * processes git's own config.lock serialises the writes. Fails closed: if a key can't be removed, or
 * any is still there afterwards, it throws and the caller's git call must not run.
 */
export class GitConfigGuard {
  private readonly clean = new Map<string, string>();
  private readonly busy = new Map<string, Promise<unknown>>();

  constructor(
    private readonly env: { PATH?: string } = { PATH: process.env.PATH },
    private readonly log: GuardLog = (m) => console.warn(`[runner] ${m}`),
  ) {}

  async check(file: string, fenceRoot?: string): Promise<void> {
    const resolved = path.resolve(file);
    const prev = this.busy.get(resolved) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => this.checkNow(resolved, fenceRoot));
    this.busy.set(resolved, next);
    try {
      await next;
    } finally {
      if (this.busy.get(resolved) === next) this.busy.delete(resolved);
    }
  }

  private hash(file: string): string | null {
    try {
      // BOS-4417: never read through a link (git would then edit the file it points at) nor wait for ever on a named pipe.
      if (!lstatSync(file).isFile()) throw new PlainGitError(`The runner stopped because a git settings file isn't a regular file. Details: ${file}`);
      return createHash("sha256").update(readFileSync(file)).digest("hex");
    } catch (err) {
      // No config yet (a clone being made): nothing for git to read either.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  private async checkNow(file: string, fenceRoot?: string): Promise<void> {
    const before = this.hash(file);
    if (before === null || this.clean.get(file) === before) return;
    const env = { PATH: this.env.PATH };
    const bad = [...new Set((await listKeys(file, env, fenceRoot)).filter((k) => !allowedKey(k)))];
    for (const key of bad) {
      const failed = await runGit(["config", "--file", file, "--unset-all", key], env, fenceRoot).then(
        () => null,
        (err: { stderr?: string }) => String(err.stderr ?? ""),
      );
      if (failed !== null) {
        const section = key.slice(0, key.lastIndexOf("."));
        // BOS-797: a held config.lock (an agent's git writing at that moment) is the usual failure. Don't fall back
        // then: the lock may be free a moment later, and the fallback would take every allowed key in the section
        // with it. The check below throws, the caller's git doesn't run, and the next call tries again.
        if (LOCKED.test(failed)) {
          this.log(`git config guard: couldn't remove ${key} from ${file}, its config.lock is held; will try again (BOS-797)`);
          continue;
        }
        // A key git won't name on the command line (an odd subsection): drop its whole section instead, unless the
        // repo can't work without that section; then the check below refuses the git call.
        if (keptSection(section)) {
          this.log(`git config guard: couldn't remove ${key} from ${file}, and won't remove its whole [${section}] section (BOS-797)`);
          continue;
        }
        await runGit(["config", "--file", file, "--remove-section", section], env, fenceRoot).catch(() => undefined);
      }
      this.log(`git config guard: removed ${key} from ${file} (not on the runner's allowlist, BOS-332)`);
    }
    // Hashed on both sides of the verifying read: only content that was the same throughout is remembered as clean,
    // so a write landing mid-check is looked at again next time instead of being cached.
    const h1 = this.hash(file);
    const left = (await listKeys(file, env, fenceRoot)).filter((k) => !allowedKey(k));
    if (left.length)
      throw new PlainGitError(
        `The runner stopped because a git setting it doesn't allow keeps coming back. Press Restart in Settings → Server and runner → Runner; if it happens again, ask for help. Details: ${file} still holds ${[...new Set(left)].join(", ")}, which the runner couldn't remove.`,
      );
    if (h1 !== null && h1 === this.hash(file)) this.clean.set(file, h1);
  }
}
