// Which parts of a shell command destroy data or push it out (BOS-116). The built-in owner rules
// used to look for text such as `rm -rf`, so the same delete written another way ("r"m, r\m, a line
// continuation, --recursive, find -delete, xargs rm, a python one-liner) ran with no one asked.
// This reads the command the way the shell would: it undoes quotes, escapes and continuations,
// splits it into the commands it runs (including $( ), backticks, sh -c and eval), and decides by
// each command's program and options.
//
// BOS-393 added: code fed to source/./a shell/an interpreter from <( ), a pipe or a here-string;
// commands run inside containers; git commands that throw work away (rm -f, reset --hard,
// checkout -- ., restore, stash drop, branch -D); tar --remove-files and zip -m; deletes outside
// the machine (aws, kubectl, gh, SQL clients, redis-cli); and in-place edits (sed -i, perl -i)
// outside the agent's own checkout and /tmp.
//
// shortcut: a script file the command runs (`bash x.sh`, `python x.py`) isn't read: Boss Man judges
// the command text, not the runner's files. Code inside an interpreter one-liner is matched against
// a word list, which a deliberate attacker can beat; closing both needs a sandbox on the runner.
// The same goes for SQL: its words are matched, not run. A sed script on the command line is read by sed's grammar
// (sedReadsPlain); one in a file (sed -f) isn't read.

import { containerProgram } from "./env-print-more.js";
import { envPrints, findsEnviron, isEnvironFile, isSystemProgram, jsonEnvPrints, mayShowEnvironment, movesAway, showsEnvironment, type Redirect as EnvRedirect } from "./env-print.js";

export type Risk = {
  kind: "destroys" | "pushes";
  /** Why, in a few plain words. */
  why: string;
  /** The command's words, joined with spaces. */
  text: string;
  /** A top-level command written as plain words: no quotes, escapes, expansions or wrappers, so `text` is what runs. */
  plain: boolean;
  /** True when Boss Man flagged this only because it couldn't read part or all of the command (BOS-5036). */
  unreadable?: boolean;
};

// The old text patterns, kept as a second net under commandRisks (BOS-116): anything they caught is still caught.
// rm's -r/-f may come after other flags or the paths (GNU rm reads `rm x -rf`), or be spelled long; find deletes with -delete or -exec.
export const DESTRUCTIVE = String.raw`\brm\s+(?:[^\s;&|]+\s+)*?(?:-[a-zA-Z]*[rf][a-zA-Z]*|--(?:recursive|force))\b|\bfind\b[^;&|\n]*\s-(?:delete|exec(?:dir)?\s+(?:rm|rmdir|unlink|shred|truncate))\b|\bmkfs\b|\bdd\s+if=|\bdocker\s+(rm|rmi|system\s+prune|volume\s+rm)\b|\bgit\s+push\s+.*--force\b|\bzfs\s+destroy\b|\bshred\b`;

export const PUSHING = String.raw`\b(git\s+push|npm\s+publish|docker\s+push)\b`;

const DESTRUCTIVE_SIMPLE = /\b(?:mkfs|shred)\b|\bdd\s+if=|\bdocker\s+(?:rm|rmi|system\s+prune|volume\s+rm)\b|\bzfs\s+destroy\b/i;
const RM_WORD_RE = /\brm\s+/i;
// The lookahead finds the r/f, then one greedy run takes the letters: same matches as
// `-[a-zA-Z]*[rf][a-zA-Z]*\b`, which backtracked quadratically on a long run with no word
// boundary after it (`-rrrr…_`: 10.6 s at 100,000 characters, BOS-4567 review round 3).
const RM_FLAG_RE = /(?:^|\s)(?:-(?=[a-zA-Z]*[rf])[a-zA-Z]+|--(?:recursive|force))\b/i;
const FIND_WORD_RE = /\bfind\b/i;
const FIND_DESTROY_RE = /\s-(?:delete|exec(?:dir)?\s+(?:rm|rmdir|unlink|shred|truncate))\b/gi;
const GIT_PUSH_RE = /\bgit\s+push\s+/gi;
const FORCE_FLAG_RE = /--force\b/i;
const LINE_END_RE = /[\r\n\u2028\u2029]/;

function matchesGitForcePush(text: string): boolean {
  GIT_PUSH_RE.lastIndex = 0;
  let noForceBefore = -1;
  while (GIT_PUSH_RE.exec(text) !== null) {
    const start = GIT_PUSH_RE.lastIndex;
    if (start <= noForceBefore) continue;
    let lineEnd = start;
    while (lineEnd < text.length && !LINE_END_RE.test(text[lineEnd]!)) lineEnd++;
    if (FORCE_FLAG_RE.test(text.slice(start, lineEnd))) return true;
    noForceBefore = lineEnd;
  }
  return false;
}

/**
 * Linear-time check for the non-`rm`/`find` branches of `DESTRUCTIVE` (BOS-4567):
 * `mkfs`, `shred`, `dd if=`, `docker rm/rmi/system prune/volume rm`, `zfs destroy`, and `git push ... --force`.
 */
export function matchesNonDeleteDestructive(text: string): boolean {
  return DESTRUCTIVE_SIMPLE.test(text) || matchesGitForcePush(text);
}

/**
 * Linear-time equivalent of `new RegExp(DESTRUCTIVE, "i").test(text)` (BOS-4567).
 * The raw regex backtracks quadratically on repeated `rm `, `find ` or `git push ` without their
 * matching flag; scanning linearly preserves exact newline semantics (including `\s` crossing `\n`
 * in `find ... \n-delete` and `git push\n--force`).
 */
export function matchesDestructive(text: string): boolean {
  if (matchesNonDeleteDestructive(text)) return true;
  for (const seg of text.split(/[;&|]/)) {
    const rm = RM_WORD_RE.exec(seg);
    if (rm && RM_FLAG_RE.test(seg.slice(rm.index + rm[0].length))) return true;
    // In `DESTRUCTIVE`, `\bfind\b[^;&|\n]*\s-(?:delete|exec...)` allows `\s` right before `-` to be `\n`,
    // and `\s+` after `-exec` to cross newlines. Scanning each `-delete`/`-exec` match and checking
    // for `\bfind\b` on its preceding line (without re-scanning any span) stays strictly O(n).
    FIND_DESTROY_RE.lastIndex = 0;
    let curLineStart = -1;
    let curScanFrom = 0;
    // The line start is carried forward (each newline visited once), never searched back for:
    // a backward lastIndexOf per match rescans the whole line each time (11.7 s at 800k chars).
    let lineStart = 0;
    let nextNl = seg.indexOf("\n");
    let m: RegExpExecArray | null;
    while ((m = FIND_DESTROY_RE.exec(seg)) !== null) {
      if (m.index === 0) continue;
      while (nextNl >= 0 && nextNl < m.index) {
        lineStart = nextNl + 1;
        nextNl = seg.indexOf("\n", lineStart);
      }
      const from = lineStart === curLineStart ? curScanFrom : lineStart;
      if (FIND_WORD_RE.test(seg.slice(from, m.index))) return true;
      curLineStart = lineStart;
      curScanFrom = m.index;
    }
  }
  return false;
}

/** Prefix/suffix of `Risk.why` for benign/unreadable inline interpreter code (routed to CEO / $BOSSMAN_SCRATCH refusal, BOS-4329). */
export const UNCHECKED_INLINE_WHY_PREFIX = "runs inline ";
export const UNCHECKED_INLINE_WHY_SUFFIX = " code that Boss Man can't check safely";

/** True when a risk is only unchecked benign inline interpreter code with no deletes, pushes, secrets or hidden execution (BOS-4329). */
export function isUncheckedInlineRisk(r: Risk): boolean {
  return r.kind === "destroys" && r.why.startsWith(UNCHECKED_INLINE_WHY_PREFIX) && r.why.endsWith(UNCHECKED_INLINE_WHY_SUFFIX);
}

/** Suffix of `Risk.why` for inline interpreter code that reads secrets or environment values (BOS-4875). */
export const INLINE_SECRET_READ_WHY_SUFFIX = " code that reads secrets or environment values";

/** True when a risk is an inline interpreter secret/environment read (BOS-4875). */
export function isInlineSecretReadRisk(r: Risk): boolean {
  return r.kind === "destroys" && r.why.startsWith("runs ") && r.why.endsWith(INLINE_SECRET_READ_WHY_SUFFIX);
}

type Word = {
  text: string;
  /** Holds an unquoted or double-quoted expansion ($, backticks), a brace expansion or a glob: the shell decides its value. */
  dynamic: boolean;
  /** Starts with an expansion, so it could turn into an option such as -rf. */
  lead: boolean;
  /** Holds an unquoted expansion, which the shell splits on spaces: dist$x can become `dist -rf`. */
  split: boolean;
  /** Has a brace expansion or glob in it, so it can become several words: -{a,delete} is `-a -delete`. */
  many: boolean;
  /** Has quotes or escapes in it. */
  quoted: boolean;
  /** The `$NAME` and `${NAME…}` it expands, as written (read by env-print.ts, BOS-4614). */
  reads?: string;
  /**
   * Where the shell puts in a value ($x, $( ), backticks, $'…'), as [start, end) counted back from the END of `text`, so
   * they still hold when an option's joined value is cut off its front (-es/a/b/). Read by sedText (BOS-4601).
   */
  holes?: Array<[number, number]>;
};

/**
 * named: the command began with `function` or `coproc`, so `NAME { … }` is a body, not a program and its arguments.
 * procIn: its input is redirected from <( ) (`bash < <(curl …)`), so what it reads is made when it runs (BOS-393).
 * elsewhere: it runs inside a container or on another machine, so a relative path isn't the agent's checkout (BOS-393).
 * redirs, next, keyword, pattern: read by env-print.ts (BOS-4569). Its redirects, the command it pipes into, whether a shell
 *   keyword came first (`{ cut …`), and whether it is no command but the pattern of a `case` (`env)`).
 * guess: one of the positions tried because which word is the program can't be told (docker exec, bwrap).
 * wrapped: another program (a package runner) starts it, so it isn't the plain command it looks like (BOS-4568).
 * readBy: the command that reads what this one prints, through <( ) (`curl -K <(printf …)`, BOS-4614).
 * fed: an xargs judged with the file a find gives it. It isn't followed further, so a chain of them stays cheap (BOS-4614).
 */
type Cmd = { words: Word[]; stdin: Word[]; piped: boolean; nested: boolean; named?: boolean; wrapped?: boolean; procIn?: boolean; elsewhere?: boolean; redirs?: Array<EnvRedirect & { target: Word }>; next?: Cmd; keyword?: boolean; pattern?: boolean; guess?: "container" | "sandbox"; fed?: boolean; readBy?: Cmd };

