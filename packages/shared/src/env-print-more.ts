/**
 * BOS-4614. The parts of env-print.ts that read one program's own options or code: awk, jq, perl and ruby one-liners, `ps e`,
 * `make -p`, `echo $GIT_TOKEN`, and which word of `docker exec` or `kubectl exec` is the program run in the container.
 * Every scan here is linear in the length of the command.
 */

/** The parts of destructive.ts's Word this file reads. */
export type EnvWord = {
  text: string;
  dynamic: boolean;
  many: boolean;
  split?: boolean;
  /** The `$NAME` and `${NAME…}` in the word that the shell expands, as written; not those in single quotes or escaped. */
  reads?: string;
};

const SECRET_NAME =
  /TOKEN|SECRET|PASS|CREDENTIAL|CREDS?(?:_|$)|KEY|AUTH(?!OR)|COOKIE|PRIVATE|_PAT(?:_|$)|_PW(?:_|$)|(?:DATABASE|DB|PG|POSTGRES|POSTGRESQL|MYSQL|REDIS|MONGO|MONGODB|AMQP)_?(?:URL|URI)|_DSN|^DSN$|(?<!NO_)PROXY|WEBHOOK|CONFIG_CONTENT|GIT_CONFIG_VALUE|CONNECTION_STRING/i;
export const isSecretName = (name: string) => SECRET_NAME.test(name);

// A lower-case name is mostly the script's own (`for key in …`, `pass=$((pass+1))`), so only the plain words for a secret count.
const LOCAL_SECRET = /token|secret|passw|credential|private|api_?key/;

/**
 * True when expanding these `$NAME`s puts a secret's value in the text. `${NAME:+set}` and `${#NAME}` don't; `${!NAME}` reads a
 * variable only known when it runs. `own`: names the command itself gave a value written out in it.
 */
