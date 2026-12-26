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
 *
 * It reads the words of a command, so it can't see what a script file, a patch or a value worked out while the command
 * runs (`~/.$(cat name)`) will write. Those are what the runner's locks and reset are for.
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
const WRAPPERS = new Set(["env", "sudo", "doas", "nohup", "command", "builtin", "exec", "nice", "time", "timeout", "stdbuf", "setsid", "ionice", "xargs", "busybox"]);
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
  } else if (/^~[A-Za-z0-9._-]+(?:\/|$)/.test(s)) {
    const slash = s.indexOf("/");
    s = slash < 0 ? "/__HOME__" : "/__HOME__" + s.slice(slash);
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
 *  - Git: `.git/config`, `.git/config.worktree`, `.git/hooks/*` (and a bare repo's `<name>.git/…`), `.gitconfig`, `.config/git/{config,hooks}`, `/etc/gitconfig`
 *  - Shell start-up files: `.bashrc`, `.bash_profile`, `.bash_login`, `.bash_logout`, `.profile`,
 *    `.zshenv`, `.zshrc`, `.zprofile`, `.zlogin`, `.zlogout`, `.shinit`, `.kshrc`, `/etc/profile`, `/etc/bash.bashrc`, `/etc/profile.d/*`
 *  - Antigravity / Gemini: `.gemini/settings*.json`, `.gemini/hooks/*`
 *  - Codex and Antigravity both: `.agents/{plugins/*,hooks.json,mcp_config.json}` (its `skills` are ordinary project files)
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
    if (lower[i]!.endsWith(".git")) {
      const next = lower[i + 1];
      if ((next === "config" || next === "config.worktree") && i + 1 === lower.length - 1) return true;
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
    if (lower[i] === ".agents" && [undefined, "plugins", "hooks.json", "mcp_config.json"].includes(lower[i + 1])) return true;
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

/** The folder a command runs in (after an earlier `cd`, null when not known), the shell variables set so far, and the request's budget. */
interface At {
  dir: string | null;
  vars: Map<string, string>;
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
  const joined = joinIfRelative(at.dir, candidate);
  if (joined !== candidate && isProtectedPath(joined)) return true;
  return /[*?[]/.test(joined) && spend(at.budget, 8 * joined.length) && globNamesProtected(joined);
}

/** Protected names a shell pattern (`~/.bashr?`, `.git/h*`) is matched against, folder by folder; `last` ones only as the end of the path. */
const GLOB_TARGETS: Array<{ names: string[]; last: boolean }> = [
  ...[...SHELL_STARTUP_BASENAMES, ".gitconfig", ".claude.json", ".mcp.json", "opencode.json", "opencode.jsonc"].map((n) => ({ names: [n], last: true })),
  ...[".claude", ".codex", ".opencode"].map((n) => ({ names: [n], last: false })),
  { names: [".git", "config"], last: true },
  { names: [".git", "config.worktree"], last: true },
  { names: [".git", "hooks"], last: false },
  { names: [".config", "git"], last: false },
  { names: [".config", "opencode"], last: false },
  { names: [".gemini", "hooks"], last: false },
  { names: [".gemini", "settings.json"], last: false },
  ...["plugins", "hooks.json", "mcp_config.json"].map((n) => ({ names: [".agents", n], last: false })),
];

/** Whether a shell pattern can match `name`. A `[…]` counts as any one character. As in bash, a name's first dot must be written out. */
function globMatchesName(pattern: string, name: string): boolean {
  if (name[0] === "." && pattern[0] !== ".") return false;
  // `rm -rf dist/*` and `*.json` are everyday commands: they don't name OpenCode's settings file.
  if (name.startsWith("opencode.json") && pattern[0] === "*" && !pattern.includes("code")) return false;
  // `at` holds every place in `name` the pattern read so far can end. A name is at most 16 characters, so this is linear in the pattern.
  let at = new Set([0]);
  for (let i = 0; i < pattern.length && at.size > 0; i++) {
    const c = pattern[i]!;
    const next = new Set<number>();
    if (c === "*") {
      for (let k = Math.min(...at); k <= name.length; k++) next.add(k);
    } else {
      const close = c === "[" ? pattern.indexOf("]", i + 2) : -1;
      for (const k of at) if (k < name.length && (c === "?" || close > 0 || name[k] === c)) next.add(k + 1);
      if (close > 0) i = close;
    }
    at = next;
  }
  return at.has(name.length);
}

function globNamesProtected(candidate: string): boolean {
  const segs = normalizeProtectedCandidate(candidate)?.segs.map((s) => s.toLowerCase()) ?? [];
  return segs.some((_, i) =>
    GLOB_TARGETS.some(({ names, last }) => {
      const part = segs.slice(i, i + names.length);
      // With no pattern in it, isProtectedPath has already answered for it.
      if (part.length < names.length || (last && i + names.length !== segs.length) || !part.some((s) => /[*?[]/.test(s))) return false;
      return names.every((name, k) => (/[*?[]/.test(part[k]!) ? globMatchesName(part[k]!, name) : part[k] === name));
    }),
  );
}

/**
 * Which kind of folder holding Protected files right below it `candidate` is: a `home`, the `inner` ones (`~/.config`, `.git`,
 * `.gemini`, `.agents`), or a ticket's `copy` (also "." while the folder isn't known). Null for any other.
 */
function holdsProtectedFiles(candidate: string, at: At): "home" | "inner" | "copy" | null {
  if (!candidate || !spend(at.budget, candidate.length + (at.dir?.length ?? 0))) return null;
  const norm = normalizeProtectedCandidate(joinIfRelative(at.dir, candidate).replace(/^\$(?:PWD|\{PWD\})(?=\/|$)/, "."));
  if (!norm) return null;
  const segs = norm.segs.map((s) => s.toLowerCase());
  const [first] = segs;
  if (segs.length === 0) return norm.isAbs ? "home" : "copy";
  const parent = segs[segs.length - 2];
  const last = segs[segs.length - 1]!;
  if (last === ".config" || last === ".gemini" || last === ".agents" || last === ".git") return "inner";
  if (!norm.isAbs) return null;
  if (segs.length === 1 && (first === "__home__" || first === "home" || first === "root")) return "home";
  if ((segs.length === 2 && first === "home") || parent === "agents") return "home";
  return (parent === "tickets" || parent === "reviews") && /^[0-9a-f-]{36}$/.test(last) ? "copy" : null;
}

/** Longest value kept for a shell variable; a longer one is no file path. */
const MAX_VAR_LENGTH = 1_000;

/** Puts the values of variables set earlier in the command, and written-out defaults (`${X:-~/.bashrc}`), into a word. */
function resolveVars(word: string, at: At): string {
  if (!word.includes("$")) return word;
  return word.replace(/\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?::?[-=]([^}]{0,500}))?\})/g, (all, plain: string | undefined, braced: string | undefined, fallback: string | undefined) => {
    const value = at.vars.get((plain ?? braced)!) ?? fallback;
    return value !== undefined && spend(at.budget, value.length) ? value : all;
  });
}

/** Longest word, and most words one makes, that braces are expanded in; past either the command is judged by its words. */
const MAX_BRACE_LENGTH = 1_000;
const MAX_BRACE_WORDS = 64;

/** `~/.{bashrc,profile}` as the words the shell makes of it, in order. A word with a space in it was quoted, so it stays whole. */
function expandBraces(word: string, budget: Budget): string[] {
  if (!word.includes("{") || !word.includes(",") || /\s/.test(word)) return [word];
  if (word.length > MAX_BRACE_LENGTH) {
    budget.unread = true;
    return [word];
  }
  const out: string[] = [];
  const expand = (w: string) => {
    if (out.length >= MAX_BRACE_WORDS) {
      budget.unread = true;
      return;
    }
    for (let i = 0; i < w.length; i++) {
      if (w[i] !== "{" || w[i - 1] === "$") continue;
      const cuts = [i];
      let depth = 0;
      let j = i;
      for (; j < w.length; j++) {
        if (w[j] === "{") depth++;
        else if (w[j] === "}" && --depth === 0) break;
        else if (w[j] === "," && depth === 1) cuts.push(j);
      }
      if (!spend(budget, j - i + 1)) return;
      if (j >= w.length || cuts.length < 2) continue;
      cuts.push(j);
      for (let k = 0; k + 1 < cuts.length; k++) expand(w.slice(0, i) + w.slice(cuts[k]! + 1, cuts[k + 1]) + w.slice(j + 1));
      return;
    }
    out.push(w);
  };
  expand(word);
  return out.length > 0 ? out : [word];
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
  /** Text given on standard input: a heredoc's body or a here-string. */
  stdin?: string;
  /** The command whose output is piped into this one. */
  from?: ScannedCmd;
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

/** A heredoc whose body starts on the next line; `quoted` when its end word is, so the shell runs nothing in the body. */
interface Heredoc {
  delim: string;
  strip: boolean;
  quoted: boolean;
  cmd: ScannedCmd;
}

/** Reads a heredoc's body from `from`: hands it to its command, reads the commands inside it, and returns where the shell goes on. */
function readShellHeredoc(src: string, from: number, h: Heredoc, depth: number, out: Scan): number {
  let i = from;
  let bodyEnd = src.length;
  let next = src.length;
  while (i < src.length) {
    const e = src.indexOf("\n", i);
    const line = src.slice(i, e < 0 ? src.length : e);
    if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) {
      bodyEnd = i;
      next = e < 0 ? src.length : e + 1;
      break;
    }
    if (e < 0) break;
    i = e + 1;
  }
  const body = src.slice(from, bodyEnd);
  h.cmd.stdin = body;
  if (!h.quoted) for (let j = 0; j < body.length; ) j = body[j] === "\\" ? j + 2 : (scanSubst(body, j, depth, out)?.end ?? j + 1);
  return next;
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
  const pending: Heredoc[] = [];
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
      for (const h of pending) i = readShellHeredoc(src, i, h, depth, out);
      pending.length = 0;
      fresh();
    } else if (c === ";" || c === "(" || c === ")") {
      i++;
      fresh();
    } else if (c === "|") {
      const from = src[i + 1] === "|" ? undefined : cur;
      i += src[i + 1] === "|" || src[i + 1] === "&" ? 2 : 1;
      fresh();
      cur.from = from;
    } else if (c === "&") {
      if (src[i + 1] === ">") i = redirectAt(i + 1, null);
      else {
        i += src[i + 1] === "&" ? 2 : 1;
        fresh();
      }
    } else if (c === "<") {
      if (src.startsWith("<<<", i)) {
        [cur.stdin, i] = readShellTarget(src, i + 3, depth, out);
      } else if (src.startsWith("<<", i)) {
        i += 2;
        const strip = src[i] === "-";
        if (strip) i++;
        const [delim, j] = readShellTarget(src, i, depth, out);
        pending.push({ delim, strip, quoted: /["'\\]/.test(src.slice(i, j)), cmd: cur });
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

/** A git command as its subcommand and arguments, with the folder it is told to work in (`-C`, `--work-tree`). */
function splitGit(args: string[], at: At): { sub: string; rest: string[]; at: At; workTree: string | null } {
  let i = 0;
  let workTree: string | null = null;
  const inDir: At = { ...at };
  while (i < args.length && args[i]!.startsWith("-")) {
    const a = args[i]!;
    const takesValue = a === "-C" || a === "-c" || a === "--git-dir" || a === "--work-tree" || a === "--namespace" || a === "--config-env";
    const value = args[i + 1];
    if (a === "-C" && value && spend(at.budget, value.length + (inDir.dir?.length ?? 0))) workTree = inDir.dir = joinIfRelative(inDir.dir, value);
    else if (a === "--work-tree" && value) workTree = value;
    else if (a.startsWith("--work-tree=")) workTree = a.slice("--work-tree=".length);
    i += takesValue ? 2 : 1;
  }
  return { sub: args[i] ?? "", rest: args.slice(i + 1), at: inDir, workTree };
}

/** Subcommands that put files into the work tree without naming them one by one. */
const GIT_FILLS_WORK_TREE = new Set(["checkout", "restore", "switch", "reset", "read-tree", "checkout-index", "pull", "merge", "stash", "apply"]);

/** True when a `git` command writes a Protected file: its settings, a file put back or moved by name, or a home used as the work tree. */
function gitWritesProtected(args: string[], outer: At): boolean {
  const { sub, rest, at, workTree } = splitGit(args, outer);
  if (sub === "config") return isGitConfigWrite(rest);
  if (workTree && GIT_FILLS_WORK_TREE.has(sub) && holdsProtectedFiles(workTree, outer) === "home") return true;
  if (outputOptionsProtected(rest, at)) return true;
  // Only the index changes, not the file.
  if (sub === "restore" && rest.some((a) => a === "--staged" || a === "-S") && !rest.some((a) => a === "--worktree" || a === "-W")) return false;
  if (sub === "rm" && rest.includes("--cached")) return false;
  if (sub === "checkout" || sub === "restore" || sub === "mv" || sub === "rm" || sub === "clone" || sub === "init" || (sub === "worktree" && rest[0] === "add")) {
    const start = sub === "checkout" && rest.includes("--") ? rest.indexOf("--") + 1 : 0;
    for (let i = start; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "-b" || a === "-B" || a === "--orphan" || a === "-s" || a === "--source" || a === "-m") i++; // a branch, commit or message, not a file
      else if (!a.startsWith("-") && candidateMatchesProtected(a, at)) return true;
    }
  }
  return false;
}

/** True when `git config <rest>` is a write form targeting global/system/file config or any non-allowlisted key. */
function isGitConfigWrite(rest: string[]): boolean {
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

const COPY_MOVE_PROGS = new Set(["cp", "mv", "install", "ln", "rsync", "scp"]);
const DIRECT_MODIFY_PROGS = new Set(["tee", "touch", "truncate", "chmod", "chown", "unlink", "rm", "rmdir", "shred", "patch", "ed", "ex", "vi", "vim", "nvim"]);
const INTERPRETER_PROGS = new Set(["node", "nodejs", "bun", "deno", "python", "python3", "perl", "ruby", "php", "lua", "awk", "gawk", "mawk"]);
const EXTRACT_PROGS = new Set(["tar", "bsdtar", "unzip"]);
/** Programs whose `-o` picks what to print, or sets an option, and never names a file to write. */
const O_IS_NO_FILE = new Set(["grep", "egrep", "fgrep", "zgrep", "rg", "ag", "ack", "ls", "ps", "ssh", "set", "echo", "printf"]);
/** Every program checkCmds reads the arguments of. */
const CHECKED_PROGS = new Set([...COPY_MOVE_PROGS, ...DIRECT_MODIFY_PROGS, ...INTERPRETER_PROGS, ...EXTRACT_PROGS, ...SHELLS, "dd", "sed", "git", "eval", "curl", "wget", "sort", "find", "uniq", "xxd"]);
const INTERP_WRITE_HINT =
  /\b(?:writeFileSync|writeFile|writeTextFile|appendFileSync|appendFile|createWriteStream|copyFileSync|copyFile|cpSync|renameSync|rename|unlinkSync|unlink|rmSync|symlinkSync|symlink|linkSync|chmodSync|chmod|truncateSync|write_text|write_bytes|file_put_contents|fwrite|open|shutil|system|popen|subprocess|execSync|execFileSync|spawnSync|spawn|os\.(?:replace|link)|(?:File|IO|Bun)\.write)\b/i;
/** Awk writes with `print > "file"`. */
const AWK_WRITE_HINT = />|\bsystem\b|-i\s*inplace/;
/** Code that copies or unpacks a whole folder. */
const INTERP_TREE_HINT = /\b(?:copytree|cpSync|extractall|unpack_archive)\b/;

/** The values of the options that name a file to write (`-o x`, `-ox`, `-sSLo x`, `--output x`, `--output=x`), for `short` letters and `long` names. */
function optionValues(args: string[], short: string, long: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (a.startsWith("--") || long.includes(a)) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      // GNU programs take a long option cut short (`--outp`).
      if (!long.some((l) => l === name || (name.length >= 5 && l.startsWith(name)))) continue;
      const value = eq < 0 ? args[++i] : a.slice(eq + 1);
      if (value) out.push(value);
    } else if (/^-[A-Za-z]/.test(a)) {
      const at = /^-[A-Za-z]*/.exec(a)![0].split("").findIndex((c, k) => k > 0 && short.includes(c));
      if (at < 0) continue;
      const value = at + 1 < a.length ? a.slice(at + 1) : args[++i];
      if (value) out.push(value);
    }
  }
  return out;
}

const outputOptionsProtected = (args: string[], at: At) =>
  optionValues(args, "o", ["--output", "--output-file", "--outfile", "--out", "-out"]).some((v) => candidateMatchesProtected(v, at));

/** `curl` and `wget`: the files their options name, and the one named after the address (`curl -O`, plain `wget`). */
function downloadWritesProtected(name: string, args: string[], at: At): boolean {
  const files =
    name === "curl"
      ? optionValues(args, "oDc", ["--output", "--dump-header", "--cookie-jar", "--trace", "--trace-ascii", "--stderr"])
      : optionValues(args, "Ooa", ["--output-document", "--output-file", "--append-output"]);
  const dir = (name === "curl" ? optionValues(args, "", ["--output-dir"]) : optionValues(args, "P", ["--directory-prefix"])).at(-1);
  if (dir && candidateMatchesProtected(dir, at)) return true;
  const byAddress = args.filter((a) => !a.startsWith("-") && a.includes("/")).map((a) => basenameOf(a.split(/[?#]/)[0]!));
  return [...files, ...byAddress].some((f) => candidateMatchesProtected(f, at) || (dir !== undefined && candidateMatchesProtected(joinIfRelative(dir, f), at)));
}

/** `tar`, `unzip`: into a Protected folder, or unpacking whatever the archive holds into a home. */
function extractWritesProtected(name: string, args: string[], at: At): boolean {
  const dirs = optionValues(args, name === "unzip" ? "d" : "C", ["--directory"]);
  if (dirs.some((d) => candidateMatchesProtected(d, at))) return true;
  const unpacks = name === "unzip" ? !args.some((a) => /^-[a-z]*[lptvzZ]/.test(a)) : args.some((a, i) => a === "--extract" || a === "--get" || /^-[A-Za-z]*x/.test(a) || (i === 0 && /^[A-Za-z]*x/.test(a)));
  if (!unpacks) return false;
  const into = dirs.length > 0 ? dirs : at.dir ? ["."] : [];
  return into.some((d) => ["home", "inner"].includes(holdsProtectedFiles(d, at) ?? ""));
}

/** Whether `src` copied into `folder` could bring files whose names the command doesn't show, and Protected files belong right there. */
function copiesUnseenFiles(src: string, folder: string, contentsOnly: boolean, at: At): boolean {
  const base = basenameOf(src);
  const contents = contentsOnly || base === "." || base === ".." || base === "";
  const unknownName = base.includes("$(") || /^\$\{?\w+\}?$/.test(base);
  if (!contents && !unknownName) return false;
  const holds = holdsProtectedFiles(folder, at);
  return holds !== null && (contents || holds !== "copy");
}

function checkCopyMoveTargets(name: string, args: string[], currentDir: At): boolean {
  let targetDir: string | null = null;
  const operands: string[] = [];
  let ended = false;
  // `cp -s` and `cp -l` make links, as `ln` does.
  const links = name === "ln" || (name === "cp" && args.some((a) => a === "--link" || a === "--symbolic-link" || /^-[A-Za-z]*[sl]/.test(a)));
  const noTargetDir = args.some((a) => a === "--no-target-directory" || (name !== "rsync" && name !== "scp" && /^-[A-SU-Za-su-z]*T/.test(a)));
  const wholePath = args.some((a) => a === "--parents" || a === "--relative" || (name === "rsync" && /^-[A-Za-z]*R/.test(a)));
  const contentsOnly = (src: string) => noTargetDir || (name === "rsync" && src.endsWith("/"));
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

  // A link with one operand is made in the folder the command runs in.
  const dest = targetDir ?? (links && operands.length === 1 ? "." : operands.pop());
  if (!dest) return false;
  if (candidateMatchesProtected(dest, currentDir)) return true;
  // Handle copying/moving a protected-named file into a directory (e.g. `cp /tmp/.bashrc ~`, `cp /tmp/settings.json ~/.claude`).
  const folder = dropTrailingSlashes(dest) || "/";
  for (const src of operands) {
    if (candidateMatchesProtected(`${folder}/${basenameOf(src)}`, currentDir)) return true;
    if (wholePath && candidateMatchesProtected(`${folder}/${src}`, currentDir)) return true;
    if (!links && copiesUnseenFiles(src, folder, contentsOnly(src), currentDir)) return true;
    // `mv` also modifies its source paths.
    if (name === "mv" && (candidateMatchesProtected(src, currentDir) || holdsProtectedFiles(src, currentDir) === "inner")) return true;
    // A link to a Protected file, or to the folder right above one, would let a later write reach it under another name.
    if (links) {
      if (candidateMatchesProtected(src, currentDir) || holdsProtectedFiles(src, currentDir) === "inner") return true;
      // A relative link counts from the folder it stands in: `dest`'s own, or `dest` when that is a folder.
      if (/^\.\.?(?:\/|$)/.test(src) && [`${folder}/${src}`, `${folder}/../${src}`].some((p) => candidateMatchesProtected(p, currentDir))) return true;
    }
  }
  return false;
}

/** The text a command reads on standard input, when the request shows it: a heredoc, a here-string, or `echo`/`cat` piped in. */
function shownStdin(cmd: ScannedCmd): string | undefined {
  if (cmd.stdin !== undefined) return cmd.stdin;
  const { from } = cmd;
  const name = from?.words.length ? progBase(from.words[0]!) : "";
  if (name === "echo" || name === "printf") return from!.words.slice(1).join(" ");
  return name === "cat" ? from!.stdin : undefined;
}

/** `find … -exec cp {} ~/.bashrc \;` and the like: the commands it runs, the files it writes or deletes. */
function findWritesProtected(args: string[], depth: number, at: At): boolean {
  const roots = args.slice(0, args.findIndex((a) => a.startsWith("-")) >>> 0);
  const names = optionValues(args, "", ["-name", "-iname", "-path", "-wholename"]);
  const found = names[0] ?? roots[0] ?? ".";
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-delete" && [...names, ...roots].some((p) => candidateMatchesProtected(p, at))) return true;
    if (/^-f(?:print0?|printf|ls)$/.test(a) && args[i + 1] && candidateMatchesProtected(args[i + 1]!, at)) return true;
    if (!/^-(?:exec|execdir|ok|okdir)$/.test(a)) continue;
    const words: string[] = [];
    for (i++; i < args.length && args[i] !== ";" && args[i] !== "+"; i++) words.push(args[i] === "{}" && spend(at.budget, found.length) ? found : args[i]!);
    if (words.length > 0 && checkNested([{ words, redirs: [] }], depth + 1, at)) return true;
  }
  return false;
}

/** checkCmds one level down; past the depth limit the request is judged by its words. */
function checkNested(cmds: ScannedCmd[], depth: number, at: At): boolean {
  if (depth <= MAX_SCAN_DEPTH) return checkCmds(cmds, depth, at);
  at.budget.unread = true;
  return false;
}

/** Notes the shell variables a command sets, so a later `> "$f"` is read as the file it names. */
function noteVars(words: string[], at: At): void {
  const [first] = words;
  if (first === "for" && words[2] === "in" && words.length > 3) {
    const values = words.slice(3);
    at.vars.set(words[1]!, values.find((v) => v.length <= MAX_VAR_LENGTH && candidateMatchesProtected(v, at)) ?? values[0]!.slice(0, MAX_VAR_LENGTH));
    return;
  }
  const declares = first !== undefined && /^(?:export|declare|local|readonly|typeset)$/.test(first);
  for (const w of declares ? words.slice(1) : words) {
    const m = /^([A-Za-z_]\w{0,100})=/.exec(w);
    if (m && w.length <= MAX_VAR_LENGTH) at.vars.set(m[1]!, w.slice(m[0].length));
    else if (!m && !declares && !RESERVED.has(w)) return;
  }
}

function checkCmds(cmds: ScannedCmd[], depth: number, inherited: At): boolean {
  const currentDir: At = { ...inherited };
  for (const cmd of cmds) {
    if (currentDir.budget.pathWork > MAX_PATH_WORK) return false; // shellWritesProtectedFile judges it by its words instead
    // 1. Check all output redirects on this command.
    for (const r of cmd.redirs) {
      if (expandBraces(resolveVars(r.target, currentDir), currentDir.budget).some((t) => candidateMatchesProtected(t, currentDir))) return true;
    }

    const words = cmd.words.flatMap((w) => expandBraces(resolveVars(w, currentDir), currentDir.budget));
    noteVars(words, currentDir);
    const { name, args } = unwrapHead(words);
    if (!name) continue;
    const stdin = shownStdin(cmd);
    // `echo ~/.bashrc | xargs touch`: what xargs is given comes last.
    if (stdin !== undefined && spend(currentDir.budget, stdin.length) && words.some((w) => progBase(w) === "xargs")) for (const w of stdin.split(/\s+/)) if (w) args.push(w);

    if (name === "popd") {
      currentDir.dir = null;
      continue;
    }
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
      // `chmod -R u+w ~` opens every Protected folder below it.
      const wholeTree = (name === "chmod" || name === "chown") && args.some((a) => a === "--recursive" || /^-[A-Za-z]*R/.test(a));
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
        if (wholeTree && ["home", "inner"].includes(holdsProtectedFiles(a, currentDir) ?? "")) return true;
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

    // 6. Archives (`tar -C ~/.claude`, `unzip -d ~`), downloads (`curl -o`), and `find` with what it runs.
    if (EXTRACT_PROGS.has(name)) {
      if (extractWritesProtected(name, args, currentDir)) return true;
      continue;
    }
    if (name === "curl" || name === "wget") {
      if (downloadWritesProtected(name, args, currentDir)) return true;
      continue;
    }
    if (name === "find") {
      if (findWritesProtected(args, depth, currentDir)) return true;
      continue;
    }

    // 7. Git: its settings, and files it puts back, moves or removes by name.
    if (name === "git") {
      if (gitWritesProtected(args, currentDir)) return true;
      continue;
    }

    // 8. Interpreter code writing a Protected file, inline (`node -e '…'`) or on standard input (`python3 - <<'EOF'`).
    if (INTERPRETER_PROGS.has(name)) {
      const joined = `${args.join(" ")} ${stdin ?? ""}`;
      if ((name.endsWith("awk") ? AWK_WRITE_HINT : INTERP_WRITE_HINT).test(joined)) {
        const wholeFolders = INTERP_TREE_HINT.test(joined);
        for (const tok of extractPathTokensFromText(joined)) {
          if (candidateMatchesProtected(tok, currentDir)) return true;
          if (wholeFolders && holdsProtectedFiles(tok, currentDir) === "home") return true;
        }
      }
    }

    // `sort -o`, and the same option of any other program.
    if (!O_IS_NO_FILE.has(name) && !SHELLS.has(name) && outputOptionsProtected(args, currentDir)) return true;
    if (name === "uniq" || name === "xxd") {
      const operands = args.filter((a) => !a.startsWith("-"));
      if (operands.length > 1 && candidateMatchesProtected(operands[operands.length - 1]!, currentDir)) return true;
    }

    // 9. Nested shell (`sh -c`, `bash -lc`, `bash <<'EOF'`, `echo … | sh`, `eval`).
    let script: string | undefined;
    if (SHELLS.has(name)) {
      const idx = args.findIndex((a) => /^-[a-zA-Z]+$/.test(a) && a.includes("c"));
      if (idx >= 0) script = args[idx + 1];
      else if (args.includes("-s") || args.every((a) => a.startsWith("-"))) script = stdin;
    } else if (name === "eval") {
      script = args.join(" ");
    }
    if (script !== undefined) {
      const nested: Scan = { cmds: [], budget: currentDir.budget };
      scanShell(script, depth + 1, nested);
      if (checkNested(nested.cmds, depth + 1, currentDir)) return true;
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
  ".agents",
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
  return checkCmds(scan.cmds, 0, { dir: null, vars: new Map(), budget }) || (budget.unread && mentionsProtected(Array.isArray(command) ? command.join(" ") : command));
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
