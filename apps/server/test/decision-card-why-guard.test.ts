// BOS-3855 (ticket F of six from BOS-3847, section 4): the guard over every card-raising place in the server.
// It scans every object literal in src/ that carries options beside a recommended answer (recommendedOption or
// recommended), and fails when:
//   - a card with two or more buttons has no Why line (recommendedWhy), so adding a new card kind without one fails;
//   - a recommended answer that can be read statically is not one of the buttons (recursively all branches of ?:);
//   - a Why line is the bare words "the safe choice" without saying what stays unchanged.
// "Got it" one-button cards and cards whose recommendation is deliberately empty (NO_RECOMMENDATION = "") are allowed.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = new URL("../src", import.meta.url).pathname;

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? files(p) : e.name.endsWith(".ts") && !e.name.endsWith(".d.ts") ? [p] : [];
  });
}

/** Index after the string/comment/template at i, so braces inside text are never counted. */
function skip(src: string, i: number): number {
  const c = src[i]!;
  if (c === "/" && src[i + 1] === "/") return src.indexOf("\n", i + 2) === -1 ? src.length : src.indexOf("\n", i + 2) + 1;
  if (c === "/" && src[i + 1] === "*") return src.indexOf("*/", i + 2) === -1 ? src.length : src.indexOf("*/", i + 2) + 2;
  if (c === '"' || c === "'") {
    let j = i + 1;
    while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
    return j + 1;
  }
  if (c === "`") {
    let j = i + 1;
    while (j < src.length && src[j] !== "`") {
      if (src[j] === "\\") j += 2;
      else if (src[j] === "$" && src[j + 1] === "{") j = skipTemplateExpr(src, j + 2);
      else j++;
    }
    return j + 1;
  }
  return i;
}

function skipTemplateExpr(src: string, i: number): number {
  let depth = 1;
  let j = i;
  while (j < src.length && depth > 0) {
    const c = src[j]!;
    const before = j;
    if (c === '"' || c === "'" || c === "`") j = skip(src, j);
    else if (c === "/" && (src[j + 1] === "/" || src[j + 1] === "*")) j = skip(src, j);
    else {
      if (c === "{") depth++;
      else if (c === "}") depth--;
      j++;
    }
    if (j <= before) j = before + 1;
  }
  return j;
}

/** Every brace-delimited range in the file (comments and strings skipped). */
function objectRanges(src: string): Array<{ start: number; end: number; body: string }> {
  const stack: number[] = [];
  const out: Array<{ start: number; end: number; body: string }> = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"' || c === "'" || c === "`" || (c === "/" && (src[i + 1] === "/" || src[i + 1] === "*"))) {
      i = skip(src, i);
      continue;
    }
    if (c === "{") stack.push(i);
    else if (c === "}" && stack.length) {
      const start = stack.pop()!;
      out.push({ start, end: i + 1, body: src.slice(start + 1, i) });
    }
    i++;
  }
  return out;
}

/** Splits text at top-level commas, skipping strings/templates/comments and nested brackets. */
function splitTop(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === "`" || (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*"))) {
      i = skip(text, i);
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
    i++;
  }
  out.push(text.slice(start));
  return out.map((s) => s.trim()).filter(Boolean);
}

