#!/usr/bin/env node
// Guard (BOS-4836): no shell test (*.test.sh) that runs with `set -o pipefail` (or `set -euo pipefail`) may pipe a producer
// into an early-closing consumer (`grep -q` / `--quiet` / `--silent`, `grep -m` / `--max-count`, or `head`).
//
// Under pipefail, `grep -q` exits at the first match while the upstream producer (`printf`, `echo`, `tail`, `sed`, `awk`,
// `cat`, `jq`, ...) is still writing; the producer dies with SIGPIPE (exit 141) and pipefail turns a found line into a
// random failure on a busy machine (BOS-4836). `head` and `grep -m` close the pipe early in the same way.
//
// Safe forms:
//   - For a variable:           `grep -q 'pattern' <<<"$text"`
//   - For a piped producer:     `producer | grep 'pattern' >/dev/null` (no `-q`, so grep drains stdin to EOF)
//   - For the first match/line: `grep -m 1 ... "$file"` (no upstream pipe), `find ... -print -quit`,
//                               `producer | awk 'NR==1'`, or bash `${var%%$'\n'*}`
//
// Escape hatch: `# pipefail-pipe-ok: <why>` on the same line or the line above.
// Usage: node scripts/check-pipefail-pipe.mjs [--root <dir>] [file...]
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MARKER_RE = /pipefail-pipe-ok:/;

export const RULES = {
  "pipe-grep-q": {
    why: "under pipefail, `grep -q` exits on the first match and kills the upstream producer with SIGPIPE (141)",
    fix: "use `grep -q ... <<<\"$var\"` (for a variable) or `... | grep ... >/dev/null` (drop `-q` so grep drains stdin to EOF)",
  },
  "pipe-grep-m": {
    why: "under pipefail, `grep -m` exits after N matches and kills the upstream producer with SIGPIPE (141)",
    fix: "read a file or here-string directly (`grep -m 1 ... \"$file\"` or `grep -m 1 ... <<<\"$var\"`), or pipe into `awk 'NR==1'`",
  },
  "pipe-head": {
    why: "under pipefail, `head` closes the pipe after N lines/bytes and kills the upstream producer with SIGPIPE (141)",
    fix: "use `grep -m 1 ... \"$file\"`, `find ... -print -quit`, `... | awk 'NR==1'` (or `NR<=N`), or bash `${var%%$'\\n'*}`",
  },
};

/**
 * Strip comments and blank quoted string interiors on one shell line while keeping `$(...)` command substitutions
 * inside double quotes visible as code.
 */
export function shellCodeLine(line) {
  let out = "";
  let i = 0;
  const n = line.length;
  const stack = ["code"];
  const top = () => stack[stack.length - 1];

  while (i < n) {
    const c = line[i];
    const mode = top();

    if (mode === "dq") {
      if (c === "\\" && i + 1 < n) {
        out += "  ";
        i += 2;
        continue;
      }
      if (c === '"') {
        out += '"';
        stack.pop();
        i++;
        continue;
      }
      if (c === "$" && line[i + 1] === "(") {
        out += "$(";
        stack.push("cmdsub");
        i += 2;
        continue;
      }
      out += " ";
      i++;
      continue;
    }

    if (c === "\\" && i + 1 < n) {
      out += "  ";
      i += 2;
      continue;
    }
    if (c === "'") {
      out += "'";
      i++;
      while (i < n && line[i] !== "'") {
        out += " ";
        i++;
      }
      if (i < n) {
        out += "'";
        i++;
      }
      continue;
    }
    if (c === '"') {
      out += '"';
      stack.push("dq");
      i++;
      continue;
    }
    if (c === "$" && line[i + 1] === "(") {
      out += "$(";
      stack.push("cmdsub");
      i += 2;
      continue;
    }
    if (c === ")" && mode === "cmdsub") {
      out += ")";
      stack.pop();
      i++;
      continue;
    }
    if (c === "#" && (i === 0 || /[\s;&|(]/.test(line[i - 1]))) {
      break;
    }
    out += c;
    i++;
  }
  return out;
}

/** Detect an opening heredoc delimiter (`<<EOF`, `<<'EOF'`, `<<-"EOF"`), ignoring `<<<` here-strings. */
function openHeredoc(rawLine) {
  const code = shellCodeLine(rawLine);
  // Find `<<` not followed by `<` in code positions, then read delimiter from rawLine at the same offset.
  for (let i = 0; i < code.length - 1; i++) {
    if (code[i] === "<" && code[i + 1] === "<" && code[i + 2] !== "<" && code[i - 1] !== "<") {
      const rest = rawLine.slice(i + 2);
      const m = /^(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_-]*))/.exec(rest);
      if (m) {
        return { stripTabs: m[1] === "-", delim: m[2] ?? m[3] ?? m[4] };
      }
    }
  }
  return null;
}

