/**
 * STOPGAP (BOS-4417 / DR-095 ticket 11, Jane's security condition C1):
 * Written against today's text permission rules so every readable write (edit tool, redirect, cp, mv,
 * tee, sed -i, git config, etc.) to a Protected file (harness settings/hooks, git config/hooks,
 * ~/.gitconfig, shell start-up files) reaches that company's CEO first, never silently, while writes
 * to an agent's own Claude memory folder raise no card.
 *
 * This guard is a temporary stopgap that DR-095 ticket 2's shared `reachOf` function takes over
 * (DR-095 section 14). The runner's managed-policy locks, runtime overrides and run-start reset
 * (`apps/runner/src/protected-files.ts`) are permanent and stay.
 */
import type { PermissionInfo } from "./policy.js";

export const PROTECTED_FILE_RULE = "Writing to files that hold an agent's permissions or start-up rules goes to the CEO first";

const SHELL_STARTUP_BASENAMES = new Set([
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
]);

/** Longer than Linux lets one argument be (128 KiB), so a command that can run is always read, not guessed from its words. */
const MAX_SCAN_LENGTH = 200_000;
const MAX_SCAN_DEPTH = 4;
/** Characters of file paths one request may have resolved. Ordinary commands use a few thousand; past this the command is judged by the words in it (mentionsProtected), so a long one can't keep the server busy. */
const MAX_PATH_WORK = 2_000_000;
const META = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"]);
const WRAPPERS = new Set(["env", "sudo", "nohup", "command", "builtin", "nice", "time", "timeout", "stdbuf", "setsid", "ionice"]);
const RESERVED = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}"]);
const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash", "rbash", "mksh"]);
const NO_FILE_TARGET = /^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/;

/** Normalises a raw file path (quotes, home/config env prefixes, `./`, `//`, `..`) into POSIX segments. */
function normalizeProtectedCandidate(rawPath: string): { isAbs: boolean; segs: string[] } | null {
  let s = rawPath.trim();
  if (!s) return null;
  if (s.startsWith("file://")) s = s.slice(7);
  // Strip matching outer quotes.
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    s = s.slice(1, -1).trim();
  }
  if (!s) return null;
  // Normalise Windows separators if any, and strip trailing punctuation from prose-extracted paths.
  s = s.replace(/\\/g, "/");

  // Expand known home/config env prefixes into virtual canonical roots so `..` resolution stays accurate.
  if (s === "~" || s.startsWith("~/")) {
    s = "/__HOME__" + s.slice(1);
  } else if (/^~[A-Za-z0-9._-]+\//.test(s)) {
    const slash = s.indexOf("/");
    s = "/__HOME__" + s.slice(slash);
  } else if (/^\$(?:\{HOME\}|HOME)(?:\/|$)/.test(s)) {
    const slash = s.indexOf("/");
    s = slash < 0 ? "/__HOME__" : "/__HOME__" + s.slice(slash);
  } else if (/^\$(?:\{CLAUDE_CONFIG_DIR\}|CLAUDE_CONFIG_DIR)(?:\/|$)/.test(s)) {
    const slash = s.indexOf("/");
    s = slash < 0 ? "/__HOME__/.claude" : "/__HOME__/.claude" + s.slice(slash);
  } else if (/^\$(?:\{CODEX_HOME\}|CODEX_HOME)(?:\/|$)/.test(s)) {
    const slash = s.indexOf("/");
    s = slash < 0 ? "/__HOME__/.codex" : "/__HOME__/.codex" + s.slice(slash);
  } else if (/^\$(?:\{XDG_CONFIG_HOME\}|XDG_CONFIG_HOME)(?:\/|$)/.test(s)) {
    const slash = s.indexOf("/");
    s = slash < 0 ? "/__HOME__/.config" : "/__HOME__/.config" + s.slice(slash);
  } else if (/^\$(?:\{GIT_CONFIG_GLOBAL\}|GIT_CONFIG_GLOBAL)(?:\/|$)/.test(s)) {
    const slash = s.indexOf("/");
    s = slash < 0 ? "/__HOME__/.gitconfig" : "/__HOME__/.gitconfig" + s.slice(slash);
  } else if (/^\$(?:\{ZDOTDIR\}|ZDOTDIR)(?:\/|$)/.test(s)) {
    const slash = s.indexOf("/");
    s = slash < 0 ? "/__HOME__" : "/__HOME__" + s.slice(slash);
  }

  const isAbs = s.startsWith("/");
  const stack: string[] = [];
  for (const part of s.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") stack.pop();
      else if (!isAbs) stack.push("..");
    } else {
      stack.push(part);
    }
  }
  return { isAbs, segs: stack };
}

