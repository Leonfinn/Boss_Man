/**
 * BOS-4569. `env`, `printenv`, `export -p`, `declare -x`, a bare `set` and `/proc/self/environ` print every environment value,
 * passwords and tokens included, into the agent's transcript. Such a command is refused at once, with one fixed hint and no card.
 *
 * destructive.ts takes the command apart (wrappers, `sh -c`, `eval`, ssh, `$( )`) and asks `showsEnvironment` about each program.
 * A command is left alone when what comes out holds names only (`env | cut -d= -f1`), only a count or a yes/no (`env | grep -q X`),
 * or nothing (`> /dev/null`). A filter this file doesn't know is taken to print values.
 *
 * Accepted limits: `echo $NAME`, `ps e`, a script file that prints its environment, and a path put together while the command runs.
 */
export const ENV_PRINT_RULE = "A command that prints environment values is refused";
export const ENV_PRINT_HINT =
  "Boss Man refused this command because it prints environment values, which can include passwords and tokens. List the names only with `env | cut -d= -f1`, or read one harmless variable by name, such as `printenv PATH`. Running a program with `env X=1 program` still works. This request was refused at once and no one was asked.";

/** The parts of destructive.ts's Word and Cmd this file reads. */
type Word = { text: string; dynamic: boolean; many: boolean };
export type Redirect = { fd: number | null; op: string; target: Word };
type Stage = { words: Word[]; redirs?: Redirect[]; next?: Stage; keyword?: boolean };

/** A cheap look before the command is parsed: none of these letters in it, once quotes and escapes are out, means nothing to find. */
export const mayShowEnvironment = (text: string) => /env|export|declare|typeset|set|proc/.test(text.replace(/['"\\\n]/g, ""));

const SECRET_NAME =
  /TOKEN|SECRET|PASS|CREDENTIAL|CREDS?(?:_|$)|KEY|AUTH(?!OR)|COOKIE|PRIVATE|_PAT(?:_|$)|_PW(?:_|$)|(?:DATABASE|DB|PG|POSTGRES|POSTGRESQL|MYSQL|REDIS|MONGO|MONGODB|AMQP)_?(?:URL|URI)|_DSN|^DSN$|(?<!NO_)PROXY|WEBHOOK|CONFIG_CONTENT|GIT_CONFIG_VALUE|CONNECTION_STRING/i;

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

const secretName = (w: Word) => w.dynamic || SECRET_NAME.test(w.text);

/**
 * True when this program, given these words, puts environment values on show. `cmd` holds its redirects and what it pipes into.
 * `runsAnother`: it is a wrapper (sudo, timeout, ssh) whose program is asked about on its own.
 */
export function showsEnvironment(prog: string, args: Word[], cmd: Stage, at: { inProc: boolean; runsAnother: boolean; builtins: boolean }): boolean {
  const options = args.filter((a) => /^[-+]./.test(a.text)).map((a) => a.text);
  const names = args.filter((a) => !/^[-+]./.test(a.text));
  if (prog === "printenv") {
    if (options.some((o) => /^--(?:help|version)$/.test(o))) return false;
    if (!names.length) return !valuesHidden(cmd, false);
    return names.some(secretName) && !valuesHidden(cmd, true);
  }
  if (at.builtins) {
    const flags = options.filter((o) => !o.startsWith("--")).join("");
    if (prog === "set") return !args.length && !valuesHidden(cmd, false);
    if (prog === "export" && !names.length) return !flags.includes("f") && !valuesHidden(cmd, false);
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
