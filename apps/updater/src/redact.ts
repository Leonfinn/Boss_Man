// Hides secrets in the log lines the watchman keeps as evidence (BOS-4025, BOS-4212, BOS-4180).
// A small scanner, not one regular expression per shape: it finds a word that names a secret, then reads the whole value after it,
// quoted, escaped or bare. When in doubt it hides too much. Everything the BOS-4025 patterns hid must stay hidden: test/redact.test.ts
// compares the two.

const MASK = "[redacted]";
const SECRET_WORD = "(?:token|secret|password|passwd|api[_-]?key|authorization|bearer|credential|private[_-]?key)";

// In both key patterns group 1 is what stands between the key and its value.
/** `"password":`, `'api_key' =>` and the escaped `\"token\":`, with whatever follows the secret word inside the quotes. */
const quotedKey = () => new RegExp(`${SECRET_WORD}[^"'\\\\=:\\r\\n]{0,64}(\\\\*["']\\s*[=:]>?\\s*)`, "gi");
/**
 * `password=`, `API_KEY: `, `Bearer `, `passwordFile => `; a quoted value may start on the next, indented line.
 * Group 1 is optional so that a secret word with no value after it is matched too, to the end of its run of letters, and stepped over.
 * Were it required, "tokentokentoken…" would be read to its end again from every "token" in it: 107 s for one 640 KB line, before
 * recovery starts. No secret is lost: every key in one run ends at the same place, so either all have a value after them or none has.
 */
const bareKey = () => new RegExp(`${SECRET_WORD}[A-Za-z0-9_-]*([=:> \\t]+(?:\\r?\\n[ \\t]+(?=\\\\*["']))?)?`, "gi");

/** The value read so far ends in a scheme or another key (`Bearer`, `{password:`, `x;token=`), so the next word is a secret too. */
const ENDS_IN_A_KEY = new RegExp(`(?:${SECRET_WORD}[A-Za-z0-9_-]*\\\\*["']?[=:>]*|basic|negotiate)$`, "i");
const KEY_TAIL_CHARS = 120;

const KNOWN_TOKENS = /(?:tk_[a-z0-9]{29}|gh[opsur]_|github_pat_|sk-|xox[bp]-)[A-Za-z0-9_-]*/g;
/** `scheme://user:password@`, up to the last @ before the path: a password may hold quotes or an @ of its own. */
const URL_CREDENTIALS = /:\/\/[^/ \r\n]+@/g;

type Quoted = { open: string; close: string; end: number };

function matchAt(re: RegExp, text: string, at: number): string {
  re.lastIndex = at;
  return re.exec(text)?.[0] ?? "";
}

/**
 * Reads the quoted string that starts at `at`, or null when there is none. The opening quote may itself be escaped (JSON inside a JSON
 * log line): with n backslashes before it, a quote ends the string only when its own backslashes are n plus whole escaped pairs.
 * A string with no closing quote runs to the end of its line.
 */
function readQuoted(text: string, at: number): Quoted | null {
  const open = matchAt(/\\*["']/y, text, at);
  if (!open) return null;
  const depth = open.length - 1;
  const quote = open[depth]!;
  let slashes = 0;
  let i = at + open.length;
  for (; i < text.length; i += 1) {
    const c = text[i]!;
    if (c === "\n" || c === "\r") break;
    if (c === quote && slashes >= depth && (slashes - depth) % (2 * (depth + 1)) === 0) return { open, close: open, end: i + 1 };
    slashes = c === "\\" ? slashes + 1 : 0;
  }
  return { open, close: "", end: i };
}

type Hidden = { shown: string; end: number };

/** The value of a quoted key: a string (its quotes stay, so the line still reads as JSON), each string of a list, or a bare value. */
function hideJsonValue(text: string, at: number): Hidden {
  const q = readQuoted(text, at);
  if (q) return { shown: `${q.open}${MASK}${q.close}`, end: q.end };
  if (text[at] === "{") return { shown: "{", end: at + 1 };
  if (text[at] === "[") {
    let shown = "[";
    let end = at + 1;
    for (;;) {
      const gap = matchAt(/[\s,]*/y, text, end);
      const item = readQuoted(text, end + gap.length);
      if (!item) return { shown, end };
      shown += `${gap}${item.open}${MASK}${item.close}`;
      end = item.end;
    }
  }
  const bare = matchAt(/[^ \r\n,}\]]+/y, text, at);
  return { shown: bare ? MASK : "", end: at + bare.length };
}

/** The value of a bare key: a quoted string or a word, to the next space, and on to the next word while that one only named a secret. */
function hideBareValue(text: string, at: number): Hidden {
  let shown = "";
  let end = at;
  for (;;) {
    const start = end;
    const q = readQuoted(text, start);
    if (q) end = q.end;
    end += matchAt(/[^ \r\n]+/y, text, end).length;
    if (end === start) return { shown, end };
    if (!shown) shown = q ? `${q.open}${MASK}${q.close}` : MASK;
    if (!ENDS_IN_A_KEY.test(text.slice(Math.max(start, end - KEY_TAIL_CHARS), end))) return { shown, end };
    end += matchAt(/[=: \t]+/y, text, end).length;
  }
}

function hideValues(text: string, key: RegExp, hide: (text: string, at: number) => Hidden): string {
  let out = "";
  let at = 0;
  for (let m = key.exec(text); m; m = key.exec(text)) {
    if (!m[1]) continue; // a secret word with no value after it
    const valueAt = m.index + m[0].length;
    const { shown, end } = hide(text, valueAt);
    out += text.slice(at, valueAt) + shown;
    at = end;
    key.lastIndex = end;
  }
  return out + text.slice(at);
}

/** Redact before cutting a line short: a cut can take away the closing quote or the @ that shows where a secret ends. */
export function redactEvidence(text: string): string {
  return hideValues(hideValues(text, quotedKey(), hideJsonValue), bareKey(), hideBareValue)
    .replace(KNOWN_TOKENS, MASK)
    .replace(URL_CREDENTIALS, `://${MASK}@`);
}