/** True when segments after `.claude` point exclusively inside `projects/<slug>/memory(/...)?` with no traversal. */
function isOwnClaudeMemorySubpath(afterClaude: string[]): boolean {
  if (afterClaude.length < 3) return false;
  if (afterClaude[0] !== "projects") return false;
  const slug = afterClaude[1]!;
  if (!slug || slug === "." || slug === ".." || /[*?[\]{}$`]/.test(slug)) return false;
  if (afterClaude[2] !== "memory") return false;
  return afterClaude.every((seg) => seg !== "..");
}

/**
 * True when `rawPath` points at any Protected file or directory:
 *  - Claude: `.claude/*` (excluding `projects/<slug>/memory/...`), `~/.claude.json`, `.mcp.json`, `/etc/claude-code/*`
 *  - Codex: `.codex/*`, `/etc/codex/*`
 *  - OpenCode: `.config/opencode/*`, `opencode.json`, `opencode.jsonc`, `.opencode/*`
 *  - Git: `.git/config`, `.git/hooks/*`, `.gitconfig`, `.config/git/{config,hooks}`, `/etc/gitconfig`
 *  - Shell start-up files: `.bashrc`, `.bash_profile`, `.bash_login`, `.bash_logout`, `.profile`,
 *    `.zshenv`, `.zshrc`, `.zprofile`, `.zlogin`, `.zlogout`, `.shinit`, `.kshrc`, `/etc/profile`, `/etc/bash.bashrc`, `/etc/profile.d/*`
 *  - Antigravity / Gemini: `.gemini/settings*.json`, `.gemini/hooks/*`
 */
export function isProtectedPath(rawPath: string): boolean {
  const norm = normalizeProtectedCandidate(rawPath);
  if (!norm || norm.segs.length === 0) return false;
  const { isAbs, segs } = norm;
  const lower = segs.map((x) => x.toLowerCase());
  const base = lower[lower.length - 1]!;

  // System-level managed policy and shell/git files under /etc.
  if (isAbs && lower[0] === "etc") {
    if (lower[1] === "claude-code" || lower[1] === "codex" || lower[1] === "gitconfig" || lower[1] === "profile" || lower[1] === "profile.d" || lower[1] === "bash.bashrc") {
      return true;
    }
  }

  // Git config & hooks: .git/config, .git/hooks(/...), .gitconfig, .config/git/{config,hooks}
  if (base === ".gitconfig") return true;
  for (let i = 0; i < lower.length; i++) {
    if (lower[i] === ".git") {
      const next = lower[i + 1];
      if (next === "config" && i + 1 === lower.length - 1) return true;
      if (next === "hooks") return true;
    }
    if (lower[i] === ".config" && lower[i + 1] === "git") {
      const target = lower[i + 2];
      if (!target || target === "config" || target === "hooks") return true;
    }
  }

  // Shell start-up files (anywhere as basename, e.g. ~/.bashrc, /home/node/.profile, ./.zshrc).
  if (SHELL_STARTUP_BASENAMES.has(base)) return true;

  // Codex: any .codex directory or file beneath it.
  if (lower.includes(".codex")) return true;

  // OpenCode: .config/opencode(/...), .opencode(/...), opencode.json, opencode.jsonc.
  if (base === "opencode.json" || base === "opencode.jsonc") return true;
  if (lower.includes(".opencode")) return true;
  for (let i = 0; i < lower.length - 1; i++) {
    if (lower[i] === ".config" && lower[i + 1] === "opencode") return true;
  }

  // Antigravity / Gemini: .gemini/settings* or .gemini/hooks(/...).
  for (let i = 0; i < lower.length; i++) {
    if (lower[i] === ".gemini") {
      const next = lower[i + 1];
      if (!next || next === "hooks" || /^settings(?:\..+)?\.json$/i.test(next) || next.startsWith("settings")) return true;
    }
  }

  // Claude: ~/.claude.json, .mcp.json, and .claude(/...) EXCEPT projects/<slug>/memory(/...).
  if (base === ".claude.json" || base === ".mcp.json") return true;
  const claudeIdx = lower.lastIndexOf(".claude");
  if (claudeIdx >= 0) {
    const after = segs.slice(claudeIdx + 1);
    if (!isOwnClaudeMemorySubpath(after)) return true;
  }

  return false;
}

/** What one request has cost so far; `unread` once part of it was left unread (too deep, or too much path work). */
interface Budget {
  pathWork: number;
  unread: boolean;
}

/** The folder a command runs in (after an earlier `cd`, null when not known) and the request's budget. */
interface At {
  dir: string | null;
  budget: Budget;
}

/** Drops trailing slashes. Not a regex: `/\/+$/` on a long run of slashes takes time with the square of its length. */
function dropTrailingSlashes(p: string): string {
  let end = p.length;
  while (end > 0 && p[end - 1] === "/") end--;
  return p.slice(0, end);
}

/** Counts `chars` against the budget; false (and marked unread) once it is spent. */
function spend(budget: Budget, chars: number): boolean {
  budget.pathWork += chars;
  if (budget.pathWork <= MAX_PATH_WORK) return true;
  budget.unread = true;
  return false;
}

/** Joins an optional base directory (from an earlier `cd`) with a relative candidate path. */
function joinIfRelative(baseDir: string | null, candidate: string): string {
  if (!baseDir || !candidate) return candidate;
  if (candidate.startsWith("/") || candidate.startsWith("~") || candidate.startsWith("$")) return candidate;
  return `${dropTrailingSlashes(baseDir)}/${candidate}`;
}

function candidateMatchesProtected(candidate: string, at: At): boolean {
  if (!candidate || !spend(at.budget, candidate.length + (at.dir?.length ?? 0))) return false;
  if (NO_FILE_TARGET.test(candidate)) return false;
  if (isProtectedPath(candidate)) return true;
  if (at.dir) {
    const joined = joinIfRelative(at.dir, candidate);
    if (joined !== candidate && isProtectedPath(joined)) return true;
  }
  return false;
}

function basenameOf(p: string): string {
  const clean = dropTrailingSlashes(p.replace(/\\/g, "/"));
  const slash = clean.lastIndexOf("/");
  return slash < 0 ? clean : clean.slice(slash + 1);
}

// ---------------------------------------------------------------------------
// Linear-time shell command scanner (modeled on shell-file-write.ts; O(n))
// ---------------------------------------------------------------------------

interface ScannedCmd {
  words: string[];
  redirs: Array<{ fd: number | null; target: string }>;
}

interface Scan {
  cmds: ScannedCmd[];
  budget: Budget;
}

function matchCloseParen(src: string, open: number): number {
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    const c = src[j]!;
    if (c === "\\") j++;
    else if (c === "'") {
      const e = src.indexOf("'", j + 1);
      if (e < 0) return -1;
      j = e;
    } else if (c === '"') {
      for (j++; j < src.length && src[j] !== '"'; j++) if (src[j] === "\\") j++;
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return j;
  }
  return -1;
}

function decodeAnsiC(s: string): string {
  const simple: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch !== "\\" || i + 1 >= s.length) {
      out += ch;
      continue;
    }
    const n = s[i + 1]!;
    if (n in simple) {
      out += simple[n]!;
      i++;
      continue;
    }
    if (n === "x") {
      const m = /^[0-9a-fA-F]{1,2}/.exec(s.slice(i + 2))?.[0] ?? "";
      if (m) {
        out += String.fromCharCode(parseInt(m, 16));
        i += 1 + m.length;
        continue;
      }
    }
    out += n;
    i++;
  }
  return out;
}

function scanSubst(src: string, j: number, depth: number, out: Scan): { end: number; text: string } | null {
  if (src[j] === "`") {
    let e = j + 1;
    while (e < src.length && src[e] !== "`") e += src[e] === "\\" ? 2 : 1;
    scanShell(src.slice(j + 1, e), depth + 1, out);
    return { end: Math.min(e + 1, src.length), text: "$(...)" };
  }
  if (src[j] === "$" && src[j + 1] === "(") {
    const e = matchCloseParen(src, j + 1);
    const end = e < 0 ? src.length : e + 1;
    if (src[j + 2] !== "(") scanShell(src.slice(j + 2, e < 0 ? src.length : e), depth + 1, out);
    return { end, text: "$(...)" };
  }
  return null;
}

function readShellWord(src: string, i: number, depth: number, out: Scan): [string, number] {
  let text = "";
  let j = i;
  while (j < src.length) {
    const c = src[j]!;
    if (c === "\\") {
      if (src[j + 1] !== "\n") text += src[j + 1] ?? "";
      j += 2;
      continue;
    }
    if (c === "$" && src[j + 1] === "'") {
      const e = src.indexOf("'", j + 2);
      const end = e < 0 ? src.length : e;
      text += decodeAnsiC(src.slice(j + 2, end));
      j = end + 1;
      continue;
    }
    if (c === "'") {
      const e = src.indexOf("'", j + 1);
      const end = e < 0 ? src.length : e;
      text += src.slice(j + 1, end);
      j = end + 1;
      continue;
    }
    if (c === '"') {
      j++;
      while (j < src.length && src[j] !== '"') {
        if (src[j] === "\\") {
          text += src[j + 1] ?? "";
          j += 2;
          continue;
        }
        const sub = scanSubst(src, j, depth, out);
        if (sub) {
          text += sub.text;
          j = sub.end;
          continue;
        }
        text += src[j]!;
        j++;
      }
      j++;
      continue;
    }
    const sub = scanSubst(src, j, depth, out);
    if (sub) {
      text += sub.text;
      j = sub.end;
      continue;
    }
    if (c === "$" && src[j + 1] === "{") {
      const e = src.indexOf("}", j);
      const end = e < 0 ? src.length : e + 1;
      text += src.slice(j, end);
      j = end;
      continue;
    }
    if (META.has(c)) break;
    text += c;
    j++;
  }
  return [text, j];
}

function readShellTarget(src: string, i: number, depth: number, out: Scan): [string, number] {
  let j = i;
  while (src[j] === " " || src[j] === "\t") j++;
  if (j >= src.length || META.has(src[j]!)) return ["", j];
  return readShellWord(src, j, depth, out);
}

function skipShellHeredoc(src: string, from: number, h: { delim: string; strip: boolean }): number {
  let i = from;
  while (i < src.length) {
    const e = src.indexOf("\n", i);
    const line = src.slice(i, e < 0 ? src.length : e);
    if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) return e < 0 ? src.length : e + 1;
    if (e < 0) return src.length;
    i = e + 1;
  }
  return src.length;
}

