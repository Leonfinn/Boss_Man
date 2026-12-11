// BOS-3534 (DR-089 part B): the live-signal list guard.
// Every pulsing or green "working now" mark in apps/web renders through one component
// (apps/web/src/components/LiveWorkMark.tsx), whose liveCount prop is required.
// This guard checks two things:
//   1. No .ts/.tsx file under apps/web/src outside LiveWorkMark.tsx uses pulse or working-now live styling.
//   2. Every `animation: pulse` or `.working` live CSS selector in apps/web/src/*.css is listed in
//      ALLOWED_CSS_SELECTORS below, naming the live record it represents.
// Any new file or selector fails with file, line, and what to do instead.
// It reads repo files by path, so the merge gate runs it (whole-repo test).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src");
export const LIVE_COMPONENT_FILE = "components/LiveWorkMark.tsx";

const walk = (dir: string, exts: string[]): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? walk(path.join(dir, e.name), exts)
      : exts.some((ext) => e.name.endsWith(ext))
        ? [path.join(dir, e.name)]
        : [],
  );

export type SourceHit = { file: string; line: number; reason: string; snippet: string };
export type CssHit = { file: string; line: number; selector: string; kind: "pulse" | "working" };

const TSX_RULES: Array<{ re: RegExp; reason: string }> = [
  { re: /\bpulse-dot\b/, reason: "uses .pulse-dot outside LiveWorkMark" },
  { re: /standing-item[^"'`\n]*\bworking\b/, reason: "uses .standing-item.working outside LiveWorkMark" },
  {
    // Match a literal CSS class token `working` inside a className string or template literal,
    // without matching JS property accesses like `${p.working ? " on" : ""}` or `${t.working?.length ? " live" : ""}`.
    re: /\bclassName\s*=\s*(?:"[^"]*(?<![.\w-])working(?![\w-])[^"]*"|'[^']*(?<![.\w-])working(?![\w-])[^']*'|\{\s*(?:"[^"]*(?<![.\w-])working(?![\w-])[^"]*"|'[^']*(?<![.\w-])working(?![\w-])[^']*'|`(?:[^`$]|\$\{[^}]*\})*(?<![.\w-])working(?![\w-])(?:[^`$]|\$\{[^}]*\})*`)\s*\})/,
    reason: "uses .working className outside LiveWorkMark",
  },
  { re: /\banimation\b[^;\n]*\bpulse\b/, reason: "uses pulse animation outside LiveWorkMark" },
];

/**
 * Scans a web .ts/.tsx source file for pulse or working-now live styling outside LiveWorkMark.tsx.
 * Comment lines and trailing `// ...` comments are ignored.
 */
export function scanWebSource(text: string, relPath: string): SourceHit[] {
  const norm = relPath.split(path.sep).join("/");
  if (norm === LIVE_COMPONENT_FILE) return [];
  const hits: SourceHit[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (/^\s*(\/\/|\/\*|\*)/.test(raw)) continue;
    const code = raw.replace(/\s\/\/\s.*$/, "");
    for (const rule of TSX_RULES) {
      if (rule.re.test(code)) {
        hits.push({ file: norm, line: i + 1, reason: rule.reason, snippet: raw.trim() });
        break;
      }
    }
  }
  return hits;
}

/**
 * Scans a web .css file for `animation: ... pulse` rules and `.working` live selectors.
 * Skips comments, `@keyframes pulse`, `.working.idle` plain overrides, and `animation: none` resets.
 */
export function scanCssLiveSelectors(text: string, relPath: string): CssHit[] {
  const norm = relPath.split(path.sep).join("/");
  const hits: CssHit[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (/^\s*(\/\*|\*)/.test(raw)) continue;
    const clean = raw.replace(/\/\*.*?\*\//g, "").trim();
    if (!clean || /^@keyframes\s+pulse\b/.test(clean)) continue;
    // Unwrap single-line @media (...) { ... } blocks so inner selectors are checked too.
    const inner = clean.startsWith("@media") ? clean.replace(/^@media[^{]*\{(.*)\}\s*$/, "$1").trim() : clean;
    // Split multiple `selector { body }` rules that share a single line (e.g. `.rstate.blue { ... } .rstate.green { ... }`).
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = ruleRe.exec(inner)) !== null) {
      const selector = m[1]!.trim().replace(/\s+/g, " ");
      const body = m[2]!.trim();
      if (!selector || !body) continue;
      if (/\banimation(?:-name)?\s*:[^;]*\bpulse\b/.test(body)) {
        hits.push({ file: norm, line: i + 1, selector, kind: "pulse" });
      } else if (/\.working\b/.test(selector) && !/\.working\.idle\b/.test(selector) && !/^\s*animation\s*:\s*none\s*;?\s*$/.test(body)) {
        hits.push({ file: norm, line: i + 1, selector, kind: "working" });
      }
    }
  }
  return hits;
}

/**
 * Every CSS selector in apps/web/src allowed to draw `animation: pulse` or `.working` live styling.
 * Each entry names the live record it represents (DR-089 part B).
 */
export const ALLOWED_CSS_SELECTORS: Record<string, { liveRecord: string }> = {
  ".standing-item.working": {
    liveRecord: "LiveWorkMark pill: server workingAgents (Board) / stats.running (Dashboard) live non-chat runs",
  },
  ".standing-item.working .standing-icon": {
    liveRecord: "LiveWorkMark pill dot: pulses only when liveCount > 0 (server workingAgents / stats.running)",
  },
  ".trace-head .lead.spin": {
    liveRecord: "ThinkingTrace header: live agent run with no endedAt",
  },
  ".k-live .ico": {
    liveRecord: "ThinkingTrace step row: live tool/thought step on a run with no endedAt",
  },
  ".rstate.blue": {
    liveRecord: "Dashboard / Runs list live run state: run with no endedAt",
  },
  ".ticket .working": {
    liveRecord: "LiveWorkMark card line: ticket.working live non-chat run on this ticket",
  },
  ".pulse-dot": {
    liveRecord: "LiveWorkMark card dot: pulses only when ticket.working.length > 0",
  },
  ".pill.working .pill-mark, .pill.idle .pill-mark, .pill.retired .pill-mark": {
    liveRecord: "Agents page status pill shape: static circle for agent status (working = live non-chat run in apps/server/src/services/agents.ts)",
  },
  ".pill.working .pill-mark": {
    liveRecord: "Agents page status pill dot: solid dot when agent.status === 'working' (live non-chat run in apps/server/src/services/agents.ts)",
  },
};

describe("live-signal guard (BOS-3534, DR-089)", () => {
  const tsxFiles = walk(SRC, [".ts", ".tsx"]);
  const cssFiles = walk(SRC, [".css"]);

  it("no web source file outside LiveWorkMark.tsx uses pulse or working-now live styling", () => {
    const violations = tsxFiles.flatMap((f) =>
      scanWebSource(readFileSync(f, "utf8"), path.relative(SRC, f)),
    );
    const lines = violations.map((v) => `apps/web/src/${v.file}:${v.line}: ${v.reason} — ${v.snippet}`);
    expect(
      lines,
      `Found pulse or working-now live styling outside apps/web/src/${LIVE_COMPONENT_FILE}:\n${lines.join("\n")}\nUse <LiveWorkMark /> from apps/web/src/${LIVE_COMPONENT_FILE} fed by the server's live-run figure.`,
    ).toEqual([]);
  });

  it("only listed CSS selectors draw animation: pulse or .working live styling", () => {
    const cssHits = cssFiles.flatMap((f) =>
      scanCssLiveSelectors(readFileSync(f, "utf8"), path.relative(SRC, f)),
    );
    const extra = cssHits.filter((h) => !(h.selector in ALLOWED_CSS_SELECTORS));
    const lines = extra.map(
      (h) => `apps/web/src/${h.file}:${h.line}: ${h.selector} (${h.kind}) — add to ALLOWED_CSS_SELECTORS: "${h.selector}": { liveRecord: "<which live record>" },`,
    );
    expect(
      lines,
      `Unlisted pulse or .working CSS selector(s):\n${lines.join("\n")}\nUse <LiveWorkMark /> instead, or if this marks a real live record, add it with its liveRecord to ALLOWED_CSS_SELECTORS in apps/web/test/live-signal-guard.test.ts.`,
    ).toEqual([]);
  });

  it("ALLOWED_CSS_SELECTORS has no stale entries and every entry names its live record", () => {
    const found = new Set(
      cssFiles.flatMap((f) => scanCssLiveSelectors(readFileSync(f, "utf8"), path.relative(SRC, f)).map((h) => h.selector)),
    );
    const stale = Object.keys(ALLOWED_CSS_SELECTORS).filter((sel) => !found.has(sel));
    expect(
      stale,
      `Remove stale selector(s) from ALLOWED_CSS_SELECTORS in apps/web/test/live-signal-guard.test.ts: ${stale.join(", ")}`,
    ).toEqual([]);
    const vague = Object.entries(ALLOWED_CSS_SELECTORS)
      .filter(([, v]) => v.liveRecord.trim().length < 20)
      .map(([k]) => k);
    expect(vague).toEqual([]);
  });

  it("failing fixtures: catches pulse and working-now styling outside LiveWorkMark with file and line", () => {
    const badCard = [
      'export function RogueCard() {',
      '  return <span className="working"><span className="pulse-dot" />Running</span>;',
      '}',
    ].join("\n");
    const cardHits = scanWebSource(badCard, "pages/Rogue.tsx");
    expect(cardHits).toHaveLength(1);
    expect(cardHits[0]!.file).toBe("pages/Rogue.tsx");
    expect(cardHits[0]!.line).toBe(2);

    const badStrip = [
      'export function RogueStrip() {',
      '  // comment mentioning pulse-dot is ignored',
      '  return <a className="standing-item working">3 in progress</a>;',
      '}',
    ].join("\n");
    const stripHits = scanWebSource(badStrip, "components/RogueStrip.tsx");
    expect(stripHits).toHaveLength(1);
    expect(stripHits[0]!.file).toBe("components/RogueStrip.tsx");
    expect(stripHits[0]!.line).toBe(3);

    const badInline = 'export const x = <span style={{ animation: "pulse 1.6s infinite" }} />;';
    const inlineHits = scanWebSource(badInline, "pages/Inline.tsx");
    expect(inlineHits).toHaveLength(1);
    expect(inlineHits[0]!.file).toBe("pages/Inline.tsx");
    expect(inlineHits[0]!.line).toBe(1);

    // LiveWorkMark.tsx itself is allowed.
    expect(scanWebSource(badCard, LIVE_COMPONENT_FILE)).toEqual([]);

    // Unlisted CSS selector fails with file and line.
    const badCss = [
      "@keyframes pulse { 50% { opacity: 0.35; } }",
      ".standing-item.working.idle { background: grey; }",
      ".rogue-banner .dot { animation: pulse 1.6s ease-in-out infinite; }",
      ".rogue-card .working { color: var(--green-ink); }",
    ].join("\n");
    const cssHits = scanCssLiveSelectors(badCss, "styles.css");
    expect(cssHits).toEqual([
      { file: "styles.css", line: 3, selector: ".rogue-banner .dot", kind: "pulse" },
      { file: "styles.css", line: 4, selector: ".rogue-card .working", kind: "working" },
    ]);
  });
});
