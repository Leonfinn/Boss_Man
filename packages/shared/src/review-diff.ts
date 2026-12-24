// BOS-4661: keeping hand-written source visible in a review diff when a generated file (such as a
// drizzle migration snapshot) is larger than the runner's diff limit. Generated files go last and
// are capped per file; a capped section says so and how to read the whole file. Anything else the
// runner has to cut is listed in `cutFiles`, so the server can name every file it could not show.
export const DIFF_MAX_BYTES = 512 * 1024;
export const GENERATED_DIFF_MAX_BYTES = 16 * 1024;
/** Marks a section (or a cut point) the runner cut. Server code looks for this prefix in the text. */
export const RUNNER_CUT_PREFIX = "[diff cut by the runner";
/** The line a reviewer adds to a summary when the review tool could not show hand-written files in full. */
export const OUTSIDE_DIFF_LABEL = "Outside the diff:";
export const OUTSIDE_DIFF_MIN_CHARS = 10;

const GENERATED_PATTERNS = [
  /(?:^|\/)drizzle\/meta\/[^/]+\.json$/,
  /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?)$/,
  /\.snap$/,
  /\.map$/,
];

/** Files whose diff is generated, not hand-written: drizzle's migration snapshots, lockfiles, snapshots and maps. */
export function isGeneratedDiffPath(path: string): boolean {
  return GENERATED_PATTERNS.some((re) => re.test(path));
}

export type RawDiffSection = { path: string; text: string };
export type DiffSectionSpan = { path: string; text: string; start: number; end: number };