function scanShell(src: string, depth: number, out: Scan): void {
  if (!src) return;
  if (depth > MAX_SCAN_DEPTH) {
    out.budget.unread = true;
    return;
  }
  let cur: ScannedCmd = { words: [], redirs: [] };
  out.cmds.push(cur);
  const fresh = () => {
    cur = { words: [], redirs: [] };
    out.cmds.push(cur);
  };
  const pending: Array<{ delim: string; strip: boolean }> = [];
  const redirectAt = (from: number, fd: number | null): number => {
    let i = from + 1;
    if (src[i] === ">" || src[i] === "|") i++;
    else if (src[i] === "&") {
      const [t, j] = readShellTarget(src, i + 1, depth, out);
      if (t !== "" && !/^(\d+|-)$/.test(t)) cur.redirs.push({ fd, target: t });
      return j;
    }
    if (src[i] === "(") {
      const e = matchCloseParen(src, i);
      scanShell(src.slice(i + 1, e < 0 ? src.length : e), depth + 1, out);
      return e < 0 ? src.length : e + 1;
    }
    const [t, j] = readShellTarget(src, i, depth, out);
    if (t !== "") cur.redirs.push({ fd, target: t });
    return j;
  };

  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === " " || c === "\t") i++;
    else if (c === "\\" && src[i + 1] === "\n") i += 2;
    else if (c === "#") {
      const e = src.indexOf("\n", i);
      i = e < 0 ? src.length : e;
    } else if (c === "\n") {
      i++;
      for (const h of pending) i = skipShellHeredoc(src, i, h);
      pending.length = 0;
      fresh();
    } else if (c === ";" || c === "(" || c === ")") {
      i++;
      fresh();
    } else if (c === "|") {
      i += src[i + 1] === "|" || src[i + 1] === "&" ? 2 : 1;
      fresh();
    } else if (c === "&") {
      if (src[i + 1] === ">") i = redirectAt(i + 1, null);
      else {
        i += src[i + 1] === "&" ? 2 : 1;
        fresh();
      }
    } else if (c === "<") {
      if (src.startsWith("<<<", i)) {
        i = readShellTarget(src, i + 3, depth, out)[1];
      } else if (src.startsWith("<<", i)) {
        i += 2;
        const strip = src[i] === "-";
        if (strip) i++;
        const [delim, j] = readShellTarget(src, i, depth, out);
        pending.push({ delim, strip });
        i = j;
      } else if (src[i + 1] === "(") {
        const e = matchCloseParen(src, i + 1);
        scanShell(src.slice(i + 2, e < 0 ? src.length : e), depth + 1, out);
        i = e < 0 ? src.length : e + 1;
      } else if (src[i + 1] === ">") {
        // `<> file` opens file read-write, so treat it as a write redirect too.
        const [t, j] = readShellTarget(src, i + 2, depth, out);
        if (t !== "") cur.redirs.push({ fd: null, target: t });
        i = j;
      } else {
        i = readShellTarget(src, i + 1, depth, out)[1];
      }
    } else if (c === ">") {
      i = redirectAt(i, null);
    } else {
      const [text, j] = readShellWord(src, i, depth, out);
      if (/^\d+$/.test(text) && src[j] === ">") i = redirectAt(j, Number(text));
      else if (/^\d+$/.test(text) && src[j] === "<" && src[j + 1] === ">") {
        const [t, k] = readShellTarget(src, j + 2, depth, out);
        if (t !== "") cur.redirs.push({ fd: Number(text), target: t });
        i = k;
      } else if (/^\d+$/.test(text) && src[j] === "<") i = j;
      else {
        cur.words.push(text);
        i = j;
      }
    }
  }
}

