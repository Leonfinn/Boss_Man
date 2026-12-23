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
  /\.(?:min\.js|map)$/,
];

/** Files whose diff is generated, not hand-written: drizzle's migration snapshots, lockfiles, snapshots and maps. */
export function isGeneratedDiffPath(path: string): boolean {
  return GENERATED_PATTERNS.some((re) => re.test(path));
}

export type RawDiffSection = { path: string; text: string };

/** Split a unified git diff into its file sections ("diff --git a/x b/y" starts each one). */
export function splitDiffSections(diff: string): RawDiffSection[] {
  const out: RawDiffSection[] = [];
  const re = /^diff --git a\/(.+?) b\/(.+)$/gm;
  let last: { path: string; start: number } | null = null;
  for (let m = re.exec(diff); m; m = re.exec(diff)) {
    if (last) out.push({ path: last.path, text: diff.slice(last.start, m.index) });
    last = { path: m[2]!, start: m.index };
  }
  if (last) out.push({ path: last.path, text: diff.slice(last.start) });
  return out;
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
  return `${RUNNER_CUT_PREFIX}: ${path} is a generated file, so its diff was capped at ${shownBytes} of ${totalBytes} bytes. Read the whole file with tickets file "${path}", or with git in the review copy; asking for this one file's diff with path "${path}" returns it within the same cap.]`;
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