/** Decode a git C-quoted path (the outer quotes included). */
function unescapeGitQuoted(quoted: string): string {
  const inner = quoted.slice(1, -1);
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  const pushText = (t: string) => {
    for (const b of encoder.encode(t)) bytes.push(b);
  };
  const simple: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", '"': '"' };
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== "\\") {
      pushText(ch);
      continue;
    }
    const next = inner[++i];
    if (next === undefined) {
      pushText("\\");
      break;
    }
    if (next >= "0" && next <= "7") {
      let oct = next;
      for (let k = 0; k < 2; k++) {
        const peek = inner[i + 1];
        if (peek === undefined || peek < "0" || peek > "7") break;
        oct += peek;
        i++;
      }
      bytes.push(parseInt(oct, 8) & 0xff);
    } else {
      pushText(simple[next] ?? next);
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Read one path token from a git header, unquoting it when git quoted it. Returns null when the token is malformed. */
function readGitPathToken(input: string, quotedStart: boolean): { token: string; rest: string } | null {
  if (!quotedStart) return null;
  let i = 1;
  for (; i < input.length; i++) {
    if (input[i] === "\\") {
      i++;
      continue;
    }
    if (input[i] === '"') break;
  }
  if (i >= input.length) return null;
  return { token: unescapeGitQuoted(input.slice(0, i + 1)), rest: input.slice(i + 1) };
}

/**
 * The old and new path of a `diff --git` line. Handles git's quoted headers (non-ASCII names, quotes, tabs)
 * as well as the plain `a/<path> b/<path>` form, and only ever looks at one real line of text.
 */
function pathsFromHeader(line: string): { oldPath: string; newPath: string } | null {
  if (!line.startsWith("diff --git ")) return null;
  const s = line.slice("diff --git ".length);
  const strip = (token: string, prefix: string) => (token.startsWith(prefix) ? token.slice(prefix.length) : token);
  if (s.startsWith('"')) {
    const first = readGitPathToken(s, true);
    if (!first || !first.rest.startsWith(" ")) return null;
    const rest = first.rest.slice(1);
    if (!rest.startsWith('"')) {
      return rest ? { oldPath: strip(first.token, "a/"), newPath: strip(rest, "b/") } : null;
    }
    const second = readGitPathToken(rest, true);
    if (!second || second.rest !== "") return null;
    return { oldPath: strip(first.token, "a/"), newPath: strip(second.token, "b/") };
  }
  if (!s.startsWith("a/")) return null;
  const body = s.slice(2);
  // With --no-renames both sides are the same path, so prefer the " b/" split where the halves match
  // (this also copes with spaces in the path); fall back to the first split when they differ.
  let splitAt = -1;
  let firstAt = -1;
  for (let idx = body.indexOf(" b/"); idx >= 0; idx = body.indexOf(" b/", idx + 1)) {
    if (firstAt < 0) firstAt = idx;
    if (body.slice(0, idx) === body.slice(idx + 3)) {
      splitAt = idx;
      break;
    }
  }
  const at = splitAt >= 0 ? splitAt : firstAt;
  if (at <= 0) return null;
  return { oldPath: body.slice(0, at), newPath: body.slice(at + 3) };
}

/**
 * Split a unified git diff into its file sections, with offsets. Boundaries are real newline characters
 * only: `^` in a multiline JavaScript regex also matches after U+2028, U+2029 and a bare CR, which let a
 * line of source file content forge a `diff --git` header. Any text before the first header stays with
 * the first section, so nothing is dropped silently.
 */
export function parseDiffSections(diff: string): DiffSectionSpan[] {
  const headers: Array<{ start: number; path: string }> = [];
  let lineStart = 0;
  while (lineStart <= diff.length) {
    const nl = diff.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? diff.length : nl;
    const line = diff.slice(lineStart, lineEnd).replace(/\r$/, "");
    if (line.startsWith("diff --git ")) {
      headers.push({ start: lineStart, path: pathsFromHeader(line)?.newPath ?? "" });
    }
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  if (!headers.length) return [];
  return headers.map((h, i) => {
    const start = i === 0 ? 0 : h.start;
    const end = i + 1 < headers.length ? headers[i + 1]!.start : diff.length;
    return { path: h.path, start, end, text: diff.slice(start, end) };
  });
}

/** Split a unified git diff into its file sections ("diff --git a/x b/y" starts each one). */
export function splitDiffSections(diff: string): RawDiffSection[] {
  return parseDiffSections(diff).map(({ path, text }) => ({ path, text }));
}

export type DiffCutFile = { path: string; reason: "generated" | "size" };
export type ComposedReviewDiff = { diff: string; truncated: boolean; cutFiles: DiffCutFile[] };

const encoder = new TextEncoder();
const byteLength = (s: string) => encoder.encode(s).length;

/** As much of `text` as fits in `maxBytes` UTF-8 bytes, ending on a whole line when one falls inside it. */
function cutToBytes(text: string, maxBytes: number): string {
  if (byteLength(text) <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (byteLength(text.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  const out = text.slice(0, lo);
  const nl = out.lastIndexOf("\n");
  return nl > 0 ? out.slice(0, nl + 1) : out;
}

/** The note the runner puts in a capped generated file's section, saying how to read the whole file. */
export function generatedCutNote(path: string, shownBytes: number, totalBytes: number): string {
  return `${RUNNER_CUT_PREFIX}: ${path} is a generated file, so its diff was capped at ${shownBytes} of ${totalBytes} bytes. Read the whole file with git in the review copy (tickets file "${path}" stops at 256 KiB), or ask for this one file's diff with path "${path}" (capped to the same limit).]`;
}

/**
 * Make a raw git diff safe for review: hand-written files first, generated files last and capped
 * per file, then the whole text capped at `maxBytes` on a line boundary. Every cut or left-out file
 * is named in `cutFiles`.
 */
export function composeReviewDiff(full: string, maxBytes = DIFF_MAX_BYTES, generatedMaxBytes = GENERATED_DIFF_MAX_BYTES): ComposedReviewDiff {
  const parts = splitDiffSections(full);
  if (!parts.length) {
    const over = byteLength(full) > maxBytes;
    return { diff: over ? cutToBytes(full, maxBytes) : full, truncated: over, cutFiles: [] };
  }
  const cut = new Map<string, DiffCutFile["reason"]>();
  const rendered = parts.map((part) => {
    const generated = isGeneratedDiffPath(part.path);
    let text = part.text;
    // The runner trims git's stdout, so the last section can arrive without its closing newline. End every
    // section with one before reordering, or a moved snapshot's header gets glued onto the previous file's line.
    if (!text.endsWith("\n")) text += "\n";
    if (generated) {
      const total = byteLength(text);
      if (total > generatedMaxBytes) {
        const shown = cutToBytes(text, generatedMaxBytes);
        const terminator = shown.endsWith("\n") || !shown ? "" : "\n";
        text = `${shown}${terminator}${generatedCutNote(part.path, byteLength(shown), total)}\n`;
        cut.set(part.path, "generated");
      }
    }
    return { path: part.path, text, generated };
  });
  const ordered = [...rendered.filter((r) => !r.generated), ...rendered.filter((r) => r.generated)];
  let joined = ordered.map((r) => r.text).join("");
  if (byteLength(joined) > maxBytes) {
    const prefix = cutToBytes(joined, maxBytes);
    let at = 0;
    for (const part of ordered) {
      const end = at + part.text.length;
      if (end > prefix.length) cut.set(part.path, "size");
      at = end;
    }
    joined = prefix;
  }
  const cutFiles = [...cut].map(([path, reason]) => ({ path, reason }));
  return { diff: joined, truncated: cutFiles.length > 0, cutFiles };
}

/** The text after "Outside the diff:" in a reviewer's summary, or null when it is absent or too short to say how. */
export function outsideDiffNote(text: string | null | undefined): string | null {
  const m = /\boutside the diff\s*:\s*([\s\S]*)/i.exec(text ?? "");
  const said = m?.[1]?.trim() ?? "";
  return said.length >= OUTSIDE_DIFF_MIN_CHARS ? said : null;
}

/** The refusal when an approval would leave hand-written files unseen. */
export function outsideDiffRefusal(paths: readonly string[]): string {
  return `This branch changes hand-written files the review tool couldn't show in full: ${paths.join(", ")}. Before approving, say how you read them: add a line "${OUTSIDE_DIFF_LABEL} <how you read each one, e.g. with git in the review copy>" to your summary (at least ${OUTSIDE_DIFF_MIN_CHARS} characters). Generated files alone don't need this.`;
}