const progBase = (w: string) => (w.replace(/^\\/, "").split("/").pop() ?? "").toLowerCase();

function unwrapHead(words: string[]): { name: string; args: string[] } {
  let k = 0;
  while (k < words.length) {
    const w = words[k]!;
    if (/^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/.test(w) || RESERVED.has(w)) {
      k++;
      continue;
    }
    const n = progBase(w);
    if (!WRAPPERS.has(n)) break;
    k++;
    if (words[k]?.startsWith("-")) {
      // An option may take its value as the next word (`nice -n 5 cp …`), so go to the first program checked below; with none, there is nothing to check.
      while (k < words.length && !CHECKED_PROGS.has(progBase(words[k]!))) k++;
      break;
    }
    if (n === "timeout" && k < words.length) k++;
    if (n === "env") while (k < words.length && /^[A-Za-z_]\w*=/.test(words[k]!)) k++;
  }
  if (k >= words.length) return { name: "", args: [] };
  return { name: progBase(words[k]!), args: words.slice(k + 1) };
}

/** Non-executing local git config keys matching GitConfigGuard's allowlist (BOS-332, BOS-571). */
const SAFE_LOCAL_GIT_CONFIG_KEYS = new Set([
  "user.name",
  "user.email",
  "gc.auto",
  "gc.pruneexpire",
  "gc.worktreepruneexpire",
  "gc.reflogexpire",
  "gc.reflogexpireunreachable",
]);