/** The top-level `key: value` properties of an object literal body. Shorthand `key` has value `key`. */
function props(body: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const raw of splitTop(body)) {
    // A comment before a property belongs to the part splitTop cut at the previous comma; strip it.
    const part = raw.replace(/^(?:\s|\/\/[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/g, "");
    if (part.startsWith("...")) continue;
    const keyMatch = /^([A-Za-z_$][\w$]*)\s*:/.exec(part);
    if (keyMatch) {
      m.set(keyMatch[1]!, part.slice(keyMatch[0].length).trim());
      continue;
    }
    if (/^[A-Za-z_$][\w$]*$/.test(part)) m.set(part, part);
  }
  return m;
}

/**
 * The call that owns the object literal starting at `at`: the identifier before the enclosing `(` (JUST the last
 * dotted name, e.g. "alerts.raise", "decisions.raise", "values", "alert"). Empty when the object is not directly a call
 * argument (an array element, a variable, a return value).
 */
function callOf(code: string, at: number): string {
  let i = at - 1;
  const skipWs = () => {
    while (i >= 0 && /\s/.test(code[i]!)) i--;
  };
  const skipArg = () => {
    let depth = 0;
    for (; i >= 0; i--) {
      const c = code[i]!;
      if (c === ")" || c === "]" || c === "}") depth++;
      else if (c === "(" || c === "[" || c === "{") {
        if (depth === 0) return;
        depth--;
      } else if (c === "," && depth === 0) {
        i--;
        return;
      }
    }
  };
  skipWs();
  // The object may be a later argument (e.g. `stale.set(key, { ... })`).
  if (code[i] === ",") {
    i--;
    skipArg();
    skipWs();
  }
  if (code[i] !== "(") return "";
  i--;
  skipWs();
  const end = i + 1;
  while (i >= 0 && /[A-Za-z0-9_$.]/.test(code[i]!)) i--;
  const name = code.slice(i + 1, end).replace(/^\.+/, "");
  return name;
}

/** Whether a call raises one of Boss Man's own alerts (its input's `why` is the ladder reason, not the Why line). */
function isAlertCall(callee: string): boolean {
  return /(?:^|\.)alerts\.raise$/.test(callee) || /\.alert$/.test(callee) || callee === "alert";
}

/** Whether a call raises or saves a card (and so is subject to the Why-line guard). */
function isCardCall(callee: string): boolean {
  return (
    callee === "values" ||
    callee === "set" ||
    /(?:^|\.)raise$/.test(callee) ||
    /(?:^|\.)raiseDecision$/.test(callee) ||
    /(?:^|\.)raiseSkill$/.test(callee) ||
    /\.alert$/.test(callee) ||
    callee === "alert"
  );
}

/** Finds the `?` and matching `:` of a ternary at top level, ignoring strings and nested brackets. */
function ternaryParts(expr: string): [string, string, string] | null {
  let depth = 0;
  let q = -1;
  let nested = 0;
  let i = 0;
  while (i < expr.length) {
    const c = expr[i]!;
    if (c === '"' || c === "'" || c === "`") {
      i = skip(expr, i);
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (depth === 0 && c === "?" && !/[.?]/.test(expr[i - 1] ?? "") && expr[i + 1] !== "." && expr[i + 1] !== "?") {
      if (q === -1) q = i;
      else nested++;
    } else if (depth === 0 && c === ":" && q !== -1) {
      if (nested > 0) nested--;
      else return [expr.slice(0, q).trim(), expr.slice(q + 1, i).trim(), expr.slice(i + 1).trim()];
    }
    i++;
  }
  return null;
}

/** `const NAME = "text"` and `const NAME = [ ... ]` across the server source. */
const consts = new Map<string, string>();
for (const f of files(SRC)) {
  const code = readFileSync(f, "utf8");
  for (const m of code.matchAll(/\bconst\s+([A-Z][A-Z0-9_]+)\s*(?::[^=\n]+)?=\s*/g)) {
    const at = m.index! + m[0].length;
    const c = code[at];
    if (c === "[" || c === "{") {
      const end = code.indexOf(c === "[" ? "]" : "}", at);
      // Arrays/objects are short in this codebase; take the balanced range.
      let depth = 0;
      let j = at;
      while (j < code.length) {
        const ch = code[j]!;
        if (ch === '"' || ch === "'" || ch === "`") {
          j = skip(code, j);
          continue;
        }
        if (ch === c) depth++;
        else if (ch === (c === "[" ? "]" : "}") && --depth === 0) break;
        j++;
      }
      consts.set(m[1]!, code.slice(at, j + 1));
    } else if (c === '"' || c === "'" || c === "`") {
      const end = skip(code, at);
      consts.set(m[1]!, code.slice(at, end));
      void end;
    }
  }
}

/** The set of literal string values an expression can be, resolving constants and ?: branches; null when unknown. */
function stringValues(expr: string, seen = new Set<string>()): Set<string> | null {
  let e = expr.trim();
  while (e.startsWith("(") && e.endsWith(")")) e = e.slice(1, -1).trim();
  e = e.replace(/!$/, "").trim();
  if (!e) return null;
  const tri = ternaryParts(e);
  if (tri) {
    const [a, b, c] = tri;
    const x = stringValues(a, seen);
    const y = stringValues(b, seen);
    const z = stringValues(c, seen);
    if (!x || !y || !z) return null;
    return new Set([...x, ...y, ...z]);
  }
  if (/^[A-Z][A-Z0-9_]+$/.test(e)) {
    if (seen.has(e) || !consts.has(e)) return null;
    seen.add(e);
    const raw = consts.get(e)!;
    if (raw.startsWith("[") || raw.startsWith("{")) return null;
    return stringValues(raw, seen);
  }
  if ((e.startsWith('"') && e.endsWith('"')) || (e.startsWith("'") && e.endsWith("'")) || (e.startsWith("`") && e.endsWith("`") && !e.includes("${"))) {
    const inner = e.slice(1, -1).replace(/\\(.)/g, "$1");
    return new Set([inner]);
  }
  return null;
}

/** The possible option texts of an options expression, or null when it can't be read statically. */
function optionValues(expr: string, seen = new Set<string>()): Set<string> | null {
  let e = expr.trim();
  while (e.startsWith("(") && e.endsWith(")")) e = e.slice(1, -1).trim();
  if (!e) return null;
  const tri = ternaryParts(e);
  if (tri) {
    const [a, b, c] = tri;
    const x = optionValues(a, seen);
    const y = optionValues(b, seen);
    const z = optionValues(c, seen);
    if (!x || !y || !z) return null;
    return new Set([...x, ...y, ...z]);
  }
  if (/^[A-Z][A-Z0-9_]+$/.test(e)) {
    if (seen.has(e) || !consts.has(e)) return null;
    seen.add(e);
    const raw = consts.get(e)!;
    return optionValues(raw, seen);
  }
  if (e.startsWith("[") && e.endsWith("]")) {
    const out = new Set<string>();
    for (const part of splitTop(e.slice(1, -1))) {
      if (part.startsWith("...")) {
        const spread = optionValues(part.slice(3), seen);
        if (!spread) return null;
        for (const v of spread) out.add(v);
        continue;
      }
      const v = stringValues(part, new Set(seen));
      if (!v) return null;
      for (const x of v) out.add(x);
    }
    return out;
  }
  const single = stringValues(e, seen);
  return single;
}

/** A statically single-button options expression: `[X]` with one plain element, or a constant holding one. */
function isSingleOption(expr: string | undefined, seen = new Set<string>()): boolean {
  if (!expr) return false;
  let e = expr.trim();
  while (e.startsWith("(") && e.endsWith(")")) e = e.slice(1, -1).trim();
  if (/^[A-Z][A-Z0-9_]+$/.test(e)) {
    if (seen.has(e) || !consts.has(e)) return false;
    seen.add(e);
    return isSingleOption(consts.get(e), seen);
  }
  if (!(e.startsWith("[") && e.endsWith("]"))) return false;
  const parts = splitTop(e.slice(1, -1));
  if (parts.length !== 1) return false;
  const only = parts[0]!;
  if (only.startsWith("...") || ternaryParts(only)) return false;
  return true;
}

type Problem = { file: string; at: number; kind: "no-why" | "not-an-option" | "bare-safe" | "long-why"; text: string };

function scan(file: string, code: string): { cards: number; problems: Problem[] } {
  const problems: Problem[] = [];
  let cards = 0;
  for (const obj of objectRanges(code)) {
    const callee = callOf(code, obj.start);
    if (!isCardCall(callee)) continue;
    const p = props(obj.body);
    // BOS-3528 (in review) changes the stalled-run card, so its own Why line comes from that ticket; leave it out here.
    if (isAlertCall(callee) && /\b(?:cardKind|kind):\s*"stalled_run"/.test(obj.body)) continue;
    const recKey = p.has("recommendedOption") ? "recommendedOption" : p.has("recommended") ? "recommended" : null;
    if (!recKey) continue;
    const recExpr = p.get(recKey)!;
    const optsExpr = p.get("options");
    const alertCall = isAlertCall(callee);
    // Alert inputs keep `why` for the ladder reason; a DB write/update has only `recommendedWhy`; a decisions.raise
    // input (and watchdog's wrapper of it) names the reason `why`.
    const allowWhyKey = !alertCall && callee !== "values" && callee !== "set";
    const hasWhy =
      p.has("recommendedWhy") ||
      /\brecommendedWhy\b/.test(obj.body) ||
      (allowWhyKey && (p.has("why") || /\bwhy\s*:/.test(obj.body)));
    if (optsExpr === undefined) {
      // A spread object such as `{ ...ask, recommended, recommendedWhy }`: the options live in `ask`.
      if (!hasWhy) {
        const around = code.slice(Math.max(0, obj.start - 1200), obj.start);
        const lastOpts = /options\s*:\s*(\[[^\]]*\][^,\n]*)/g;
        let m: RegExpExecArray | null;
        let found: string | undefined;
        while ((m = lastOpts.exec(around))) found = m[1];
        if (!found || !isSingleOption(found)) {
          cards++;
          problems.push({ file, at: obj.start, kind: "no-why", text: obj.body.slice(0, 180) });
        }
      }
      cards++;
      continue;
    }
    cards++;
    const single = isSingleOption(optsExpr);
    const opts = optionValues(optsExpr);
    // A recommended answer that is deliberately empty (NO_RECOMMENDATION) means no tag, so no Why is needed.
    const recVals = stringValues(recExpr);
    const warnsOnlyEmpty = recVals && [...recVals].every((x) => x === "");
    if (!single && !warnsOnlyEmpty && !hasWhy) {
      problems.push({ file, at: obj.start, kind: "no-why", text: obj.body.slice(0, 180) });
    }
    if (opts && recVals) {
      for (const x of recVals) {
        if (x && !opts.has(x)) problems.push({ file, at: obj.start, kind: "not-an-option", text: `${x} not in [${[...opts].join(", ")}]` });
      }
    }
    for (const key of allowWhyKey ? ["recommendedWhy", "why"] : ["recommendedWhy"]) {
      if (!p.has(key)) continue;
      const whyExpr = p.get(key)!;
      const values = stringValues(whyExpr);
      if (!values) continue;
      for (const w of values) {
        const cleaned = w.replace(/\s+/g, " ").trim().toLowerCase();
        if (cleaned === "the safe choice" || cleaned === "the safe choice.") problems.push({ file, at: obj.start, kind: "bare-safe", text: w });
        if (key === "recommendedWhy" && w.length > 160) problems.push({ file, at: obj.start, kind: "long-why", text: w });
      }
    }
  }
  // The bare "the safe choice" test also catches values built with template strings or variables.
  for (const m of code.matchAll(/recommendedWhy\s*:\s*(`[^`]*`|"[^"\n]*"|'[^'\n]*')/g)) {
    const raw = m[1]!.slice(1, -1).replace(/\\(.)/g, "$1");
    const cleaned = raw.replace(/\$\{[^}]*\}/g, "X").replace(/\s+/g, " ").trim().toLowerCase();
    if (cleaned === "the safe choice" || cleaned === "the safe choice.") problems.push({ file, at: m.index!, kind: "bare-safe", text: raw });
  }
  return { cards, problems };
}

describe("the Why-line guard over every card-raising place (BOS-3855 / BOS-3847 section 4)", () => {
  it("finds the cards and has no card with two or more buttons missing a Why line, or recommending something not a button", () => {
    const all: Problem[] = [];
    let cards = 0;
    for (const f of files(SRC)) {
      const r = scan(f.replace(SRC, "src/"), readFileSync(f, "utf8"));
      cards += r.cards;
      all.push(...r.problems);
    }
    // The scan must actually see the code: a broken scanner that finds nothing proves nothing.
    expect(cards).toBeGreaterThan(40);
    const lines = all.map((p) => `${p.file}:${p.at} ${p.kind}: ${p.text}`);
    expect(lines, `Every card with two or more buttons needs a recommendedWhy, recommending one of its buttons, and never the bare "the safe choice". Problems:\n${lines.join("\n")}`).toEqual([]);
  });

  it("fails on a new card kind with two buttons and no Why line, or a recommended answer that is not a button", () => {
    const bad = scan("[a new kind]", `db.insert(decisions).values({ kind: "question", question: "Which?", options: ["Yes", "No"], recommendedOption: "Maybe" })`);
    const kinds = bad.problems.map((p) => p.kind);
    expect(kinds).toContain("no-why");
    expect(kinds).toContain("not-an-option");
    const bare = scan("[bare]", `db.insert(decisions).values({ kind: "question", question: "Which?", options: ["Yes", "No"], recommendedOption: "Yes", recommendedWhy: "the safe choice" })`);
    expect(bare.problems.map((p) => p.kind)).toContain("bare-safe");
    const safe = scan("[safe]", `db.insert(decisions).values({ kind: "question", question: "Which?", options: ["Yes", "No"], recommendedOption: "Yes", recommendedWhy: "the safe choice. This changes nothing and work carries on." })`);
    expect(safe.problems).toEqual([]);
    const oneButton = scan("[one]", `db.insert(decisions).values({ kind: "question", question: "Noted?", options: ["Got it"], recommendedOption: "Got it" })`);
    expect(oneButton.problems).toEqual([]);
    // An alert card's `why` is its ladder reason, never the Why line; a decisions.raise input names its Why line `why`.
    const alertNoWhy = scan("[alert]", `alerts.raise({ companyId, question: "Which?", options: ["Yes", "No"], recommended: "Yes", why: "only the owner can act" })`);
    expect(alertNoWhy.problems.map((p) => p.kind)).toContain("no-why");
    const decisionsWhy = scan("[decisions.raise]", `decisions.raise({ companyId, agentId, question: "Which?", options: ["Yes", "No"], recommended: "Yes", why: "yes keeps the work as it is" })`);
    expect(decisionsWhy.problems).toEqual([]);
  });

  it("never saves a bare 'the safe choice' anywhere in the server source", () => {
    const bare: string[] = [];
    for (const f of files(SRC)) {
      const code = readFileSync(f, "utf8");
      for (const m of code.matchAll(/["'`](the safe choice\.?)(?=["'`])/gi)) bare.push(`${f.replace(SRC, "src/")}:${m[1]}`);
    }
    expect(bare).toEqual([]);
  });
});
