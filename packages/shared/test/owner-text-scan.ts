import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// The owner-text source scanner shared by the wording guards: R43 and R60 (owner-figures-wording.test.ts) and the settled
// owner facts (settled-facts.test.ts, BOS-3243). It is a helper, not a test file, so importing it runs no other guard.
// Moved out of owner-figures-wording.test.ts unchanged, plus Markdown sources (the site guides and docs/) for BOS-3243.

/** One place a phrase is allowed to appear, because it does not carry the banned meaning. */
export type Allowed = {
  /** The repo path it is allowed in; omit to allow the exact quoted literal in any code file. */
  file?: string;
  text: string;
  why: string;
  /** Match only the whole quoted literal (`literal` and `region === text`), not any run that contains it. */
  exact?: boolean;
};

/** One phrase occurrence: its 1-based line, the enclosing quoted/JSX text run, and the raw line for the report. */
export type Hit = { file: string; line: number; region: string; text: string; literal: boolean };

/** Blank out comments so a phrase in a comment is not a hit: block comments outright, `//` and JSX `{/* … *\/}` to the line end. */
function codeOf(line: string): string {
  // A line inside a multi-line block comment (" * …", or one opening "/**" or "/*") is all comment (BOS-2737).
  if (/^\s*(\*(?!\/)|\/\*)/.test(line) && !/\*\/./.test(line)) return " ".repeat(line.length);
  return line
    .replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length))
    .replace(/(^|[^:"'`])\/\/.*$/, "$1");
}

const wordBoundary = (s: string, at: number, len: number) => {
  const before = at > 0 ? s[at - 1]! : "";
  const after = s[at + len] ?? "";
  return !/[A-Za-z]/.test(before) && !/[A-Za-z]/.test(after);
};

const unescaped = (s: string, i: number) => {
  let bs = 0;
  for (let k = i - 1; k >= 0 && s[k] === "\\"; k--) bs++;
  return bs % 2 === 0;
};

/**
 * The text run a phrase sits in. If it is inside a quoted literal, that literal's text (`"…"`, `'…'`, or a backtick
 * template scanned across the whole line). Otherwise the JSX text between the tags around it.
 */
function regionOf(code: string, at: number): { region: string; literal: boolean } {
  // The innermost literal around the phrase: its opener is the nearest unescaped quote of one kind to the left whose
  // matching close is to the right of the phrase.
  let best: { start: number; end: number } | null = null;
  for (const q of ['"', "'", "`"]) {
    for (let i = 0; i < at; i++) {
      if (code[i] !== q || !unescaped(code, i)) continue;
      const end = code.indexOf(q, i + 1);
      if (end === -1 || at >= end) continue;
      if (!best || i > best.start) best = { start: i, end };
    }
  }
  if (best) return { region: code.slice(best.start + 1, best.end), literal: true };
  // JSX text: from the nearest tag/element boundary before to the nearest after.
  const before = Math.max(code.lastIndexOf(">", at), code.lastIndexOf("{", at), -1);
  const afterMatches = [code.indexOf("<", at), code.indexOf("{", at)].filter((i) => i !== -1);
  const after = afterMatches.length ? Math.min(...afterMatches) : code.length;
  return { region: code.slice(before + 1, after).trim(), literal: false };
}

const isMarkdown = (file: string) => /\.mdx?$/.test(file);

/**
 * Every phrase occurrence in one file's source, outside comments, deduped by line and run. A Markdown file (a guide) is
 * prose the reader sees line by line: each line is its own run, and lines inside a ``` fence (commands) are skipped.
 */
export function scanSource(file: string, source: string, phrases: RegExp[]): Hit[] {
  const hits: Hit[] = [];
  const seen = new Set<string>();
  const md = isMarkdown(file);
  let fenced = false;
  source.split("\n").forEach((raw, i) => {
    if (md && /^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced;
      return;
    }
    if (md && fenced) return;
    const code = md ? raw.replace(/<!--.*?-->/g, (m) => " ".repeat(m.length)) : codeOf(raw);
    for (const phrase of phrases) {
      for (const m of code.matchAll(new RegExp(phrase.source, "gi"))) {
        const at = m.index ?? 0;
        if (!wordBoundary(code, at, m[0].length)) continue;
        const { region, literal } = md ? { region: code.trim(), literal: false } : regionOf(code, at);
        const key = `${i + 1}\u0000${region}`;
        if (seen.has(key)) continue;
        seen.add(key);
        hits.push({ file, line: i + 1, region, text: raw.trim(), literal });
      }
    }
  });
  return hits;
}

const matchesAllowed = (hit: Hit, a: Allowed) =>
  (a.file === undefined || a.file === hit.file) && (a.exact ? hit.literal && hit.region === a.text : hit.region.includes(a.text));

const isAllowed = (hit: Hit, allowed: Allowed[]) => allowed.find((a) => matchesAllowed(hit, a));

/** The hits that are not allowed. Kept pure so a fixture can exercise it. */
export function unaccountedHits(files: Array<{ file: string; source: string }>, phrases: RegExp[], allowed: Allowed[]): Hit[] {
  return files.flatMap((f) => scanSource(f.file, f.source, phrases)).filter((h) => !isAllowed(h, allowed));
}

/** The allowed entries that no longer match any hit, so a list can't rot. */
export function staleAllowed(files: Array<{ file: string; source: string }>, phrases: RegExp[], allowed: Allowed[]): Allowed[] {
  const hits = files.flatMap((f) => scanSource(f.file, f.source, phrases));
  return allowed.filter((a) => !hits.some((h) => matchesAllowed(h, a)));
}

export const REPO = fileURLToPath(new URL("../../../", import.meta.url));
export const WEB = join(REPO, "apps/web/src/");
export const APPS = join(REPO, "apps/");
export const SHARED = join(REPO, "packages/shared/src/");

/** Every file under `dir` whose name matches `ext`, named relative to `base`, sorted. */
export function sourcesUnder(dir: string, base: string, ext: RegExp = /\.tsx?$/): Array<{ file: string; source: string }> {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => {
      const p = join(dir, e.name);
      if (e.isDirectory()) return e.name === "node_modules" ? [] : sourcesUnder(p, base, ext);
      return ext.test(e.name) ? [{ file: relative(base, p).replace(/\\/g, "/"), source: readFileSync(p, "utf8") }] : [];
    })
    .sort((a, b) => a.file.localeCompare(b.file));
}

/** Every .ts/.tsx file under apps/web/src, named relative to it (as the R43 list names them). */
export const webSources = () => sourcesUnder(WEB, WEB);

export const describeHit = (h: Hit) => `${h.file}:${h.line}: "${h.text}"`;

// BOS-3122: the whole-repo scans read every file under apps/web/src, apps/server/src and packages/shared/src (about
// 1.5 s on our machine). GitHub's runners are 2.5 to 5 times slower and share a CPU, so they outran vitest's 5 s default
// and failed there alone. The deadline below is GitHub's own: it still catches a scan that has become pathologically
// slow (say a file read per line, or a directory walked twice), while a normal scan takes a fifth of it.
export const SCAN_TEST_MS = 60_000;