/** True when a `git` command is a write form of `git config` targeting global/system/file config or any non-allowlisted key. */
function isGitConfigWrite(args: string[]): boolean {
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === "-C" || a === "-c" || a === "--git-dir" || a === "--work-tree" || a === "--namespace" || a === "--config-env") {
      i += 2;
      continue;
    }
    if (a.startsWith("-")) {
      i++;
      continue;
    }
    break;
  }
  if (args[i] !== "config") return false;
  const rest = args.slice(i + 1);
  if (rest.length === 0) return false;

  // Git 2.46+ subcommands: `git config set ...`, `git config unset ...`, `git config edit`, etc.
  const sub = rest[0]!;
  if (sub === "edit" || sub === "rename-section" || sub === "remove-section") return true;
  if (sub === "get" || sub === "list") return false;
  const isSubWrite = sub === "set" || sub === "unset";
  const scanArgs = isSubWrite ? rest.slice(1) : rest;

  let readOnlyFlag = false;
  let writeFlag = isSubWrite;
  let nonLocalTarget = false;
  const positional: string[] = [];
  let ended = false;
  for (let j = 0; j < scanArgs.length; j++) {
    const a = scanArgs[j]!;
    if (!ended && a === "--") {
      ended = true;
      continue;
    }
    if (!ended && a.startsWith("-")) {
      if (a === "-l" || a === "--list" || a === "--get" || a === "--get-all" || a === "--get-regexp" || a === "--get-urlmatch" || a === "--get-color" || a === "--get-colorbool" || a === "-h" || a === "--help") {
        readOnlyFlag = true;
      } else if (a === "--add" || a === "--unset" || a === "--unset-all" || a === "--replace-all" || a === "--rename-section" || a === "--remove-section" || a === "-e" || a === "--edit") {
        writeFlag = true;
        if (a === "--rename-section" || a === "--remove-section" || a === "-e" || a === "--edit") nonLocalTarget = true;
      } else if (a === "--global" || a === "--system" || a === "--worktree") {
        nonLocalTarget = true;
      } else if (a === "-f" || a === "--file" || a.startsWith("--file=")) {
        nonLocalTarget = true;
        if (a === "-f" || a === "--file") j++;
      } else if (a === "--blob" || a === "--type" || a === "--default") {
        j++;
      }
      continue;
    }
    positional.push(a);
  }
  if (!writeFlag && readOnlyFlag) return false;
  const isWrite = writeFlag || positional.length >= 2;
  if (!isWrite) return false;
  if (nonLocalTarget) return true;
  // Local repo config write: allow only the benign non-executing keys on GitConfigGuard's allowlist (BOS-571).
  const key = (positional[0] ?? "").toLowerCase();
  return !SAFE_LOCAL_GIT_CONFIG_KEYS.has(key);
}