export function readsSecret(reads: string | undefined, own: (name: string) => boolean): boolean {
  if (!reads) return false;
  for (const m of reads.matchAll(/\$(?:\{([!#]?)([A-Za-z_]\w*)(:?\+|[@*[])?|([A-Za-z_]\w*))/g)) {
    const [, mark, braced, after, bare] = m;
    if (mark === "#" || (after?.endsWith("+") && mark !== "!")) continue;
    // `${!GIT_@}` and `${!list[@]}` give names.
    if (mark === "!") {
      if (after && !after.endsWith("+")) continue;
      return true;
    }
    const name = (braced ?? bare)!;
    if ((/[A-Z]/.test(name) ? SECRET_NAME : LOCAL_SECRET).test(name) && !own(name)) return true;
  }
  return false;
}

/**
 * True when awk, jq, perl or ruby code can print the environment: all of it, a name only known when it runs, or a secret by
 * name. Names alone (`for (k in ENVIRON) print k`, `env | keys`, `keys %ENV`, `ENV.keys`) and one harmless name are fine.
 */
export function codeShowsEnvironment(prog: string, code: string): boolean {
  // What follows the environment in the code, a hit at a time.
  const hits = (find: RegExp, harmless: (m: RegExpExecArray, rest: string) => boolean) => {
    for (let m = find.exec(code); m; m = find.exec(code)) if (!harmless(m, code.slice(find.lastIndex, find.lastIndex + 200))) return true;
    return false;
  };
  // `["HOME"]`, `{HOME}`, `.HOME`: one name written out, and not a secret's.
  const named = (rest: string, shape: RegExp) => {
    const name = shape.exec(rest)?.[1];
    return !!name && !SECRET_NAME.test(name);
  };
  if (/^[gmn]?awk$/.test(prog)) {
    return hits(/\bENVIRON\s*\[/g, (_m, rest) => named(rest, /^\s*"(\w+)"\s*\]/)) || /[(,]\s{0,20}ENVIRON\s{0,20}[,)]/.test(code);
  }
  if (/^(?:jq|gojq|jaq)$/.test(prog)) {
    // Text in quotes is no code, unless it holds a \( ). An unclosed quote runs to the end.
    // A # starts a comment. With a \( ) about, where a string ends isn't certain, so comments and brackets aren't read then.
    const certain = !code.includes("\\(");
    code = code.replace(certain ? /"(?:[^"\\]|\\[^])*(?:"|$)|#[^\n]*/g : /"(?:[^"\\]|\\[^])*(?:"|$)/g, (s) => (s[0] === "#" ? "" : s.includes("\\(") || /^"\w+"$/.test(s) ? s : '""'));
    // The bracket (or `if … end`) the code is inside at a hit. Hits come in order, so the code is walked once.
    const open: string[] = [];
    const marks = /[([{)\]}]|(?<![.\w$])(?:if(?!\s{0,20}:)|end)\b/g;
    let mark = marks.exec(code);
    const inside = (at: number) => {
      for (; mark && mark.index < at; mark = marks.exec(code)) {
        if (/[([{]|if/.test(mark[0])) open.push(mark[0]);
        else if (mark[0] !== "end" || open.at(-1) === "if") open.pop();
      }
      return open.at(-1);
    };
    return hits(/(?<![.\w$"])env(?![\w"])|\$ENV\b/g, (m, rest) => {
      // `{env: 1}`, `{env}` and `{image, env, ports}` name a field; `[1, env, 2]` doesn't. `env.PATH` is one variable; `env | keys`
      // gives names.
      if (m[0] === "env" && /^\s*:/.test(rest)) return true;
      if (m[0] === "env" && /[{,]\s{0,20}$/.test(code.slice(Math.max(0, m.index - 21), m.index)) && (/^\s*\}/.test(rest) || (certain && /^\s*,/.test(rest) && inside(m.index) === "{"))) return true;
      return named(rest, /^\s*\.\s*"?([A-Za-z_]\w*)/) || named(rest, /^\s*\.?\[\s*"(\w+)"\s*\]/) || /^\s*\|\s*(?:keys|keys_unsorted|length|has)\b/.test(rest);
    });
  }
  // One secret by name counts only in code that prints; other code that reads one goes to a card (CODE_SECRETS_ENV).
  const prints = /\b(?:print\w*|puts|putc|pp?|say|warn|die|abort|display|inspect|write|syswrite|Dumper)\b/.test(code);
  if (/^perl[\d.]*$/.test(prog)) {
    return hits(/([%@$])\{?(?:main)?(?:::)?ENV\b\}?/g, (m, rest) => {
      const before = code.slice(Math.max(0, m.index - 24), m.index);
      if (/\b(?:keys|exists|defined|delete)[\s(]*$/.test(before)) return true;
      if (m[1] !== "$") return false;
      const name = /^(?:->)?\s*\{\s*["']?(\w+)["']?\s*\}/.exec(rest)?.[1];
      return !!name && !(prints && SECRET_NAME.test(name));
    });
  }
  if (/^ruby[\d.]*$/.test(prog)) {
    return hits(/(?<![\w"'.$@])ENV(?!\w)/g, (_m, rest) => {
      if (/^\s*\.\s*(?:keys|each_key|key\?|has_key\?|include\?|member\?|size|length|count|empty\?|delete)(?!\w)/.test(rest)) return true;
      const name = /^\s*(?:\.\s*fetch\s*\(?|\[)\s*["'](\w+)["']/.exec(rest)?.[1];
      return !!name && !(prints && SECRET_NAME.test(name));
    });
  }
  return false;
}

// curl's options that show nothing of what it is fed, and those among them that take a value. Any other (-v, --trace, --libcurl,
// -w, and -G, which puts the data in the address) may show it.
const CURL_QUIET = { flags: "sSfLkgqN46#", valued: "XoHdKAmbe" };
const CURL_QUIET_LONG = new Set("--silent --show-error --fail --fail-with-body --location --insecure --no-buffer --compressed --retry-connrefused --http1.1 --http2".split(" "));
const CURL_QUIET_VALUED = new Set("--request --output --header --data --data-raw --data-binary --data-ascii --data-urlencode --json --config --user-agent --max-time --connect-timeout --retry --retry-delay --retry-max-time --url".split(" "));
// The settings a config fed to `curl -K` may hold, and nothing else: it could turn on `verbose`.
const CURL_SETTING = /^\s*(?:header|url|user|request|data|oauth2-bearer|silent|show-error|fail|location)\b/;

/**
 * True when curl reads its settings, a header or the data it sends from what it is fed, and shows nothing of it. `source`: the
 * words the command that feeds it prints.
 */
export function curlUsesQuietly(args: EnvWord[], source: EnvWord[]): boolean {
  // A word that is all variable, or that the shell splits, could be an option.
  if (args.some((a) => a.dynamic && !/^@?<\(/.test(a.text) && (a.split || a.many))) return false;
  let reads = false;
  for (let i = 0; i < args.length; i++) {
    const { text: t, dynamic } = args[i]!;
    if (!/^-./.test(t)) {
      // `"$OPT"` could be -v. `"$releases_url"` is taken for the address it says it is.
      if (dynamic && /^[$`]/.test(t) && !/^\$\{?\w*(?:url|uri|endpoint)\w*\}?/i.test(t)) return false;
      continue;
    }
    let option = t;
    let value: string | undefined;
    if (t.startsWith("--")) {
      if (CURL_QUIET_LONG.has(t)) continue;
      if (!CURL_QUIET_VALUED.has(t)) return false;
    } else {
      let j = 1;
      while (j < t.length && CURL_QUIET.flags.includes(t[j]!)) j++;
      if (j === t.length) continue;
      if (!CURL_QUIET.valued.includes(t[j]!)) return false;
      option = `-${t[j]}`;
      if (j + 1 < t.length) value = t.slice(j + 1);
    }
    value ??= args[++i]?.text ?? "";
    if (/^(?:-K|--config)$/.test(option) && /^(?:-$|<\()/.test(value)) {
      const lines = source.flatMap((w) => (w.text.trim() ? w.text.split(/\n|\\n/) : ["?"]));
      if (!lines.every((l) => /^(?:\s*|%s|-[neE]+|--|\$\w+|\$\{\w+\})$/.test(l) || (CURL_SETTING.test(l) && !/\\[^"\\]/.test(l)))) return false;
      reads = true;
    } else if (/^(?:-[Hd]|--header|--data(?:-\w+)?|--json)$/.test(option) && /^@(?:-$|<\()/.test(value)) reads = true;
  }
  return reads;
}

/** The code jq is given: its first operand. Undefined with -f, which reads it from a file. */
export function jqProgram(args: EnvWord[]): EnvWord | undefined {
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;
    if (t === "--") return args[i + 1];
    if (!/^-./.test(t)) return args[i];
    if (/^--(?:arg|argjson|slurpfile|rawfile|argfile)$/.test(t)) i += 2;
    else if (/^--(?:indent|library-path)$/.test(t) || /^-[a-zA-Z]*L$/.test(t)) i++;
    else if (t === "--from-file" || /^-[a-zA-Z]*f/.test(t)) return undefined;
  }
  return undefined;
}

/** `ps eww`, `ps auxe`, `ps -p 1 e`: an `e` among the options written without a dash shows each process's environment, as -E does on a Mac. */
export function psShowsEnvironment(args: EnvWord[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const { text: t, dynamic } = args[i]!;
    if (t.startsWith("--")) {
      if (/^--(?:sort|pid|ppid|quick-pid|sid|tty|user|User|group|Group|format|cols|columns|width|rows|lines)$/.test(t)) i++;
      continue;
    }
    if (dynamic) continue;
    const dash = t.startsWith("-");
    if (!dash && !/^[a-zA-Z]/.test(t)) continue;
    const valued = dash ? "pCuUgGtsoOqk" : "pUtoOqk";
    for (let j = dash ? 1 : 0; j < t.length; j++) {
      if (t[j] === (dash ? "E" : "e")) return true;
      if (!valued.includes(t[j]!)) continue;
      if (j === t.length - 1) i++;
      break;
    }
  }
  return false;
}

/** `make -p` prints make's database, and every environment variable is in it. */
export function makePrintsDatabase(args: EnvWord[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;
    if (t === "--") return false;
    // Any clear start of the long name; --print-d could still be --print-directory.
    if (/^--print-da/.test(t)) return true;
    if (/^--(?:directory|file|makefile|include-dir|old-file|assume-old|what-if|new-file|assume-new|eval)$/.test(t)) i++;
    if (!/^-[a-zA-Z]/.test(t)) continue;
    for (let j = 1; j < t.length; j++) {
      if (t[j] === "p") return true;
      if ("CfIoWE".includes(t[j]!)) {
        if (j === t.length - 1) i++;
        break;
      }
      if (t[j] === "O") break;
    }
  }
  return false;
}

// Options of the container tools that take no value; any other takes the next word, unless it is joined with "=".
const NO_VALUE = new Set(
  ("--rm --rmi --init --privileged --read-only --interactive --tty --detach --publish-all --no-healthcheck --oom-kill-disable --sig-proxy --disable-content-trust --quiet --help --latest --replace --no-hosts --env-host --http-proxy " +
    "--no-deps --service-ports --use-aliases --build --remove-orphans --no-TTY --no-tty --quiet-pull --quiet-build --quiet-logs --stdin --sync --disable-stdin --force-interactive --force-noninteractive --clear-env --keep-env --remount-sys-proc --insecure-skip-tls-verify").split(" "),
);
const NO_VALUE_LETTERS = { exec: "ditTl", run: "ditTPq", kube: "itqT", lxc: "ditTns", attach: "qdFR" };

/**
 * The program a container tool runs, with its arguments. `words` follow the subcommand: options, then the container, service,
 * pod or image, then the program. attach (lxc-attach) names its container with an option. Empty when there is no program.
 */
export function containerProgram<W extends EnvWord>(kind: keyof typeof NO_VALUE_LETTERS, words: W[]): W[] {
  let entrypoint: W | undefined;
  let latest = false;
  let dashes = false;
  const skip = (i: number): number => {
    for (; i < words.length && /^-./.test(words[i]!.text); i++) {
      const t = words[i]!.text;
      if (t === "--") {
        dashes = true;
        return i + 1;
      }
      if (t === "--entrypoint") entrypoint = words[i + 1];
      else if (t.startsWith("--entrypoint=")) entrypoint = { ...words[i]!, text: t.slice(13) };
      if (kind === "exec" && (t === "--latest" || /^-[dit]*l/.test(t))) latest = true;
      if (t.includes("=") || NO_VALUE.has(t)) continue;
      if (t.startsWith("--")) i++;
      else {
        const at = [...t].findIndex((c, j) => j > 0 && !NO_VALUE_LETTERS[kind].includes(c));
        if (at === t.length - 1) i++;
      }
    }
    return i;
  };
  let at = skip(0);
  // `kubectl exec -f pod.yaml -- env`: the pod is named by an option, and the program follows the "--".
  if (kind !== "attach" && !latest && !dashes) at++;
  if (!dashes && (kind === "kube" || kind === "lxc")) at = skip(at);
  const rest = words.slice(at);
  return kind === "run" && entrypoint ? [entrypoint, ...rest] : rest;
}
