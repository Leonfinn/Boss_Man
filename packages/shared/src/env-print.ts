import { codeShowsEnvironment, curlUsesQuietly, isSecretName, jqProgram, makePrintsDatabase, psShowsEnvironment, readsSecret, type EnvWord } from "./env-print-more.js";

/**
 * BOS-4569. `env`, `printenv`, `export -p`, `declare -x`, a bare `set` and `/proc/self/environ` print every environment value,
 * passwords and tokens included, into the agent's transcript. Such a command is refused at once, with one fixed hint and no card.
 *
 * destructive.ts takes the command apart (wrappers, `sh -c`, `eval`, ssh, `$( )`) and asks `showsEnvironment` about each program.
 * A command is left alone when what comes out holds names only (`env | cut -d= -f1`), only a count or a yes/no (`env | grep -q X`),
 * or nothing (`> /dev/null`). A filter this file doesn't know is taken to print values.
 *
 * BOS-4614 added `echo $GIT_TOKEN`, `ps e`, `make -p`, awk/jq/perl/ruby code and programs run inside containers (env-print-more.ts).
 * A script of the project's own that shares a name with one of these (`./env`, `scripts/set`) is not one of them.
 *
 * Still not covered, and accepted (BOS-4614):
 * - a script file that prints its own environment: Boss Man judges the command, not the files it runs;
 * - a path worked out only when the command runs: `cat "$(some-program)"`, or a file name passed on by another program;
 * - a value copied or set under another name first: `x=$GIT_TOKEN; echo "$x"`, `printf -v x %s "$GIT_TOKEN"; echo "$x"`, or a name
 *   the command seems to set itself but doesn't (`false && GIT_TOKEN=x; echo $GIT_TOKEN`);
 * - a value passed on by a program that is fed it: `tee /dev/null <<< "$GIT_TOKEN"`; only `cat` is read;
 * - a variable named as an address that holds a curl option instead: `printenv GIT_TOKEN | curl -d @- "$MY_URL"` with MY_URL=-v;
 * - `env | cut -d= -f1` and the like, which print the later lines of a value of several lines, such as a PEM key. BOS-4569 lets
 *   them through on purpose, as the usual way to list names; the hint names a form that doesn't do this.
 */
export const ENV_PRINT_RULE = "A command that prints environment values is refused";
export const ENV_PRINT_HINT =
  "Boss Man refused this command because it prints environment values, which can include passwords and tokens. List the names only with `env -0 | cut -z -d= -f1 | tr '\\0' '\\n'`, check that one is set with `echo ${GIT_TOKEN:+set}`, or read one harmless variable by name, such as `printenv PATH`. Running a program with `env X=1 program` still works. This request was refused at once and no one was asked.";

/** The parts of destructive.ts's Word and Cmd this file reads. */
type Word = EnvWord;
export type Redirect = { fd: number | null; op: string; target: Word };
type Stage = { words: Word[]; stdin?: Word[]; redirs?: Redirect[]; next?: Stage; readBy?: Stage; keyword?: boolean };