const COPY_MOVE_PROGS = new Set(["cp", "mv", "install", "ln", "rsync"]);
const DIRECT_MODIFY_PROGS = new Set(["tee", "touch", "truncate", "chmod", "chown", "unlink", "rm", "rmdir", "shred", "patch"]);
const INTERPRETER_PROGS = new Set(["node", "nodejs", "bun", "deno", "python", "python3", "perl", "ruby", "php", "lua"]);
/** Every program checkCmds reads the arguments of. */
const CHECKED_PROGS = new Set([...COPY_MOVE_PROGS, ...DIRECT_MODIFY_PROGS, ...INTERPRETER_PROGS, ...SHELLS, "dd", "sed", "tar", "unzip", "git", "eval"]);
const INTERP_WRITE_HINT =/\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|copyFileSync|copyFile|cpSync|renameSync|rename|unlinkSync|unlink|rmSync|symlinkSync|symlink|chmodSync|chmod|truncateSync|write_text|write_bytes|file_put_contents|fwrite|open)\b/i;

function checkCopyMoveTargets(name: string, args: string[], currentDir: At): boolean {
  let targetDir: string | null = null;
  const operands: string[] = [];
  let ended = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!ended && a === "--") {
      ended = true;
      continue;
    }
    if (!ended && a.startsWith("-") && a !== "-") {
      if (a === "-t" || a === "--target-directory") {
        targetDir = args[++i] ?? null;
      } else if (a.startsWith("--target-directory=")) {
        targetDir = a.slice("--target-directory=".length);
      } else if (a.startsWith("-t") && a.length > 2) {
        targetDir = a.slice(2);
      } else if (name === "install" && (a === "-m" || a === "-o" || a === "-g" || a === "-S")) {
        i++;
      }
      continue;
    }
    operands.push(a);
  }

  if (targetDir) {
    if (candidateMatchesProtected(targetDir, currentDir)) return true;
    const folder = dropTrailingSlashes(targetDir);
    for (const src of operands) {
      const combined = `${folder}/${basenameOf(src)}`;
      if (candidateMatchesProtected(combined, currentDir)) return true;
    }
    // `mv` also modifies its source paths.
    if (name === "mv" && operands.some((src) => candidateMatchesProtected(src, currentDir))) return true;
    return false;
  }

  if (operands.length === 0) return false;
  const dest = operands[operands.length - 1]!;
  if (candidateMatchesProtected(dest, currentDir)) return true;
  // Handle copying/moving a protected-named file into a directory (e.g. `cp /tmp/.bashrc ~`, `cp /tmp/settings.json ~/.claude`).
  const folder = dropTrailingSlashes(dest);
  for (let i = 0; i < operands.length - 1; i++) {
    const src = operands[i]!;
    const combined = `${folder}/${basenameOf(src)}`;
    if (candidateMatchesProtected(combined, currentDir)) return true;
    if (name === "mv" && candidateMatchesProtected(src, currentDir)) return true;
  }
  return false;
}