const PIPEFAIL_RE = /\bset\b[^;#\n]*-(?:[A-Za-z]*o)\s+pipefail\b/;
const GREP_AFTER_PIPE_RE = /(?<!\|)\|&?\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*)\s+)*(?:!?\s*)?(?:command\s+)?(?:grep|egrep|fgrep)\b([^;|&)|]*)/g;
const GREP_Q_FLAG = /(?:^|\s)(?:-[A-Za-z]*q[A-Za-z]*|--quiet|--silent)(?:\s|$)/;
const GREP_M_FLAG = /(?:^|\s)(?:-[A-Za-z]*m[0-9]*|--max-count(?:=\S+)?)(?:\s|$)/;
const HEAD_AFTER_PIPE_RE = /(?<!\|)\|&?\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*)\s+)*(?:command\s+)?head\b([^;|&)|]*)/g;
const TRAILING_PIPE_RE = /(?<!\|)\|&?\s*$/;

/**
 * Scan one shell test's source text. Returns [] if the script does not set pipefail.
 * @returns {{ rule: string, line: number, text: string }[]}
 */
export function scanShellText(text) {
  const lines = text.split("\n");
  /** @type {{ lineNo: number, raw: string, code: string }[]} */
  const codeLines = [];
  const markers = new Set();
  let heredoc = null;
  let setsPipefail = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (heredoc) {
      const cmp = heredoc.stripTabs ? raw.replace(/^\t+/, "") : raw;
      if (cmp === heredoc.delim) heredoc = null;
      continue;
    }
    if (MARKER_RE.test(raw)) markers.add(i);
    const code = shellCodeLine(raw);
    if (PIPEFAIL_RE.test(code)) setsPipefail = true;
    codeLines.push({ lineNo: i, raw, code });
    heredoc = openHeredoc(raw);
  }

  if (!setsPipefail) return [];

  /** @type {{ rule: string, line: number, text: string }[]} */
  const hits = [];
  let prevEndedWithPipe = false;

  for (const { lineNo, raw, code } of codeLines) {
    const trimmed = code.trim();
    if (!trimmed) continue;

    // Prefix a synthetic `|` when the previous code line ended with a trailing pipe.
    const effective = (prevEndedWithPipe ? "| " + code : code).replace(/\|\|/g, "  ");
    prevEndedWithPipe = TRAILING_PIPE_RE.test(code.replace(/\|\|/g, "  "));

    if (markers.has(lineNo) || markers.has(lineNo - 1)) continue;

    let hitRule = null;
    for (const m of effective.matchAll(GREP_AFTER_PIPE_RE)) {
      if (GREP_Q_FLAG.test(m[1])) {
        hitRule = "pipe-grep-q";
        break;
      }
      if (GREP_M_FLAG.test(m[1])) {
        hitRule = "pipe-grep-m";
        break;
      }
    }
    if (!hitRule && HEAD_AFTER_PIPE_RE.test(effective)) {
      hitRule = "pipe-head";
    }
    HEAD_AFTER_PIPE_RE.lastIndex = 0;

    if (hitRule) {
      hits.push({ rule: hitRule, line: lineNo + 1, text: raw.trim() });
    }
  }

  return hits;
}

function listShellTests(root) {
  try {
    const out = execFileSync("git", ["-C", root, "ls-files", "-z", "--", "*.test.sh"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out.split("\0").filter(Boolean);
  } catch {
    // Not a git checkout (for example a temp directory in a unit test): walk the directory tree.
    const found = [];
    const walk = (dir) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === "node_modules" || ent.name === ".git") continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile() && ent.name.endsWith(".test.sh")) found.push(path.relative(root, full));
      }
    };
    walk(root);
    return found.sort();
  }
}

export function scanRepo(root, explicitFiles = null) {
  const rels = explicitFiles && explicitFiles.length > 0 ? explicitFiles : listShellTests(root);
  const results = [];
  for (const rel of rels) {
    const full = path.isAbsolute(rel) ? rel : path.join(root, rel);
    if (!existsSync(full)) continue;
    const hits = scanShellText(readFileSync(full, "utf8"));
    if (hits.length > 0) results.push({ file: rel, hits });
  }
  return { count: rels.length, results };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  let root = path.resolve(HERE, "..");
  const files = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--root" && args[i + 1]) {
      root = path.resolve(args[++i]);
    } else {
      files.push(args[i]);
    }
  }
  const { count, results } = scanRepo(root, files);
  if (count === 0) {
    console.error(`check-pipefail-pipe: found 0 *.test.sh files under ${root}`);
    process.exit(1);
  }
  if (results.length > 0) {
    for (const { file, hits } of results) {
      for (const h of hits) {
        console.error(`check-pipefail-pipe: ${file}:${h.line} [${h.rule}]: ${h.text}`);
        console.error(`  Why: ${RULES[h.rule].why}.`);
        console.error(`  Fix: ${RULES[h.rule].fix}.`);
      }
    }
    console.error("check-pipefail-pipe: replace each pipe above with a safe form (or mark a genuinely safe line with `# pipefail-pipe-ok: <why>`).");
    process.exit(1);
  }
  console.log(`check-pipefail-pipe: ok (${count} shell tests)`);
}