const MAX_DEPTH = 6;
const KEYWORDS = new Set("if then else elif fi do done while until for case esac select ! { } coproc function".split(" "));
const SHELLS = new Set("sh bash zsh dash ksh mksh ash fish".split(" "));
const WIPES = new Set("shred truncate wipefs dd mke2fs mkswap blkdiscard sfdisk".split(" "));
const DELETES = new Set(["rm", "rmdir", "unlink"]);
// Paths a program reads its input stream through: `bash /dev/stdin <<< …`, `source /dev/fd/0` (BOS-393).
const STREAM_PATH = /^(-|\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/(self|\d+)\/fd\/\d+)$/;
/** What follows the `$` of an expansion with no brackets: a name, one digit or a special parameter. */
const SHELL_NAME = /[A-Za-z_]\w*|[\d@*#?$!-]/y;
/** <( ) or >( ): a file whose contents a command makes when it runs. */
const PROC_SUB = /^[<>]\(/;
// A cd anywhere in the command moves where a relative path points.
const MOVES = /(^|[\s;&|(`{])(cd|pushd|popd)(\s|$|[;&|)])/;

/**
 * A word the shell may turn into an option when it runs: $x or "$x" (lead), -$x, -{r,f}, -[r]f,
 * dist$x (split on spaces into `dist -rf`), {-rf,x}, or * (a file named -rf). Globs and braces after
 * a plain start (./*, a{b,c}) can't: every word they make starts the same way.
 */
const mayBeOption = (w: Word) => w.dynamic && (w.lead || w.split || /^[-{*?[]/.test(w.text));

/** GNU tools and git accept any unambiguous start of a long option: --rec is --recursive, --forc is --force. */
function longOf(o: string, names: string[]): boolean {
  const long = /^--([^=]+)/.exec(o)?.[1];
  return !!long && names.some((n) => n.startsWith(long));
}

/** A cluster of short options (-df) holding the letter. */
const shortHas = (o: string, letter: string) => /^-[a-zA-Z]+$/.test(o) && o.includes(letter);

/** Index of the ")" closing the "(" at s[open], skipping quotes and escapes; -1 when there's none. */
function matchParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") i++;
    else if (c === "'") {
      i = s.indexOf("'", i + 1);
      if (i < 0) return -1;
    } else if (c === '"') {
      for (i++; i < s.length && s[i] !== '"'; i++) if (s[i] === "\\") i++;
      if (i >= s.length) return -1;
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Index of the next unescaped backtick from i; -1 when there's none. */
function matchTick(s: string, i: number): number {
  for (; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === "`") return i;
  }
  return -1;
}

/**
 * Reads a shell command into the commands it runs. Commands inside $( ), backticks, <( ) and ${ } are read too.
 * `loose`: redirects with no program of their own, `$(< file)` and `done < file`.
 */
function parse(src: string): { cmds: Cmd[]; unparsed: boolean; loose: Cmd[] } {
  const cmds: Cmd[] = [];
  const loose: Cmd[] = [];
  let unparsed = false;

  function run(s: string, depth: number) {
    if (depth > MAX_DEPTH) {
      unparsed = true;
      return;
    }
    const newCmd = (piped: boolean): Cmd => ({ words: [], stdin: [], piped, nested: depth > 0 });
    let cmd = newCmd(false);
    let word = "";
    let started = false;
    let dynamic = false;
    let lead = false;
    let split = false;
    let quoted = false;
    let brace = false;
    let glob = false;
    let reads = "";
    // The `$NAME` or `${NAME…}` that starts at i; `end` is the last character of the second kind.
    const noteRead = (i: number, end: number) => {
      const name = /\w*/y;
      name.lastIndex = i + 1;
      reads += end > i ? s.slice(i, end + 1) : `$${name.exec(s)![0]} `;
    };
    let redirect: null | "file" | "here" = null;
    let redirectAs: { fd: number | null; op: string } = { fd: null, op: ">" };
    // Open "(" and `case`, innermost last: a ")" straight inside a `case` ends a pattern, not a subshell.
    const open: Array<"(" | "case"> = [];
    const heredocs: Array<{ delim: string; strip: boolean; expand: boolean; cmd: Cmd }> = [];

    // Expansions in the current word, from its start; endWord turns them into Word.holes.
    let holes: Array<[number, number]> = [];
    // `$` at s[at], about to be added to the word: a hole when a name or a special parameter follows, else a plain `$`.
    const nameHole = (at: number) => {
      SHELL_NAME.lastIndex = at + 1;
      const name = SHELL_NAME.exec(s)?.[0];
      if (name) holes.push([word.length, word.length + 1 + name.length]);
    };

    // An unquoted expansion; $'…' is quoted, so it isn't split.
    const expansion = (splits = true) => {
      if (!started) lead = true;
      if (splits) split = true;
      dynamic = started = true;
    };
    const endWord = () => {
      if (!started) return;
      let many = false;
      if (brace && /\{[^{}]*(,|\.\.)[^{}]*\}/.test(word)) dynamic = many = true;
      // [ on its own (the test command) isn't a pattern; [ab] is. Linear indexOf avoids O(n^2) `\[.*\]` on repeated `[`.
      if (glob) {
        const open = word.indexOf("[");
        if (/[*?]/.test(word) || (open >= 0 && word.indexOf("]", open + 1) >= 0)) dynamic = many = true;
      }
      const w: Word = { text: word, dynamic, lead, split, many, quoted, ...(reads && { reads }) };
      if (holes.length) {
        const len = word.length;
        w.holes = holes.map(([from, to]) => [len - from, len - to]);
        holes = [];
      }
      if (redirect === "here") cmd.stdin.push(w);
      else if (redirect === "file") {
        // A redirect's target isn't one of the command's words; `< <(…)` feeds the command what <( ) makes (BOS-393).
        if (word.startsWith("<(")) cmd.procIn = true;
        (cmd.redirs ??= []).push({ ...redirectAs, target: w });
      } else if (cmd.words.length === 0 && !quoted && KEYWORDS.has(word)) {
        cmd.keyword = true;
        if (word === "function" || word === "coproc") cmd.named = true;
        else if (word === "case") open.push("case");
        else if (word === "esac" && open.at(-1) === "case") open.pop();
      } else cmd.words.push(w);
      redirect = null;
      word = reads = "";
      started = dynamic = lead = split = quoted = brace = glob = false;
    };
    // The last command that ended in a "|".
    let from: Cmd | null = null;
    const endCmd = (piped: boolean, pattern = false, lineBreak = false) => {
      endWord();
      if (cmd.words.length) cmds.push(cmd);
      else if (cmd.redirs) loose.push(cmd);
      // `env|set)` in a `case`: each word before the ")" is part of the pattern.
      if (pattern) {
        cmd.pattern = true;
        for (let i = cmds.length - 1; i > 0 && cmds[i - 1]!.next === cmds[i]; i--) cmds[i - 1]!.pattern = true;
      }
      const last = cmd;
      cmd = newCmd(piped);
      if (piped) last.next = cmd;
      // A line break straight after "|": the program piped into is on the next line.
      else if (lineBreak && last.piped && !last.words.length && !last.keyword && !last.redirs && from?.next === last) from.next = cmd;
      if (piped) from = last;
    };
    // The body of a "here document": text between the line after << WORD and a line holding only WORD.
    const readHeredocs = (i: number): number => {
      for (const h of heredocs.splice(0)) {
        let body = "";
        let found = false;
        while (i < s.length) {
          const nl = s.indexOf("\n", i);
          const line = s.slice(i, nl < 0 ? s.length : nl);
          i = nl < 0 ? s.length : nl + 1;
          if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) {
            found = true;
            break;
          }
          body += line + "\n";
        }
        if (!found) unparsed = true;
        // Unless its WORD is quoted, the shell expands $( ) and backticks inside the body.
        const expands = h.expand && /[$`]/.test(body);
        if (expands) expandIn(body, depth);
        h.cmd.stdin.push({ text: body, dynamic: expands, lead: false, split: false, many: false, quoted: false, ...(expands && { reads: body.replace(/\\[^]/g, "") }) });
      }
      return i - 1;
    };

    for (let i = 0; i < s.length; i++) {
      const c = s[i]!;
      if (c === "\\") {
        if (s[i + 1] === "\n") {
          i++;
          continue;
        }
        if (i + 1 < s.length) word += s[++i];
        started = quoted = true;
      } else if (c === "'") {
        const end = s.indexOf("'", i + 1);
        if (end < 0) {
          unparsed = true;
          word += s.slice(i + 1);
          started = quoted = true;
          break;
        }
        word += s.slice(i + 1, end);
        i = end;
        started = quoted = true;
      } else if (c === '"') {
        let j = i + 1;
        for (; j < s.length && s[j] !== '"'; j++) {
          const d = s[j]!;
          if (d === "\\" && j + 1 < s.length) {
            const n = s[++j]!;
            if (n !== "\n") word += '$`"\\'.includes(n) ? n : "\\" + n;
          } else if (d === "$" || d === "`") {
            if (!started && word === "") lead = true;
            dynamic = true;
            const end = d === "`" ? matchTick(s, j + 1) : s[j + 1] === "(" ? matchParen(s, j + 1) : s[j + 1] === "{" ? s.indexOf("}", j) : j;
            if (end < 0) {
              unparsed = true;
              j = s.length;
              break;
            }
            if (d === "$" && s[j + 1] !== "(") noteRead(j, end);
            if (end > j) {
              const inner = s.slice(j + (d === "`" ? 1 : 2), end);
              if (d === "`" || s[j + 1] === "(") run(d === "`" ? inner.replace(/\\([`$\\])/g, "$1") : inner, depth + 1);
              else expandIn(inner, depth);
            }
            if (end > j) holes.push([word.length, word.length + end + 1 - j]);
            else nameHole(j);
            word += s.slice(j, end + 1);
            j = end;
          } else word += d;
        }
        if (j >= s.length) unparsed = true;
        i = j;
        started = quoted = true;
      } else if (c === "$") {
        const n = s[i + 1];
        if (n === "'") {
          // $'\x72m' is ANSI-C quoting: escapes Boss Man doesn't decode, so its value is unknown.
          let j = i + 2;
          for (; j < s.length && s[j] !== "'"; j++) if (s[j] === "\\") j++;
          if (j >= s.length) unparsed = true;
          holes.push([word.length, word.length + j + 1 - i]);
          word += s.slice(i, j + 1);
          expansion(false);
          quoted = true;
          i = j;
        } else if (n === "(" || n === "{") {
          const end = n === "(" ? matchParen(s, i + 1) : s.indexOf("}", i);
          if (end < 0) {
            unparsed = true;
            break;
          }
          const inner = s.slice(i + 2, end);
          if (n === "(") run(s[i + 2] === "(" ? inner.slice(1, -1) : inner, depth + 1);
          else {
            noteRead(i, end);
            expandIn(inner, depth);
          }
          holes.push([word.length, word.length + end + 1 - i]);
          word += s.slice(i, end + 1);
          expansion();
          i = end;
        } else {
          noteRead(i, i);
          nameHole(i);
          word += c;
          expansion();
        }
      } else if (c === "`") {
        const end = matchTick(s, i + 1);
        if (end < 0) {
          unparsed = true;
          break;
        }
        run(s.slice(i + 1, end).replace(/\\([`$\\])/g, "$1"), depth + 1);
        holes.push([word.length, word.length + end + 1 - i]);
        word += s.slice(i, end + 1);
        expansion();
        i = end;
      } else if ((c === "<" || c === ">") && s[i + 1] === "(") {
        const end = matchParen(s, i + 1);
        if (end < 0) {
          unparsed = true;
          break;
        }
        const before = cmds.length;
        run(s.slice(i + 2, end), depth + 1);
        if (c === "<") for (let k = before; k < cmds.length; k++) cmds[k]!.readBy ??= cmd;
        word += s.slice(i, end + 1);
        expansion();
        i = end;
      } else if (c === "#" && !started) {
        const nl = s.indexOf("\n", i);
        i = (nl < 0 ? s.length : nl) - 1;
      } else if (c === " " || c === "\t") endWord();
      else if (c === "<" || c === ">" || (c === "&" && s[i + 1] === ">")) {
        // A number right before a redirect (2>) is the stream it redirects, not a word.
        let fd: number | null = null;
        if (started && !quoted && /^\d+$/.test(word)) fd = Number(word), word = "", started = false;
        else endWord();
        if (s.startsWith("<<<", i)) {
          i += 2;
          redirect = "here";
        } else if (s.startsWith("<<", i)) {
          i += 2;
          const strip = s[i] === "-";
          if (strip) i++;
          while (s[i] === " " || s[i] === "\t") i++;
          let delim = "";
          let expand = true;
          while (i < s.length && !/[\s;&|<>()]/.test(s[i]!)) {
            const d = s[i]!;
            if (d === "'" || d === '"') {
              expand = false;
              let e = s.indexOf(d, i + 1);
              if (e < 0) unparsed = true, e = s.length;
              delim += s.slice(i + 1, e);
              i = e + 1;
            } else if (d === "\\") {
              expand = false;
              delim += s[i + 1] ?? "";
              i += 2;
            } else delim += s[i++];
          }
          i--;
          heredocs.push({ delim, strip, expand, cmd });
        } else {
          redirectAs = { fd, op: c };
          if (c === "&") i++;
          else if (c === ">" && /[>|&]/.test(s[i + 1] ?? "")) i++;
          else if (c === "<" && /[&>]/.test(s[i + 1] ?? "")) i++;
          redirect = "file";
        }
      } else if (c === "\n" || c === ";" || c === "&" || c === "|" || c === "(" || c === ")") {
        let piped = false;
        if ((c === "|" || c === "&" || c === ";") && s[i + 1] === c) i++;
        else if (c === "|") {
          piped = true;
          if (s[i + 1] === "&") i++;
        }
        endCmd(piped, c === ")" && open.at(-1) === "case", c === "\n");
        if (c === "(") open.push("(");
        else if (c === ")" && open.at(-1) === "(") open.pop();
        if (c === "\n" && heredocs.length) i = readHeredocs(i + 1);
      } else {
        if (c === "{") brace = true;
        if (c === "*" || c === "?" || c === "[") glob = true;
        word += c;
        started = true;
      }
    }
    endCmd(false);
    if (heredocs.length) unparsed = true;
  }

  // Text the shell expands without running it as a command (a here-doc body, ${x:-…}): only the commands substituted into it run.
  function expandIn(text: string, depth: number) {
    for (let i = 0; i < text.length; i++) {
      if (text[i] === "\\") i++;
      else if (text[i] === "`") {
        const end = matchTick(text, i + 1);
        if (end < 0) return void (unparsed = true);
        run(text.slice(i + 1, end), depth + 1);
        i = end;
      } else if (text[i] === "$" && text[i + 1] === "(") {
        const end = matchParen(text, i + 1);
        if (end < 0) return void (unparsed = true);
        run(text.slice(i + 2, end), depth + 1);
        i = end;
      }
    }
  }

  run(src, 0);
  return { cmds, unparsed, loose };
}

/** A key for a command of one non-dynamic word and nothing else: no input, pipe, redirect or keyword that could change what it does. */
const loneWordKey = (c: Cmd): string | null => {
  if (c.words.length !== 1) return null;
  const w = c.words[0]!;
  if (w.dynamic || w.lead || w.split || w.many || c.stdin.length || c.piped || c.procIn || c.redirs || c.next || c.readBy || c.keyword || c.named || c.pattern || c.elsewhere || c.wrapped || c.guess) return null;
  return `${c.nested ? 1 : 0}:${w.quoted ? 1 : 0}:${w.text}`;
};

const plainWords = (texts: string[]): Word[] => texts.map((text) => ({ text, dynamic: false, lead: false, split: false, many: false, quoted: false }));

/**
 * BOS-1454: the runner sets BOSSMAN_SCRATCH and TMPDIR to absolute paths (session-manager.ts), so a word that starts
 * with one of them, `$BOSSMAN_SCRATCH/x.mjs`, can't turn into an option such as -e. Also `${NAME}` and `${NAME:-/abs}`
 * (the default only when it is a literal absolute path), then a `/` and plain path characters: nothing that expands again.
 */
const ROOT_NAME = "(?:BOSSMAN_SCRATCH|TMPDIR)";
const PLAIN_PATH = "[\\w./@+-]*";
const SAFE_ROOT_PATH = new RegExp(`^(?:\\$${ROOT_NAME}(?![\\w])|\\$\\{${ROOT_NAME}(?::-/${PLAIN_PATH})?\\})/${PLAIN_PATH}$`);
/** BOS-4027: `$BOSSMAN_SCRATCH/<path>` only (not `$TMPDIR` or any other variable), for program word and `tar -C`. */
const SAFE_SCRATCH_PATH = new RegExp(`^(?:\\$BOSSMAN_SCRATCH(?![\\w])|\\$\\{BOSSMAN_SCRATCH(?::-(/${PLAIN_PATH}))?\\})/(${PLAIN_PATH})$`);
/** A read of one of the two variables, whole: $NAME, ${NAME} or ${NAME:-/abs}. */
const ROOT_READ = new RegExp(`\\$${ROOT_NAME}(?![\\w])|\\$\\{${ROOT_NAME}(?::-/${PLAIN_PATH})?\\}`, "g");
// Builtins and wrappers that can set, bind or unset a variable, or build a name or command from text.
const BINDERS = new Set("export declare typeset readonly local read printf mapfile readarray getopts unset let env command builtin set eval exec source . for select".split(" "));

/**
 * True when a word is `$BOSSMAN_SCRATCH/<path>` (or `${BOSSMAN_SCRATCH}` / `${BOSSMAN_SCRATCH:-/abs}`) with a
 * non-empty tail and no `..` segment (BOS-4027). Programs disallow a trailing `/` or `.` basename; `tar -C` allows a
 * trailing `/` on a named folder.
 */
function safeScratchPath(text: string, allowTrailingSlash = false): boolean {
  const m = SAFE_SCRATCH_PATH.exec(text);
  if (!m) return false;
  const def = m[1] ?? "";
  const tail = m[2]!;
  if (!tail || (!allowTrailingSlash && tail.endsWith("/"))) return false;
  if (!tail.replace(/\/+$/, "")) return false;
  if (def.split("/").includes("..") || tail.split("/").includes("..")) return false;
  if (!allowTrailingSlash && tail.split("/").pop() === ".") return false;
  return true;
}

/** BOS-4667: `$BOSSMAN_SCRATCH` bare or with a plain sub-path (also `${…}` and `${…:-/abs}`), for find's paths. */
const SCRATCH_ROOT_OR_PATH = new RegExp(`^(?:\\$BOSSMAN_SCRATCH(?![\\w])|\\$\\{BOSSMAN_SCRATCH(?::-(/${PLAIN_PATH}))?\\})(/${PLAIN_PATH})?$`);

/**
 * True when a word is the scratch folder itself or a path under it with no `..` segment (BOS-4667). The runner sets
 * BOSSMAN_SCRATCH to an absolute path, so the word starts with `/` and can't become a find test or action such as -delete.
 */
function scratchRootOrPath(text: string): boolean {
  const m = SCRATCH_ROOT_OR_PATH.exec(text);
  if (!m) return false;
  return !(m[1] ?? "").split("/").includes("..") && !(m[2] ?? "").split("/").includes("..");
}

/**
 * False when the command could change BOSSMAN_SCRATCH, TMPDIR or IFS before the words that use them are expanded, so
 * `$TMPDIR/x` or `$BOSSMAN_SCRATCH/x` could mean something else or split on a hyphen in a ticket UUID. Read on the
 * command's text with quotes and escapes taken out, so it also covers scripts passed to `bash -c` and anything nested.
 * For `roots` (BOS-1454), the only change allowed is a plain prefix assignment to an expression built from those
 * variables, a literal absolute path and plain path characters (`TMPDIR=${BOSSMAN_SCRATCH:-/tmp}/t`).
 * For `scratch` (BOS-4027: first word, `tar -C`), BOSSMAN_SCRATCH may not be reassigned at all. Anything unsure fails closed.
 * Accepted limit: a file the command sources could set them; a script file isn't read at all, by design.
 */
function rootsKept(text: string): { roots: boolean; scratch: boolean } {
  // $'…' and $"…" hide characters of a name behind escapes Boss Man doesn't decode.
  if (/\$['"]/.test(text)) return { roots: false, scratch: false };
  const t = text.replace(/[\\'"]/g, "").replace(ROOT_READ, "\u0001");
  // Changing IFS can split an unquoted $BOSSMAN_SCRATCH or $TMPDIR (e.g. on a UUID hyphen) into a `-…` option.
  if (/\bIFS\b/.test(t)) return { roots: false, scratch: false };
  const name = new RegExp(ROOT_NAME);
  const safeValue = new RegExp(`^${ROOT_NAME}=[\\u0001/][\\w./@+\\u0001-]*$`);
  // Every refusal below needs a `$` or one of the two names: a text with neither isn't split into words (BOS-4780).
  if (!t.includes("$") && !name.test(t)) return { roots: true, scratch: true };
  for (const seg of t.split(/[;&|\n(){}`]/)) {
    const ws = seg.split(/\s+/).filter(Boolean);
    let i = 0;
    // Prefix assignments: only the safe expression may name one of the two.
    while (i < ws.length && /^[^\s=]*=/.test(ws[i]!)) {
      const w = ws[i]!;
      if (/[$`]/.test(w.slice(0, w.indexOf("=")))) return { roots: false, scratch: false }; // a name built when it runs
      if (name.test(w) && !safeValue.test(w)) return { roots: false, scratch: false };
      i++;
    }
    const rest = ws.slice(i);
    // A command word that is itself an expansion (other than a read of the two) could be export or declare.
    if (rest.length > 1 && /^[$`]/.test(rest[0]!)) return { roots: false, scratch: false };
    const binds = rest.some((w) => BINDERS.has(w));
    for (const w of rest) {
      if (name.test(w)) return { roots: false, scratch: false }; // named other than as a read, outside the safe prefix form
      if (binds && /[$`]/.test(w.replace(/\u0001/g, ""))) return { roots: false, scratch: false };
    }
  }
  return { roots: true, scratch: !/\bBOSSMAN_SCRATCH\b/.test(t) };
}

/** True when a word before the program's first plain operand may turn into an option, so whether it runs inline code (bash -c, python -c) is only known when it runs. */
function unknownMode(args: Word[], roots = false): boolean {
  for (const a of args) {
    // $BOSSMAN_SCRATCH/x.mjs: the runner sets the variable to an absolute path, so the word starts with / (BOS-1454).
    if (roots && SAFE_ROOT_PATH.test(a.text)) return false;
    if (mayBeOption(a)) return true;
    if (!a.text.startsWith("-")) return false;
  }
  return false;
}

// find's tests and actions that take one value: a single word after one of them is that value, whatever it holds.
const FIND_VALUED = new Set(
  "-name -iname -path -ipath -wholename -iwholename -regex -iregex -lname -ilname -type -xtype -mtime -mmin -atime -amin -ctime -cmin -newer -anewer -cnewer -size -perm -user -group -uid -gid -links -inum -samefile -maxdepth -mindepth -fstype -used -regextype -context".split(" "),
);

/** Index of the first word in `words` from `start` after options (and the values of those in `withValue`). */
function afterOptionsFrom(words: Word[], start: number, withValue: string[] = []): number {
  let i = start;
  while (i < words.length && /^[-+]./.test(words[i]!.text)) {
    const t = words[i]!.text;
    i++;
    if (t === "--") break;
    if (withValue.includes(t)) i++;
  }
  return Math.min(i, words.length);
}

/** Skips a program's options (and the values of those in `withValue`); returns what follows. */
function afterOptions(args: Word[], withValue: string[] = []): Word[] {
  const i = afterOptionsFrom(args, 0, withValue);
  return i ? args.slice(i) : args;
}

// Programs that run another program given as their arguments, with their options that take a value.
const WRAPPERS: Record<string, string[]> = {
  sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U", "-T", "-R", "--user", "--group", "--host", "--prompt", "--chdir"],
  doas: ["-u", "-C"],
  pkexec: ["--user"],
  nice: ["-n", "--adjustment"],
  nohup: [],
  chronic: [],
  unbuffer: [],
  time: ["-f", "-o", "--format", "--output"],
  stdbuf: ["-i", "-o", "-e"],
  ionice: ["-c", "-n", "-t"],
  builtin: [],
  exec: ["-a"],
  setsid: [],
  xargs: ["-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file", "--max-lines", "--replace"],
  parallel: ["-j", "-S", "--jobs", "--sshlogin", "--joblog"],
  busybox: [],
  toybox: [],
  unshare: [],
  nsenter: ["-t", "--target", "-S", "-G", "-r", "-w", "--setuid", "--setgid"],
  strace: ["-o", "-e", "-p", "-s", "-u", "-E", "-a", "-b", "-I", "-P", "-S", "-X", "--output", "--trace", "--attach", "--string-limit", "--user", "--env"],
  ltrace: ["-o", "-e", "-p", "-s", "-u", "-a", "-n", "-l", "-L", "-w", "-x", "--output", "--library"],
  fakeroot: ["-l", "-s", "-i", "-b", "--lib", "--faked", "--fd-base"],
  proot: ["-r", "-b", "-m", "-w", "-q", "-k", "--rootfs", "--bind", "--mount", "--cwd", "--qemu", "--kernel-release"],
  "systemd-run": ["-u", "-p", "-M", "-H", "-E", "--unit", "--property", "--machine", "--host", "--setenv", "--description", "--slice", "--uid", "--gid", "--nice", "--working-directory"],
  setpriv: ["--reuid", "--regid", "--ruid", "--rgid", "--euid", "--egid", "--groups", "--inh-caps", "--ambient-caps", "--bounding-set", "--securebits", "--pdeathsig", "--selinux-label", "--apparmor-profile", "--landlock-access", "--landlock-rule"],
  entr: [],
  // firejail runs the program after its own options in the same filesystem (BOS-571). Its options take a value only
  // after `=` (--net=none), never as the next word, so none may be listed here: a word after `--private` is the
  // program (firejail --private rm -rf /x) and must be judged, not skipped (BOS-571 review).
  firejail: [],
  // bwrap builds a new filesystem view from its --bind/--ro-bind/… options and runs the program there: see the bwrap case (BOS-571).
  bwrap: ["--ro-bind", "--bind", "--dev-bind", "--ro-bind-try", "--bind-try", "--dev-bind-try", "--tmpfs", "--proc", "--dev", "--dir", "--mqueue", "--chdir", "--setenv", "--unsetenv", "--clearenv", "--uid", "--gid", "--hostname", "--args", "--file", "--bind-data", "--ro-bind-data", "--seccomp", "--add-seccomp-fd", "--userns", "--userns-block-fd", "--info-fd", "--json-status-fd", "--cap-add", "--cap-drop", "--perms", "--size", "--lock-file", "--sync-fd", "--level-prefix", "--log-file", "--exec-label", "--file-label", "--unshare-user-try", "--userns-try"],
};
// Wrappers whose first word after their options is a value (a CPU mask, a priority), not the program.
const WRAPPERS_WITH_VALUE = new Set(["taskset", "chrt"]);
// Others whose words are another command, judged on its own: env-print.ts doesn't take those words for files read here.
const RUNS_ITS_WORDS = new Set("command env timeout watch chroot eval ssh trap su runuser flock script bwrap docker podman kubectl npx".split(" "));
// Programs given a shell command as an option's value (su -c, flock -c, script -qc), and what they run without one.
const SCRIPT_OPTION: Record<string, (args: Word[]) => Word[]> = {
  su: () => [],
  runuser: (args) => afterOptions(args, ["-u", "-g", "-G", "--user", "--group"]),
  flock: (args) => afterOptions(args, ["-w", "--timeout", "-E", "--conflict-exit-code"]).slice(1),
  script: () => [],
  // sg GROUP cmd runs cmd as the group; with -c the SCRIPT_OPTION check reads its command. Either way the group is dropped.
  sg: (args) => afterOptions(args).slice(1),
};
// ssh's options that take a value; the words after the host are a command for the remote shell.
const SSH_VALUED = "-B -b -c -D -E -e -F -I -i -J -L -l -m -O -o -p -Q -R -S -W -w".split(" ");
// docker's global options that take a value, and nerdctl's (which add its own); the word after one isn't the subcommand.
const DOCKER_VALUED = ["-H", "--host", "--context", "-c", "--config", "-l", "--log-level", "--tlscacert", "--tlscert", "--tlskey"];
const NERDCTL_VALUED = [...DOCKER_VALUED, "-n", "--namespace", "-a", "--address", "--data-root", "--cgroup-manager", "--cni-path", "--cni-netconfpath", "--snapshotter", "--storage-driver", "--hosts-dir", "--host-gateway-ip", "--bridge-ip"];
// Container tools that run a command with `exec` (lxc/incus: `lxc exec c -- cmd`) and their global options with a value.
const EXEC_TOOLS: Record<string, string[]> = {
  lxc: ["--project"],
  incus: ["--project"],
  crictl: ["-r", "--runtime-endpoint", "-i", "--image-endpoint", "-t", "--timeout", "-c", "--config"],
};
// Global options that take a value, so the word after them isn't the subcommand.
const KUBE_VALUED = ["-n", "--namespace", "--context", "--cluster", "--kubeconfig", "-s", "--server", "--user", "--token", "-l", "--selector", "-o", "--output", "-c", "--container", "-f", "--filename"];
const AWS_VALUED = ["--profile", "--region", "--output", "--endpoint-url", "--query", "--color", "--ca-bundle", "--cli-read-timeout", "--cli-connect-timeout"];
const REDIS_VALUED = ["-h", "-p", "-s", "-a", "-u", "-n", "-r", "-i", "-d", "--user", "--pass", "--sni", "--cacert", "--cacertdir", "--cert", "--key"];

// Node-like JS/TS runtimes that accept node's inline/preload flags (-e/-p/--eval/--print/-r/--require/--import/--loader).
// ts-node installs under five bin names: ts-node, ts-node-cwd, ts-node-esm, ts-node-script, ts-node-transpile-only (BOS-4568).
const TS_RUNTIME_PROGRAM = /^(?:tsx|ts-node(?:-(?:cwd|esm|script|transpile-only))?)$/;
const NODE_LIKE_PROGRAM = /^(?:node|nodejs|bun|tsx|ts-node(?:-(?:cwd|esm|script|transpile-only))?)$/;
const isTsRuntimeProgram = (prog: string): boolean => TS_RUNTIME_PROGRAM.test(prog);
const isNodeLikeProgram = (prog: string): boolean => NODE_LIKE_PROGRAM.test(prog);
const isJsInlineProgram = (prog: string): boolean => isNodeLikeProgram(prog) || prog === "deno";
const isPythonProgram = (prog: string): boolean => /^(?:python|pypy)[\d.]*$/.test(prog);
// tsx's long eval spellings: `--eval`/`--print` or the long-written aliases `--e`/`--p`, then `=`, `:`, `.` or the end.
const TS_EVAL_LONG = /^--(?:eval|print|e|p)(?:[=:.]|$)/;
// Preload flags, with the value after `=` (node) or `:`/`.` (tsx's flag reader); the match ends after the separator.
const TS_PRELOAD_LONG = /^--(?:require|import|loader|experimental-loader)(?:[=:.]|$)/;

// pnpm / yarn global options that take a separate next-word value (never list boolean flags here).
const PNPM_YARN_VALUED = [
  // pnpm reads `--prefix` as `--dir` (Jane, pnpm 10.28.0): `pnpm --prefix node exec rm -rf x` runs rm, not node.
  "-C", "--dir", "--prefix", "-F", "--filter", "--filter-prod", "--reporter", "--loglevel",
  "--store-dir", "--virtual-store-dir", "--modules-dir", "--cache-dir", "--state-dir",
  "--workspace-concurrency", "--network-concurrency", "--child-concurrency",
  "--test-pattern", "--changed-files-ignore-pattern",
  "--cwd", "--modules-folder", "--cache-folder", "--global-folder", "--preferred-cache-folder",
  "--registry", "--proxy", "--https-proxy", "--cafile", "--use-yarnrc", "--mutex", "--network-timeout", "--mode",
  // yarn 1.22.22 takes the next word for these too (Jane, BOS-4568 round 4).
  "--otp", "--link-folder", "--emoji", "--scripts-prepend-node-path",
];
// An option missing from this list is still safe: readCommand then also judges the words after a later `exec`/`dlx`.

// Options that take the next word, per package runner. Tools and versions differ (`-p` is `--package` for npx and yarn dlx,
// but the switch `--parseable` for `pnpm dlx`), and a switch listed here hides the program that runs. So each runner has
// several lists and the command is judged under every one (see `follow`). The first is the one used before BOS-4568: keep it
// first, so that a wrong entry in a later list can only add a card, never lose one.
const NPM_VALUED = ["-p", "--package", "-w", "--workspace"];
const NPM_VALUED_LONG = [...NPM_VALUED, "--prefix", "--registry", "--loglevel", "--cache"];
const NPX_READINGS = [NPM_VALUED, NPM_VALUED_LONG];
const DLX_READINGS = [[], ["-p", "--package", "--allow-build"]];
// bunx and `bun x` take a value only after -p/--package (bun's bunx_command.zig).
const BUNX_READINGS = [[], ["-p", "--package"]];
const BUN_X_READINGS = [NPM_VALUED, ...BUNX_READINGS];
// pnpx is `pnpm dlx`.
const PNPX_READINGS = [...DLX_READINGS, ...NPX_READINGS];

// Flags for tsx / ts-node / node whose value is the next word when not given with `=`.
// Eval (-e/-p/--eval/--print) and preload (-r/--require/--import/--loader/--experimental-loader) are handled separately.
const TS_RUNTIME_VALUED_FLAGS = new Set([
  "--tsconfig", "--ignore", "--include",
  "-P", "--project", "-O", "--compiler-options", "-C", "--compiler", "-D", "--ignore-diagnostics", "-I",
  "--scope-dir", "--cwd", "--dir", "--module-types",
  "--conditions", "--env-file", "--env-file-if-exists", "--input-type",
  "--max-old-space-size", "--max-semi-space-size", "--stack-size", "--title",
  "--redirect-warnings", "--diagnostic-dir", "--report-dir", "--report-directory",
  "--report-filename", "--report-signal", "--heapsnapshot-signal", "--heapsnapshot-near-heap-limit",
  "--cpu-prof-dir", "--cpu-prof-name", "--cpu-prof-interval",
  "--heap-prof-dir", "--heap-prof-name", "--heap-prof-interval",
  "--icu-data-dir", "--openssl-config", "--tls-cipher-list", "--tls-keylog",
  "--dns-result-order", "--test-name-pattern", "--test-reporter", "--test-reporter-destination",
  "--test-shard", "--test-concurrency", "--test-timeout", "--watch-path", "--inspect-port",
  "--disable-proto", "--experimental-specifier-resolution", "--experimental-policy",
  "--policy-integrity", "--localstorage-file", "--allow-fs-read", "--allow-fs-write", "--v8-pool-size",
  "--trace-event-categories", "--trace-event-file-pattern", "--trace-require-module",
  // tsx watch, and ts-node's camelCase spellings (src/bin.ts lists both forms for every flag).
  "--exclude", "--transpiler", "--compilerOptions", "--ignoreDiagnostics", "--scopeDir",
  "--experimentalSpecifierResolution", "--projectSearchDir",
]);

const TS_RUNTIME_BOOL_FLAGS = new Set([
  "--no-cache", "--noCache", "--clear-screen", "--clearScreen", "--no-clear-screen", "--version", "--help",
  "--transpile-only", "--transpileOnly", "--compiler-host", "--compilerHost", "--files",
  "--prefer-ts-exts", "--preferTsExts", "--log-error", "--logError",
  "--esm", "--swc", "--skip-project", "--skipProject", "--skip-ignore", "--skipIgnore", "--scope",
  "--show-config", "--showConfig", "--type-check", "--typeCheck", "--cwd-mode", "--cwdMode",
  "--script-mode", "--scriptMode", "--noExperimentalReplAwait",
  "--pretty", "--emit", "--interactive",
  // Common node switches (each a plain on/off; a V8 flag that takes a value is not listed, so it still fails closed).
  "--trace-gc", "--trace-exit", "--trace-sigint", "--trace-sync-io", "--trace-tls", "--trace-promises",
  "--trace-atomics-wait", "--trace-env", "--prof", "--cpu-prof", "--heap-prof", "--jitless",
  "--abort-on-uncaught-exception", "--report-on-signal", "--report-uncaught-exception", "--report-on-fatalerror",
  "--report-compact", "--experimental-require-module", "--experimental-sqlite", "--experimental-wasm-modules",
  "--experimental-import-meta-resolve", "--insecure-http-parser", "--force-fips", "--enable-fips",
  "--no-warnings", "--no-deprecation", "--throw-deprecation", "--trace-deprecation",
  "--trace-warnings", "--trace-uncaught", "--enable-source-maps",
  "--experimental-strip-types", "--experimental-transform-types", "--experimental-vm-modules",
  "--experimental-modules", "--experimental-detect-module", "--no-experimental-detect-module",
  "--preserve-symlinks", "--preserve-symlinks-main", "--pending-deprecation", "--expose-gc",
  "--zero-fill-buffers", "--inspect", "--inspect-brk", "--inspect-wait", "--check", "--test",
  "--watch", "--no-addons", "--disallow-code-generation-from-strings", "--frozen-intrinsics",
  "--no-experimental-fetch", "--experimental-websocket", "--use-system-ca", "--permission",
  "--allow-addons", "--allow-child-process", "--allow-wasi", "--allow-worker", "--watch-preserve-output",
]);

// The package managers corepack starts, with an optional version (`pnpm@9`). It takes no option before the name; any other
// first word is its own command, such as `enable` (corepack's runMain, BOS-4843).
const COREPACK_MANAGER = /^(npm|npx|pnpm|pnpx|yarn|yarnpkg)(?:@|$)/;
// `pnpm dlx -c` and `pnpm exec -c`: hand the words to a shell.
const RUNNER_SHELL_MODE = /^(?:-[a-zA-Z]*c|--shell-mode)$/;

/** Strips a package version/tag pin (`tsx@4` -> `tsx`, `@scope/pkg@1.2.3` -> `@scope/pkg`) when unwrapping a package runner (BOS-4568). */
function stripPackageVersion(w: Word): Word {
  const t = w.text;
  const lastSlash = t.lastIndexOf("/");
  const at = t.indexOf("@", lastSlash + 1);
  return at > lastSlash + 1 ? { ...w, text: t.slice(0, at) } : w;
}

type Tail = { words: Word[]; from: number };
const sliceTail = ({ words, from }: Tail): Word[] => (from ? words.slice(from) : words);

/** The tail with any version pin taken off the first word; unchanged when it has none, so a long tail isn't copied (BOS-4917, BOS-4995). */
function unwrapPackageRunnerTail({ words, from }: Tail): { tail: Tail; unpinned: boolean } {
  if (from >= words.length) return { tail: { words, from }, unpinned: false };
  const first = words[from]!;
  const program = stripPackageVersion(first);
  return program === first ? { tail: { words, from }, unpinned: false } : { tail: { words: [program, ...words.slice(from + 1)], from: 0 }, unpinned: true };
}

/** Leaves out a `--` right after the program, which the runner may keep for itself (`pnpm tsx -- -e …`). */
const dropRunnerSepTail = ({ words, from }: Tail): Tail =>
  from + 1 < words.length && words[from + 1]!.text === "--"
    ? { words: [words[from]!, ...words.slice(from + 2)], from: 0 }
    : { words, from };

/**
 * What `pnpm dlx`, `yarn dlx` or `pnpx` runs, one entry per reading of its options. A `--` belongs to the program
 * (`git checkout -- file` drops edits, `kubectl exec pod -- $X` runs $X), so it stays; one right after the program is also
 * read as left out.
 */
const dlxReadingsFrom = (words: Word[], from: number, lists: string[][]): Tail[] => {
  const readings = lists.map((valued) => ({ words, from: afterOptionsFrom(words, from, valued) }));
  return [...readings, ...readings.map(dropRunnerSepTail)];
};

/** First entry >= `from` in a sorted list of indices, or -1. */
function firstAtOrAfter(sorted: number[], from: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! < from) lo = mid + 1;
    else hi = mid;
  }
  return lo < sorted.length ? sorted[lo]! : -1;
}

/**
 * How many characters of a command may be read again because a package runner's options can be read more than one way
 * (BOS-4568). Counted in characters, not words: one quoted word can be the whole command. Past it the command asks.
 */
export const MAX_REREAD_CHARS = 200_000;

type TsRuntimeParsed = {
  /** Saw an unknown flag (without `=`) before the script file: fail closed to scanning all args like node. */
  unknownFlag: boolean;
  /** Saw a dynamic word that may turn into an option before the script file. */
  dynamicOption: boolean;
  /** Saw -e/-p/--eval/--print before the script file. */
  hasEval: boolean;
  /** Values passed to -r/--require/--import/--loader/--experimental-loader before the script file. */
  preloadValues: Word[];
  /** True when a preload/loader flag appeared before the script file. */
  hasPreload: boolean;
  /** Index of the script file operand (or -1 if none). */
  scriptIndex: number;
};

/**
 * Splits tsx / ts-node CLI options from the script operand and its arguments in O(n) (BOS-4568).
 * Eval flags after the script operand belong to the script (`tsx src/cli.ts -p "$PORT"`), and preload flags
 * before a script file expose only their preload values (`ts-node -r tsconfig-paths/register src/scripts/remove-orphans.ts`).
 * Fails closed (`unknownFlag: true`) on any unknown flag without `=` so an unlisted valued flag can never hide `-e`/`-r`.
 */
function parseTsRuntimeArgs(prog: string, args: Word[], roots: boolean): TsRuntimeParsed {
  let hasEval = false;
  let hasPreload = false;
  let sawWatch = false;
  const preloadValues: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const t = a.text;
    // `tsx watch ...` is a subcommand, not a script file.
    if (prog === "tsx" && !sawWatch && t === "watch" && !a.dynamic) {
      sawWatch = true;
      continue;
    }
    if (t === "--") {
      // Conservative if the word right after `--` looks like a flag or dynamic option (`tsx -- -e ...`, `tsx -- $X ...`).
      if (args[i + 1] && (args[i + 1]!.text.startsWith("-") || mayBeOption(args[i + 1]!))) {
        return { unknownFlag: true, dynamicOption: false, hasEval, preloadValues, hasPreload, scriptIndex: -1 };
      }
      return { unknownFlag: false, dynamicOption: false, hasEval, preloadValues, hasPreload, scriptIndex: i + 1 < args.length ? i + 1 : -1 };
    }
    if (t === "-") {
      return { unknownFlag: false, dynamicOption: false, hasEval, preloadValues, hasPreload, scriptIndex: -1 };
    }
    if (PROC_SUB.test(t)) {
      return { unknownFlag: false, dynamicOption: false, hasEval, preloadValues, hasPreload, scriptIndex: i };
    }
    if (!t.startsWith("-")) {
      if (roots && SAFE_ROOT_PATH.test(t)) {
        return { unknownFlag: false, dynamicOption: false, hasEval, preloadValues, hasPreload, scriptIndex: i };
      }
      if (mayBeOption(a)) {
        return { unknownFlag: false, dynamicOption: true, hasEval, preloadValues, hasPreload, scriptIndex: -1 };
      }
      return { unknownFlag: false, dynamicOption: false, hasEval, preloadValues, hasPreload, scriptIndex: i };
    }
    if (mayBeOption(a)) {
      return { unknownFlag: false, dynamicOption: true, hasEval, preloadValues, hasPreload, scriptIndex: -1 };
    }
    // tsx reads flags with type-flag: a value may follow `=`, `:` or `.` (`--eval:CODE`, `--eval.CODE`), and a one-letter
    // alias may be written long (`--e CODE`, `--p CODE`). ts-node rejects these spellings, so matching them is only stricter.
    if (/^-[a-zA-Z]*[ep]/.test(t) || TS_EVAL_LONG.test(t)) {
      hasEval = true;
      return { unknownFlag: false, dynamicOption: false, hasEval, preloadValues, hasPreload, scriptIndex: -1 };
    }
    const preload = TS_PRELOAD_LONG.exec(t);
    if (preload) {
      hasPreload = true;
      if (preload[0].length < t.length) preloadValues.push({ ...a, text: t.slice(preload[0].length) });
      else if (args[i + 1] && !args[i + 1]!.text.startsWith("-")) preloadValues.push(args[++i]!);
      continue;
    }
    if (/^-[a-zA-Z]*r/.test(t)) {
      hasPreload = true;
      const rIdx = t.indexOf("r");
      if (rIdx + 1 < t.length) preloadValues.push({ ...a, text: t.slice(rIdx + 1) });
      else if (args[i + 1] && !args[i + 1]!.text.startsWith("-")) preloadValues.push(args[++i]!);
      continue;
    }
    // Only a plain `--name=value`: `--eval:x=1` or `--foo.x=1` is not one, and falls through to the fail-closed branch.
    if (/^--[\w-]+=/.test(t)) continue;
    if (TS_RUNTIME_VALUED_FLAGS.has(t) || /^-[THFvhics]*[POCDI]$/.test(t)) {
      if (args[i + 1] && !args[i + 1]!.text.startsWith("-")) i++;
      continue;
    }
    if (/^-[THFvhics]*[POCDI].+$/.test(t)) continue;
    // `--no-…` is always a switch in node, V8, tsx and ts-node, never a flag that takes the next word.
    if (TS_RUNTIME_BOOL_FLAGS.has(t) || /^-[THFvhics]+$/.test(t) || /^--no-[a-zA-Z][\w-]*$/.test(t)) continue;
    return { unknownFlag: true, dynamicOption: false, hasEval, preloadValues, hasPreload, scriptIndex: -1 };
  }
  return { unknownFlag: false, dynamicOption: false, hasEval, preloadValues, hasPreload, scriptIndex: -1 };
}

// Interpreters, and the options that hand them code in the command itself.
const INLINE: Array<[RegExp, RegExp]> = [
  [/^(python[\d.]*|pypy[\d.]*)$/, /^-[a-zA-Z]*c/],
  // -r/--require and --import (or a loader) load a module first, which may be inline code (data: URLs).
  // tsx also takes `-e:CODE`, `--eval.CODE` and `--e CODE`, so its fallback (after an unknown flag) reads those too.
  [TS_RUNTIME_PROGRAM, /^(?:-[a-zA-Z]*[epr]|--(?:eval|print|e|p|require|import|loader|experimental-loader)(?:[=:.]|$))/],
  [NODE_LIKE_PROGRAM, /^(-[a-zA-Z]*[epr]|--eval|--print|--require|--import|--loader|--experimental-loader)(=|$)/],
  [/^deno$/, /^eval$/],
  // -M/-m put their value into a `use` line, so it can carry code: -M'File::Path;rmtree("/x")'.
  [/^perl[\d.]*$/, /^-[a-zA-Z]*[eEmM]/],
  [/^ruby[\d.]*$/, /^-[a-zA-Z]*e/],
  [/^php[\d.]*$/, /^-[a-zA-Z]*r/],
  [/^(lua[\d.]*|luajit)$/, /^-[a-zA-Z]*e/],
  [/^[gmn]?awk$/, /^/],
];
// Words in interpreter code that delete files, or that run or build code Boss Man can't read.
const CODE_DELETES = /\b(rm|rm_r|rm_rf|rm_f|rmdir\w*|rmtree|rmSync|remove\w*|unlink\w*|truncate\w*|shred|delete_file|File\.delete|FileUtils)\b/;
// `exec\w*` is a prefix on purpose (execSync, execFile, execv, execa…), so it also catches names that only look like
// a call. BOS-3899: two exact spellings are carved out, and nothing else; any other exec… word still asks the owner.
//  - `executablePath()` with empty brackets is only Playwright's read of a path. A launch option
//    `{executablePath: "/usr/bin/find"}` has no `()`, so it still matches, as do `executablePath ()` and `executablePath(x)`.
//  - `exec:` straight after a quote, then a space, quote, backslash or the end, is a printed label ("exec:"). It cannot
//    start a program. `r.exec: x` (a ternary calling a function), `exec :`, `exec::`, `c?exec:x` and `exec(` still match.
const CODE_HIDDEN = /\b(?!(?<=["'])exec:(?:[\s"'\\]|$))(exec(?!utablePath\(\))\w*|spawn\w*|eval|system|popen\w*|subprocess|child_process|qx|__import__|importlib|getattr|globals|compile|Function|b64decode|atob|fromCharCode|chr|unhexlify|fromhex)\b|`/;

// BOS-4329: inline pushes, branch deletes and secret/env reads stay owner-only even when no other CODE_DELETES/CODE_HIDDEN word appears.
// Non-git pushes/merges and argv-array forms; command-string `git [opts] push` and `git [opts] branch ... (-d|-D|--delete)` use the
// linear scanners below so repeated whitespace or repeated `git` tokens cannot trigger regex backtracking.
const CODE_PUSHES = /\bgit\s*["']\s*,\s*["']push\b|\b(?:npm|pnpm|yarn|yarnpkg)(?:\s+|\s*["']\s*,\s*["'])publish\b|\bdocker(?:\s+(?:image\s+)?|\s*["']\s*,\s*["'](?:image["']\s*,\s*["'])?)push\b|\bgh(?:\s+|\s*["']\s*,\s*["'])pr(?:\s+|\s*["']\s*,\s*["'])merge\b/i;
const CODE_BRANCH_DELETE_ARGV = /\bgit\s*["']\s*,\s*["']branch\s*["']\s*,\s*["'](?:-[dD]|--delete)\b/;
const GIT_WORD_RE = /\bgit\b/gi;
const BRANCH_DELETE_FLAG = /(?:^|\s)(?:-[dD]|--delete)\b/;
const SECRET_VAR_RE = /\b(?:(?=[A-Z0-9_]+\b)[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL|PRIVATE_KEY)|DATABASE_URL\b)/;
const CODE_SECRETS_ENV = /\bprocess\s*(?:\.\s*env\b|\[\s*["']env["']\s*\])|\bos\s*\.\s*(?:environ\w*|getenv\w*)\b|\b(?:Deno|Bun)\s*\.\s*env\b|\bimport\.meta\.env\b|\bENV\s*\[|\$(?:_ENV\b|ENV\s*\{)|\b(?:(?=[A-Z0-9_]+\b)[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL|PRIVATE_KEY)|DATABASE_URL\b)/;
const CODE_SECRETS_PATH = /\/run\/secrets\b|\.git-credentials\b|\.netrc\b|(?:^|[\s"'`(\[/])\.(?:ssh|aws)(?:\/|$|["'])|(?<![\w.])\.env(?:\.[A-Za-z0-9._-]+)?(?=$|[\s"'`),;:\]}])|\/environ\b|\/api\/secrets\b|\.config\/(?:gh|gcloud|hub)\b|\.docker\/config\.json\b|(?<![\w.])\.(?:npmrc|pgpass)\b|\.kube\/config\b|\bid_(?:rsa|ed25519|ecdsa|dsa)\b/i;

/** True when shell command text names a known secret file path or secret environment variable (BOS-5036). */
export function hasSecretPathOrVar(text: string): boolean {
  return CODE_SECRETS_PATH.test(text) || SECRET_VAR_RE.test(text);
}

// BOS-5036: fixed-name reads of BOSSMAN_SCRATCH or TMPDIR in inline code are not secret reads;
// any other name, a computed key, or an alias/whole-env read stays a secret read.
const SAFE_SCRATCH_ENV_READ = new RegExp(
  [
    String.raw`\b(?:process|Bun)\s*\.\s*env\s*(?:(?:\?\.\s*|\.\s*)(?:BOSSMAN_SCRATCH|TMPDIR)(?![\w$])|(?:\?\.\s*)?\[\s*(?:'(?:BOSSMAN_SCRATCH|TMPDIR)'|"(?:BOSSMAN_SCRATCH|TMPDIR)")\s*\])`,
    String.raw`\bDeno\s*\.\s*env\s*\.\s*get\s*\(\s*(?:'(?:BOSSMAN_SCRATCH|TMPDIR)'|"(?:BOSSMAN_SCRATCH|TMPDIR)")\s*\)`,
    String.raw`\bos\s*\.\s*environ\s*\[\s*(?:'(?:BOSSMAN_SCRATCH|TMPDIR)'|"(?:BOSSMAN_SCRATCH|TMPDIR)")\s*\]`,
    String.raw`\bENV\s*\[\s*(?:'(?:BOSSMAN_SCRATCH|TMPDIR)'|"(?:BOSSMAN_SCRATCH|TMPDIR)")\s*\]`,
    String.raw`\$ENV\s*\{\s*(?:'(?:BOSSMAN_SCRATCH|TMPDIR)'|"(?:BOSSMAN_SCRATCH|TMPDIR)"|(?:BOSSMAN_SCRATCH|TMPDIR))\s*\}`,
  ].join("|"),
  "g",
);
// Python os.environ.get("BOSSMAN_SCRATCH"[, default]) / os.getenv("BOSSMAN_SCRATCH"[, default]):
// strip only the call head and fixed name so any default argument is still scanned for secret reads.
const SAFE_PY_ENV_GET = /\bos\s*\.\s*(?:environ\s*\.\s*get|getenv)\s*\(\s*(?:'(?:BOSSMAN_SCRATCH|TMPDIR)'|"(?:BOSSMAN_SCRATCH|TMPDIR)")(?=\s*[,)])/g;

function stripSafeScratchEnvReads(code: string): string {
  return code.replace(SAFE_SCRATCH_ENV_READ, "__safe_env").replace(SAFE_PY_ENV_GET, "__safe_env(");
}

/**
 * Advances past git global options (`-C dir`, `-c k=v`, `--git-dir[= ]x`, `--work-tree[= ]x`)
 * within one string/command span (never crossing quotes, newlines or shell separators), returning
 * the next token and its bounds. Strictly linear in the characters consumed.
 */
function readGitSubcommand(text: string, start: number): { token: string; tokenStart: number; tokenEnd: number } | null {
  const isDelim = (ch: string): boolean => ch === "'" || ch === '"' || ch === "\n" || ch === "\r" || ch === ";" || ch === "&" || ch === "|";
  const skipWs = (i: number): number => {
    while (i < text.length && /\s/.test(text[i]!) && text[i] !== "\n" && text[i] !== "\r") i++;
    return i;
  };
  const readWord = (i: number): [string, number] => {
    const from = i;
    while (i < text.length && !/\s/.test(text[i]!) && !isDelim(text[i]!)) i++;
    return [text.slice(from, i), i];
  };
  let i = skipWs(start);
  if (i === start) return null;
  while (i < text.length) {
    const [tok, next] = readWord(i);
    if (!tok) return { token: "", tokenStart: i, tokenEnd: i };
    const lower = tok.toLowerCase();
    if (lower === "-c" || lower === "--git-dir" || lower === "--work-tree") {
      const vStart = skipWs(next);
      if (vStart === next) return { token: "", tokenStart: next, tokenEnd: next };
      const [val, vEnd] = readWord(vStart);
      if (!val) return { token: "", tokenStart: vStart, tokenEnd: vStart };
      const afterVal = skipWs(vEnd);
      if (afterVal === vEnd) return { token: "", tokenStart: vEnd, tokenEnd: vEnd };
      i = afterVal;
      continue;
    }
    if ((lower.startsWith("--git-dir=") && tok.length > 10) || (lower.startsWith("--work-tree=") && tok.length > 12)) {
      const afterVal = skipWs(next);
      if (afterVal === next) return { token: "", tokenStart: next, tokenEnd: next };
      i = afterVal;
      continue;
    }
    return { token: tok, tokenStart: i, tokenEnd: next };
  }
  return { token: "", tokenStart: i, tokenEnd: i };
}

/** Linear-time check for `git [global-opts] push` inside inline interpreter code (BOS-4329). */
function hasInlineGitPush(text: string): boolean {
  GIT_WORD_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = GIT_WORD_RE.exec(text)) !== null) {
    const sub = readGitSubcommand(text, m.index + m[0].length);
    if (!sub) continue;
    if (/^push\b/i.test(sub.token)) return true;
    if (sub.tokenStart > GIT_WORD_RE.lastIndex) GIT_WORD_RE.lastIndex = sub.tokenStart;
  }
  return false;
}

const PKG_PUBLISH_PROG_RE = /\b(?:npm|pnpm|yarn|yarnpkg)\b/i;
const PUBLISH_WORD_RE = /\bpublish\b/i;
const DOCKER_WORD_RE = /\bdocker\b/i;
const PUSH_WORD_RE = /\bpush\b/i;
const GH_WORD_RE = /\bgh\b/i;
const PR_MERGE_RE = /\bpr\s+merge\b/i;

/**
 * Linear-time check for a readable push or publish command, including with options
 * between the program and subcommand (e.g. `git -C $d push`, `npm --prefix $d publish`) (BOS-5036).
 */
export function hasReadablePush(text: string): boolean {
  if (hasInlineGitPush(text)) return true;
  for (const seg of text.split(/[;\n&|]/)) {
    const pkg = PKG_PUBLISH_PROG_RE.exec(seg);
    if (pkg && PUBLISH_WORD_RE.test(seg.slice(pkg.index + pkg[0].length))) return true;
    const docker = DOCKER_WORD_RE.exec(seg);
    if (docker && PUSH_WORD_RE.test(seg.slice(docker.index + docker[0].length))) return true;
    const gh = GH_WORD_RE.exec(seg);
    if (gh && PR_MERGE_RE.test(seg.slice(gh.index + gh[0].length))) return true;
  }
  return false;
}

/** Linear-time check for `git [global-opts] branch [args] (-d|-D|--delete)` inside inline interpreter code (BOS-4329). */
function hasInlineBranchDelete(text: string): boolean {
  const isDelim = (ch: string): boolean => ch === "'" || ch === '"' || ch === "\n" || ch === "\r" || ch === ";" || ch === "&" || ch === "|";
  GIT_WORD_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = GIT_WORD_RE.exec(text)) !== null) {
    if (m[0] !== "git") continue;
    const sub = readGitSubcommand(text, m.index + m[0].length);
    if (!sub) continue;
    if (sub.token === "branch") {
      let end = sub.tokenEnd;
      while (end < text.length && !isDelim(text[end]!)) end++;
      const rest = text.slice(sub.tokenEnd, end);
      if (rest.length > 0 && /^\s/.test(rest) && BRANCH_DELETE_FLAG.test(rest)) return true;
      // No delete flag anywhere before the delimiter, so no inner `git branch` in this span can match either.
      if (end > GIT_WORD_RE.lastIndex) GIT_WORD_RE.lastIndex = end;
    } else if (sub.tokenStart > GIT_WORD_RE.lastIndex) {
      GIT_WORD_RE.lastIndex = sub.tokenStart;
    }
  }
  return false;
}

// Non-inline preload/loader flags: code they pull in stays owner-only (BOS-4329).
const NON_INLINE_LOADER: Array<[RegExp, RegExp]> = [
  [NODE_LIKE_PROGRAM, /^(-[a-zA-Z]*r|--require|--import|--loader|--experimental-loader)(=|$)/],
  [/^perl[\d.]*$/, /^-[a-zA-Z]*[mM]/],
];

// Explicit benign spellings that trip CODE_DELETES / CODE_HIDDEN without deleting files or running hidden code (BOS-4329).
const BENIGN_CODE_DELETES = /\bclassList\.remove\b|\.(?:removeEventListener|removeAttribute(?:NS)?|removeChild|removeProperty|removeItem|removeNamedItem)\b|[a-z]-truncate(?=["'\s.,;:)\]}]|$)/g;
const BENIGN_JS_HIDDEN = /\bsystem-ui\b|\.\$\$?eval(?=\s*\()/g;
const BENIGN_PY_HIDDEN = /\bsystem-ui\b|\bre\.compile(?=\s*\()/g;
const BENIGN_OTHER_HIDDEN = /\bsystem-ui\b/g;
// True JS reserved keywords that cannot be a tag function identifier (in any mode) and allow a template or regex literal after them.
const JS_NON_TAG_KEYWORDS = new Set(["return", "throw", "case", "typeof", "void", "in", "else", "default"]);
const JS_STMT_COND_KEYWORDS = new Set(["if", "while", "for", "with"]);
const JS_REGEX_KEYWORDS = new Set([...JS_NON_TAG_KEYWORDS, "do", "delete", "new", "instanceof"]);

/** Extracts the inline code operand word(s) for an interpreter invocation (e.g. `-e`/`-p`/`--eval`/`--print` for node/bun, `-c` for python). */
function inlineCodeOperands(prog: string, args: Word[]): Word[] {
  if (prog.endsWith("awk")) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a.text === "--") return args[i + 1] ? [args[i + 1]!] : [];
      if (a.text.startsWith("-")) {
        if (["-F", "-v"].includes(a.text)) i++;
        continue;
      }
      return [a];
    }
    return [];
  }
  if (prog === "deno") {
    const idx = args.findIndex((a) => a.text === "eval");
    if (idx < 0) return [];
    const out: Word[] = [];
    let afterDashes = false;
    for (let i = idx + 1; i < args.length; i++) {
      const a = args[i]!;
      if (!afterDashes && a.text === "--") {
        afterDashes = true;
        continue;
      }
      if (afterDashes || !a.text.startsWith("-")) out.push(a);
    }
    return out;
  }
  const isNodeLike = isNodeLikeProgram(prog);
  const shortOnly = /^(python[\d.]*|pypy[\d.]*)$/.test(prog)
    ? /^-[a-zA-Z]*c$/
    : isNodeLike
      ? /^-[a-zA-Z]*[ep]$/
      : /^perl[\d.]*$/.test(prog)
        ? /^-[a-zA-Z]*[eE]$/
        : /^(ruby[\d.]*|lua[\d.]*|luajit)$/.test(prog)
          ? /^-[a-zA-Z]*e$/
          : /^php[\d.]*$/.test(prog)
            ? /^-[a-zA-Z]*r$/
            : null;
  const shortJoined = /^(python[\d.]*|pypy[\d.]*)$/.test(prog)
    ? /^-[a-bd-zA-Z]*c(.+)$/s
    : isNodeLike
      ? /^-[a-df-oq-zA-Z]*[ep](.+)$/s
      : /^perl[\d.]*$/.test(prog)
        ? /^-[a-df-zA-DF-Z]*[eE](.+)$/s
        : /^(ruby[\d.]*|lua[\d.]*|luajit)$/.test(prog)
          ? /^-[a-df-zA-Z]*e(.+)$/s
          : /^php[\d.]*$/.test(prog)
            ? /^-[a-qs-zA-Z]*r(.+)$/s
            : null;
  // A program that takes no code in its words: nothing below can match (BOS-4917).
  if (!isNodeLike && !shortOnly && !shortJoined) return [];
  // ts-node accepts `-p`/`--print` as a boolean modifier before `-e`/`--eval` (`ts-node -p -e '<code>'`), so track
  // the last eval flag before `--` in O(n) to avoid consuming a following flag as `-p`'s code operand (BOS-4568).
  // tsx also writes the value after `:` or `.` (`--eval:CODE`, `-e.CODE`) and the aliases long (`--e CODE`), BOS-4568.
  const isTs = isTsRuntimeProgram(prog);
  const longEval = isTs ? TS_EVAL_LONG : /^--(?:eval|print)(?:=|$)/;
  const longEvalOnly = isTs ? /^--(?:eval|e)(?:[=:.]|$)/ : /^--eval(?:=|$)/;
  let lastNodeEval = -1;
  if (isNodeLike) {
    for (let i = 0; i < args.length && args[i]!.text !== "--"; i++) {
      const t = args[i]!.text;
      if (/^-[a-zA-Z]*e/.test(t) || longEvalOnly.test(t)) lastNodeEval = i;
    }
  }
  const out: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.text === "--") break;
    const long = isNodeLike ? longEval.exec(a.text) : null;
    if (long) {
      if (long[0].length < a.text.length || /[=:.]$/.test(long[0])) out.push({ ...a, text: a.text.slice(long[0].length) });
      else if ((a.text === "--print" || a.text === "--p") && args[i + 1]?.text.startsWith("-") && i < lastNodeEval) continue;
      else if (args[i + 1]) out.push(args[++i]!);
      continue;
    }
    if (shortOnly?.test(a.text)) {
      if (isNodeLike && /^-[a-df-zA-Z]*p$/.test(a.text) && args[i + 1]?.text.startsWith("-") && i < lastNodeEval) continue;
      if (args[i + 1]) out.push(args[++i]!);
      continue;
    }
    const m = shortJoined?.exec(a.text);
    if (m) out.push({ ...a, text: isTs ? m[1]!.replace(/^[=:.]/, "") : m[1]! });
  }
  return out;
}

/** True when an inline interpreter flag's code operand itself holds a shell expansion (`node -e "$CODE"`). */
function hasDynamicInlineCode(prog: string, args: Word[]): boolean {
  if (prog === "deno") {
    const idx = args.findIndex((a) => a.text === "eval");
    if (idx < 0) return false;
    for (let i = idx + 1; i < args.length; i++) {
      const a = args[i]!;
      if (a.text === "--") return Boolean(args[i + 1]?.dynamic);
      if (!a.text.startsWith("-")) return a.dynamic;
    }
    return false;
  }
  return inlineCodeOperands(prog, args).some((w) => w.dynamic);
}

/** True when JS/TS inline code calls require(...) or import(...) with anything other than a plain quoted string literal. */
function hasDynamicJsImport(src: string): boolean {
  const re = /\b(?:require|import)\s*\(/g;
  const lit = /\s*(?:'[^'\\\r\n]*'|"[^"\\\r\n]*")\s*\)/y;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    lit.lastIndex = m.index + m[0].length;
    if (!lit.test(src)) return true;
  }
  return false;
}

/**
 * True when a JS/TS inline snippet contains a tagged template literal (`tag\`…\``, `tag\n\`…\``,
 * `tag/* *\/\`…\``, `fn()\`…\``) or an unclosed backtick, string, comment or regex literal.
 */
function hasTaggedOrUnclosedJsBacktick(src: string): boolean {
  const MAX_TEMPLATE_DEPTH = 64;
  const isIdentChar = (ch: string): boolean => /[\w$]/.test(ch) || ch.charCodeAt(0) > 0x7f;
  const isLineTerm = (ch: string): boolean => ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
  type Prev = "op" | "dot" | "kw" | "regex_kw" | "stmt_kw" | "stmt_close" | "brace" | "expr";
  const scan = (from: number, stopAtBrace: boolean, depth: number): number => {
    if (depth > MAX_TEMPLATE_DEPTH) return -1;
    let i = from;
    let braceDepth = 0;
    let prev: Prev = "op";
    const parenIsStmtCond: boolean[] = [];
    while (i < src.length) {
      const c = src[i]!;
      if (/\s/.test(c)) {
        i++;
      } else if (c === "'" || c === '"') {
        const q = c;
        i++;
        while (i < src.length && src[i] !== q) i += src[i] === "\\" ? 2 : 1;
        if (i >= src.length) return -1;
        i++;
        prev = "expr";
      } else if (c === "/" && src[i + 1] === "/") {
        i += 2;
        while (i < src.length && !isLineTerm(src[i]!)) i++;
        if (i < src.length) i++;
      } else if (c === "/" && src[i + 1] === "*") {
        const end = src.indexOf("*/", i + 2);
        if (end < 0) return -1;
        i = end + 2;
      } else if (c === "/" && prev !== "expr") {
        // After `}`, `/` is ambiguous between division (`{} / 1 + tag`id` / 2`) and a regex literal: fail closed.
        if (prev === "brace") return -1;
        // Regex literal: scan until unescaped `/` outside `[...]`, failing closed on line terminator or EOF.
        i++;
        let inClass = false;
        let closed = false;
        while (i < src.length) {
          const rc = src[i]!;
          if (isLineTerm(rc)) return -1;
          if (rc === "\\") {
            if (i + 1 >= src.length || isLineTerm(src[i + 1]!)) return -1;
            i += 2;
            continue;
          }
          if (rc === "[") inClass = true;
          else if (rc === "]") inClass = false;
          else if (rc === "/" && !inClass) {
            i++;
            closed = true;
            break;
          }
          i++;
        }
        if (!closed) return -1;
        while (i < src.length && /[a-zA-Z]/.test(src[i]!)) i++;
        prev = "expr";
      } else if (c === "`") {
        if (prev === "expr" || prev === "brace" || prev === "regex_kw" || prev === "stmt_kw") return -1;
        i++;
        while (i < src.length && src[i] !== "`") {
          if (src[i] === "\\") i += 2;
          else if (src[i] === "$" && src[i + 1] === "{") {
            const next = scan(i + 2, true, depth + 1);
            if (next < 0) return -1;
            i = next;
          } else i++;
        }
        if (i >= src.length) return -1;
        i++;
        prev = "expr";
      } else if (c === "(") {
        parenIsStmtCond.push(prev === "stmt_kw");
        prev = "op";
        i++;
      } else if (c === ")") {
        const isCond = parenIsStmtCond.pop() ?? false;
        prev = isCond ? "stmt_close" : "expr";
        i++;
      } else if (c === "]") {
        prev = "expr";
        i++;
      } else if (c === "{") {
        if (stopAtBrace) braceDepth++;
        prev = "op";
        i++;
      } else if (c === "}") {
        if (stopAtBrace && braceDepth === 0) return i + 1;
        if (stopAtBrace) braceDepth--;
        prev = "brace";
        i++;
      } else if ((c === "+" && src[i + 1] === "+") || (c === "-" && src[i + 1] === "-")) {
        prev = prev === "expr" ? "expr" : "op";
        i += 2;
      } else if (c === ".") {
        if (src[i + 1] === "." && src[i + 2] === ".") {
          prev = "op";
          i += 3;
        } else {
          prev = "dot";
          i++;
        }
      } else if (isIdentChar(c)) {
        const start = i;
        while (i < src.length && isIdentChar(src[i]!)) i++;
        const word = src.slice(start, i);
        if (prev === "dot") prev = "expr";
        else if (JS_NON_TAG_KEYWORDS.has(word)) prev = "kw";
        else if (JS_STMT_COND_KEYWORDS.has(word)) prev = "stmt_kw";
        else if (JS_REGEX_KEYWORDS.has(word)) prev = "regex_kw";
        else prev = "expr";
      } else {
        prev = "op";
        i++;
      }
    }
    return stopAtBrace ? -1 : i;
  };
  return scan(0, false, 0) < 0;
}

/** True when a Python inline snippet has a backtick outside string literals/comments (or an unclosed string). */
function hasUnquotedPythonBacktick(src: string): boolean {
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "#") {
      const nl = src.indexOf("\n", i + 1);
      i = nl < 0 ? src.length : nl + 1;
    } else if (c === "'" || c === '"') {
      const triple = src[i + 1] === c && src[i + 2] === c;
      const delim = triple ? c + c + c : c;
      i += delim.length;
      while (i < src.length && !src.startsWith(delim, i)) i += src[i] === "\\" ? 2 : 1;
      if (i >= src.length) return true;
      i += delim.length;
    } else if (c === "`") {
      return true;
    } else {
      i++;
    }
  }
  return false;
}

/** The inline script text extracted from the interpreter's code operands, separated by `;` so CLI flags (`-e`, `-p`, `--print`, `--input-type=module`) never look like a JS template tag or trip `\beval\b`. */
function inlineCodeText(prog: string, args: Word[]): string {
  const operands = inlineCodeOperands(prog, args)
    .map((w) => w.text)
    .filter(Boolean);
  if (operands.length) return operands.join("\n;\n");
  return args.map((a) => a.text).join(" ");
}

// BOS-4525: inline-code variants that hide an API name behind a computed key or build a write target from pieces.
// A bracket index or .get() key that concatenates string literals (`f["r"+"mSync"]`, `.get("sys"+"tem")`) hides
// execution whatever the object's name; Python `vars()`/`__dict__` reach members when indexed/.get()d or called on a
// module. A write API whose path argument is not one plain literal (concatenation, join, variable, template) can point
// anywhere, so it goes to the owner like an outside path.
function inlineLiteralEnd(s: string, at: number): number {
  const q = s[at];
  if (q !== "'" && q !== '"' && q !== "`") return -1;
  for (let i = at + 1; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\") {
      i++;
      continue;
    }
    if (q === "`" && c === "$" && s[i + 1] === "{") return -1;
    if (c === "\n" || c === "\r") return -1;
    if (c === q) return i + 1;
  }
  return -1;
}

function inlineLiteralUnclosedStop(s: string, at: number, q: string): number {
  for (let i = at; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "\n" || c === "\r") return i;
    if (q === "`" && c === "$" && s[i + 1] === "{") return i;
  }
  return s.length;
}

function inlineSpace(s: string, at: number): number {
  while (at < s.length && /\s/.test(s[at]!)) at++;
  return at;
}

const JS_REGEX_AFTER = new Set("(,=:[!&|?{};+-*%<>~^".split(""));
const JS_REGEX_AFTER_WORD = /^(?:return|typeof|case|do|else|in|of|void|yield|await|delete|instanceof|new|throw)$/;
// JS line terminators: \n, \r, and the raw U+2028 and U+2029 characters.
const JS_LINE_END_CHARS = "\n\r  ";
const JS_LINE_END = new RegExp(`[${JS_LINE_END_CHARS}]`);

/**
 * What jsRegexLiteralEnd has learnt about one piece of code, so scans of it stay linear in total. `failedFrom` maps a line
 * end to the first slash whose scan ran to it unclosed: a later slash before that line end counts as no regex too. Keyed by
 * line end, it holds whatever order the slashes are asked in (the write checks start again from the top for each API), and
 * a failure on one line never touches slashes on another. `ends` remembers each regex already found.
 */
type JsRegexState = { failedFrom: Map<number, number>; ends: Map<number, number>; lineEnds?: Int32Array };

function newJsRegexState(): JsRegexState {
  return { failedFrom: new Map(), ends: new Map() };
}

/** The index of the first JS line end at or after `at` (code.length when none), from a table built once per state. */
function jsLineEndAt(code: string, state: JsRegexState, at: number): number {
  if (!state.lineEnds) {
    const table = new Int32Array(code.length + 1);
    let next = code.length;
    table[code.length] = next;
    for (let i = code.length - 1; i >= 0; i--) {
      if (JS_LINE_END_CHARS.includes(code[i]!)) next = i;
      table[i] = next;
    }
    state.lineEnds = table;
  }
  return state.lineEnds[at]!;
}

/**
 * For JS: the index after a regex literal starting at code[at] ("/"), or -1 when the slash is division or no regex closes
 * on its line. Skipping regexes keeps a quote, backtick or "//" inside one (`/"/g`, `/[/*]/`) from desynchronising the
 * scanners (BOS-4525 review). `state` remembers failed scans per line, so a line of unclosed slashes is read once in total
 * however many scanners or write calls ask (BOS-4525 round 3: a fresh state per write call made the judge quadratic).
 */
function jsRegexLiteralEnd(code: string, at: number, state: JsRegexState, allowAfterPrev = false): number {
  if (code[at + 1] === "/" || code[at + 1] === "*") return -1;
  const known = state.ends.get(at);
  if (known !== undefined) return known;
  const failedFrom = state.failedFrom.get(jsLineEndAt(code, state, at));
  if (failedFrom !== undefined && failedFrom <= at) return -1;
  const fail = (stop: number): number => {
    const prev = state.failedFrom.get(stop);
    if (prev === undefined || at < prev) state.failedFrom.set(stop, at);
    return -1;
  };
  if (!allowAfterPrev) {
    let b = at;
    while (b > 0 && /\s/.test(code[b - 1]!)) b--;
    if (b > 0) {
      const p = code[b - 1]!;
      if (/[\w$]/.test(p)) {
        let w = b - 1;
        while (w > 0 && b - w <= 10 && /[\w$]/.test(code[w - 1]!)) w--;
        if (w > 0 && /[\w$.]/.test(code[w - 1]!)) return -1;
        if (!JS_REGEX_AFTER_WORD.test(code.slice(w, b))) return -1;
      } else if (!JS_REGEX_AFTER.has(p)) {
        return -1;
      }
    }
  }
  let inClass = false;
  for (let i = at + 1; i < code.length; i++) {
    const c = code[i]!;
    if (JS_LINE_END.test(c)) return fail(i);
    if (c === "\\") {
      if (i + 1 < code.length && !JS_LINE_END.test(code[i + 1]!)) i++;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "/") {
      let j = i + 1;
      while (j < code.length && /[A-Za-z]/.test(code[j]!)) j++;
      state.ends.set(at, j);
      return j;
    }
  }
  return fail(code.length);
}

/** True when s[at] starts two plain string literals joined by `+` (or, as Python also allows, placed side by side). */
function inlineLiteralConcatAt(s: string, at: number): boolean {
  let i = inlineSpace(s, at);
  let open = 0;
  while (s[i] === "(") {
    open++;
    i = inlineSpace(s, i + 1);
  }
  const end = inlineLiteralEnd(s, i);
  if (end < 0) return false;
  let j = inlineSpace(s, end);
  while (j < s.length && s[j] === ")" && open > 0) {
    open--;
    j = inlineSpace(s, j + 1);
  }
  if (s[j] === "+") {
    let k = inlineSpace(s, j + 1);
    while (s[k] === "(") k = inlineSpace(s, k + 1);
    return inlineLiteralEnd(s, k) > 0;
  }
  return inlineLiteralEnd(s, j) > 0;
}

/**
 * Single linear scan mapping every `(` outside string literals and comments to its matching `)` (or -1 if unclosed).
 * JS template literals (`...${...}...`) are entered inside `${...}` so calls embedded in templates are still matched.
 */
function inlineCallParenPairs(code: string, isPy: boolean): Map<number, number> {
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  const tplBraces: number[] = [];
  let inTemplate = false;
  let noSingleUntil = -1;
  let noDoubleUntil = -1;
  const regexState = newJsRegexState();
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (inTemplate) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === "$" && code[i + 1] === "{") {
        inTemplate = false;
        tplBraces.push(0);
        i++;
        continue;
      }
      if (ch === "`") inTemplate = false;
      continue;
    }
    if (isPy && ch === "#") {
      while (i < code.length && code[i] !== "\n" && code[i] !== "\r") i++;
      continue;
    }
    if (!isPy && ch === "/" && code[i + 1] === "/") {
      while (i < code.length && !JS_LINE_END.test(code[i]!)) i++;
      continue;
    }
    if (!isPy && ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (!isPy && ch === "/") {
      const end = jsRegexLiteralEnd(code, i, regexState);
      if (end > 0) {
        i = end - 1;
        continue;
      }
    }
    if (isPy && (code.startsWith('"""', i) || code.startsWith("'''", i))) {
      const delim = code.slice(i, i + 3);
      i += 3;
      while (i < code.length && !code.startsWith(delim, i)) i += code[i] === "\\" ? 2 : 1;
      if (i >= code.length) break;
      i += 2;
      continue;
    }
    if ((ch === "'" && i >= noSingleUntil) || (ch === '"' && i >= noDoubleUntil)) {
      const end = inlineLiteralEnd(code, i);
      if (end > 0) {
        i = end - 1;
        continue;
      }
      const stop = inlineLiteralUnclosedStop(code, i + 1, ch);
      if (ch === "'") noSingleUntil = stop;
      else noDoubleUntil = stop;
    }
    if (!isPy && ch === "`") {
      inTemplate = true;
      continue;
    }
    if (!isPy && tplBraces.length > 0) {
      if (ch === "{") {
        tplBraces[tplBraces.length - 1]!++;
        continue;
      }
      if (ch === "}") {
        if (tplBraces[tplBraces.length - 1] === 0) {
          tplBraces.pop();
          inTemplate = true;
        } else {
          tplBraces[tplBraces.length - 1]!--;
        }
        continue;
      }
    }
    if (ch === "(") {
      stack.push(i);
      continue;
    }
    if (ch === ")" && stack.length > 0) pairs.set(stack.pop()!, i);
  }
  for (const open of stack) pairs.set(open, -1);
  return pairs;
}

const PY_BUILTIN_MODULES = new Set([
  "os", "sys", "builtins", "__builtins__", "subprocess", "shutil", "posix", "nt",
  "importlib", "pathlib", "ctypes", "socket", "signal", "pty", "marshal", "pickle",
]);

function pythonModuleNames(code: string): Set<string> {
  const names = new Set<string>(PY_BUILTIN_MODULES);
  for (const m of code.matchAll(/(?:\bfrom\s+[\w.]+\s+)?\bimport\s+([^;\r\n#]+)/g)) {
    const isFrom = m[0].startsWith("from");
    for (const item of m[1]!.replace(/[()]/g, "").split(",")) {
      const trimmed = item.trim();
      if (!trimmed) continue;
      const asMatch = /\bas\s+([A-Za-z_]\w*)$/.exec(trimmed);
      if (asMatch) {
        names.add(asMatch[1]!);
      } else if (isFrom) {
        if (/^[A-Za-z_]\w*$/.test(trimmed)) names.add(trimmed);
      } else if (/^[A-Za-z_][\w.]*$/.test(trimmed)) {
        names.add(trimmed);
        names.add(trimmed.split(".")[0]!);
      }
    }
  }
  return names;
}

/** End index after one plain single- or double-quoted literal with no escapes or newlines, or -1. */
function inlinePlainQuoteEnd(s: string, at: number): number {
  const q = s[at];
  if (q !== "'" && q !== '"') return -1;
  for (let i = at + 1; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\" || c === "\n" || c === "\r") return -1;
    if (c === q) return i > at + 1 ? i + 1 : -1;
  }
  return -1;
}

/**
 * True when code[at] (after whitespace) starts a bracket index `[` or `.get(` call whose key is not one plain string
 * literal, or whose looked-up value is immediately called (`[...](...)` / `.get(...)(...)`). A plain non-called read of
 * a literal key on a non-module object (such as `vars(types.SimpleNamespace(a=1))["a"]`) is left alone.
 */
function inlineFollowedByUnsafeMemberAccess(code: string, at: number): boolean {
  const next = inlineSpace(code, at);
  if (code[next] === "[") {
    const keyStart = inlineSpace(code, next + 1);
    const keyEnd = inlinePlainQuoteEnd(code, keyStart);
    if (keyEnd < 0) return true;
    const close = inlineSpace(code, keyEnd);
    if (code[close] !== "]") return true;
    return code[inlineSpace(code, close + 1)] === "(";
  }
  if (code[next] === "." && code.startsWith(".get", next) && !/[\w$]/.test(code[next + 4] ?? "")) {
    const open = inlineSpace(code, next + 4);
    if (code[open] !== "(") return false;
    const keyStart = inlineSpace(code, open + 1);
    const keyEnd = inlinePlainQuoteEnd(code, keyStart);
    if (keyEnd < 0) return true;
    const close = inlineSpace(code, keyEnd);
    if (code[close] !== ")") return true;
    return code[inlineSpace(code, close + 1)] === "(";
  }
  return false;
}

/** Dotted identifier immediately before code[at] (ignoring whitespace and grouping parens), or "" if another expression or an already-checked non-module `.__dict__` precedes it. */
function inlineDottedTargetBefore(code: string, at: number, checkedEnds: Set<number>): string {
  let end = at;
  while (end > 0 && /\s/.test(code[end - 1]!)) end--;
  if (checkedEnds.has(end)) return "";
  let parens = 0;
  while (end > 0 && code[end - 1] === ")") {
    parens++;
    end--;
    while (end > 0 && /\s/.test(code[end - 1]!)) end--;
    if (checkedEnds.has(end)) return "";
  }
  let start = end;
  while (start > 0 && /[\w.]/.test(code[start - 1]!)) {
    if (checkedEnds.has(start)) return "";
    start--;
  }
  const name = code.slice(start, end);
  if (!name) return "";
  let before = start;
  for (let p = 0; p < parens; p++) {
    while (before > 0 && /\s/.test(code[before - 1]!)) before--;
    if (code[before - 1] !== "(") return "";
    before--;
  }
  if (parens > 0 && /[\w$]/.test(code[before - 1] ?? "")) return "";
  return name;
}

/** True when inline JS/Python code indexes by, or .get()s, a key made by joining string literals, or Python reaches a member or module via vars()/__dict__. */
function hasHiddenComputedInlineName(prog: string, code: string): boolean {
  const isPy = /^(?:python[\d.]*|pypy[\d.]*)$/.test(prog);
  const isJs = isJsInlineProgram(prog);
  if (!isPy && !isJs) return false;
  let pyModules: Set<string> | undefined;
  let pyParens: Map<number, number> | undefined;
  const checkedDictEnds = new Set<number>();
  let noSingleUntil = -1;
  let noDoubleUntil = -1;
  let noBacktickUntil = -1;
  const regexState = newJsRegexState();
  const isPyModule = (name: string): boolean => {
    if (!name) return false;
    pyModules ??= pythonModuleNames(code);
    return pyModules.has(name) || pyModules.has(name.split(".")[0]!);
  };
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (
      (c === "'" && i >= noSingleUntil) ||
      (c === '"' && i >= noDoubleUntil) ||
      (c === "`" && i >= noBacktickUntil)
    ) {
      const end = inlineLiteralEnd(code, i);
      if (end > 0) {
        i = end - 1;
        continue;
      }
      const stop = inlineLiteralUnclosedStop(code, i + 1, c);
      if (c === "'") noSingleUntil = stop;
      else if (c === '"') noDoubleUntil = stop;
      else noBacktickUntil = stop;
    }
    if (isJs && c === "/") {
      const end = jsRegexLiteralEnd(code, i, regexState);
      if (end > 0) {
        i = end - 1;
        continue;
      }
    }
    if (c === "[") {
      // An index follows a value (a name, a call, an index, a string or `?.`); "[" after anything else starts an array.
      let b = i;
      while (b > 0 && /\s/.test(code[b - 1]!)) b--;
      if (b > 0 && /[\w$)\]'"`.]/.test(code[b - 1]!) && inlineLiteralConcatAt(code, i + 1)) return true;
      continue;
    }
    if (c === "." && code.startsWith(".get", i) && !/[\w$]/.test(code[i + 4] ?? "")) {
      const open = inlineSpace(code, i + 4);
      if (code[open] === "(" && inlineLiteralConcatAt(code, open + 1)) return true;
      continue;
    }
    if (!isPy) continue;
    if (c === "." && code.startsWith(".__dict__", i) && !/[\w$]/.test(code[i + 9] ?? "")) {
      if (inlineFollowedByUnsafeMemberAccess(code, i + 9) || isPyModule(inlineDottedTargetBefore(code, i, checkedDictEnds))) return true;
      checkedDictEnds.add(i + 9);
      continue;
    }
    if (c === "v" && code.startsWith("vars", i) && !/[\w$]/.test(code[i - 1] ?? "") && !/[\w$]/.test(code[i + 4] ?? "")) {
      const open = inlineSpace(code, i + 4);
      if (code[open] !== "(") continue;
      pyParens ??= inlineCallParenPairs(code, true);
      const close = pyParens.get(open);
      if (close === undefined) continue;
      if (close < 0) return true;
      if (inlineFollowedByUnsafeMemberAccess(code, close + 1)) return true;
      let s = open + 1;
      let e = close;
      while (s < e && /\s/.test(code[s]!)) s++;
      while (e > s && /\s/.test(code[e - 1]!)) e--;
      while (s < e && code[s] === "(" && pyParens.get(s) === e - 1) {
        s++;
        e--;
        while (s < e && /\s/.test(code[s]!)) s++;
        while (e > s && /\s/.test(code[e - 1]!)) e--;
      }
      if (s < e) {
        let k = s;
        while (k < e && /[\w.]/.test(code[k]!)) k++;
        if (k === e && isPyModule(code.slice(s, e))) return true;
      }
    }
  }
  return false;
}

/** True when CODE_DELETES/CODE_HIDDEN matched ONLY known benign constructs (BOS-4329); everything else fails closed to owner. */
function isOnlyBenignInlineCode(prog: string, text: string): boolean {
  if (!hasOnlyBenignWords(prog, text)) return false;
  if (text.includes("`")) {
    if (isJsInlineProgram(prog)) {
      if (hasTaggedOrUnclosedJsBacktick(text)) return false;
    } else if (isPythonProgram(prog)) {
      if (hasUnquotedPythonBacktick(text)) return false;
    } else {
      return false;
    }
  }
  // BOS-4560: joined and escaped names count too. Only the words: that reading can't tell where a template starts.
  const spelled = spellOutInlineNames(prog, text);
  return spelled === text || hasOnlyBenignWords(prog, spelled);
}

/** The word part of isOnlyBenignInlineCode; a backtick is judged there, by where it stands. */
function hasOnlyBenignWords(prog: string, text: string): boolean {
  if (CODE_DELETES.test(text.replace(BENIGN_CODE_DELETES, " "))) return false;
  const benignHidden = isJsInlineProgram(prog) ? BENIGN_JS_HIDDEN : isPythonProgram(prog) ? BENIGN_PY_HIDDEN : BENIGN_OTHER_HIDDEN;
  return !CODE_HIDDEN.test(text.replace(benignHidden, " ").replaceAll("`", " "));
}

// BOS-4419: inline-code variants from the BOS-4329 reviews that hide execution, secret reads or outside writes from the
// word lists. Each check is by kind (computed names, built-in modules, process env, write targets), not by exact string.
// A computed member index that concatenates string literals hides an API name: fs["r"+"m"+"Sync"], globalThis["ev"+"al"],
// os.__dict__["sys"+"tem"], process["e"+"nv"], module["_"+"load"]. BOS-4535: on any object, since an alias or a call can
// stand for each of those (g["pro"+"cess"], vars(os)["envi"+"ron"]) and honest code has no reason to split a name.
const HIDDEN_COMPUTED_MEMBER = /[\w$)\]]\s*(?:\?\.\s*)?\[\s*(?:'[^'\r\n]*'|"[^"\r\n]*")\s*(?:\+\s*(?:'[^'\r\n]*'|"[^"\r\n]*")\s*)+\]/;
// BOS-4535: an escape that spells a name character (JS allows a backslash-u escape inside an identifier).
const NAME_ESCAPE = /(?<!\\)\\+(?:u\{0*([0-9a-f]{2})\}|u00([0-9a-f]{2})|x([0-9a-f]{2}))/gi;

/**
 * Inline code with escaped name characters written out, so the word lists see the name that runs. Other escapes (a tick mark,
 * a colour code, a quote) stay as they are. Any number of backslashes counts: an unquoted heredoc is read before the
 * shell halves them.
 */
function decodeNameEscapes(code: string): string {
  return code.replace(NAME_ESCAPE, (all, a?: string, b?: string, c?: string) => {
    const ch = String.fromCharCode(parseInt((a ?? b ?? c)!, 16));
    return /[\w$]/.test(ch) ? ch : all;
  });
}

// BOS-4560: the escapes NAME_ESCAPE leaves: any printable character by number (octal too), a line carried on, and, in JS,
// a backslash before a character that needs none ("pro\cess" is "process"). `.` matches all but JS's four line ends.
// BOS-4875: Python `\N{...}` Unicode named escapes for printable ASCII characters (bounded length to stay linear).
const SPELLED_ESCAPE = /(?<!\\)\\+(?:u\{0*([\da-fA-F]{2})\}|u00([\da-fA-F]{2})|U000000([\da-fA-F]{2})|x([\da-fA-F]{2})|([0-3]?[0-7]{1,2})|N\{([A-Za-z0-9 -]{1,64})\}|(\r\n|(?!.)[^])|((?=.)[^\\'"`0-7bfnrtvxu]))/g;

const PY_UNICODE_DIGITS: Record<string, string> = {
  ZERO: "0", ONE: "1", TWO: "2", THREE: "3", FOUR: "4",
  FIVE: "5", SIX: "6", SEVEN: "7", EIGHT: "8", NINE: "9",
};

const PY_UNICODE_ASCII: Record<string, string> = {
  SPACE: " ",
  "EXCLAMATION MARK": "!",
  "NUMBER SIGN": "#",
  "DOLLAR SIGN": "$",
  "PERCENT SIGN": "%",
  AMPERSAND: "&",
  "LEFT PARENTHESIS": "(",
  "RIGHT PARENTHESIS": ")",
  ASTERISK: "*",
  "PLUS SIGN": "+",
  COMMA: ",",
  "HYPHEN-MINUS": "-",
  "FULL STOP": ".",
  SOLIDUS: "/",
  COLON: ":",
  SEMICOLON: ";",
  "LESS-THAN SIGN": "<",
  "EQUALS SIGN": "=",
  "GREATER-THAN SIGN": ">",
  "QUESTION MARK": "?",
  "COMMERCIAL AT": "@",
  "LEFT SQUARE BRACKET": "[",
  "RIGHT SQUARE BRACKET": "]",
  "CIRCUMFLEX ACCENT": "^",
  "LOW LINE": "_",
  "LEFT CURLY BRACKET": "{",
  "VERTICAL LINE": "|",
  "RIGHT CURLY BRACKET": "}",
  TILDE: "~",
};

/** Decodes Python's case-insensitive `\N{...}` name for printable ASCII characters (excluding quotes and backslash). */
function decodePythonUnicodeName(raw: string): string | null {
  const name = raw.toUpperCase();
  if (name.startsWith("LATIN SMALL LETTER ") && name.length === 20) {
    const ch = name[19]!;
    if (ch >= "A" && ch <= "Z") return ch.toLowerCase();
  }
  if (name.startsWith("LATIN CAPITAL LETTER ") && name.length === 22) {
    const ch = name[21]!;
    if (ch >= "A" && ch <= "Z") return ch;
  }
  if (name.startsWith("DIGIT ")) return PY_UNICODE_DIGITS[name.slice(6)] ?? null;
  return PY_UNICODE_ASCII[name] ?? null;
}

/**
 * For each index, where a gap that starts there ends: whitespace, comments and brackets, as may stand between two joined
 * string literals. Built from the end in one pass, so it stays linear however many quotes ask about the same gap.
 */
function inlineGapEnds(code: string, isPy: boolean): Int32Array {
  const ends = new Int32Array(code.length + 1);
  ends[code.length] = code.length;
  let lineEnd = code.length;
  let blockEnd = code.length;
  for (let i = code.length - 1; i >= 0; i--) {
    const c = code[i]!;
    if (JS_LINE_END_CHARS.includes(c)) lineEnd = i;
    if (code.startsWith("*/", i + 2)) blockEnd = i + 4;
    if (/[\s()]/.test(c)) ends[i] = ends[i + 1]!;
    else if (isPy ? c === "#" : code.startsWith("//", i)) ends[i] = ends[lineEnd]!;
    else if (!isPy && code.startsWith("/*", i)) ends[i] = ends[blockEnd]!;
    else ends[i] = i;
  }
  return ends;
}

/**
 * Inline code as it reads once the remaining escapes are written out and string literals joined by `+` (in Python also
 * side by side) are one literal, so the word lists see "pro"+"cess" as "process" (BOS-4560). It is a second reading for the
 * word lists only, never the one that settles that code is safe: it looks at quotes alone, so a quote in a regex or a
 * comment can make it wrong about what is a string. Names built any other way (join, reverse, slice) are not followed.
 */
function spellOutInlineNames(prog: string, code: string): string {
  const isPy = isPythonProgram(prog);
  const isJs = isJsInlineProgram(prog);
  const text = code.replace(SPELLED_ESCAPE, (all, ...groups: Array<string | undefined>) => {
    const [brace, u4, u8, hex, octal, pyName, carried, needless] = groups;
    if (carried) return "";
    if (pyName) return isPy ? (decodePythonUnicodeName(pyName) ?? all) : isJs ? `N{${pyName}}` : all;
    if (needless) return isJs ? needless : all;
    const ch = String.fromCharCode(octal ? parseInt(octal, 8) : parseInt((brace ?? u4 ?? u8 ?? hex)!, 16));
    return /[ -~]/.test(ch) && !/['"`\\]/.test(ch) ? ch : all;
  });
  if (!isPy && !text.includes("+")) return text;
  const gapEnds = inlineGapEnds(text, isPy);
  const out: string[] = [];
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    if (!/['"`]/.test(text[i]!)) continue;
    let next = gapEnds[i + 1]!;
    if (text[next] === "+") next = gapEnds[next + 1]!;
    else if (!isPy) continue;
    // Python's r"…", b"…", u"…" and the like.
    if (isPy) for (let k = 0; k < 2 && /[rbuf]/i.test(text[next] ?? ""); k++) next++;
    if (!/['"`]/.test(text[next] ?? "")) continue;
    out.push(text.slice(from, i));
    from = next + 1;
    i = next;
  }
  out.push(text.slice(from));
  return out.join("");
}
// vm and module built-ins run code or load modules the word list misses; .constructor reaches Function without the word.
const HIDDEN_JS_BUILTIN = /\brequire\s*\(\s*['"](?:node:)?(?:vm|module)['"]\s*\)|\bfrom\s+['"](?:node:)?(?:vm|module)['"]|\bimport\s+['"](?:node:)?(?:vm|module)['"]|\bimport\s*\(\s*['"](?:node:)?(?:vm|module)['"]\s*\)|\bgetBuiltinModule\s*\(\s*['"](?:node:)?(?:vm|module)['"]\s*\)|\b(?:runInNewContext|runInThisContext)\b|\.\s*constructor\b/;
// Reading process without process.env: env destructuring, any computed index on process, or an env-named key beside process.
// Destructuring is scanned with non-overlapping `{...}` spans so repeated `env` inside an unclosed `{` stays linear (BOS-4567).
const PROCESS_DESTRUCTURE = /\{[^{}\r\n]*\}\s*=\s*(?:globalThis\s*\.\s*)?process\b/g;
const PROCESS_COMPUTED_INDEX = /\bprocess\s*\[/;

function hasHiddenProcessEnv(code: string): boolean {
  if (PROCESS_COMPUTED_INDEX.test(code)) return true;
  PROCESS_DESTRUCTURE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PROCESS_DESTRUCTURE.exec(code)) !== null) {
    if (/\benv\b/.test(m[0])) return true;
  }
  return false;
}

// BOS-4526: the bare word process anywhere except as the start of a safe named field (process.version, process.argv, ...).
// BOS-4535: also as a property (this.process, g.process), since any name can stand for the global object. A call of a
// process() method (postcss().process(css)) is a library's own: the global process can't be called.
const PROCESS_AS_VALUE = /(?<![\w$])process\b(?!\s*\.\s*(?:version|versions|platform|arch|argv|cwd|exit|exitCode|pid|uptime|hrtime|memoryUsage|stdout|stderr|nextTick|emitWarning)\b)(?!(?<=\.\s*process)\s*\()/;
// Reflect reads and property descriptors read a named field of any object, including process, from a computed name.
const REFLECT_READ = /\bReflect\s*\.\s*(?:get|ownKeys|getOwnPropertyDescriptors?)\b|\bgetOwnPropertyDescriptors?\b|\bgetOwnPropertyNames\b/;

// BOS-4560 / BOS-4875: the global object (or an alias of it) indexed or destructured by anything but one plain literal
// can reach process, as process[...] can reach env. `this` is the global object at the top of an inline script; `self`
// is its name in Bun and Deno. Accessing `.global`/`.self` on a non-global receiver (`c.global[k]`, `c.self[i]`) or
// calling `self([1,2])` as a function is left alone.
const GLOBAL_OBJECT_NAME = /(?<![\w$])(?:globalThis|global|this|self)(?![\w$])/;
const GLOBAL_OBJECT_NAME_G = /(?<![\w$])(?:globalThis|global|this|self)(?![\w$])/g;
const PLAIN_KEY = /'[^'\\\r\n]*'|"[^"\\\r\n]*"|\d+/y;
const GLOBAL_ROOTS = ["globalThis", "global", "this", "self"] as const;
const GLOBAL_SELF_PROPS = new Set(["globalThis", "global", "self"]);
const JS_CTRL_HEADER = new Set(["if", "while", "for", "with"]);
const JS_GLOBAL_WRAPPER_METHODS = new Set(["assign", "create", "freeze", "seal", "preventExtensions"]);
const JS_PAREN_NOT_CALL = new Set(["return", "typeof", "void", "delete", "throw", "case", "in", "of", "yield", "await", "new", "if", "while", "for", "with", "else", "do", "eval"]);
const JS_ALIAS_RHS_END = new Set([";", ",", ")", "}", "]", "=", "||", "??"]);
const JS_ALIAS_RHS_NON_END_IDS = new Set(["in", "instanceof", "of"]);

type JsTok = { kind: "id" | "plain" | "lit" | "p"; text: string };

/**
 * Main's raw-text computed-global check (BOS-4560), kept beside the token check below so the tokeniser does not drop
 * forms main cards (BOS-4875 reviews). Narrowed only for Criterion 4: skip a global name directly followed by `(` on
 * the same line (`self([1,2])`), and skip a same-line `.global`/`.self`/`.globalThis`/`.this` property (not `...`)
 * only when the code contains no bare global name (neither a property nor directly called).
 */
function hasRawComputedGlobalIndex(code: string): boolean {
  let gapEnds: Int32Array | undefined;
  const names = [...code.matchAll(GLOBAL_OBJECT_NAME_G)].map((m) => {
    const end = m.index + m[0].length;
    let prev = m.index;
    while (prev > 0 && /[ \t]/.test(code[prev - 1]!)) prev--;
    const property = prev > 0 && code[prev - 1] === "." && !(prev >= 3 && code[prev - 2] === "." && code[prev - 3] === ".");
    let next = end;
    while (next < code.length && /[ \t]/.test(code[next]!)) next++;
    return { end, property, called: code[next] === "(" };
  });
  const bareGlobal = names.some((n) => !n.property && !n.called);
  for (const n of names) {
    if (n.called || (n.property && !bareGlobal)) continue;
    gapEnds ??= inlineGapEnds(code, false);
    let at = gapEnds[n.end]!;
    if (code.startsWith("?.", at)) at = gapEnds[at + 2]!;
    if (code[at] !== "[") continue;
    PLAIN_KEY.lastIndex = gapEnds[at + 1]!;
    if (!PLAIN_KEY.test(code) || code[gapEnds[PLAIN_KEY.lastIndex]!] !== "]") return true;
  }
  return false;
}

function isJsCtrlHeaderOpen(toks: JsTok[], len: number): boolean {
  const prev = toks[len - 1];
  const prev2 = toks[len - 2];
  if (prev?.kind === "id" && JS_CTRL_HEADER.has(prev.text) && prev2?.text !== "." && prev2?.text !== "?.") return true;
  const prev3 = toks[len - 3];
  return prev?.kind === "id" && prev.text === "await" && prev2?.kind === "id" && prev2.text === "for" && prev3?.text !== "." && prev3?.text !== "?.";
}

/** Single linear JS tokeniser for global-alias, computed-index and computed-destructuring checks (BOS-4875). */
function tokenizeJsForGlobal(code: string): JsTok[] {
  const toks: JsTok[] = [];
  const tplBraces: number[] = [];
  const parenIsCtrl: boolean[] = [];
  let justClosedCtrlParen = false;
  let sawLineEnd = false;
  let prevTokSameLine = false;
  let inTemplate = false;
  let noSingleUntil = -1;
  let noDoubleUntil = -1;
  const regexState = newJsRegexState();
  const pushTok = (tok: JsTok) => {
    toks.push(tok);
    prevTokSameLine = !sawLineEnd;
    sawLineEnd = false;
  };
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (inTemplate) {
      if (c === "\\") { i++; continue; }
      if (c === "$" && code[i + 1] === "{") {
        inTemplate = false;
        tplBraces.push(0);
        pushTok({ kind: "p", text: "${" });
        justClosedCtrlParen = false;
        i++;
        continue;
      }
      if (c === "`") {
        inTemplate = false;
        pushTok({ kind: "lit", text: "" });
        justClosedCtrlParen = false;
      }
      continue;
    }
    if (/\s/.test(c)) {
      if (JS_LINE_END.test(c)) sawLineEnd = true;
      continue;
    }
    if (c === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < code.length && !JS_LINE_END.test(code[i]!)) i++;
      if (i < code.length) sawLineEnd = true;
      continue;
    }
    if (c === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      if (end < 0) break;
      if (!sawLineEnd && JS_LINE_END.test(code.slice(i + 2, end))) sawLineEnd = true;
      i = end + 1;
      continue;
    }
    if (c === "<" && code.startsWith("<!--", i)) {
      i += 4;
      while (i < code.length && !JS_LINE_END.test(code[i]!)) i++;
      if (i < code.length) sawLineEnd = true;
      continue;
    }
    if (c === "-" && code.startsWith("-->", i)) {
      let b = i - 1;
      while (b >= 0 && (code[b] === " " || code[b] === "\t")) b--;
      if (b < 0 || JS_LINE_END.test(code[b]!)) {
        i += 3;
        while (i < code.length && !JS_LINE_END.test(code[i]!)) i++;
        if (i < code.length) sawLineEnd = true;
        continue;
      }
    }
    if (c === "/") {
      const prev = toks[toks.length - 1];
      const prev2 = toks[toks.length - 2];
      const prev3 = toks[toks.length - 3];
      const allowAfterAsi =
        sawLineEnd &&
        prev?.kind === "id" &&
        (((prev.text === "debugger" || prev.text === "break" || prev.text === "continue") && prev2?.text !== "." && prev2?.text !== "?.") ||
          (prevTokSameLine && (prev2?.text === "break" || prev2?.text === "continue") && prev2.kind === "id" && prev3?.text !== "." && prev3?.text !== "?."));
      const end = jsRegexLiteralEnd(code, i, regexState, justClosedCtrlParen || allowAfterAsi);
      if (end > 0) {
        pushTok({ kind: "lit", text: "" });
        justClosedCtrlParen = false;
        i = end - 1;
        continue;
      }
    }
    if (c === "'" || c === '"') {
      justClosedCtrlParen = false;
      const limit = c === "'" ? noSingleUntil : noDoubleUntil;
      if (i >= limit) {
        const end = inlineLiteralEnd(code, i);
        if (end > 0) {
          const plain = !code.slice(i + 1, end - 1).includes("\\");
          pushTok({ kind: plain ? "plain" : "lit", text: "" });
          i = end - 1;
          continue;
        }
        const stop = inlineLiteralUnclosedStop(code, i + 1, c);
        if (c === "'") noSingleUntil = stop;
        else noDoubleUntil = stop;
      }
      pushTok({ kind: "lit", text: "" });
      continue;
    }
    if (c === "`") {
      justClosedCtrlParen = false;
      inTemplate = true;
      continue;
    }
    if (tplBraces.length > 0) {
      if (c === "{") {
        tplBraces[tplBraces.length - 1]!++;
        pushTok({ kind: "p", text: "{" });
        justClosedCtrlParen = false;
        continue;
      }
      if (c === "}") {
        justClosedCtrlParen = false;
        if (tplBraces[tplBraces.length - 1] === 0) {
          tplBraces.pop();
          inTemplate = true;
          pushTok({ kind: "p", text: "}" });
          continue;
        }
        tplBraces[tplBraces.length - 1]!--;
        pushTok({ kind: "p", text: "}" });
        continue;
      }
    }
    if (c >= "0" && c <= "9") {
      justClosedCtrlParen = false;
      let j = i + 1;
      while (j < code.length && code[j]! >= "0" && code[j]! <= "9") j++;
      if (j < code.length && (code[j] === "." || /[\w$]/.test(code[j]!))) {
        while (j < code.length && /[\w$.]/.test(code[j]!)) j++;
        pushTok({ kind: "lit", text: "" });
      } else {
        pushTok({ kind: "plain", text: code.slice(i, j) });
      }
      i = j - 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      justClosedCtrlParen = false;
      let j = i + 1;
      while (j < code.length && /[\w$]/.test(code[j]!)) j++;
      pushTok({ kind: "id", text: code.slice(i, j) });
      i = j - 1;
      continue;
    }
    if (c === "(") {
      parenIsCtrl.push(isJsCtrlHeaderOpen(toks, toks.length));
      justClosedCtrlParen = false;
      pushTok({ kind: "p", text: "(" });
      continue;
    }
    if (c === ")") {
      justClosedCtrlParen = parenIsCtrl.pop() ?? false;
      pushTok({ kind: "p", text: ")" });
      continue;
    }
    justClosedCtrlParen = false;
    const two = code.slice(i, i + 2);
    const three = code.slice(i, i + 3);
    if (three === "===" || three === "!==" || three === "..." || three === "**=" || three === "&&=" || three === "||=" || three === "??=" || three === "<<=" || three === ">>=") {
      pushTok({ kind: "p", text: three });
      i += 2;
      continue;
    }
    if (two === "?." || two === "==" || two === "!=" || two === "<=" || two === ">=" || two === "=>" || two === "||" || two === "??" || two === "&&" || (two[1] === "=" && "+-*/%&|^".includes(two[0]!))) {
      pushTok({ kind: "p", text: two });
      i++;
      continue;
    }
    pushTok({ kind: "p", text: c });
  }
  return toks;
}

function isAliasRhsEnd(tok: JsTok | undefined): boolean {
  return !tok || JS_ALIAS_RHS_END.has(tok.text) || (tok.kind === "id" && !JS_ALIAS_RHS_NON_END_IDS.has(tok.text));
}

/** If `toks[j]` opens a grouping `(` or an identity wrapper (`[new] Object[.<method>](`), returns the index after `(`, else -1. */
function peelGlobalWrapperOpen(toks: JsTok[], j: number): number {
  if (toks[j]?.text === "(") return j + 1;
  let k = j;
  if (toks[k]?.kind === "id" && toks[k]!.text === "new") k++;
  if (toks[k]?.kind !== "id" || toks[k]!.text !== "Object") return -1;
  k++;
  if ((toks[k]?.text === "." || toks[k]?.text === "?.") && toks[k + 1]?.kind === "id" && JS_GLOBAL_WRAPPER_METHODS.has(toks[k + 1]!.text)) k += 2;
  return toks[k]?.text === "(" ? k + 1 : -1;
}

/** Parses `(((base).global...).self)` (including identity wrappers like `Object(...)`) for alias edges; returns null otherwise. */
function readGlobalAliasRhs(toks: JsTok[], start: number): { base: string; end: number } | null {
  let j = start;
  let open = 0;
  for (;;) {
    const afterOpen = peelGlobalWrapperOpen(toks, j);
    if (afterOpen < 0) break;
    open++;
    j = afterOpen;
    if (toks[j]?.kind === "plain" && toks[j + 1]?.text === ",") j += 2;
  }
  if (toks[j]?.kind !== "id") return null;
  const base = toks[j]!.text;
  j++;
  while (j < toks.length) {
    if (toks[j]!.text === ")" && open > 0) {
      open--;
      j++;
      continue;
    }
    if ((toks[j]!.text === "." || toks[j]!.text === "?.") && toks[j + 1]?.kind === "id") {
      if (!GLOBAL_SELF_PROPS.has(toks[j + 1]!.text)) return null;
      j += 2;
      continue;
    }
    break;
  }
  if (open !== 0 || !isAliasRhsEnd(toks[j])) return null;
  return { base, end: j };
}

function hasComputedGlobalIndex(code: string): boolean {
  if (!GLOBAL_OBJECT_NAME.test(code)) return false;
  if (hasRawComputedGlobalIndex(code)) return true;
  const toks = tokenizeJsForGlobal(code);

  // Pass 1: collect alias edges `rhsBase -> lhsName` (assignments, destructuring of global self-props, single-element array destructuring)
  // and run a linear BFS from GLOBAL_ROOTS.
  const edges = new Map<string, string[]>();
  const addEdge = (from: string, to: string) => {
    let list = edges.get(from);
    if (!list) edges.set(from, (list = []));
    list.push(to);
  };
  const destructStack: Array<{ aliases: string[] }> = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.text === "{") {
      destructStack.push({ aliases: [] });
      continue;
    }
    if (t.text === "}" && destructStack.length > 0) {
      const frame = destructStack.pop()!;
      if (frame.aliases.length > 0 && toks[i + 1]?.text === "=") {
        const rhs = readGlobalAliasRhs(toks, i + 2);
        if (rhs) for (const alias of frame.aliases) addEdge(rhs.base, alias);
      }
      continue;
    }
    if (destructStack.length > 0 && t.kind === "id" && GLOBAL_SELF_PROPS.has(t.text) && (toks[i - 1]?.text === "{" || toks[i - 1]?.text === ",") && toks[i + 1]?.text === ":" && toks[i + 2]?.kind === "id") {
      destructStack[destructStack.length - 1]!.aliases.push(toks[i + 2]!.text);
      continue;
    }
    if (t.text === "[" && toks[i + 1]?.kind === "id" && toks[i + 2]?.text === "]" && toks[i + 3]?.text === "=" && toks[i + 4]?.text === "[") {
      const rhs = readGlobalAliasRhs(toks, i + 5);
      if (rhs && toks[rhs.end]?.text === "]") addEdge(rhs.base, toks[i + 1]!.text);
      continue;
    }
    if (t.kind === "id" && (toks[i + 1]?.text === "=" || toks[i + 1]?.text === "||=" || toks[i + 1]?.text === "??=" || toks[i + 1]?.text === "&&=") && toks[i - 1]?.text !== "." && toks[i - 1]?.text !== "?.") {
      const rhs = readGlobalAliasRhs(toks, i + 2);
      if (rhs) addEdge(rhs.base, t.text);
    }
  }
  const globalNames = new Set<string>(GLOBAL_ROOTS);
  const queue: string[] = [...GLOBAL_ROOTS];
  for (let head = 0; head < queue.length; head++) {
    const nexts = edges.get(queue[head]!);
    if (!nexts) continue;
    for (const name of nexts) {
      if (!globalNames.has(name)) {
        globalNames.add(name);
        queue.push(name);
      }
    }
  }

  // Pass 2: mark every token index that ends a global-object expression, and flag computed indexing `[...]`.
  const isGlobal = new Uint8Array(toks.length);
  const parenKind: Array<"group" | "ctrl" | "call"> = [];
  let prevClosedCtrl = false;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.text === "(") {
      const prev = toks[i - 1];
      const prev2 = toks[i - 2];
      const isCtrl = isJsCtrlHeaderOpen(toks, i);
      const isObjectWrap =
        (prev?.kind === "id" && prev.text === "Object" && prev2?.text !== "." && prev2?.text !== "?.") ||
        (prev?.kind === "id" && JS_GLOBAL_WRAPPER_METHODS.has(prev.text) && (prev2?.text === "." || prev2?.text === "?.") && toks[i - 3]?.kind === "id" && toks[i - 3]!.text === "Object" && toks[i - 4]?.text !== "." && toks[i - 4]?.text !== "?.");
      const isFlag = prev?.kind === "id" && i >= 2 && prev2?.text === "-";
      const isCall = !isCtrl && !isObjectWrap && !isFlag && !!prev && ((prev.kind === "id" && !JS_PAREN_NOT_CALL.has(prev.text)) || (prev.text === ")" && !prevClosedCtrl) || prev.text === "]");
      parenKind.push(isCtrl ? "ctrl" : isCall ? "call" : "group");
      prevClosedCtrl = false;
      continue;
    }
    if (t.text === ")") {
      const kind = parenKind.pop() ?? "group";
      prevClosedCtrl = kind === "ctrl";
      if (kind === "group" && i > 0 && isGlobal[i - 1]) isGlobal[i] = 1;
    } else if (t.kind === "id" && globalNames.has(t.text)) {
      prevClosedCtrl = false;
      const prev = toks[i - 1]?.text;
      if (prev === "." || prev === "?.") {
        if (i >= 2 && isGlobal[i - 2]) isGlobal[i] = 1;
      } else if (!(prev === "function" && toks[i - 2]?.text !== "." && toks[i - 2]?.text !== "?.")) {
        isGlobal[i] = 1;
      }
    } else {
      prevClosedCtrl = false;
    }
    if (isGlobal[i]) {
      let next = i + 1;
      if (toks[next]?.text === "?.") next++;
      if (toks[next]?.text === "[") {
        const plain = toks[next + 1]?.kind === "plain" && toks[next + 2]?.text === "]";
        if (!plain) return true;
      }
    }
  }

  // Pass 3: flag computed-key destructuring `{ [k]: p } = <global>` (including aliases, parens, Object wrappers and nested patterns).
  const braceStack: Array<{ hasComputedKey: boolean }> = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.text === "{") {
      braceStack.push({ hasComputedKey: false });
      continue;
    }
    if (t.text === "[" && braceStack.length > 0 && (toks[i - 1]?.text === "{" || toks[i - 1]?.text === ",")) {
      const plain = toks[i + 1]?.kind === "plain" && toks[i + 2]?.text === "]";
      if (!plain) braceStack[braceStack.length - 1]!.hasComputedKey = true;
      continue;
    }
    if (t.text === "}" && braceStack.length > 0) {
      const frame = braceStack.pop()!;
      if (!frame.hasComputedKey) continue;
      if (toks[i + 1]?.text === "=") {
        let j = i + 2;
        let open = 0;
        for (;;) {
          const afterOpen = peelGlobalWrapperOpen(toks, j);
          if (afterOpen < 0) break;
          open++;
          j = afterOpen;
          if (toks[j]?.kind === "plain" && toks[j + 1]?.text === ",") j += 2;
        }
        if (toks[j]?.kind === "id") {
          let end = j;
          j++;
          while (j < toks.length) {
            if (toks[j]!.text === ")" && open > 0) {
              open--;
              end = j;
              j++;
              continue;
            }
            if ((toks[j]!.text === "." || toks[j]!.text === "?.") && toks[j + 1]?.kind === "id") {
              end = j + 1;
              j += 2;
              continue;
            }
            break;
          }
          if (open === 0 && isGlobal[end] && isAliasRhsEnd(toks[j])) return true;
        }
      } else if (braceStack.length > 0) {
        braceStack[braceStack.length - 1]!.hasComputedKey = true;
      }
    }
  }
  return false;
}

/** True when inline code uses a computed-name, vm/module built-in or constructor pattern that hides execution. */
function hasHiddenInlineExecution(prog: string, code: string): boolean {
  if (HIDDEN_COMPUTED_MEMBER.test(code)) return true;
  if (isJsInlineProgram(prog) && HIDDEN_JS_BUILTIN.test(code)) return true;
  if (hasHiddenComputedInlineName(prog, code)) return true;
  return false;
}

/** True when inline code reads the environment without the usual process.env / os.environ spelling. */
function hasHiddenInlineSecretRead(code: string, prog = ""): boolean {
  if (hasHiddenProcessEnv(code)) return true;
  if (isJsInlineProgram(prog)) {
    // BOS-4526: process passed on as a value (alias, argument, spread) or read by Reflect/descriptor reaches env without
    // the word. Only a named safe field of process is allowed.
    if (PROCESS_AS_VALUE.test(code)) return true;
    if (REFLECT_READ.test(code)) return true;
    if (hasComputedGlobalIndex(code)) return true;
  }
  // Python: environ/getenv through an alias of os (import os as o; from os import environ as e).
  if (isPythonProgram(prog) && /\b(?:environ|environb|getenv|getenvb)\b/.test(code)) return true;
  // An env-named key anywhere beside process (for example Object.entries(process).find(... k === "env")).
  return /\bprocess\b/.test(code) && /(['"])env\1/.test(code);
}

/** Pass one `regexState` for every call split from the same code, so unclosed regexes are read once (BOS-4525 round 3). */
function splitInlineCallArgs(
  code: string,
  start: number,
  end: number,
  pairs: Map<number, number>,
  isJs: boolean,
  regexState: JsRegexState = newJsRegexState(),
): string[] {
  const out: string[] = [];
  let argStart = start;
  let depth = 0;
  let noSingleUntil = -1;
  let noDoubleUntil = -1;
  let noBacktickUntil = -1;
  for (let i = start; i < end; i++) {
    const ch = code[i]!;
    if (isJs && ch === "/") {
      const reEnd = jsRegexLiteralEnd(code, i, regexState);
      if (reEnd > 0 && reEnd <= end) {
        i = reEnd - 1;
        continue;
      }
    }
    if (
      (ch === "'" && i >= noSingleUntil) ||
      (ch === '"' && i >= noDoubleUntil) ||
      (ch === "`" && i >= noBacktickUntil)
    ) {
      const litEnd = inlineLiteralEnd(code, i);
      if (litEnd > 0 && litEnd <= end) {
        i = litEnd - 1;
        continue;
      }
      const stop = inlineLiteralUnclosedStop(code, i + 1, ch);
      if (ch === "'") noSingleUntil = stop;
      else if (ch === '"') noDoubleUntil = stop;
      else noBacktickUntil = stop;
    }
    if (ch === "(") {
      const close = pairs.get(i);
      if (close !== undefined && close > i && close < end) {
        i = close;
        continue;
      }
      depth++;
      continue;
    }
    if (ch === "[" || ch === "{") {
      depth++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth--;
      continue;
    }
    if (ch === "," && depth === 0) {
      out.push(code.slice(argStart, i).trim());
      argStart = i + 1;
    }
  }
  const tail = code.slice(argStart, end).trim();
  if (tail !== "") out.push(tail);
  return out;
}

/**
 * The path when arg is one plain quoted string literal with no escapes, template expression or newline; else null.
 * In Python a raw, unicode or bytes prefix (r"..", u"..", b"..", rb"..") is still one literal; an f-string is not.
 */
function inlineLiteralPath(arg: string | undefined, isPy = false): string | null {
  if (!arg) return null;
  let t = arg.trim();
  if (isPy) t = t.replace(/^(?:[rRbB]{1,2}|[uU])(?=['"])/, "");
  const q = t[0];
  if ((q !== "'" && q !== '"') || t.length < 3 || t[t.length - 1] !== q) return null;
  const body = t.slice(1, -1);
  if (body === "" || /[\r\n\\]/.test(body) || body.includes(q)) return null;
  return body;
}

function pathOutsideScratchOrTmp(p: string): boolean {
  if (p.includes("..") || p.startsWith("~")) return true;
  if (/^\$(?:\{)?(?:BOSSMAN_SCRATCH|TMPDIR)(?:\})?(?:\/|$)/.test(p)) return false;
  if (p.startsWith("/")) return !/^\/tmp(?:\/|$)/.test(p) && !/^\/dev\/(?:null|stdout|stderr)$/.test(p);
  return p.startsWith("$");
}

function isUnsafeInlineWritePath(arg: string | undefined, isPy = false): boolean {
  const p = inlineLiteralPath(arg, isPy);
  return p === null || pathOutsideScratchOrTmp(p);
}

// os.open flags that only read: O_RDONLY, alone or with flags that change no file.
const PY_OS_OPEN_READ_ONLY = /^(?:os\s*\.\s*)?O_RDONLY(?:\s*\|\s*(?:os\s*\.\s*)?O_(?:CLOEXEC|NOFOLLOW|DIRECTORY|NONBLOCK|NOCTTY|NOATIME|BINARY|NOINHERIT))*$/;

/**
 * Parse Python open() args: take mode from the 2nd positional arg or mode=; other keyword args (encoding=, newline=,
 * errors=) are not modes. For os.open the 2nd argument (or flags=) holds the flags, and only read-only flags don't write.
 */
function parsePythonOpenCall(args: string[], osOpen = false): { writes: boolean; pathArg: string | undefined } {
  if (osOpen) {
    const pos = args.filter((a) => !/^[A-Za-z_]\w*\s*=(?!=)/.test(a));
    const flagsKw = args.map((a) => /^flags\s*=(?!=)\s*([\s\S]*)$/.exec(a)).find(Boolean)?.[1];
    const pathKw = args.map((a) => /^path\s*=(?!=)\s*([\s\S]*)$/.exec(a)).find(Boolean)?.[1];
    const flags = (flagsKw ?? pos[1] ?? "").trim();
    return { writes: args.some((a) => a.startsWith("*")) || !PY_OS_OPEN_READ_ONLY.test(flags), pathArg: (pathKw ?? pos[0])?.trim() };
  }
  const pos: string[] = [];
  let fileKw: string | undefined;
  let modeKw: string | undefined;
  let hasUnpack = false;
  for (const arg of args) {
    if (arg.startsWith("*")) {
      hasUnpack = true;
      continue;
    }
    const kw = /^([A-Za-z_]\w*)\s*=(?!=)\s*([\s\S]*)$/.exec(arg);
    if (kw) {
      if (kw[1] === "file") fileKw = kw[2]!.trim();
      else if (kw[1] === "mode") modeKw = kw[2]!.trim();
      continue;
    }
    pos.push(arg);
  }
  const pathArg = fileKw ?? pos[0];
  if (hasUnpack || (modeKw !== undefined && pos[1] !== undefined)) return { writes: true, pathArg };
  const modeArg = modeKw ?? pos[1];
  if (modeArg === undefined) return { writes: false, pathArg };
  const mode = inlineLiteralPath(modeArg, true);
  return { writes: mode === null || /[wax+]/.test(mode), pathArg };
}

// Main's literal-path check, kept beside the parsing check below so the new scanner can only add cards, never remove one
// (BOS-4525 review: a regex or f-string the scanner misreads must not let a plain "/etc/x" write through).
function literalSplitCallArgs(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = "";
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote) {
      cur += ch;
      if (ch === "\\") { cur += s[++i] ?? ""; continue; }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; cur += ch; continue; }
    if (ch === "(" || ch === "[" || ch === "{") { depth++; cur += ch; continue; }
    if (ch === ")" || ch === "]" || ch === "}") { depth--; cur += ch; continue; }
    if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim() !== "") out.push(cur.trim());
  return out;
}

function literalCallPath(arg: string | undefined): string | null {
  if (!arg) return null;
  const m = /^(?:'([^'\r\n]*)'|"([^"\r\n]*)"|`([^`$\\\r\n]*)`)$/.exec(arg.trim());
  if (!m) return null;
  const p = m[1] ?? m[2] ?? m[3] ?? "";
  if (p === "" || /[$`]/.test(p)) return null;
  return p;
}

function literalModeWrites(modeArg: string | undefined): boolean {
  if (!modeArg) return false;
  const mode = literalCallPath(modeArg);
  return mode === null || /[wax+]/.test(mode);
}

/**
 * Iterates over calls matching `callRe` (which must end with `\(` and have the `g` flag),
 * yielding the raw argument slice between `(` and the next `)` on the same line.
 * Strictly linear (BOS-4567): if no `)` appears before `\r`, `\n` or EOF, remember that boundary
 * (`noCloseBefore`) instead of jumping `lastIndex` past it — a call name before `\n` whose `(`
 * follows `\n` (matched by `\s*\(`) is still seen, while any later `(` before `noCloseBefore`
 * skips the inner scan in O(1).
 */
function* linearCallArgs(code: string, callRe: RegExp): Generator<string> {
  callRe.lastIndex = 0;
  let noCloseBefore = -1;
  while (callRe.exec(code) !== null) {
    const start = callRe.lastIndex;
    if (start <= noCloseBefore) continue;
    let end = start;
    while (end < code.length) {
      const ch = code[end]!;
      if (ch === ")" || ch === "\r" || ch === "\n") break;
      end++;
    }
    if (end < code.length && code[end] === ")") {
      yield code.slice(start, end);
      callRe.lastIndex = end + 1;
    } else {
      noCloseBefore = end;
    }
  }
}

const TWO_PATH_CALL = /\b(?:copyFileSync|copyFile|cpSync|renameSync|rename|symlinkSync|symlink|linkSync|shutil\.(?:copy|copy2|copyfile|copytree|move)|os\.(?:rename|replace|symlink|link))\s*\(/g;
const WRITE_FIRST_CALL = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|truncateSync|mkdirSync|mkdir|chmodSync|chownSync|file_put_contents)\s*\(/g;
const PY_OPEN_CALL = /\bopen\s*\(/g;
const PY_PATH_OPEN = /\bPath\s*\(\s*(['"])/g;
const PY_PATH_WRITE_TAIL = /\s*\)\s*\.\s*(?:write_text|write_bytes|touch|mkdir|unlink|rmdir)\s*\(/y;

/** True when inline code writes, renames, copies or moves to a literal path outside its checkout, scratch or /tmp (main's check). */
function writesOutsideInlineLiteral(isPy: boolean, code: string): boolean {
  for (const rawArgs of linearCallArgs(code, TWO_PATH_CALL)) {
    for (const arg of literalSplitCallArgs(rawArgs).slice(0, 2)) {
      const p = literalCallPath(arg);
      if (p !== null && pathOutsideScratchOrTmp(p)) return true;
    }
  }
  for (const rawArgs of linearCallArgs(code, WRITE_FIRST_CALL)) {
    const p = literalCallPath(literalSplitCallArgs(rawArgs)[0]);
    if (p !== null && pathOutsideScratchOrTmp(p)) return true;
  }
  if (!isPy) return false;
  for (const rawArgs of linearCallArgs(code, PY_OPEN_CALL)) {
    const args = literalSplitCallArgs(rawArgs);
    const p = literalCallPath(args[0]);
    if (p !== null && pathOutsideScratchOrTmp(p) && literalModeWrites(args[1])) return true;
  }
  PY_PATH_OPEN.lastIndex = 0;
  let m: RegExpExecArray | null;
  let noQuoteBefore = -1;
  while ((m = PY_PATH_OPEN.exec(code)) !== null) {
    const q = m[1]!;
    const start = PY_PATH_OPEN.lastIndex;
    if (start <= noQuoteBefore) continue;
    let end = start;
    while (end < code.length) {
      const ch = code[end]!;
      if (ch === "'" || ch === '"' || ch === "\r" || ch === "\n") break;
      end++;
    }
    if (end < code.length && code[end] === q) {
      PY_PATH_WRITE_TAIL.lastIndex = end + 1;
      if (PY_PATH_WRITE_TAIL.test(code) && pathOutsideScratchOrTmp(code.slice(start, end))) return true;
    } else if (end === code.length || code[end] === "\r" || code[end] === "\n") {
      // Remember the line-end boundary without jumping `lastIndex`, so a `Path` before `\n`
      // whose `(` follows `\n` is still matched.
      noQuoteBefore = end;
    }
  }
  return false;
}

// The parsing check's write APIs, per language: the bare JS names would also match Python methods that write nothing
// (pandas df.rename(columns=...)) or are checked another way (Path(...).mkdir(exist_ok=True)).
const JS_TWO_PATH_WRITE = /\b(?:copyFileSync|copyFile|cpSync|renameSync|rename|symlinkSync|symlink|linkSync)\s*\(/g;
const JS_FIRST_PATH_WRITE = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|truncateSync|mkdirSync|mkdir|chmodSync|chownSync)\s*\(/g;
const PY_TWO_PATH_WRITE = /\b(?:shutil\s*\.\s*(?:copy|copy2|copyfile|copytree|move)|os\s*\.\s*(?:rename|replace|symlink|link))\s*\(/g;
const PY_FIRST_PATH_WRITE = /\bos\s*\.\s*mkdir\s*\(/g;

/** True when inline JS/Python code writes, renames, copies, moves or links to an unknown or outside path. */
function writesOutsideInline(prog: string, code: string): boolean {
  const isJs = isJsInlineProgram(prog);
  const isPy = /^(?:python[\d.]*|pypy[\d.]*)$/.test(prog);
  if (!isJs && !isPy) return false;
  return writesOutsideInlineParsed(isPy, code) || writesOutsideInlineLiteral(isPy, code);
}

/** The parsing check: a write API whose path is not one plain literal inside checkout, scratch or /tmp. */
function writesOutsideInlineParsed(isPy: boolean, code: string): boolean {
  let pairs: Map<number, number> | undefined;
  const parenPairs = (): Map<number, number> => (pairs ??= inlineCallParenPairs(code, isPy));
  // One regex state for every JS write call below: a fresh one per call re-read the rest of the line for each call.
  const regexState = newJsRegexState();
  // A "(" missing from the map sits in a string or comment as the scanner reads it; main's literal check still sees it.
  const checkCallPaths = (openIdx: number, count: number): boolean => {
    const closeIdx = parenPairs().get(openIdx);
    if (closeIdx === undefined) return false;
    if (closeIdx < 0) return true;
    return splitInlineCallArgs(code, openIdx + 1, closeIdx, parenPairs(), !isPy, regexState)
      .slice(0, count)
      .some((a) => isUnsafeInlineWritePath(a, isPy));
  };
  for (const m of code.matchAll(isPy ? PY_TWO_PATH_WRITE : JS_TWO_PATH_WRITE)) if (checkCallPaths(m.index! + m[0].length - 1, 2)) return true;
  for (const m of code.matchAll(isPy ? PY_FIRST_PATH_WRITE : JS_FIRST_PATH_WRITE)) if (checkCallPaths(m.index! + m[0].length - 1, 1)) return true;
  if (!isPy) return false;
  for (const m of code.matchAll(/\b(os\s*\.\s*)?open\s*\(/g)) {
    const openIdx = m.index! + m[0].length - 1;
    const closeIdx = parenPairs().get(openIdx);
    if (closeIdx === undefined) continue;
    if (closeIdx < 0) return true;
    const args = splitInlineCallArgs(code, openIdx + 1, closeIdx, parenPairs(), false);
    const { writes, pathArg } = parsePythonOpenCall(args, m[1] !== undefined);
    if (writes && isUnsafeInlineWritePath(pathArg, true)) return true;
  }
  const pathWriteSuffix = /\s*\.\s*(?:write_text|write_bytes|touch|mkdir|unlink|rmdir)\s*\(/y;
  for (const m of code.matchAll(/\bPath\s*\(/g)) {
    const openIdx = m.index! + m[0].length - 1;
    const closeIdx = parenPairs().get(openIdx);
    if (closeIdx === undefined || closeIdx < 0) continue;
    pathWriteSuffix.lastIndex = closeIdx + 1;
    if (!pathWriteSuffix.test(code)) continue;
    const args = splitInlineCallArgs(code, openIdx + 1, closeIdx, parenPairs(), false);
    if (args.length !== 1 || isUnsafeInlineWritePath(args[0], true)) return true;
  }
  return false;
}

// Database clients (BOS-393): the options that hand them SQL, the ones that read SQL from a file, and other options that take a value.
const SQL_CLIENTS: Record<string, { code: string[]; file: string[]; valued: string[] }> = {
  psql: {
    code: ["-c", "--command"],
    file: ["-f", "--file"],
    valued: ["-d", "--dbname", "-h", "--host", "-p", "--port", "-U", "--username", "-v", "--set", "--variable", "-o", "--output", "-L", "--log-file", "-P", "--pset", "-F", "--field-separator", "-R", "--record-separator", "-T", "--table-attr"],
  },
  mysql: { code: ["-e", "--execute"], file: [], valued: ["-u", "--user", "-h", "--host", "-P", "--port", "-D", "--database", "-S", "--socket"] },
  sqlite3: { code: ["-cmd"], file: [], valued: ["-init", "-separator", "-newline", "-nullvalue", "-mmap", "-lookaside", "-pagecache", "-vfs", "-maxsize", "-escape"] },
};
SQL_CLIENTS.mariadb = SQL_CLIENTS.mysql!;
SQL_CLIENTS.sqlite = SQL_CLIENTS.sqlite3!;
// SQL that deletes data (drop, truncate, delete; also `on delete cascade`, which asks needlessly but rarely), and the
// client commands that run a shell or a program: psql \! and \o |cmd and COPY … PROGRAM, \gexec (runs what a query
// returns), mysql system, sqlite .shell/.system/.load and load_extension().
const SQL_DESTROYS = /\b(drop|truncate|delete|program|system|load_extension)\b|\\!|\\gexec|\\(o|out|g|gx|w|write)\s*['"]?\||\.(shell|system|load)\b|\.(output|once|import|read)\s+['"]?\|/i;

/**
 * Linear-time check for sed's `s<delim>...<delim><flags>` on each line (BOS-4567): the regex
 * `\bs([^\w\s\\]).*\3...` backtracked quadratically on repeated `s/`. Tracking the opening
 * delimiters seen on the current line checks each character once.
 */
function hasSedSubstFlag(script: string, flagTail: RegExp): boolean {
  for (const line of script.split(/[\r\n]/)) {
    const seen = new Set<string>();
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (seen.has(ch)) {
        flagTail.lastIndex = i + 1;
        if (flagTail.test(line)) return true;
      }
      if (ch === "s" && (i === 0 || !/\w/.test(line[i - 1]!)) && i + 1 < line.length) {
        const delim = line[i + 1]!;
        if (/[^\w\s\\]/.test(delim)) {
          // Check whether `delim` at i + 1 is itself a closing delimiter for an earlier `s<delim>` before adding it.
          if (seen.has(delim)) {
            flagTail.lastIndex = i + 2;
            if (flagTail.test(line)) return true;
          }
          seen.add(delim);
          i++;
        }
      }
    }
  }
  return false;
}

// Use horizontal whitespace only (`[^\S\r\n\u2028\u2029]*`) and rely on `^` with `m` for line breaks so
// repeated newlines don't backtrack quadratically (BOS-4567).
const SED_EXEC_CMD = /(^|[;{}!\d$/,])[^\S\r\n\u2028\u2029]*e(?=\s|;|}|$)/m;
const SED_EXEC_FLAGS = /[gpiImMw\d]*e[gpiImM\d]*(?:\s|;|}|$)/y;
const SED_WRITES_CMD = /(^|[;{}!\d$/,])[^\S\r\n\u2028\u2029]*[wW](?=\s|\/|$)/m;
const SED_WRITES_FLAGS = /[gpiImMe\d]*[wW]/y;

/** Stands in a sed script for a value the shell puts there when it runs. Never a character of a real script. */
const HOLE = String.fromCharCode(0xffff);
const ANSI_C: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

/** The text of bash's $'…': `sed $'s/\t/ /g'` is an everyday edit, and $'\x65 id' is sed's `e id`. Bash cuts it at a NUL. */
function ansiC(body: string): string {
  const text = body.replace(/\\(?:x([\da-fA-F]{1,2})|u([\da-fA-F]{1,4})|U([\da-fA-F]{1,8})|([0-7]{1,3})|c([\s\S])|([\s\S]))/g, (all, x, u, U, oct, ctrl, ch) => {
    if (ctrl) return String.fromCharCode(ctrl.charCodeAt(0) & 31);
    if (ch) return ANSI_C[ch] ?? (/[\\'"?]/.test(ch) ? ch : all);
    const code = oct ? parseInt(oct, 8) & 255 : parseInt(x ?? u ?? U, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : HOLE;
  });
  const nul = text.indexOf("\0");
  return nul < 0 ? text : text.slice(0, nul);
}

/** A sed script as sed gets it, with HOLE where the shell puts in a value only known when it runs. */
function sedText(w: Word): string {
  const t = w.text;
  let out = "";
  let at = 0;
  for (const [from, to] of w.holes ?? []) {
    const start = t.length - from;
    const end = t.length - to;
    if (start < at) continue; // cut off with the option it was joined to
    out += t.slice(at, start) + (t.startsWith("$'", start) ? ansiC(t.slice(start + 2, end - 1)) : HOLE);
    at = end;
  }
  return out + t.slice(at);
}

/**
 * True when a sed script reads, from start to end, as commands that can't run a program (BOS-4601). It follows GNU sed's
 * grammar instead of looking for shapes of `e`, because sed takes nearly anything around one: `eid`, `e/bin/id`, `/x/Ie id`,
 * `1s/a/id/e`, `s/a/id/ e`, `s/a/id/e#`, `sqaqidqe`. Anything it can't read is false, so a script sed itself would refuse
 * also asks. One pass: each character is read once.
 *
 * A HOLE is taken as part of an address, a pattern, a text or a file name ("${A},${B}p", "s/$x/y/"). Where only the
 * hole could name the command or the flags of `s` ("$SCRIPT", "s/a/b/$FLAGS"), the script can't be read.
 */
function sedReadsPlain(s: string): boolean {
  const n = s.length;
  let i = 0;
  // A bracket class such as [: with no :] after it; looked for once, so repeats stay linear.
  const unclosed = new Set<string>();
  // Moves past the next `delim`. In a pattern, a delimiter inside [ ] doesn't end it.
  const skipPart = (delim: string, pattern: boolean): boolean => {
    while (i < n) {
      const c = s[i++]!;
      if (c === delim) return true;
      if (c === "\n") return false;
      if (c === "\\") i++;
      else if (c === "[" && pattern) {
        if (s[i] === "^") i++;
        if (s[i] === "]") i++;
        while (i < n && s[i] !== "]") {
          if (s[i] === "\n") return false;
          const kind = s[i + 1];
          if (s[i] === "[" && (kind === ":" || kind === "." || kind === "=") && !unclosed.has(kind)) {
            const close = s.indexOf(kind + "]", i + 2);
            if (close < 0) unclosed.add(kind);
            else i = close + 1;
          }
          i++;
        }
        i++;
      }
    }
    return false;
  };
  // Characters are looked up in plain strings: a regex test per character costs several times more (BOS-4780).
  const skip = (chars: string) => {
    while (i < n && chars.includes(s[i]!)) i++;
  };
  const restOfLine = () => {
    const nl = s.indexOf("\n", i);
    i = nl < 0 ? n : nl;
  };
  const commandEnds = (): boolean => {
    skip(" \t");
    return i >= n || ";\n}#".includes(s[i]!) || (s[i] === "\r" && s[i + 1] === "\n");
  };
  // A hole seen since the last command: fine as an address, not as the command itself.
  let hole = false;
  while (i < n) {
    const c = s[i++]!;
    if (c === HOLE) hole = true;
    else if (";\n}#".includes(c)) {
      if (hole) return false;
      if (c === "#") restOfLine();
    } else if (" 0123456789{!,~+$IM".includes(c) || /\s/.test(c)) continue; // between commands, or part of an address
    else if (c === "/" || c === "\\") {
      const delim = c === "/" ? c : s[i++];
      if (!delim || !SED_DELIM.test(delim) || !skipPart(delim, true)) return false;
    } else {
      hole = false;
      if (c === "s" || c === "y") {
        const delim = s[i++];
        if (!delim || !SED_DELIM.test(delim) || !skipPart(delim, c === "s") || !skipPart(delim, false)) return false;
        if (c === "s") {
          skip("gpiImM0123456789 \t");
          if (s[i] === "w") restOfLine();
        }
        if (!commandEnds()) return false;
      } else if ("aic".includes(c)) {
        // Text up to the end of the line; a backslash carries it onto the next.
        while (i < n && s[i] !== "\n") i += s[i] === "\\" ? 2 : 1;
      } else if ("rRwW".includes(c)) restOfLine();
      else {
        if (":btTv".includes(c)) {
          skip(" \t");
          while (i < n && !/[\s;}]/.test(s[i]!)) i++; // the label
        } else if ("lLqQ".includes(c)) skip(" \t0123456789");
        else if (!"=dDFgGhHnNpPxz".includes(c)) return false; // `e`, or not a sed command
        if (!commandEnds()) return false;
      }
    }
  }
  return !hole;
}
/** Holds the place of a `sed -f FILE` script, which the judge doesn't read. */
const UNSEEN_SED_FILE: Word = { text: "", dynamic: false, lead: false, split: false, many: false, quoted: false };
// sed takes any one-byte character but a newline; a backslash is left to the owner.
const SED_DELIM = /^[\0-\t\x0b-[\]-\x7f]$/;

/**
 * The text patterns from before the reader: they stay beside it so nothing they stopped is let through. They also ask,
 * needlessly, for a lone ` e ` in replacement text.
 */
const sedExecsText = (script: string): boolean => script.includes("e") && (SED_EXEC_CMD.test(script) || hasSedSubstFlag(script, SED_EXEC_FLAGS));

/** A sed script that runs a shell command, or that can't be read as one that doesn't. */
export const sedExecs = (script: string): boolean => sedExecsText(script) || !sedReadsPlain(script);

/**
 * A sed script that can write a file: the `w` / `W` command or the `w` flag of `s` (`s/a/b/w FILE` creates FILE even
 * when the input is /dev/null). Matched on the text and on purpose wide (BOS-680): a stray `w` only means the
 * do-nothing `sed -i … /dev/null` is judged as an edit, as before.
 */
export const sedWrites = (script: string): boolean => /[wW]/.test(script) && (SED_WRITES_CMD.test(script) || hasSedSubstFlag(script, SED_WRITES_FLAGS));

/**
 * In-place edits (sed -i, perl -i), decided on purpose (BOS-393). Agents edit files in their own
 * checkout all the time, so an edit there or under /tmp runs without asking. Anything else goes to the
 * owner: an absolute path outside /tmp, ~, a variable, `..`, anything in .git (.git/config can set a hook,
 * which runs code), a wrapper (sudo sed -i), bulk input (xargs sed -i, find -exec sed -i), a cd anywhere in
 * the command, a container or another machine, or sed --follow-symlinks. Without that option sed and perl
 * replace a symlink rather than write through it, so a link in the checkout can't reach outside it.
 * Known cost: commandRisks sees only the command, not the folder the run is in, so an absolute path into
 * the agent's own checkout goes to the owner too; agents should use relative paths.
 *
 * Left out on purpose: plain redirects (`> x`, `cp /dev/null x`) also empty or overwrite a file, but they
 * are how agents write files every few minutes; catching them would flood the owner with routine writes.
 */
function safeEditPath(w: Word): boolean {
  const t = w.text;
  if (!t || t.includes("..")) return false;
  // Only a glob is accepted from the shell (src/*.ts): no expansion, brace or ? and [ ] pattern, and no
  // glob on a dot-name, which could reach .git.
  if (w.dynamic && /[$`{?[]|[<>]\(/.test(t)) return false;
  const parts = t.split("/");
  if (parts.some((p) => p.toLowerCase() === ".git" || (w.dynamic && p.startsWith(".") && p.includes("*")))) return false;
  if (t.startsWith("/tmp/")) return t.length > 5;
  return /^[^/~]/.test(t);
}

/**
 * The command words of a gcloud/az command: its global options (which may take a value) and every other option are
 * dropped, so what's left is the resource path that ends with the verb (`compute instances delete`). A word only known
 * when it runs is kept so it can be flagged (BOS-571).
 */
function gcloudWords(args: Word[]): Word[] {
  // az's short flags that take a value (gcloud has none at global level). Only these skip the next word: an unknown
  // short flag is boolean, so `gcloud compute instances -q delete i` must keep `delete` (BOS-571 review).
  const valued = new Set([
    "--project", "--account", "--configuration", "--filter", "--format", "--impersonate-service-account", "--billing-project",
    "--subscription", "--output", "--query", "--resource-group", "-g", "-s", "--location", "-l",
    "-n", "--name", "-o", "--sub",
  ]);
  const out: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const t = a.text;
    if (t === "--") continue;
    if (t.startsWith("-")) {
      if (valued.has(t)) i++; // its value is the next word
      continue;
    }
    out.push(a);
  }
  return out;
}

/**
 * Reads an interpreter's switches up to its first operand (BOS-571): `inPlace` when -i appears (a suffix may be
 * joined to it, -pi.bak), `code` when -e/-E was given (so the first operand is a file, not the script), and `end`
 * the index of that first operand. `joined` lists the other letters whose value is joined to them (-I, -M, -m),
 * so the switch cluster ends there; "0" and "l" take optional digits and more switches may follow (-0777pi).
 * `valued` lists letters whose value may be joined OR given as the next word (-r lib / -rlib), so the word after them
 * is not read as a switch cluster (BOS-571: a value like -rdate must not hide a later -i).
 */
function inPlaceSwitches(args: Word[], joined: string, valued = "", codeLetters = "eE", longValued: string[] = [], chdirLetters = "", octalOnly = false): { inPlace: boolean; code: boolean; end: number; unknownLong: boolean; chdir: boolean } {
  let inPlace = false;
  // A letter in chdirLetters inside a switch bundle changes directory (ruby -pC/, -px/; BOS-858): C always, x only
  // with text after it (-x/dir; a bare -x stays routine).
  let chdir = false;
  let code = false;
  let unknownLong = false;
  let i = 0;
  for (; i < args.length && /^-./.test(args[i]!.text); i++) {
    const t = args[i]!.text;
    if (t === "--") {
      i++;
      break;
    }
    // A long option (--encoding): its value is joined (--encoding=x) or, for the ones listed, the next word. An
    // unknown long option could take the next word as its value too, which would hide a following -i, so the read
    // stops and the caller flags it (BOS-571 security review round 3).
    if (t.startsWith("--")) {
      if (t.includes("=")) {
        if (/^--inplace=/.test(t)) inPlace = true;
        continue;
      }
      // --inplace is ruby's long form of -i.
      if (t === "--inplace") {
        inPlace = true;
        continue;
      }
      if (longValued.includes(t)) i++;
      else {
        unknownLong = true;
        break;
      }
      continue;
    }
    for (let j = 1; j < t.length; j++) {
      const c = t[j]!;
      if (c === "i") {
        inPlace = true;
        break;
      }
      if (chdirLetters.includes(c) && (c !== "x" || j + 1 < t.length)) chdir = true;
      if (codeLetters.includes(c)) {
        code = true;
        if (j + 1 === t.length) i++;
        break;
      }
      // -0 and -l take optional digits, then more switches may follow: -0pi, -lpi, -0777pi.
      if (c === "0" || c === "l") {
        // perl reads -0xHH as a hex record separator; ruby's -0 is octal only and -l takes no digits, so in ruby a
        // following x/C is its own switch (-0x/ is -0 then -x/, a change of directory; BOS-1441).
        if (octalOnly) {
          if (c === "0") for (let n = 0; n < 4 && /[0-7]/.test(t[j + 1] ?? ""); n++) j++;
        } else if (c === "0" && /[xX]/.test(t[j + 1] ?? "")) for (j++; /[0-9a-fA-F]/.test(t[j + 1] ?? ""); ) j++;
        else while (/[0-7]/.test(t[j + 1] ?? "")) j++;
        continue;
      }
      if (valued.includes(c)) {
        if (j + 1 === t.length) i++;
        break;
      }
      if (joined.includes(c)) break;
    }
  }
  return { inPlace, code, end: i, unknownLong, chdir };
}

/**
 * What in a shell command destroys data or pushes it out. A command given as an argv array
 * (["bash", "-lc", "…"]) is read as those words; a string is read the way the shell reads it.
 * A command Boss Man can't read (unbalanced quotes, nesting too deep, an error) counts as destroying.
 */
export function commandRisks(command: string | string[]): Risk[] {
  return readCommand(command, false).risks;
}

/** Command risks plus whether an inline secret-read risk also carries a push (for company push-deny rules, BOS-4875). */
export function readCommandRisks(command: string | string[]): { risks: Risk[]; hiddenPush: boolean } {
  const { risks, hiddenPush } = readCommand(command, false);
  return { risks, hiddenPush };
}

/**
 * True when a shell command puts environment values on show (BOS-4569, env-print.ts): `env`, `printenv GIT_TOKEN`, `export -p`,
 * `cat /proc/self/environ`. False for a command Boss Man can't read: that one goes to a card already.
 */
export function printsEnvironment(command: string | string[]): boolean {
  return mayShowEnvironment(typeof command === "string" ? command : command.join(" ")) && readCommand(command, true).printsEnv;
}

const PACKAGE_RUNNERS = new Set(["npx", "pnpx", "bunx", "pnpm", "yarn", "yarnpkg", "npm", "bun", "corepack"]);

/** How many characters were read again for this command: never more than MAX_REREAD_CHARS. For the test that holds it to that. */
export function charactersReread(command: string | string[]): number {
  return readCommand(command, false).rereadChars;
}

/**
 * Per-hop word work done by `readCommand` (words copied into sub-arrays, words scanned across tails, and trial
 * container/find env readings). For the BOS-4995 tests that hold package-runner chains to linear work without timing.
 */
export function commandReadWork(
  command: string | string[],
  checkEnv = false,
): { wordsCopied: number; wordsScanned: number; trialReadings: number } {
  return readCommand(command, checkEnv).work;
}

function readCommand(
  command: string | string[],
  checkEnv: boolean,
): { risks: Risk[]; printsEnv: boolean; rereadChars: number; hiddenPush: boolean; work: { wordsCopied: number; wordsScanned: number; trialReadings: number } } {
  const risks: Risk[] = [];
  let rereadChars = 0;
  let printsEnv = false;
  let hiddenPush = false;
  let unread = false;
  const work = { wordsCopied: 0, wordsScanned: 0, trialReadings: 0 };
  try {
    const whole = typeof command === "string" ? command : command.join(" ");
    const top = typeof command === "string" ? parse(command) : { cmds: [{ words: plainWords(command), stdin: [], piped: false, nested: false }], unparsed: false, loose: [] };
    unread = top.unparsed;
    // BOS-4614. Variables the command itself sets. `own`: every value is written out in the command, so showing it gives nothing
    // away. `paths`: a short value that can lead to /proc/<process>/environ, so `f=/proc/self; cat $f/environ` can be followed.
    // Only computed when checking environment prints (BOS-4995).
    const own = new Map<string, boolean>();
    const paths = new Map<string, string>();
    let pathsVersion = 0;
    const follow = (text: string) => (paths.size ? text.replace(/\$(?:\{(\w+)\}|(\w+))/g, (all, a, b) => paths.get(a ?? b) ?? all) : text);
    const followed = (w: Word): Word => (paths.size && w.dynamic ? { ...w, text: follow(w.text) } : w);
    const isAssign = (w: Word) => /^[A-Za-z_]\w*\+?=/.test(w.text);
    const collectVars = (cmds: Cmd[]) => {
      if (!checkEnv) return;
      const set = (name: string, value: string, written: boolean) => {
        own.set(name, written && own.get(name) !== false);
        const path = follow(value);
        if (path.length <= 64 && /proc|environ/.test(path) && !/[$`]/.test(path)) {
          paths.set(name, path);
          pathsVersion++;
        }
      };
      for (const c of cmds) {
        const ws = c.words;
        // `for f in a b`
        if (c.keyword && ws[1]?.text === "in") {
          for (const v of ws.slice(2)) set(ws[0]!.text, v.text, !/[$`]/.test(v.text));
          continue;
        }
        const start = /^(export|declare|typeset|readonly|local)$/.test(ws[0]?.text ?? "") ? 1 : 0;
        // `GIT_TOKEN=x program` sets it for that program only.
        if (!start && !ws.every(isAssign)) continue;
        const assigns = ws.slice(start).filter(isAssign);
        for (const w of assigns) {
          const eq = w.text.indexOf("=");
          const value = w.text.slice(eq + 1);
          set(w.text.slice(0, eq).replace("+", ""), value, !w.dynamic || /^\$\(\([^()]*\)\)$/.test(value));
        }
      }
    };
    collectVars(top.cmds);
    const inProc = checkEnv && /(?:\b(?:cd|pushd)\s+(?:-\S*\s+){0,4}|\s(?:-C|-D|--chdir)[\s=]*)\/[./]*proc\b/.test(follow(whole.replace(/['"\\]/g, "")));
    const moved = checkEnv && movesAway(whole);
    // `$(< /proc/self/environ)` and `done < /proc/self/environ` have no program to judge.
    const looseReads = (cmds: Cmd[]) => {
      if (!checkEnv) return;
      if (cmds.some((c) => c.redirs!.some((r) => r.op === "<" && isEnvironFile(followed(r.target), inProc)))) printsEnv = true;
    };
    looseReads(top.loose);
    // BOS-1454 / BOS-4027: false when the command could change $BOSSMAN_SCRATCH, $TMPDIR or $IFS, or can't be read.
    const kept = top.unparsed ? { roots: false, scratch: false } : rootsKept(whole);
    let roots = kept.roots;
    let scratch = kept.scratch;
    const rootName = new RegExp(ROOT_NAME);
    const safeRootAssign = new RegExp(`^${ROOT_NAME}=[\\u0001/][\\w./@+\\u0001-]*$`);
    // Also check parsed words (where quoted or escaped spaces stay inside one word) so
    // `TMPDIR="/tmp/a -e "` or `BOSSMAN_SCRATCH="/tmp/a --delete "` cannot sneak spaces past the quote-stripped scan.
    const checkRootAssigns = (cmds: Cmd[]) => {
      for (const c of cmds) {
        for (const w of c.words) {
          if (!rootName.test(w.text)) continue;
          const v = w.text.replace(ROOT_READ, "\u0001");
          if (rootName.test(v) && !safeRootAssign.test(v)) roots = scratch = false;
        }
      }
    };
    checkRootAssigns(top.cmds);
    // Every word of the command as one text: joined only when code can't be read on its own, as few commands need it (BOS-4917).
    let joined: string | null = null;
    const flat = (): string => (joined ??= top.cmds.flatMap((c) => [...c.words, ...c.stdin].map((w) => w.text)).join(" "));
    if (top.unparsed) risks.push({ kind: "destroys", why: "Boss Man couldn't read this command", text: whole, plain: false, unreadable: true });
    // Words judged inside containers, where every position is tried: a cap keeps nested `docker exec` cheap.
    let containerWords = 0;
    // Package-runner commands being read a second way (BOS-4568): how deep in a chain of them, whether that limit or the one
    // on characters was met, and how often a reading was left unfinished (each time leaves a card).
    let readingDepth = 0;
    let readingsCut = false;
    let unfinished = 0;
    // The tails already judged, each with the hop it was judged from: 0 when judging it again could add nothing.
    let judged = new Map<string, number>();
    // The tails the current `judge` calls went on with, and `unfinished` at that point: if it is the same at the end, the
    // tail was read in full.
    const carriedOn: Array<{ key: string; unfinished: number }> = [];
    const wordIds = new Map<Word, number>();
    const wordId = (word: Word | undefined): number => {
      if (!word) return -1;
      let id = wordIds.get(word);
      if (id === undefined) wordIds.set(word, (id = wordIds.size));
      return id;
    };
    // Lazy per-Word[] caches so repeated package-runner hops read tail lengths, `--`/`-c`, and `/proc/.../environ` in O(1)/O(log n) (BOS-4995).
    const charPrefixes = new Map<Word[], Int32Array>();
    const tailChars = ({ words, from }: Tail): number => {
      if (from >= words.length) return 0;
      let prefix = charPrefixes.get(words);
      if (!prefix) {
        prefix = new Int32Array(words.length + 1);
        for (let i = 0; i < words.length; i++) prefix[i + 1] = prefix[i]! + words[i]!.text.length + 1;
        work.wordsScanned += words.length;
        charPrefixes.set(words, prefix);
      }
      return prefix[words.length]! - prefix[from]!;
    };
    const npxScans = new Map<Word[], { lastSep: number; calls: number[] }>();
    const scanNpx = (words: Word[]): { lastSep: number; calls: number[] } => {
      let info = npxScans.get(words);
      if (!info) {
        let lastSep = -1;
        const calls: number[] = [];
        for (let i = 0; i < words.length; i++) {
          const t = words[i]!.text;
          if (!t.startsWith("-")) continue;
          if (t === "--") lastSep = i;
          else if (t === "-c" || t === "--call" || t.startsWith("--call=")) calls.push(i);
        }
        work.wordsScanned += words.length;
        info = { lastSep, calls };
        npxScans.set(words, info);
      }
      return info;
    };
    // Exact check for whether any word from `from` onwards is an environ file after variable expansion (`followed`),
    // cached per Word[] and invalidated whenever `collectVars` adds or updates a path variable (BOS-4995).
    const environScans = new Map<Word[], { pathsVersion: number; lastIdx: number }>();
    const hasEnvironWordFrom = (words: Word[], from: number): boolean => {
      let info = environScans.get(words);
      if (!info || info.pathsVersion !== pathsVersion) {
        let lastIdx = -1;
        for (let i = words.length - 1; i >= 0; i--) {
          if (isEnvironFile(followed(words[i]!), inProc)) {
            lastIdx = i;
            break;
          }
        }
        work.wordsScanned += lastIdx >= 0 ? words.length - lastIdx : words.length;
        info = { pathsVersion, lastIdx };
        environScans.set(words, info);
      }
      return info.lastIdx >= from;
    };
    const hasEnvironInput = (c: Cmd): boolean =>
      !!c.redirs?.some((r) => r.op.startsWith("<") && isEnvironFile(followed(r.target), inProc));
    const skipOptionsFrom = (words: Word[], from: number, withValue?: string[]): number => {
      const after = afterOptionsFrom(words, from, withValue);
      work.wordsScanned += Math.min(after - from + 1, Math.max(0, words.length - from));
      return after;
    };
    // Names a tail of a command, with everything else its verdict depends on, without reading its text. A tail is the end of
    // one parsed command, with or without its `--` words, so where it starts and how long it is tell two apart.
    const tailKey = (words: Word[], from: number, env: Word[], cmd: Cmd, depth: number, bulk: boolean, unpinned = false): string =>
      [wordId(words[from]), wordId(words[from + 1]), Math.max(0, words.length - from), env.map(wordId), depth, bulk, unpinned, !!cmd.elsewhere, !!cmd.pattern, !!cmd.named, cmd.guess, scriptEnv.length, roots, scratch].join("/");
    // The -c scripts of npx and npm already read, named the same way: every runner in a chain finds the same one.
    let scriptsRead = new Set<string>();
    // The same two for trial readings (tryReading), which must not make the real reading skip anything.
    const trialJudged = new Map<string, number>();
    const trialScriptsRead = new Set<string>();
    // GIT_CONFIG_* / GIT_DIR assignments from earlier commands of the script (`export X=…`, `declare -x X=…`, a bare `X=…`),
    // read with the same word parser as a prefix, so quotes are gone and a run-time value is marked dynamic (BOS-1064).
    const scriptEnv: Word[] = [];
    // Also collected from every nested script readScript parses (`bash -c "export …; git gc"`); the list is shared, so an inner script inherits the outer one.
    const collectEnv = (cmds: Cmd[]) => {
      for (const c of cmds) {
        let k = 0;
        while (k < c.words.length && /^[A-Za-z_]\w*\+?=/.test(c.words[k]!.text)) k++;
        const assigns = k === c.words.length ? c.words : /^(export|declare|typeset|readonly|local)$/.test(c.words[k]!.text) ? c.words.slice(k + 1) : [];
        for (const a of assigns) if (/^(GIT_CONFIG_\w+|GIT_DIR)\+?=/.test(a.text)) scriptEnv.push(a);
      }
    };
    collectEnv(top.cmds);

    // `open(open(open(…` or `python3 -c 'Path('Path(…`, a script in another language read as shell commands: the same
    // single-word command thousands of times over. When one left nothing behind (no risk and no env print), the same
    // command straight after it can't either, as nothing ran in between (BOS-4917, BOS-4973).
    const judgeList = (cmds: Cmd[], depth: number, nested: boolean, elsewhere?: boolean) => {
      let idle: string | null = null;
      for (const c of cmds) {
        const only = loneWordKey(c);
        if (only !== null && only === idle) continue;
        const before = risks.length;
        const envBefore = printsEnv;
        judge(nested ? { ...c, nested: true, elsewhere } : c, depth, false);
        idle = risks.length === before && printsEnv === envBefore ? only : null;
      }
    };

    const add = (kind: Risk["kind"], why: string, words: Word[], plain: boolean, unreadable = false) =>
      risks.push(unreadable ? { kind, why, text: words.map((w) => w.text).join(" "), plain, unreadable: true } : { kind, why, text: words.map((w) => w.text).join(" "), plain });
    const readScript = (script: string, depth: number, elsewhere?: boolean) => {
      if (depth > MAX_DEPTH) return add("destroys", "commands nested too deeply to read", [], false, true);
      const p = parse(script);
      if (p.unparsed) add("destroys", "Boss Man couldn't read a script it runs", plainWords([script]), false, true);
      if (p.unparsed) unread = true;
      collectVars(p.cmds);
      looseReads(p.loose);
      collectEnv(p.cmds);
      checkRootAssigns(p.cmds);
      judgeList(p.cmds, depth, true, elsewhere);
    };

    function judge(cmd: Cmd, depth: number, bulk: boolean, start = 0) {
      const from = carriedOn.length;
      judgeWords(cmd, depth, bulk, start);
      for (const tail of carriedOn.splice(from)) if (tail.unfinished === unfinished) judged.set(tail.key, 0);
    }

    // Judges `cmd` only for what it prints (BOS-4614): leaves no reason behind, and no memory of having read it.
    function tryReading(cmd: Cmd, depth: number, bulk: boolean) {
      work.trialReadings++;
      const real = { judged, scriptsRead, readingsCut, unfinished, risks: risks.length };
      judged = trialJudged;
      scriptsRead = trialScriptsRead;
      judge(cmd, depth, bulk);
      ({ judged, scriptsRead, readingsCut, unfinished } = real);
      risks.length = real.risks;
    }

    // One of the positions tried because which word is the program can't be told (docker exec, bwrap), unless a chain of
    // runners in front of it was already followed this far.
    const judgePosition = (cmd: Cmd, depth: number, bulk: boolean, start = 0) => {
      const key = tailKey(cmd.words, start, [], cmd, depth, bulk);
      if (judged.get(key) === 0) return;
      judged.set(key, 0);
      judge(cmd, depth, bulk, start);
    };

    function judgeWords(cmd: Cmd, depth: number, bulk: boolean, start = 0) {
      let w = cmd.words;
      let wFrom = start;
      let wrapped = !!cmd.wrapped;
      let named = !!cmd.named;
      // VAR=value words in front of the command: git reads its config from GIT_CONFIG_* among them (BOS-1061).
      const envPrefix: Word[] = [];
      for (let hops = 0; hops < 12; hops++) {
        let k = wFrom;
        while (k < w.length && /^[A-Za-z_]\w*\+?=/.test(w[k]!.text)) envPrefix.push(w[k++]!);
        // A keyword after a wrapper (time { rm …; }, time ! rm …) starts the command that follows it.
        while (k < w.length && !w[k]!.quoted && KEYWORDS.has(w[k]!.text)) {
          if (w[k]!.text === "function" || w[k]!.text === "coproc") named = true;
          k++;
        }
        wFrom = k;
        // `function f { rm …; }` and `coproc f { rm …; }` reach here as `f { rm …`: the body starts after the `{`.
        // Only after one of those keywords: elsewhere a second word `{` is just an argument, and
        // `truncate { -s0 x` runs truncate (BOS-116 round 15, Jane).
        if (named && w.length - wFrom > 2 && !w[wFrom + 1]!.quoted && w[wFrom + 1]!.text === "{") wFrom += 2;
        named = false;
        const first = w[wFrom];
        // `f=/proc/self/environ; cat "$f"`: the file is named here, so this is where it is seen.
        if (checkEnv && envPrefix.some((x) => isEnvironFile(x, false))) printsEnv = true;
        if (!first) return;
        const allWords = () => {
          if (!wFrom) return w;
          const sliced = w.slice(wFrom);
          work.wordsCopied += sliced.length;
          return sliced;
        };
        const isPlain = () => !cmd.nested && !wrapped && !bulk && allWords().every((x) => !x.dynamic && !x.quoted);
        const destroys = (why: string) => add("destroys", why, allWords(), isPlain());
        const unreadable = (why: string) => add("destroys", why, allWords(), isPlain(), true);
        const pushes = (why: string) => add("pushes", why, allWords(), isPlain());
        // BOS-4027: $BOSSMAN_SCRATCH/<file> as the program runs a file in the ticket's scratch folder; still judge its basename below.
        const trustedScratchProgram = scratch && !cmd.elsewhere && safeScratchPath(first.text);
        if (first.dynamic && !trustedScratchProgram) return unreadable("runs a program whose name is only known when it runs");
        const prog = first.text.split("/").pop()!;
        let argsCache: Word[] | null = null;
        const getArgs = (): Word[] => {
          if (argsCache) return argsCache;
          argsCache = w.slice(wFrom + 1);
          work.wordsCopied += argsCache.length;
          return argsCache;
        };
        // The shell runs it here itself: no wrapper (sudo, env -C, xargs), container or other machine in between.
        const bare = !wrapped && !bulk && !cmd.elsewhere && !cmd.guess;
        const system = checkEnv && isSystemProgram(first.text, bare && !cmd.nested && !moved);
        // BOS-4569. In a container every position is tried, and a word such as a service named `env` would be taken for the program.
        // For package runners, showsEnvironment only inspects operands and `<` redirects for /proc/.../environ, so a per-Word[]
        // exact scan (`hasEnvironWordFrom`, using `followed` + `inProc`) avoids copying and rescanning the tail on every hop.
        const isPackageRunner = PACKAGE_RUNNERS.has(prog);
        if (
          checkEnv &&
          !printsEnv &&
          !cmd.pattern &&
          cmd.guess !== "container" &&
          (!isPackageRunner || hasEnvironWordFrom(w, wFrom + 1) || hasEnvironInput(cmd))
        ) {
          const args = getArgs();
          // xargs runs another program but reads its own input (-a FILE, < FILE).
          const its = prog === "xargs" ? args.slice(0, args.length - afterOptions(args, WRAPPERS["xargs"]).length) : args;
          const runsAnother = prog !== "xargs" && (Object.hasOwn(WRAPPERS, prog) || WRAPPERS_WITH_VALUE.has(prog) || RUNS_ITS_WORDS.has(prog));
          const at = {
            inProc,
            runsAnother,
            // The shell's own commands (set, export) have no path.
            builtins: !cmd.guess && !first.text.includes("/"),
            bare: bare && !first.text.includes("/"),
            system,
            // The code in the command, or in a here-document when there is none.
            code: () => {
              const given = inlineCodeOperands(prog, args);
              return (given.length || prog.endsWith("awk") ? given : cmd.stdin).map((x) => x.text).join("\n");
            },
            own: (name: string) => own.get(name) === true,
          };
          const seen = paths.size ? { ...cmd, redirs: cmd.redirs?.map((r) => ({ ...r, target: followed(r.target) })) } : cmd;
          if (showsEnvironment(prog, paths.size ? its.map(followed) : its, seen, at)) printsEnv = true;
        }
        // BOS-4614. The program a container runs, found by the tool's own options. Asked only whether it prints the environment:
        // `inside`, below, judges the rest of it.
        const showsInside = (kind: Parameters<typeof containerProgram>[0], words: Word[]) => {
          if (!checkEnv || cmd.guess === "container" || printsEnv || depth >= MAX_DEPTH) return;
          const program = containerProgram(kind, words);
          if (!program.length) return;
          tryReading({ ...cmd, words: program, nested: true, elsewhere: true, guess: undefined }, depth + 1, bulk);
        };

        // What a shell or `source` reads when its script comes from the input stream: a here-doc or here-string
        // is read like any script; a pipe or < <( ) gives code made when it runs, so it goes to the owner (BOS-393).
        const readStream = () => {
          if (cmd.procIn) return destroys("runs code made when it runs (< <( ))");
          for (const body of cmd.stdin) {
            if (body.dynamic) return unreadable("runs a script only known when it runs");
            readScript(body.text, depth + 1, cmd.elsewhere);
          }
          if (!cmd.stdin.length && cmd.piped) destroys("runs commands piped into it");
        };
        // A script operand that isn't a file on disk: <( ) (bash <(curl …), source <(…)), /dev/stdin, /dev/fd/N or -,
        // or a name only known when it runs with code waiting on the input stream. True when it was judged here.
        const streamed = (script: Word): boolean => {
          if (PROC_SUB.test(script.text)) return destroys("runs code made when it runs (<( ))"), true;
          if (!STREAM_PATH.test(script.text) && !(script.dynamic && (cmd.stdin.length || cmd.piped || cmd.procIn))) return false;
          readStream();
          return true;
        };
        // An in-place edit (sed -i, perl -i): see safeEditPath for the decision.
        const editsInPlace = (files: Word[], why: string) => {
          if (wrapped || bulk || cmd.elsewhere || MOVES.test(whole) || !files.every(safeEditPath)) destroys(why);
        };
        // A command run inside a container (docker exec/run, kubectl exec), decided on purpose (BOS-393): containers
        // commonly mount host folders and volumes, so a delete in one can delete real data, and it is judged like
        // any other command. These programs have long lists of options that take a value, so which word is the
        // container or image and which starts the command can't be told; the command is judged from every
        // position instead and is flagged if any of them destroys. A word only known when it runs is passed over
        // after an option (-v "$PWD":/w) or right after the subcommand (the container), and judged elsewhere.
        const inside = (words: Word[]) => {
          containerWords += words.length;
          if (depth >= MAX_DEPTH || containerWords > 2000) return destroys("too many commands inside containers to read");
          const nextCmd: Cmd = { ...cmd, words, nested: true, elsewhere: true, guess: "container" };
          words.forEach((x, i) => {
            // After `--` no word is an option's value: `kubectl exec p -- $X` runs $X (BOS-4034).
            if (x.dynamic && (i === 0 || (words[i - 1]!.text.startsWith("-") && words[i - 1]!.text !== "--"))) return;
            judgePosition(nextCmd, depth + 1, bulk, i);
          });
        };
        // Several readings of one package-runner command (which words are option values can't be told for sure): judges all
        // but the last here and returns the last to carry on with, so the strictest reading counts (BOS-4568). `extraOnly`:
        // the reading main has always used is judged elsewhere (the -c script), so every one here is extra and none is returned.
        //
        // In a chain of runners the same tail is reached by many routes, so each is judged once: without that, 11 links in
        // front of one long quoted word read that word 2,000 times (536 s at 100,000 characters, Freddy round 5). Past 11
        // links (as far as the 12 hops above follow one) or MAX_REREAD_CHARS it asks, and still follows the first reading.
        const follow = (readings: Tail[], extraOnly = false): Tail => {
          const todo: Array<{ tail: Tail; key: string }> = [];
          for (const reading of readings) {
            const { tail, unpinned } = unwrapPackageRunnerTail(reading);
            if (tail.words !== reading.words) work.wordsCopied += tail.words.length;
            const key = tailKey(reading.words, reading.from, envPrefix, { ...cmd, named: false }, depth, bulk, unpinned);
            if ((judged.get(key) ?? Infinity) <= hops + 1 || todo.some((t) => t.key === key)) continue;
            todo.push({ tail, key });
          }
          const goOnWith = (next: { tail: Tail; key: string } | undefined): Tail => {
            if (!next) return { words: [], from: 0 };
            judged.set(next.key, hops + 1);
            carriedOn.push({ key: next.key, unfinished });
            return next.tail;
          };
          const last = extraOnly ? undefined : todo.pop();
          for (const [i, { tail, key }] of todo.entries()) {
            let envChars = 0;
            for (const x of envPrefix) envChars += x.text.length + 1;
            const chars = readingDepth >= 11 ? 0 : envChars + tailChars(tail);
            if (readingDepth >= 11 || rereadChars + chars > MAX_REREAD_CHARS) {
              if (!readingsCut) unreadable("commands nested too deeply to read");
              readingsCut = true;
              unfinished++;
              return goOnWith(extraOnly || i > 0 ? undefined : todo[0]);
            }
            rereadChars += chars;
            judged.set(key, 0);
            readingDepth++;
            if (envPrefix.length) {
              const combined = [...envPrefix, ...sliceTail(tail)];
              work.wordsCopied += combined.length;
              judge({ ...cmd, words: combined, nested: true, named: false, wrapped: true }, depth, bulk);
            } else judge({ ...cmd, words: tail.words, nested: true, named: false, wrapped: true }, depth, bulk, tail.from);
            readingDepth--;
          }
          return goOnWith(last);
        };
        // `pnpm dlx -c 'eslint src/env'` gives a shell the words after -c, joined with spaces, so a first word with a space
        // in it is a script, not the path of a program called `env` (BOS-4843). Reads those here and returns the other readings.
        // `optionsFrom`: where the runner's own options start in `w`.
        const withoutScripts = (optionsFrom: number, readings: Tail[]): Tail[] =>
          readings.filter((reading) => {
            const script = reading.words[reading.from];
            if (!script || script.dynamic || !/\s/.test(script.text)) return true;
            let shellMode = false;
            for (let i = optionsFrom; i < w.length && w[i] !== script && !shellMode; i++) {
              work.wordsScanned++;
              shellMode = RUNNER_SHELL_MODE.test(w[i]!.text);
            }
            if (!shellMode) return true;
            const key = tailKey(reading.words, reading.from, [], cmd, depth, bulk);
            if (scriptsRead.has(key)) return false;
            scriptsRead.add(key);
            const words = sliceTail(reading);
            work.wordsCopied += words.length;
            const text = words.map((x) => x.text).join(" ");
            rereadChars += text.length;
            if (rereadChars > MAX_REREAD_CHARS) destroys("commands nested too deeply to read");
            else readScript(text, depth + 1, cmd.elsewhere);
            return false;
          });
        // docker/podman compose and the standalone docker-compose/podman-compose, given the words after `compose`
        // (BOS-856): `down -v` deletes the project's named volumes (its databases), `down --rmi` its images and `rm`
        // its containers, like docker rm/rmi. exec/run are judged with `inside`, as for docker exec.
        const compose = (words: Word[], name: string) => {
          const cw = afterOptions(words, ["-f", "--file", "-p", "--project-name", "--project-directory", "--env-file", "--profile", "--ansi", "--progress", "--parallel"]);
          const verb = cw[0];
          const litVerb = verb?.dynamic ? cw.find((a) => !a.dynamic && !a.text.startsWith("-")) : verb;
          if (litVerb?.text === "rm") destroys(`removes containers (${name} rm)`);
          if (litVerb?.text === "down" && cw.slice(1).some((o) => shortHas(o.text, "v") || longOf(o.text, ["volumes", "rmi"]) || mayBeOption(o))) destroys(`deletes the project's volumes or images (${name} down)`);
          if (verb?.dynamic) return unreadable(`runs a ${name} command only known when it runs`);
          const runAt = words.findIndex((x) => x.text === "exec" || x.text === "run");
          if (runAt < 0) return;
          showsInside(words[runAt]!.text === "run" ? "run" : "exec", words.slice(runAt + 1));
          inside(words.slice(runAt + 1));
        };

        if (prog === "corepack") {
          // `corepack pnpm@9 exec …` is `pnpm exec …`; `corepack $PM …` runs whatever $PM names, so it is judged like `$PM …`.
          const next = w[wFrom + 1];
          const manager = next && COREPACK_MANAGER.exec(next.text)?.[1];
          if (next && (manager || next.dynamic)) {
            wFrom++;
            // Copied only to take a version off, so a chain of plain ones isn't (BOS-4995).
            if (manager && (next.dynamic || next.text !== manager)) {
              w = [{ ...next, text: manager, dynamic: false }, ...w.slice(wFrom + 1)];
              wFrom = 0;
              work.wordsCopied += w.length;
            }
            wrapped = true;
            continue;
          }
        }
        if (prog === "pnpm" || prog === "yarn" || prog === "yarnpkg") {
          const argsFrom = wFrom + 1;
          // What the `exec` or `dlx` at w[at] runs, one entry per reading of its options.
          const subReadings = (at: number): Tail[] =>
            withoutScripts(at + 1, w[at]!.text === "dlx" ? dlxReadingsFrom(w, at + 1, DLX_READINGS) : [{ words: w, from: skipOptionsFrom(w, at + 1) }]);
          // Any option before the word read below as the program or as `run` may have taken a word as its value, so that
          // reading may be wrong: `yarn --otp node exec env` runs env, not node, and with `--otp` listed,
          // `yarn --otp run node exec env` reads `node` (Jane, yarn 1.22.22). A missing or mistaken list entry is covered too.
          let unsure = false;
          const skipOptions = (from: number): number => {
            const after = skipOptionsFrom(w, from, PNPM_YARN_VALUED);
            if (after > from) unsure = true;
            return after;
          };
          // When unsure, the words after the first `exec`/`dlx` are judged too, as they were before BOS-4568.
          let subIdx = -1;
          for (let i = argsFrom; i < w.length; i++) {
            work.wordsScanned++;
            const t = w[i]!.text;
            if (t === "exec" || t === "dlx") {
              subIdx = i;
              break;
            }
          }
          const firstSub = (): Tail[] => (unsure && subIdx >= 0 ? subReadings(subIdx) : []);
          let restFrom = skipOptions(argsFrom);
          if ((prog === "yarn" || prog === "yarnpkg") && w[restFrom]?.text === "workspace" && w.length - restFrom >= 2) {
            restFrom = skipOptions(restFrom + 2);
          }
          const restFirst = w[restFrom];
          // yarn 1 has its own `env` script, which prints the whole environment whatever follows it; `yarn env` is short for
          // `yarn run env` (BOS-4843). It never starts the system's git or printenv, so those two need no rule here.
          if (checkEnv && prog !== "pnpm" && !cmd.pattern && cmd.guess !== "container") {
            const name = restFirst?.text === "run" ? w[skipOptions(restFrom + 1)] : restFirst;
            if (name?.text === "env" && jsonEnvPrints(cmd)) printsEnv = true;
          }
          if (restFirst?.text === "exec" || restFirst?.text === "dlx") {
            ({ words: w, from: wFrom } = follow([...(restFrom === subIdx ? [] : firstSub()), ...subReadings(restFrom)]));
            wrapped = true;
            continue;
          }
          if (restFirst?.text === "run") {
            const runFrom = skipOptions(restFrom + 1);
            const runWord = w[runFrom];
            const runProg = runWord ? stripPackageVersion(runWord).text.split("/").pop()! : "";
            if (runWord && (isNodeLikeProgram(runProg) || runProg === "rimraf")) {
              ({ words: w, from: wFrom } = follow([...firstSub(), dropRunnerSepTail({ words: w, from: runFrom })]));
              wrapped = true;
              continue;
            }
          }
          // pnpm/yarn also run a local package bin directly (`pnpm tsx -e …`, `pnpm --reporter silent tsx -e …`, `yarn workspace x tsx -e …`, BOS-4568).
          const directProg = restFirst ? stripPackageVersion(restFirst).text.split("/").pop()! : "";
          if (restFirst && (isNodeLikeProgram(directProg) || directProg === "rimraf")) {
            ({ words: w, from: wFrom } = follow([...firstSub(), dropRunnerSepTail({ words: w, from: restFrom })]));
            wrapped = true;
            continue;
          }
          if (subIdx >= 0) {
            ({ words: w, from: wFrom } = follow(subReadings(subIdx)));
            wrapped = true;
            continue;
          }
        }
        // npm's own `env` script runs the system's env with the words given to it: `npm run env -- node x.js` (BOS-4843).
        if (prog === "npm") {
          const runAt = skipOptionsFrom(w, wFrom + 1, NPM_VALUED_LONG);
          const scriptAt = /^(?:run|run-script|rum|urn)$/.test(w[runAt]?.text ?? "") ? skipOptionsFrom(w, runAt + 1, NPM_VALUED_LONG) : -1;
          if (w[scriptAt]?.text === "env") {
            const script = w.slice(scriptAt);
            const sep = script.findIndex((a) => a.text === "--");
            // Options before the `--` are npm's, and env never sees them or their values: `npm run env -w server` prints.
            // Which ones take the next word can't be told for sure, so the words are read three ways: only the options known
            // to take one do, every option does (as npm reads one it doesn't know), and none does.
            const own = sep < 0 ? script : script.slice(0, sep);
            const given = sep < 0 ? [] : script.slice(sep + 1);
            const without = (takesNext: (option: string) => boolean): Tail => {
              work.wordsCopied += script.length;
              return {
                words: [
                  ...own.filter((a, i) => !a.text.startsWith("-") && !(i > 0 && own[i - 1]!.text.startsWith("-") && takesNext(own[i - 1]!.text))),
                  ...given,
                ],
                from: 0,
              };
            };
            // With no option there, the three are the same.
            const anyOption = own.some((a) => a.text.startsWith("-"));
            ({ words: w, from: wFrom } = follow(anyOption ? [without((o) => NPM_VALUED_LONG.includes(o)), without((o) => !o.includes("=")), without(() => false)] : [without(() => false)]));
            wrapped = true;
            continue;
          }
        }
        // npm exec / npm x / npx / pnpx / bunx / bun x run a package's program, like pnpm exec.
        let npmSub = -1;
        if (prog === "npm" || prog === "bun") {
          for (let i = wFrom + 1; i < w.length; i++) {
            work.wordsScanned++;
            const t = w[i]!.text;
            if (t === "exec" || t === "x") {
              npmSub = i;
              break;
            }
          }
        }
        if (prog === "npx" || prog === "pnpx" || prog === "bunx" || npmSub >= 0) {
          const restFrom = npmSub >= 0 ? npmSub + 1 : wFrom + 1;
          const isBun = prog === "bunx" || prog === "bun";
          const lists = prog === "bunx" ? BUNX_READINGS : prog === "bun" ? BUN_X_READINGS : prog === "pnpx" ? PNPX_READINGS : NPX_READINGS;
          // npm's option parser swallows a later "--", so `npx rm -- -rf x` hands rm "-rf x".
          // Tails are copied only when there is a "--" to leave out (BOS-4917, BOS-4995).
          const scan = scanNpx(w);
          const sep = scan.lastSep >= restFrom;
          // bunx has no -c: main judges its program only.
          const call = prog === "bunx" ? -1 : firstAtOrAfter(scan.calls, restFrom);
          const dropSeps = (tail: Tail): Tail => {
            if (!sep || isBun) return tail;
            const filtered = sliceTail(tail).filter((a, i) => i === 0 || a.text !== "--");
            work.wordsCopied += Math.max(0, tail.words.length - tail.from);
            return { words: filtered, from: 0 };
          };
          // Lists that end at the same word give one tail, so it is copied once: a long command has a chain of these (BOS-4843).
          const tails: Tail[] = prog === "pnpx" ? [] : [...new Set(lists.map((valued) => skipOptionsFrom(w, restFrom, valued)))].map((from) => ({ words: w, from }));
          let readings = prog === "pnpx" ? dlxReadingsFrom(w, restFrom, lists) : tails.map(dropSeps);
          // But npx puts its own "--" before the program, and so may the caller of npm exec; a later one then reaches the
          // program: `npx git checkout -- file` drops that file's edits (BOS-4843).
          if (sep && (prog === "npx" || prog === "npm")) readings.push(...tails);
          // bunx has no -c, but its words are read like pnpm's, so that a script isn't taken for a program's path.
          if (prog === "bunx") readings = withoutScripts(restFrom, readings);
          if (call >= 0) {
            const a = w[call]!;
            const script = a.text.includes("=") ? { ...a, text: a.text.slice(a.text.indexOf("=") + 1) } : w[call + 1];
            if (script?.dynamic) unreadable("runs a script only known when it runs");
            const key = [wordId(a), depth, !!cmd.elsewhere, scriptEnv.length, roots, scratch].join("/");
            if (script && !scriptsRead.has(key)) readScript(script.text, depth + 1, cmd.elsewhere);
            scriptsRead.add(key);
            // A -c after the program is the program's own (`npx tsx -e '…' -c true` runs tsx), so the program is judged too.
            // With -c in front there is no program: a word of the script would be taken for one (`npx -c 'eslint src/env'`).
            const before = new Set(w.slice(restFrom, call));
            // pnpx is `pnpm dlx`, whose -c only means "in a shell": `pnpx -c bash -c env` runs bash with its own words.
            if (prog === "pnpx" && script && !/\s/.test(script.text)) before.add(script);
            readings = readings.filter(({ words, from }) => words[from] && before.has(words[from]!));
          }
          ({ words: w, from: wFrom } = follow(readings, call >= 0));
          wrapped = true;
          continue;
        }

        const args = getArgs();
        if (prog === "entr" && args.some((a) => /^-[a-zA-Z]*s/.test(a.text))) {
          // entr -s 'cmd' hands its one argument to a shell.
          const script = afterOptions(args)[0];
          if (script?.dynamic) unreadable("runs a script only known when it runs");
          return script ? readScript(script.text, depth + 1, cmd.elsewhere) : undefined;
        }
        if (prog === "bwrap") {
          // bwrap runs the program after its options in a new namespace over the files it was given, so a relative
          // path isn't the agent's checkout. Its options take one or two values (--setenv VAR VAL), so which word is
          // the program can't be told: judge every position as elsewhere, like docker exec (BOS-571).
          const rest = afterOptions(args);
          containerWords += rest.length;
          if (depth >= MAX_DEPTH || containerWords > 2000) return destroys("too many commands inside containers to read");
          const nextCmd: Cmd = { ...cmd, words: rest, nested: true, elsewhere: true, guess: cmd.guess ?? "sandbox" };
          rest.forEach((x, i) => {
            // After `--` no word is an option's value: `bwrap --ro-bind / / -- $X` runs $X (BOS-4034).
            if (x.text.startsWith("-") || (x.dynamic && i > 0 && rest[i - 1]!.text.startsWith("-") && rest[i - 1]!.text !== "--")) return;
            judgePosition(nextCmd, depth + 1, bulk, i);
          });
          return;
        }
        if (WRAPPERS_WITH_VALUE.has(prog)) {
          if (args.some((a) => a.text === "-p" || a.text === "--pid")) return; // changes a running process, runs nothing
          w = afterOptions(args).slice(1);
          wFrom = 0;
          wrapped = true;
          continue;
        }
        if (WRAPPERS[prog]) {
          if (prog === "xargs" || prog === "parallel") bulk = true;
          w = afterOptions(args, WRAPPERS[prog]);
          const inputs = w.findIndex((x) => x.text === ":::");
          if (prog === "parallel" && inputs >= 0) w = w.slice(0, inputs);
          wFrom = 0;
          wrapped = true;
          continue;
        }
        if (prog === "command") {
          if (args.some((a) => /^-[a-zA-Z]*[vV]/.test(a.text))) return; // looks a program up, doesn't run it
          w = afterOptions(args);
          wFrom = 0;
          wrapped = true;
          continue;
        }
        if (prog === "env") {
          const split = args.findIndex((a) => a.text === "-S" || a.text === "--split-string" || a.text.startsWith("--split-string="));
          if (split >= 0) {
            const a = args[split]!;
            const text = a.text.includes("=") ? a.text.slice(a.text.indexOf("=") + 1) : args[split + 1]?.text ?? "";
            // Read as `env <text>`: what -S holds can be assignments or options only, and then env prints (BOS-4569).
            return readScript(["env", text, ...args.slice(split + 2).map((x) => x.text)].join(" "), depth + 1, cmd.elsewhere);
          }
          w = afterOptions(args, ["-u", "--unset", "-C", "--chdir"]);
          const own = args.slice(0, args.length - w.length);
          // -Sprintenv, -vSprintenv: the text joined to the option.
          const joined = own.findIndex((a) => /^-[iv0]*S./.test(a.text));
          if (joined >= 0) return readScript(["env", own[joined]!.text.replace(/^-[iv0]*S/, ""), ...args.slice(joined + 1).map((x) => x.text)].join(" "), depth + 1, cmd.elsewhere);
          if (checkEnv && !cmd.pattern && cmd.guess !== "container" && system && w.every((x) => /^[A-Za-z_]\w*\+?=/.test(x.text)) && envPrints(own, cmd)) printsEnv = true;
          wFrom = 0;
          wrapped = true;
          continue;
        }
        if (prog === "timeout") {
          w = afterOptions(args, ["-s", "--signal", "-k", "--kill-after"]).slice(1);
          wFrom = 0;
          wrapped = true;
          continue;
        }
        if (prog === "watch") {
          const rest = afterOptions(args, ["-n", "--interval", "-d", "--differences"]);
          return readScript(rest.map((x) => x.text).join(" "), depth + 1, cmd.elsewhere);
        }
        if (prog === "chroot") {
          w = afterOptions(args, ["--userspec", "--groups"]).slice(1);
          wFrom = 0;
          wrapped = true;
          continue;
        }
        const scriptOption = SCRIPT_OPTION[prog];
        if (scriptOption) {
          const at = args.findIndex((a) => /^(-[a-zA-Z]*c|--command|--call)$/.test(a.text) || /^--(command|call)=/.test(a.text));
          if (at >= 0) {
            const a = args[at]!;
            const script = a.text.includes("=") ? { ...a, text: a.text.slice(a.text.indexOf("=") + 1) } : args[at + 1];
            if (script?.dynamic) unreadable("runs a script only known when it runs");
            return script ? readScript(script.text, depth + 1, cmd.elsewhere) : undefined;
          }
          if (args.some(mayBeOption)) return unreadable("may be given a script by an option only known when it runs");
          w = scriptOption(args);
          wFrom = 0;
          wrapped = true;
          continue;
        }
        if (prog === "trap") {
          if (args[0]?.dynamic) unreadable("runs a script only known when it runs");
          return args[0] && !args[0].text.startsWith("-") ? readScript(args[0].text, depth + 1, cmd.elsewhere) : undefined;
        }
        if (prog === "ssh") {
          const remote = afterOptions(args, SSH_VALUED).slice(1);
          if (remote.some((a) => a.dynamic)) unreadable("runs a remote command only known when it runs");
          return remote.length ? readScript(remote.map((a) => a.text).join(" "), depth + 1, true) : undefined;
        }
        if (prog === "rimraf") return destroys("deletes folders (rimraf)");
        if (prog === "rsync") {
          if (args.some((a) => /^--(del|delete[\w-]*|remove-source-files)(=|$)/.test(a.text))) return destroys("deletes files (rsync --delete)");
          // rsync reads options after its paths too, so any word can be the --delete.
          if (args.some(mayBeOption)) return unreadable("rsync with an option only known when it runs");
          return;
        }
        if (prog === "tar") {
          if (args.some((a) => longOf(a.text, ["remove-files", "recursive-unlink"]))) return destroys("deletes the files it archives (tar --remove-files)");
          // BOS-571: --delete removes entries inside the archive; the options below run a command while it archives. Both
          // are matched by name (any unambiguous start, --delet) and after --, and by a word only known when it runs.
          const rm = (t: string) => t === "--" ? false : longOf(t, ["delete"]);
          // -I/-F and --rsh-command run a program (local for -I/-F, remote for --rsh-command), and GNU tar reads options
          // after the file name too, so a dashed one counts in any position (BOS-571 review); the bundled tar cIf is only
          // the first word, so an archive name like Installer.tgz stays allowed.
          const run = (t: string) => t === "--" ? false : longOf(t, ["to-command", "use-compress-program", "info-script", "new-volume-script", "rsh-command"]);
          const dashed = (t: string) => /^-[a-zA-Z]*[IF]/.test(t);
          // --checkpoint-action=exec=CMD runs CMD; only exec does, so other actions are left alone. The option name may
          // be abbreviated (--checkpoint-act=exec), and GNU tar accepts the value as the next word too
          // (--checkpoint-action exec=CMD), so check both forms (BOS-571 review).
          const execAction = (t: string) => {
            if (!t.startsWith("--") || !t.includes("=")) return false;
            if (!longOf(t, ["checkpoint-action"])) return false;
            const value = t.slice(t.indexOf("=") + 1);
            return /^exec(=|$)/.test(value);
          };
          const execActionNext = (i: number) => {
            const t = args[i]!.text;
            if (!longOf(t, ["checkpoint-action"])) return false;
            if (t.includes("=")) return false;
            return /^exec(=|$)/.test(args[i + 1]?.text ?? "");
          };
          // -I PROGRAM runs it (tar -I gzip, and the bundled tar cIf PROGRAM). Only the first word can be that bundle;
          // a later archive name like Installer.tgz is not an option (BOS-571 review). A dashed word in any position is
          // an option, so it is checked everywhere.
          const bundled = (t: string) => t === "--" ? false : /^[a-zA-Z]*[IF]/.test(t);
          if (args.some((a, i) => rm(a.text) || execAction(a.text) || execActionNext(i))) return destroys("deletes files or runs a command while it archives (tar --delete)");
          // A word only known when it runs could be that option, unless it is the value of -f or -C (tar czf "$OUT" dir).
          const valued = (i: number) => i > 0 && (/^(-[a-zA-Z]*[fC]|--file|--directory)$/.test(args[i - 1]!.text) || (i === 1 && /^[a-zA-Z]*f$/.test(args[0]!.text)));
          // BOS-4027: an unquoted $BOSSMAN_SCRATCH/<dir> as the value of -C/--directory expands to one absolute path
          // with no spaces (the runner sets BOSSMAN_SCRATCH, and `scratch` guarantees it wasn't changed or IFS-split).
          const firstDashDash = args.findIndex((x) => x.text === "--");
          const scratchDirArg = (a: Word, i: number): boolean => {
            if (!scratch || cmd.elsewhere || a.many || (firstDashDash >= 0 && firstDashDash < i)) return false;
            const prev = i > 0 ? args[i - 1]!.text : "";
            const afterC = (/^-[xctruvzjJpkmhoOwalPSUW]*C$/.test(prev) || prev === "--directory") && !valued(i - 1);
            if (afterC && safeScratchPath(a.text, true)) return true;
            if (a.text.startsWith("--directory=") && safeScratchPath(a.text.slice(12), true)) return true;
            const joinedC = /^-[xctruvzjJpkmhoOwalPSUW]*C(.+)$/.exec(a.text);
            return !!joinedC && safeScratchPath(joinedC[1]!, true);
          };
          if ((args[0] && bundled(args[0].text)) || args.some((a) => run(a.text) || dashed(a.text))) return destroys("runs a command while it archives (tar --to-command)");
          if (args.some((a, i) => mayBeOption(a) && !(valued(i) && !a.split && !a.many) && !scratchDirArg(a, i))) return unreadable("tar with an option only known when it runs");
          return;
        }
        if (prog === "zip") {
          if (args.some((a) => /^-[a-zA-Z]*m/.test(a.text) || longOf(a.text, ["move"]))) return destroys("deletes the files it archives (zip -m)");
          // zip reads options after its paths too, like rsync.
          if (args.some(mayBeOption)) return unreadable("zip with an option only known when it runs");
          return;
        }

        if (prog === "rm") {
          if (bulk) return destroys("deletes every file fed to it (xargs, find -exec)");
          let hasUnknownOpt = false;
          for (const a of args) {
            const t = a.text;
            if (t === "--") break;
            if (mayBeOption(a)) { hasUnknownOpt = true; continue; }
            // GNU rm accepts any unambiguous start of a long option: --rec is --recursive.
            if (t.startsWith("--") ? longOf(t, ["recursive", "force", "no-preserve-root"]) : /^-[a-zA-Z]*[rRf]/.test(t)) return destroys("deletes folders or forces deletes (rm -r/-f)");
          }
          if (hasUnknownOpt) return unreadable("rm with an option only known when it runs");
          return;
        }
        if (DELETES.has(prog)) return bulk ? destroys("deletes every file fed to it (xargs, find -exec)") : undefined;
        if (WIPES.has(prog) || /^mkfs(\.|$)/.test(prog)) return destroys(`wipes or overwrites data (${prog})`);
        if (prog === "find") {
          // `find /proc/self -name environ -exec cat {} +`, and the same through xargs: `{}` is the file (BOS-4614).
          const environ = checkEnv && args[0] && findsEnviron(args.map(followed), inProc) ? { ...args[0], text: "/proc/self/environ" } : undefined;
          const fed = !cmd.fed && cmd.next?.words[0]?.text === "xargs" ? cmd.next : undefined;
          if (environ && fed) {
            const swap = fed.words.some((x) => x.text === "{}");
            // The xargs command itself is judged on its own turn.
            tryReading({ ...fed, fed: true, words: swap ? fed.words.map((x) => (x.text === "{}" ? environ : x)) : [...fed.words, environ] }, depth, true);
          }
          let hasUnknownOpt = false;
          for (let i = 0; i < args.length; i++) {
            const t = args[i]!.text;
            if (t === "-delete") return destroys("deletes what it finds (find -delete)");
            // x=-delete; find . $x, find "$dir" (a path can be -delete too) or find . -name * (a file named -delete).
            // A single word after -name and the like is only that test's value: find . -name "$PAT".
            const a = args[i]!;
            const value = i > 0 && FIND_VALUED.has(args[i - 1]!.text) && !a.split && !a.many;
            // BOS-4667: "$BOSSMAN_SCRATCH" or $BOSSMAN_SCRATCH/<path> expands to one absolute path with no spaces (the
            // runner sets it, and `scratch` guarantees it wasn't changed or IFS-split), so it is a path, never an option.
            const scratchPath = scratch && !cmd.elsewhere && !a.many && scratchRootOrPath(a.text);
            if (mayBeOption(a) && !value && !scratchPath) { hasUnknownOpt = true; continue; }
            if (/^-(exec|execdir|ok|okdir)$/.test(t)) {
              // From here on, not from the first word: a find can hold thousands of these.
              let end = i + 1;
              while (end < args.length && args[end]!.text !== ";" && args[end]!.text !== "+") end++;
              const run = args.slice(i + 1, end);
              judge({ ...cmd, words: environ ? run.map((x) => (x.text === "{}" ? environ : x)) : run }, depth, true);
              i = end;
            }
          }
          if (hasUnknownOpt) return unreadable("find with an option only known when it runs");
          return;
        }
        if (prog === "git") {
          const valued = ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"];
          // git -c can set a command git then runs: an alias starting with !, a pager, an editor, a hook path…
          const aliases = new Map<string, string>();
          // -c gc.pruneExpire / gc.reflogExpire* / gc.worktreePruneExpire set to anything but "never" makes a plain gc discard (BOS-954).
          let gcConfigPrunes = false;
          // The gc settings that decide what gc throws away; a subsection (gc.refs/*.reflogExpire) counts too (BOS-1061).
          const GC_KEY = "gc\\.(?:[^=]*\\.)?(?:pruneexpire|reflogexpire\\w*|worktreepruneexpire)";
          const GC_SET = new RegExp(`^${GC_KEY}(=(?!never$)|$)`, "i");
          let configError: string | undefined;
          let gitDirSet = false;
          // One `key=value` setting from -c, --config-env or the GIT_CONFIG_* variables.
          const applySet = (set: string, dynamic: boolean) => {
            if (GC_SET.test(set) || (dynamic && /[$`]/.test(set.split("=")[0]!))) gcConfigPrunes = true;
            // include.path / includeIf.<cond>.path load another file's settings, which may carry the gc expire times (BOS-1064).
            if (/^include(if\..*)?\.path(=|$)/i.test(set)) gcConfigPrunes = true;
            const alias = /^alias\.([^=]*)=(.*)$/is.exec(set);
            const m = /^[^=]*\.(fsmonitor|sshcommand|pager|editor|hookspath|cmd|command|program|helper|textconv|clean|smudge|process)=(.*)$/i.exec(set);
            if ((alias || m) && dynamic) configError = "sets a git command only known when it runs";
            else if (alias) aliases.set(alias[1]!.toLowerCase(), alias[2]!);
            else if (m) readScript(m[2]!, depth + 1, cmd.elsewhere);
          };
          for (let i = 0; i < args.length && /^-/.test(args[i]!.text); i++) {
            const t = args[i]!.text;
            if (t === "-c") {
              const setWord = args[++i];
              applySet(setWord?.text ?? "", !!setWord?.dynamic);
            } else if (t === "--config-env" || t.startsWith("--config-env=")) {
              // --config-env=NAME=ENVVAR takes the value from the environment: any value, so it may be "now".
              const word = t === "--config-env" ? args[++i] : undefined;
              const spec = t === "--config-env" ? word?.text ?? "" : t.slice("--config-env=".length);
              const eq = spec.lastIndexOf("=");
              applySet(`${eq < 0 ? spec : spec.slice(0, eq)}=${eq < 0 ? "" : spec.slice(eq + 1)}`, true);
            } else if (t.startsWith("--git-dir=")) gitDirSet = true;
            else if (valued.includes(t)) {
              if (t === "--git-dir") gitDirSet = true;
              i++;
            }
          }
          // GIT_CONFIG_COUNT / KEY_n / VALUE_n and GIT_CONFIG_PARAMETERS set the same things as -c (BOS-1061).
          const envKeys = new Map<string, Word>();
          const envValues = new Map<string, Word>();
          // Settings read from a file or another repo: the file can't be seen, so gc may be told to discard (BOS-1064).
          let configFromElsewhere = false;
          // Earlier lines first, so a prefix on this command wins for KEY_n/VALUE_n; PARAMETERS from both are applied.
          for (const e of [...scriptEnv, ...envPrefix]) {
            const [, name, text] = /^([A-Za-z_]\w*)\+?=(.*)$/s.exec(e.text) ?? [];
            if (name === "GIT_CONFIG_GLOBAL" || name === "GIT_CONFIG_SYSTEM") {
              if (e.dynamic || text !== "/dev/null") configFromElsewhere = true;
              continue;
            }
            if (name === "GIT_DIR") {
              gitDirSet = true;
              continue;
            }
            const idx = /^GIT_CONFIG_(KEY|VALUE)_(\d+)$/.exec(name ?? "");
            if (idx) (idx[1] === "KEY" ? envKeys : envValues).set(idx[2]!, { ...e, text: text! });
            else if (name === "GIT_CONFIG_PARAMETERS") {
              for (const p of text!.matchAll(/'([^']*)'(?:='([^']*)')?/g)) applySet(p[2] === undefined ? p[1]! : `${p[1]}=${p[2]}`, e.dynamic);
              if (e.dynamic) applySet("$=", true);
            }
          }
          for (const [n, key] of envKeys) {
            const value = envValues.get(n);
            applySet(`${key.text}=${value?.text ?? ""}`, key.dynamic || !!value?.dynamic);
          }
          if (configError) unreadable(configError);
          let rest = afterOptions(args, valued);
          if (rest[0]?.dynamic) {
            unreadable("runs a git command only known when it runs");
            const litAt = rest.findIndex((a) => !a.dynamic && !a.text.startsWith("-"));
            if (litAt < 0) return;
            rest = rest.slice(litAt);
          }
          const sub = rest[0]?.text;
          // An alias set with -c is read with the words given after it: `!rm` + ` -rf x` runs `rm -rf x`; `push` + ` -f` is git push -f.
          // The -c is dropped, so the alias isn't expanded twice. (Aliases already in the repo's config can't be seen.)
          const aliased = sub === undefined ? undefined : aliases.get(sub.toLowerCase());
          if (aliased !== undefined) {
            const extra = rest.slice(1).map((a) => a.text);
            if (aliased.startsWith("!")) return readScript([aliased.slice(1), ...extra].join(" "), depth + 1, cmd.elsewhere);
            w = [first, ...parse(aliased).cmds.flatMap((c) => c.words), ...rest.slice(1)];
            wFrom = 0;
            wrapped = true;
            continue;
          }
          for (const value of aliases.values()) if (value.startsWith("!")) readScript(value.slice(1), depth + 1, cmd.elsewhere);
          const opts = rest.slice(1).map((a) => a.text);
          // Also a refspec: git push origin "$b" with b=+main force-pushes.
          const unknownOpt = rest.slice(1).some(mayBeOption);
          // BOS-393: the options before a `--`, the paths after it, and a -f/--force among the options.
          const dashes = opts.indexOf("--");
          const before = dashes < 0 ? opts : opts.slice(0, dashes);
          const paths = dashes < 0 ? [] : opts.slice(dashes + 1);
          const force = before.some((o) => /^-[a-zA-Z]*f/.test(o) || longOf(o, ["force"]));
          // A gc setting that discards, carried by any git command: gc, `maintenance run --task=gc`, or the auto gc that
          // commit, fetch, merge and the like start (BOS-1061).
          if (gcConfigPrunes && sub !== "config") return destroys("discards unreachable commits for good (a gc expire setting other than never)");
          // Settings from a file (GIT_CONFIG_GLOBAL/SYSTEM) or another repo's config (GIT_DIR, --git-dir) can't be read here:
          // any git command may start an auto gc, and gc/maintenance/prune/reflog/repack are the ones that discard (BOS-1064).
          if (sub !== "config" && (configFromElsewhere || (gitDirSet && (sub === undefined || /^(gc|maintenance|prune|reflog|repack)$/.test(sub))))) {
            return destroys("may discard unreachable commits for good (git settings read from a file or another repository)");
          }
          if (sub === "config") {
            // Writing the setting to the repo's config makes a later plain `git gc` discard (BOS-1061). Read, unset and list stay allowed.
            const OPTS_WITH_VALUE = ["-f", "--file", "--blob", "-t", "--type", "--default", "--comment", "--includes"];
            const operands: Word[] = [];
            const given = rest.slice(1);
            for (let i = 0; i < given.length; i++) {
              if (given[i]!.text === "--") continue;
              if (/^-./.test(given[i]!.text)) i += OPTS_WITH_VALUE.includes(given[i]!.text) ? 1 : 0;
              else operands.push(given[i]!);
            }
            const reads = before.some((o) => /^--(get|get-all|get-regexp|get-urlmatch|unset|unset-all|list|edit|remove-section|rename-section)$/.test(o) || /^-[a-z]*l$/.test(o));
            const op = operands[0]?.text;
            const [key, value] = op === "set" ? operands.slice(1) : operands;
            if (!reads && !["get", "unset", "list", "edit"].includes(op ?? "") && key && value) {
              const keyMatches = new RegExp(`^${GC_KEY}$`, "i").test(key.text) || (key.dynamic && /[$`]/.test(key.text));
              if (keyMatches && (value.text !== "never" || value.dynamic)) destroys("sets a gc expire time that discards unreachable commits for good (git config gc.pruneExpire)");
              // include.path pulls in a file that may carry them (BOS-1064).
              else if (/^include(if\..*)?\.path$/i.test(key.text)) destroys("loads another file's settings, which may set a gc expire time (git config include.path)");
            }
            return;
          }
          if (sub === "push") {
            pushes("pushes to a remote (git push)");
            if (unknownOpt || opts.some((o) => /^-[a-zA-Z]*[fd]|^[+:]/.test(o) || longOf(o, ["force", "force-with-lease", "force-if-includes", "mirror", "delete", "prune"]))) destroys("overwrites or deletes on the remote (git push --force/--delete)");
          } else if (sub === "clean" && (unknownOpt || opts.some((o) => /^-[a-zA-Z]*f/.test(o) || longOf(o, ["force"])))) destroys("deletes untracked files (git clean -f)");
          else if (sub === "rm" && (unknownOpt || force)) destroys("deletes files and their unsaved changes (git rm -f)");
          else if (sub === "reset" && (unknownOpt || before.some((o) => longOf(o, ["hard"])))) destroys("throws away uncommitted changes (git reset --hard)");
          else if (sub === "checkout") {
            // `git checkout NAME` can't be told from a branch switch, so it is allowed; paths after `--`, `.`,
            // a second operand (git checkout HEAD~1 src/x.ts) or -f overwrite uncommitted changes.
            const operands = before.filter((o, i) => !o.startsWith("-") && !(i > 0 && ["-b", "-B", "--orphan"].includes(before[i - 1]!)));
            if (unknownOpt || force || paths.length || operands.length > 1 || operands.some((o) => /^(\.\/?|:\/.*)$/.test(o)) || before.some((o) => longOf(o, ["pathspec-from-file"])))
              destroys("overwrites uncommitted changes (git checkout -- paths)");
          } else if (sub === "switch") {
            // -C/--force-create resets an existing branch to the start point, unlike -c (BOS-571).
            if (unknownOpt || force || before.some((o) => shortHas(o, "C") || longOf(o, ["discard-changes", "force-create"])))
              destroys("throws away uncommitted changes or overwrites an existing branch (git switch -C/--discard-changes)");
          } else if (sub === "restore") {
            // Only restoring the index (--staged without --worktree) keeps the files as they are.
            const staged = before.some((o) => shortHas(o, "S") || longOf(o, ["staged"]));
            const worktree = before.some((o) => shortHas(o, "W") || longOf(o, ["worktree"]));
            if (unknownOpt || !staged || worktree) destroys("overwrites uncommitted changes (git restore)");
          } else if (sub === "stash") {
            const op = afterOptions(rest.slice(1))[0];
            if (op?.dynamic || op?.text === "drop" || op?.text === "clear") destroys("throws away saved changes (git stash drop/clear)");
          } else if (sub === "branch") {
            const del = before.some((o) => shortHas(o, "d") || longOf(o, ["delete"]));
            // -C (and its long form) overwrites an existing branch; lowercase -c only copies or creates one (BOS-571).
            const overwrite = before.some((o) => shortHas(o, "C") || longOf(o, ["force-create"]));
            if (unknownOpt || overwrite || before.some((o) => shortHas(o, "D")) || (del && force)) destroys("deletes or overwrites a branch that may not be merged (git branch -D/-C)");
          } else if (sub === "worktree") {
            // Removing a worktree deletes its files, with -f or not (BOS-571). prune only drops metadata of worktrees
            // whose directories are already gone, so it is left alone.
            const op = afterOptions(rest.slice(1))[0];
            if (op?.dynamic || op?.text === "remove") destroys("deletes a worktree's files (git worktree remove)");
          } else if (sub === "update-ref") {
            // -d deletes the ref, and with it the only pointer to the commits it held (BOS-571). --stdin reads the
            // commands from input, which can't be seen, and an all-zero new value deletes the ref (git update-ref x
            // 0000…) (BOS-571 review), so both go to the owner too.
            const words = afterOptions(rest.slice(1));
            if (unknownOpt || before.some((o) => shortHas(o, "d") || longOf(o, ["delete"]))) destroys("deletes a ref (git update-ref -d)");
            else if (args.some((a) => longOf(a.text, ["stdin"])) || words.some((a) => a.text === "--stdin" || /^0+$/.test(a.text))) destroys("deletes or rewrites a ref the checker can't read (git update-ref --stdin/zero)");
          } else if (sub === "reflog") {
            // expire (and delete) throw away the reflogs that make a lost commit recoverable (BOS-571).
            const op = afterOptions(rest.slice(1))[0];
            if (op?.dynamic || op?.text === "expire" || op?.text === "delete") destroys("expires the reflogs that make resets recoverable (git reflog expire)");
          } else if (sub === "gc") {
            // --prune=<date> reaches the unreachable objects a reset or branch -D left behind, so it can't be undone
            // whatever the date (=now, =all, =1.second.ago); only --prune=never leaves them. A bare --prune prunes the
            // default two weeks. An option only known when it runs could be that one. A plain gc, --auto and --quiet
            // leave them alone (BOS-571).
            // git takes any unambiguous start of --prune (--pru=now), and `-c gc.pruneExpire=now` does the same (BOS-954).
            const prunesNow = before.some((o) => longOf(o, ["prune"]) && !/^--[^=]*=never$/.test(o));
            if (unknownOpt || prunesNow || gcConfigPrunes) destroys("discards unreachable commits for good (git gc --prune=now)");
          } else if (sub === "prune") {
            // The standalone `git prune` discards unreachable objects just as gc --prune does (BOS-571 review).
            if (!before.some((o) => longOf(o, ["dry-run"]))) destroys("discards unreachable commits for good (git prune)");
          }
          return;
        }
        // nerdctl and finch take docker's commands: same checks, plus nerdctl's own global options with a value (BOS-4034).
        if (prog === "docker" || prog === "podman" || prog === "nerdctl" || prog === "finch") {
          const rest = afterOptions(args, prog === "nerdctl" || prog === "finch" ? NERDCTL_VALUED : DOCKER_VALUED);
          const dynAt = rest[0]?.dynamic ? rest.findIndex((x) => !x.dynamic && !x.text.startsWith("-")) : 0;
          const eff = dynAt >= 0 ? rest.slice(dynAt) : [];
          const [a, b] = [eff[0]?.text, afterOptions(eff.slice(1)).find((x) => !x.dynamic)?.text];
          const group = /^(system|volume|container|image|network|builder)$/.test(rest[0]?.text ?? "");
          if (a === "rm" || a === "rmi" || (/^(system|volume|container|image|network|builder)$/.test(a ?? "") && (b === "prune" || b === "rm"))) destroys(`removes containers, images or volumes (${prog} ${a})`);
          if (a === "push" || (a === "image" && b === "push")) pushes(`publishes an image (${prog} push)`);
          if (rest[0]?.dynamic || (group && afterOptions(rest.slice(1))[0]?.dynamic)) unreadable(`runs a ${prog} command only known when it runs`);
          if (a === "compose") return compose(eff.slice(1), `${prog} compose`);
          // docker exec/run and docker container exec/run: see `inside` above.
          const runAt = a === "exec" || a === "run" ? 0 : a === "container" ? eff.findIndex((x, i) => i > 0 && (x.text === "exec" || x.text === "run")) : -1;
          if (runAt < 0) return;
          showsInside(eff[runAt]!.text === "run" ? "run" : "exec", eff.slice(runAt + 1));
          inside(eff.slice(runAt + 1));
          return;
        }
        if (prog === "docker-compose" || prog === "podman-compose") return compose(args, prog);
        // oc is OpenShift's kubectl: the same verbs, plus `oc rsh pod cmd` (BOS-4034).
        if (prog === "kubectl" || prog === "oc") {
          const cmdWords = afterOptions(args, KUBE_VALUED);
          const at = args.findIndex((a) => a.text === "exec" || a.text === "delete" || (prog === "oc" && a.text === "rsh"));
          if (args[at]?.text === "delete") return destroys(`deletes cluster resources (${prog} delete)`);
          // BOS-571: --prune deletes what the manifests no longer list; replace --force deletes and recreates an object.
          const verb = cmdWords[0]?.dynamic ? cmdWords.find((a) => !a.dynamic && !a.text.startsWith("-"))?.text : cmdWords[0]?.text;
          if (verb === "apply" && args.some((a) => longOf(a.text, ["prune"]) || a.text.startsWith("--prune-"))) return destroys("deletes resources missing from the manifests (kubectl apply --prune)");
          if (verb === "replace" && args.some((a) => longOf(a.text, ["force"]))) return destroys("deletes and recreates a resource (kubectl replace --force)");
          if (cmdWords[0]?.dynamic) unreadable(`runs a ${prog} command only known when it runs`);
          // kubectl exec runs a command in a pod: see `inside` above. So do the other verbs that take a command after
          // `--` (debug, run, create job): the words from the first `--` on are judged the same way (BOS-4034).
          if (at >= 0) {
            showsInside("kube", args.slice(at + 1));
            inside(args.slice(at + 1));
          } else {
            const dash = args.findIndex((a) => a.text === "--");
            if (dash >= 0) showsInside("attach", args.slice(dash));
            if (dash >= 0) inside(args.slice(dash));
          }
          return;
        }
        // lxc/incus/crictl `exec`, and lxc-attach/lxc-execute (`lxc-attach -n c -- cmd`): the command runs in the
        // container, judged with `inside` like docker exec (BOS-4034).
        if (Object.hasOwn(EXEC_TOOLS, prog)) {
          if (afterOptions(args, EXEC_TOOLS[prog])[0]?.dynamic) unreadable(`runs a ${prog} command only known when it runs`);
          const at = args.findIndex((a) => a.text === "exec");
          if (at >= 0) {
            showsInside("lxc", args.slice(at + 1));
            inside(args.slice(at + 1));
          }
          return;
        }
        if (prog === "lxc-attach" || prog === "lxc-execute") {
          // `--` is optional when the command has no options of its own (`lxc-attach -n c $X`), so without it the
          // whole argument list is judged the same way (-n's value is passed over like any option's value).
          const dash = args.findIndex((a) => a.text === "--");
          showsInside("attach", dash >= 0 ? args.slice(dash) : args);
          inside(dash >= 0 ? args.slice(dash) : args);
          return;
        }
        // Other tools that sync a folder to cloud storage and delete what the source lacks (BOS-1064).
        if (prog === "rclone" || prog === "azcopy" || prog === "mc" || prog === "s3cmd") {
          const cmdWords = afterOptions(args);
          const verb = cmdWords[0];
          const v = (verb?.dynamic ? cmdWords.find((a) => !a.dynamic && !a.text.startsWith("-")) : verb)?.text ?? "";
          const delOpt = args.some((a) => /^--(delete|remove|purge)/.test(a.text) || mayBeOption(a));
          if (prog === "rclone" && /^(sync|delete|deletefile|purge|rmdirs|move|moveto|cleanup|dedupe|bisync)$/.test(v)) return destroys(`deletes in the cloud (rclone ${v})`);
          if (prog === "azcopy" && (v === "remove" || (v === "sync" && delOpt))) return destroys(`deletes in the cloud (azcopy ${v})`);
          if (prog === "mc" && (/^(rm|rb)$/.test(v) || (v === "mirror" && delOpt))) return destroys(`deletes in the cloud (mc ${v})`);
          if (prog === "s3cmd" && (/^(del|rm|rb|mv)$/.test(v) || (v === "sync" && delOpt))) return destroys(`deletes in the cloud (s3cmd ${v})`);
          if (verb?.dynamic) return unreadable(`runs a ${prog} command only known when it runs`);
          return;
        }
        if (prog === "terraform" || prog === "tofu" || prog === "terragrunt") {
          // terragrunt passes its verb to terraform/tofu, behind options and wrappers like run-all, --all and `run --`.
          if (prog === "terragrunt") {
            const names = args.filter((a) => !a.dynamic).map((a) => a.text);
            if (names.includes("destroy")) return destroys("destroys the infrastructure it manages (terragrunt destroy)");
            if (names.includes("state") && names.includes("push")) return destroys("overwrites the stored infrastructure state (terragrunt state push)");
            if (names.includes("apply") && args.some((a) => /^-{1,2}destroy(=true)?$/.test(a.text))) return destroys("destroys the infrastructure it manages (terragrunt apply -destroy)");
            if (args.some((a) => a.dynamic)) return unreadable("runs a terragrunt command only known when it runs");
            return;
          }
          // terraform destroy, and apply/plan -destroy, delete the infrastructure the state describes (BOS-571).
          const cmdWords = afterOptions(args, ["-chdir", "-var", "-var-file", "--var", "--var-file"]);
          const verb = cmdWords[0];
          const litVerbIdx = verb?.dynamic ? cmdWords.findIndex((a) => !a.dynamic && !a.text.startsWith("-")) : 0;
          const litVerb = litVerbIdx >= 0 ? cmdWords[litVerbIdx] : undefined;
          if (litVerb?.text === "destroy") return destroys("destroys the infrastructure it manages (terraform destroy)");
          if (litVerb?.text === "apply" && args.some((a) => /^-{1,2}destroy(=true)?$/.test(a.text))) return destroys("destroys the infrastructure it manages (terraform apply -destroy)");
          // BOS-856: -replace destroys and recreates a resource. An unquoted $FLAGS (or a -… word holding one) may
          // become -destroy or -replace; a quoted "$PLAN" stays one plan-file operand, so it is left alone.
          if (litVerb?.text === "apply" && args.some((a) => /^-{1,2}replace(=|$)/.test(a.text))) return destroys("destroys and recreates resources (terraform apply -replace)");
          // BOS-856: state rm makes terraform forget resources (a later apply recreates them beside the old ones), and
          // workspace delete drops a workspace's state. state push overwrites the remote state with a local file, with
          // -force even when the lineage or serial is older (BOS-1061).
          const subWords = litVerb?.text === "state" || litVerb?.text === "workspace" ? afterOptions(cmdWords.slice(litVerbIdx + 1)) : [];
          const sub = subWords[0];
          const litSub = sub?.dynamic ? subWords.find((a) => !a.dynamic && !a.text.startsWith("-")) : sub;
          if (litVerb?.text === "state" && litSub?.text === "rm") return destroys("makes terraform forget resources (terraform state rm)");
          if (litVerb?.text === "state" && litSub?.text === "push") return destroys("overwrites the stored infrastructure state (terraform state push)");
          if (litVerb?.text === "workspace" && litSub?.text === "delete") return destroys("deletes a workspace's state (terraform workspace delete)");
          if (verb?.dynamic) return unreadable("runs a terraform command only known when it runs");
          if (verb?.text === "apply" && cmdWords.slice(1).some((a) => a.dynamic && (a.split || a.text.startsWith("-")))) return unreadable("terraform apply with an option only known when it runs");
          if (sub?.dynamic) return unreadable(`runs a terraform ${verb!.text} command only known when it runs`);
          return;
        }
        if (prog === "pulumi") {
          // --color and --verbose take a value too, so the word after them isn't taken for the verb (BOS-856).
          const rest = afterOptions(args, ["-C", "--cwd", "--stack", "-s", "--color", "-v", "--verbose"]);
          const at = rest.findIndex((a) => !a.text.startsWith("-"));
          const verb = rest[at];
          const litVerbIdx = verb?.dynamic ? rest.findIndex((a) => !a.dynamic && !a.text.startsWith("-")) : at;
          const litVerb = litVerbIdx >= 0 ? rest[litVerbIdx] : undefined;
          if (litVerb?.text === "destroy" || litVerb?.text === "down" || litVerb?.text === "dn") return destroys("destroys the infrastructure it manages (pulumi destroy)");
          // BOS-856: stack rm (alias of stack remove) deletes a stack's state and history; state delete (now state
          // remove) drops resources from the state, so pulumi no longer manages them.
          const subWords = litVerb?.text === "stack" || litVerb?.text === "state" ? afterOptions(rest.slice(litVerbIdx + 1), ["-s", "--stack"]) : [];
          const sub = subWords[0];
          const litSub = sub?.dynamic ? subWords.find((a) => !a.dynamic && !a.text.startsWith("-")) : sub;
          if (litVerb?.text === "stack" && (litSub?.text === "rm" || litSub?.text === "remove")) return destroys("deletes a stack and its state (pulumi stack rm)");
          if (litVerb?.text === "state" && (litSub?.text === "delete" || litSub?.text === "remove")) return destroys("drops resources from the stack's state (pulumi state delete)");
          if (verb?.dynamic) return unreadable("runs a pulumi command only known when it runs");
          if (sub?.dynamic) return unreadable(`runs a pulumi ${verb!.text} command only known when it runs`);
          return;
        }
        if (prog === "helm") {
          // uninstall (and its aliases del, delete, un) deletes the release's resources (BOS-571).
          const rest = afterOptions(args, ["-n", "--namespace", "--kube-context", "--kubeconfig"]);
          const verb = rest.find((a) => !a.text.startsWith("-"));
          const litVerb = verb?.dynamic ? rest.find((a) => !a.dynamic && !a.text.startsWith("-")) : verb;
          if (litVerb && ["uninstall", "del", "delete", "un"].includes(litVerb.text)) return destroys("deletes a release's resources (helm uninstall)");
          if (verb?.dynamic) return unreadable("runs a helm command only known when it runs");
          return;
        }
        if (prog === "gcloud") {
          // gcloud GROUP … delete: strip the global options and look for `delete` among the command's own words (BOS-571).
          const words = gcloudWords(args);
          // A bare `delete` anywhere (even where an option was thought to take it as a value) is never a value in
          // gcloud, so flag it: a wrong entry in the value list can then only over-flag, never miss a delete.
          // `rm` is gcloud storage's delete (BOS-856).
          const del = (a: Word) => a.text === "delete" || a.text === "rm";
          if (words.some(del) || args.some((a) => !a.dynamic && del(a))) return destroys("deletes cloud resources (gcloud … delete)");
          // gcloud storage mv copies, then removes the source objects (BOS-1061).
          if (words.some((a) => a.text === "mv")) return destroys("removes the source after copying (gcloud storage mv)");
          // gcloud storage rsync --delete-unmatched-destination-objects deletes what the source lacks (BOS-856, BOS-1064).
          if (words.some((a) => a.text === "rsync") && args.some((a) => longOf(a.text, ["delete-unmatched-destination-objects"]) || mayBeOption(a))) return destroys("deletes destination objects the source lacks (gcloud storage rsync)");
          if (words.some((a) => a.dynamic)) return unreadable("runs a gcloud command only known when it runs");
          return;
        }
        if (prog === "gsutil") {
          // gsutil [-m] [-h header] [-o section:key=value] VERB (BOS-856, BOS-1061): rm and its aliases delete objects and
          // buckets; rsync -d deletes what the source lacks; mv removes the source after copying.
          // rb is left alone: gsutil only removes an empty bucket.
          const cmdWords = afterOptions(args, ["-h", "-o", "-u", "-i"]);
          const verb = cmdWords[0];
          const litVerb = verb?.dynamic ? cmdWords.find((a) => !a.dynamic && !a.text.startsWith("-")) : verb;
          if (litVerb && ["rm", "del", "delete", "remove"].includes(litVerb.text)) return destroys("deletes in the cloud (gsutil rm)");
          if (litVerb?.text === "mv") return destroys("removes the source after copying (gsutil mv)");
          // gsutil rsync -d deletes destination objects the source doesn't have (BOS-856, BOS-1064); -d may sit in a cluster (-dr, -mdr).
          if (litVerb?.text === "rsync" && args.some((a) => mayBeOption(a) || /^-[a-zA-Z]*d/.test(a.text))) return destroys("deletes destination objects the source lacks (gsutil rsync -d)");
          if (verb?.dynamic) return unreadable("runs a gsutil command only known when it runs");
          return;
        }
        if (prog === "az") {
          // az GROUP … delete: same shape as gcloud (BOS-571). BOS-856 adds the other delete-* verbs (delete-batch),
          // purge (a soft-deleted key vault or secret, gone for good) and az storage remove.
          const words = gcloudWords(args);
          const lit = words.filter((a) => !a.dynamic);
          // Any delete-* among the command's words, but only exact verbs anywhere else, so a value such as
          // `-n delete-me` after an option this list doesn't know doesn't raise a card.
          if (words.some((a) => /^(delete(-|$)|purge$)/.test(a.text)) || args.some((a) => !a.dynamic && /^(delete|delete-batch|purge)$/.test(a.text))) return destroys("deletes cloud resources (az … delete)");
          if (lit[0]?.text === "storage" && lit[1]?.text === "remove") return destroys("deletes in the cloud (az storage remove)");
          // az storage blob sync deletes destination blobs the source lacks unless --delete-destination is false
          // (its default is true), so every value given must be a plain false.
          if (lit[0]?.text === "storage" && lit[1]?.text === "blob" && lit[2]?.text === "sync") {
            const values = args.flatMap((a, i) =>
              a.text === "--delete-destination" ? [args[i + 1]] : a.text.startsWith("--delete-destination=") ? [{ ...a, text: a.text.slice(21) }] : [],
            );
            if (!values.length || values.some((v) => !v || v.dynamic || !/^false$/i.test(v.text))) return destroys("deletes in the cloud (az storage blob sync)");
          }
          // --mode Complete makes a deployment delete every resource in the group that the template doesn't list (BOS-1061).
          // az (Python argparse) takes any unambiguous start of the option, and the value from the next word or after =.
          for (let i = 0; i < args.length; i++) {
            const t = args[i]!.text;
            if (!t.startsWith("--") || !longOf(t, ["mode"])) continue;
            const value = t.includes("=") ? { text: t.slice(t.indexOf("=") + 1), dynamic: args[i]!.dynamic } : args[i + 1];
            if (value && (value.dynamic || /^complete$/i.test(value.text))) return destroys("deletes resources the template doesn't list (az deployment … --mode Complete)");
          }
          if (words.some((a) => a.dynamic)) return unreadable("runs an az command only known when it runs");
          return;
        }
        if (prog === "aws") {
          const cmdWords = afterOptions(args, AWS_VALUED);
          const service = cmdWords[0];
          const litIdx = service?.dynamic ? cmdWords.findIndex((a) => !a.dynamic && !a.text.startsWith("-")) : 0;
          const effWords = litIdx >= 0 ? cmdWords.slice(litIdx) : [];
          const litService = effWords[0];
          const opWords = afterOptions(effWords.slice(1), AWS_VALUED);
          const op = opWords[0];
          const litOp = op?.dynamic ? opWords.find((a) => !a.dynamic && !a.text.startsWith("-")) : op;
          const has = (o: string) => cmdWords.some((x) => x.text === o);
          // An S3 object delete can't be undone unless the bucket keeps versions, so every `s3 rm` goes to the owner.
          // s3 mv copies, then deletes the source object (BOS-1061).
          if (litService?.text === "s3" && (litOp?.text === "rm" || litOp?.text === "mv" || (litOp?.text === "rb" && has("--force")) || (litOp?.text === "sync" && has("--delete")))) return destroys(`deletes in the cloud (aws s3 ${litOp.text})`);
          if (litOp && /^(delete|terminate)-/.test(litOp.text)) return destroys(`deletes in the cloud (aws ${litService!.text} ${litOp.text})`);
          if (service?.dynamic || op?.dynamic) return unreadable("runs an aws command only known when it runs");
          if (service?.text === "s3" && /^(rb|sync)$/.test(op?.text ?? "") && cmdWords.some(mayBeOption)) return unreadable("aws s3 with an option only known when it runs");
          return;
        }
        if (prog === "gh") {
          const words = afterOptions(args, ["-R", "--repo", "--hostname"]);
          const group = words[0];
          const litIdx = group?.dynamic ? words.findIndex((a) => !a.dynamic && !a.text.startsWith("-")) : 0;
          const effWords = litIdx >= 0 ? words.slice(litIdx) : [];
          const litGroup = effWords[0];
          const opWords = afterOptions(effWords.slice(1), ["-R", "--repo"]);
          const op = opWords[0];
          const litOp = op?.dynamic ? opWords.find((a) => !a.dynamic && !a.text.startsWith("-")) : op;
          // gh repo delete, gh release delete(-asset), gh gist delete, gh secret delete…
          if (litOp && /^delete(-|$)/.test(litOp.text)) return destroys(`deletes on GitHub (gh ${litGroup!.text} ${litOp.text})`);
          if (litGroup?.text === "api") {
            for (let i = 0; i < args.length; i++) {
              const t = args[i]!.text;
              const method = t === "-X" || t === "--method" ? args[i + 1] : /^-X./.test(t) ? { ...args[i]!, text: t.slice(2) } : t.startsWith("--method=") ? { ...args[i]!, text: t.slice(9) } : undefined;
              if (method && (method.dynamic || /^delete$/i.test(method.text))) return destroys("deletes on GitHub (gh api -X DELETE)");
            }
          }
          if (group?.dynamic || op?.dynamic) return unreadable("runs a gh command only known when it runs");
          return;
        }
        if (prog === "dropdb" || prog === "dropuser") return destroys(`deletes a database or role (${prog})`);
        if (prog === "mysqladmin" && args.some((a) => a.dynamic || /^drop$/i.test(a.text))) return destroys("deletes a database (mysqladmin drop)");
        const sql = SQL_CLIENTS[prog];
        if (sql) {
          const code: Word[] = [];
          const operands: Word[] = [];
          let fromFile = false;
          let fromSub = false;
          let fromStream = false;
          for (let i = 0; i < args.length; i++) {
            const a = args[i]!;
            const t = a.text;
            const eq = t.indexOf("=");
            const name = t.startsWith("--") && eq > 0 ? t.slice(0, eq) : t;
            const value = (): Word | undefined => (name !== t ? { ...a, text: t.slice(eq + 1) } : args[++i]);
            if (sql.code.includes(name)) {
              const v = value();
              if (v) code.push(v);
            } else if (sql.file.includes(name)) {
              const v = value();
              if (v && PROC_SUB.test(v.text)) fromSub = true;
              else if (v && STREAM_PATH.test(v.text)) fromStream = true;
              else fromFile = true;
            } else if (sql.valued.includes(t)) i++;
            else if (prog !== "sqlite3" && prog !== "sqlite" && /^-[a-zA-Z]/.test(t)) {
              // A short cluster holding the code option: -c"drop …", -qc "drop …". A letter that takes a value
              // (-hlocalhost, mysql's -psecret) ends the cluster: the rest is that value.
              const letter = sql.code[0]!.slice(1);
              const valuedLetters = sql.valued.filter((v) => /^-[a-zA-Z]$/.test(v)).map((v) => v[1]!).join("") + (prog === "psql" ? "" : "p");
              for (let j = 1; j < t.length; j++) {
                if (t[j] === letter) {
                  const v = j + 1 < t.length ? { ...a, text: t.slice(j + 1) } : args[++i];
                  if (v) code.push(v);
                  break;
                }
                if (valuedLetters.includes(t[j]!)) break;
              }
            } else if (!t.startsWith("-")) operands.push(a);
          }
          // sqlite3 DB SQL…: the words after the database are SQL.
          if (prog === "sqlite3" || prog === "sqlite") code.push(...operands.slice(1));
          const readsStdin = (!code.length && !fromFile) || fromStream;
          if (readsStdin) code.push(...cmd.stdin);
          // SQL piped in, made by <( ) or built from variables may come from elsewhere in the command, so read all of it.
          const unseen = fromSub || cmd.procIn || (readsStdin && !cmd.stdin.length && cmd.piped) || code.some((a) => a.dynamic);
          const text = unseen ? flat() : code.map((a) => a.text).join("\n");
          if (SQL_DESTROYS.test(text)) return destroys(`runs SQL that deletes data or runs a program (${prog})`);
          return;
        }
        if (prog === "redis-cli") {
          const op = afterOptions(args, REDIS_VALUED)[0];
          const piped = !op && !cmd.stdin.length && (cmd.piped || cmd.procIn);
          const text = piped || cmd.stdin.some((a) => a.dynamic) ? flat() : [...args, ...cmd.stdin].map((a) => a.text).join(" ");
          if (/\bflush(all|db)\b/i.test(text)) return destroys("empties a redis database (FLUSHALL/FLUSHDB)");
          if (op?.dynamic) return unreadable("runs a redis command only known when it runs");
          return;
        }
        if ((prog === "zfs" || prog === "zpool") && args.some((a) => a.text === "destroy")) return destroys(`destroys a dataset or pool (${prog} destroy)`);
        if ((prog === "zfs" || prog === "zpool") && afterOptions(args)[0]?.dynamic) return unreadable(`runs a ${prog} command only known when it runs`);
        if (/^(npm|pnpm|yarn)$/.test(prog) && args.some((a) => a.text === "publish")) return pushes(`publishes a package (${prog} publish)`);

        if (prog === "sed") {
          // GNU sed reads options anywhere before `--`. -i takes an optional suffix joined to it (-i.bak, and -ie
          // means suffix "e"); -e, -f and -l take a value, joined or as the next word.
          const scripts: Word[] = [];
          const operands: Word[] = [];
          let inPlace = false;
          let scriptGiven = false;
          let follow = false;
          let fileScript = false;
          let dashes = false;
          for (let i = 0; i < args.length; i++) {
            const a = args[i]!;
            const t = a.text;
            if (dashes || !/^-./.test(t)) {
              operands.push(a);
              continue;
            }
            if (t === "--") dashes = true;
            else if (t.startsWith("--")) {
              const eq = t.indexOf("=");
              const value = (): Word | undefined => (eq > 0 ? { ...a, text: t.slice(eq + 1) } : args[++i]);
              if (longOf(t, ["in-place"])) inPlace = true;
              else if (longOf(t, ["follow-symlinks"])) follow = true;
              else if (longOf(t, ["expression"])) {
                scriptGiven = true;
                const v = value();
                if (v) scripts.push(v);
              } else if (longOf(t, ["file"])) {
                scriptGiven = true;
                fileScript = true;
                scripts.push(UNSEEN_SED_FILE);
                const v = value();
                if (v && (PROC_SUB.test(v.text) || STREAM_PATH.test(v.text))) return destroys("runs a sed script made when it runs");
              } else if (longOf(t, ["line-length"]) && eq < 0) i++;
            } else {
              for (let j = 1; j < t.length; j++) {
                const c = t[j]!;
                if (c === "i") {
                  inPlace = true;
                  break;
                }
                if (c === "e" || c === "f" || c === "l") {
                  const v = j + 1 < t.length ? { ...a, text: t.slice(j + 1) } : args[++i];
                  if (c !== "l") scriptGiven = true;
                  // The file's own lines come between the -e ones, so text left open by `-e 'a\'` ends there.
                  if (c === "f") {
                    fileScript = true;
                    scripts.push(UNSEEN_SED_FILE);
                  }
                  if (c === "e" && v) scripts.push(v);
                  if (c === "f" && v && (PROC_SUB.test(v.text) || STREAM_PATH.test(v.text))) return destroys("runs a sed script made when it runs");
                  break;
                }
              }
            }
          }
          if (!scriptGiven && operands.length) scripts.push(operands.shift()!);
          // sed reads several -e as lines of one script (`-e 'a\' -e 'some text'`), so they are read together too.
          if (scripts.some((s) => sedExecsText(s.text))) return destroys("runs a shell command from a sed script (sed e)");
          if (!sedReadsPlain(scripts.map(sedText).join("\n"))) return destroys("runs a sed script that may run a shell command (sed e)");
          // `sed -i '<script>' /dev/null` (or no file) changes nothing unless the script writes (w/W) or runs (e, checked
          // above) or comes from a file (-f), so the rest of the command is judged on its own (BOS-680).
          const nothingToEdit = !wrapped && !bulk && !fileScript && !scripts.some((s) => sedWrites(s.text)) && operands.every((o) => o.text === "/dev/null" && !o.dynamic);
          if (inPlace && !nothingToEdit) editsInPlace(follow ? [] : operands, "edits files outside the working copy and /tmp (sed -i)");
          if (inPlace && follow) destroys("edits files through symlinks (sed -i --follow-symlinks)");
          return;
        }
        if (/^perl[\d.]*$/.test(prog)) {
          // perl's switches end at the first word that isn't one; -i takes an optional suffix joined to it (-pi.bak;
          // -pie means suffix "e"), and -e/-E take the next word, -I/-M/-m/-l/-0/-x/-d/-C/-F a joined value.
          const edit = inPlaceSwitches(args, "IE0lIMmxdCF");
          // Without -e the first word left is the script file; the rest are the files edited.
          if (edit.inPlace) editsInPlace(args.slice(edit.code ? edit.end : edit.end + 1), "edits files outside the working copy and /tmp (perl -i)");
        }
        if (/^ruby[\d.]*$/.test(prog)) {
          // ruby reads a script from a file or -e code and edits its files in place with -i[SUFFIX]; its switches end
          // at the first word that isn't one (the script file, unless -e was given), as perl's do (BOS-571).
          // -r/-I/-C/-E take a value (joined or the next word; -E is an encoding, not code), so their value must not
          // be read as a switch cluster: `ruby -rdate -i …` and `ruby -Fe -i …` still see the -i. But -F/-K/-W/-T/-x
          // take their value joined only (-Fe, never `-F e`), so a word after them is the next switch: `ruby -W -i`
          // is the -i (BOS-571 security review round 2).
          // ruby also has long options (--encoding, --external-encoding, --internal-encoding) whose value is the next
          // word, and --inplace is its long form of -i; an unknown long option could hide a following -i too.
          const edit = inPlaceSwitches(args, "0lFKWTx", "rICEX", "e", ["--encoding", "--external-encoding", "--internal-encoding"], "CxX", true);
          // -C/--chdir changes the directory before the files resolve, so a relative path no longer names a file in
          // the checkout; its base is unknown, so a -i edit goes to the owner (BOS-571 review).
          // -C or -x[dir] inside a bundle (-pC/, -px/) changes directory too (BOS-858). -X[dir] is ruby's other
          // spelling of -C[dir]; it takes its value like -C (joined or the next word).
          const chdirs = edit.chdir || args.slice(0, edit.end).some((a) => a.text === "-C" || a.text === "--chdir" || /^-C./.test(a.text) || /^--chdir=/.test(a.text));
          // An unknown long option stops the read, so a -i after it can't be shown absent: send it to the owner.
          if (edit.unknownLong) destroys("edits files outside the working copy and /tmp (ruby -i after an unknown long option)");
          // Without -e the first word left is the script file; the rest are the files edited.
          else if (edit.inPlace && chdirs) destroys("edits files outside the working copy and /tmp (ruby -C with -i)");
          else if (edit.inPlace) editsInPlace(args.slice(edit.code ? edit.end : edit.end + 1), "edits files outside the working copy and /tmp (ruby -i)");
        }

        if (SHELLS.has(prog)) {
          let i = 0;
          let inline = false;
          let stdin = false;
          for (; i < args.length && /^[-+]./.test(args[i]!.text); i++) {
            const t = args[i]!.text;
            if (t === "--") {
              i++;
              break;
            }
            if (/^-[a-zA-Z]*c/.test(t)) inline = true;
            if (/^-[a-zA-Z]*s/.test(t)) stdin = true;
            if (["-o", "+o", "-O", "+O", "--rcfile", "--init-file"].includes(t)) i++;
          }
          const script = args[i];
          if (inline) {
            if (!script) return;
            if (script.dynamic) unreadable("runs a script only known when it runs");
            return readScript(script.text, depth + 1, cmd.elsewhere);
          }
          if (args.some((a) => PROC_SUB.test(a.text))) return destroys("runs code made when it runs (<( ))");
          if (cmd.procIn) return destroys("runs code made when it runs (< <( ))");
          // x=-c; bash $x 'rm -rf /x'
          if (unknownMode(args, roots)) {
            if (cmd.piped) return destroys("runs a shell whose options are only known when it runs");
            return unreadable("runs a shell whose options are only known when it runs");
          }
          if (script && streamed(script)) return;
          if (script && !stdin) return; // runs a script file (see the shortcut at the top)
          return readStream();
        }
        // `source FILE` and `. FILE` run a script in this shell (BOS-393): read it like a shell's script.
        if (prog === "source" || prog === ".") {
          const script = args[0]?.text === "--" ? args[1] : args[0];
          if (script) streamed(script);
          return; // otherwise a script file (see the shortcut at the top)
        }
        if (prog === "eval") {
          if (args.some((a) => a.dynamic)) unreadable("runs text only known when it runs (eval)");
          return readScript(args.map((a) => a.text).join(" "), depth + 1, cmd.elsewhere);
        }
        if (prog === "alias") {
          for (const a of args) if (a.text.includes("=")) readScript(a.text.slice(a.text.indexOf("=") + 1), depth + 1, cmd.elsewhere);
          return;
        }
        const inline = INLINE.find(([p]) => p.test(prog))?.[1];
        if (inline) {
          const checkInlineCode = (text: string, hasDynamic: boolean, isEvalInline: boolean, hasLoaderFlag: boolean): boolean => {
            // BOS-4329: inline pushes, branch deletes, secret/env reads, dynamic code operands and dynamic JS require/import
            // stay owner-only even when no other CODE_DELETES/CODE_HIDDEN word appears.
            // BOS-4560: each word list also reads the code with joined and escaped names spelled out.
            const spelled = spellOutInlineNames(prog, text);
            const found = (check: (code: string) => boolean) => check(text) || (spelled !== text && check(spelled));
            const hasSecret = (t: string) => CODE_SECRETS_ENV.test(t) || CODE_SECRETS_PATH.test(t) || hasHiddenInlineSecretRead(t, prog);
            const rawSecret = found(hasSecret);
            // BOS-4875: check real secret/env reads before pushes so inline code that both pushes and reads a secret file is
            // labelled as the secret read only (suggesting Deny and staying off a "pushes go to the CEO" route).
            // Still note when it also pushes so company push-deny rules deny it rather than opening an owner card.
            // BOS-5036: fixed-name reads of only BOSSMAN_SCRATCH or TMPDIR are not real secret reads, so they do not mask a push.
            if (rawSecret && found((t) => hasSecret(stripSafeScratchEnvReads(t)))) {
              destroys(`runs ${prog}${INLINE_SECRET_READ_WHY_SUFFIX}`);
              if (found((t) => CODE_PUSHES.test(t) || hasInlineGitPush(t))) hiddenPush = true;
              return true;
            }
            if (found((t) => CODE_PUSHES.test(t) || hasInlineGitPush(t))) { pushes(`runs ${prog} code that pushes or publishes`); return true; }
            if (found((t) => CODE_BRANCH_DELETE_ARGV.test(t) || hasInlineBranchDelete(t))) { destroys(`runs ${prog} code that deletes a git branch`); return true; }
            if (isJsInlineProgram(prog) && hasDynamicJsImport(text)) { destroys(`runs ${prog} code that loads a dynamic module`); return true; }
            if (found((t) => hasHiddenInlineExecution(prog, t))) { destroys(`runs ${prog} code that hides what it runs`); return true; }
            if (writesOutsideInline(prog, text)) { destroys(`runs ${prog} code that writes outside its checkout or /tmp`); return true; }
            if (found((t) => CODE_DELETES.test(t) || CODE_HIDDEN.test(t))) {
              const canBeBenignInline = !cmd.elsewhere && !hasDynamic && !hasLoaderFlag && (isEvalInline || (!cmd.piped && cmd.stdin.length > 0));
              const scriptText = isEvalInline ? decodeNameEscapes(inlineCodeText(prog, args)) : text;
              if (canBeBenignInline && isOnlyBenignInlineCode(prog, scriptText)) {
                destroys(`${UNCHECKED_INLINE_WHY_PREFIX}${prog}${UNCHECKED_INLINE_WHY_SUFFIX}`);
                return true;
              }
              destroys(`runs ${prog} code that deletes files or hides what it runs`);
              return true;
            }
            // Checked after readable deletes/pushes/secrets/hidden execution so `node -e "fs.rmSync('$D')"` keeps its owner card (BOS-5036).
            if (isEvalInline && hasDynamicInlineCode(prog, args)) { unreadable(`runs ${prog} code only known when it runs`); return true; }
            // BOS-5036: fixed-name reads of only BOSSMAN_SCRATCH or TMPDIR get the BOS-4329 inline-code refusal, never an allow.
            if (rawSecret) {
              const canBeBenignInline = !cmd.elsewhere && !hasDynamic && !hasLoaderFlag && (isEvalInline || (!cmd.piped && cmd.stdin.length > 0));
              if (canBeBenignInline) {
                destroys(`${UNCHECKED_INLINE_WHY_PREFIX}${prog}${UNCHECKED_INLINE_WHY_SUFFIX}`);
                return true;
              }
              destroys(`runs ${prog}${INLINE_SECRET_READ_WHY_SUFFIX}`);
              return true;
            }
            return false;
          };

          // Words after node's script file belong to the script: `node scripts/build.js -p "$PORT"` prints no code (BOS-4843).
          // An option the parser doesn't know may take the next word, so then every word is read, as is `node inspect …`.
          const nodeArgs = prog === "node" || prog === "nodejs" ? parseTsRuntimeArgs(prog, args, roots) : null;
          const nodeScript = nodeArgs && !nodeArgs.unknownFlag ? nodeArgs.scriptIndex : -1;
          const own = nodeScript >= 0 && !/^(?:inspect|debug)$/.test(args[nodeScript]!.text) ? args.slice(0, nodeScript) : args;
          const opts = own.filter((a) => a.text.startsWith("-") || prog === "deno");
          const tsParsed = isTsRuntimeProgram(prog) ? parseTsRuntimeArgs(prog, args, roots) : null;
          if (tsParsed && !tsParsed.unknownFlag) {
            if (tsParsed.hasPreload && !tsParsed.hasEval && tsParsed.preloadValues.length > 0) {
              const preloadDynamic = tsParsed.preloadValues.some((a) => a.dynamic);
              const preloadText = decodeNameEscapes(preloadDynamic ? flat() : tsParsed.preloadValues.map((a) => a.text).join(" "));
              if (checkInlineCode(preloadText, preloadDynamic, false, true)) return;
            }
            if (tsParsed.hasEval) {
              const hasDynamic = args.some((a) => a.dynamic);
              const text = decodeNameEscapes(hasDynamic ? flat() : args.map((a) => a.text).join(" "));
              const loaderFlag = NON_INLINE_LOADER.find(([p]) => p.test(prog))?.[1];
              const hasLoaderFlag = tsParsed.hasPreload || (!!loaderFlag && opts.some((a) => loaderFlag.test(a.text)));
              checkInlineCode(text, hasDynamic, true, hasLoaderFlag);
              return;
            }
            if (args.some((a) => PROC_SUB.test(a.text))) return destroys(`runs ${prog} code made when it runs (<( ))`);
            if (tsParsed.dynamicOption) {
              if (cmd.piped || cmd.procIn) return destroys(`runs ${prog} with options only known when they run`);
              return unreadable(`runs ${prog} with options only known when they run`);
            }
            const scriptWord = tsParsed.scriptIndex >= 0 ? args[tsParsed.scriptIndex] : undefined;
            if (scriptWord && PROC_SUB.test(scriptWord.text)) return destroys(`runs ${prog} code made when it runs (<( ))`);
            const readsStream = !scriptWord || STREAM_PATH.test(scriptWord.text);
            if (!readsStream) return; // runs a script file
            if (cmd.procIn) return destroys(`runs ${prog} code made when it runs (< <( ))`);
            if (!cmd.stdin.length && !cmd.piped) return;
            const hasDynamic = cmd.stdin.some((a) => a.dynamic);
            const text = decodeNameEscapes(hasDynamic || !cmd.stdin.length ? flat() : cmd.stdin.map((a) => a.text).join(" "));
            checkInlineCode(text, hasDynamic, false, tsParsed.hasPreload);
            return;
          }

          const isInline = prog.endsWith("awk") ? !args.some((a) => /^-[a-zA-Z]*f/.test(a.text)) : opts.some((a) => inline.test(a.text));
          // BOS-393: python3 /dev/stdin <<< '…' or python3 <(curl …) reads its code from the input stream or from code
          // made when it runs. Check <( ), < <( ) and piped input before unknownMode so piped/fed code is never downgraded to unreadable (BOS-5036).
          if (!isInline && args.some((a) => PROC_SUB.test(a.text))) return destroys(`runs ${prog} code made when it runs (<( ))`);
          const stream = isInline ? undefined : args.find((a) => STREAM_PATH.test(a.text));
          // x=-c; python3 $x '…'
          if (!isInline && unknownMode(args, roots)) {
            if (cmd.piped || cmd.procIn) return destroys(`runs ${prog} with options only known when they run`);
            return unreadable(`runs ${prog} with options only known when they run`);
          }
          const reads = isInline || !!stream || !args.some((a) => !a.text.startsWith("-"));
          if (!reads) return; // runs a script file
          if (!isInline && cmd.procIn) return destroys(`runs ${prog} code made when it runs (< <( ))`);
          const code = isInline ? args : cmd.stdin;
          const hasDynamic = code.some((a) => a.dynamic);
          // Code built from variables may come from elsewhere in the command, so read all of it; a pipe gives no code to read.
          const text = decodeNameEscapes(hasDynamic || (!isInline && !cmd.stdin.length) ? flat() : code.map((a) => a.text).join(" "));
          if (!isInline && !cmd.stdin.length && !cmd.piped) return;
          const loaderFlag = NON_INLINE_LOADER.find(([p]) => p.test(prog))?.[1];
          const hasLoaderFlag = !!loaderFlag && opts.some((a) => loaderFlag.test(a.text));
          checkInlineCode(text, hasDynamic, isInline, hasLoaderFlag);
        }
        return;
      }
      unfinished++;
      const tail = wFrom ? w.slice(wFrom) : w;
      if (wFrom) work.wordsCopied += tail.length;
      add("destroys", "too many wrapping programs to read", tail, false, true);
    }

    judgeList(top.cmds, 0, false);
  } catch {
    unread = true;
    risks.push({ kind: "destroys", why: "Boss Man couldn't read this command", text: String(command), plain: false, unreadable: true });
  }
  return { risks, printsEnv: printsEnv && !unread, rereadChars, hiddenPush, work };
}