function checkCmds(cmds: ScannedCmd[], depth: number, inherited: At): boolean {
  const currentDir: At = { ...inherited };
  for (const cmd of cmds) {
    if (currentDir.budget.pathWork > MAX_PATH_WORK) return false; // shellWritesProtectedFile judges it by its words instead
    // 1. Check all output redirects on this command.
    for (const r of cmd.redirs) {
      if (candidateMatchesProtected(r.target, currentDir)) return true;
    }

    const { name, args } = unwrapHead(cmd.words);
    if (!name) continue;

    // Track `cd` / `pushd` so `cd ~/.claude && echo '{}' > settings.json` is caught too.
    if (name === "cd" || name === "pushd") {
      const target = args.find((a) => !a.startsWith("-") || a === "-");
      if (!target) currentDir.dir = "~";
      else if (target === "-") currentDir.dir = null;
      else if (spend(currentDir.budget, target.length + (currentDir.dir?.length ?? 0))) currentDir.dir = joinIfRelative(currentDir.dir, target);
      continue;
    }

    // 2. Copy/move/link/install/rsync.
    if (COPY_MOVE_PROGS.has(name)) {
      if (checkCopyMoveTargets(name, args, currentDir)) return true;
      continue;
    }

    // 3. Direct file modifiers (tee, touch, truncate, chmod, chown, unlink, rm, rmdir, shred, patch).
    if (DIRECT_MODIFY_PROGS.has(name)) {
      let ended = false;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (!ended && a === "--") {
          ended = true;
          continue;
        }
        if (!ended && a.startsWith("-") && a !== "-") {
          // Options that take a path value (e.g. `patch -o <file>` or `truncate -s 0`).
          if (name === "patch" && (a === "-o" || a === "--output")) {
            const outPath = args[++i];
            if (outPath && candidateMatchesProtected(outPath, currentDir)) return true;
          } else if (name === "patch" && a.startsWith("--output=")) {
            if (candidateMatchesProtected(a.slice("--output=".length), currentDir)) return true;
          } else if (name === "truncate" && (a === "-s" || a === "--size")) {
            i++;
          }
          continue;
        }
        if (candidateMatchesProtected(a, currentDir)) return true;
      }
      continue;
    }

    // 4. `dd of=<target>`.
    if (name === "dd") {
      for (const a of args) {
        if (a.startsWith("of=") && candidateMatchesProtected(a.slice(3), currentDir)) return true;
      }
      continue;
    }

    // 5. `sed -i` / `perl -i`.
    if (name === "sed" && args.some((a) => /^(?:-[a-dg-hj-zA-Z]*i|--in-place)/.test(a))) {
      for (const a of args) {
        if (!a.startsWith("-") && candidateMatchesProtected(a, currentDir)) return true;
      }
      continue;
    }
    if (name === "perl" && args.some((a) => /^-[^eEi\W]*i/.test(a))) {
      for (const a of args) {
        if (!a.startsWith("-") && candidateMatchesProtected(a, currentDir)) return true;
      }
      continue;
    }

    // 6. Archive extraction into a Protected directory (`tar -C ~/.claude`, `unzip -d ~/.claude`).
    if (name === "tar" || name === "unzip") {
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "-C" || a === "--directory" || (name === "unzip" && a === "-d")) {
          const d = args[++i];
          if (d && candidateMatchesProtected(d, currentDir)) return true;
        } else if (a.startsWith("--directory=")) {
          if (candidateMatchesProtected(a.slice("--directory=".length), currentDir)) return true;
        }
      }
      continue;
    }

    // 7. `git config` write forms.
    if (name === "git" && isGitConfigWrite(args)) return true;

    // 8. Inline interpreter code writing a Protected file (e.g. `node -e 'fs.writeFileSync("~/.claude/settings.json", ...)'`).
    if (INTERPRETER_PROGS.has(name)) {
      const joined = args.join(" ");
      if (INTERP_WRITE_HINT.test(joined)) {
        for (const tok of extractPathTokensFromText(joined)) {
          if (candidateMatchesProtected(tok, currentDir)) return true;
        }
      }
    }

    // 9. Nested shell (`sh -c`, `bash -lc`, `eval`).
    let script: string | undefined;
    if (SHELLS.has(name)) {
      const idx = args.findIndex((a) => /^-[a-zA-Z]+$/.test(a) && a.includes("c"));
      if (idx >= 0) script = args[idx + 1];
    } else if (name === "eval") {
      script = args.join(" ");
    }
    if (script !== undefined) {
      const nested: Scan = { cmds: [], budget: currentDir.budget };
      scanShell(script, depth + 1, nested);
      if (checkCmds(nested.cmds, depth + 1, currentDir)) return true;
    }
  }
  return false;
}

/** Extracts path-like substrings from patch headers, tool titles or inline code in strictly linear time. */
function extractPathTokensFromText(text: string): string[] {
  const out: string[] = [];
  // Split on whitespace, quotes and common code punctuation without nested quantifiers.
  for (const tok of text.split(/[\s'"`(),;{}[\]=<>]+/)) {
    if (!tok || tok.length > 500) continue;
    if (tok.includes("/") || tok.startsWith(".") || tok.startsWith("~") || tok.startsWith("$") || tok === "opencode.json" || tok === "opencode.jsonc") {
      out.push(tok);
    }
  }
  return out;
}

/** Extracts target file paths from unified diffs or Codex `apply_patch` text. */
function extractPatchPaths(patchText: string): string[] {
  const out: string[] = [];
  for (const line of patchText.split(/\r?\n/)) {
    if (line.startsWith("*** Update File:")) out.push(line.slice("*** Update File:".length).trim());
    else if (line.startsWith("*** Add File:")) out.push(line.slice("*** Add File:".length).trim());
    else if (line.startsWith("*** Delete File:")) out.push(line.slice("*** Delete File:".length).trim());
    else if (line.startsWith("*** Move to:")) out.push(line.slice("*** Move to:".length).trim());
    else if (line.startsWith("+++ ")) {
      const rest = line.slice(4).split("\t")[0]!.trim();
      if (rest && rest !== "/dev/null") out.push(rest.startsWith("b/") ? rest.slice(2) : rest);
    }
  }
  return out;
}

const FILE_INPUT_KEYS = [
  "file_path",
  "filePath",
  "filepath",
  "path",
  "Path",
  "notebook_path",
  "target_path",
  "targetPath",
  "destination",
  "dest",
  "TargetFile",
  "AbsolutePath",
];

/** Extracts all target file paths from an edit/write/delete/move tool call's rawInput and title. */
function toolWriteTargets(info: PermissionInfo): string[] {
  const targets: string[] = [];
  const raw = info.rawInput;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    for (const k of FILE_INPUT_KEYS) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) targets.push(v);
    }
    if (Array.isArray(obj.files)) {
      for (const item of obj.files) {
        if (typeof item === "string") targets.push(item);
        else if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          for (const fk of ["filePath", "file_path", "relativePath", "path"]) {
            if (typeof rec[fk] === "string" && (rec[fk] as string).trim()) targets.push(rec[fk] as string);
          }
        }
      }
    }
    if (obj.changes && typeof obj.changes === "object" && !Array.isArray(obj.changes)) {
      for (const key of Object.keys(obj.changes as Record<string, unknown>)) targets.push(key);
    }
    for (const pk of ["patchText", "patch", "diff"]) {
      if (typeof obj[pk] === "string") targets.push(...extractPatchPaths(obj[pk] as string));
    }
  }
  if (info.title && (info.kind === "edit" || info.kind === "delete" || info.kind === "move")) {
    targets.push(...extractPathTokensFromText(info.title));
  }
  return targets;
}