/** A cheap look before the command is parsed: none of these letters in it, once quotes and escapes are out, means nothing to find. */
export const mayShowEnvironment = (text: string) => {
  const t = text.replace(/['"\\\n]/g, "");
  return /env|ENV|export|declare|typeset|readonly|set|proc|ps\s|make/.test(t) || (/echo|printf|cat/.test(t) && /\$/.test(t) && (/\$\{!/.test(t) || isSecretName(t)));
};

/** /proc/<any process>/environ, however it is spelled; `inProc`: the command changed into /proc first, so a bare `environ` counts. */
export function isEnvironFile(w: Word, inProc: boolean): boolean {
  // Asked about every word of every program a wrapper may run. Neither rewrite below can make "proc" where there was none.
  if (!inProc && !w.text.includes("proc")) return false;
  const path = w.text.replace(/\$\([^()]*\)|`[^`]*`/g, "1").replace(/\/(?:\.?\/)+/g, "/");
  if (/\s/.test(path)) return false;
  if (inProc && /^(?:[^=]*\/)?environ$/.test(path)) return true;
  const last = path.slice(path.lastIndexOf("/") + 1);
  if (!last || !/(?:^|[=@:/])proc\//.test(path)) return false;
  if (last === "environ") return true;
  if (!w.many || !/[*?[{]/.test(last)) return false;
  // How much of "environ" the pattern can have matched so far, a piece at a time (a built RegExp takes minutes on `***…x`).
  // [abc] counts as any one character and {a,b} as any text: a pattern that may name the file counts as naming it.
  if (last.length > 300) return true;
  let reached = [0];
  for (const piece of last.match(/\{[^}]*\}|\[[^\]]*\]|[^]/g) ?? []) {
    if (piece === "*" || piece[0] === "{") reached = Array.from({ length: ENVIRON.length + 1 - Math.min(...reached) }, (_, i) => Math.min(...reached) + i);
    else reached = reached.filter((n) => n < ENVIRON.length && (piece === "?" || piece[0] === "[" || piece === ENVIRON[n])).map((n) => n + 1);
    if (!reached.length) return false;
  }
  return reached.includes(ENVIRON.length);
}
const ENVIRON = "environ";

/** True when a `find` with these words can come across /proc/<process>/environ: it starts in /proc and no name test rules the file out. */
export function findsEnviron(args: Word[], inProc: boolean): boolean {
  const first = args.findIndex((a) => /^[-(!]/.test(a.text) && !/^-(?:[HLP]|O\d)$/.test(a.text));
  const roots = args.slice(0, first < 0 ? args.length : first);
  if (!roots.some((a) => /(?:^|\/)proc(?:\/|$)/.test(a.text) || (inProc && !a.text.startsWith("/"))) && !(inProc && !roots.length)) return false;
  const named = args.filter((_, i) => i > 0 && /^-(?:i?name|i?path|i?wholename|i?regex)$/.test(args[i - 1]!.text));
  return !named.length || named.some((a) => isEnvironFile({ text: `/proc/${a.text.toLowerCase().replace(/\.\*/g, "*")}`, dynamic: false, many: true }, false));
}

// Programs that only name the file, or say something about it other than its text.
const NAME_ONLY = new Set("echo printf true false : test [ [[ ls stat file du find git gh which type readlink realpath dirname basename chmod chown".split(" "));
// Programs whose first operand is a pattern or script, with the options that take the next word.
const TEXT_FIRST: Record<string, { letters: string; long: string[] }> = {
  grep: { letters: "efmABCdD", long: ["--regexp", "--file", "--max-count", "--context", "--after-context", "--before-context", "--include", "--exclude", "--exclude-dir"] },
  rg: { letters: "efmABCgtTrMjE", long: ["--regexp", "--file", "--glob", "--iglob", "--type", "--type-not", "--max-count", "--context", "--after-context", "--before-context", "--replace", "--max-columns", "--threads", "--encoding"] },
  sed: { letters: "efl", long: ["--expression", "--file", "--line-length"] },
  awk: { letters: "Fvf", long: ["--field-separator", "--assign", "--file"] },
  jq: { letters: "fL", long: ["--from-file", "--indent"] },
};
const ALIASES: Record<string, string> = { egrep: "grep", fgrep: "grep", zgrep: "grep", ripgrep: "rg", gawk: "awk", mawk: "awk", nawk: "awk", gsed: "sed" };

/** The words of a command that can be files it reads: all of them, less a search tool's pattern and its options' values. */
function filesRead(prog: string, args: Word[]): Word[] {
  if (NAME_ONLY.has(prog)) return prog === "git" && args.some((a) => a.text === "--no-index") ? args : [];
  const tool = TEXT_FIRST[ALIASES[prog] ?? prog];
  if (!tool) return args;
  const operands: Word[] = [];
  let patternGiven = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;
    if (t === "--") {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (!/^-./.test(t)) {
      operands.push(args[i]!);
      continue;
    }
    if (t.startsWith("--")) {
      if (/^--(?:regexp|expression|file|from-file)(?:=|$)/.test(t)) patternGiven = true;
      if (tool.long.includes(t)) i++;
      continue;
    }
    const at = [...t].findIndex((c, j) => j > 0 && tool.letters.includes(c));
    if (at < 0) continue;
    if (t[at] === "f" || (t[at] === "e" && tool.letters.includes("e"))) patternGiven = true;
    if (at === t.length - 1) i++;
  }
  return patternGiven ? operands : operands.slice(1);
}

/** A grep's one-letter options, its patterns and the rest; null when it has an option this file doesn't read. */
function readGrep(args: Word[]): { flags: string; operands: string[] } | null {
  let flags = "";
  const operands: string[] = [];
  const long: Record<string, string> = { "--quiet": "q", "--silent": "q", "--count": "c", "--ignore-case": "i", "--extended-regexp": "E", "--fixed-strings": "F", "--perl-regexp": "P", "--invert-match": "v", "--only-matching": "o", "--text": "a", "--word-regexp": "w", "--line-regexp": "x" };
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;
    if (t === "-e") operands.push(args[++i]?.text ?? "");
    else if (t.startsWith("--")) {
      if (!Object.hasOwn(long, t)) return null;
      flags += long[t];
    } else if (/^-./.test(t)) {
      if (!/^-[qciEFGPvoawxhsz]+$/.test(t)) return null;
      flags += t.slice(1);
    } else operands.push(t);
  }
  return { flags, operands };
}

/**
 * What a program lets through when environment lines are piped into it: "silent" (a count, a yes/no), "names", "pass" (whole
 * lines, so the next program decides) or null (values, or not known).
 */
function filter(prog: string, args: Word[]): "silent" | "names" | "pass" | null {
  // Not --files0-from=-: wc then takes the lines for file names and prints them in its errors.
  if (prog === "wc") return args.every((a) => /^(?:-[clmwL]+|--(?:bytes|chars|lines|words))$/.test(a.text)) ? "silent" : null;
  const isGrep = prog === "grep" || prog === "egrep" || prog === "fgrep";
  const grep = isGrep ? readGrep(args) : null;
  if (grep && /[qc]/.test(grep.flags)) return "silent";
  // A word only known when it runs could be another option, or another field.
  if (args.some((a) => a.dynamic)) return null;
  const texts = args.map((a) => a.text);
  const line = texts.join("\u0001");
  if (grep) {
    if (grep.operands.length !== 1) return null;
    if (!grep.flags.includes("o")) return "pass";
    return !grep.flags.includes("v") && /^\^\w*(?:\[\^=\]|\[(?:A-Z|a-z|0-9|\w)+\]|\\w)(?:\*|\\?\+)$/.test(grep.operands[0]!) ? "names" : null;
  }
  switch (prog) {
    case "cut": {
      const rest = line
        .replace(/(^|\u0001)(?:-[sz]*d\u0001?=|--delimiter[=\u0001]=)(?=\u0001|$)/, "$1<d>")
        .replace(/(^|\u0001)(?:-[sz]*f\u0001?1|--fields[=\u0001]1)(?=\u0001|$)/, "$1<f>")
        .split("\u0001")
        .filter((t) => !/^(?:-[sz]+|--only-delimited|--zero-terminated)$/.test(t));
      return rest.length === 2 && rest.includes("<d>") && rest.includes("<f>") ? "names" : null;
    }
    case "sed":
      return /^(?:-[Eruz]+\u0001)*(?:-e\u0001)?s([/|,#:!])=\.\*\$?\1\1g?$/.test(line) ? "names" : null;
    case "awk":
    case "gawk":
    case "mawk":
      return /^-F\u0001?=\u0001\{\s*print\s+\$1\s*;?\s*\}$/.test(line) ? "names" : null;
    case "sort":
      return texts.every((t) => /^-[rufnVbdz]+$/.test(t)) ? "pass" : null;
    case "uniq":
      return texts.every((t) => /^-[cduiz]+$/.test(t)) ? "pass" : null;
    case "head":
    case "tail":
      return /^(?:-n?\u0001?\d+|--lines=\d+)?$/.test(line) ? "pass" : null;
    case "tr":
      return texts.length === 2 && /^\\0{1,3}$/.test(texts[0]!) && /^\\(?:n|012)$/.test(texts[1]!) ? "pass" : null;
    case "cat":
      return texts.length === 0 ? "pass" : null;
  }
  return null;
}

const writes = (r: Redirect) => !r.op.startsWith("<") || (r.fd ?? 0) > 0;
/** Its output goes on down the pipe and nowhere else: only the error stream may be redirected. */
const onlyPiped = (s: Stage) => (s.redirs ?? []).every((r) => !writes(r) || r.fd === 2);
/** Its output is thrown away. */
const discarded = (s: Stage) => {
  const out = (s.redirs ?? []).filter((r) => writes(r) && r.fd !== 2);
  return out.length > 0 && out.every((r) => r.target.text === "/dev/null");
};

/** False when values can come out of the pipe that starts at `source`. `one`: a single named value, which a names filter doesn't hide. */
function valuesHidden(source: Stage, one: boolean): boolean {
  if (discarded(source)) return true;
  if (!onlyPiped(source)) return false;
  let stage = source.next;
  for (let i = 0; stage && i < 12; i++, stage = stage.next) {
    // `env | { head -n1 | cut -d= -f1; cat; }`: more than one program reads the pipe.
    if (stage.keyword || !stage.words.length) return false;
    const kind = filter(stage.words[0]!.text, stage.words.slice(1));
    if (kind === "silent" || (kind === "names" && !one)) return true;
    if (kind !== "pass" || !onlyPiped(stage)) return false;
  }
  return false;
}

/**
 * True when a program uses the value it is fed and shows nothing of it: `… | docker login --password-stdin`, and curl reading its
 * settings, a header or the data it sends (`… | curl -K -`, `curl -H @<(…)`), which keeps a token off the process list.
 */
function usesQuietly(stage: Stage | undefined, source: Stage): boolean {
  const [first, ...args] = stage?.words ?? [];
  if (!first || stage!.keyword) return false;
  const has = (re: RegExp) => args.some((a) => re.test(a.text));
  if (/^(?:docker|podman|nerdctl|helm|gh|glab)$/.test(first.text)) return has(/^login$/) && has(/^--(?:password-stdin|with-token|stdin)$/);
  return first.text === "curl" && curlUsesQuietly(args, [...source.words.slice(1), ...(source.stdin ?? [])]);
}
/** False when the one named value `source` prints can be seen. */
const valueHidden = (source: Stage) => (onlyPiped(source) && usesQuietly(source.next ?? source.readBy, source)) || valuesHidden(source, true);

const secretName = (w: Word) => w.dynamic || isSecretName(w.text);

// `pushd`, `popd` and any `cd` but one to a plain folder below this one: `cd /usr/bin`, `cd ..`, `cd $X`, `cd -`, a bare `cd`.
const MOVES_AWAY = /\b(?:cd|pushd)\b(?!\s+(?!\S*\.\.)\w[\w./@+-]*\s*(?:[;&|)\n]|$))|\b(?:popd|CDPATH)\b/;
/** True when a relative path in this command may not start from the folder the command starts in. */
export const movesAway = (command: string) => MOVES_AWAY.test(command.replace(/\\\n/g, "").replace(/['"\\]/g, ""));

/**
 * False for a script of the project's own, `./env` or `scripts/printenv`. True for a bare name, for a path that leads through a
 * bin folder of the system's (`/usr/bin/./env`, `/usr/lib/../bin/env`), and whenever a path can't be told to be the project's: it
 * climbs out (`../../bin/env`), has a pattern in it, or is relative with `here` false (after a `cd /usr/bin`, in a container).
 */
export function isSystemProgram(path: string, here: boolean): boolean {
  if (!path.includes("/")) return true;
  if (/^~|[*?[{]/.test(path)) return true;
  const folders: string[] = [];
  for (const part of path.split("/").slice(0, -1)) {
    if (part === "" || part === ".") continue;
    if (part !== "..") folders.push(part);
    else if (!folders.pop() && !path.startsWith("/")) return true;
  }
  if (path.startsWith("/")) return folders[0] === "proc" || folders.some((f) => /^s?bin$/.test(f));
  return !here || folders.some((f, i) => f === "usr" && /^s?bin$/.test(folders[i + 1] ?? ""));
}

/**
 * True when this program, given these words, puts environment values on show. `cmd` holds its redirects and what it pipes into.
 * `runsAnother`: it is a wrapper (sudo, timeout, ssh) whose program is asked about on its own. `system`: it is the system's
 * program of that name (isSystemProgram). `bare`: the shell runs it itself, with no wrapper or path. `code`: the code in the command that it runs. `own`: see readsSecret.
 */
export function showsEnvironment(
  prog: string,
  args: Word[],
  cmd: Stage,
  at: { inProc: boolean; runsAnother: boolean; builtins: boolean; bare: boolean; system: boolean; code: () => string; own: (name: string) => boolean },
): boolean {
  // Only the programs whose verdict reads them: this is asked at every link of a chain of package runners (BOS-4917).
  const sorted = /^(?:printenv|cat|export|readonly|declare|typeset)$/.test(prog) ? args : [];
  const options = sorted.filter((a) => /^[-+]./.test(a.text)).map((a) => a.text);
  const names = sorted.filter((a) => !/^[-+]./.test(a.text));
  if (at.system) {
    if (prog === "printenv") {
      if (options.some((o) => /^--(?:help|version)$/.test(o))) return false;
      if (!names.length) return !valuesHidden(cmd, false);
      return names.some(secretName) && !valueHidden(cmd);
    }
    // The shell's `printf -v NAME …` sets a variable and prints nothing; the printf program has no -v.
    if (prog === "printf" && at.bare && args[0]?.text === "-v" && args[1] && !args[1].dynamic && /^[A-Za-z_]\w*$/.test(args[1].text)) return false;
    if (prog === "echo" || prog === "printf") return args.some((a) => readsSecret(a.reads, at.own)) && !valueHidden(cmd);
    // `cat <<< "$GIT_TOKEN"`, and a here-document with it in.
    if (prog === "cat" && !names.length && cmd.stdin?.some((a) => readsSecret(a.reads, at.own))) return !valueHidden(cmd);
    if (prog === "ps") return psShowsEnvironment(args) && !valuesHidden(cmd, true);
    if (prog === "make" || prog === "gmake") return makePrintsDatabase(args) && !valuesHidden(cmd, true);
    const code = /^(?:jq|gojq|jaq)$/.test(prog) ? (jqProgram(args)?.text ?? "") : at.code();
    if (code && codeShowsEnvironment(prog, code)) return !valuesHidden(cmd, true);
  }
  if (at.builtins) {
    const flags = options.filter((o) => !o.startsWith("--")).join("");
    if (prog === "set") return !args.length && !valuesHidden(cmd, false);
    if (prog === "export" && !names.length) return !flags.includes("f") && !valuesHidden(cmd, false);
    // Lists the read-only variables with their values; -f lists functions, -a and -A arrays.
    if (prog === "readonly") return !names.length && !/[faA]/.test(flags) && !valuesHidden(cmd, false);
    if (prog === "declare" || prog === "typeset") {
      // -f and -F list functions; -a, -A, -i, -n, -r and -I list a kind of variable the environment isn't made of.
      if (!names.length) return !/[fF]/.test(flags) && (!/[aAinrI]/.test(flags) || flags.includes("x")) && !valuesHidden(cmd, false);
      if (flags.includes("p") && !/[fF]/.test(flags)) return names.some(secretName) && !valuesHidden(cmd, true);
    }
  }
  if (at.runsAnother) return false;
  const operand = filesRead(prog, args).some((a) => isEnvironFile(a, at.inProc));
  const input = (cmd.redirs ?? []).some((r) => r.op.startsWith("<") && isEnvironFile(r.target, at.inProc));
  if (!operand && !input) return false;
  // The reader can be the filter itself: `cut -z -d= -f1 /proc/self/environ`, `wc -c < /proc/self/environ`.
  if (discarded(cmd)) return false;
  const kind = filter(prog, args.filter((a) => !isEnvironFile(a, at.inProc)));
  if (kind === "silent" || kind === "names" || (input && !operand && NAME_ONLY.has(prog))) return false;
  return kind !== "pass" || !valuesHidden(cmd, false);
}

/** `env` with no program to run prints the environment, unless it was emptied first (-i). `own` are its options. */
export function envPrints(own: Word[], cmd: Stage): boolean {
  if (own.some((a) => /^(?:-|--ignore-environment|--help|--version|-[0v]*i[0iv]*)$/.test(a.text))) return false;
  return !valuesHidden(cmd, false);
}

/** `yarn run env` prints the environment as JSON, so a filter that keeps names in `env`'s own output doesn't hide the values (BOS-4843). */
export const jsonEnvPrints = (cmd: Stage): boolean => !valuesHidden(cmd, true);