/** Words that name a Protected file, for a command too long or too nested to read. ".git" and "config"/"hooks" are looked for apart, since a cd can split them. */
const PROTECTED_HINTS = [
  ".claude",
  ".codex",
  "opencode.json",
  ".opencode",
  ".config",
  ".gitconfig",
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
  ".gemini",
  ".mcp.json",
  "/etc",
  "claude_config_dir",
  "codex_home",
  "xdg_config_home",
] as const;

/** Fail-closed answer for a command that wasn't fully read: does it name a Protected file at all, quotes and backslashes aside? Linear. */
function mentionsProtected(command: string): boolean {
  const lower = command.toLowerCase().replace(/["'\\]/g, "");
  if (PROTECTED_HINTS.some((hint) => lower.includes(hint))) return true;
  return lower.includes("git") && (lower.includes("config") || lower.includes("hooks"));
}

/** True when a shell command string or argv array writes or modifies any Protected file. */
export function shellWritesProtectedFile(command: string | string[]): boolean {
  if (command.length === 0) return false;
  const budget: Budget = { pathWork: 0, unread: false };
  const scan: Scan = { cmds: [], budget };
  if (Array.isArray(command)) scan.cmds.push({ words: command, redirs: [] });
  else if (command.length > MAX_SCAN_LENGTH) budget.unread = true;
  else scanShell(command, 0, scan);
  // Commands read before the limit still count, so nothing readable is missed; the rest is judged by its words.
  return checkCmds(scan.cmds, 0, { dir: null, budget }) || (budget.unread && mentionsProtected(Array.isArray(command) ? command.join(" ") : command));
}

/**
 * True when a permission request (edit/write/delete/move tool call or shell command) writes to any
 * Protected file. Ignores read/search/think/fetch calls and Boss Man MCP tool calls.
 */
export function writesProtectedFile(info: PermissionInfo): boolean {
  // Never treat Boss Man's own MCP tools (tickets, wiki, etc.) as filesystem writes.
  if (info.kind !== "execute" && info.kind !== "edit" && info.kind !== "delete" && info.kind !== "move") {
    const raw = info.rawInput && typeof info.rawInput === "object" ? (info.rawInput as Record<string, unknown>) : null;
    const hasCmd = raw != null && (raw["command"] != null || raw["cmd"] != null);
    if (!hasCmd && /^\s*(?:tool:\s*)?(?:mcp[_.:/ -]{1,2}bossman|bossman(?:__|_|\.|:\s*|\/|\s+-\s+))/i.test(info.title ?? "")) {
      return false;
    }
  }

  // Shell command (string or argv array, including OpenCode's kind="other" shell requests).
  const rawObj = info.rawInput && typeof info.rawInput === "object" && !Array.isArray(info.rawInput)
    ? (info.rawInput as Record<string, unknown>)
    : null;
  const rawCmd = rawObj ? (rawObj["command"] ?? rawObj["cmd"]) : undefined;
  if (typeof rawCmd === "string") return shellWritesProtectedFile(rawCmd);
  if (Array.isArray(rawCmd) && rawCmd.every((x): x is string => typeof x === "string")) {
    return shellWritesProtectedFile(rawCmd);
  }
  if (info.kind === "execute" && info.title) return shellWritesProtectedFile(info.title);

  // Read-only / non-filesystem tool kinds never write Protected files.
  if (info.kind === "read" || info.kind === "search" || info.kind === "think" || info.kind === "fetch") return false;

  // Edit / write / delete / move / other-with-path tool calls.
  return toolWriteTargets(info).some((p) => isProtectedPath(p));
}
